"""
ThetaGrid — FastAPI Backend
Serves market data, option analytics, and WebSocket feeds.
"""
import asyncio
import hmac
import json
import logging
import math
import os
import re
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any, Dict, List, Optional

import pytz
from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

import config
from config import (
    ALLOWED_ORIGINS, BACKEND_PORT, CREDENTIAL_KEYS, HISTORY_CLOSE, MARKET_CLOSE, MARKET_OPEN,
    is_configured, write_env,
)
from calculations import classify_oi_buildup
import events
import accounts
import ai_review
import algo
import alarm
import market_watch
import indicators
import doctor
import insights
import push
import security
import server_alerts
import trade
from persistence import load_persistence, update_persistence
from smartapi_client import live_engine, smart_client

IST = pytz.timezone("Asia/Kolkata")

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("thetagrid")

INDEX_CONFIG = {
    "NIFTY":  {"token": "99926000", "gap": 50,  "syn_guard": 200, "spike": 50,  "max_sane": 600},
    "SENSEX": {"token": "99919000", "gap": 100, "syn_guard": 600, "spike": 150, "max_sane": 1600},
}
VIX_TOKEN = "99926017"
CHAIN_STRIKES = 15          # ±15 strikes around ATM
DEFAULT_IV = 0.15           # used for chain deltas until ATM IV is known
# Buildup noise filter: a strike is classified only when both moves are meaningful
BUILDUP_OI_MIN_PCT = 0.02     # OI must change by 2% of the day's opening OI...
BUILDUP_PRICE_MIN_PCT = 0.01  # ...and the premium by 1% (at least 0.05)

STRADDLE_FILE = "straddle_history.json"
PCR_FILE = "pcr_history.json"
PCR_MIN_COVERAGE = 0.9  # share of expiry tokens that must have ticked before PCR is trusted
BASELINE_FILE = "oi_baseline.json"


def now_ist() -> datetime:
    return datetime.now(IST)


def today_str() -> str:
    return now_ist().strftime("%Y-%m-%d")


def _hm(now: datetime):
    return (now.hour, now.minute)


def is_trading_day(now: datetime) -> bool:
    return now.weekday() < 5  # Mon-Fri (exchange holidays are not modelled)


def in_market_hours(now: datetime) -> bool:
    return is_trading_day(now) and MARKET_OPEN <= _hm(now) < MARKET_CLOSE


def in_history_window(now: datetime) -> bool:
    return is_trading_day(now) and MARKET_OPEN <= _hm(now) < HISTORY_CLOSE


def atomic_write_json(path: str, data: Any):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


# ---------- Auth ----------
accounts_db = accounts.Accounts()
_UNSET = object()


def _admin_token_ok(token: Optional[str]) -> bool:
    expected = config.ADMIN_TOKEN
    return bool(expected and token and hmac.compare_digest(token.encode(), expected.encode()))


def current_user(request: Request) -> Optional[Dict[str, Any]]:
    """The logged-in customer for this request (X-Session header), cached on the request."""
    u = getattr(request.state, "tg_user", _UNSET)
    if u is _UNSET:
        u = accounts_db.user_for(request.headers.get("x-session"))
        request.state.tg_user = u
    return u


def is_owner(request: Request) -> bool:
    if _admin_token_ok(request.headers.get("x-admin-token")):
        return True
    u = current_user(request)
    return bool(u and u["owner"])


def require_admin(request: Request):
    """
    Endpoints that expose or change the owner's broker account (positions, orders, algo, alerts).
    Allowed for the owner's account (or the ADMIN_TOKEN, if one is set). Customers get 403.
    """
    if is_owner(request):
        return True
    raise HTTPException(status_code=403 if current_user(request) else 401, detail="owner_only")


device_guard = security.DeviceGuard()


def _client_ip(request: Request) -> str:
    # nginx appends the real client address last; earlier entries can be forged by the client
    fwd = request.headers.get("x-forwarded-for", "")
    return (fwd.split(",")[-1].strip() if fwd else "") or request.headers.get("x-real-ip") or \
        (request.client.host if request.client else "?")


def require_action(x_device_token: Optional[str] = Header(default=None)):
    """
    Actions that change the account need a device trusted with the security code (ACTION_CODE).
    403 (not 401: the UI clears its admin token on 401) with a code the UI turns into the code prompt.
    """
    if not device_guard.configured():
        raise HTTPException(status_code=403, detail="security_code_not_set")
    if not device_guard.check(x_device_token):
        raise HTTPException(status_code=403, detail="security_code_required")
    return True


# ---------- In-memory state ----------
_persisted = load_persistence()
market_state: Dict[str, Any] = {
    "nifty": {"prev_close": _persisted.prev_close.get("NIFTY")},
    "sensex": {"prev_close": _persisted.prev_close.get("SENSEX")},
    "vix": {"prev_close": _persisted.prev_close.get("VIX")},
}
global_chains: Dict[str, List[Dict]] = {"NIFTY": [], "SENSEX": []}
connected_clients: List[WebSocket] = []


# Day histories (straddle, PCR): {"date", "NIFTY", "SENSEX", "prev"}.
# "prev" keeps the last session that had data, so the charts can show it while
# the market is closed (overnight, weekends, holidays) until today's first point.
def roll_day(hist: Dict[str, Any]):
    if hist.get("date") == today_str():
        return
    if hist.get("NIFTY") or hist.get("SENSEX"):
        hist["prev"] = {"date": hist.get("date"), "NIFTY": hist.get("NIFTY", []), "SENSEX": hist.get("SENSEX", [])}
    hist.update(date=today_str(), NIFTY=[], SENSEX=[])


def load_day_history(path: str) -> Dict[str, Any]:
    hist: Dict[str, Any] = {"date": today_str(), "NIFTY": [], "SENSEX": [], "prev": None}
    if os.path.exists(path):
        try:
            with open(path, "r") as f:
                data = json.load(f)
            file_date = data.get("date")
            if not file_date:  # old format: fall back to file mtime, in IST
                file_date = datetime.fromtimestamp(os.path.getmtime(path), IST).strftime("%Y-%m-%d")
            hist = {
                "date": file_date,
                "NIFTY": data.get("NIFTY", []),
                "SENSEX": data.get("SENSEX", []),
                "prev": data.get("prev"),
            }
        except Exception as e:
            logger.error(f"Error loading {path}: {e}")
    roll_day(hist)
    return hist


def day_history_response(hist: Dict[str, Any], index: str, keep=lambda p: True) -> Dict[str, Any]:
    """Today's points, or the last session's when today has none yet."""
    roll_day(hist)
    today = [p for p in hist.get(index, []) if keep(p)]
    if today:
        return {"index": index, "history": today, "session_date": hist["date"], "is_last_session": False}
    prev = hist.get("prev") or {}
    prev_points = [p for p in prev.get(index, []) if keep(p)]
    if prev_points:
        return {"index": index, "history": prev_points, "session_date": prev.get("date"), "is_last_session": True}
    return {"index": index, "history": [], "session_date": hist["date"], "is_last_session": False}


closing_tracker = insights.ClosingTracker("closing_buildup.json")
straddle_history = load_day_history(STRADDLE_FILE)
pcr_history = load_day_history(PCR_FILE)


# OI baseline: {token: {"oi": int, "ltp": float}} — first value seen for each
# token today. Captured per token (not all-at-once), so strikes whose first
# tick arrives late still get a baseline. Persisted so a restart mid-day
# doesn't reset OI change to zero.
def load_oi_baseline() -> Dict[str, Any]:
    empty = {"date": today_str(), "NIFTY": {}, "SENSEX": {}}
    if not os.path.exists(BASELINE_FILE):
        return empty
    try:
        with open(BASELINE_FILE, "r") as f:
            data = json.load(f)
        if data.get("date") != today_str():
            return empty
        return {"date": data["date"], "NIFTY": data.get("NIFTY", {}), "SENSEX": data.get("SENSEX", {})}
    except Exception as e:
        logger.error(f"Error loading OI baseline: {e}")
        return empty


oi_baseline = load_oi_baseline()
_baseline_dirty = False


# Straddle premium confirmation filter:
# a jump bigger than the spike threshold must persist for CONFIRM_TICKS
# consecutive ticks before it is accepted (WebSocket glitches revert in 1-2 ticks).
CONFIRM_TICKS = 3
straddle_filter: Dict[str, Dict] = {
    idx: {"confirmed": 0, "pending": 0, "pending_count": 0} for idx in INDEX_CONFIG
}


def get_confirmed_straddle_premium(index: str, new_premium: float) -> float:
    state = straddle_filter[index]
    if state["confirmed"] == 0:
        state["confirmed"] = new_premium
        return new_premium

    if abs(new_premium - state["confirmed"]) <= INDEX_CONFIG[index]["spike"]:
        state.update(confirmed=new_premium, pending=0, pending_count=0)
        return new_premium

    if abs(new_premium - state["pending"]) < 20:
        state["pending_count"] += 1
        if state["pending_count"] >= CONFIRM_TICKS:
            logger.info(f"{index} straddle large move confirmed: {state['confirmed']} -> {new_premium}")
            state.update(confirmed=new_premium, pending=0, pending_count=0)
    else:
        logger.warning(f"{index} straddle spike: {new_premium} (prev {state['confirmed']}). Awaiting confirmation.")
        state.update(pending=new_premium, pending_count=1)
    return state["confirmed"]


# ---------- Math ----------
def norm_cdf(x):
    return (1.0 + math.erf(x / math.sqrt(2.0))) / 2.0


def norm_pdf(x):
    return math.exp(-0.5 * x ** 2) / math.sqrt(2 * math.pi)


def get_atm_greeks(spot: float, iv_pct: float, t_years: float) -> Dict[str, float]:
    if t_years <= 0 or iv_pct <= 0 or spot <= 0:
        return {"delta": 0.5, "gamma": 0.0, "theta": 0.0, "vega": 0.0}
    sigma = iv_pct / 100.0
    sqrt_t = math.sqrt(t_years)
    d1 = 0.5 * sigma * sqrt_t
    return {
        "delta": round(norm_cdf(d1), 2),
        "gamma": round(norm_pdf(d1) / (spot * sigma * sqrt_t), 5),
        "theta": round(-(spot * norm_pdf(d1) * sigma) / (2 * sqrt_t) / 365.0, 2),
        "vega": round(spot * norm_pdf(d1) * sqrt_t * 0.01, 2),
    }


# ---------- Option chain ----------
def generate_live_option_chain(index: str, spot: float, t_years: float, iv: float) -> List[Dict]:
    global _baseline_dirty
    options = smart_client.get_nearest_expiry_options(index)
    if not options or not spot:
        return []

    gap = INDEX_CONFIG[index]["gap"]
    atm = round(spot / gap) * gap
    lo, hi = atm - CHAIN_STRIKES * gap, atm + CHAIN_STRIKES * gap

    strikes: Dict[float, Dict] = {}
    for opt in options:
        try:
            strike = float(opt.get("strike", 0)) / 100.0
        except (TypeError, ValueError):
            continue
        if not (lo <= strike <= hi):
            continue
        row = strikes.setdefault(strike, {"strike": strike, "call_token": "", "put_token": ""})
        symbol = opt.get("symbol", "")
        if symbol.endswith("CE"):
            row["call_token"] = opt["token"]
        elif symbol.endswith("PE"):
            row["put_token"] = opt["token"]

    if oi_baseline["date"] != today_str():
        oi_baseline.update(date=today_str(), NIFTY={}, SENSEX={})
        _baseline_dirty = True
    baseline = oi_baseline[index]

    sqrt_t = math.sqrt(t_years) if t_years > 0 else 0.0
    chain = []
    for strike in sorted(strikes):
        row = strikes[strike]
        for side, token in (("call", row["call_token"]), ("put", row["put_token"])):
            ltp = live_engine.live_prices.get(token, 0)
            oi = live_engine.live_oi.get(token, 0)
            row[f"{side}_ltp"] = ltp
            row[f"{side}_oi"] = oi

            base = baseline.get(token) if token else None
            if base is None and token and oi > 0 and ltp > 0:
                baseline[token] = {"oi": oi, "ltp": ltp}
                _baseline_dirty = True
                base = baseline[token]
            if base:
                oi_chg = oi - base["oi"]
                price_chg = ltp - base["ltp"]
                row[f"{side}_oi_change"] = oi_chg
                row[f"{side}_price_change"] = round(price_chg, 2)
                # Tiny wiggles (a few lots, a few paise) are noise, not positioning
                meaningful = (abs(oi_chg) >= base["oi"] * BUILDUP_OI_MIN_PCT
                              and abs(price_chg) >= max(base["ltp"] * BUILDUP_PRICE_MIN_PCT, 0.05))
                row[f"{side}_buildup"] = classify_oi_buildup(price_chg, oi_chg) if meaningful else "Neutral"
            else:
                row[f"{side}_oi_change"] = 0
                row[f"{side}_buildup"] = "Neutral"

        if sqrt_t > 0 and iv > 0:
            d1 = (math.log(spot / strike) + 0.5 * iv ** 2 * t_years) / (iv * sqrt_t)
            row["call_delta"] = round(norm_cdf(d1), 2)
            row["put_delta"] = round(norm_cdf(d1) - 1.0, 2)
        else:
            row["call_delta"] = 1.0 if spot > strike else 0.0
            row["put_delta"] = 0.0 if spot > strike else -1.0

        chain.append(row)
    return chain


def calculate_real_metrics(spot: float, chain: List[Dict], atm_strike: float, t_years: float) -> dict:
    if not chain:
        return {}

    total_call_oi = sum(r.get("call_oi", 0) for r in chain)
    total_put_oi = sum(r.get("put_oi", 0) for r in chain)
    pcr = total_put_oi / total_call_oi if total_call_oi > 0 else 0

    max_call = max(chain, key=lambda r: r.get("call_oi", 0))
    max_put = max(chain, key=lambda r: r.get("put_oi", 0))

    # Max pain: strike where total intrinsic value paid to option buyers is lowest
    max_pain_strike, min_pain = spot, float("inf")
    for cand in (r["strike"] for r in chain):
        pain = sum(
            r.get("call_oi", 0) * max(0, cand - r["strike"]) + r.get("put_oi", 0) * max(0, r["strike"] - cand)
            for r in chain
        )
        if pain < min_pain:
            min_pain, max_pain_strike = pain, cand

    # ATM IV from straddle: straddle ≈ 0.8 × S × σ × √T (Brenner–Subrahmanyam)
    atm_row = min(chain, key=lambda r: abs(r["strike"] - atm_strike))
    straddle = atm_row.get("call_ltp", 0) + atm_row.get("put_ltp", 0)
    atm_iv = 0.0
    if spot > 0 and t_years > 0 and straddle > 0:
        atm_iv = straddle / (0.8 * spot * math.sqrt(t_years)) * 100
    expected_move = spot * (atm_iv / 100.0) * math.sqrt(t_years)

    return {
        "pcr": round(pcr, 2),
        "oi_resistance": {"strike": max_call["strike"], "oi": max_call.get("call_oi", 0)},
        "oi_support": {"strike": max_put["strike"], "oi": max_put.get("put_oi", 0)},
        "max_pain": max_pain_strike,
        "atm_iv": round(atm_iv, 2),
        "expected_move": round(expected_move, 2),
        "expected_range": [round(spot - expected_move, 2), round(spot + expected_move, 2)],
        "greeks": get_atm_greeks(spot, atm_iv, t_years),
    }


def change_fields(value: Optional[float], prev_close: Optional[float]) -> Dict[str, float]:
    if not value or not prev_close:
        return {}
    pts = value - prev_close
    return {"points_change": round(pts, 2), "change": round(pts / prev_close * 100, 2)}


def build_index_snapshot(index: str) -> Dict[str, Any]:
    """Live snapshot for one index; `_live_premium` marks a premium from live option ticks."""
    cfg = INDEX_CONFIG[index]
    key = index.lower()
    prev_close = live_engine.prev_close.get(cfg["token"]) or market_state[key].get("prev_close")
    spot = live_engine.live_prices.get(cfg["token"])

    snap: Dict[str, Any] = {"prev_close": prev_close, "straddle_premium": 0, "_live_spot": bool(spot)}
    exp = smart_client.get_expiry_date(index)
    snap["expiry"] = exp.isoformat() if exp else None
    if not spot:
        # No live tick yet: show last close, but nothing derived from it
        snap["spot"] = prev_close
        return snap

    snap["spot"] = spot
    snap.update(change_fields(spot, prev_close))
    snap["dte"] = smart_client.get_dte(index)
    t_years = smart_client.get_time_to_expiry_years(index)

    prev_iv = (market_state.get(key, {}).get("atm_iv") or 0) / 100.0
    chain = generate_live_option_chain(index, spot, t_years, prev_iv or DEFAULT_IV)
    if not chain:
        return snap
    global_chains[index] = chain

    gap = cfg["gap"]
    base_atm = round(spot / gap) * gap
    synthetic = spot
    base_row = next((r for r in chain if r["strike"] == base_atm), None)
    if base_row and base_row["call_ltp"] > 0 and base_row["put_ltp"] > 0:
        syn = base_atm + base_row["call_ltp"] - base_row["put_ltp"]
        if abs(syn - spot) < cfg["syn_guard"]:  # guard against exchange LTP glitches
            synthetic = syn

    true_atm = round(synthetic / gap) * gap
    snap["atm_strike"] = true_atm
    snap["synthetic_future"] = round(synthetic, 2)

    atm_row = next((r for r in chain if r["strike"] == true_atm), None)
    if atm_row and atm_row["call_ltp"] > 0 and atm_row["put_ltp"] > 0:
        snap["straddle_premium"] = get_confirmed_straddle_premium(index, atm_row["call_ltp"] + atm_row["put_ltp"])
        snap["_live_premium"] = True

    snap.update(calculate_real_metrics(spot, chain, true_atm, t_years))

    # PCR over the whole expiry replaces the ±15-strike window figure
    expiry_pcr = compute_expiry_pcr(index)
    if expiry_pcr:
        snap["pcr_atm"] = snap.get("pcr")
        snap.update(expiry_pcr)
    return snap


def compute_expiry_pcr(index: str) -> Dict[str, Any]:
    """
    Put-Call Ratio across ALL strikes of the nearest expiry (every one of these
    tokens is subscribed), so it does not jump when the ATM window shifts.

    pcr      = Σ put OI / Σ call OI
    chg_pcr  = Σ Δput OI / Σ Δcall OI since today's baseline — only meaningful
               when both sides added OI, otherwise None.
    """
    global _baseline_dirty
    options = smart_client.get_nearest_expiry_options(index)
    if not options:
        return {}
    baseline = oi_baseline[index]
    prices, ois = live_engine.live_prices, live_engine.live_oi

    call_oi = put_oi = call_chg = put_chg = 0
    ticked = total = 0
    for opt in options:
        token, symbol = opt.get("token"), opt.get("symbol", "")
        side = "CE" if symbol.endswith("CE") else "PE" if symbol.endswith("PE") else None
        if not token or not side:
            continue
        total += 1
        if token in prices:
            ticked += 1
        oi = ois.get(token, 0)
        base = baseline.get(token)
        if base is None and oi > 0 and prices.get(token, 0) > 0:
            baseline[token] = {"oi": oi, "ltp": prices[token]}
            _baseline_dirty = True
            base = baseline[token]
        chg = oi - base["oi"] if base else 0
        if side == "CE":
            call_oi += oi
            call_chg += chg
        else:
            put_oi += oi
            put_chg += chg

    if not total or call_oi <= 0:
        return {}
    return {
        "pcr": round(put_oi / call_oi, 3),
        "pcr_coverage": round(ticked / total, 3),
        "chg_pcr": round(put_chg / call_chg, 3) if call_chg > 0 and put_chg > 0 else None,
        "total_call_oi": call_oi,
        "total_put_oi": put_oi,
        "call_oi_change_day": call_chg,
        "put_oi_change_day": put_chg,
    }


# ---------- GIFT Nifty scraper ----------
GIFT_NIFTY_URL = "https://giftnifty.org/"
GIFT_STALE_AFTER = 120  # seconds without a successful scrape before the UI marks it stale

# The ticker item looks like (attributes change over time, so match loosely):
# <a class="gn-tape-i" data-gn-id="246" href="https://giftnifty.org/">
#   <span class="gn-tape-n">Gift Nifty</span>
#   <span class="gn-mono" data-f="last">26,067.50</span>
#   <span class="gn-mono up" data-f="pct">+0.28%</span></a>
_GN_ANCHOR = re.compile(
    r'<a\b[^>]*\bclass="gn-tape-i"[^>]*>\s*<span[^>]*class="gn-tape-n"[^>]*>\s*Gift Nifty\s*</span>(.*?)</a>',
    re.DOTALL | re.IGNORECASE,
)
_GN_LAST = re.compile(r'data-f="last"[^>]*>\s*([\d,]+(?:\.\d+)?)\s*<')
_GN_PCT = re.compile(r'data-f="pct"[^>]*>\s*([+\-−]?\s*\d+(?:\.\d+)?)\s*%')
_GN_ANY_NUM = re.compile(r'class="gn-mono[^"]*"[^>]*>\s*([\d,]+(?:\.\d+)?)\s*<')
_GN_ANY_PCT = re.compile(r'>\s*([+\-−]?\s*\d+(?:\.\d+)?)\s*%\s*<')


def parse_gift_nifty(html: str) -> Optional[Dict[str, float]]:
    """Extract GIFT Nifty last price and day change % from giftnifty.org HTML."""
    anchor = _GN_ANCHOR.search(html)
    if not anchor:
        return None
    inner = anchor.group(1)
    last = _GN_LAST.search(inner) or _GN_ANY_NUM.search(inner)
    pct = _GN_PCT.search(inner) or _GN_ANY_PCT.search(inner)
    if not last:
        return None
    price = float(last.group(1).replace(",", ""))
    change_pct = float(pct.group(1).replace("−", "-").replace(" ", "")) if pct else 0.0  # site uses Unicode minus
    prev = price / (1 + change_pct / 100.0)  # day change in points, derived from the day change %
    return {"value": price, "change": change_pct, "points_change": round(price - prev, 2)}


async def scrape_gift_nifty():
    import httpx

    while True:
        try:
            async with httpx.AsyncClient(follow_redirects=True) as client:
                resp = await client.get(
                    GIFT_NIFTY_URL,
                    headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"},
                    timeout=10,
                )
            if resp.status_code == 200:
                parsed = parse_gift_nifty(resp.text)
                if parsed:
                    parsed["updated_at"] = time.time()
                    market_state["gift_nifty"] = parsed
                else:
                    logger.warning("Could not find Gift Nifty data in HTML (site layout may have changed)")
            else:
                logger.warning(f"giftnifty.org returned HTTP {resp.status_code}")
        except Exception as e:
            logger.error(f"Failed to scrape GIFT Nifty: {e}")
        await asyncio.sleep(15)


# ---------- Broadcast loop ----------
_unhealthy_since: Optional[float] = None
_last_reauth = 0.0
REAUTH_AFTER = 15       # seconds unhealthy before re-auth
REAUTH_COOLDOWN = 60    # never re-auth more often than this
STALE_AFTER = 30        # no ticks for this long during market hours = stale


async def check_feed_health():
    """Re-authenticate and restart the feed if it is down, or silent during market hours."""
    global _unhealthy_since, _last_reauth
    now = time.time()
    stale = in_market_hours(now_ist()) and (now - live_engine.last_tick_time) > STALE_AFTER
    if live_engine.is_connected and not stale:
        _unhealthy_since = None
        return
    if _unhealthy_since is None:
        _unhealthy_since = now
        return
    if now - _unhealthy_since < REAUTH_AFTER or now - _last_reauth < REAUTH_COOLDOWN:
        return

    _last_reauth = now
    _unhealthy_since = None
    logger.warning(f"Live feed unhealthy (connected={live_engine.is_connected}, stale={stale}). Re-authenticating...")
    if await smart_client.authenticate():
        live_engine.start()


def offline_snapshot() -> Dict[str, Any]:
    """Shown when no broker is connected: last recorded prices, clearly flagged."""
    p = load_persistence()
    data: Dict[str, Any] = {"demo_mode": True}
    for key, name in (("nifty", "NIFTY"), ("sensex", "SENSEX"), ("vix", "VIX")):
        last, prev = p.last_traded.get(name), p.prev_close.get(name)
        entry = {"prev_close": prev, **change_fields(last, prev)}
        entry["value" if key == "vix" else "spot"] = last
        if key != "vix":
            entry["straddle_premium"] = 0
        data[key] = entry
    return data


def record_pcr_history(data: Dict[str, Any], now: datetime):
    """One PCR point per minute during market hours, only once most expiry tokens have ticked."""
    roll_day(pcr_history)
    if not in_history_window(now):
        return
    minute = now.strftime("%H:%M")
    for index in INDEX_CONFIG:
        snap = data.get(index.lower(), {})
        if snap.get("pcr") is None or (snap.get("pcr_coverage") or 0) < PCR_MIN_COVERAGE:
            continue
        hist = pcr_history[index]
        if hist and hist[-1]["time"][:5] == minute:
            continue
        hist.append({
            "time": now.strftime("%H:%M:%S"),
            "pcr": snap["pcr"],
            "chg_pcr": snap.get("chg_pcr"),
            "call_oi_change": snap.get("call_oi_change_day", 0),
            "put_oi_change": snap.get("put_oi_change_day", 0),
        })


def record_straddle_history(data: Dict[str, Any], now: datetime):
    roll_day(straddle_history)

    for index, cfg in INDEX_CONFIG.items():
        snap = data.get(index.lower(), {})
        hist = straddle_history[index]
        premium = snap.get("straddle_premium", 0)

        if snap.get("_live_premium") and in_history_window(now) and 0 < premium <= cfg["max_sane"]:
            last_t = hist[-1]["time"] if hist else None
            minute = now.strftime("%H:%M")
            if last_t is None or last_t[:5] != minute:
                prev_avg = hist[-1].get("vwap", hist[-1]["premium"]) if hist else premium
                avg = prev_avg + (premium - prev_avg) / (len(hist) + 1) if hist else premium
                hist.append({"time": now.strftime("%H:%M:%S"), "premium": premium, "vwap": round(avg, 2)})

        if hist:
            snap["vwap"] = hist[-1].get("vwap")


def track_closing(data: Dict[str, Any], now: datetime):
    """Feed the 15:15-15:30 writer tracker, and put today's tip in the snapshot (for the alert)."""
    for index in INDEX_CONFIG:
        snap = data.get(index.lower(), {})
        hm = (now.hour, now.minute)
        if insights.CLOSE_FROM <= hm <= (15, 31) and snap.get("_live_spot"):
            rows = []
            for o in smart_client.get_nearest_expiry_options(index):
                sym, tok = o.get("symbol", ""), o.get("token")
                typ = "CE" if sym.endswith("CE") else "PE" if sym.endswith("PE") else None
                if not typ or not tok:
                    continue
                try:
                    strike = float(o.get("strike", 0)) / 100.0
                except (TypeError, ValueError):
                    continue
                rows.append({"token": tok, "strike": strike, "type": typ,
                             "oi": live_engine.live_oi.get(tok, 0) or 0, "ltp": live_engine.live_prices.get(tok, 0) or 0})
            closing_tracker.update(now, index, rows, snap.get("spot"), time.time())
        tip = closing_tracker.latest(index, now)
        if tip and tip.get("today") and tip.get("signal"):
            snap["closing_tip"] = {"date": tip["date"], "signal": tip["signal"], "strength": tip["strength"], "text": tip["text"]}


async def broadcast_loop():
    """Every second: build the market snapshot and push it to all WebSocket clients."""
    while True:
        try:
            now = now_ist()
            live = is_configured() and smart_client.authenticated

            if live:
                await check_feed_health()
                data: Dict[str, Any] = {"demo_mode": False}
                for index in INDEX_CONFIG:
                    data[index.lower()] = build_index_snapshot(index)

                track_closing(data, now)
                if in_history_window(now):
                    for index in INDEX_CONFIG:
                        if data[index.lower()].get("_live_spot"):
                            trend_engine.tick(index, now, data[index.lower()]["spot"])

                vix_prev = live_engine.prev_close.get(VIX_TOKEN) or market_state["vix"].get("prev_close")
                vix = live_engine.live_prices.get(VIX_TOKEN)
                data["vix"] = {"prev_close": vix_prev, "value": vix or vix_prev, **change_fields(vix, vix_prev)}

                # Persist only values that really came from the live feed
                if now.second % 15 == 0:
                    update_persistence(
                        data["nifty"]["spot"] if data["nifty"].get("_live_spot") else None,
                        data["sensex"]["spot"] if data["sensex"].get("_live_spot") else None,
                        vix,
                    )
            else:
                data = offline_snapshot()

            data["timestamp"] = now.strftime("%H:%M:%S")

            gn = dict(market_state.get("gift_nifty", {}))
            if gn.get("updated_at"):
                gn["stale"] = time.time() - gn["updated_at"] > GIFT_STALE_AFTER
            nifty_spot = data["nifty"].get("spot")
            if gn.get("value") and nifty_spot:
                gn["premium"] = round(gn["value"] - nifty_spot, 2)
                gn["premium_percent"] = round((gn["value"] - nifty_spot) / nifty_spot * 100, 2)
            data["gift_nifty"] = gn

            record_straddle_history(data, now)
            if not data["demo_mode"]:
                record_pcr_history(data, now)
                _push_market_alerts(data)

            if now.second % 15 == 0:
                try:
                    atomic_write_json(STRADDLE_FILE, straddle_history)
                    atomic_write_json(PCR_FILE, pcr_history)
                    global _baseline_dirty
                    if _baseline_dirty:
                        atomic_write_json(BASELINE_FILE, oi_baseline)
                        _baseline_dirty = False
                except Exception as e:
                    logger.error(f"Error saving history/baseline: {e}")

            for k in ("nifty", "sensex", "vix"):
                market_state[k].update(data.get(k, {}))
            market_state["timestamp"] = data["timestamp"]
            market_state["demo_mode"] = data["demo_mode"]

            payload = json.dumps(data)
            for ws in list(connected_clients):
                try:
                    await ws.send_text(payload)
                except Exception:
                    if ws in connected_clients:
                        connected_clients.remove(ws)

        except Exception as e:
            logger.exception(f"Broadcast error: {e}")

        # Between full snapshots, push only what moves tick by tick (4x a second)
        for _ in range(TICKS_PER_SNAPSHOT - 1):
            await asyncio.sleep(1 / TICKS_PER_SNAPSHOT)
            await send_tick()
        await asyncio.sleep(1 / TICKS_PER_SNAPSHOT)


TICKS_PER_SNAPSHOT = 4
_last_tick_payload: Optional[str] = None


def build_tick() -> Optional[Dict[str, Any]]:
    """Spot, VIX and the LTP of every open position token, straight from the live feed."""
    if not (is_configured() and smart_client.authenticated):
        return None
    lp = live_engine.live_prices
    tick: Dict[str, Any] = {"type": "tick"}
    for index, cfg in INDEX_CONFIG.items():
        spot = lp.get(cfg["token"])
        if spot:
            prev = live_engine.prev_close.get(cfg["token"]) or market_state[index.lower()].get("prev_close")
            tick[index.lower()] = {"spot": spot, **change_fields(spot, prev)}
    vix = lp.get(VIX_TOKEN)
    if vix:
        prev = live_engine.prev_close.get(VIX_TOKEN) or market_state["vix"].get("prev_close")
        tick["vix"] = {"value": vix, **change_fields(vix, prev)}
    if _positions_cache:
        tick["ltp"] = {p["symboltoken"]: lp[p["symboltoken"]] for p in _positions_cache if p.get("symboltoken") in lp}
    return tick


async def send_tick():
    global _last_tick_payload
    if not connected_clients:
        return
    try:
        tick = build_tick()
        if not tick:
            return
        payload = json.dumps(tick, sort_keys=True)
        if payload == _last_tick_payload:
            return  # nothing moved
        _last_tick_payload = payload
        for ws in list(connected_clients):
            try:
                await ws.send_text(payload)
            except Exception:
                if ws in connected_clients:
                    connected_clients.remove(ws)
    except Exception as e:
        logger.warning(f"Tick error: {e}")


async def connect_broker() -> bool:
    """Authenticate with current env credentials and start the live feed."""
    if not await smart_client.authenticate():
        return False
    if not smart_client.nifty_options:
        await smart_client.load_instrument_master()
    live_engine.start()
    return True


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("ThetaGrid Backend Starting...")
    if not config.ADMIN_TOKEN:
        logger.warning("ADMIN_TOKEN is not set: broker login, logout and positions endpoints are PUBLIC.")

    if is_configured():
        logger.info("Angel One credentials found. Authenticating...")
        await connect_broker()
    else:
        logger.info("No broker credentials configured. Log in from the dashboard to get live data.")

    tasks = [asyncio.create_task(broadcast_loop()), asyncio.create_task(scrape_gift_nifty()),
             asyncio.create_task(events.refresh_loop()), asyncio.create_task(guard_loop()),
             asyncio.create_task(algo_loop()), asyncio.create_task(watch_loop()), asyncio.create_task(trend_loop()), asyncio.create_task(pnl_fast_loop())]
    yield
    for t in tasks:
        t.cancel()
    live_engine.stop()


# ---------- FastAPI App ----------
app = FastAPI(
    title="ThetaGrid API",
    description="Options Selling Intelligence Dashboard Backend",
    version="1.1.0",
    lifespan=lifespan,
)

# Every API path needs a logged-in customer with an active plan (or the owner), except these
PUBLIC_API_PREFIXES = ("/api/status", "/api/account/", "/api/billing/", "/api/push/key", "/api/alarm/ack")


@app.middleware("http")
async def members_only(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and request.method != "OPTIONS" and not path.startswith(PUBLIC_API_PREFIXES):
        if not _admin_token_ok(request.headers.get("x-admin-token")):
            u = current_user(request)
            if not u:
                return JSONResponse({"detail": "login_required"}, status_code=401)
            if not u["active"]:
                return JSONResponse({"detail": "plan_required"}, status_code=402)
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "X-Admin-Token", "X-Device-Token", "X-Session"],
)


# ---------- REST Endpoints ----------
@app.get("/api/status")
async def get_status():
    """Health check and mode info."""
    return {
        "status": "ok",
        "mode": "live" if (is_configured() and smart_client.authenticated) else "demo",
        "is_configured": is_configured(),
        "admin_enabled": False,  # owner access is the owner's login now
        "timestamp": now_ist().isoformat(),
    }


@app.get("/api/auth/check")
async def auth_check(_: bool = Depends(require_admin)):
    """Lets the dashboard verify an admin token before storing it."""
    return {"ok": True}


class BrokerLoginRequest(BaseModel):
    broker: str
    api_key: str
    client_id: str
    password: str
    totp_secret: str


@app.post("/api/broker/login")
async def broker_login(req: BrokerLoginRequest, _: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    """Verify broker credentials with Angel One, then save them and start the live feed."""
    if req.broker.lower() != "angelone":
        raise HTTPException(status_code=400, detail="Currently only Angel One is supported.")

    creds = {
        "ANGEL_API_KEY": req.api_key.strip(),
        "ANGEL_CLIENT_ID": req.client_id.strip(),
        "ANGEL_PASSWORD": req.password.strip(),
        "ANGEL_TOTP_SECRET": req.totp_secret.strip(),
    }
    if not all(creds.values()):
        raise HTTPException(status_code=400, detail="All fields are required.")

    live_engine.stop()
    if not await smart_client.authenticate(creds):
        # Old session (if any) is still valid; bring its feed back
        if smart_client.authenticated:
            live_engine.start()
        # 400, not 401: 401 is reserved for a bad admin token (the UI clears its token on 401)
        raise HTTPException(status_code=400, detail="Angel One rejected these credentials. Nothing was saved.")

    write_env(creds)
    if not smart_client.nifty_options:
        await smart_client.load_instrument_master()
    global_chains.update(NIFTY=[], SENSEX=[])
    _reset_positions_cache()
    live_engine.start()
    return {"status": "success", "message": "Connected to Angel One. Live feed starting..."}


@app.post("/api/broker/logout")
async def broker_logout(_: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    """Disconnect the broker and clear saved credentials."""
    live_engine.stop()
    smart_client.logout()
    write_env({k: "" for k in CREDENTIAL_KEYS})
    global_chains.update(NIFTY=[], SENSEX=[])
    _reset_positions_cache()
    return {"status": "success", "message": "Logged out."}


@app.get("/api/debug-live-prices")
async def debug_prices(_: bool = Depends(require_admin)):
    return {"prices": live_engine.live_prices, "oi": len(live_engine.live_oi)}


@app.get("/api/market")
async def get_market_data():
    """Get current market snapshot."""
    return market_state


def _check_index(index: str) -> str:
    index = index.upper()
    if index not in INDEX_CONFIG:
        raise HTTPException(status_code=400, detail="Index must be NIFTY or SENSEX")
    return index


@app.get("/api/option-chain/{index}")
async def get_option_chain(index: str = "NIFTY"):
    index = _check_index(index)
    return {"index": index, "chain": global_chains.get(index, []), "timestamp": now_ist().isoformat()}


@app.get("/api/buildup/{index}")
async def get_buildup_summary(index: str = "NIFTY"):
    return compute_buildup(_check_index(index))


def compute_buildup(index: str) -> Dict[str, Any]:
    """
    OI buildup since the open, seller view. Calls from ATM upward and puts from ATM
    downward (the side sellers write); ATM counts on both sides.
    Everything is weighted by the size of the OI change, not by the number of strikes,
    so one strike with +50 lakh outweighs ten far strikes with a few lots each.
    """
    chain = global_chains.get(index, [])
    atm = market_state.get(index.lower(), {}).get("atm_strike")

    kinds = ("Long Buildup", "Short Buildup", "Long Unwinding", "Short Covering", "Neutral")
    flow = {"call": dict.fromkeys(kinds, 0), "put": dict.fromkeys(kinds, 0)}
    counts = {"call": dict.fromkeys(kinds, 0), "put": dict.fromkeys(kinds, 0)}
    totals = {"call": 0, "put": 0}
    movers = {"call": [], "put": []}

    for row in chain:
        strike = row["strike"]
        for side, in_range in (("call", not atm or strike >= atm), ("put", not atm or strike <= atm)):
            if not in_range:
                continue
            kind, chg = row.get(f"{side}_buildup", "Neutral"), row.get(f"{side}_oi_change", 0)
            counts[side][kind] += 1
            flow[side][kind] += abs(chg)
            totals[side] += chg
            if chg:
                movers[side].append({
                    "strike": strike, "oi_change": chg, "buildup": kind,
                    "oi": row.get(f"{side}_oi", 0), "price_change": row.get(f"{side}_price_change", 0),
                })

    for side in movers:
        movers[side].sort(key=lambda m: abs(m["oi_change"]), reverse=True)

    c, p = flow["call"], flow["put"]
    # Calls: writing / long exit = bearish. Puts: writing / long exit = bullish.
    bearish = c["Short Buildup"] + c["Long Unwinding"] + p["Long Buildup"] + p["Short Covering"]
    bullish = c["Long Buildup"] + c["Short Covering"] + p["Short Buildup"] + p["Long Unwinding"]
    total = bullish + bearish
    bull_share = bullish / total if total else 0.5
    sentiment = "Bullish" if bull_share >= 0.55 else "Bearish" if bull_share <= 0.45 else "Neutral"

    # Net writing = OI added by writers minus OI they bought back
    call_writing = c["Short Buildup"] - c["Short Covering"]
    put_writing = p["Short Buildup"] - p["Short Covering"]

    return {
        "index": index,
        "atm_strike": atm,
        "has_baseline": len(oi_baseline.get(index, {})) > 0,
        "sentiment": sentiment,
        "bull_share": round(bull_share, 3),
        "flow_total": total,
        "call_writing": call_writing,
        "put_writing": put_writing,
        "call_flow": flow["call"],
        "put_flow": flow["put"],
        "total_call_oi_change": totals["call"],
        "total_put_oi_change": totals["put"],
        "call_counts": counts["call"],
        "put_counts": counts["put"],
        "top_call_movers": movers["call"][:5],
        "top_put_movers": movers["put"][:5],
        "timestamp": now_ist().isoformat(),
    }


@app.get("/api/events")
async def get_events(days: int = 7):
    """Market holidays, India macro and high-impact global events for the next few days."""
    return events.upcoming_events(max(1, min(days, 14)))


@app.get("/api/pcr-history/{index}")
async def get_pcr_history(index: str = "NIFTY"):
    """Today's PCR (all strikes, nearest expiry), one point per minute."""
    return day_history_response(pcr_history, _check_index(index))


@app.get("/api/straddle-history/{index}")
async def get_straddle_history(index: str = "NIFTY"):
    index = _check_index(index)
    max_sane = INDEX_CONFIG[index]["max_sane"]
    return day_history_response(straddle_history, index, lambda p: 0 < p.get("premium", 0) <= max_sane)


_positions_cache: Optional[list] = None
_last_positions_fetch = 0.0


EXCHANGE_TYPES = {"NSE": 1, "NFO": 2, "BSE": 3, "BFO": 4, "MCX": 5, "CDS": 13}


def _stream_position_tokens(positions: list):
    """Make sure every open position ticks on the live feed so its P&L can update live."""
    by_exchange: Dict[int, List[str]] = {}
    for p in positions:
        exch = EXCHANGE_TYPES.get(p.get("exchange"))
        if exch and p.get("symboltoken") and int(p.get("netqty") or 0) != 0:
            by_exchange.setdefault(exch, []).append(p["symboltoken"])
    for exch, tokens in by_exchange.items():
        live_engine.ensure_subscribed(exch, tokens)


def _reset_positions_cache():
    global _positions_cache, _last_positions_fetch
    _positions_cache, _last_positions_fetch = None, 0.0


@app.get("/api/positions")
async def get_positions(_: bool = Depends(require_admin)):
    """Fetch positions from Angel One (cached for 3s)."""
    global _positions_cache, _last_positions_fetch
    if not smart_client.authenticated or not smart_client.smart_api:
        return {"status": "error", "message": "Broker not connected", "data": []}

    if _positions_cache is not None and time.time() - _last_positions_fetch < 3:
        return {"status": "success", "data": _positions_cache, "cached": True}

    try:
        resp = smart_client.smart_api.position()
        if resp and (resp.get("errorCode") == "AG8001" or resp.get("message") == "Invalid Token"):
            logger.warning("Angel One token expired (AG8001). Re-authenticating...")
            if await connect_broker():
                resp = smart_client.smart_api.position()

        if resp and (resp.get("status") or resp.get("success")):
            _positions_cache = resp.get("data") or []
            _last_positions_fetch = time.time()
            _stream_position_tokens(_positions_cache)
            return {"status": "success", "data": _positions_cache, "cached": False}
        msg = resp.get("message", "Unknown error") if resp else "Empty response"
        return {"status": "error", "message": msg, "data": []}
    except Exception as e:
        logger.error(f"Error fetching positions: {e}")
        return {"status": "error", "message": str(e), "data": []}


# ---------- Position builder ----------
class TradeLeg(BaseModel):
    token: str
    action: str
    lots: int
    closing: bool = False  # reduces an existing position (adjustments from the doctor)


class TradeRequest(BaseModel):
    index: str
    product: str = "NRML"
    legs: List[TradeLeg]
    client_ref: Optional[str] = None
    adjust: bool = False  # doctor adjustment: re-check the legs against fresh positions first


_funds_cache: Dict[str, Any] = {"at": 0.0, "data": None}
_margin_cache: Dict[str, Any] = {}
_trade_lock = asyncio.Lock()
_recent_trades: Dict[str, Dict[str, Any]] = {}  # client_ref -> result, so a double tap places nothing twice


def _broker_ready():
    if not smart_client.authenticated or not smart_client.smart_api:
        raise HTTPException(status_code=409, detail="Broker not connected")


def _india_holiday_today(now: datetime) -> bool:
    today = now.date().isoformat()
    return any(e["impact"] == "holiday" and e.get("country") == "IN" and e["date"] == today
               for e in events.upcoming_events(1)["events"])


# Orders are allowed until 15:40 (set ORDER_CLOSE=HH:MM in .env to change); the broker has the final say
ORDER_CLOSE = tuple(int(x) for x in os.getenv("ORDER_CLOSE", "15:40").split(":"))


def _market_open_for_orders(now: datetime) -> bool:
    return (is_trading_day(now) and MARKET_OPEN <= _hm(now) < ORDER_CLOSE
            and not _india_holiday_today(now))


def _index_options(index: str) -> List[Dict]:
    return smart_client.nifty_options if index == "NIFTY" else smart_client.sensex_options


def _resolve_legs(index: str, req: TradeRequest) -> List[Dict[str, Any]]:
    # Any live expiry of the index: the doctor may close a position in a later expiry
    instruments = trade.instrument_map(_index_options(index))
    try:
        return trade.validate_legs([l.dict() for l in req.legs], instruments)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


def _product(product: str) -> str:
    p = trade.PRODUCTS.get(product.upper())
    if not p:
        raise HTTPException(status_code=400, detail="Product must be NRML or MIS")
    return p


HEDGE_MARGIN_TTL = 300   # margin of a spread barely moves within minutes
HEDGE_SCAN_TTL = 30
_hedge_margin_cache: Dict[str, Dict[str, Any]] = {}
_hedge_scan_cache: Dict[str, Dict[str, Any]] = {}
_hedge_scan_running: Dict[str, "asyncio.Future"] = {}


_margin_api_lock = threading.Lock()
_margin_api_last = 0.0
MARGIN_API_GAP = 0.4  # Angel rejects bursts on the margin API ("exceeding access rate")


def angel_margin_sync(payload: Dict[str, Any]) -> Dict[str, Any]:
    """One margin call at a time with a gap between calls; one retry after a rate-limit refusal."""
    global _margin_api_last
    with _margin_api_lock:
        for attempt in range(2):
            wait = MARGIN_API_GAP - (time.time() - _margin_api_last)
            if wait > 0:
                time.sleep(wait)
            try:
                resp = smart_client.smart_api.getMarginApi(payload)
                _margin_api_last = time.time()
                return trade.parse_margin(resp)
            except Exception as e:
                _margin_api_last = time.time()
                if attempt == 0 and "rate" in str(e).lower():
                    time.sleep(1.5)
                    continue
                raise


def _spread_margin_sync(index: str, sell_token: str, buy_token: str, lot: int) -> Optional[float]:
    key = f"{index}|{sell_token}|{buy_token}|{lot}"
    hit = _hedge_margin_cache.get(key)
    if hit and time.time() - hit["at"] < HEDGE_MARGIN_TTL:
        return hit["value"]
    if not smart_client.authenticated or not smart_client.smart_api:
        return None
    legs = [{"token": sell_token, "action": "SELL", "qty": lot}, {"token": buy_token, "action": "BUY", "qty": lot}]
    try:
        value = angel_margin_sync(trade.margin_request(legs, trade.EXCHANGE[index], trade.PRODUCTS["NRML"]))["required"]
    except Exception as e:
        logger.warning(f"Hedge margin failed: {e}")
        return None  # not cached: the next scan tries again
    if len(_hedge_margin_cache) > 2000:
        _hedge_margin_cache.clear()
    _hedge_margin_cache[key] = {"at": time.time(), "value": value}
    return value


def _hedge_scan_sync(index: str, opt_type: str, sell_row: Dict, chain: List[Dict], lot: int) -> Dict[str, Any]:
    side = "call" if opt_type == "CE" else "put"
    cands = trade.hedge_candidates(chain, opt_type, sell_row["strike"])
    margins = {c["strike"]: _spread_margin_sync(index, sell_row[f"{side}_token"], c[f"{side}_token"], lot) for c in cands}
    return trade.score_hedges(sell_row, opt_type, cands, lot, margins)


async def hedge_scan(index: str, opt_type: str, sell_strike: float, chain: List[Dict], lot: int) -> Optional[Dict[str, Any]]:
    """Scan hedges for one sold strike (cached; the broker calls run off the event loop)."""
    sell_row = next((r for r in chain if r["strike"] == sell_strike), None)
    if not sell_row or not lot:
        return None
    key = f"{index}|{opt_type}|{sell_strike}"
    hit = _hedge_scan_cache.get(key)
    if hit and time.time() - hit["at"] < HEDGE_SCAN_TTL:
        return hit["data"]
    running = _hedge_scan_running.get(key)
    if running:
        return await running
    loop = asyncio.get_event_loop()
    fut = loop.run_in_executor(None, _hedge_scan_sync, index, opt_type, sell_row, chain, lot)
    _hedge_scan_running[key] = fut
    try:
        data = await fut
    finally:
        _hedge_scan_running.pop(key, None)
    if len(_hedge_scan_cache) > 200:
        _hedge_scan_cache.clear()
    _hedge_scan_cache[key] = {"at": time.time(), "data": data}
    return data


def _trade_context(index: str):
    snap = market_state.get(index.lower(), {})
    options = smart_client.get_nearest_expiry_options(index)
    iv = (snap.get("atm_iv") or 0) / 100.0 or DEFAULT_IV
    chain = trade.expiry_chain(options, live_engine.live_prices, live_engine.live_oi, snap.get("spot"),
                               iv, smart_client.get_time_to_expiry_years(index),
                               forward=snap.get("synthetic_future"))
    lot = next((int(o.get("lotsize") or 0) for o in options if o.get("lotsize")), 0)
    return snap, options, chain, lot


@app.get("/api/trade/hedges/{index}")
async def trade_hedges(index: str, type: str, strike: float):
    """Every hedge for one sold strike with credit, max loss, margin and ROI, and the recommended one."""
    index = _check_index(index)
    if type not in ("CE", "PE"):
        raise HTTPException(status_code=400, detail="type must be CE or PE")
    _, _, chain, lot = _trade_context(index)
    data = await hedge_scan(index, type, strike, chain, lot)
    if not data:
        raise HTTPException(status_code=404, detail="No live price for that strike")
    return data


@app.get("/api/trade/suggest/{index}")
async def trade_suggest(index: str = "NIFTY", bias: str = "auto"):
    """Market read, the option chain and suggested spreads for the position builder."""
    index = _check_index(index)
    snap, options, chain, lot = _trade_context(index)
    auto_bias = trade.bias_from_pcr(snap.get("pcr"))
    use_bias = bias if bias in trade.TEMPLATES else auto_bias
    atm = snap.get("atm_strike")
    instruments = trade.instrument_map(options)
    expiry = smart_client.get_expiry_date(index)
    now = now_ist()

    spot = snap.get("spot") or 0
    days = ((expiry - now.date()).days + 1) if expiry else 1
    upcoming = events.upcoming_events(max(2, min(days, 14)))["events"]

    # Market read: how strong is the case, and what does that mean for size and setup
    buildup = compute_buildup(index)
    vol = insights.straddle_state(straddle_history.get(index, []))
    closing = closing_tracker.latest(index, now)
    overnight = insights.overnight_risks(now, upcoming)
    insight = insights.conviction(
        snap.get("pcr"), insights.pcr_change(pcr_history.get(index, [])),
        buildup["bull_share"] if buildup.get("flow_total") else None,
        snap.get("change"), closing, auto_bias, overnight, vol,
        (trade.PCR_BEARISH, trade.PCR_BULLISH), trend_engine.result.get(index))
    walls = {t: insights.oi_wall(chain, t, spot) for t in ("PE", "CE")} if spot else {}
    insight.update(vol=vol, closing=closing, overnight=overnight, walls=walls)

    strategies = trade.build_strategies(use_bias, chain, atm) if chain and atm else []
    wall_st = trade.wall_strategy(use_bias, chain, walls)
    if wall_st:
        strategies.insert(1, wall_st)
    for st in strategies:
        sold = {l["type"]: l["strike"] for l in st["legs"] if l["action"] == "SELL"}
        for leg in st["legs"]:
            if leg.get("smart") and leg["type"] in sold:
                # Never wait for a scan here (8 margin calls); start it and use it on the next poll
                key = f"{index}|{leg['type']}|{sold[leg['type']]}"
                hit = _hedge_scan_cache.get(key)
                if hit is None or time.time() - hit["at"] >= HEDGE_SCAN_TTL:
                    if key not in _hedge_scan_running:
                        asyncio.ensure_future(hedge_scan(index, leg["type"], sold[leg["type"]], chain, lot))
                    leg["smart_pending"] = hit is None
                scan = hit["data"] if hit else None
                if scan and scan["recommended"] is not None:
                    leg["strike"] = scan["recommended"]
                    leg["roi_basis"] = scan["basis"]
    strategies = trade.dedupe_strategies(strategies)

    em = snap.get("expected_move")
    for st in strategies:
        st["tags"] = [t for l in st["legs"] for t in insights.leg_tags(l, walls, spot, em)]
    by_id = {st["id"]: st for st in strategies}
    behind_wall = lambda st: all(t["ok"] for t in st["tags"] if t["kind"] == "wall")
    rec_id = insights.RECOMMENDED_IDS[use_bias][insight["setup"]]
    if insight["setup"] == "closer" and (rec_id not in by_id or not behind_wall(by_id[rec_id])):
        # Strong case, but the closer strike sits inside the OI wall: sell at the wall instead
        rec_id = "wall" if "wall" in by_id else insights.RECOMMENDED_IDS[use_bias]["smart"]
    if rec_id not in by_id:
        rec_id = insights.RECOMMENDED_IDS[use_bias]["smart"]
    for st in strategies:
        st["recommended"] = st["id"] == rec_id
    strategies.sort(key=lambda st: not st["recommended"])
    warnings = trade.build_warnings(snap, market_state.get("vix", {}).get("value"), expiry, now,
                                    upcoming, _market_open_for_orders(now))
    return {
        "index": index,
        "spot": snap.get("spot"),
        "atm_strike": atm,
        "pcr": snap.get("pcr"),
        "bias_auto": auto_bias,
        "bias": use_bias,
        "bands": {"bullish": trade.PCR_BULLISH, "bearish": trade.PCR_BEARISH},
        "expiry": expiry.isoformat() if expiry else None,
        "dte": snap.get("dte"),
        "t_years": smart_client.get_time_to_expiry_years(index),
        "atm_iv": snap.get("atm_iv"),
        "expected_move": snap.get("expected_move"),
        "lot_size": lot,
        "gap": INDEX_CONFIG[index]["gap"],
        "max_lots": trade.MAX_LOTS_PER_LEG,
        "market_open": _market_open_for_orders(now),
        "chain": trade.chain_for_ui(chain, instruments),
        "strategies": strategies,
        "hedge_tolerance": trade.HEDGE_ROI_TOLERANCE,
        "insight": insight,
        "warnings": warnings,
        "timestamp": now.isoformat(),
    }


@app.get("/api/trade/funds")
async def trade_funds(_: bool = Depends(require_admin)):
    """Available margin from Angel One (cached 10s)."""
    _broker_ready()
    if _funds_cache["data"] and time.time() - _funds_cache["at"] < 10:
        return _funds_cache["data"]
    try:
        data = trade.parse_funds(smart_client.smart_api.rmsLimit())
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not read funds: {e}")
    _funds_cache.update(at=time.time(), data=data)
    return data


_member_margin_at = [0.0]


@app.post("/api/trade/margin")
async def trade_margin(req: TradeRequest, request: Request):
    """Margin Angel One would block for these legs together (hedge benefit included)."""
    _broker_ready()
    index = _check_index(req.index)
    legs = _resolve_legs(index, req)
    product = _product(req.product)
    key = f"{product}|" + "|".join(sorted(f"{l['token']}:{l['action']}:{l['qty']}" for l in legs))
    hit = _margin_cache.get(key)
    if hit and time.time() - hit["at"] < (20 if is_owner(request) else 120):
        return hit["data"]
    # Customers share the owner's Angel rate limit: at most one fresh margin call every 2 s between them,
    # so the owner's positions and exits never get starved
    if not is_owner(request):
        if time.time() - _member_margin_at[0] < 2.0:
            raise HTTPException(status_code=429, detail="Margin is busy, try again in a moment")
        _member_margin_at[0] = time.time()
    try:
        data = await asyncio.get_event_loop().run_in_executor(
            None, angel_margin_sync, trade.margin_request(legs, trade.EXCHANGE[index], product))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not get margin: {e}")
    if len(_margin_cache) > 300:
        _margin_cache.clear()
    _margin_cache[key] = {"at": time.time(), "data": data}
    return data


@app.post("/api/trade/execute")
async def trade_execute(req: TradeRequest, _: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    """Place the position: hedges (BUY) first, SELLs only after every hedge is filled."""
    _broker_ready()
    index = _check_index(req.index)
    legs = _resolve_legs(index, req)
    product = _product(req.product)
    if not _market_open_for_orders(now_ist()):
        raise HTTPException(status_code=409, detail="Market is closed")

    ref = (req.client_ref or "")[:64]
    if ref and ref in _recent_trades:
        return _recent_trades[ref]
    if req.adjust:
        _reset_positions_cache()
        fresh = await get_positions(True)
        if fresh.get("status") != "success":
            raise HTTPException(status_code=502, detail="Could not re-read positions. Try again.")
        problem = doctor.check_against_positions(
            [dict(l.dict()) for l in req.legs], fresh["data"], {l["token"]: l["lot_size"] for l in legs})
        if problem:
            raise HTTPException(status_code=409, detail=problem)
    if _trade_lock.locked():
        raise HTTPException(status_code=409, detail="Another order is being placed")
    async with _trade_lock:
        logger.info("Placing position: " + ", ".join(f"{l['action']} {l['qty']} {l['symbol']}" for l in legs))
        result = await trade.OrderExecutor(smart_client.smart_api).execute(
            legs, trade.EXCHANGE[index], product, trade.FREEZE_QTY[index])
        logger.info(f"Position result: {result['message']}")
    _reset_positions_cache()
    _funds_cache["data"] = None
    if ref:
        if len(_recent_trades) > 50:
            _recent_trades.clear()
        _recent_trades[ref] = result
    return result


# ---------- Exit all ----------
EXIT_MAX_LOTS = 1000  # exits only reduce risk; the freeze-quantity slicing still applies


async def _exit_plan() -> Dict[str, Any]:
    """Orders that flatten every open NIFTY/SENSEX option position, grouped by index and product."""
    for attempt in range(4):
        _reset_positions_cache()
        pos = await get_positions(True)
        if pos.get("status") == "success":
            break
        await asyncio.sleep(1.5)  # usually Angel's "exceeding access rate": wait and read again
    if pos.get("status") != "success":
        raise HTTPException(status_code=502, detail=pos.get("message") or "Could not read positions")
    instruments = trade.instrument_map(smart_client.nifty_options + smart_client.sensex_options)
    legs = doctor.parse_legs(pos["data"], instruments, live_engine.live_prices)
    known = {l["token"] for l in legs}
    skipped = [p.get("tradingsymbol") for p in pos["data"]
               if int(float(p.get("netqty") or 0)) != 0 and str(p.get("symboltoken")) not in known]
    groups: Dict[str, Dict[str, Any]] = {}
    for l in legs:
        if l["lots"] < 1:
            skipped.append(l["symbol"] + " (part lot)")
            continue
        g = groups.setdefault(f"{l['index']}|{l['product']}", {"index": l["index"], "product": l["product"], "legs": []})
        g["legs"].append({"token": l["token"], "symbol": l["symbol"], "action": "BUY" if l["qty"] < 0 else "SELL",
                          "lots": l["lots"], "qty": abs(l["qty"]), "ltp": l["ltp"]})
    pnl = sum(float(p.get("pnl") or 0) for p in pos["data"] if int(float(p.get("netqty") or 0)) != 0)
    plan = sorted(groups.values(), key=lambda g: (g["index"], g["product"]))
    sig = "|".join(sorted(f"{l['token']}:{l['action']}:{l['lots']}" for g in plan for l in g["legs"]))
    return {"groups": plan, "skipped": skipped, "open_pnl": round(pnl, 2), "signature": sig}


class ExitAllRequest(BaseModel):
    signature: str
    client_ref: Optional[str] = None


@app.get("/api/trade/exit-all")
async def exit_all_preview(_: bool = Depends(require_admin)):
    _broker_ready()
    plan = await _exit_plan()
    plan["market_open"] = _market_open_for_orders(now_ist())
    return plan


@app.post("/api/trade/exit-all")
async def exit_all(req: ExitAllRequest, _: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    """Close every open option position: in each group the buy-backs go first, then the hedges are sold."""
    _broker_ready()
    if not _market_open_for_orders(now_ist()):
        raise HTTPException(status_code=409, detail="Market is closed")
    ref = (req.client_ref or "")[:64]
    if ref and ref in _recent_trades:
        return _recent_trades[ref]
    if _trade_lock.locked():
        raise HTTPException(status_code=409, detail="Another order is being placed")
    async with _trade_lock:
        plan = await _exit_plan()
        if plan["signature"] != req.signature:
            raise HTTPException(status_code=409, detail="Positions changed since you opened this. Review the list again.")
        if not plan["groups"]:
            raise HTTPException(status_code=409, detail="No open positions to exit")
        out = await _execute_exit(plan)
    if ref:
        _recent_trades[ref] = out
    return out


async def _execute_exit(plan: Dict[str, Any]) -> Dict[str, Any]:
    """Place the exit orders of a plan. The caller holds _trade_lock."""
    results = []
    for g in plan["groups"]:
        instruments = trade.instrument_map(_index_options(g["index"]))
        legs = trade.validate_legs(g["legs"], instruments, max_lots=EXIT_MAX_LOTS)
        logger.info(f"Exit all {g['index']} {g['product']}: " + ", ".join(f"{l['action']} {l['qty']} {l['symbol']}" for l in legs))
        r = await trade.OrderExecutor(smart_client.smart_api).execute(
            legs, trade.EXCHANGE[g["index"]], trade.PRODUCTS[g["product"]], trade.FREEZE_QTY[g["index"]])
        results.append({"index": g["index"], "product": g["product"], **r})
    _reset_positions_cache()
    _funds_cache["data"] = None
    ok = all(r["ok"] for r in results)
    return {"ok": ok, "message": "All positions exited." if ok else "Some orders did not go through. Check below and your positions.",
            "orders": [o for r in results for o in r["orders"]], "groups": results}


# ---------- Position doctor + AI review ----------
def _market_read(index: str, now: datetime) -> Dict[str, Any]:
    """What the doctor and the AI need about one index."""
    snap, options, chain, lot = _trade_context(index)
    spot = snap.get("spot") or 0
    walls = {t: insights.oi_wall(chain, t, spot) for t in ("PE", "CE")} if spot else {}
    upcoming = events.upcoming_events(3)["events"]
    return {
        "spot": spot,
        "change_pct": snap.get("change"),
        "iv": (snap.get("atm_iv") or 0) / 100.0 or DEFAULT_IV,
        "atm_iv_pct": snap.get("atm_iv"),
        "expected_move": snap.get("expected_move"),
        "pcr": snap.get("pcr"),
        "pcr_change_30m": insights.pcr_change(pcr_history.get(index, [])),
        "bands": (trade.PCR_BEARISH, trade.PCR_BULLISH),
        "walls": walls,
        "vol": insights.straddle_state(straddle_history.get(index, [])),
        "closing": closing_tracker.latest(index, now),
        "overnight": insights.overnight_risks(now, upcoming),
        "nearest": smart_client.get_expiry_date(index),
        "chain": chain,
        "events": upcoming,
    }


async def _doctor_report() -> Dict[str, Any]:
    pos = await get_positions(True)
    if pos.get("status") != "success":
        raise HTTPException(status_code=409, detail=pos.get("message") or "Positions unavailable")
    now = now_ist()
    instruments = trade.instrument_map(smart_client.nifty_options + smart_client.sensex_options)
    legs = doctor.parse_legs(pos["data"], instruments, live_engine.live_prices)
    sides = doctor.group_sides(legs)
    reads = {i: _market_read(i, now) for i in {s["index"] for s in sides}}
    reports = [doctor.diagnose(s, reads[s["index"]], now) for s in sides]
    return {"sides": reports, "summary": doctor.summary(reports), "reads": reads, "now": now}


ai_budget = ai_review.DailyBudget("ai_usage.json")
_ai_job: Dict[str, Any] = {"status": "idle", "result": None, "meta": None, "error": None, "at": None}


def _ai_snapshot(report: Dict[str, Any]) -> Dict[str, Any]:
    """Compact JSON for the AI: no tokens or option chains, just what a trader would look at."""
    sides = []
    for r in report["sides"]:
        sides.append({
            "id": r["id"], "index": r["index"], "expiry": r["expiry"], "type": r["type"], "product": r["product"],
            "doctor_status": r["status"], "doctor_checks": [c["text"] for c in r["checks"]], "metrics": r["metrics"],
            "legs": [{"strike": l["strike"], "side": l["side"], "lots": l["lots"], "lot_size": l["lot_size"],
                      "entry": l["avg"], "ltp": l["ltp"], "delta": l.get("delta")} for l in r["legs"]],
            "doctor_actions": [{"label": a["label"], "note": a["note"], "net_inr": a.get("net")} for a in r["actions"]],
        })
    markets = {}
    for i, m in report["reads"].items():
        markets[i] = {k: m.get(k) for k in ("spot", "change_pct", "atm_iv_pct", "expected_move", "pcr",
                                            "pcr_change_30m", "walls", "vol", "closing", "overnight")}
        markets[i]["nearest_expiry"] = m["nearest"].isoformat() if m.get("nearest") else None
    first = next(iter(report["reads"].values()), {})
    return {
        "now_ist": report["now"].strftime("%a %d %b %Y %H:%M"),
        "market_open": _market_open_for_orders(report["now"]),
        "india_vix": market_state.get("vix", {}).get("value"),
        "gift_nifty": market_state.get("gift_nifty", {}).get("value"),
        "pcr_bands": {"bearish_below": trade.PCR_BEARISH, "bullish_above": trade.PCR_BULLISH},
        "events_next_3_days": [{k: e.get(k) for k in ("date", "time", "country", "title", "impact")} for e in first.get("events", [])],
        "markets": markets,
        "sides": sides,
    }


async def _run_ai_job(snapshot: Dict[str, Any]):
    day = today_str()
    try:
        result, meta = await asyncio.get_event_loop().run_in_executor(None, ai_review.review, snapshot)
        ai_budget.add(day, meta.get("cost_inr", 0))
        _ai_job.update(status="done", result=result, meta=meta, error=None, at=now_ist().isoformat())
        logger.info(f"AI review done in {meta['seconds']}s, ~₹{meta['cost_inr']}")
    except Exception as e:
        logger.warning(f"AI review failed: {e}")
        _ai_job.update(status="error", error=str(e)[:300], at=now_ist().isoformat())


def _ai_state() -> Dict[str, Any]:
    return {"configured": ai_review.configured(), "model": ai_review.MODEL,
            "budget": ai_budget.state(today_str()), **_ai_job}


@app.get("/api/doctor")
async def get_doctor(_: bool = Depends(require_admin)):
    """Per side of the live positions: hold / watch / act / book, the reasons and ready adjustments."""
    report = await _doctor_report()
    return {"sides": report["sides"], "summary": report["summary"],
            "market_open": _market_open_for_orders(report["now"]), "ai": _ai_state(),
            "timestamp": report["now"].isoformat()}


@app.get("/api/doctor/ai")
async def get_ai_review(_: bool = Depends(require_admin)):
    return _ai_state()


@app.post("/api/doctor/ai")
async def start_ai_review(_: bool = Depends(require_admin)):
    """Start an AI review in the background (it can take a minute); poll GET for the result."""
    if not ai_review.configured():
        raise HTTPException(status_code=409, detail="AI is off: add ANTHROPIC_API_KEY to the server .env")
    if _ai_job["status"] == "running":
        return _ai_state()
    if not ai_budget.allowed(today_str()):
        raise HTTPException(status_code=429, detail=f"Daily AI limit reached ({ai_budget.limit} reviews)")
    report = await _doctor_report()
    if not report["sides"]:
        raise HTTPException(status_code=409, detail="No open positions to review")
    _ai_job.update(status="running", error=None, started=now_ist().isoformat())
    asyncio.ensure_future(_run_ai_job(_ai_snapshot(report)))
    return _ai_state()


# ---------- WebSocket ----------
@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    """Real-time market data WebSocket: logged-in customers with an active plan, and the owner."""
    u = accounts_db.user_for(websocket.query_params.get("session"))
    if not (u and u["active"]) and not _admin_token_ok(websocket.query_params.get("admin")):
        await websocket.close(code=4401)
        return
    await websocket.accept()
    connected_clients.append(websocket)
    logger.info(f"WebSocket client connected. Total: {len(connected_clients)}")
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        if websocket in connected_clients:
            connected_clients.remove(websocket)
        logger.info(f"WebSocket client disconnected. Total: {len(connected_clients)}")


# ---------- Entry point (must stay at the end so every route is registered) ----------
if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=BACKEND_PORT, reload=True)


# ---------- Phone notifications (web push), P&L limits, background guard ----------
push_hub = push.PushHub()
alert_engine = server_alerts.AlertEngine()
pnl_history = server_alerts.PnlHistory()
pnl_limits = server_alerts.PnlLimits()
_doctor_status: Dict[str, str] = {}


def _notify(kind: str, title: str, body: str, tag: str, urgent: bool = False, silent: bool = False):
    """Send to every subscribed phone in the background; never blocks the caller."""
    if not push_hub.subs:
        return
    asyncio.get_event_loop().run_in_executor(None, push_hub.send, kind, title, body, tag, urgent, None, silent)


PNL_LIVE_SECONDS = max(60, int(float(os.getenv("PNL_LIVE_MIN", "5")) * 60))
_pnl_live = {"at": 0.0, "pnl": None}


def _push_live_pnl(state: Optional[Dict[str, Any]], now: datetime):
    """Lock-screen P&L: one notification (same tag) replaced every few minutes while positions are open."""
    if not state or not any(s["prefs"].get("pnllive") for s in push_hub.subs):
        return
    t = now.timestamp()
    if not state["open"]:
        if _pnl_live["pnl"] is not None:  # positions just closed: show the final figure once
            _pnl_live["pnl"] = None
            sign = "+" if state["pnl"] >= 0 else "-"
            _notify("pnllive", f"P&L {sign}₹{abs(state['pnl']):,.0f} · all closed", f"Final for today · {now:%H:%M}", "pnl-live", silent=True)
        return
    if t - _pnl_live["at"] < PNL_LIVE_SECONDS:
        return
    _pnl_live.update(at=t, pnl=state["pnl"])
    sign = "+" if state["pnl"] >= 0 else "-"
    spots = []
    for idx in ("NIFTY", "SENSEX"):
        sp = market_state.get(idx.lower(), {}).get("spot")
        if sp:
            spots.append(f"{idx} {sp:,.0f}")
    body = f"{state['open']} open · " + " · ".join(spots + [f"{now:%H:%M}"])
    _notify("pnllive", f"P&L {sign}₹{abs(state['pnl']):,.0f}", body, "pnl-live", silent=True)


def _push_market_alerts(data: Dict[str, Any]):
    try:
        for a in alert_engine.evaluate(data, pcr_history, time.time()):
            logger.info(f"Alert: {a['title']}")
            _notify(a["kind"], a["title"], a["body"], a["key"], a["urgent"])
    except Exception as e:
        logger.warning(f"Market alerts failed: {e}")


def _live_pnl(positions: List[Dict]) -> Dict[str, Any]:
    """Day P&L with LTPs moved to the live feed (same as the Positions card)."""
    total, open_count = 0.0, 0
    for p in positions:
        try:
            qty = int(p.get("netqty") or 0)
            pnl = float(p.get("pnl") or 0)
            rest = float(p.get("ltp") or 0)
        except (TypeError, ValueError):
            continue
        live = live_engine.live_prices.get(str(p.get("symboltoken")))
        if live and qty and rest:
            pnl += qty * (live - rest)
        total += pnl
        open_count += 1 if qty else 0
    return {"pnl": round(total, 2), "open": open_count, "rows": len(positions)}


AUTO_EXIT_RETRY_S = 180  # keep retrying a failed auto exit for this long
_auto_exit_pending: Dict[str, Any] = {}


async def _auto_exit(reason: str):
    """Exit everything; if it cannot (rate limit, lock, error) it stays armed and the guard retries."""
    if not _market_open_for_orders(now_ist()):
        _notify("pnl", "Auto exit skipped", f"{reason}, but the market is closed. Exit from the app.", "auto-exit", True)
        _auto_exit_pending.clear()
        return
    if not _auto_exit_pending:
        _auto_exit_pending.update(reason=reason, until=time.time() + AUTO_EXIT_RETRY_S, tries=0)
    _auto_exit_pending["tries"] += 1
    if _trade_lock.locked():
        return  # another order is going through; try again on the next tick
    try:
        async with _trade_lock:
            plan = await _exit_plan()
            if not plan["groups"]:
                logger.info(f"Auto exit ({reason}): nothing open")
                _auto_exit_pending.clear()
                return
            out = await _execute_exit(plan)
    except Exception as e:
        detail = getattr(e, "detail", None) or str(e)
        logger.warning(f"Auto exit ({reason}) try {_auto_exit_pending['tries']} failed: {detail}")
        if time.time() > _auto_exit_pending["until"]:
            _notify("pnl", "⚠️ Auto exit FAILED: exit manually", f"{reason}, but exit failed: {detail}", "auto-exit", True)
            _auto_exit_pending.clear()
        return
    logger.info(f"Auto exit ({reason}): {out['message']}")
    _notify("pnl", "Auto exit done" if out["ok"] else "Auto exit: check positions", out["message"], "auto-exit", True)
    if out["ok"] or time.time() > _auto_exit_pending["until"]:
        _auto_exit_pending.clear()


async def _check_pnl(now: datetime):
    pos = await get_positions(True)
    if pos.get("status") != "success":
        return None
    state = _live_pnl(pos["data"])
    if not state["open"]:
        return state
    await _limit_hit(state)
    return state


async def _limit_hit(state: Dict[str, Any]):
    hit = pnl_limits.check(state["pnl"], today_str())
    if hit:
        lim = pnl_limits.data[hit]
        word = "Target" if hit == "target" else "Stop-loss"
        sign = "+" if state["pnl"] >= 0 else "-"
        body = f"P&L {sign}₹{abs(state['pnl']):,.0f} reached the {word.lower()} of ₹{lim:,.0f}."
        auto = pnl_limits.data.get("auto_exit")
        _notify("pnl", f"{word} hit" + (": exiting all" if auto else ""), body + ("" if auto else " Exit from the app."),
                f"pnl-{hit}", True)
        logger.info(f"P&L {hit} hit at {state['pnl']}")
        if auto:
            await _auto_exit(f"{word} hit")


async def _check_doctor():
    report = await _doctor_report()
    seen = set()
    for r in report["sides"]:
        seen.add(r["id"])
        prev = _doctor_status.get(r["id"])
        if r["status"] in ("act", "book") and prev not in (None, r["status"]) and doctor.RANK.get(r["status"], 0) > doctor.RANK.get(prev, 0):
            first = (r["checks"] or [{}])[0].get("text", "")
            title = f"{r['index']} {r['type']} {'needs action' if r['status'] == 'act' else 'ready to book'}"
            _notify("doctor", title, first, f"doctor-{r['id']}", r["status"] == "act")
        _doctor_status[r["id"]] = r["status"]
    for k in list(_doctor_status):
        if k not in seen:
            del _doctor_status[k]


async def pnl_fast_loop():
    """Every second: P&L limits from the last positions read (refreshed by the guard every 5s) and
    live prices, so a quick touch of the target or stop-loss is not missed between reads."""
    while True:
        await asyncio.sleep(1)
        try:
            now = now_ist()
            if not _market_open_for_orders(now):
                continue
            if _auto_exit_pending:
                if int(time.time()) % 3 == 0:
                    await _auto_exit(_auto_exit_pending["reason"])
                continue
            limits = pnl_limits.data.get("target") or pnl_limits.data.get("stoploss")
            if not limits or _positions_cache is None or time.time() - _last_positions_fetch > 15:
                continue
            state = _live_pnl(_positions_cache)
            if state["open"]:
                await _limit_hit(state)
        except Exception as e:
            logger.warning(f"P&L fast check: {e}")


async def guard_loop():
    """Every 5s in market hours: P&L target / stop-loss; every 30s: doctor status for push."""
    tick = 0
    while True:
        await asyncio.sleep(5)
        tick += 1
        try:
            now = now_ist()
            if not (smart_client.authenticated and smart_client.smart_api) or not _market_open_for_orders(now):
                continue
            limits = pnl_limits.data.get("target") or pnl_limits.data.get("stoploss")
            state = await _check_pnl(now) if limits or (push_hub.subs and tick % 6 == 0) else None
            if tick % 6 == 0:
                _push_live_pnl(state, now)
            if tick % 12 == 0 and _hm(now) <= (15, 30):  # MTM curve, one point a minute
                if state is None:
                    pos = await get_positions(True)
                    state = _live_pnl(pos.get("data") or []) if pos.get("status") == "success" else None
                if state is not None:  # from 09:15 every day, flat at 0 until the first trade
                    pnl_history.add(today_str(), now.strftime("%H:%M"), state["pnl"])
            if push_hub.subs and tick % 6 == 0 and (state is None or state["open"]):
                await _check_doctor()
        except HTTPException:
            pass
        except Exception as e:
            logger.warning(f"Guard loop: {e}")


# ---------- Paper algo (ATM iron fly; never places orders) ----------
algo_engine = algo.PaperAlgo()
_algo_events = {"at": 0.0, "text": None}


def _algo_market(index: str) -> Optional[Dict[str, Any]]:
    snap = market_state.get(index.lower(), {})
    if not snap.get("spot") or not snap.get("atm_strike"):
        return None
    _, _, chain, lot = _trade_context(index)
    if not chain or not lot:
        return None
    return {"index": index, "spot": snap["spot"], "atm": snap["atm_strike"], "gap": INDEX_CONFIG[index]["gap"],
            "straddle": snap.get("straddle_premium"), "vwap": snap.get("vwap"), "lot": lot,
            "chain": {r["strike"]: r for r in chain}}


def _algo_expiry_index() -> str:
    n, s = smart_client.get_expiry_date("NIFTY"), smart_client.get_expiry_date("SENSEX")
    return "SENSEX" if n and s and s < n else "NIFTY"


def _algo_event_today(now: datetime) -> Optional[str]:
    """A high-impact event today inside market hours (or untimed), cached for a minute."""
    if time.time() - _algo_events["at"] > 60:
        today = now.date().isoformat()
        hit = None
        try:
            for e in events.upcoming_events(1)["events"]:
                # Only events still ahead in market hours: one that already came out is priced in
                if (e.get("date") == today and e.get("impact") == "high"
                        and (not e.get("time") or now.strftime("%H:%M") <= e["time"] <= "15:30")):
                    hit = f"{e.get('title', 'event')}{' at ' + e['time'] if e.get('time') else ''}"
                    break
        except Exception as ex:
            logger.warning(f"Algo events: {ex}")
        _algo_events.update(at=time.time(), text=hit)
    return _algo_events["text"]


def _algo_margin(index: str, legs: List[Dict], qty: int) -> Optional[float]:
    """Broker margin for the paper legs (read-only margin API); None without a broker session."""
    if not (smart_client.authenticated and smart_client.smart_api):
        return None
    payload = trade.margin_request([{**l, "qty": qty} for l in legs], trade.EXCHANGE[index], trade.PRODUCTS["NRML"])
    return angel_margin_sync(payload).get("required")


def _algo_send(notes: List[Dict]):
    for n in notes:
        _notify("algo", n["title"], n["body"], "algo", n.get("urgent", False))


# ---------- Timed / early-warning alerts (market_watch.py) ----------
watch = market_watch.MarketWatch()


def _daily_summary() -> str:
    parts = []
    for idx in ("nifty", "sensex"):
        sn = market_state.get(idx, {})
        if sn.get("spot"):
            parts.append(f"{idx.upper()} {sn['spot']:,.0f} ({sn.get('change', 0):+.2f}%)")
    return " · ".join(p for p in parts if p) + ". Review open positions and plan tomorrow's trade."


def _watch_send(notes: List[Dict]):
    loop = asyncio.get_event_loop()
    for n in notes:
        logger.info(f"Watch alert: {n['title']}")
        _notify(n["kind"], n["title"], n["body"], n["key"], n.get("urgent", False))
        if n.get("call") and alarm.configured():
            loop.run_in_executor(None, alarm.call, n.get("speech") or n["title"])


async def watch_loop():
    """Every 10s: 15:20 review reminder, GIFT gap alarm, event countdown, writers leaving the walls."""
    while True:
        await asyncio.sleep(10)
        try:
            now = now_ist()
            trading = is_trading_day(now) and not _india_holiday_today(now)
            gn = market_state.get("gift_nifty", {}) or {}
            stale = not gn.get("updated_at") or time.time() - gn["updated_at"] > GIFT_STALE_AFTER
            nifty = market_state.get("nifty", {})
            notes = watch.daily(now, trading, _daily_summary)
            watch.record_gift_close(now, gn.get("value"), nifty.get("spot"), stale)
            notes += watch.gap(now, trading, {**gn, "stale": stale}, nifty.get("spot") or nifty.get("prev_close"))
            notes += watch.events(now, events.upcoming_events(2)["events"])
            if trading and not market_state.get("demo_mode"):
                for idx in ("NIFTY", "SENSEX"):
                    notes += watch.walls(now, idx, market_state.get(idx.lower(), {}).get("spot"), global_chains.get(idx) or [])
            _watch_send(notes)
        except Exception as e:
            logger.warning(f"Watch loop: {e}")


# ---------- Trend: candles + EMA / RSI / Supertrend (indicators.py) ----------
trend_engine = indicators.TrendEngine()
trend_alerts = market_watch.TrendAlerts()
TREND_API_EVERY = 900  # each index/timeframe re-read from the broker every 15 min; live ticks in between


def _short_types(index: str) -> set:
    out = set()
    for p in _positions_cache or []:
        sym = str(p.get("tradingsymbol") or "")
        try:
            qty = int(p.get("netqty") or 0)
        except (TypeError, ValueError):
            continue
        if qty < 0 and sym.startswith(index) and sym[-2:] in ("CE", "PE"):
            out.add(sym[-2:])
    return out


async def trend_loop():
    """Every minute: refresh candles (one broker candle call a minute, each set every 15 min; live ticks between) and trend alerts."""
    loop = asyncio.get_event_loop()
    while True:
        try:
            now = now_ist()
            live = smart_client.authenticated and smart_client.smart_api
            market = is_trading_day(now) and (9, 15) <= _hm(now) <= (15, 35)
            if live:
                await loop.run_in_executor(None, trend_engine.fetch_one, smart_client.smart_api,
                                           {ix: c["token"] for ix, c in INDEX_CONFIG.items()}, now,
                                           TREND_API_EVERY if market else 6 * 3600, logger.warning)
            for index in INDEX_CONFIG:
                res = trend_engine.update(index, now)
                if market and live and not market_state.get("demo_mode"):
                    _watch_send(trend_alerts.check(now, index, res, _short_types(index)))
            if market:
                await loop.run_in_executor(None, trend_engine.save)
        except Exception as e:
            logger.warning(f"Trend loop: {e}")
        # mid-minute: away from the minute-boundary calls (positions, P&L curve) that share Angel's rate limit
        await asyncio.sleep((30 - now_ist().second) % 60 or 60)


@app.get("/api/trend/{index}")
async def get_trend(index: str, series: bool = False):
    index = _check_index(index)
    r = trend_engine.result.get(index)
    now = now_ist()
    if not r or (now - datetime.fromisoformat(r["updated"])).total_seconds() > 5:
        trend_engine.update(index, now)
    return trend_engine.public(index, series)


@app.post("/api/alarm/ack")
async def alarm_ack():
    """Tapping the gap notification stops its repeats (harmless, so no auth)."""
    watch.ack_gap()
    return {"ok": True}


async def algo_loop():
    """Every 5s in market hours: advance the paper algo."""
    while True:
        await asyncio.sleep(5)
        try:
            now = now_ist()
            t = algo_engine.today
            active = algo_engine.data["enabled"] or (t and t.get("status") == "open")
            if (not active or market_state.get("demo_mode") or not is_trading_day(now)
                    or _india_holiday_today(now) or not (MARKET_OPEN <= _hm(now) < (15, 30))):
                continue
            notes = await asyncio.get_event_loop().run_in_executor(
                None, algo_engine.step, now, _algo_market, _algo_expiry_index(),
                market_state.get("vix", {}).get("value"), _algo_event_today(now), _algo_margin)
            algo_engine.save()
            _algo_send(notes)
        except Exception as e:
            logger.warning(f"Algo loop: {e}")


class AlgoEnableRequest(BaseModel):
    enabled: bool


@app.get("/api/algo")
async def algo_state(_: bool = Depends(require_admin)):
    return algo_engine.public()


@app.post("/api/algo/config")
async def algo_config(cfg: Dict[str, Any], _: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    try:
        algo_engine.data["config"] = algo.validate_config(cfg, algo_engine.cfg)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    t = algo_engine.today
    if t and t["status"] in ("done", "skipped") and not t.get("sells") and now_ist().strftime("%H:%M") < algo_engine.cfg["entry_end"]:
        t.update(status="waiting", reason="", wait="")  # new rules reopen today's entry window
    algo_engine.save()
    return algo_engine.public()


@app.post("/api/algo/enable")
async def algo_enable(req: AlgoEnableRequest, _: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    algo_engine.data["enabled"] = req.enabled
    algo_engine.save()
    return algo_engine.public()


@app.post("/api/algo/exit")
async def algo_exit(_: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    notes = algo_engine.exit_now(now_ist(), _algo_market)
    algo_engine.save()
    _algo_send(notes)
    return algo_engine.public()


class PushSubscribeRequest(BaseModel):
    subscription: Dict[str, Any]
    prefs: Dict[str, bool] = {}


class PushEndpointRequest(BaseModel):
    endpoint: str


class PnlLimitsRequest(BaseModel):
    target: Optional[float] = None
    stoploss: Optional[float] = None
    auto_exit: bool = False


class DeviceTrustRequest(BaseModel):
    code: str
    label: str = ""


class DeviceRevokeRequest(BaseModel):
    id: Optional[str] = None  # None = every device


@app.get("/api/auth/device")
async def device_status(x_device_token: Optional[str] = Header(default=None)):
    d = device_guard.check(x_device_token)
    return {"configured": device_guard.configured(), "trusted": bool(d), "id": d["id"] if d else None}


@app.post("/api/auth/device")
async def device_trust(req: DeviceTrustRequest, request: Request):
    """Right security code -> a token that trusts this device for every later action."""
    if not device_guard.configured():
        raise HTTPException(status_code=403, detail="security_code_not_set")
    try:
        out = device_guard.trust(req.code, _client_ip(request), req.label)
    except security.RateLimited as e:
        raise HTTPException(status_code=429, detail=str(e))
    if not out:
        logger.warning(f"Wrong security code from {_client_ip(request)}")
        raise HTTPException(status_code=400, detail="Wrong security code")
    logger.info(f"Device trusted: {req.label[:60]} ({out['id']})")
    return out


@app.get("/api/auth/devices")
async def device_list(_act: bool = Depends(require_action), x_device_token: Optional[str] = Header(default=None)):
    d = device_guard.check(x_device_token)
    return {"devices": device_guard.public(d["id"] if d else None)}


@app.post("/api/auth/devices/revoke")
async def device_revoke(req: DeviceRevokeRequest, _act: bool = Depends(require_action)):
    device_guard.revoke(req.id)
    return {"devices": device_guard.public()}


@app.get("/api/push/key")
async def push_key():
    if not push_hub.available():
        raise HTTPException(status_code=503, detail="Push is not installed on the server")
    return {"public_key": push_hub.keys()["public"]}


@app.post("/api/push/subscribe")
async def push_subscribe(req: PushSubscribeRequest, _: bool = Depends(require_admin)):
    try:
        push_hub.subscribe(req.subscription, req.prefs)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True, "devices": len(push_hub.subs)}


@app.post("/api/push/unsubscribe")
async def push_unsubscribe(req: PushEndpointRequest, _: bool = Depends(require_admin)):
    push_hub.unsubscribe(req.endpoint)
    return {"ok": True}


@app.post("/api/push/test")
async def push_test(req: PushEndpointRequest, _: bool = Depends(require_admin)):
    if not push_hub.find(req.endpoint):
        raise HTTPException(status_code=404, detail="This device is not subscribed")
    sent = await asyncio.get_event_loop().run_in_executor(
        None, lambda: push_hub.send("test", "ThetaGrid alerts are on", "You will get alerts here even with the app closed.",
                                    "test", False, req.endpoint))
    if not sent:
        raise HTTPException(status_code=502, detail="Could not reach this device")
    return {"ok": True}


@app.get("/api/pnl-history")
async def get_pnl_history(_: bool = Depends(require_admin)):
    """Today's day-P&L curve (one point a minute); the last session's when today has none yet."""
    return pnl_history.data


@app.get("/api/pnl-limits")
async def get_pnl_limits(_: bool = Depends(require_admin)):
    return pnl_limits.public()


@app.post("/api/pnl-limits")
async def set_pnl_limits(req: PnlLimitsRequest, _: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    for v in (req.target, req.stoploss):
        if v is not None and (v < 0 or v > 1e8):
            raise HTTPException(status_code=400, detail="Enter an amount in rupees")
    pnl_limits.set(req.target, req.stoploss, req.auto_exit)
    logger.info(f"P&L limits set: target {req.target}, stop-loss {req.stoploss}, auto exit {req.auto_exit}")
    return pnl_limits.public()


# ---------- Customer accounts, plans and payments (Razorpay) ----------
def _env(name: str) -> str:
    return os.getenv(name, "").strip()


def _pro_enabled() -> bool:
    return _env("PRO_ENABLED").lower() in ("1", "true", "yes")


def _razorpay_ready() -> bool:
    return bool(_env("RAZORPAY_KEY_ID") and _env("RAZORPAY_KEY_SECRET"))


def _session_label(request: Request) -> str:
    ua = request.headers.get("user-agent", "")
    os_ = "iPhone" if "iPhone" in ua else "Android" if "Android" in ua else "Mac" if "Mac" in ua else \
        "Windows" if "Windows" in ua else "Device"
    return f"{os_} · {_client_ip(request)}"


def _need_user(request: Request) -> Dict[str, Any]:
    u = current_user(request)
    if not u:
        raise HTTPException(status_code=401, detail="login_required")
    return u


def _account_error(e: accounts.AccountError):
    raise HTTPException(status_code=e.status, detail=str(e))


class SignupRequest(BaseModel):
    email: str
    password: str
    name: str
    phone: str = ""


class LoginRequest(BaseModel):
    email: str
    password: str


class LogoutRequest(BaseModel):
    everywhere: bool = False


class PasswordRequest(BaseModel):
    old: str
    new: str


class ClaimOwnerRequest(BaseModel):
    code: str


class OrderRequest(BaseModel):
    plan: str


class VerifyRequest(BaseModel):
    razorpay_order_id: str
    razorpay_payment_id: str
    razorpay_signature: str


class GrantRequest(BaseModel):
    user_id: int
    tier: str
    days: int


def _plans_public() -> List[Dict[str, Any]]:
    return [{"id": k, "tier": v["tier"], "days": v["days"], "amount": v["amount"] / 100, "label": v["label"],
             "available": v["tier"] != "pro" or _pro_enabled()} for k, v in accounts.PLANS.items()]


@app.post("/api/account/signup")
async def account_signup(req: SignupRequest, request: Request):
    try:
        out = accounts_db.signup(req.email, req.password, req.name, req.phone, _session_label(request))
    except accounts.AccountError as e:
        _account_error(e)
    logger.info(f"New account #{out['user']['id']}")
    return out


@app.post("/api/account/login")
async def account_login(req: LoginRequest, request: Request):
    try:
        return await asyncio.get_event_loop().run_in_executor(
            None, accounts_db.login, req.email, req.password, _client_ip(request), _session_label(request))
    except accounts.AccountError as e:
        _account_error(e)


class OtpSendRequest(BaseModel):
    email: str


class OtpVerifyRequest(BaseModel):
    email: str
    code: str
    name: str = ""
    phone: str = ""


def _smtp_ready() -> bool:
    return bool(_env("SMTP_USER") and _env("SMTP_PASS"))


def _send_otp_email(to: str, code: str):
    """Sends the login code from the owner's mailbox (Gmail: SMTP_USER + a Google app password in SMTP_PASS)."""
    import smtplib
    from email.message import EmailMessage
    from email.utils import formataddr
    user = _env("SMTP_USER")
    msg = EmailMessage()
    msg["Subject"] = f"{code} is your ThetaGrid login code"
    msg["From"] = formataddr((_env("SMTP_FROM_NAME") or "ThetaGrid", user))
    msg["To"] = to
    msg.set_content(f"Your ThetaGrid login code is {code}\n\nIt works for 10 minutes. "
                    "If you did not ask for it, ignore this email.\n\nThetaGrid · https://thetagrid.peerpays.in")
    msg.add_alternative(f"""<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:440px;margin:auto;padding:28px;color:#0f172a">
<div style="font-size:20px;font-weight:800">&theta; ThetaGrid</div>
<p style="font-size:15px;color:#475569;margin:22px 0 8px">Your login code</p>
<div style="font-size:38px;font-weight:800;letter-spacing:10px;background:#f1f5f9;border-radius:12px;padding:16px 0;text-align:center">{code}</div>
<p style="font-size:13px;color:#64748b;margin-top:18px">It works for 10 minutes. If you did not ask for it, ignore this email.</p>
</div>""", subtype="html")
    host = _env("SMTP_HOST") or "smtp.gmail.com"
    port = int(_env("SMTP_PORT") or 587)
    with smtplib.SMTP(host, port, timeout=20) as s:
        s.starttls()
        s.login(user, _env("SMTP_PASS"))
        s.send_message(msg)


@app.post("/api/account/otp/send")
async def account_otp_send(req: OtpSendRequest, request: Request):
    if not _smtp_ready():
        raise HTTPException(status_code=503, detail="Email login is not set up yet. Please try again later.")
    try:
        d = accounts_db.otp_create(req.email, _client_ip(request))
    except accounts.AccountError as e:
        _account_error(e)
    try:
        await asyncio.get_event_loop().run_in_executor(None, _send_otp_email, d["email"], d["code"])
    except Exception as e:
        accounts_db.otp_cancel(d["email"])
        logger.error(f"Login code email failed: {type(e).__name__}: {e}")
        raise HTTPException(status_code=502, detail="Could not send the email. Check the address and try again.")
    return {"sent": True, "new": d["new"]}


@app.post("/api/account/otp/verify")
async def account_otp_verify(req: OtpVerifyRequest, request: Request):
    try:
        out = accounts_db.otp_login(req.email, req.code, req.name, req.phone, _session_label(request),
                                    _env("OWNER_EMAIL"))
    except accounts.AccountError as e:
        _account_error(e)
    if out.pop("new", False):
        logger.info(f"New account #{out['user']['id']} (email code)")
    return out


@app.post("/api/account/logout")
async def account_logout(req: LogoutRequest, request: Request):
    accounts_db.logout(request.headers.get("x-session"), req.everywhere)
    return {"ok": True}


@app.get("/api/account/me")
async def account_me(request: Request):
    u = _need_user(request)
    return {"user": u, "payments": accounts_db.payments_for(u["id"]), "plans": _plans_public(),
            "razorpay": _razorpay_ready()}


@app.post("/api/account/password")
async def account_password(req: PasswordRequest, request: Request):
    u = _need_user(request)
    try:
        accounts_db.change_password(u["id"], req.old, req.new)
    except accounts.AccountError as e:
        _account_error(e)
    return {"ok": True}


@app.post("/api/account/claim-owner")
async def account_claim_owner(req: ClaimOwnerRequest, request: Request):
    """The owner turns their own login into the owner account with the security code (ACTION_CODE)."""
    u = _need_user(request)
    if not device_guard.configured():
        raise HTTPException(status_code=403, detail="security_code_not_set")
    try:
        dev = device_guard.trust(req.code, _client_ip(request), _session_label(request))
    except security.RateLimited as e:
        raise HTTPException(status_code=429, detail=f"Too many tries, wait {e} s")
    if not dev:
        logger.warning(f"Wrong security code on owner claim from {_client_ip(request)} (account #{u['id']})")
        raise HTTPException(status_code=400, detail="Wrong security code")
    accounts_db.make_owner(u["id"])
    logger.info(f"Account #{u['id']} is now the owner")
    return {"ok": True, "device_token": dev["token"], "user": accounts_db.user_for(request.headers.get("x-session"))}


@app.get("/api/billing/plans")
async def billing_plans():
    return {"plans": _plans_public(), "razorpay": _razorpay_ready()}


@app.post("/api/billing/order")
async def billing_order(req: OrderRequest, request: Request):
    """Creates a Razorpay order for a plan; the browser opens Razorpay Checkout with it."""
    import httpx
    u = _need_user(request)
    plan = accounts.PLANS.get(req.plan)
    if not plan:
        raise HTTPException(status_code=400, detail="Unknown plan")
    if plan["tier"] == "pro" and not _pro_enabled():
        raise HTTPException(status_code=400, detail="Pro is coming soon")
    if not _razorpay_ready():
        raise HTTPException(status_code=503, detail="Online payment is not set up yet")
    body = {"amount": plan["amount"], "currency": "INR", "receipt": f"u{u['id']}-{int(time.time())}",
            "notes": {"user_id": str(u["id"]), "plan": req.plan}}
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.post("https://api.razorpay.com/v1/orders", json=body,
                                  auth=(_env("RAZORPAY_KEY_ID"), _env("RAZORPAY_KEY_SECRET")))
        r.raise_for_status()
        order = r.json()
    except Exception as e:
        logger.error(f"Razorpay order failed: {e}")
        raise HTTPException(status_code=502, detail="Could not start the payment, try again")
    accounts_db.record_order(order["id"], u["id"], req.plan, plan["amount"])
    return {"order_id": order["id"], "amount": plan["amount"], "currency": "INR", "key_id": _env("RAZORPAY_KEY_ID"),
            "label": plan["label"], "name": u["name"], "email": u["email"], "phone": u["phone"]}


@app.post("/api/billing/verify")
async def billing_verify(req: VerifyRequest, request: Request):
    """Checkout success callback: the signature proves Razorpay took the money for this order."""
    u = _need_user(request)
    p = accounts_db.order(req.razorpay_order_id)
    if not p or p["user_id"] != u["id"]:
        raise HTTPException(status_code=404, detail="Order not found")
    if not accounts.razorpay_signature_ok(req.razorpay_order_id, req.razorpay_payment_id, req.razorpay_signature,
                                          _env("RAZORPAY_KEY_SECRET")):
        logger.warning(f"Bad Razorpay signature for {req.razorpay_order_id}")
        raise HTTPException(status_code=400, detail="Payment could not be verified")
    user = accounts_db.mark_paid(req.razorpay_order_id, req.razorpay_payment_id)
    logger.info(f"Payment verified: account #{u['id']} {p['plan']} ₹{p['amount'] / 100:.0f}")
    return {"ok": True, "user": user}


@app.post("/api/billing/webhook")
async def billing_webhook(request: Request):
    """Razorpay webhook (payment.captured / order.paid): activates the plan even if the browser closed."""
    raw = await request.body()
    if not accounts.webhook_signature_ok(raw, request.headers.get("x-razorpay-signature", ""),
                                         _env("RAZORPAY_WEBHOOK_SECRET")):
        raise HTTPException(status_code=400, detail="bad signature")
    try:
        ev = json.loads(raw)
        pay = ev.get("payload", {}).get("payment", {}).get("entity", {})
        if ev.get("event") in ("payment.captured", "order.paid") and pay.get("order_id") and pay.get("status") == "captured":
            p = accounts_db.order(pay["order_id"])
            if p and int(pay.get("amount", 0)) >= int(p["amount"]):
                accounts_db.mark_paid(pay["order_id"], pay.get("id", ""))
                logger.info(f"Webhook: plan active for order {pay['order_id']}")
    except Exception as e:
        logger.error(f"Webhook error: {e}")
    return {"ok": True}


@app.get("/api/admin/users")
async def admin_users(_: bool = Depends(require_admin)):
    users = accounts_db.list_users()
    return {"users": users, "count": len(users), "active": sum(1 for u in users if u["active"] and not u["owner"]),
            "revenue": sum(u["paid_total"] for u in users)}


@app.post("/api/admin/grant")
async def admin_grant(req: GrantRequest, _: bool = Depends(require_admin), _act: bool = Depends(require_action)):
    try:
        u = accounts_db.grant(req.user_id, req.tier, req.days)
    except accounts.AccountError as e:
        _account_error(e)
    logger.info(f"Plan set by owner: account #{req.user_id} {req.tier} {req.days}d")
    return {"user": u}

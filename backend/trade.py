"""
Position builder: credit-spread suggestions from the market read, margin checks
and order placement through Angel One.

The suggestion is only a starting point: the UI lets the user change strikes and
lots, and nothing is placed until they confirm the exact orders.
"""
import asyncio
import logging
import math
import os
import time
from datetime import date, datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Tuple

import pytz

logger = logging.getLogger("thetagrid.trade")
IST = pytz.timezone("Asia/Kolkata")

# PCR bands that decide the side to sell
PCR_BULLISH = float(os.getenv("PCR_BULLISH", "1.15"))
PCR_BEARISH = float(os.getenv("PCR_BEARISH", "0.85"))

EXCHANGE = {"NIFTY": "NFO", "SENSEX": "BFO"}
# Exchange freeze quantity: a bigger order is split into slices of at most this
FREEZE_QTY = {
    "NIFTY": int(os.getenv("NIFTY_FREEZE_QTY", "1800")),
    "SENSEX": int(os.getenv("SENSEX_FREEZE_QTY", "1000")),
}
MAX_LOTS_PER_LEG = int(os.getenv("TRADE_MAX_LOTS", "50"))  # guard against a fat-finger
PRODUCTS = {"NRML": "CARRYFORWARD", "MIS": "INTRADAY"}

# Templates: (action, option type, target |delta|). Far-OTM selling with a further-OTM hedge.
# SMART as a hedge target means: scan the hedges and take the best trade-off (see pick_hedge).
SMART = "smart"
SMART_FALLBACK_DELTA = 0.02
HEDGE_ROI_TOLERANCE = float(os.getenv("HEDGE_ROI_TOLERANCE", "0.92"))  # within 8% of the best ROI
HEDGE_SCAN_COUNT = 8
HEDGE_MIN_DELTA = 0.01  # further out the option is a lottery ticket, useless as a hedge


def _spread(t: str, sell: float, buy: Any):
    return [("SELL", t, sell), ("BUY", t, buy)]


def _condor(sell: float, buy: Any):
    return [("SELL", "CE", sell), ("SELL", "PE", sell), ("BUY", "CE", buy), ("BUY", "PE", buy)]


TEMPLATES: Dict[str, List[Dict[str, Any]]] = {
    "bullish": [
        {"id": "pcs-smart", "name": "Put spread · smart hedge", "note": "0.05Δ put sold; hedge with the best ROI for the protection", "legs": _spread("PE", 0.05, SMART), "smart": True},
        {"id": "pcs", "name": "Put credit spread", "note": "0.05Δ sold, 0.02Δ hedge", "legs": _spread("PE", 0.05, 0.02)},
        {"id": "pcs-tight", "name": "Put spread · tight hedge", "note": "0.05Δ sold, 0.03Δ hedge", "legs": _spread("PE", 0.05, 0.03)},
        {"id": "pcs-aggr", "name": "Put spread · closer", "note": "0.08Δ sold, smart hedge: more premium", "legs": _spread("PE", 0.08, SMART), "smart": True},
    ],
    "bearish": [
        {"id": "ccs-smart", "name": "Call spread · smart hedge", "note": "0.05Δ call sold; hedge with the best ROI for the protection", "legs": _spread("CE", 0.05, SMART), "smart": True},
        {"id": "ccs", "name": "Call credit spread", "note": "0.05Δ sold, 0.02Δ hedge", "legs": _spread("CE", 0.05, 0.02)},
        {"id": "ccs-tight", "name": "Call spread · tight hedge", "note": "0.05Δ sold, 0.03Δ hedge", "legs": _spread("CE", 0.05, 0.03)},
        {"id": "ccs-aggr", "name": "Call spread · closer", "note": "0.08Δ sold, smart hedge: more premium", "legs": _spread("CE", 0.08, SMART), "smart": True},
    ],
    "neutral": [
        {"id": "ic-smart", "name": "Iron condor · smart hedges", "note": "0.05Δ sold both sides; each hedge picked for ROI vs protection", "legs": _condor(0.05, SMART), "smart": True},
        {"id": "ic", "name": "Iron condor", "note": "0.05Δ sold, 0.02Δ hedges", "legs": _condor(0.05, 0.02)},
        {"id": "ic-tight", "name": "Iron condor · tight hedges", "note": "0.05Δ sold, 0.03Δ hedges", "legs": _condor(0.05, 0.03)},
        {"id": "ic-aggr", "name": "Iron condor · closer", "note": "0.08Δ sold, smart hedges: more premium", "legs": _condor(0.08, SMART), "smart": True},
    ],
}


def bias_from_pcr(pcr: Optional[float]) -> str:
    if not pcr:
        return "neutral"
    if pcr >= PCR_BULLISH:
        return "bullish"
    if pcr <= PCR_BEARISH:
        return "bearish"
    return "neutral"


def _side(opt_type: str) -> str:
    return "call" if opt_type == "CE" else "put"


def _pick_strike(chain: List[Dict], opt_type: str, target: float, atm: float) -> Optional[float]:
    """Strike whose |delta| is closest to target; 0.5 is taken as the ATM strike itself."""
    side = _side(opt_type)
    rows = [r for r in chain if r.get(f"{side}_ltp", 0) > 0 and r.get(f"{side}_token")]
    if not rows:
        return None
    if target >= 0.5 and any(r["strike"] == atm for r in rows):
        return atm
    return min(rows, key=lambda r: abs(abs(r.get(f"{side}_delta", 0)) - target))["strike"]


def _further_otm(chain: List[Dict], opt_type: str, strike: float) -> Optional[float]:
    side = _side(opt_type)
    strikes = sorted(r["strike"] for r in chain if r.get(f"{side}_ltp", 0) > 0 and r.get(f"{side}_token"))
    if opt_type == "PE":
        lower = [s for s in strikes if s < strike]
        return lower[-1] if lower else None
    higher = [s for s in strikes if s > strike]
    return higher[0] if higher else None


def build_strategies(bias: str, chain: List[Dict], atm: float) -> List[Dict[str, Any]]:
    """Strikes for every template. A SMART hedge starts at 0.02Δ and is marked `smart` for pick_hedge."""
    out = []
    for tpl in TEMPLATES[bias]:
        legs, ok = [], True
        sold: Dict[str, float] = {}
        for action, opt_type, target in tpl["legs"]:
            smart = target == SMART
            strike = _pick_strike(chain, opt_type, SMART_FALLBACK_DELTA if smart else target, atm)
            if strike is None:
                ok = False
                break
            if action == "SELL":
                sold[opt_type] = strike
            else:
                # The hedge must sit beyond the sold strike, never on it
                s = sold.get(opt_type)
                if s is not None and ((opt_type == "PE" and strike >= s) or (opt_type == "CE" and strike <= s)):
                    strike = _further_otm(chain, opt_type, s)
                    if strike is None:
                        ok = False
                        break
            leg = {"action": action, "type": opt_type, "strike": strike}
            if smart:
                leg["smart"] = True
            legs.append(leg)
        if ok:
            out.append({"id": tpl["id"], "name": tpl["name"], "note": tpl["note"], "legs": legs, "smart": bool(tpl.get("smart"))})
    return out


def wall_strategy(bias: str, chain: List[Dict], walls: Dict[str, Optional[Dict]],
                  min_delta: float = 0.02, max_delta: float = 0.25) -> Optional[Dict[str, Any]]:
    """Sell right at the biggest OI wall (writers defend it), smart hedge beyond it."""
    types = {"bullish": ["PE"], "bearish": ["CE"], "neutral": ["CE", "PE"]}[bias]
    legs = []
    for t in types:
        w = walls.get(t)
        if not w or not (min_delta <= w["delta"] <= max_delta):
            return None
        hedge = _pick_strike(chain, t, SMART_FALLBACK_DELTA, 0)
        if hedge is None or (t == "PE" and hedge >= w["strike"]) or (t == "CE" and hedge <= w["strike"]):
            hedge = _further_otm(chain, t, w["strike"])
        if hedge is None:
            return None
        legs.append({"action": "SELL", "type": t, "strike": w["strike"]})
        legs.append({"action": "BUY", "type": t, "strike": hedge, "smart": True})
    legs.sort(key=lambda l: l["action"] != "SELL")
    name = {"bullish": "Put spread · at OI wall", "bearish": "Call spread · at OI wall", "neutral": "Iron condor · at OI walls"}[bias]
    return {"id": "wall", "name": name, "note": "Sold at the biggest OI strike, which writers defend; smart hedge", "legs": legs, "smart": True}


def dedupe_strategies(strategies: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Two templates can land on the same strikes: show each set once (the first, i.e. the smart one)."""
    seen, unique = set(), []
    for s in strategies:
        key = tuple((l["action"], l["type"], l["strike"]) for l in s["legs"])
        if key not in seen:
            seen.add(key)
            unique.append(s)
    return unique


def hedge_candidates(chain: List[Dict], opt_type: str, sell_strike: float,
                     count: int = HEDGE_SCAN_COUNT, min_delta: float = HEDGE_MIN_DELTA) -> List[Dict]:
    """The next `count` strikes beyond the sold one that still have a real price."""
    side = _side(opt_type)
    rows = [r for r in chain if r.get(f"{side}_ltp", 0) > 0 and r.get(f"{side}_token")
            and abs(r.get(f"{side}_delta") or 0) >= min_delta]
    if opt_type == "PE":
        rows = sorted((r for r in rows if r["strike"] < sell_strike), key=lambda r: -r["strike"])
    else:
        rows = sorted((r for r in rows if r["strike"] > sell_strike), key=lambda r: r["strike"])
    return rows[:count]


def score_hedges(sell_row: Dict, opt_type: str, cands: List[Dict], lot: int,
                 margins: Dict[float, Optional[float]], tolerance: float = HEDGE_ROI_TOLERANCE) -> Dict[str, Any]:
    """
    For a fixed sold strike, compare every hedge: credit, max loss, margin, ROI.
    Recommended = the closest hedge (most protection) whose ROI is within `tolerance`
    of the best ROI. When margin is missing for any of them, ROI falls back to return
    on risk (credit / max loss), so every row is compared on the same basis.
    """
    side = _side(opt_type)
    sell_ltp = sell_row.get(f"{side}_ltp") or 0
    rows = []
    for c in cands:
        credit = sell_ltp - (c.get(f"{side}_ltp") or 0)
        width = abs(sell_row["strike"] - c["strike"])
        if credit <= 0 or width <= credit:
            continue
        rows.append({
            "strike": c["strike"], "token": c.get(f"{side}_token"), "ltp": c.get(f"{side}_ltp"),
            "delta": abs(c.get(f"{side}_delta") or 0), "credit": round(credit, 2), "width": width,
            "max_profit": round(credit * lot, 2), "max_loss": round((width - credit) * lot, 2),
            "margin": margins.get(c["strike"]),
        })
    basis = "margin" if rows and all(r["margin"] for r in rows) else "risk"
    for r in rows:
        r["roi"] = r["max_profit"] / (r["margin"] if basis == "margin" else r["max_loss"]) * 100
    best = max((r["roi"] for r in rows), default=None)
    rec = next((r["strike"] for r in rows if best is not None and r["roi"] >= best * tolerance), None)
    for r in rows:
        r["recommended"] = r["strike"] == rec
        r["roi"] = round(r["roi"], 3)
    return {"type": opt_type, "sell_strike": sell_row["strike"], "basis": basis, "tolerance": tolerance,
            "best_roi": round(best, 3) if best is not None else None, "recommended": rec, "rows": rows}


def _ncdf(x: float) -> float:
    return (1.0 + math.erf(x / math.sqrt(2.0))) / 2.0


IV_PRICE_FLOOR = 0.5  # below this the 0.05 tick is too coarse to read an IV from


def _black(f: float, k: float, v: float, t: float, call: bool) -> float:
    """Undiscounted Black-76 price on the forward."""
    sd = v * math.sqrt(t)
    d1 = (math.log(f / k) + 0.5 * sd * sd) / sd
    d2 = d1 - sd
    return f * _ncdf(d1) - k * _ncdf(d2) if call else k * _ncdf(-d2) - f * _ncdf(-d1)


def implied_vol(price: float, f: float, k: float, t: float, call: bool) -> Optional[float]:
    intrinsic = max(0.0, f - k) if call else max(0.0, k - f)
    if t <= 0 or price <= intrinsic + 1e-9 or _black(f, k, 3.0, t, call) < price:
        return None
    lo, hi = 0.01, 3.0
    for _ in range(60):
        mid = (lo + hi) / 2
        if _black(f, k, mid, t, call) > price:
            hi = mid
        else:
            lo = mid
    return (lo + hi) / 2


def apply_smile(rows: List[Dict], fwd: float, atm_iv: float, t: float) -> None:
    """
    Read each strike's own IV from its out-of-the-money option, smooth it, then set
    per-strike deltas and `below` = market-implied P(expiry < strike). That includes
    the skew (OTM puts are dearer), so far strikes are not shown safer than they are.
    """
    n = len(rows)
    raw: List[Optional[float]] = []
    for r in rows:
        k = r["strike"]
        order = ("call", "put") if k >= fwd else ("put", "call")
        v = None
        for side in order:
            px = r.get(f"{side}_ltp") or 0
            if px >= IV_PRICE_FLOOR:
                v = implied_vol(px, fwd, k, t, side == "call")
                if v:
                    break
        raw.append(v)
    # Median of 3 against a stale tick, then fill gaps from the nearest strike with an IV
    smooth: List[Optional[float]] = []
    for i in range(n):
        win = [x for x in raw[max(0, i - 1):i + 2] if x]
        smooth.append(sorted(win)[len(win) // 2] if win else None)
    known = [i for i, x in enumerate(smooth) if x]
    for i in range(n):
        if smooth[i] is None:
            smooth[i] = smooth[min(known, key=lambda j: abs(j - i))] if known else atm_iv
    sqrt_t = math.sqrt(t)
    below_prev = 0.0
    for i, r in enumerate(rows):
        k, v = r["strike"], smooth[i]
        sd = v * sqrt_t
        d1 = (math.log(fwd / k) + 0.5 * sd * sd) / sd
        d2 = d1 - sd
        r["iv"] = round(v * 100, 2)
        r["call_delta"] = round(_ncdf(d1), 4)
        r["put_delta"] = round(_ncdf(d1) - 1.0, 4)
        # dσ/dK from the neighbours; P(S<K) = N(-d2) + F·φ(d1)·√T·dσ/dK
        a, b = max(0, i - 1), min(n - 1, i + 1)
        slope = (smooth[b] - smooth[a]) / (rows[b]["strike"] - rows[a]["strike"]) if b > a else 0.0
        pdf = math.exp(-0.5 * d1 * d1) / math.sqrt(2 * math.pi)
        below = _ncdf(-d2) + fwd * pdf * sqrt_t * slope
        below_prev = min(1.0, max(below_prev, below))  # a CDF never falls
        r["below"] = round(below_prev, 4)


def expiry_chain(options: List[Dict], prices: Dict[str, float], oi: Dict[str, float],
                 spot: float, iv: float, t_years: float, width: float = 0.08,
                 forward: Optional[float] = None) -> List[Dict]:
    """
    Every strike of the expiry within ±width of spot (the dashboard chain is only ±15 strikes,
    too narrow for 0.02Δ hedges), with per-strike IV, deltas and implied probabilities.
    """
    if not spot:
        return []
    rows: Dict[float, Dict] = {}
    for o in options:
        try:
            strike = float(o.get("strike", 0)) / 100.0
        except (TypeError, ValueError):
            continue
        if abs(strike - spot) > spot * width:
            continue
        sym = o.get("symbol", "")
        side = "call" if sym.endswith("CE") else "put" if sym.endswith("PE") else None
        if not side or not o.get("token"):
            continue
        r = rows.setdefault(strike, {"strike": strike, "call_token": "", "put_token": "", "call_ltp": 0, "put_ltp": 0})
        r[f"{side}_token"] = o["token"]
        r[f"{side}_ltp"] = prices.get(o["token"], 0) or 0
        r[f"{side}_oi"] = oi.get(o["token"], 0) or 0
    out = [rows[k] for k in sorted(rows)]
    if t_years > 0 and iv > 0 and out:
        apply_smile(out, forward or spot, iv, t_years)
    else:
        for r in out:
            r["call_delta"] = 1.0 if spot > r["strike"] else 0.0
            r["put_delta"] = 0.0 if spot > r["strike"] else -1.0
    return out


def instrument_map(options: List[Dict]) -> Dict[str, Dict]:
    return {o["token"]: o for o in options if o.get("token")}


def chain_for_ui(chain: List[Dict], instruments: Dict[str, Dict]) -> List[Dict]:
    keep = ("strike", "call_token", "put_token", "call_ltp", "put_ltp", "call_delta", "put_delta", "call_oi", "put_oi",
            "iv", "below")
    rows = []
    for r in chain:
        row = {k: r.get(k) for k in keep}
        row["call_symbol"] = instruments.get(r.get("call_token"), {}).get("symbol")
        row["put_symbol"] = instruments.get(r.get("put_token"), {}).get("symbol")
        rows.append(row)
    return rows


# ---------- Risk warnings ----------
def build_warnings(snap: Dict[str, Any], vix: Optional[float], expiry: Optional[date], now: datetime,
                   upcoming: List[Dict[str, Any]], market_open: bool) -> List[Dict[str, str]]:
    """Things that can hurt a short-option position before expiry: events, gaps, expiry-day gamma."""
    out: List[Dict[str, str]] = []
    if not market_open:
        out.append({"level": "info", "text": "Market is closed: prices are last traded, orders can't be placed now."})
    if not expiry:
        return out

    expiry_close = IST.localize(datetime(expiry.year, expiry.month, expiry.day, 15, 30))
    for e in upcoming:
        d = date.fromisoformat(e["date"])
        if d > expiry:
            continue
        when = d.strftime("%a %d %b")
        if e.get("impact") == "holiday":
            if e.get("country") == "IN":
                out.append({"level": "risk", "text": f"{when}: Indian market closed. You hold through an extra closed day (gap risk)."})
            continue
        t = e.get("time")
        if t:
            ev_dt = IST.localize(datetime.combine(d, datetime.strptime(t, "%H:%M").time()))
            if ev_dt < now or ev_dt > expiry_close:
                continue
        after_market = bool(t) and (t >= "15:30" or t < "09:15")
        name = f"{e['country']} {e['title']}" if e.get("country") and e["country"] != "IN" else e["title"]
        if after_market:
            out.append({"level": "risk", "text": f"{name}, {when} {t}: after market, can gap the next open."})
        else:
            out.append({"level": "warn", "text": f"{name}, {when}{' ' + t if t else ''}: during market, expect a sharp move."})

    # A weekend between now and expiry means two days of news with no way to adjust
    d = now.date()
    while d < expiry:
        if d.weekday() == 4 and (now.date() < d or now.hour < 15 or (now.hour == 15 and now.minute < 30)):
            out.append({"level": "warn", "text": f"Weekend before expiry: position is open from {d.strftime('%a')} close to Monday open."})
            break
        d += timedelta(days=1)

    dte = snap.get("dte")
    if dte == 0:
        out.append({"level": "risk", "text": "Expiry day: gamma is highest, the sold strike can go ITM in minutes."})
    if vix and vix >= 18:
        out.append({"level": "warn", "text": f"India VIX {vix:.1f}: moves are bigger than usual, keep hedges closer."})
    if snap.get("pcr_coverage") is not None and snap["pcr_coverage"] < 0.9:
        out.append({"level": "info", "text": "PCR is still loading (not every strike has ticked)."})
    rank = {"risk": 0, "warn": 1, "info": 2}
    out.sort(key=lambda w: rank.get(w["level"], 3))  # stable: keeps date order within a level
    return out


# ---------- Orders ----------
def order_slices(qty: int, freeze: int, lot: int) -> List[int]:
    """Split a quantity into exchange-legal slices (each ≤ freeze qty, whole lots)."""
    per = max(lot, (freeze // lot) * lot)
    out = []
    while qty > 0:
        out.append(min(qty, per))
        qty -= out[-1]
    return out


def validate_legs(legs: List[Dict], instruments: Dict[str, Dict], max_lots: int = MAX_LOTS_PER_LEG) -> List[Dict]:
    """Resolve and check each leg; raises ValueError with a readable reason."""
    if not legs:
        raise ValueError("No legs")
    if len(legs) > 6:
        raise ValueError("Too many legs")
    out = []
    for l in legs:
        inst = instruments.get(str(l.get("token")))
        if not inst:
            raise ValueError("Unknown or expired contract. Refresh and try again.")
        action = l.get("action")
        if action not in ("BUY", "SELL"):
            raise ValueError("Leg action must be BUY or SELL")
        lots = int(l.get("lots") or 0)
        if lots < 1 or lots > max_lots:
            raise ValueError(f"Lots per leg must be 1 to {max_lots}")
        lot = int(inst.get("lotsize") or 0)
        if lot <= 0:
            raise ValueError(f"No lot size for {inst.get('symbol')}")
        out.append({"token": inst["token"], "symbol": inst["symbol"], "action": action,
                    "lots": lots, "lot_size": lot, "qty": lots * lot})
    return out


def margin_request(legs: List[Dict], exchange: str, product: str) -> Dict[str, Any]:
    return {"positions": [{
        "exchange": exchange, "qty": l["qty"], "price": 0, "productType": product,
        "token": l["token"], "tradeType": l["action"], "orderType": "MARKET",
    } for l in legs]}


def _num(v) -> Optional[float]:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def parse_margin(resp: Optional[Dict]) -> Dict[str, Any]:
    if not resp or not resp.get("status"):
        raise RuntimeError((resp or {}).get("message") or "Margin API failed")
    d = resp.get("data") or {}
    comp = d.get("marginComponents") or {}
    return {
        "required": _num(d.get("totalMarginRequired")),
        "span": _num(comp.get("spanMargin")),
        "benefit": _num(comp.get("marginBenefit")),
        "net_premium": _num(comp.get("netPremium")),
    }


def parse_funds(resp: Optional[Dict]) -> Dict[str, Any]:
    if not resp or not resp.get("status"):
        raise RuntimeError((resp or {}).get("message") or "Funds API failed")
    d = resp.get("data") or {}
    return {
        "available": _num(d.get("net")),
        "cash": _num(d.get("availablecash")),
        "used": _num(d.get("utiliseddebits")),
        "collateral": _num(d.get("collateral")),
    }


FINAL_OK = {"complete"}
FINAL_BAD = {"rejected", "cancelled"}


class OrderExecutor:
    """
    Places a multi-leg position: every BUY (hedge) first, waits until they are filled,
    then the SELLs. If a hedge is rejected or does not fill in time, no SELL is sent,
    so the account is never left with a naked short from this screen.
    """

    HEDGE_WAIT = 8.0  # seconds to wait for hedge fills

    def __init__(self, api, sleep: Callable = asyncio.sleep, clock: Callable = time.monotonic):
        self.api = api
        self.sleep = sleep
        self.clock = clock

    def _place(self, leg: Dict, qty: int, exchange: str, product: str) -> Dict[str, Any]:
        params = {
            "variety": "NORMAL", "tradingsymbol": leg["symbol"], "symboltoken": leg["token"],
            "transactiontype": leg["action"], "exchange": exchange, "ordertype": "MARKET",
            "producttype": product, "duration": "DAY", "price": "0", "squareoff": "0",
            "stoploss": "0", "quantity": str(qty), "ordertag": "ThetaGrid",
        }
        try:
            resp = self.api.placeOrderFullResponse(params)
        except Exception as e:
            return {"symbol": leg["symbol"], "action": leg["action"], "qty": qty, "ok": False, "message": str(e)}
        data = (resp or {}).get("data") or {}
        oid = data.get("orderid") if isinstance(data, dict) else None
        if resp and resp.get("status") and oid:
            return {"symbol": leg["symbol"], "action": leg["action"], "qty": qty, "ok": True,
                    "order_id": oid, "status": "placed"}
        return {"symbol": leg["symbol"], "action": leg["action"], "qty": qty, "ok": False,
                "message": (resp or {}).get("message") or "Order not accepted"}

    def _order_book(self) -> Dict[str, Dict]:
        try:
            resp = self.api.orderBook()
            return {o.get("orderid"): o for o in (resp or {}).get("data") or [] if o.get("orderid")}
        except Exception as e:
            logger.warning(f"orderBook failed: {e}")
            return {}

    def _apply_book(self, results: List[Dict], book: Dict[str, Dict]):
        for r in results:
            o = book.get(r.get("order_id"))
            if not o:
                continue
            r["status"] = (o.get("status") or o.get("orderstatus") or r.get("status") or "").lower()
            r["avg_price"] = _num(o.get("averageprice"))
            r["filled"] = int(_num(o.get("filledshares")) or 0)
            if r["status"] in FINAL_BAD:
                r["ok"] = False
                r["message"] = o.get("text") or r["status"]

    async def _wait_filled(self, results: List[Dict]) -> Tuple[bool, str]:
        deadline = self.clock() + self.HEDGE_WAIT
        while True:
            await self.sleep(1.0)
            self._apply_book(results, self._order_book())
            if any(r["status"] in FINAL_BAD or not r["ok"] for r in results):
                return False, "A hedge order was rejected, so no SELL order was sent."
            if all(r["status"] in FINAL_OK for r in results):
                return True, ""
            if self.clock() >= deadline:
                return False, "Hedge not filled yet, so no SELL order was sent. Check the order book."

    async def execute(self, legs: List[Dict], exchange: str, product: str, freeze: int) -> Dict[str, Any]:
        buys = [l for l in legs if l["action"] == "BUY"]
        sells = [l for l in legs if l["action"] == "SELL"]
        results: List[Dict] = []

        buy_results = []
        for leg in buys:
            for qty in order_slices(leg["qty"], freeze, leg["lot_size"]):
                r = self._place(leg, qty, exchange, product)
                buy_results.append(r)
                if not r["ok"]:
                    break
            if buy_results and not buy_results[-1]["ok"]:
                break
        results.extend(buy_results)

        if buys:
            if not all(r["ok"] for r in buy_results):
                return {"ok": False, "stage": "hedge", "message": "A hedge order failed, so no SELL order was sent.", "orders": results}
            ok, msg = await self._wait_filled(buy_results)
            if not ok:
                return {"ok": False, "stage": "hedge", "message": msg, "orders": results}

        sell_results = []
        for leg in sells:
            for qty in order_slices(leg["qty"], freeze, leg["lot_size"]):
                sell_results.append(self._place(leg, qty, exchange, product))
        results.extend(sell_results)

        if sell_results:
            await self.sleep(1.5)
            self._apply_book(sell_results, self._order_book())
        all_ok = all(r["ok"] for r in results)
        return {
            "ok": all_ok,
            "stage": "done",
            "message": "All orders placed." if all_ok else "Some orders failed. Check the details below and your positions.",
            "orders": results,
        }

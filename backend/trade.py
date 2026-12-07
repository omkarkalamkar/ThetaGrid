"""
Position builder: credit-spread suggestions from the market read, margin checks
and order placement through Angel One.

The suggestion is only a starting point: the UI lets the user change strikes and
lots, and nothing is placed until they confirm the exact orders.
"""
import asyncio
import logging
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

# Templates: (action, option type, target |delta|). 0.5 means the ATM strike.
TEMPLATES: Dict[str, List[Dict[str, Any]]] = {
    "bullish": [
        {"id": "bps", "name": "Bull put spread", "note": "ATM put sold, 0.2Δ put as hedge",
         "legs": [("SELL", "PE", 0.50), ("BUY", "PE", 0.20)]},
        {"id": "bps-tight", "name": "Bull put · tight hedge", "note": "Hedge closer: less risk, less ROI",
         "legs": [("SELL", "PE", 0.50), ("BUY", "PE", 0.30)]},
        {"id": "bps-wide", "name": "Bull put · wide hedge", "note": "Hedge further: more ROI, more risk",
         "legs": [("SELL", "PE", 0.50), ("BUY", "PE", 0.12)]},
        {"id": "bps-otm", "name": "Bull put · OTM", "note": "Sold below spot: room for a dip",
         "legs": [("SELL", "PE", 0.35), ("BUY", "PE", 0.15)]},
    ],
    "bearish": [
        {"id": "bcs", "name": "Bear call spread", "note": "ATM call sold, 0.2Δ call as hedge",
         "legs": [("SELL", "CE", 0.50), ("BUY", "CE", 0.20)]},
        {"id": "bcs-tight", "name": "Bear call · tight hedge", "note": "Hedge closer: less risk, less ROI",
         "legs": [("SELL", "CE", 0.50), ("BUY", "CE", 0.30)]},
        {"id": "bcs-wide", "name": "Bear call · wide hedge", "note": "Hedge further: more ROI, more risk",
         "legs": [("SELL", "CE", 0.50), ("BUY", "CE", 0.12)]},
        {"id": "bcs-otm", "name": "Bear call · OTM", "note": "Sold above spot: room for a rally",
         "legs": [("SELL", "CE", 0.35), ("BUY", "CE", 0.15)]},
    ],
    "neutral": [
        {"id": "ifly", "name": "Iron fly", "note": "ATM straddle sold, 0.2Δ wings",
         "legs": [("SELL", "CE", 0.50), ("SELL", "PE", 0.50), ("BUY", "CE", 0.20), ("BUY", "PE", 0.20)]},
        {"id": "ic", "name": "Iron condor", "note": "0.3Δ sold both sides, 0.15Δ wings",
         "legs": [("SELL", "CE", 0.30), ("SELL", "PE", 0.30), ("BUY", "CE", 0.15), ("BUY", "PE", 0.15)]},
        {"id": "ic-wide", "name": "Wide iron condor", "note": "0.2Δ sold, 0.08Δ wings: wide range",
         "legs": [("SELL", "CE", 0.20), ("SELL", "PE", 0.20), ("BUY", "CE", 0.08), ("BUY", "PE", 0.08)]},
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
    out = []
    for tpl in TEMPLATES[bias]:
        legs, ok = [], True
        sold: Dict[str, float] = {}
        for action, opt_type, target in tpl["legs"]:
            strike = _pick_strike(chain, opt_type, target, atm)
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
            legs.append({"action": action, "type": opt_type, "strike": strike})
        if ok:
            out.append({"id": tpl["id"], "name": tpl["name"], "note": tpl["note"], "legs": legs})
    # Two templates can land on the same strikes in a thin chain: show each set once
    seen, unique = set(), []
    for s in out:
        key = tuple((l["action"], l["type"], l["strike"]) for l in s["legs"])
        if key not in seen:
            seen.add(key)
            unique.append(s)
    return unique


def instrument_map(options: List[Dict]) -> Dict[str, Dict]:
    return {o["token"]: o for o in options if o.get("token")}


def chain_for_ui(chain: List[Dict], instruments: Dict[str, Dict]) -> List[Dict]:
    keep = ("strike", "call_token", "put_token", "call_ltp", "put_ltp", "call_delta", "put_delta", "call_oi", "put_oi")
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

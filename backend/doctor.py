"""
Position doctor: reads the live option positions and says, per side, whether to
hold, watch, act or book. Rules are tuned for far-OTM credit spreads
(~0.05Δ sold, ~0.02Δ hedge).

It only suggests. An adjustment is placed through the same hedge-first executor
as the builder (every BUY first, SELLs only after the BUYs fill), and only after
the user confirms the exact orders.
"""
import math
from datetime import date, datetime
from typing import Any, Dict, List, Optional

# Short leg |delta|: entered near 0.05, so these mean the market has come to it
DELTA_WATCH = 0.15
DELTA_ACT = 0.25
# Sold premium as a multiple of the entry price
MULT_WATCH = 2.0
MULT_ACT = 3.0
# Share of the sold premium already earned
CAPTURE_WATCH = 0.70
CAPTURE_BOOK = 0.85
# Distance from spot to the sold strike in expected moves (σ) left to expiry
SIGMA_WATCH = 1.0
SIGMA_ACT = 0.5
EXPIRY_DAY_CLOSE_PCT = 0.005  # expiry day after 13:00: closer than 0.5% of spot means gamma risk
ROLL_SELL_DELTA = 0.05
ROLL_HEDGE_DELTA = 0.02

RANK = {"hold": 0, "watch": 1, "book": 2, "act": 3}
PRODUCT_NAME = {"CARRYFORWARD": "NRML", "INTRADAY": "MIS", "NRML": "NRML", "MIS": "MIS"}


def _f(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def _ncdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def option_delta(spot: float, strike: float, iv: float, t_years: float, opt_type: str) -> Optional[float]:
    if not (spot > 0 and strike > 0 and iv > 0 and t_years > 0):
        return None
    d1 = (math.log(spot / strike) + 0.5 * iv * iv * t_years) / (iv * math.sqrt(t_years))
    return _ncdf(d1) if opt_type == "CE" else _ncdf(d1) - 1.0


def years_to(expiry: date, now: datetime) -> float:
    """Time to 15:30 on expiry day, floored at 15 minutes (same as the dashboard)."""
    close = now.replace(year=expiry.year, month=expiry.month, day=expiry.day, hour=15, minute=30, second=0, microsecond=0)
    return max((close - now).total_seconds(), 15 * 60) / (365.0 * 24 * 3600)


def parse_legs(positions: List[Dict], instruments: Dict[str, Dict], live: Dict[str, float]) -> List[Dict[str, Any]]:
    """Open NIFTY/SENSEX option legs. Angel's netqty is in units; lots come from the contract's lot size."""
    out = []
    for p in positions or []:
        qty = int(_f(p.get("netqty")))
        token = str(p.get("symboltoken") or "")
        inst = instruments.get(token)
        if qty == 0 or not inst or not inst.get("_expiry_date"):
            continue
        sym = inst.get("symbol", "")
        opt_type = "CE" if sym.endswith("CE") else "PE" if sym.endswith("PE") else None
        lot = int(_f(inst.get("lotsize")))
        if not opt_type or lot <= 0:
            continue
        avg = _f(p.get("netprice")) or _f(p.get("sellavgprice" if qty < 0 else "buyavgprice"))
        ltp = _f(live.get(token)) or _f(p.get("ltp"))
        out.append({
            "token": token, "symbol": sym, "index": inst.get("name"), "type": opt_type,
            "strike": _f(inst.get("strike")) / 100.0, "expiry": inst["_expiry_date"],
            "product": PRODUCT_NAME.get(str(p.get("producttype") or "").upper(), "NRML"),
            "qty": qty, "lot_size": lot, "lots": abs(qty) // lot, "avg": avg, "ltp": ltp,
            "side": "SELL" if qty < 0 else "BUY",
        })
    return out


def group_sides(legs: List[Dict]) -> List[Dict[str, Any]]:
    """One group per index, expiry, option type and product: a credit spread is one side."""
    groups: Dict[str, Dict[str, Any]] = {}
    for l in legs:
        key = f"{l['index']}|{l['expiry'].isoformat()}|{l['type']}|{l['product']}"
        g = groups.setdefault(key, {"id": key, "index": l["index"], "expiry": l["expiry"],
                                    "type": l["type"], "product": l["product"], "legs": []})
        g["legs"].append(l)
    return sorted(groups.values(), key=lambda g: (g["expiry"], g["index"], g["type"]))


def pick_strike(chain: List[Dict], opt_type: str, target: float, beyond: Optional[float] = None) -> Optional[Dict]:
    """Row whose |delta| is closest to target; with beyond, only strikes further OTM than it."""
    side = "call" if opt_type == "CE" else "put"
    rows = [r for r in chain if r.get(f"{side}_token") and r.get(f"{side}_ltp")]
    if beyond is not None:
        rows = [r for r in rows if (r["strike"] > beyond if opt_type == "CE" else r["strike"] < beyond)]
    if not rows:
        return None
    return min(rows, key=lambda r: abs(abs(r.get(f"{side}_delta") or 0) - target))


def _pnl(legs: List[Dict]) -> float:
    # Signed qty works for both sides: a short (qty < 0) gains when the price falls
    return sum((l["ltp"] - l["avg"]) * l["qty"] for l in legs)


def close_legs(legs: List[Dict]) -> List[Dict[str, Any]]:
    """Orders that flatten the legs: buy back shorts, sell longs (the executor buys first)."""
    return [{"token": l["token"], "symbol": l["symbol"], "strike": l["strike"], "type": l["type"],
             "action": "BUY" if l["qty"] < 0 else "SELL", "lots": l["lots"], "closing": True}
            for l in legs if l["lots"] > 0]


def _check(level: str, kind: str, text: str) -> Dict[str, str]:
    return {"level": level, "kind": kind, "text": text}


def diagnose(side: Dict[str, Any], mkt: Dict[str, Any], now: datetime) -> Dict[str, Any]:
    """
    mkt: spot, iv (decimal), pcr, bands (bearish, bullish), walls {type: {strike, oi}} for the
    nearest expiry, nearest (date), chain (nearest expiry rows), vol (straddle state), overnight [str].
    """
    t = side["type"]
    spot = mkt.get("spot") or 0
    iv = mkt.get("iv") or 0
    t_years = years_to(side["expiry"], now)
    em = spot * iv * math.sqrt(t_years) if spot and iv else 0
    shorts = [l for l in side["legs"] if l["qty"] < 0]
    longs = [l for l in side["legs"] if l["qty"] > 0]
    for l in side["legs"]:
        d = option_delta(spot, l["strike"], iv, t_years, t)
        l["delta"] = round(d, 4) if d is not None else None

    checks: List[Dict[str, str]] = []
    metrics: Dict[str, Any] = {"pnl": round(_pnl(side["legs"]), 2), "em": round(em, 1) if em else None,
                               "dte": (side["expiry"] - now.date()).days}
    short = None
    if shorts:
        # The riskiest short drives the call: the one closest to spot
        short = min(shorts, key=lambda l: abs(l["strike"] - spot))
        dist = (short["strike"] - spot) if t == "CE" else (spot - short["strike"])
        z = dist / em if em else None
        mult = short["ltp"] / short["avg"] if short["avg"] > 0 else None
        captured = (short["avg"] - short["ltp"]) / short["avg"] if short["avg"] > 0 else None
        ad = abs(short["delta"]) if short["delta"] is not None else None
        credit = sum(-l["qty"] * l["avg"] for l in shorts) - sum(l["qty"] * l["avg"] for l in longs)
        metrics.update(short_strike=short["strike"], short_delta=ad, distance=round(dist, 1),
                       distance_pct=round(dist / spot * 100, 2) if spot else None,
                       sigma=round(z, 2) if z is not None else None,
                       premium_mult=round(mult, 2) if mult is not None else None,
                       captured=round(captured, 3) if captured is not None else None,
                       credit=round(credit, 2))
        if longs:
            hedge = min(longs, key=lambda l: abs(l["strike"] - short["strike"]))  # nearest hedge
            width = abs(hedge["strike"] - short["strike"])
            metrics["hedge_strike"] = hedge["strike"]
            metrics["max_loss"] = round(width * short["lot_size"] * short["lots"] - credit, 2)

        if dist < 0:
            checks.append(_check("act", "itm", f"{short['strike']:g} {t} is in the money: spot {spot:,.0f}."))
        elif z is not None and z < SIGMA_ACT:
            checks.append(_check("act", "sigma", f"Spot is {dist:,.0f} pts away, under half the expected move left ({em:,.0f})."))
        elif z is not None and z < SIGMA_WATCH:
            checks.append(_check("watch", "sigma", f"Spot is {dist:,.0f} pts away, inside the expected move left ({em:,.0f})."))

        if ad is not None and ad >= DELTA_ACT:
            checks.append(_check("act", "delta", f"Sold leg delta is {ad:.2f} (entered near 0.05): roll it out or cut it."))
        elif ad is not None and ad >= DELTA_WATCH:
            checks.append(_check("watch", "delta", f"Sold leg delta is up to {ad:.2f}."))

        if mult is not None and mult >= MULT_ACT:
            checks.append(_check("act", "stoploss", f"Premium is {mult:.1f}× the entry ({short['avg']:.2f} → {short['ltp']:.2f}): stop-loss zone."))
        elif mult is not None and mult >= MULT_WATCH:
            checks.append(_check("watch", "stoploss", f"Premium has doubled ({short['avg']:.2f} → {short['ltp']:.2f})."))

        if captured is not None and captured >= CAPTURE_BOOK and metrics["dte"] >= 1:
            checks.append(_check("book", "profit", f"{captured:.0%} of the premium is earned with {metrics['dte']}d left: little to gain, the risk stays. Book and redeploy."))
        elif captured is not None and captured >= CAPTURE_WATCH and metrics["dte"] >= 1:
            checks.append(_check("watch", "profit", f"{captured:.0%} of the premium is earned. Booking soon frees the margin."))

        if side["expiry"] == now.date() and now.hour >= 13 and spot and abs(dist) < spot * EXPIRY_DAY_CLOSE_PCT:
            checks.append(_check("act", "expiry", "Expiry day and the sold strike is within 0.5% of spot: gamma can swing it fast. Close it."))

        wall = (mkt.get("walls") or {}).get(t) if side["expiry"] == mkt.get("nearest") else None
        if wall:
            ws = wall["strike"]
            broken = spot < ws if t == "PE" else spot > ws
            in_front = ws >= short["strike"] if t == "PE" else ws <= short["strike"]
            name = "Put" if t == "PE" else "Call"
            if broken:
                checks.append(_check("act", "wall", f"{name} wall {ws:,.0f} is broken: the writers there are now under pressure."))
            elif not in_front:
                checks.append(_check("watch", "wall", f"Biggest {name.lower()} OI ({ws:,.0f}) is beyond your strike: no wall in front of it."))

        pcr = mkt.get("pcr")
        bearish, bullish = mkt.get("bands") or (0.85, 1.15)
        if pcr:
            if t == "PE" and pcr <= bearish:
                checks.append(_check("watch", "pcr", f"PCR {pcr:.2f} is bearish now, against a short put."))
            elif t == "CE" and pcr >= bullish:
                checks.append(_check("watch", "pcr", f"PCR {pcr:.2f} is bullish now, against a short call."))

        vol = mkt.get("vol") or {}
        if vol.get("state") == "expanding":
            checks.append(_check("watch", "vol", vol.get("text") or "Straddle premium is expanding."))

        overnight = mkt.get("overnight") or []
        if overnight and now.hour >= 14 and (z is None or z < 1.5):
            checks.append(_check("watch", "event", f"Gap risk tonight ({', '.join(overnight)}) and the strike is near: add a hedge or cut size."))

        if not longs:
            checks.append(_check("watch", "naked", "No hedge on this side: the loss is not capped."))

    status = max((c["level"] for c in checks), key=lambda s: RANK[s], default="hold")
    actions = suggest_actions(side, status, checks, mkt, short, now)
    return {
        "id": side["id"], "index": side["index"], "expiry": side["expiry"].isoformat(), "type": t,
        "product": side["product"], "status": status, "checks": checks, "metrics": metrics,
        "legs": [{k: (v.isoformat() if isinstance(v, date) else v) for k, v in l.items()} for l in side["legs"]],
        "actions": actions,
    }


def suggest_actions(side, status, checks, mkt, short, now) -> List[Dict[str, Any]]:
    kinds = {c["kind"] for c in checks if c["level"] in ("act", "watch")}
    legs = side["legs"]
    out: List[Dict[str, Any]] = []
    if not legs:
        return out
    pnl = _pnl(legs)
    close = {"id": "close", "label": "Book profit" if pnl >= 0 else "Book loss",
             "kind": "book_profit" if pnl >= 0 else "book_loss",
             "note": "Close every leg of this side.", "legs": close_legs(legs)}

    roll = None
    chain = mkt.get("chain") or []
    late_expiry = side["expiry"] == now.date() and now.hour >= 14
    if short and side["expiry"] == mkt.get("nearest") and chain and not late_expiry:
        t = side["type"]
        new_sell = pick_strike(chain, t, ROLL_SELL_DELTA, beyond=short["strike"])
        if new_sell:
            new_hedge = pick_strike(chain, t, ROLL_HEDGE_DELTA, beyond=new_sell["strike"])
            s = "call" if t == "CE" else "put"
            if new_hedge:
                lots = short["lots"]
                roll_legs = close_legs(legs) + [
                    {"token": new_sell[f"{s}_token"], "symbol": None, "strike": new_sell["strike"], "type": t, "action": "SELL", "lots": lots},
                    {"token": new_hedge[f"{s}_token"], "symbol": None, "strike": new_hedge["strike"], "type": t, "action": "BUY", "lots": lots},
                ]
                close_cost = sum((l["ltp"] if l["qty"] < 0 else -l["ltp"]) * abs(l["qty"]) for l in legs)
                new_credit = (new_sell[f"{s}_ltp"] - new_hedge[f"{s}_ltp"]) * lots * short["lot_size"]
                roll = {"id": "roll", "kind": "roll",
                        "label": f"Roll to {new_sell['strike']:g}/{new_hedge['strike']:g}",
                        "note": f"Close this side and sell {new_sell['strike']:g} {t} (~{abs(new_sell.get(f'{s}_delta') or 0):.2f}Δ) with a {new_hedge['strike']:g} hedge, same expiry.",
                        "net": round(new_credit - close_cost, 2), "legs": roll_legs}

    if status == "act":
        if roll and kinds & {"delta", "sigma", "stoploss", "wall"} and "itm" not in kinds and "expiry" not in kinds:
            out += [roll, close]
        else:
            out.append(close)
            if roll:
                out.append(roll)
    elif status == "book":
        out.append(close)
    elif status == "watch":
        if "naked" in kinds and short:
            h = pick_strike(chain, side["type"], ROLL_HEDGE_DELTA, beyond=short["strike"]) if side["expiry"] == mkt.get("nearest") else None
            if h:
                s = "call" if side["type"] == "CE" else "put"
                out.append({"id": "hedge", "kind": "add_hedge", "label": f"Add {h['strike']:g} hedge",
                            "note": "Cap the loss on the naked short.",
                            "legs": [{"token": h[f"{s}_token"], "symbol": None, "strike": h["strike"], "type": side["type"], "action": "BUY", "lots": short["lots"]}]})
        out.append(close)
        if roll and kinds & {"delta", "sigma", "stoploss", "wall", "pcr"}:
            out.append(roll)
    else:
        out.append(close)
    for a in out:
        a["legs"] = net_legs(a["legs"])
    return out


def net_legs(legs: List[Dict]) -> List[Dict]:
    """Merge orders on the same contract (a roll can buy back and re-sell the same strike)."""
    by: Dict[str, Dict] = {}
    for l in legs:
        signed = l["lots"] if l["action"] == "BUY" else -l["lots"]
        cur = by.setdefault(l["token"], dict(l, net=0))
        cur["net"] += signed
    out = []
    for l in by.values():
        if l["net"] == 0:
            continue
        out.append({**{k: v for k, v in l.items() if k != "net"}, "action": "BUY" if l["net"] > 0 else "SELL", "lots": abs(l["net"])})
    return out


def check_against_positions(legs: List[Dict], positions: List[Dict], lot_sizes: Dict[str, int]) -> Optional[str]:
    """
    Before an adjustment: an order that reduces a position must not exceed what is held,
    or a closing SELL of a hedge that is already gone would open a naked short.
    """
    held = {str(p.get("symboltoken")): int(_f(p.get("netqty"))) for p in positions or []}
    for l in legs:
        q = held.get(str(l["token"]), 0)
        units = l["lots"] * lot_sizes.get(str(l["token"]), 0)
        if l["action"] == "SELL" and q > 0 and units > q:
            return f"Position changed: only {q} held to sell. Refresh and try again."
        if l["action"] == "BUY" and q < 0 and units > -q and l.get("closing"):
            return f"Position changed: only {-q} short to buy back. Refresh and try again."
    return None


def summary(reports: List[Dict]) -> Dict[str, Any]:
    worst = max((r["status"] for r in reports), key=lambda s: RANK[s], default="hold")
    return {"status": worst, "count": len(reports), "pnl": round(sum(r["metrics"]["pnl"] for r in reports), 2)}

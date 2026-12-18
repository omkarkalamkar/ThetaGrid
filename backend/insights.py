"""
Market read for the position builder: how strong the directional case is,
where the OI walls are, what writers did in the last 15 minutes of the session,
and whether premium is expanding or cooling.

Everything here is a heuristic to size and place a position, not a prediction.
"""
import json
import logging
import os
from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("thetagrid.insights")


def clamp(x: float, lo: float = -1.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, x))


def lakh(v: float) -> str:
    """OI in lakh (units), e.g. 1823000 -> '18.2L'."""
    return f"{v / 1e5:.1f}L"


def _minutes(t: str) -> int:
    h, m = t[:5].split(":")
    return int(h) * 60 + int(m)


# ---------- PCR trend ----------
def pcr_change(hist: List[Dict[str, Any]], minutes: int = 30) -> Optional[float]:
    """PCR now minus PCR `minutes` ago (None until there is that much history)."""
    if len(hist) < 2:
        return None
    last = hist[-1]
    target = _minutes(last["time"]) - minutes
    past = [p for p in hist if _minutes(p["time"]) <= target]
    if not past:
        return None
    return round(last["pcr"] - past[-1]["pcr"], 3)


# ---------- Straddle: expanding or cooling ----------
def straddle_state(hist: List[Dict[str, Any]], minutes: int = 15) -> Optional[Dict[str, Any]]:
    if len(hist) < 5:
        return None
    last = hist[-1]
    target = _minutes(last["time"]) - minutes
    past = [p for p in hist if _minutes(p["time"]) <= target]
    if not past:
        return None
    now_p, then_p, avg = last["premium"], past[-1]["premium"], last.get("vwap") or last["premium"]
    move = (now_p - then_p) / then_p * 100 if then_p else 0.0
    above = now_p > avg
    if move >= 3 and above:
        state, text = "expanding", f"Straddle up {move:.1f}% in {minutes} min and above day avg: premium is expanding. Wait, or sell further out."
    elif move <= -3 and not above:
        state, text = "cooling", f"Straddle down {abs(move):.1f}% in {minutes} min and below day avg: premium is cooling, a good time to sell."
    elif above:
        state, text = "elevated", "Straddle is above its day avg: moves are bigger than earlier today."
    else:
        state, text = "calm", "Straddle is below its day avg."
    return {"state": state, "change_pct": round(move, 2), "above_avg": above, "text": text}


# ---------- OI walls ----------
WALL_RANGE = 0.03  # far round strikes collect OI too; only walls within ±3% of spot matter this week


def oi_wall(chain: List[Dict[str, Any]], opt_type: str, spot: float, within: float = WALL_RANGE) -> Optional[Dict[str, Any]]:
    """Highest OI strike on the writer's side near spot: puts at or below spot, calls at or above."""
    side = "put" if opt_type == "PE" else "call"
    rows = [r for r in chain if (r["strike"] <= spot if opt_type == "PE" else r["strike"] >= spot)
            and abs(r["strike"] - spot) <= spot * within and r.get(f"{side}_oi")]
    if not rows:
        return None
    top = max(rows, key=lambda r: r[f"{side}_oi"])
    return {"strike": top["strike"], "oi": top[f"{side}_oi"], "delta": abs(top.get(f"{side}_delta") or 0)}


def leg_tags(leg: Dict[str, Any], walls: Dict[str, Optional[Dict]], spot: float, em: Optional[float]) -> List[Dict[str, Any]]:
    """For a sold leg: is it behind the OI wall, and outside the 1σ expected move?"""
    if leg["action"] != "SELL":
        return []
    tags = []
    t, k = leg["type"], leg["strike"]
    w = walls.get(t)
    if w:
        name = "put" if t == "PE" else "call"
        behind = k <= w["strike"] if t == "PE" else k >= w["strike"]
        tags.append({"kind": "wall", "ok": behind,
                     "text": f"{'Behind' if behind else 'Inside'} {name} wall {w['strike']:,.0f} ({lakh(w['oi'])})"})
    if em:
        edge = spot - em if t == "PE" else spot + em
        outside = k <= edge if t == "PE" else k >= edge
        tags.append({"kind": "em", "ok": outside,
                     "text": f"{'Outside' if outside else 'Inside'} 1σ move ({edge:,.0f})"})
    return tags


# ---------- Closing 15 minutes ----------
CLOSE_FROM = (15, 15)
CLOSE_TO = (15, 30)
CLOSE_NEAR = 0.03  # strikes within ±3% of spot


def summarize_closing(ref: Dict[str, Dict], rows: List[Dict[str, Any]], spot: float) -> Dict[str, Any]:
    """
    OI and premium change per strike since 15:15. Writing = OI up with premium flat/down
    (short buildup); covering = OI down with premium up. Net writing per side decides the tip.
    """
    written = {"CE": 0, "PE": 0}
    covered = {"CE": 0, "PE": 0}
    total = {"CE": 0, "PE": 0}
    top: Dict[str, List[Tuple[float, int]]] = {"CE": [], "PE": []}
    for r in rows:
        if abs(r["strike"] - spot) > spot * CLOSE_NEAR:
            continue
        total[r["type"]] += r["oi"]
        base = ref.get(r["token"])
        if not base:
            continue
        d_oi = r["oi"] - base["oi"]
        d_px = r["ltp"] - base["ltp"]
        if d_oi > 0 and d_px <= 0:
            written[r["type"]] += d_oi
            top[r["type"]].append((r["strike"], d_oi))
        elif d_oi < 0 and d_px >= 0:
            covered[r["type"]] += -d_oi
    net = {t: written[t] - covered[t] for t in written}
    for t in top:
        top[t].sort(key=lambda x: -x[1])

    signal, strength, text = None, None, None
    dom = "PE" if net["PE"] >= net["CE"] else "CE"
    other = "CE" if dom == "PE" else "PE"
    ratio = net[dom] / max(net[other], 1) if net[other] > 0 else (99.0 if net[dom] > 0 else 0.0)
    meaningful = net[dom] > 0 and total[dom] > 0 and net[dom] >= total[dom] * 0.005
    if meaningful and ratio >= 1.8:
        signal = "bullish" if dom == "PE" else "bearish"
        strength = "strong" if ratio >= 3 else "moderate"
        strikes = " / ".join(f"{k:,.0f}" for k, _ in top[dom][:2])
        who = "Put" if dom == "PE" else "Call"
        text = (f"Last 15 min: {who.lower()} writers added {lakh(net[dom])} net "
                f"vs {lakh(max(net[other], 0))} on the other side"
                f"{f' (top {strikes} {dom})' if strikes else ''}. "
                f"Positional writers lean {signal}.")
    return {
        "window": "15:15-15:30",
        "net_call_writing": net["CE"], "net_put_writing": net["PE"],
        "top_call": [{"strike": k, "oi_change": v} for k, v in top["CE"][:3]],
        "top_put": [{"strike": k, "oi_change": v} for k, v in top["PE"][:3]],
        "signal": signal, "strength": strength, "text": text,
    }


class ClosingTracker:
    """
    Takes a per-strike OI/premium snapshot at 15:15 and keeps comparing the live
    values with it until the close. The result is kept (and saved) so the tip
    is still there next morning.
    """

    def __init__(self, path: str):
        self.path = path
        self.state: Dict[str, Any] = {"date": None, "ref": {}, "result": {}, "prev": None}
        self._saved_at = 0.0
        if os.path.exists(path):
            try:
                with open(path) as f:
                    self.state.update(json.load(f))
            except Exception as e:
                logger.error(f"Error loading {path}: {e}")

    def _save(self):
        try:
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.state, f)
            os.replace(tmp, self.path)
        except Exception as e:
            logger.error(f"Error saving {self.path}: {e}")

    def _roll(self, today: str):
        if self.state.get("date") == today:
            return
        if self.state.get("result"):
            self.state["prev"] = {"date": self.state["date"], "result": self.state["result"]}
        self.state.update(date=today, ref={}, result={})

    def update(self, now: datetime, index: str, rows: List[Dict[str, Any]], spot: float, ts: float):
        """rows: [{token, strike, type, oi, ltp}] for the expiry. Call every second; cheap outside 15:15-15:31."""
        hm = (now.hour, now.minute)
        if hm < CLOSE_FROM or hm > (CLOSE_TO[0], CLOSE_TO[1] + 1) or now.weekday() >= 5 or not spot:
            return
        self._roll(now.date().isoformat())
        ref = self.state["ref"]
        if index not in ref:
            if hm >= CLOSE_TO:
                return  # started too late to measure the window
            ref[index] = {r["token"]: {"oi": r["oi"], "ltp": r["ltp"]} for r in rows if r["oi"] > 0 and r["ltp"] > 0}
            self._save()
            return
        self.state["result"][index] = {**summarize_closing(ref[index], rows, spot), "as_of": now.strftime("%H:%M")}
        if ts - self._saved_at > 15:
            self._saved_at = ts
            self._save()

    def latest(self, index: str, now: datetime) -> Optional[Dict[str, Any]]:
        """
        Today's reading from 15:20. Otherwise the last session's, shown until 11:00
        (by then the morning has priced it in) and only if it is at most 4 days old.
        """
        today = now.date().isoformat()
        hm = (now.hour, now.minute)
        st = self.state
        if st.get("date") == today and hm >= (15, 20):
            r = (st.get("result") or {}).get(index)
            return {**r, "date": today, "today": True} if r else None
        if (11, 0) <= hm < (15, 20):
            return None
        src = (st.get("prev") or {}) if st.get("date") == today else st
        if not src.get("date") or (now.date() - date.fromisoformat(src["date"])).days > 4:
            return None
        r = (src.get("result") or {}).get(index)
        return {**r, "date": src["date"], "today": False} if r else None


# ---------- Overnight risk ----------
def overnight_risks(now: datetime, upcoming: List[Dict[str, Any]]) -> List[str]:
    """Reasons a position opened today carries extra gap risk into the next open."""
    out = []
    today = now.date()
    nxt = today + timedelta(days=1)
    for e in upcoming:
        d = date.fromisoformat(e["date"])
        t = e.get("time") or ""
        if e.get("impact") == "holiday":
            if e.get("country") == "IN" and d == nxt:
                out.append("Indian market closed tomorrow")
            continue
        if (d == today and t >= "15:30") or (d == nxt and t and t < "09:15"):
            out.append(f"{e.get('country', '')} {e['title']} tonight".strip())
    if today.weekday() == 4:
        out.append("weekend ahead")
    return out


# ---------- Conviction ----------
WEIGHTS = {"pcr": 0.30, "pcr_trend": 0.15, "buildup": 0.25, "price": 0.15, "closing": 0.15, "trend": 0.20}
SIZE_STEPS = [1.0, 0.75, 0.5]


def conviction(pcr: Optional[float], pcr_delta: Optional[float], bull_share: Optional[float],
               change_pct: Optional[float], closing: Optional[Dict[str, Any]],
               pcr_bias: str, overnight: List[str], vol: Optional[Dict[str, Any]],
               bands: Tuple[float, float], trend: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """
    Direction score in [-1, 1] from the available signals (weights re-normalised over
    the ones present), then a size and a recommended setup for the PCR-based bias.
    """
    bear_band, bull_band = bands
    signals = []

    def add(key, label, value, score):
        signals.append({"key": key, "label": label, "value": value, "score": round(score, 2)})

    if pcr:
        # Full strength at bull band + 0.25 (e.g. 1.40) or bear band - 0.25
        s = clamp((pcr - 1.0) / (bull_band - 1.0 + 0.25)) if pcr >= 1 else clamp((pcr - 1.0) / (1.0 - bear_band + 0.25))
        add("pcr", "PCR", f"{pcr:.2f}", s)
    if pcr_delta is not None:
        add("pcr_trend", "PCR 30 min", f"{pcr_delta:+.2f}", clamp(pcr_delta / 0.08))
    if bull_share is not None:
        add("buildup", "OI buildup", f"{bull_share * 100:.0f}% bullish", clamp((bull_share - 0.5) / 0.25))
    if change_pct is not None:
        add("price", "Spot today", f"{change_pct:+.2f}%", clamp(change_pct / 0.8))
    if closing and closing.get("signal"):
        sign = 1 if closing["signal"] == "bullish" else -1
        add("closing", "Closing writers", f"{closing['signal']} ({closing['strength']})",
            sign * (1.0 if closing["strength"] == "strong" else 0.6))

    if trend and trend.get("score") is not None:
        add("trend", "Trend (ST/EMA/RSI)", trend.get("regime") or "", clamp(trend["score"] / 0.7))

    wsum = sum(WEIGHTS[s["key"]] for s in signals)
    score = sum(WEIGHTS[s["key"]] * s["score"] for s in signals) / wsum if wsum else 0.0
    direction = "bullish" if score > 0.2 else "bearish" if score < -0.2 else "neutral"
    conv = round(abs(score) * 100)
    agree = direction == pcr_bias

    reasons = []
    if len(signals) < 3 and conv >= 35:
        conv = min(conv, 59)  # two signals are not enough for a strong call
    if agree and conv >= 60:
        level, step, setup = "strong", 0, "closer"
        reasons.append("signals line up strongly")
    elif agree and (conv >= 35 or direction == "neutral"):
        level, step, setup = "medium", 0, "smart"
        if len(signals) < 3:
            reasons.append(f"only {len(signals)} signal{'s' if len(signals) != 1 else ''} live yet")
    elif agree:
        level, step, setup = "weak", 1, "smart"
        reasons.append("signals are weak")
    else:
        level, step, setup = "conflict", 2, "smart"
        reasons.append(f"signals point {direction}, PCR says {pcr_bias}")

    if overnight:
        step = min(step + 1, len(SIZE_STEPS) - 1)
        setup = "smart"
        reasons.append("gap risk: " + ", ".join(overnight))
    if vol and vol["state"] == "expanding":
        setup = "smart"
        reasons.append("premium expanding")

    return {
        "score": round(score, 3),
        "direction": direction,
        "conviction": conv,
        "level": level,
        "agrees_with_pcr": agree,
        "size": SIZE_STEPS[step],
        "setup": setup,
        "reasons": reasons,
        "signals": signals,
    }


RECOMMENDED_IDS = {
    "bullish": {"closer": "pcs-aggr", "smart": "pcs-smart"},
    "bearish": {"closer": "ccs-aggr", "smart": "ccs-smart"},
    "neutral": {"closer": "ic-aggr", "smart": "ic-smart"},
}

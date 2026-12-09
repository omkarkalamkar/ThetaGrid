"""
Seller alerts evaluated on the server, so they reach the phone as push notifications
even when the app is closed. Same rules as the browser's alerts.js, plus straddle
falling back below its day average, the overall P&L target / stop-loss and the
position doctor turning to act or book.
"""
import json
import os
from typing import Any, Dict, List, Optional

CFG = {
    "pcr_cross_band": 0.02,
    "pcr_fast_delta": 0.10,
    "pcr_fast_window_min": 15,
    "straddle_buffer": 0.005,
    "straddle_from": "09:30",
    "sr_near": {"NIFTY": 40, "SENSEX": 130},
    "sr_break_buffer": {"NIFTY": 10, "SENSEX": 30},
    "cooldown_s": 600,
    "pcr_fast_cooldown_s": 900,
}
INDICES = ("NIFTY", "SENSEX")


def _minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")[:2]
    return int(h) * 60 + int(m)


def _pcr_minutes_ago(history: List[Dict], hm: str, minutes: int) -> Optional[float]:
    target = _minutes(hm) - minutes
    best = None
    for p in history or []:
        t = _minutes(p["time"][:5])
        if target - 3 <= t <= target:
            best = p
    return best["pcr"] if best else None


class AlertEngine:
    def __init__(self):
        self.pcr_side: Dict[str, str] = {}
        self.straddle_above: Dict[str, bool] = {}
        self.sr: Dict[str, str] = {}
        self.last: Dict[str, float] = {}

    def _fire(self, out: List[Dict], key: str, now_s: float, cooldown: float, kind: str, title: str, body: str, urgent=False):
        last = self.last.get(key)
        if last and now_s - last < cooldown:
            return
        self.last[key] = now_s
        out.append({"key": key, "kind": kind, "title": title, "body": body, "urgent": urgent})

    def evaluate(self, data: Dict[str, Any], pcr_history: Dict[str, List[Dict]], now_s: float, cfg=CFG) -> List[Dict]:
        out: List[Dict] = []
        if not data or data.get("demo_mode") or not data.get("timestamp"):
            return out
        hm = data["timestamp"][:5]

        if "15:25" <= hm < "15:32":
            for idx in INDICES:
                tip = (data.get(idx.lower()) or {}).get("closing_tip") or {}
                if tip.get("signal"):
                    strong = " (strong)" if tip.get("strength") == "strong" else ""
                    self._fire(out, f"closing-{idx}-{tip.get('date')}", now_s, 86400, "closing",
                               f"{idx} closing: writers {tip['signal']}{strong}", tip.get("text") or "")

        if hm < "09:15" or hm >= "15:30":
            return out

        for idx in INDICES:
            snap = data.get(idx.lower()) or {}
            if not snap:
                continue

            # 1. PCR crossing 1.0, or moving fast
            pcr = snap.get("pcr")
            if pcr is not None and (snap.get("pcr_coverage") or 0) >= 0.9:
                prev = self.pcr_side.get(idx)
                side = prev
                if pcr >= 1 + cfg["pcr_cross_band"]:
                    side = "above"
                elif pcr <= 1 - cfg["pcr_cross_band"]:
                    side = "below"
                if prev and side != prev:
                    self._fire(out, f"pcr-cross-{idx}-{side}", now_s, cfg["cooldown_s"], "pcr",
                               f"{idx} PCR crossed {side} 1.0",
                               f"PCR {pcr:.2f}: " + ("put writers now ahead (supportive)" if side == "above"
                                                    else "call writers now ahead (resistive)"))
                self.pcr_side[idx] = side
                past = _pcr_minutes_ago(pcr_history.get(idx, []), hm, cfg["pcr_fast_window_min"])
                if past is not None and abs(pcr - past) >= cfg["pcr_fast_delta"]:
                    up = pcr > past
                    self._fire(out, f"pcr-fast-{idx}-{'up' if up else 'down'}", now_s, cfg["pcr_fast_cooldown_s"], "pcr",
                               f"{idx} PCR {'rising' if up else 'falling'} fast",
                               f"{past:.2f} → {pcr:.2f} in {cfg['pcr_fast_window_min']} min: "
                               + ("put writing picking up" if up else "call writing picking up"))

            # 2. Straddle crossing its day average (VWAP), either way
            prem, avg = snap.get("straddle_premium"), snap.get("vwap")
            if snap.get("_live_premium") and prem and avg and prem > 0 and avg > 0 and hm >= cfg["straddle_from"]:
                was = self.straddle_above.get(idx)
                if prem > avg * (1 + cfg["straddle_buffer"]):
                    if was is False:
                        self._fire(out, f"straddle-up-{idx}", now_s, cfg["cooldown_s"], "straddle",
                                   f"{idx} straddle crossed above VWAP",
                                   f"Premium {prem:.1f} > VWAP {avg:.1f}: volatility rising, risk for sellers", urgent=True)
                    self.straddle_above[idx] = True
                elif prem < avg * (1 - cfg["straddle_buffer"]):
                    if was is True:
                        self._fire(out, f"straddle-down-{idx}", now_s, cfg["cooldown_s"], "straddle",
                                   f"{idx} straddle back below VWAP",
                                   f"Premium {prem:.1f} < VWAP {avg:.1f}: premium decaying again, good for sellers")
                    self.straddle_above[idx] = False

            # 3. Spot near / breaking the OI support and resistance
            spot = snap.get("spot")
            rank = {"far": 0, "near": 1, "broken": 2}
            for kind, lvl in (("support", snap.get("oi_support")), ("resistance", snap.get("oi_resistance"))):
                strike = (lvl or {}).get("strike")
                if not spot or not strike:
                    continue
                buf = cfg["sr_break_buffer"][idx]
                broken = spot < strike - buf if kind == "support" else spot > strike + buf
                near = not broken and abs(spot - strike) <= cfg["sr_near"][idx]
                zone = "broken" if broken else "near" if near else "far"
                k = f"{idx}-{kind}-{strike}"
                prev = self.sr.get(k)
                if prev is not None and rank[zone] > rank[prev]:
                    level = f"{strike:,.0f}"
                    if zone == "broken":
                        self._fire(out, f"sr-{k}-{zone}", now_s, cfg["cooldown_s"], "level",
                                   f"{idx} broke OI {kind} {level}",
                                   f"Spot {spot:,.1f} is {'below' if kind == 'support' else 'above'} the highest "
                                   f"{'put' if kind == 'support' else 'call'} OI strike", urgent=True)
                    else:
                        self._fire(out, f"sr-{k}-{zone}", now_s, cfg["cooldown_s"], "level",
                                   f"{idx} near OI {kind} {level}",
                                   f"Spot {spot:,.1f} is {abs(spot - strike):,.0f} pts from the {kind}")
                self.sr[k] = zone
        return out


class PnlLimits:
    """
    Overall P&L target and stop-loss for the day's positions (₹). Each fires once a day.
    With auto_exit on, hitting either one also exits every open position.
    """

    def __init__(self, path: str = "pnl_limits.json"):
        self.path = path
        self.data = {"target": None, "stoploss": None, "auto_exit": False, "day": None, "hit": {}}
        try:
            with open(path) as f:
                self.data.update(json.load(f))
        except (OSError, ValueError):
            pass

    def public(self) -> Dict[str, Any]:
        return {k: self.data.get(k) for k in ("target", "stoploss", "auto_exit", "day", "hit")}

    def set(self, target: Optional[float], stoploss: Optional[float], auto_exit: bool):
        self.data.update(target=abs(target) if target else None, stoploss=abs(stoploss) if stoploss else None,
                         auto_exit=bool(auto_exit), hit={})
        self._save()

    def _save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.data, f)
        os.replace(tmp, self.path)

    def check(self, pnl: float, day: str) -> Optional[str]:
        """'target' or 'stoploss' the first time today the P&L reaches it, else None."""
        if self.data.get("day") != day:
            self.data.update(day=day, hit={})
            self._save()
        t, sl = self.data.get("target"), self.data.get("stoploss")
        which = "target" if t and pnl >= t else "stoploss" if sl and pnl <= -sl else None
        if which and not self.data["hit"].get(which):
            self.data["hit"][which] = True
            self._save()
            return which
        return None


class PnlHistory:
    """Day P&L once a minute in market hours, kept on disk so a restart doesn't lose the curve."""

    def __init__(self, path: str = "pnl_history.json"):
        self.path = path
        self.data: Dict[str, Any] = {"day": None, "points": []}
        try:
            with open(path) as f:
                self.data.update(json.load(f))
        except (OSError, ValueError):
            pass

    def add(self, day: str, hhmm: str, pnl: float):
        if self.data.get("day") != day:
            self.data = {"day": day, "points": []}
        pts = self.data["points"]
        if pts and pts[-1][0] == hhmm:
            pts[-1][1] = round(pnl, 2)
        else:
            pts.append([hhmm, round(pnl, 2)])
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.data, f)
        os.replace(tmp, self.path)

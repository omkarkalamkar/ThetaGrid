"""
Paper algo: intraday ATM iron butterfly.

Sells the ATM call and put, buys wings on both sides so the loss is capped, re-centres
when the market runs away, and books profit / cuts loss by rules. PAPER ONLY: it never
sends an order; fills are the live LTP with a slippage allowance.

The caller (main.py) runs `step()` every few seconds with a market snapshot and sends
the returned notifications.
"""
import json
import logging
import math
import os
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional

logger = logging.getLogger(__name__)

# key: (type, min, max, default, label)
CONFIG_SPEC: Dict[str, tuple] = {
    "index":            (str,   None, None, "auto", "Index (auto = the one expiring first)"),
    "lots":             (int,   1, 50, 1, "Lots"),
    "entry_start":      (str,   None, None, "09:30", "Entry from"),
    "entry_end":        (str,   None, None, "10:30", "Entry until"),
    "exit_time":        (str,   None, None, "15:15", "Exit everything at"),
    "wing_mult":        (float, 0.3, 3.0, 1.0, "Wings at × straddle premium from ATM"),
    "max_loss_day":     (float, 500, 1e7, 5000, "Max loss per day (₹)"),
    "max_profit_day":   (float, 0, 1e7, 0, "Book the day at this profit (₹, 0 = off)"),
    "sl_pct":           (float, 5, 100, 30, "Stop-loss (% of credit)"),
    "target_pct":       (float, 5, 100, 25, "Target (% of credit)"),
    "trail_start_pct":  (float, 0, 100, 15, "Trail from (% of credit, 0 = off)"),
    "trail_gap_pct":    (float, 1, 50, 5, "Trail gap (% of credit)"),
    "adjust_trigger":   (float, 0.2, 2.0, 0.5, "Re-centre when spot moves × straddle"),
    "max_adjustments":  (int,   0, 5, 2, "Max adjustments"),
    "need_below_vwap":  (bool,  None, None, True, "Enter only when straddle is below VWAP"),
    "vwap_exit_pct":    (float, 0, 50, 5, "Exit when straddle is this % above VWAP (0 = off)"),
    "vwap_exit_min":    (int,   1, 30, 5, "…for this many minutes"),
    "max_vix":          (float, 0, 100, 22, "Skip the day above this VIX (0 = off)"),
    "skip_events":      (bool,  None, None, True, "Skip days with a big event in market hours"),
    "slippage_pct":     (float, 0, 5, 0.5, "Slippage per fill (%)"),
}
TIME_KEYS = ("entry_start", "entry_end", "exit_time")
HISTORY_DAYS = 90


def _defaults() -> Dict[str, Any]:
    return {k: v[3] for k, v in CONFIG_SPEC.items()}


def validate_config(raw: Dict[str, Any], current: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(current)
    for k, v in raw.items():
        if k not in CONFIG_SPEC:
            continue
        typ, lo, hi, _, label = CONFIG_SPEC[k]
        if typ is bool:
            out[k] = bool(v)
            continue
        if typ is str:
            v = str(v).strip().upper() if k == "index" else str(v).strip()
            if k == "index" and v not in ("AUTO", "NIFTY", "SENSEX"):
                raise ValueError("Index must be auto, NIFTY or SENSEX")
            if k in TIME_KEYS:
                try:
                    h, m = (int(x) for x in v.split(":"))
                    assert 0 <= h < 24 and 0 <= m < 60
                except Exception:
                    raise ValueError(f"{label}: use HH:MM")
                v = f"{h:02d}:{m:02d}"
            out[k] = v.lower() if k == "index" and v == "AUTO" else v
            continue
        try:
            v = typ(float(v))
        except (TypeError, ValueError):
            raise ValueError(f"{label}: not a number")
        if not (lo <= v <= hi):
            raise ValueError(f"{label}: must be between {lo:g} and {hi:g}")
        out[k] = v
    if not ("09:15" <= out["entry_start"] < out["entry_end"] <= out["exit_time"] <= "15:25"):
        raise ValueError("Times must run 09:15 ≤ entry from < entry until ≤ exit ≤ 15:25")
    if out["max_loss_day"] <= 0:
        raise ValueError("Max loss per day is required")
    return out


def inr(v: float) -> str:
    return f"{'+' if v > 0 else '-' if v < 0 else ''}₹{abs(v):,.0f}"


class PaperAlgo:
    def __init__(self, path: str = "algo.json"):
        self.path = path
        self.data: Dict[str, Any] = {"enabled": False, "config": _defaults(), "today": None, "history": []}
        try:
            with open(path) as f:
                saved = json.load(f)
            self.data.update(saved)
            self.data["config"] = {**_defaults(), **saved.get("config", {})}
        except (OSError, ValueError):
            pass

    # ---------- persistence ----------
    def save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.data, f)
        os.replace(tmp, self.path)

    @property
    def cfg(self) -> Dict[str, Any]:
        return self.data["config"]

    @property
    def today(self) -> Dict[str, Any]:
        return self.data["today"]

    def _log(self, now: datetime, text: str, out: List[Dict], push: bool = True, urgent: bool = False):
        self.today["log"].append({"t": now.strftime("%H:%M:%S"), "text": text})
        if push:
            out.append({"title": f"Algo (paper): {text.split(':')[0]}", "body": text, "urgent": urgent})

    def _new_day(self, day: str):
        t = self.today
        if t and t.get("day") != day and (t.get("trades") or t.get("status") == "open"):
            self.data["history"].insert(0, {
                "date": t["day"], "index": t.get("index"), "pnl": round(t.get("pnl", 0), 2),
                "trades": t.get("trades", 0), "adjustments": t.get("adjustments", 0),
                "result": t.get("reason") or t.get("status"),
            })
            del self.data["history"][HISTORY_DAYS:]
        self.data["today"] = {
            "day": day, "status": "waiting", "reason": "", "index": None, "lot": 0, "qty": 0,
            "legs": [], "center": None, "entry_straddle": None, "credit0": 0.0, "max_loss": 0.0,
            "realized": 0.0, "pnl": 0.0, "peak": 0.0, "adjustments": 0, "trades": 0,
            "above_vwap_since": None, "mtm": [], "log": [], "wait": "",
        }

    # ---------- pricing ----------
    def _slip(self) -> float:
        return self.cfg["slippage_pct"] / 100.0

    def _fill(self, action: str, ltp: float) -> float:
        s = self._slip()
        return round(ltp * (1 - s) if action == "SELL" else ltp * (1 + s), 2)

    @staticmethod
    def _ltp(chain: Dict[float, Dict], leg: Dict) -> Optional[float]:
        row = chain.get(leg["strike"])
        px = row and row.get("call_ltp" if leg["type"] == "CE" else "put_ltp")
        return px or None

    def _open_mtm(self) -> float:
        t = self.today
        total = 0.0
        for l in t["legs"]:
            d = (l["entry"] - l["ltp"]) if l["action"] == "SELL" else (l["ltp"] - l["entry"])
            total += d * t["qty"]
        return total

    def _close_legs(self) -> float:
        """Exit every open leg at LTP with slippage; returns realized P&L of those legs."""
        t = self.today
        got = 0.0
        for l in t["legs"]:
            out = self._fill("BUY" if l["action"] == "SELL" else "SELL", l["ltp"])
            got += ((l["entry"] - out) if l["action"] == "SELL" else (out - l["entry"])) * t["qty"]
        t["realized"] += got
        t["legs"] = []
        return got

    def _build_fly(self, m: Dict[str, Any], budget: float) -> Optional[Dict[str, Any]]:
        """ATM fly sized so its own max loss fits in `budget`. None (with t['wait']) if it can't."""
        t, cfg = self.today, self.cfg
        gap, center, straddle, chain, lot = m["gap"], m["atm"], m["straddle"], m["chain"], m["lot"]
        if not (center and straddle and lot):
            t["wait"] = "Waiting for live prices"
            return None
        dist = max(gap, math.ceil(cfg["wing_mult"] * straddle / gap) * gap)
        while dist >= gap:
            legs = [
                {"action": "SELL", "type": "CE", "strike": center},
                {"action": "SELL", "type": "PE", "strike": center},
                {"action": "BUY", "type": "CE", "strike": center + dist},
                {"action": "BUY", "type": "PE", "strike": center - dist},
            ]
            pxs = [self._ltp(chain, l) for l in legs]
            if not all(pxs):
                t["wait"] = "Waiting for prices on the fly's strikes"
                return None
            for l, px in zip(legs, pxs):
                l["ltp"] = px
                l["entry"] = self._fill(l["action"], px)
            credit = sum(l["entry"] if l["action"] == "SELL" else -l["entry"] for l in legs)
            loss_u = dist - credit  # worst case per unit at expiry
            # Sizing also allows for exit slippage on deep in-the-money legs in a crash
            worst_u = loss_u + self._slip() * 2 * dist
            if credit > 0 and loss_u > 0:
                lots = min(cfg["lots"], int(budget // (worst_u * lot)))
                if lots >= 1:
                    return {"legs": legs, "lots": lots, "qty": lots * lot, "credit_u": credit,
                            "loss_u": loss_u, "dist": dist}
            dist -= gap  # tighter wings: smaller max loss
        t["wait"] = f"Max loss ₹{budget:,.0f} left is too small for even 1 lot"
        return None

    def _open(self, now: datetime, m: Dict[str, Any], out: List[Dict], why: str) -> bool:
        t = self.today
        budget = self.cfg["max_loss_day"] + min(0.0, t["realized"])
        fly = self._build_fly(m, budget)
        if not fly:
            return False
        first = not t["trades"] and not t["legs"] and t["credit0"] == 0
        t.update(index=m["index"], lot=m["lot"], qty=fly["qty"], legs=fly["legs"], center=m["atm"],
                 max_loss=round(fly["loss_u"] * fly["qty"], 2), status="open", wait="")
        if first or why == "entry":
            t["entry_straddle"] = m["straddle"]
            t["credit0"] = round(fly["credit_u"] * fly["qty"], 2)
            t["peak"] = 0.0
        s = lambda v: f"{v:,.0f}"
        text = (f"{'Entered' if why == 'entry' else 'Re-centred'}: {m['index']} iron fly {s(m['atm'])} "
                f"(wings {s(m['atm'] - fly['dist'])}/{s(m['atm'] + fly['dist'])}), {fly['lots']} lot · "
                f"credit {inr(fly['credit_u'] * fly['qty'])} · max loss {inr(-fly['loss_u'] * fly['qty'])}")
        self._log(now, text, out)
        return True

    def _exit(self, now: datetime, reason: str, out: List[Dict], stopped: bool = False, urgent: bool = False):
        t = self.today
        self._close_legs()
        t["pnl"] = round(t["realized"], 2)
        t["trades"] += 1
        t["status"] = "stopped" if stopped else "done"
        t["reason"] = reason
        self._log(now, f"Exited: {reason} · day P&L {inr(t['pnl'])}", out, urgent=urgent)

    # ---------- main step ----------
    def step(self, now: datetime, market: Callable[[str], Optional[Dict[str, Any]]],
             expiry_index: str, vix: Optional[float], event_today: Optional[str]) -> List[Dict]:
        """Advance one tick. `market(index)` returns spot/atm/gap/straddle/vwap/lot/chain or None."""
        out: List[Dict] = []
        day = now.strftime("%Y-%m-%d")
        if not self.today or self.today.get("day") != day:
            self._new_day(day)
        t, cfg = self.today, self.cfg
        hm = now.strftime("%H:%M")

        if t["status"] == "open":
            m = market(t["index"])
            if not m:
                return out
            for l in t["legs"]:
                px = self._ltp(m["chain"], l)
                if px:
                    l["ltp"] = px
            t["pnl"] = round(t["realized"] + self._open_mtm(), 2)
            t["peak"] = max(t["peak"], t["pnl"])
            if not t["mtm"] or t["mtm"][-1][0] != hm:
                t["mtm"].append([hm, t["pnl"]])
            else:
                t["mtm"][-1][1] = t["pnl"]
            c0, pnl = t["credit0"], t["pnl"]

            if not self.data["enabled"]:
                return self._exit(now, "Algo turned off", out) or out
            if pnl <= -cfg["max_loss_day"]:
                return self._exit(now, f"Max loss of ₹{cfg['max_loss_day']:,.0f} hit", out, stopped=True, urgent=True) or out
            if pnl <= -cfg["sl_pct"] / 100 * c0:
                return self._exit(now, f"Stop-loss ({cfg['sl_pct']:g}% of credit)", out, urgent=True) or out
            if pnl >= cfg["target_pct"] / 100 * c0:
                return self._exit(now, f"Target ({cfg['target_pct']:g}% of credit)", out) or out
            if cfg["max_profit_day"] and pnl >= cfg["max_profit_day"]:
                return self._exit(now, f"Day profit ₹{cfg['max_profit_day']:,.0f} reached", out) or out
            if (cfg["trail_start_pct"] and t["peak"] >= cfg["trail_start_pct"] / 100 * c0
                    and pnl <= t["peak"] - cfg["trail_gap_pct"] / 100 * c0):
                return self._exit(now, f"Trailing stop (peak {inr(t['peak'])})", out) or out
            if cfg["vwap_exit_pct"] and m.get("vwap") and m.get("straddle"):
                if m["straddle"] > m["vwap"] * (1 + cfg["vwap_exit_pct"] / 100):
                    t["above_vwap_since"] = t["above_vwap_since"] or now.timestamp()
                    if now.timestamp() - t["above_vwap_since"] >= cfg["vwap_exit_min"] * 60:
                        return self._exit(now, f"Straddle {cfg['vwap_exit_pct']:g}% above VWAP for {cfg['vwap_exit_min']} min", out) or out
                else:
                    t["above_vwap_since"] = None
            if hm >= cfg["exit_time"]:
                return self._exit(now, f"Time exit {cfg['exit_time']}", out) or out
            if m.get("spot") and t["entry_straddle"] and abs(m["spot"] - t["center"]) >= cfg["adjust_trigger"] * t["entry_straddle"]:
                if t["adjustments"] >= cfg["max_adjustments"]:
                    return self._exit(now, f"Market ran away after {t['adjustments']} adjustment(s)", out) or out
                got = self._close_legs()
                t["adjustments"] += 1
                self._log(now, f"Adjustment {t['adjustments']}: spot {m['spot']:,.0f} moved from {t['center']:,.0f}, "
                               f"closed the fly ({inr(got)})", out, push=False)
                if not self._open(now, m, out, "adjust"):
                    t["pnl"] = round(t["realized"], 2)
                    return self._exit(now, f"Could not re-centre: {t['wait']}", out) or out
            return out

        # ---- not in a trade ----
        if not self.data["enabled"] or t["status"] != "waiting":
            return out
        if hm < cfg["entry_start"]:
            t["wait"] = f"Entry window opens at {cfg['entry_start']}"
            return out
        if hm >= cfg["entry_end"]:
            t["status"], t["reason"] = "done", "No entry: conditions not met in the entry window"
            self._log(now, t["reason"], out, push=False)
            return out
        if cfg["max_vix"] and vix and vix > cfg["max_vix"]:
            t["status"], t["reason"] = "skipped", f"Skipped: VIX {vix:.1f} above {cfg['max_vix']:g}"
            self._log(now, t["reason"], out)
            return out
        if cfg["skip_events"] and event_today:
            t["status"], t["reason"] = "skipped", f"Skipped: {event_today}"
            self._log(now, t["reason"], out)
            return out
        index = expiry_index if cfg["index"] == "auto" else cfg["index"]
        m = market(index)
        if not m or not m.get("straddle"):
            t["wait"] = "Waiting for live prices"
            return out
        if cfg["need_below_vwap"]:
            if not m.get("vwap"):
                t["wait"] = "Waiting for straddle VWAP"
                return out
            if m["straddle"] >= m["vwap"]:
                t["wait"] = f"Straddle {m['straddle']:.1f} is above VWAP {m['vwap']:.1f}: waiting for it to dip below"
                return out
        self._open(now, m, out, "entry")
        return out

    def exit_now(self, now: datetime, market: Callable[[str], Optional[Dict[str, Any]]]) -> List[Dict]:
        out: List[Dict] = []
        t = self.today
        if not t or t["status"] != "open":
            return out
        m = market(t["index"])
        if m:
            for l in t["legs"]:
                px = self._ltp(m["chain"], l)
                if px:
                    l["ltp"] = px
        self._exit(now, "Exited by you", out)
        return out

    def public(self) -> Dict[str, Any]:
        hist = self.data["history"]
        wins = [h for h in hist if h["pnl"] > 0]
        traded = [h for h in hist if h["trades"]]
        return {
            "enabled": self.data["enabled"], "paper": True, "config": self.cfg,
            "spec": {k: {"type": v[0].__name__, "min": v[1], "max": v[2], "label": v[4]} for k, v in CONFIG_SPEC.items()},
            "today": self.today, "history": hist,
            "stats": {
                "days": len(traded), "total": round(sum(h["pnl"] for h in traded), 2),
                "win_rate": round(len(wins) / len(traded) * 100, 1) if traded else None,
                "best": max((h["pnl"] for h in traded), default=None),
                "worst": min((h["pnl"] for h in traded), default=None),
            },
        }

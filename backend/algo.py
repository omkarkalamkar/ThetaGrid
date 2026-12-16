"""
Paper algo: intraday rolling ATM straddle, each side hedged.

Sells the ATM call and the ATM put, each with a wing bought further out (so every side
has a capped loss). The two sides are managed on their own:
  * target hit on a side (its short leg decayed X%) -> book it and sell that side again
    at the new ATM ("roll"), up to a limit and only until the roll cut-off time;
  * stop-loss hit on a side (its short leg up Y%) -> cut that side and leave it alone
    for the rest of the day.
Day guards: max loss (hard stop), optional day profit, time exit.

PAPER ONLY: it never sends an order. Fills are the live LTP with a slippage allowance.
Lots are sized from the paper capital: limited by margin use and by the day's max loss.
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
    "capital":          (float, 50000, 1e9, 1000000, "Paper capital (₹)"),
    "margin_use_pct":   (float, 10, 100, 50, "Use up to this % of capital as margin"),
    "lots":             (int,   0, 200, 0, "Lots (0 = size from capital)"),
    "sizing":           (str,   None, None, "risk", "Size by: risk (margin and max loss) or margin (full use)"),
    "max_loss_day":     (float, 500, 1e8, 20000, "Max loss per day (₹)"),
    "max_profit_day":   (float, 0, 1e8, 0, "Book the day at this profit (₹, 0 = off)"),
    "lock_at":          (float, 0, 1e8, 10000, "Profit lock starts at day P&L (₹, 0 = off)"),
    "lock_keep_pct":    (float, 10, 95, 50, "…then exit if P&L falls below this % of the day's peak"),
    "leg_target_pct":   (float, 5, 95, 50, "Side target: sold leg decays by %"),
    "leg_sl_pct":       (float, 5, 200, 30, "Side stop-loss: sold leg rises by %"),
    "max_rolls":        (int,   0, 10, 3, "Max re-sells per side after a target"),
    "index":            (str,   None, None, "auto", "Index (auto = the one expiring first)"),
    "wing_mult":        (float, 0.3, 3.0, 1.0, "Hedge at × straddle premium from ATM"),
    "gap_safe":         (bool,  None, None, True, "Size so even a gap up to a hedge stays within max loss"),
    "entry_start":      (str,   None, None, "09:30", "Entry from"),
    "entry_end":        (str,   None, None, "10:30", "Entry until"),
    "roll_until":       (str,   None, None, "14:30", "No new sells after"),
    "exit_time":        (str,   None, None, "15:15", "Exit everything at"),
    "need_below_vwap":  (bool,  None, None, True, "Enter only when straddle is below VWAP"),
    "max_vix":          (float, 0, 100, 22, "Skip the day above this VIX (0 = off)"),
    "skip_events":      (bool,  None, None, True, "Skip days with a big event still ahead in market hours"),
    "slippage_pct":     (float, 0, 5, 0.5, "Slippage per fill (%)"),
}
TIME_KEYS = ("entry_start", "entry_end", "roll_until", "exit_time")
HISTORY_DAYS = 120
SIDES = ("CE", "PE")


def _defaults() -> Dict[str, Any]:
    return {k: v[3] for k, v in CONFIG_SPEC.items()}


def validate_config(raw: Dict[str, Any], current: Dict[str, Any]) -> Dict[str, Any]:
    out = {**_defaults(), **{k: v for k, v in current.items() if k in CONFIG_SPEC}}
    for k, v in raw.items():
        if k not in CONFIG_SPEC:
            continue
        typ, lo, hi, _, label = CONFIG_SPEC[k]
        if typ is bool:
            out[k] = bool(v)
            continue
        if typ is str:
            v = str(v).strip()
            if k == "sizing":
                if v.lower() not in ("risk", "margin"):
                    raise ValueError("Size by must be risk or margin")
                out[k] = v.lower()
                continue
            if k == "index":
                v = v.upper()
                if v not in ("AUTO", "NIFTY", "SENSEX"):
                    raise ValueError("Index must be auto, NIFTY or SENSEX")
                out[k] = "auto" if v == "AUTO" else v
                continue
            try:
                h, m = (int(x) for x in v.split(":"))
                assert 0 <= h < 24 and 0 <= m < 60
            except Exception:
                raise ValueError(f"{label}: use HH:MM")
            out[k] = f"{h:02d}:{m:02d}"
            continue
        try:
            v = typ(float(v))
        except (TypeError, ValueError):
            raise ValueError(f"{label}: not a number")
        if not (lo <= v <= hi):
            raise ValueError(f"{label}: must be between {lo:g} and {hi:g}")
        out[k] = v
    if not ("09:15" <= out["entry_start"] < out["entry_end"] <= out["roll_until"] <= out["exit_time"] <= "15:25"):
        raise ValueError("Times must run 09:15 ≤ entry from < entry until ≤ no new sells after ≤ exit ≤ 15:25")
    if out["max_loss_day"] >= out["capital"]:
        raise ValueError("Max loss per day must be below the capital")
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
            old = saved.get("config", {})
            # Settings from the old iron-fly engine don't carry over: start from the defaults
            self.data["config"] = validate_config({}, old if "capital" in old else {})
        except (OSError, ValueError):
            pass
        t = self.data.get("today")
        if t and "sides" not in t:  # state from the old iron-fly engine: close its books
            self._archive(t)
            self.data["today"] = None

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

    def _archive(self, t: Dict[str, Any]):
        if t.get("trades") or t.get("status") == "open" or t.get("sells"):
            self.data["history"].insert(0, {
                "date": t["day"], "index": t.get("index"), "pnl": round(t.get("pnl", 0), 2),
                "trades": t.get("sells") or t.get("trades", 0), "lots": t.get("lots"),
                "result": t.get("reason") or t.get("status"),
            })
            del self.data["history"][HISTORY_DAYS:]

    def _log(self, now: datetime, text: str, out: List[Dict], push: bool = True, urgent: bool = False):
        self.today["log"].append({"t": now.strftime("%H:%M:%S"), "text": text})
        if push:
            out.append({"title": f"Algo (paper): {text.split(':')[0]}", "body": text, "urgent": urgent})

    def _new_day(self, day: str):
        if self.today and self.today.get("day") != day:
            self._archive(self.today)
        self.data["today"] = {
            "day": day, "status": "waiting", "reason": "", "wait": "", "index": None,
            "lot": 0, "lots": 0, "qty": 0, "sizing": None,
            "sides": {}, "realized": 0.0, "pnl": 0.0, "peak": 0.0, "low": 0.0, "sells": 0,
            "mtm": [], "log": [],
        }

    # ---------- pricing ----------
    def _fill(self, action: str, ltp: float) -> float:
        s = self.cfg["slippage_pct"] / 100.0
        return round(ltp * (1 - s) if action == "SELL" else ltp * (1 + s), 2)

    @staticmethod
    def _px(chain: Dict[float, Dict], opt_type: str, strike: float) -> Optional[float]:
        row = chain.get(strike)
        return (row and row.get("call_ltp" if opt_type == "CE" else "put_ltp")) or None

    @staticmethod
    def _token(chain: Dict[float, Dict], opt_type: str, strike: float) -> Optional[str]:
        row = chain.get(strike)
        return row and row.get("call_token" if opt_type == "CE" else "put_token")

    def _side_pnl(self, s: Dict[str, Any]) -> float:
        q = self.today["qty"]
        open_part = 0.0
        if s["status"] == "open":
            open_part = ((s["short"]["entry"] - s["short"]["ltp"]) + (s["hedge"]["ltp"] - s["hedge"]["entry"])) * q
        return s["realized"] + open_part

    def _plan_side(self, opt_type: str, m: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Short at ATM, hedge `wing_mult` × straddle further out. None if a price is missing."""
        atm, gap = m["atm"], m["gap"]
        dist = max(gap, math.ceil(self.cfg["wing_mult"] * (m["straddle"] or 0) / gap) * gap)
        hedge_k = atm + dist if opt_type == "CE" else atm - dist
        sp, hp = self._px(m["chain"], opt_type, atm), self._px(m["chain"], opt_type, hedge_k)
        if not (sp and hp):
            return None
        return {"type": opt_type, "dist": dist,
                "short": {"strike": atm, "ltp": sp, "token": self._token(m["chain"], opt_type, atm)},
                "hedge": {"strike": hedge_k, "ltp": hp, "token": self._token(m["chain"], opt_type, hedge_k)}}

    def _open_side(self, plan: Dict[str, Any], prev: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        cfg = self.cfg
        short = dict(plan["short"], entry=self._fill("SELL", plan["short"]["ltp"]))
        hedge = dict(plan["hedge"], entry=self._fill("BUY", plan["hedge"]["ltp"]))
        side = prev or {"type": plan["type"], "realized": 0.0, "rolls": -1, "booked": 0}
        side.update(status="open", short=short, hedge=hedge, rolls=side["rolls"] + 1,
                    target_px=round(short["entry"] * (1 - cfg["leg_target_pct"] / 100), 2),
                    sl_px=round(short["entry"] * (1 + cfg["leg_sl_pct"] / 100), 2))
        self.today["sells"] += 1
        return side

    def _close_side(self, s: Dict[str, Any], status: str) -> float:
        q = self.today["qty"]
        out_s = self._fill("BUY", s["short"]["ltp"])
        out_h = self._fill("SELL", s["hedge"]["ltp"])
        got = ((s["short"]["entry"] - out_s) + (out_h - s["hedge"]["entry"])) * q
        s["realized"] += got
        s["status"] = status
        s["exit"] = {"short": out_s, "hedge": out_h}
        return got

    def _size(self, plans: List[Dict[str, Any]], m: Dict[str, Any],
              margin_fn: Callable[[str, List[Dict], int], Optional[float]]) -> Optional[Dict[str, Any]]:
        """Lots from the paper capital: margin use and the day's max loss both have to fit."""
        cfg, lot = self.cfg, m["lot"]
        legs = [{"token": p["short"]["token"], "action": "SELL"} for p in plans] + \
               [{"token": p["hedge"]["token"], "action": "BUY"} for p in plans]
        margin1, src = None, "broker"
        try:
            margin1 = margin_fn(m["index"], legs, lot)
        except Exception as e:
            logger.info(f"Algo margin: {e}")
        if not margin1:
            # Estimate: 2% exposure per short leg + the hedged spread's width
            src = "estimate"
            margin1 = sum(0.02 * m["spot"] * lot + min(p["dist"], 0.035 * m["spot"]) * lot for p in plans)
        by_margin = int(cfg["capital"] * cfg["margin_use_pct"] / 100 // margin1)
        # Worst ordinary day: both sides stopped out, with exit slippage
        slip = cfg["slippage_pct"] / 100
        loss1 = sum(p["short"]["ltp"] * (cfg["leg_sl_pct"] / 100 + 2 * slip) + p["hedge"]["ltp"] * 2 * slip
                    for p in plans) * lot
        if cfg["gap_safe"]:
            # A gap runs one side to its hedge: that side loses width − its credit, the other keeps its credit
            gap1 = max(p["dist"] - (p["short"]["ltp"] - p["hedge"]["ltp"]) + 2 * slip * p["dist"] for p in plans) * lot
            gap1 -= min(p["short"]["ltp"] - p["hedge"]["ltp"] for p in plans) * lot * 0.5  # keep only half of it
            loss1 = max(loss1, gap1)
        by_loss = int(cfg["max_loss_day"] // loss1) if loss1 > 0 else by_margin
        # "margin" sizing fills the margin; the day's max loss is then only enforced by the hard stop
        lots = by_margin if cfg["sizing"] == "margin" else min(by_margin, by_loss)
        if cfg["lots"]:
            lots = min(lots, cfg["lots"])
        limit = ("your lots setting" if cfg["lots"] and lots == cfg["lots"]
                 else "margin" if cfg["sizing"] == "margin" or by_margin < by_loss else "max loss")
        return {"lots": lots, "margin_lot": round(margin1, 2), "margin_src": src, "by_margin": by_margin,
                "by_loss": by_loss, "loss_lot": round(loss1, 2), "limit": limit,
                "margin_used": round(margin1 * lots, 2)}

    # ---------- exits ----------
    def _close_all(self, now: datetime, reason: str, out: List[Dict], status: str = "done", urgent: bool = False):
        t = self.today
        for s in t["sides"].values():
            if s["status"] == "open":
                self._close_side(s, "closed")
        t["pnl"] = round(sum(s["realized"] for s in t["sides"].values()), 2)
        t["status"], t["reason"] = status, reason
        self._log(now, f"Exited: {reason} · day P&L {inr(t['pnl'])}", out, urgent=urgent)

    # ---------- main step ----------
    def step(self, now: datetime, market: Callable[[str], Optional[Dict[str, Any]]],
             expiry_index: str, vix: Optional[float], event_ahead: Optional[str],
             margin_fn: Callable[[str, List[Dict], int], Optional[float]] = lambda index, legs, qty: None) -> List[Dict]:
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
            for s in t["sides"].values():
                if s["status"] == "open":
                    s["short"]["ltp"] = self._px(m["chain"], s["type"], s["short"]["strike"]) or s["short"]["ltp"]
                    s["hedge"]["ltp"] = self._px(m["chain"], s["type"], s["hedge"]["strike"]) or s["hedge"]["ltp"]
            t["pnl"] = round(sum(self._side_pnl(s) for s in t["sides"].values()), 2)
            t["peak"], t["low"] = max(t["peak"], t["pnl"]), min(t["low"], t["pnl"])
            if not t["mtm"] or t["mtm"][-1][0] != hm:
                t["mtm"].append([hm, t["pnl"]])
            else:
                t["mtm"][-1][1] = t["pnl"]

            if not self.data["enabled"]:
                self._close_all(now, "Algo turned off", out)
                return out
            if t["pnl"] <= -cfg["max_loss_day"]:
                self._close_all(now, f"Max loss of ₹{cfg['max_loss_day']:,.0f} hit: done for the day", out, "stopped", True)
                return out
            if cfg["max_profit_day"] and t["pnl"] >= cfg["max_profit_day"]:
                self._close_all(now, f"Day profit ₹{cfg['max_profit_day']:,.0f} reached", out)
                return out
            if cfg["lock_at"] and t["peak"] >= cfg["lock_at"] and t["pnl"] <= t["peak"] * cfg["lock_keep_pct"] / 100:
                self._close_all(now, f"Profit lock: kept {cfg['lock_keep_pct']:g}% of the peak {inr(t['peak'])}", out)
                return out
            if hm >= cfg["exit_time"]:
                self._close_all(now, f"Time exit {cfg['exit_time']}", out)
                return out

            for typ in SIDES:
                s = t["sides"].get(typ)
                if not s or s["status"] != "open":
                    continue
                k = f"{s['short']['strike']:,.0f} {typ}"
                if s["short"]["ltp"] >= s["sl_px"]:
                    got = self._close_side(s, "stopped")
                    self._log(now, f"{typ} stop-loss: {k} at {s['short']['ltp']:.2f} (sold {s['short']['entry']:.2f}), "
                                   f"side cut {inr(got)}. Staying out of {typ} today", out, urgent=True)
                elif s["short"]["ltp"] <= s["target_px"]:
                    got = self._close_side(s, "booked")
                    s["booked"] += 1
                    msg = f"{typ} target: {k} decayed to {s['short']['ltp']:.2f} (sold {s['short']['entry']:.2f}), booked {inr(got)}"
                    plan = self._plan_side(typ, m) if hm < cfg["roll_until"] and s["rolls"] < cfg["max_rolls"] else None
                    if plan:
                        self._open_side(plan, s)
                        msg += f". Sold {typ} again at ATM {plan['short']['strike']:,.0f} @ {s['short']['entry']:.2f} (roll {s['rolls']}/{cfg['max_rolls']})"
                    else:
                        s["status"] = "closed"
                        msg += ". No re-sell: " + ("after the cut-off" if hm >= cfg["roll_until"] else "roll limit reached"
                                                   if s["rolls"] >= cfg["max_rolls"] else "no price")
                    self._log(now, msg, out)
            if not any(s["status"] == "open" for s in t["sides"].values()):
                t["pnl"] = round(sum(s["realized"] for s in t["sides"].values()), 2)
                stopped = [x for x, s in t["sides"].items() if s["status"] == "stopped"]
                t["status"] = "done"
                t["reason"] = f"Both sides done ({', '.join(stopped) + ' stopped' if stopped else 'targets booked'})"
                self._log(now, f"Day over: {t['reason']} · day P&L {inr(t['pnl'])}", out)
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
        if cfg["skip_events"] and event_ahead:
            t["status"], t["reason"] = "skipped", f"Skipped: {event_ahead}"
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
        plans = [self._plan_side(x, m) for x in SIDES]
        if not all(plans):
            t["wait"] = "Waiting for prices on the ATM and hedge strikes"
            return out
        size = self._size(plans, m, margin_fn)
        if size["lots"] < 1:
            t["wait"] = (f"Not even 1 lot fits: 1 lot needs ₹{size['margin_lot']:,.0f} margin and can lose "
                         f"₹{size['loss_lot']:,.0f} if both sides stop out")
            return out
        t.update(index=index, lot=m["lot"], lots=size["lots"], qty=size["lots"] * m["lot"], sizing=size,
                 status="open", wait="")
        for p in plans:
            t["sides"][p["type"]] = self._open_side(p, None)
        ce, pe = t["sides"]["CE"], t["sides"]["PE"]
        credit = (ce["short"]["entry"] + pe["short"]["entry"] - ce["hedge"]["entry"] - pe["hedge"]["entry"]) * t["qty"]
        self._log(now, (f"Entered: {index} straddle {m['atm']:,.0f} · {size['lots']} lots ({t['qty']} qty) · "
                        f"CE @ {ce['short']['entry']:.2f}, PE @ {pe['short']['entry']:.2f} · hedges "
                        f"{ce['hedge']['strike']:,.0f} CE / {pe['hedge']['strike']:,.0f} PE · net credit {inr(credit)} · "
                        f"margin ₹{size['margin_used']:,.0f} ({size['limit']} sets the size)"), out)
        return out

    def exit_now(self, now: datetime, market: Callable[[str], Optional[Dict[str, Any]]]) -> List[Dict]:
        out: List[Dict] = []
        t = self.today
        if not t or t["status"] != "open":
            return out
        m = market(t["index"])
        if m:
            for s in t["sides"].values():
                if s["status"] == "open":
                    s["short"]["ltp"] = self._px(m["chain"], s["type"], s["short"]["strike"]) or s["short"]["ltp"]
                    s["hedge"]["ltp"] = self._px(m["chain"], s["type"], s["hedge"]["strike"]) or s["hedge"]["ltp"]
        self._close_all(now, "Exited by you", out)
        return out

    def public(self) -> Dict[str, Any]:
        hist = self.data["history"]
        traded = [h for h in hist if h.get("trades")]
        wins = [h for h in traded if h["pnl"] > 0]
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

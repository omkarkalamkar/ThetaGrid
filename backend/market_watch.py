"""
Timed and early-warning alerts that reach the phone even when the app is closed:

- Daily 15:20 reminder to review positions before the close.
- GIFT Nifty gap alarm, 08:45-09:07: GIFT's premium over the NIFTY close compared with
  yesterday's closing premium (the usual futures carry), so only the real gap is counted.
  Repeats until the notification is tapped, and can also ring the phone (alarm.py).
- Event countdown: 30 min before high-impact India / US events (RBI, CPI, FOMC...).
- Writers fleeing: OI at the resistance / support wall drops fast while spot is near it.

Each alert fires once (per day / event / strike cooldown); fired keys are saved so a restart
does not repeat them.
"""
import json
import os
from collections import deque
from datetime import datetime, timedelta
from typing import Any, Callable, Deque, Dict, List, Optional, Tuple

GAP_ALERT_PCT = float(os.getenv("GAP_ALERT_PCT", "0.5"))       # |gap| in % of the NIFTY close
GAP_REPEAT_S = 60                                               # repeat the alarm every minute...
GAP_REPEATS = 5                                                 # ...this many times unless tapped
DAILY_REMINDER = os.getenv("DAILY_REMINDER", "15:20")
EVENT_LEAD_MIN = 30
EVENT_COUNTRIES = {"IN", "US"}

# Writers fleeing
WALL_WINDOW_MIN = 15          # compare with the OI this many minutes ago
WALL_DROP_PCT = 10.0          # OI at the wall down by at least this much...
WALL_MIN_SHARE = 0.04         # ...on a strike that held at least 4% of that side's OI (a real wall)
WALL_NEAR_PCT = 0.8           # and spot within 0.8% of the strike
WALL_COOLDOWN_S = 45 * 60


def _hm(now: datetime) -> str:
    return now.strftime("%H:%M")


def _inr_pts(x: float) -> str:
    return f"{x:+,.0f}"


class MarketWatch:
    def __init__(self, path: str = "watch_state.json"):
        self.path = path
        self.state: Dict[str, Any] = {"fired": {}, "gift_close": None}
        try:
            with open(path) as f:
                self.state.update(json.load(f))
        except (OSError, ValueError):
            pass
        self.oi: Dict[str, Deque[Tuple[float, Dict[float, Tuple[float, float]]]]] = {}
        self.wall_last: Dict[str, float] = {}
        self.gap_alarm: Optional[Dict[str, Any]] = None  # {"day", "title", "body", "sent", "next", "acked"}

    # ---------- persistence ----------
    def _save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.state, f)
        os.replace(tmp, self.path)

    def _once(self, key: str, day: str) -> bool:
        """True the first time a key is seen; keys older than 3 days are dropped."""
        fired = self.state["fired"]
        if key in fired:
            return False
        cutoff = (datetime.fromisoformat(day) - timedelta(days=3)).date().isoformat()
        for k in [k for k, d in fired.items() if d < cutoff]:
            del fired[k]
        fired[key] = day
        self._save()
        return True

    # ---------- 1. daily review reminder ----------
    def daily(self, now: datetime, trading_day: bool, summary: Callable[[], str]) -> List[Dict]:
        day = now.date().isoformat()
        if not trading_day or not (DAILY_REMINDER <= _hm(now) < "15:30") or not self._once(f"daily-{day}", day):
            return []
        return [{"kind": "daily", "key": f"daily-{day}", "urgent": True,
                 "title": f"{DAILY_REMINDER} · Review before the close",
                 "body": summary()}]

    # ---------- 2. GIFT Nifty gap alarm ----------
    def record_gift_close(self, now: datetime, gift: Optional[float], nifty: Optional[float], stale: bool):
        """Last GIFT premium over NIFTY in the closing minutes = the normal carry for tomorrow's gap."""
        if gift and nifty and not stale and "15:20" <= _hm(now) < "15:30":
            self.state["gift_close"] = {"date": now.date().isoformat(), "premium": round(gift - nifty, 2)}
            if now.second < 5:
                self._save()

    def gap(self, now: datetime, trading_day: bool, gift: Dict[str, Any], nifty_close: Optional[float]) -> List[Dict]:
        day = now.date().isoformat()
        out: List[Dict] = []
        a = self.gap_alarm
        if a and a["day"] == day and not a["acked"] and a["sent"] < GAP_REPEATS and now.timestamp() >= a["next"]:
            a["sent"] += 1
            a["next"] = now.timestamp() + GAP_REPEAT_S
            out.append({"kind": "gap", "key": "gap-alarm", "urgent": True, "title": a["title"],
                        "body": a["body"] + (f"  (reminder {a['sent']}/{GAP_REPEATS}, tap to stop)" if a["sent"] > 1 else ""),
                        "call": False})
        if not trading_day or not ("08:45" <= _hm(now) < "09:07"):
            return out
        val = gift.get("value")
        if not val or not nifty_close or gift.get("stale"):
            return out
        base = self.state.get("gift_close") or {}
        if base.get("date") and base["date"] < day and base.get("premium") is not None:
            gap_pts, how = val - nifty_close - base["premium"], "after yesterday's carry"
        else:
            gap_pts, how = gift.get("points_change") or 0, "GIFT's own change"
        pct = gap_pts / nifty_close * 100
        if abs(pct) < GAP_ALERT_PCT or not self._once(f"gap-{day}", day):
            return out
        up = gap_pts > 0
        title = f"⚠️ NIFTY gap {'UP' if up else 'DOWN'} {_inr_pts(gap_pts)} pts ({pct:+.2f}%)"
        body = (f"GIFT Nifty {val:,.0f} vs NIFTY close {nifty_close:,.0f} ({how}). "
                f"NIFTY may open near {nifty_close + gap_pts:,.0f}. Check your positions before 9:15.")
        self.gap_alarm = {"day": day, "title": title, "body": body, "sent": 1,
                          "next": now.timestamp() + GAP_REPEAT_S, "acked": False}
        out.append({"kind": "gap", "key": "gap-alarm", "urgent": True, "title": title, "body": body, "call": True,
                    "speech": f"Theta Grid alarm. Nifty gap {'up' if up else 'down'} of about {abs(gap_pts):.0f} points. "
                              f"Check your positions before the market opens."})
        return out

    def ack_gap(self):
        if self.gap_alarm:
            self.gap_alarm["acked"] = True

    # ---------- 3. event countdown ----------
    def events(self, now: datetime, upcoming: List[Dict]) -> List[Dict]:
        out: List[Dict] = []
        day = now.date().isoformat()
        for e in upcoming:
            if e.get("impact") != "high" or not e.get("time") or e.get("country") not in EVENT_COUNTRIES:
                continue
            try:
                at = datetime.fromisoformat(f"{e['date']}T{e['time']}").replace(tzinfo=now.tzinfo)
            except ValueError:
                continue
            mins = (at - now).total_seconds() / 60
            if not (0 < mins <= EVENT_LEAD_MIN):
                continue
            key = f"event-{e['date']}-{e['time']}-{e.get('country')}-{e.get('title', '')[:40]}"
            if not self._once(key, day):
                continue
            flag = {"IN": "🇮🇳", "US": "🇺🇸"}.get(e.get("country"), "")
            out.append({"kind": "event", "key": key, "urgent": True,
                        "title": f"{flag} {e.get('title', 'Event')} in {round(mins)} min ({e['time']})",
                        "body": "High-impact event: premiums can jump. Check hedges and stop-losses now."})
        return out

    # ---------- 4. writers fleeing the wall ----------
    def walls(self, now: datetime, index: str, spot: Optional[float], chain: List[Dict]) -> List[Dict]:
        if not spot or not chain or not ("09:30" <= _hm(now) < "15:20"):
            if _hm(now) < "09:15":
                self.oi.pop(index, None)
            return []
        t = now.timestamp()
        snap = {float(r["strike"]): (float(r.get("call_oi") or 0), float(r.get("put_oi") or 0)) for r in chain}
        q = self.oi.setdefault(index, deque())
        if not q or t - q[-1][0] >= 60:
            q.append((t, snap))
        while q and t - q[0][0] > (WALL_WINDOW_MIN + 2) * 60:
            q.popleft()
        if t - q[0][0] < (WALL_WINDOW_MIN - 1) * 60:
            return []  # not enough history yet
        then = q[0][1]
        out: List[Dict] = []
        tot_c = sum(v[0] for v in then.values()) or 1
        tot_p = sum(v[1] for v in then.values()) or 1
        for side, i, tot, above in (("resistance", 0, tot_c, True), ("support", 1, tot_p, False)):
            # The wall as it stood 15 min ago, on the right side of spot
            cands = [(k, v[i]) for k, v in then.items() if (k >= spot * 0.995 if above else k <= spot * 1.005)]
            if not cands:
                continue
            strike, oi_then = max(cands, key=lambda c: c[1])
            oi_now = snap.get(strike, (0, 0))[i]
            if oi_then <= 0 or oi_then / tot < WALL_MIN_SHARE:
                continue
            drop = (oi_then - oi_now) / oi_then * 100
            dist_pct = abs(strike - spot) / spot * 100
            key = f"{index}-{side}-{strike}"
            if drop < WALL_DROP_PCT or dist_pct > WALL_NEAR_PCT or t - self.wall_last.get(key, 0) < WALL_COOLDOWN_S:
                continue
            self.wall_last[key] = t
            typ = "CE" if above else "PE"
            out.append({"kind": "writers", "key": f"writers-{key}", "urgent": True,
                        "title": f"{index} {strike:,.0f} {typ} writers leaving ({'resistance' if above else 'support'})",
                        "body": f"OI down {drop:.0f}% in {WALL_WINDOW_MIN} min, spot {spot:,.0f} is {abs(strike - spot):,.0f} pts away. "
                                f"{'Upside' if above else 'Downside'} breakout risk is rising: check your {typ} shorts."})
        return out


# ---------- 5. trend alerts (indicators.py, 15 min candles) ----------
RSI_HIGH, RSI_LOW = 75, 25
RSI_COOLDOWN_S = 60 * 60


class TrendAlerts:
    def __init__(self):
        self.seen_bar: Dict[str, str] = {}
        self.rsi_last: Dict[str, float] = {}

    def check(self, now: datetime, index: str, res: Dict[str, Any], short_types: set) -> List[Dict]:
        a = (res.get("timeframes") or {}).get("15m")
        if not a or not ("09:30" <= _hm(now) < "15:20") or not a.get("prev"):
            return []
        out: List[Dict] = []
        bar = a["t"]
        price = a["price"]
        if bar[:10] == now.date().isoformat() and self.seen_bar.get(index) != bar:
            first = index not in self.seen_bar  # after a restart, don't alert on an old bar
            self.seen_bar[index] = bar
            p, p2 = a["prev"], a.get("prev2")
            if not first and p.get("st_dir") and a.get("st_dir") and p["st_dir"] != a["st_dir"]:
                up = a["st_dir"] == 1
                out.append({"kind": "trend", "key": f"st-{index}-{bar}", "urgent": True,
                            "title": f"{index} Supertrend turned {'UP ▲' if up else 'DOWN ▼'} (15 min)",
                            "body": f"Close {a['close']:,.0f}, Supertrend {a['st']:,.0f}, RSI {a['rsi']}. "
                                    f"{'Short calls' if up else 'Short puts'} are now against the trend."})
            e = a.get("ema20")
            if not first and e and p.get("ema20") and p2 and p2.get("ema20"):
                side = lambda c, m: 1 if c > m else -1
                now_s, prev_s, prev2_s = side(a["close"], e), side(p["close"], p["ema20"]), side(p2["close"], p2["ema20"])
                if now_s == prev_s != prev2_s:  # two closes held on the new side
                    up = now_s == 1
                    out.append({"kind": "trend", "key": f"ema-{index}-{bar}", "urgent": False,
                                "title": f"{index} held {'above' if up else 'below'} EMA 20 (15 min)",
                                "body": f"Two closes {'above' if up else 'below'} {e:,.0f}: the range may be breaking "
                                        f"{'up' if up else 'down'}. Check your {'CE' if up else 'PE'} shorts."})
        r = a.get("rsi")
        if r is not None:
            hot = "CE" if r >= RSI_HIGH else "PE" if r <= RSI_LOW else None
            key = f"{index}-{hot}"
            if hot and hot in short_types and now.timestamp() - self.rsi_last.get(key, 0) > RSI_COOLDOWN_S:
                self.rsi_last[key] = now.timestamp()
                out.append({"kind": "trend", "key": f"rsi-{key}", "urgent": True,
                            "title": f"{index} RSI {r:.0f} ({'overbought' if hot == 'CE' else 'oversold'}) vs your short {hot}",
                            "body": f"Price {price:,.0f} is moving hard {'up' if hot == 'CE' else 'down'} against your "
                                    f"short {hot}s. Review the stop-loss or hedge."})
        return out

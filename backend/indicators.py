"""
Spot candles and trend indicators (EMA 20/50, RSI 14, Supertrend 10,3) for NIFTY and SENSEX.

Candles come from Angel's historical API (5 and 15 min, a few days back for warm-up); while that
is unavailable, 1-min candles built from live ticks (saved for a few days) are resampled instead.
The point for a seller: is today a range day (good for selling both sides) or a trend day.
"""
import json
import os
import threading
import time
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

TIMEFRAMES = {"5m": ("FIVE_MINUTE", 5), "15m": ("FIFTEEN_MINUTE", 15)}
EXCHANGE = {"NIFTY": "NSE", "SENSEX": "BSE"}
HISTORY_DAYS = 6
TICK_FILE = "spot_candles.json"
KEEP_DAYS = 6


# ---------- indicators ----------
def ema(values: List[float], n: int) -> List[Optional[float]]:
    out: List[Optional[float]] = []
    k, e = 2 / (n + 1), None
    for i, v in enumerate(values):
        if i < n - 1:
            out.append(None)
            continue
        e = sum(values[:n]) / n if e is None else v * k + e * (1 - k)
        out.append(e)
    return out


def rsi(closes: List[float], n: int = 14) -> List[Optional[float]]:
    out: List[Optional[float]] = [None] * len(closes)
    if len(closes) <= n:
        return out
    gains = [max(closes[i] - closes[i - 1], 0) for i in range(1, len(closes))]
    losses = [max(closes[i - 1] - closes[i], 0) for i in range(1, len(closes))]
    ag, al = sum(gains[:n]) / n, sum(losses[:n]) / n
    for i in range(n, len(closes)):
        if i > n:
            ag = (ag * (n - 1) + gains[i - 1]) / n
            al = (al * (n - 1) + losses[i - 1]) / n
        out[i] = 100.0 if al == 0 else 100 - 100 / (1 + ag / al)
    return out


def supertrend(c: List[Dict[str, float]], n: int = 10, mult: float = 3.0):
    """Returns (line, direction) lists; direction 1 = up (line below price), -1 = down."""
    line: List[Optional[float]] = [None] * len(c)
    dirs: List[Optional[int]] = [None] * len(c)
    if len(c) <= n:
        return line, dirs
    trs = [c[0]["h"] - c[0]["l"]] + [max(c[i]["h"] - c[i]["l"], abs(c[i]["h"] - c[i - 1]["c"]), abs(c[i]["l"] - c[i - 1]["c"]))
                                     for i in range(1, len(c))]
    atr = sum(trs[:n]) / n
    fu = fl = None
    d = 1
    for i in range(n, len(c)):
        if i > n:
            atr = (atr * (n - 1) + trs[i]) / n
        mid = (c[i]["h"] + c[i]["l"]) / 2
        bu, bl = mid + mult * atr, mid - mult * atr
        prev_c = c[i - 1]["c"]
        fu = bu if fu is None or bu < fu or prev_c > fu else fu
        fl = bl if fl is None or bl > fl or prev_c < fl else fl
        if d == 1 and c[i]["c"] < fl:
            d = -1
        elif d == -1 and c[i]["c"] > fu:
            d = 1
        dirs[i] = d
        line[i] = fl if d == 1 else fu
    return line, dirs


def analyse(candles: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Indicators on closed candles; the last (forming) candle only supplies the live price."""
    closed = candles[:-1] if len(candles) > 1 else candles
    if len(closed) < 30:
        return None
    closes = [x["c"] for x in closed]
    e20, e50, r = ema(closes, 20), ema(closes, 50), rsi(closes)
    st_line, st_dir = supertrend(closed)
    price = candles[-1]["c"]
    i = len(closed) - 1
    flip_at = None
    for j in range(i, 0, -1):
        if st_dir[j] is not None and st_dir[j - 1] is not None and st_dir[j] != st_dir[j - 1]:
            flip_at = closed[j]["t"]
            break
    score = 0.0
    if st_dir[i]:
        score += 0.4 * st_dir[i]
    if e20[i]:
        score += 0.3 * (1 if closes[i] > e20[i] else -1)
    if e20[i] and e50[i]:
        score += 0.15 * (1 if e20[i] > e50[i] else -1)
    if r[i] is not None:
        score += 0.15 * max(-1.0, min(1.0, (r[i] - 50) / 15))
    rv = r[i]
    if score >= 0.55 and (rv is None or rv >= 55):
        regime = "up"
    elif score <= -0.55 and (rv is None or rv <= 45):
        regime = "down"
    else:
        regime = "range"
    return {
        "price": price, "close": closes[i], "t": closed[i]["t"],
        "ema20": e20[i] and round(e20[i], 2), "ema50": e50[i] and round(e50[i], 2),
        "rsi": rv and round(rv, 1), "st": st_line[i] and round(st_line[i], 2), "st_dir": st_dir[i],
        "st_flip_at": flip_at, "score": round(score, 2), "regime": regime,
        "prev": {"close": closes[i - 1], "ema20": e20[i - 1], "st_dir": st_dir[i - 1]},
        "prev2": {"close": closes[i - 2], "ema20": e20[i - 2]} if i >= 2 else None,
        "series": [{"t": closed[k]["t"], "o": closed[k]["o"], "h": closed[k]["h"], "l": closed[k]["l"], "c": closed[k]["c"],
                    "ema20": e20[k] and round(e20[k], 2), "st": st_line[k] and round(st_line[k], 2), "st_dir": st_dir[k]}
                   for k in range(max(0, len(closed) - 80), len(closed))],
        # the candle still forming, so the chart is not one bar behind
        "live": ({k: candles[-1][k] for k in ("t", "o", "h", "l", "c")} if len(candles) > len(closed) else None),
    }


def resample(one_min: List[Dict[str, Any]], minutes: int) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for b in one_min:
        t = datetime.fromisoformat(b["t"])
        # bars aligned to 09:15
        off = (t.hour * 60 + t.minute - 555) // minutes * minutes + 555
        key = t.replace(hour=off // 60, minute=off % 60).isoformat()
        if out and out[-1]["t"] == key:
            o = out[-1]
            o["h"], o["l"], o["c"] = max(o["h"], b["h"]), min(o["l"], b["l"]), b["c"]
        else:
            out.append({"t": key, "o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"]})
    return out


def summary(tf: Dict[str, Optional[Dict[str, Any]]]) -> Dict[str, Any]:
    """One reading for the card, the builder and alerts: 15 min decides, 5 min warns early."""
    a, b = tf.get("15m"), tf.get("5m")
    main = a or b
    if not main:
        return {"regime": None, "score": None, "text": "Waiting for candles"}
    score = main["score"] if not (a and b) else round(0.7 * a["score"] + 0.3 * b["score"], 2)
    regime = main["regime"]
    if regime == "range":
        text = "Range: price around its averages, no clear trend. Good for selling both sides."
    elif regime == "up":
        text = "Uptrend: Supertrend and EMAs point up. Prefer selling puts; careful with short calls."
    else:
        text = "Downtrend: Supertrend and EMAs point down. Prefer selling calls; careful with short puts."
    if a and b and b["regime"] != a["regime"]:
        text += f" (5 min turning {b['regime']})"
    return {"regime": regime, "score": score, "text": text}


# ---------- candle store ----------
class TrendEngine:
    def __init__(self, path: str = TICK_FILE):
        self.path = path
        self.lock = threading.Lock()
        self.ticks: Dict[str, List[Dict[str, Any]]] = {"NIFTY": [], "SENSEX": []}  # 1-min bars from the feed
        self.api: Dict[str, Dict[str, List[Dict[str, Any]]]] = {}  # index -> tf -> candles
        self.fetched: Dict[Any, float] = {}  # (index, tf) -> last successful candle call
        self.result: Dict[str, Dict[str, Any]] = {}
        try:
            with open(path) as f:
                self.ticks.update(json.load(f))
        except (OSError, ValueError):
            pass

    def tick(self, index: str, now: datetime, price: Optional[float]):
        """Called every second with the live spot during market hours."""
        if not price:
            return
        key = now.replace(second=0, microsecond=0).isoformat()
        bars = self.ticks.setdefault(index, [])
        with self.lock:
            if bars and bars[-1]["t"] == key:
                b = bars[-1]
                b["h"], b["l"], b["c"] = max(b["h"], price), min(b["l"], price), price
            else:
                bars.append({"t": key, "o": price, "h": price, "l": price, "c": price})
                cutoff = (now - timedelta(days=KEEP_DAYS)).isoformat()
                while bars and bars[0]["t"] < cutoff:
                    bars.pop(0)

    def save(self):
        with self.lock:
            data = json.dumps(self.ticks)
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            f.write(data)
        os.replace(tmp, self.path)

    def fetch_one(self, smart_api, tokens: Dict[str, str], now: datetime, refresh_s: float, log=None) -> bool:
        """
        Blocking: one candle call at most (Angel rate-limits these together with every other call):
        the stalest index/timeframe older than refresh_s. Live ticks fill in after its last bar.
        """
        due = [(self.fetched.get((ix, tf), 0), ix, tf) for ix in tokens for tf in TIMEFRAMES
               if now.timestamp() - self.fetched.get((ix, tf), 0) > refresh_s]
        if not due:
            return False
        _, index, tf = min(due)
        frm = (now - timedelta(days=HISTORY_DAYS)).strftime("%Y-%m-%d 09:15")
        req = {"exchange": EXCHANGE[index], "symboltoken": tokens[index], "interval": TIMEFRAMES[tf][0],
               "fromdate": frm, "todate": now.strftime("%Y-%m-%d %H:%M")}
        rows = None
        for attempt in range(3):
            try:
                rows = (smart_api.getCandleData(req) or {}).get("data") or []
                break
            except Exception as e:  # mostly "exceeding access rate": the limit is shared with other calls
                if attempt == 2:
                    if log:
                        log(f"Candles {index} {tf}: {e}")
                    return False  # try again next minute
                time.sleep(2 + attempt * 2)
        if rows:
            self.api.setdefault(index, {})[tf] = [
                {"t": r[0][:19], "o": float(r[1]), "h": float(r[2]), "l": float(r[3]), "c": float(r[4])}
                for r in rows if r and len(r) >= 5]
        self.fetched[(index, tf)] = now.timestamp()
        return True

    def candles(self, index: str, tf: str, now: datetime) -> List[Dict[str, Any]]:
        minutes = TIMEFRAMES[tf][1]
        api = list(self.api.get(index, {}).get(tf) or [])
        with self.lock:
            ticks = resample([b for b in self.ticks.get(index, []) if "09:15" <= b["t"][11:16] < "15:30"], minutes)
        for b in ticks:  # strip timezone suffixes so both sources compare
            b["t"] = b["t"][:19]
        if not api:
            return ticks
        last = api[-1]["t"]
        return api + [b for b in ticks if b["t"] > last]  # live bars after the API's last bar

    def update(self, index: str, now: datetime) -> Dict[str, Any]:
        tf = {k: analyse(self.candles(index, k, now)) for k in TIMEFRAMES}
        res = {"index": index, "updated": now.isoformat(timespec="seconds"),
               "source": "broker" if self.api.get(index) else "live ticks",
               "timeframes": tf, **summary(tf)}
        self.result[index] = res
        return res

    def public(self, index: str, with_series: bool = False) -> Dict[str, Any]:
        r = self.result.get(index)
        if not r:
            return {"index": index, "regime": None, "text": "Waiting for candles", "timeframes": {}}
        out = {k: v for k, v in r.items() if k != "timeframes"}
        out["timeframes"] = {k: ({kk: vv for kk, vv in v.items() if with_series or kk not in ("series", "prev", "prev2", "live")} if v else None)
                             for k, v in r["timeframes"].items()}
        return out

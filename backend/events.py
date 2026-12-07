"""
Upcoming market events for the next few days.

Sources:
  - Global macro: ForexFactory's public weekly calendar feed (auto, refreshed every
    6 hours). Only high-impact events from economies that move Indian markets.
  - India macro: the statistics ministry's standing release calendar
    (CPI on the 12th, WPI on the 14th, GDP at the end of Feb/May/Aug/Nov),
    shown as "expected" because the exact day can shift.
  - Holidays and anything else: events_manual.json, a hand-edited list.
"""
import asyncio
import calendar
import json
import logging
import os
from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

import pytz

logger = logging.getLogger("thetagrid.events")
IST = pytz.timezone("Asia/Kolkata")

FF_URLS = [
    "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
    "https://nfs.faireconomy.media/ff_calendar_nextweek.json",  # published late in the week
]
CACHE_FILE = "events_cache.json"
MANUAL_FILE = "events_manual.json"
REFRESH_SECONDS = 6 * 3600

# Economies whose data moves GIFT Nifty / FII flows
FF_COUNTRIES = {"USD": "US", "CNY": "CN", "EUR": "EU", "GBP": "UK", "JPY": "JP"}

_cache: Dict[str, Any] = {"fetched_at": None, "ff": []}


def _load_cache():
    global _cache
    if os.path.exists(CACHE_FILE):
        try:
            with open(CACHE_FILE) as f:
                _cache = json.load(f)
        except Exception as e:
            logger.error(f"Error loading {CACHE_FILE}: {e}")


def _save_cache():
    tmp = CACHE_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(_cache, f)
    os.replace(tmp, CACHE_FILE)


async def refresh_loop():
    """Fetch the ForexFactory feeds now and every 6 hours; keep what was seen before."""
    import httpx
    _load_cache()
    while True:
        merged = {(e["title"], e["date"], e["country"]): e for e in _cache.get("ff", [])}
        fetched = False
        try:
            async with httpx.AsyncClient(follow_redirects=True, timeout=20) as client:
                for url in FF_URLS:
                    resp = await client.get(url, headers={"User-Agent": "ThetaGrid/1.0"})
                    if resp.status_code != 200:
                        # 404: next week's feed is not out yet. 429: rate limited, retry later
                        if resp.status_code != 404:
                            logger.warning(f"Economic calendar {url} returned HTTP {resp.status_code}")
                        continue
                    for e in resp.json():
                        merged[(e.get("title"), e.get("date"), e.get("country"))] = e
                    fetched = True
        except Exception as e:
            logger.warning(f"Economic calendar fetch failed: {e}")
        if fetched:
            cutoff = (datetime.now(IST) - timedelta(days=8)).isoformat()
            _cache["ff"] = [e for e in merged.values() if _ff_time(e) and _ff_time(e).isoformat() >= cutoff]
            _cache["fetched_at"] = datetime.now(IST).isoformat()
            try:
                _save_cache()
            except Exception as e:
                logger.error(f"Error saving {CACHE_FILE}: {e}")
        await asyncio.sleep(REFRESH_SECONDS if fetched else 900)


def _ff_time(e: Dict[str, Any]) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(e["date"]).astimezone(IST)
    except Exception:
        return None


def _global_events(start: date, end: date) -> List[Dict[str, Any]]:
    # Several headlines at the same moment (rate + statement + projections) become one row
    grouped: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for e in _cache.get("ff", []):
        country = FF_COUNTRIES.get(e.get("country"))
        impact = e.get("impact")
        if not country or impact not in ("High", "Holiday"):
            continue
        if impact == "Holiday" and country != "US":
            continue  # only US closures matter for GIFT Nifty / FII flows
        t = _ff_time(e)
        if not t or not (start <= t.date() <= end):
            continue
        is_holiday = impact == "Holiday"
        key = (country, t.isoformat())
        row = grouped.setdefault(key, {
            "date": t.date().isoformat(),
            "time": None if is_holiday else t.strftime("%H:%M"),
            "titles": [],
            "country": country,
            "category": "global",
            "impact": "holiday" if is_holiday else "high",
            "source": "ForexFactory",
        })
        # "CPI m/m" and "CPI y/y" are one release
        title = e.get("title", "").strip()
        for suffix in (" m/m", " y/y", " q/q"):
            if title.endswith(suffix):
                title = title[: -len(suffix)]
        if title and title not in row["titles"]:
            row["titles"].append(title)
    out = []
    for row in grouped.values():
        titles = row.pop("titles")
        row["title"] = " · ".join(titles[:3]) + (f" +{len(titles) - 3}" if len(titles) > 3 else "")
        if row["impact"] == "holiday":
            row["title"] = f"{row['country']} market holiday: {row['title']}"
        out.append(row)
    return out


def _weekday_on_or_after(d: date) -> date:
    while d.weekday() >= 5:
        d += timedelta(days=1)
    return d


def _weekday_on_or_before(d: date) -> date:
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def _india_events(start: date, end: date) -> List[Dict[str, Any]]:
    out = []
    months = {(start.year, start.month), (end.year, end.month)}
    for y, m in sorted(months):
        candidates = [
            (_weekday_on_or_after(date(y, m, 12)), "16:00", "India CPI inflation"),
            (_weekday_on_or_after(date(y, m, 14)), "12:00", "India WPI inflation"),
        ]
        if m in (2, 5, 8, 11):
            last = date(y, m, calendar.monthrange(y, m)[1])
            candidates.append((_weekday_on_or_before(last), "16:00", "India GDP (quarterly)"))
        for d, t, title in candidates:
            if start <= d <= end:
                out.append({
                    "date": d.isoformat(), "time": t, "title": title, "country": "IN",
                    "category": "india", "impact": "high", "expected": True,
                    "source": "Official release calendar",
                })
    return out


def _manual_events(start: date, end: date) -> List[Dict[str, Any]]:
    if not os.path.exists(MANUAL_FILE):
        return []
    try:
        with open(MANUAL_FILE) as f:
            items = json.load(f)
    except Exception as e:
        logger.error(f"Error loading {MANUAL_FILE}: {e}")
        return []
    out = []
    for it in items:
        try:
            d = date.fromisoformat(it["date"])
        except Exception:
            continue
        if start <= d <= end:
            out.append({
                "date": d.isoformat(), "time": it.get("time"), "title": it.get("title", ""),
                "country": it.get("country", "IN"), "category": it.get("category", "india"),
                "impact": it.get("impact", "holiday" if it.get("category") == "holiday" else "high"),
                "source": "Manual",
            })
    return out


def upcoming_events(days: int = 7) -> Dict[str, Any]:
    start = datetime.now(IST).date()
    end = start + timedelta(days=days - 1)
    events = _manual_events(start, end) + _india_events(start, end) + _global_events(start, end)
    # Holidays first within a day, then by time (untimed after timed)
    order = {"holiday": 0}
    events.sort(key=lambda e: (e["date"], order.get(e["impact"], 1), e.get("time") or "99:99"))
    return {
        "from": start.isoformat(),
        "to": end.isoformat(),
        "events": events,
        "global_updated_at": _cache.get("fetched_at"),
    }

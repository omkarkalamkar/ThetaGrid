import json
import os
from datetime import datetime

import pytz
from pydantic import BaseModel

IST = pytz.timezone("Asia/Kolkata")
PERSISTENCE_FILE = "market_persistence.json"


class MarketData(BaseModel):
    prev_close: dict = {"NIFTY": 22700.0, "SENSEX": 75000.0, "VIX": 13.5}
    last_traded: dict = {"NIFTY": 22700.0, "SENSEX": 75000.0, "VIX": 13.5}
    last_date: str = ""


def load_persistence() -> MarketData:
    if os.path.exists(PERSISTENCE_FILE):
        try:
            with open(PERSISTENCE_FILE, "r") as f:
                return MarketData(**json.load(f))
        except Exception:
            pass
    return MarketData()


def save_persistence(data: MarketData):
    tmp = PERSISTENCE_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data.model_dump(), f, indent=4)
    os.replace(tmp, PERSISTENCE_FILE)


def update_persistence(live_nifty, live_sensex, live_vix) -> dict:
    """
    Record the latest *live* prices and roll last_traded -> prev_close on a new
    IST trading day. Callers must only pass values that came from the live feed
    (never a fallback to prev_close), otherwise the next day's change % is wrong.
    """
    data = load_persistence()
    today_str = datetime.now(IST).strftime("%Y-%m-%d")

    if any((live_nifty, live_sensex, live_vix)):
        if data.last_date and data.last_date != today_str:
            # First live tick of a new day: yesterday's last trade is today's prev close
            data.prev_close = data.last_traded.copy()
        data.last_date = today_str
        if live_nifty:
            data.last_traded["NIFTY"] = live_nifty
        if live_sensex:
            data.last_traded["SENSEX"] = live_sensex
        if live_vix:
            data.last_traded["VIX"] = live_vix
        save_persistence(data)

    return data.prev_close

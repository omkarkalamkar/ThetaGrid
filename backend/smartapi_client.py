"""
ThetaGrid — Angel One SmartAPI Client Wrapper
Handles authentication, instrument master parsing, market data fetching,
and the live WebSocket feed.
"""
import logging
import threading
import time
from datetime import datetime
from typing import Dict, List, Optional

import httpx
import pytz

from config import get_credentials, is_configured

logger = logging.getLogger("thetagrid.smartapi")
IST = pytz.timezone("Asia/Kolkata")

# Instrument master URL
INSTRUMENT_MASTER_URL = "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json"

# API base
API_BASE = "https://apiconnect.angelone.in"


def now_ist() -> datetime:
    return datetime.now(IST)


class _RedactSmartApiLogs(logging.Filter):
    """
    The SmartApi library logs failed requests with full headers and body,
    which include the password, TOTP, API key and public IP. Keep only the
    error text and the server response.
    """
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:
            return True
        if "Request:" in msg or "Headers:" in msg or "password" in msg:
            head = msg.split(" URL:")[0]
            resp = msg.split("Response:", 1)[1].strip() if "Response:" in msg else ""
            record.msg = head + (f" Response: {resp}" if resp else "")
            record.args = ()
        return True


def _quiet_smartapi_logging():
    """Stop SmartApi writing logs/<date>/app.log and redact what it logs to the console."""
    try:
        import logzero
        logzero.logfile(None)
        if not any(isinstance(f, _RedactSmartApiLogs) for f in logzero.logger.filters):
            logzero.logger.addFilter(_RedactSmartApiLogs())
    except Exception:
        pass


class SmartAPIClient:
    """Wrapper around Angel One SmartAPI for ThetaGrid."""

    def __init__(self):
        self.api_key = ""
        self.client_id = ""
        self.jwt_token = None
        self.feed_token = None
        self.refresh_token = None
        self.smart_api = None
        self.nifty_options: List[Dict] = []
        self.sensex_options: List[Dict] = []
        self.authenticated = False

    async def authenticate(self, creds: Optional[Dict[str, str]] = None) -> bool:
        """
        Authenticate with Angel One SmartAPI using TOTP.
        `creds` lets the caller test new credentials before they are saved;
        by default the current environment is used.
        """
        if creds is None:
            if not is_configured():
                logger.warning("SmartAPI credentials not configured. Running in demo mode.")
                return False
            creds = get_credentials()

        try:
            import pyotp
            from SmartApi import SmartConnect

            smart_api = SmartConnect(api_key=creds["ANGEL_API_KEY"])
            _quiet_smartapi_logging()  # SmartConnect() re-enables its log file every time
            totp = pyotp.TOTP(creds["ANGEL_TOTP_SECRET"]).now()
            data = smart_api.generateSession(creds["ANGEL_CLIENT_ID"], creds["ANGEL_PASSWORD"], totp)

            if data and data.get("status"):
                self.smart_api = smart_api
                self.api_key = creds["ANGEL_API_KEY"]
                self.client_id = creds["ANGEL_CLIENT_ID"]
                self.jwt_token = data["data"]["jwtToken"]
                self.feed_token = smart_api.getfeedToken()
                self.refresh_token = data["data"].get("refreshToken", "")
                self.authenticated = True
                logger.info("SmartAPI authentication successful")
                return True

            logger.error(f"SmartAPI auth failed: {(data or {}).get('message', 'Unknown error')}")
            return False
        except Exception as e:
            logger.error(f"SmartAPI auth exception: {e}")
            return False

    def logout(self):
        """Forget the current session (does not touch the .env file)."""
        try:
            if self.smart_api and self.client_id:
                self.smart_api.terminateSession(self.client_id)
        except Exception as e:
            logger.warning(f"terminateSession failed (ignored): {e}")
        self.smart_api = None
        self.jwt_token = None
        self.feed_token = None
        self.refresh_token = None
        self.api_key = ""
        self.client_id = ""
        self.authenticated = False

    async def load_instrument_master(self) -> bool:
        """Download and parse the instrument master file."""
        try:
            async with httpx.AsyncClient(timeout=60) as client:
                resp = await client.get(INSTRUMENT_MASTER_URL)
                if resp.status_code == 200:
                    all_instruments = resp.json()

                    self.nifty_options = [
                        inst for inst in all_instruments
                        if inst.get("name") == "NIFTY"
                        and inst.get("instrumenttype") == "OPTIDX"
                        and inst.get("exch_seg") == "NFO"
                    ]
                    self.sensex_options = [
                        inst for inst in all_instruments
                        if inst.get("name") == "SENSEX"
                        and inst.get("instrumenttype") == "OPTIDX"
                        and inst.get("exch_seg") == "BFO"
                    ]

                    for opt in self.nifty_options + self.sensex_options:
                        try:
                            opt["_expiry_date"] = datetime.strptime(opt.get("expiry", ""), "%d%b%Y").date()
                        except (ValueError, TypeError):
                            opt["_expiry_date"] = None

                    logger.info(
                        f"Loaded instruments: {len(self.nifty_options)} NIFTY options, "
                        f"{len(self.sensex_options)} SENSEX options"
                    )
                    return True
        except Exception as e:
            logger.error(f"Failed to load instrument master: {e}")
        return False

    def get_nearest_expiry_options(self, index: str = "NIFTY") -> List[Dict]:
        """Get options for the nearest expiry (by IST date)."""
        options = self.nifty_options if index == "NIFTY" else self.sensex_options
        dated = [opt for opt in options if opt.get("_expiry_date")]
        if not dated:
            return []

        today = now_ist().date()
        future = [opt for opt in dated if opt["_expiry_date"] >= today]
        if future:
            nearest = min(opt["_expiry_date"] for opt in future)
            return [opt for opt in future if opt["_expiry_date"] == nearest]

        # Instrument master is stale (all expiries in the past)
        latest = max(opt["_expiry_date"] for opt in dated)
        return [opt for opt in dated if opt["_expiry_date"] == latest]

    def get_expiry_date(self, index: str = "NIFTY"):
        options = self.get_nearest_expiry_options(index)
        return options[0]["_expiry_date"] if options else None

    def get_dte(self, index: str = "NIFTY") -> int:
        """Calendar days to nearest expiry (0 on expiry day)."""
        exp = self.get_expiry_date(index)
        if not exp:
            return 0
        return max(0, (exp - now_ist().date()).days)

    def get_time_to_expiry_years(self, index: str = "NIFTY") -> float:
        """
        Fractional time to expiry in years, measured to 15:30 IST on expiry day.
        Floored at 15 minutes so IV/greeks don't blow up right at the close.
        """
        exp = self.get_expiry_date(index)
        if not exp:
            return 0.0
        expiry_dt = IST.localize(datetime(exp.year, exp.month, exp.day, 15, 30))
        seconds = (expiry_dt - now_ist()).total_seconds()
        return max(seconds, 15 * 60) / (365.0 * 24 * 3600)

    async def get_ltp(self, exchange: str, symbol: str, token: str) -> Optional[float]:
        """Get Last Traded Price via REST API."""
        if not self.authenticated:
            return None
        try:
            data = self.smart_api.ltpData(exchange, symbol, token)
            if data.get("status") and data.get("data"):
                return data["data"].get("ltp")
        except Exception as e:
            logger.error(f"LTP fetch error for {symbol}: {e}")
        return None


# ---------- Live WebSocket Engine ----------

class LiveDataEngine:
    """
    Manages the Angel One WebSocket connection and maintains live state.

    Exactly one connection is alive at a time: every start()/stop() bumps a
    generation counter, and callbacks from an older connection are ignored.
    That stops the old socket's on_close from spawning a second reconnect.
    """

    RECONNECT_DELAY = 5

    def __init__(self, client: SmartAPIClient):
        self.client = client
        self.ws = None
        self.live_prices: Dict[str, float] = {}
        self.live_oi: Dict[str, int] = {}
        self.prev_close: Dict[str, float] = {}  # exchange-reported previous close (Quote/SnapQuote modes)
        self.is_connected = False
        self.stopped = True
        self.last_tick_time = time.time()
        self._generation = 0
        self._lock = threading.RLock()
        # Extra tokens (e.g. open positions outside the nearest expiry), LTP mode
        self._extra: Dict[int, set] = {}

    # --- callbacks (bound to a generation) ---
    def _make_callbacks(self, gen: int):
        def on_data(wsapp, message):
            if gen != self._generation or not isinstance(message, dict):
                return
            self.last_tick_time = time.time()
            token = message.get("token")
            if not token:
                return
            if "last_traded_price" in message:
                self.live_prices[token] = message["last_traded_price"] / 100.0  # paisa -> rupees
            if message.get("closed_price"):
                self.prev_close[token] = message["closed_price"] / 100.0
            if "open_interest" in message:
                self.live_oi[token] = message["open_interest"]

        def on_open(wsapp):
            if gen != self._generation:
                return
            logger.info("Live WebSocket CONNECTED")
            self.is_connected = True
            self.last_tick_time = time.time()
            try:
                self._subscribe_all()
            except Exception as e:
                logger.error(f"Subscribe failed: {e}")

        def on_error(*args):
            if gen == self._generation:
                logger.error(f"Live WebSocket ERROR: {args}")

        def on_close(*args):
            if gen != self._generation or self.stopped:
                return
            self.is_connected = False
            logger.warning(f"Live WebSocket CLOSED. Reconnecting in {self.RECONNECT_DELAY}s...")

            def reconnect():
                time.sleep(self.RECONNECT_DELAY)
                if gen == self._generation and not self.stopped:
                    self.start()

            threading.Thread(target=reconnect, daemon=True).start()

        return on_data, on_open, on_error, on_close

    def _close_current(self):
        ws = self.ws
        self.ws = None
        self.is_connected = False
        if ws is not None:
            try:
                ws.close_connection()
            except Exception as e:
                logger.warning(f"Error closing old WebSocket (ignored): {e}")

    def start(self):
        """(Re)start the WebSocket connection in a background thread."""
        with self._lock:
            if not self.client.authenticated:
                logger.error("Cannot start WebSocket: Not authenticated")
                return

            from SmartApi.smartWebSocketV2 import SmartWebSocketV2

            self._generation += 1
            gen = self._generation
            self.stopped = False
            self._close_current()
            self.last_tick_time = time.time()

            ws = SmartWebSocketV2(
                self.client.jwt_token,
                self.client.api_key,
                self.client.client_id,
                self.client.feed_token,
            )
            ws.on_data, ws.on_open, ws.on_error, ws.on_close = self._make_callbacks(gen)
            self.ws = ws
            threading.Thread(target=ws.connect, daemon=True).start()

    def stop(self):
        """Close the connection and do not reconnect."""
        with self._lock:
            self.stopped = True
            self._generation += 1
            self._close_current()
            self.live_prices.clear()
            self.live_oi.clear()
            self.prev_close.clear()

    def subscribe(self, exchange_type: int, tokens: List[str], mode: int = 3):
        """Subscribe to tokens. Mode 1=LTP, 2=Quote, 3=Snap Quote (needed for OI)."""
        if not self.is_connected or not self.ws:
            logger.warning("Cannot subscribe: WebSocket not connected yet")
            return
        try:
            self.ws.subscribe("sub_req", mode, [{"exchangeType": exchange_type, "tokens": tokens}])
            logger.info(f"Subscribed to {len(tokens)} tokens in mode {mode}")
        except Exception as e:
            logger.error(f"Subscription error: {e}")

    def ensure_subscribed(self, exchange_type: int, tokens: List[str]):
        """Stream LTP for tokens that are not already ticking; remembered across reconnects."""
        known = self._extra.setdefault(exchange_type, set())
        new = [t for t in tokens if t and t not in known and t not in self.live_prices]
        if not new:
            return
        known.update(new)
        if self.is_connected:
            self.subscribe(exchange_type, new, mode=1)

    def _subscribe_all(self):
        logger.info("Subscribing to live tokens...")
        # Indices in Quote mode (2) so we also get the exchange's previous close
        self.subscribe(1, ["99926000", "99926017"], mode=2)  # NSE: NIFTY 50, INDIA VIX
        self.subscribe(3, ["99919000"], mode=2)              # BSE: SENSEX

        def chunks(lst, n):
            for i in range(0, len(lst), n):
                yield lst[i:i + n]

        for exch, index in ((2, "NIFTY"), (4, "SENSEX")):  # 2=NFO, 4=BFO
            tokens = [opt["token"] for opt in self.client.get_nearest_expiry_options(index)]
            for chunk in chunks(tokens, 50):
                self.subscribe(exch, chunk, mode=3)
                time.sleep(0.1)

        for exch, toks in self._extra.items():
            if toks:
                self.subscribe(exch, list(toks), mode=1)


# Singleton instances
smart_client = SmartAPIClient()
live_engine = LiveDataEngine(smart_client)

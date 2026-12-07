"""
ThetaGrid Backend Configuration

Broker credentials are read from the environment on every call (not frozen at
import time), so logging in / out from the UI takes effect without a restart.
"""
import os
from typing import Dict

from dotenv import load_dotenv

ENV_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
load_dotenv(ENV_PATH, override=True)

CREDENTIAL_KEYS = ("ANGEL_API_KEY", "ANGEL_CLIENT_ID", "ANGEL_PASSWORD", "ANGEL_TOTP_SECRET")

# Server
BACKEND_PORT = int(os.getenv("BACKEND_PORT", 8000))
FRONTEND_PORT = int(os.getenv("FRONTEND_PORT", 5173))

# Security
# ADMIN_TOKEN protects broker login/logout, positions and debug endpoints.
# If it is empty those endpoints are disabled.
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN", "").strip()

# Comma-separated list of origins allowed to call the API from a browser.
ALLOWED_ORIGINS = [
    o.strip() for o in os.getenv(
        "ALLOWED_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173,https://thetagrid.peerpays.in",
    ).split(",") if o.strip()
]

# Instrument tokens (NSE)
NIFTY_TOKEN = "99926000"        # NIFTY 50 Index
SENSEX_TOKEN = "99919000"       # SENSEX (BSE)
VIX_TOKEN = "99926017"          # India VIX
BANKNIFTY_TOKEN = "99926009"    # Bank NIFTY
GIFT_NIFTY_TOKEN = "99926037"   # GIFT Nifty (NSE IX segment)

# Option chain config
NIFTY_STRIKE_GAP = 50
SENSEX_STRIKE_GAP = 100

# Market hours (IST)
MARKET_OPEN = (9, 15)
MARKET_CLOSE = (15, 30)
HISTORY_CLOSE = (15, 40)  # straddle history keeps recording until here


def get_credentials() -> Dict[str, str]:
    """Current broker credentials from the process environment."""
    return {k: os.getenv(k, "").strip() for k in CREDENTIAL_KEYS}


def is_configured() -> bool:
    """Check if Angel One credentials are configured."""
    creds = get_credentials()
    return all(creds.values()) and creds["ANGEL_API_KEY"] != "your_api_key_here"


def write_env(updates: Dict[str, str]) -> None:
    """
    Update keys in the .env file in place, keeping every other line
    (ADMIN_TOKEN, ALLOWED_ORIGINS, ports, comments) untouched,
    and apply the same values to the running process.
    """
    lines = []
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH, "r") as f:
            lines = f.read().splitlines()

    remaining = dict(updates)
    out = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in remaining:
                out.append(f"{key}={remaining.pop(key)}")
                continue
        out.append(line)
    if remaining:
        if not any(l.strip().startswith("# Angel One") for l in out):
            out.append("# Angel One SmartAPI Credentials")
        out.extend(f"{k}={v}" for k, v in remaining.items())

    tmp = ENV_PATH + ".tmp"
    with open(tmp, "w") as f:
        f.write("\n".join(out) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, ENV_PATH)

    for k, v in updates.items():
        os.environ[k] = v

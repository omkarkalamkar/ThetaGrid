"""
Optional phone call for alarms that must wake you up (GIFT Nifty gap). Uses Twilio's voice API
when these are set in .env (all four), otherwise does nothing:

  TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM (your Twilio number, +1...), ALARM_CALL_TO (+91...)
"""
import logging
import os
from xml.sax.saxutils import escape

logger = logging.getLogger("thetagrid")


def configured() -> bool:
    return all(os.getenv(k, "").strip() for k in ("TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM", "ALARM_CALL_TO"))


def call(text: str) -> bool:
    """Blocking: ring ALARM_CALL_TO and read the text twice. Returns True if Twilio accepted the call."""
    if not configured():
        return False
    import httpx

    sid = os.getenv("TWILIO_ACCOUNT_SID").strip()
    say = f'<Say voice="alice" language="en-IN">{escape(text)}</Say>'
    twiml = f"<Response>{say}<Pause length=\"1\"/>{say}</Response>"
    try:
        r = httpx.post(
            f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Calls.json",
            auth=(sid, os.getenv("TWILIO_AUTH_TOKEN").strip()),
            data={"To": os.getenv("ALARM_CALL_TO").strip(), "From": os.getenv("TWILIO_FROM").strip(), "Twiml": twiml},
            timeout=15,
        )
        if r.status_code >= 300:
            logger.warning(f"Alarm call failed: HTTP {r.status_code} {r.text[:200]}")
            return False
        logger.info("Alarm call placed")
        return True
    except Exception as e:
        logger.warning(f"Alarm call failed: {e}")
        return False

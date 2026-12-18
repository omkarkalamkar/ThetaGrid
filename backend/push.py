"""
Web push to the phone: works when the app is saved to the home screen, even with the
screen off. The server keeps its own VAPID key pair (made on first start) and the
list of subscribed devices, each with the alert kinds it wants.
"""
import base64
import json
import logging
import os
import threading
from typing import Any, Dict, List, Optional

logger = logging.getLogger("thetagrid.push")

KINDS = ("pcr", "straddle", "level", "closing", "pnl", "doctor", "pnllive", "algo", "daily", "gap", "event", "writers", "trend")
OFF_BY_DEFAULT = {"pnllive"}  # opt-in: repeats every few minutes
CONTACT = os.getenv("PUSH_CONTACT", "https://thetagrid.peerpays.in")  # Apple rejects a fake mailto


def _b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _write(path: str, data: Any):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


class PushHub:
    def __init__(self, keys_path: str = "vapid.json", subs_path: str = "push_subs.json"):
        self.keys_path, self.subs_path = keys_path, subs_path
        self._lock = threading.Lock()
        self._keys: Optional[Dict[str, str]] = None
        self.subs: List[Dict[str, Any]] = []
        try:
            with open(subs_path) as f:
                self.subs = json.load(f)
        except (OSError, ValueError):
            self.subs = []

    def available(self) -> bool:
        try:
            import pywebpush  # noqa: F401
            return True
        except ImportError:
            return False

    def keys(self) -> Dict[str, str]:
        """{private: PEM, public: base64url of the raw P-256 point (the browser's applicationServerKey)}"""
        if self._keys:
            return self._keys
        try:
            with open(self.keys_path) as f:
                self._keys = json.load(f)
                return self._keys
        except (OSError, ValueError):
            pass
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        key = ec.generate_private_key(ec.SECP256R1())
        pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption()).decode()
        raw = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        self._keys = {"private": pem, "public": _b64url(raw)}
        _write(self.keys_path, self._keys)
        os.chmod(self.keys_path, 0o600)
        logger.info("Created VAPID keys for web push")
        return self._keys

    def _save(self):
        _write(self.subs_path, self.subs)

    def subscribe(self, sub: Dict[str, Any], prefs: Dict[str, bool]):
        endpoint = sub.get("endpoint")
        if not endpoint or not (sub.get("keys") or {}).get("p256dh"):
            raise ValueError("Invalid subscription")
        with self._lock:
            self.subs = [s for s in self.subs if s["sub"]["endpoint"] != endpoint]
            self.subs.append({"sub": sub, "prefs": {k: bool(prefs.get(k, k not in OFF_BY_DEFAULT)) for k in KINDS}})
            self._save()

    def unsubscribe(self, endpoint: str):
        with self._lock:
            self.subs = [s for s in self.subs if s["sub"]["endpoint"] != endpoint]
            self._save()

    def find(self, endpoint: str) -> Optional[Dict[str, Any]]:
        return next((s for s in self.subs if s["sub"]["endpoint"] == endpoint), None)

    def send(self, kind: str, title: str, body: str, tag: str, urgent: bool = False, endpoint: Optional[str] = None,
             silent: bool = False) -> int:
        """Blocking: call from a thread. Returns how many devices it reached."""
        if not self.available():
            return 0
        from py_vapid import Vapid
        from pywebpush import WebPushException, webpush
        if not getattr(self, "_vapid", None):
            self._vapid = Vapid.from_pem(self.keys()["private"].encode())
        payload = json.dumps({"title": title, "body": body, "tag": tag, "kind": kind, "urgent": urgent, "silent": silent})
        sent, dead = 0, []
        for s in list(self.subs):
            if endpoint and s["sub"]["endpoint"] != endpoint:
                continue
            if not endpoint and not s["prefs"].get(kind, kind not in OFF_BY_DEFAULT):
                continue
            try:
                webpush(s["sub"], payload, vapid_private_key=self._vapid,
                        vapid_claims={"sub": CONTACT}, ttl=600,
                        headers={"Urgency": "high" if urgent else "normal"}, timeout=10)
                sent += 1
            except WebPushException as e:
                code = getattr(e.response, "status_code", None)
                if code in (404, 410):
                    dead.append(s["sub"]["endpoint"])
                else:
                    logger.warning(f"Push failed ({code}): {e}")
            except Exception as e:
                logger.warning(f"Push failed: {e}")
        for ep in dead:
            self.unsubscribe(ep)
        return sent

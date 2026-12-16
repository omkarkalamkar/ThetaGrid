"""
Security code for actions that change the account (orders, exits, broker login/logout,
P&L limits, the algo). The code is ACTION_CODE in the server's .env; the owner picks it.

Entering the right code once trusts that device: the server returns a random device token,
keeps only its SHA-256, and the browser sends the token with every action from then on.
Changing ACTION_CODE signs every device out. Wrong codes are rate-limited per IP and overall.
"""
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
from collections import deque
from typing import Any, Deque, Dict, List, Optional

PER_IP_FAILS = 5          # wrong codes allowed per IP...
PER_IP_WINDOW = 15 * 60   # ...in this many seconds
GLOBAL_FAILS = 30         # wrong codes from everyone together...
GLOBAL_WINDOW = 60 * 60   # ...in an hour, then everyone waits
MAX_DEVICES = 20


def _sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


class RateLimited(Exception):
    def __init__(self, wait: int):
        super().__init__(f"Too many wrong codes. Try again in {max(1, wait // 60)} min.")
        self.wait = wait


class DeviceGuard:
    def __init__(self, path: str = "trusted_devices.json"):
        self.path = path
        self._lock = threading.Lock()
        self._fails: Dict[str, Deque[float]] = {}
        self._all_fails: Deque[float] = deque()
        self.devices: List[Dict[str, Any]] = []
        try:
            with open(path) as f:
                self.devices = json.load(f).get("devices", [])
        except (OSError, ValueError):
            pass

    @staticmethod
    def code() -> str:
        return os.getenv("ACTION_CODE", "").strip()

    def configured(self) -> bool:
        return len(self.code()) >= 4

    def _fp(self) -> str:
        """Fingerprint of the current code: devices trusted under an older code stop working."""
        return _sha("thetagrid-action-code:" + self.code())[:24]

    def _save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"devices": self.devices}, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def _check_rate(self, ip: str, now: float):
        q = self._fails.setdefault(ip, deque())
        while q and now - q[0] > PER_IP_WINDOW:
            q.popleft()
        while self._all_fails and now - self._all_fails[0] > GLOBAL_WINDOW:
            self._all_fails.popleft()
        if len(q) >= PER_IP_FAILS:
            raise RateLimited(int(PER_IP_WINDOW - (now - q[0])))
        if len(self._all_fails) >= GLOBAL_FAILS:
            raise RateLimited(int(GLOBAL_WINDOW - (now - self._all_fails[0])))

    def trust(self, code: str, ip: str, label: str) -> Optional[Dict[str, Any]]:
        """Right code: a new device token (shown once). Wrong code: None. Raises RateLimited."""
        now = time.time()
        with self._lock:
            self._check_rate(ip, now)
            if not hmac.compare_digest(_sha((code or "").strip()), _sha(self.code())):
                self._fails[ip].append(now)
                self._all_fails.append(now)
                return None
            self._fails.pop(ip, None)
            token = secrets.token_urlsafe(32)
            dev = {"id": secrets.token_hex(4), "hash": _sha(token), "fp": self._fp(),
                   "label": (label or "Device")[:60], "created": int(now), "last_used": int(now)}
            fp = self._fp()
            self.devices = [d for d in self.devices if d.get("fp") == fp][-(MAX_DEVICES - 1):] + [dev]
            self._save()
            return {"token": token, "id": dev["id"]}

    def check(self, token: Optional[str]) -> Optional[Dict[str, Any]]:
        if not token or not self.configured():
            return None
        h, fp = _sha(token), self._fp()
        for d in self.devices:
            if hmac.compare_digest(d["hash"], h) and d.get("fp") == fp:
                if time.time() - d.get("last_used", 0) > 3600:
                    d["last_used"] = int(time.time())
                    with self._lock:
                        self._save()
                return d
        return None

    def public(self, current_id: Optional[str] = None) -> List[Dict[str, Any]]:
        fp = self._fp()
        return [{"id": d["id"], "label": d["label"], "created": d["created"], "last_used": d["last_used"],
                 "this": d["id"] == current_id} for d in self.devices if d.get("fp") == fp]

    def revoke(self, device_id: Optional[str]):
        with self._lock:
            self.devices = [d for d in self.devices if device_id and d["id"] != device_id]
            self._save()

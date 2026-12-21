"""
Customer accounts, sessions, plans and payments (SQLite, stdlib only).

- Passwords: PBKDF2-SHA256, 310k iterations, per-user salt. Never stored or logged in plain text.
- Sessions: random 32-byte token handed to the browser; only its SHA-256 is stored.
- Plans: basic (analytics) and pro (analytics + own broker). The owner (role=owner) has everything.
- Payments: Razorpay orders. A plan is activated only after the payment signature checks out
  (checkout callback or webhook); activation is idempotent per order.

Run on the server to manage users:
    python accounts.py list
    python accounts.py grant <email> <basic|pro> <days>
    python accounts.py make-owner <email>
"""
import hashlib
import hmac
import os
import secrets
import sqlite3
import sys
import threading
import time
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

import pytz

IST = pytz.timezone("Asia/Kolkata")
DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "accounts.db")

PBKDF2_ITER = 310_000
SESSION_DAYS = 30
MAX_SESSIONS_PER_USER = 10
OTP_TTL_S = 600
OTP_RESEND_S = 60
OTP_TRIES = 5

# amount in paise
PLANS: Dict[str, Dict[str, Any]] = {
    "basic_m": {"tier": "basic", "days": 30, "amount": 99900, "label": "Basic · 1 month"},
    "pro_m": {"tier": "pro", "days": 30, "amount": 249900, "label": "Pro · 1 month"},
    "pro_y": {"tier": "pro", "days": 365, "amount": 1999900, "label": "Pro · 1 year"},
}
TIER_RANK = {"none": 0, "basic": 1, "pro": 2}


class AccountError(Exception):
    """A user-facing problem (wrong password, email taken...). The message is safe to show."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _now() -> datetime:
    return datetime.now(IST)


def _iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def _parse(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None


def _sha(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def hash_password(password: str, salt: Optional[bytes] = None) -> str:
    salt = salt or secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITER)
    return "pbkdf2${}${}${}".format(PBKDF2_ITER, salt.hex(), dk.hex())


def check_password(password: str, stored: str) -> bool:
    try:
        _, it, salt, dk = stored.split("$")
        got = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), int(it))
        return hmac.compare_digest(got.hex(), dk)
    except Exception:
        return False


def _norm_email(email: str) -> str:
    return (email or "").strip().lower()


def _valid_email(email: str) -> bool:
    if len(email) > 200 or email.count("@") != 1:
        return False
    local, domain = email.split("@")
    return bool(local) and "." in domain and not domain.startswith(".") and " " not in email


class Accounts:
    def __init__(self, path: str = DB_PATH):
        self.path = path
        self.lock = threading.Lock()
        self._fails: Dict[str, List[float]] = {}
        with self._db() as db:
            db.executescript("""
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL DEFAULT '',
                phone TEXT NOT NULL DEFAULT '',
                pw TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user',
                tier TEXT NOT NULL DEFAULT 'none',
                plan_until TEXT,
                created_at TEXT NOT NULL,
                last_login TEXT
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                label TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS otps (
                email TEXT PRIMARY KEY,
                code TEXT NOT NULL,
                expires_at REAL NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                sent_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS payments (
                order_id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                plan TEXT NOT NULL,
                amount INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'created',
                payment_id TEXT,
                created_at TEXT NOT NULL,
                paid_at TEXT
            );
            """)
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass

    def _db(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    # ---------- rate limit: 8 wrong logins per email or IP in 15 min ----------
    def _limited(self, *keys: str) -> bool:
        cutoff = time.time() - 900
        for k in keys:
            hits = [t for t in self._fails.get(k, []) if t > cutoff]
            self._fails[k] = hits
            if len(hits) >= 8:
                return True
        return False

    def _fail(self, *keys: str):
        now = time.time()
        for k in keys:
            self._fails.setdefault(k, []).append(now)

    # ---------- email OTP login ----------
    def _hits(self, key: str, window: float) -> List[float]:
        cutoff = time.time() - window
        hits = [t for t in self._fails.get(key, []) if t > cutoff]
        self._fails[key] = hits
        return hits

    def otp_create(self, email: str, ip: str) -> Dict[str, Any]:
        """Makes a 6-digit code for this email (valid 10 min). Returns the code (to email) and whether the
        email is new. Limits: one code per 60 s per email, 6 per hour per email, 30 per hour per IP."""
        email = _norm_email(email)
        if not _valid_email(email):
            raise AccountError("Enter a valid email address.")
        now = time.time()
        with self._db() as db:
            row = db.execute("SELECT sent_at FROM otps WHERE email=?", (email,)).fetchone()
        if row and now - row["sent_at"] < OTP_RESEND_S:
            raise AccountError(f"Code already sent. You can ask again in {int(OTP_RESEND_S - (now - row['sent_at'])) + 1} s.", 429)
        if len(self._hits("otp-e:" + email, 3600)) >= 6 or len(self._hits("otp-ip:" + ip, 3600)) >= 30:
            raise AccountError("Too many codes asked. Try again in an hour.", 429)
        self._fail("otp-e:" + email, "otp-ip:" + ip)
        code = "".join(secrets.choice("0123456789") for _ in range(6))
        with self.lock, self._db() as db:
            db.execute("INSERT OR REPLACE INTO otps (email, code, expires_at, attempts, sent_at) VALUES (?,?,?,0,?)",
                       (email, _sha(email + ":" + code), now + OTP_TTL_S, now))
            new = not db.execute("SELECT 1 FROM users WHERE email=?", (email,)).fetchone()
        return {"email": email, "code": code, "new": new}

    def otp_cancel(self, email: str):
        """Forgets a code that could not be emailed, so the user can ask again at once."""
        with self._db() as db:
            db.execute("DELETE FROM otps WHERE email=?", (_norm_email(email),))

    def otp_login(self, email: str, code: str, name: str, phone: str, label: str = "",
                  owner_email: str = "") -> Dict[str, Any]:
        """Checks the code (5 tries), then logs in, creating the account on first login."""
        email = _norm_email(email)
        code = "".join(ch for ch in (code or "") if ch.isdigit())
        err: Optional[AccountError] = None
        with self.lock, self._db() as db:  # commit the try count before raising
            row = db.execute("SELECT * FROM otps WHERE email=?", (email,)).fetchone()
            if not row or row["expires_at"] < time.time():
                err = AccountError("Code expired. Ask for a new one.", 401)
            elif row["attempts"] >= OTP_TRIES:
                db.execute("DELETE FROM otps WHERE email=?", (email,))
                err = AccountError("Too many wrong codes. Ask for a new one.", 429)
            elif not hmac.compare_digest(row["code"], _sha(email + ":" + code)):
                db.execute("UPDATE otps SET attempts=attempts+1 WHERE email=?", (email,))
                left = OTP_TRIES - row["attempts"] - 1
                err = AccountError(f"Wrong code. {left} tr{'y' if left == 1 else 'ies'} left." if left else
                                   "Wrong code. Ask for a new one.", 401)
        if err:
            raise err
        with self.lock, self._db() as db:
            u = db.execute("SELECT * FROM users WHERE email=?", (email,)).fetchone()
            name = (name or "").strip()[:80]
            phone = "".join(ch for ch in (phone or "") if ch.isdigit() or ch == "+")[:16]
            if not u and not name:
                raise AccountError("Enter your name.")
            if db.execute("DELETE FROM otps WHERE email=?", (email,)).rowcount != 1:
                raise AccountError("Code expired. Ask for a new one.", 401)  # used by a parallel request
            if not u:
                # "!" can never match a password hash: OTP-only account
                uid = db.execute("INSERT INTO users (email, name, phone, pw, created_at) VALUES (?,?,?,?,?)",
                                 (email, name, phone, "!", _iso(_now()))).lastrowid
                new = True
            else:
                uid, new = u["id"], False
            if owner_email and email == _norm_email(owner_email):
                db.execute("UPDATE users SET role='owner' WHERE id=?", (uid,))
            db.execute("UPDATE users SET last_login=? WHERE id=?", (_iso(_now()), uid))
        out = self._new_session(uid, label)
        out["new"] = new
        return out

    # ---------- users ----------
    @staticmethod
    def public(u: sqlite3.Row) -> Dict[str, Any]:
        until = _parse(u["plan_until"])
        owner = u["role"] == "owner"
        active = owner or (until is not None and until > _now() and u["tier"] != "none")
        days_left = max(0, (until - _now()).days) if until and not owner else None
        return {
            "id": u["id"], "email": u["email"], "name": u["name"], "phone": u["phone"],
            "role": u["role"], "owner": owner,
            "tier": "pro" if owner else (u["tier"] if active else "none"),
            "plan_tier": u["tier"], "plan_until": u["plan_until"], "days_left": days_left,
            "active": active, "created_at": u["created_at"],
        }

    def signup(self, email: str, password: str, name: str, phone: str, label: str = "") -> Dict[str, Any]:
        email = _norm_email(email)
        name = (name or "").strip()[:80]
        phone = "".join(ch for ch in (phone or "") if ch.isdigit() or ch == "+")[:16]
        if not _valid_email(email):
            raise AccountError("Enter a valid email address.")
        if len(password or "") < 8:
            raise AccountError("Password must be at least 8 characters.")
        if len(password) > 200:
            raise AccountError("Password is too long.")
        if not name:
            raise AccountError("Enter your name.")
        with self.lock, self._db() as db:
            if db.execute("SELECT 1 FROM users WHERE email=?", (email,)).fetchone():
                raise AccountError("An account with this email already exists. Log in instead.", 409)
            cur = db.execute(
                "INSERT INTO users (email, name, phone, pw, created_at) VALUES (?,?,?,?,?)",
                (email, name, phone, hash_password(password), _iso(_now())))
            uid = cur.lastrowid
        return self._new_session(uid, label)

    def login(self, email: str, password: str, ip: str, label: str = "") -> Dict[str, Any]:
        email = _norm_email(email)
        if self._limited("e:" + email, "ip:" + ip):
            raise AccountError("Too many attempts. Try again in 15 minutes.", 429)
        with self._db() as db:
            u = db.execute("SELECT * FROM users WHERE email=?", (email,)).fetchone()
        if not u or not check_password(password or "", u["pw"]):
            self._fail("e:" + email, "ip:" + ip)
            raise AccountError("Wrong email or password.", 401)
        with self._db() as db:
            db.execute("UPDATE users SET last_login=? WHERE id=?", (_iso(_now()), u["id"]))
        return self._new_session(u["id"], label)

    def _new_session(self, uid: int, label: str) -> Dict[str, Any]:
        token = secrets.token_urlsafe(32)
        now = _now()
        with self._db() as db:
            db.execute("INSERT INTO sessions (token, user_id, created_at, expires_at, label) VALUES (?,?,?,?,?)",
                       (_sha(token), uid, _iso(now), _iso(now + timedelta(days=SESSION_DAYS)), (label or "")[:60]))
            # keep only the newest sessions per user
            db.execute("""DELETE FROM sessions WHERE user_id=? AND token NOT IN
                          (SELECT token FROM sessions WHERE user_id=? ORDER BY created_at DESC LIMIT ?)""",
                       (uid, uid, MAX_SESSIONS_PER_USER))
            u = db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
        return {"token": token, "user": self.public(u)}

    def user_for(self, token: Optional[str]) -> Optional[Dict[str, Any]]:
        if not token or len(token) > 200:
            return None
        with self._db() as db:
            row = db.execute("""SELECT u.*, s.expires_at AS s_exp FROM sessions s JOIN users u ON u.id=s.user_id
                                WHERE s.token=?""", (_sha(token),)).fetchone()
            if not row:
                return None
            if (_parse(row["s_exp"]) or _now()) <= _now():
                db.execute("DELETE FROM sessions WHERE token=?", (_sha(token),))
                return None
        return self.public(row)

    def logout(self, token: Optional[str], everywhere: bool = False):
        if not token:
            return
        with self._db() as db:
            if everywhere:
                row = db.execute("SELECT user_id FROM sessions WHERE token=?", (_sha(token),)).fetchone()
                if row:
                    db.execute("DELETE FROM sessions WHERE user_id=?", (row["user_id"],))
            else:
                db.execute("DELETE FROM sessions WHERE token=?", (_sha(token),))

    def change_password(self, uid: int, old: str, new: str):
        if len(new or "") < 8:
            raise AccountError("New password must be at least 8 characters.")
        with self._db() as db:
            u = db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            if not u or not check_password(old or "", u["pw"]):
                raise AccountError("Current password is wrong.", 401)
            db.execute("UPDATE users SET pw=? WHERE id=?", (hash_password(new), uid))

    def by_email(self, email: str) -> Optional[Dict[str, Any]]:
        with self._db() as db:
            u = db.execute("SELECT * FROM users WHERE email=?", (_norm_email(email),)).fetchone()
        return self.public(u) if u else None

    def make_owner(self, uid: int):
        with self._db() as db:
            db.execute("UPDATE users SET role='owner' WHERE id=?", (uid,))

    def list_users(self) -> List[Dict[str, Any]]:
        with self._db() as db:
            rows = db.execute("SELECT * FROM users ORDER BY id DESC").fetchall()
            paid = {r["user_id"]: r["total"] for r in db.execute(
                "SELECT user_id, SUM(amount) AS total FROM payments WHERE status='paid' GROUP BY user_id")}
        out = []
        for r in rows:
            p = self.public(r)
            p["paid_total"] = (paid.get(r["id"]) or 0) / 100
            p["last_login"] = r["last_login"]
            out.append(p)
        return out

    def grant(self, uid: int, tier: str, days: int) -> Dict[str, Any]:
        """Give or extend a plan by hand (owner panel / CLI). days=0 removes the plan."""
        if tier not in ("basic", "pro", "none"):
            raise AccountError("Unknown plan.")
        with self.lock, self._db() as db:
            u = db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            if not u:
                raise AccountError("User not found.", 404)
            if tier == "none" or days <= 0:
                db.execute("UPDATE users SET tier='none', plan_until=NULL WHERE id=?", (uid,))
            else:
                until = self._extend(u, tier, days)
                db.execute("UPDATE users SET tier=?, plan_until=? WHERE id=?", (tier, _iso(until), uid))
            u = db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
        return self.public(u)

    @staticmethod
    def _extend(u: sqlite3.Row, tier: str, days: int) -> datetime:
        """Same tier: add days on top of what is left. Upgrade to a higher tier: starts now.
        Buying a lower tier while a higher one runs: added after it, on the higher one."""
        now = _now()
        cur_until = _parse(u["plan_until"])
        cur_tier = u["tier"] if cur_until and cur_until > now else "none"
        if cur_tier == "none" or TIER_RANK[tier] > TIER_RANK[cur_tier]:
            return now + timedelta(days=days)
        return cur_until + timedelta(days=days)

    # ---------- payments ----------
    def record_order(self, order_id: str, uid: int, plan: str, amount: int):
        with self._db() as db:
            db.execute("INSERT OR IGNORE INTO payments (order_id, user_id, plan, amount, created_at) VALUES (?,?,?,?,?)",
                       (order_id, uid, plan, amount, _iso(_now())))

    def order(self, order_id: str) -> Optional[sqlite3.Row]:
        with self._db() as db:
            return db.execute("SELECT * FROM payments WHERE order_id=?", (order_id,)).fetchone()

    def mark_paid(self, order_id: str, payment_id: str) -> Optional[Dict[str, Any]]:
        """Activates the plan for a verified payment. Safe to call twice (callback + webhook)."""
        with self.lock, self._db() as db:
            p = db.execute("SELECT * FROM payments WHERE order_id=?", (order_id,)).fetchone()
            if not p:
                return None
            u = db.execute("SELECT * FROM users WHERE id=?", (p["user_id"],)).fetchone()
            if p["status"] != "paid":
                plan = PLANS[p["plan"]]
                until = self._extend(u, plan["tier"], plan["days"])
                tier = plan["tier"] if TIER_RANK[plan["tier"]] >= TIER_RANK.get(
                    u["tier"] if (_parse(u["plan_until"]) or _now()) > _now() else "none", 0) else u["tier"]
                db.execute("UPDATE users SET tier=?, plan_until=? WHERE id=?", (tier, _iso(until), u["id"]))
                db.execute("UPDATE payments SET status='paid', payment_id=?, paid_at=? WHERE order_id=?",
                           (payment_id, _iso(_now()), order_id))
                u = db.execute("SELECT * FROM users WHERE id=?", (p["user_id"],)).fetchone()
        return self.public(u)

    def payments_for(self, uid: int) -> List[Dict[str, Any]]:
        with self._db() as db:
            rows = db.execute("SELECT * FROM payments WHERE user_id=? AND status='paid' ORDER BY paid_at DESC",
                              (uid,)).fetchall()
        return [{"order_id": r["order_id"], "plan": PLANS.get(r["plan"], {}).get("label", r["plan"]),
                 "amount": r["amount"] / 100, "payment_id": r["payment_id"], "paid_at": r["paid_at"]} for r in rows]


def razorpay_signature_ok(order_id: str, payment_id: str, signature: str, secret: str) -> bool:
    if not (order_id and payment_id and signature and secret):
        return False
    expected = hmac.new(secret.encode(), "{}|{}".format(order_id, payment_id).encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)


def webhook_signature_ok(body: bytes, signature: str, secret: str) -> bool:
    if not (signature and secret):
        return False
    expected = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)


if __name__ == "__main__":
    acc = Accounts()
    cmd = sys.argv[1:] or ["list"]
    if cmd[0] == "list":
        for u in acc.list_users():
            print("{id:>4}  {email:<34} {role:<6} {tier:<6} until {plan_until}  paid ₹{paid_total:,.0f}".format(**u))
    elif cmd[0] == "grant" and len(cmd) == 4:
        u = acc.by_email(cmd[1])
        if not u:
            sys.exit("No such user")
        print(acc.grant(u["id"], cmd[2], int(cmd[3])))
    elif cmd[0] == "make-owner" and len(cmd) == 2:
        u = acc.by_email(cmd[1])
        if not u:
            sys.exit("No such user: sign up on the website first")
        acc.make_owner(u["id"])
        print("Owner:", cmd[1])
    else:
        print(__doc__)

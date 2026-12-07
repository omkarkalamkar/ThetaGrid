"""
AI review of the live positions: Claude reads the doctor's report, the market read
and today's news (web search), and returns hold / book / roll / hedge advice per side.

Advice only: nothing here places an order. The key comes from ANTHROPIC_API_KEY
in the server's .env; without it the feature reports itself as off.

The server runs Python 3.8, where the newest SDK is 0.72: newer request fields
go through extra_body and the response is read as raw JSON, so new block types
(thinking, web search results) pass through untouched.
"""
import json
import logging
import os
import time
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("thetagrid.ai")

MODEL = os.getenv("AI_MODEL", "claude-opus-5-5")
EFFORT = os.getenv("AI_EFFORT", "medium")
DAILY_LIMIT = int(os.getenv("AI_DAILY_LIMIT", "25"))
# $ per 1M tokens (input, output) for the cost shown in the UI
PRICES = {"claude-opus-5-5": (4.0, 20.0), "claude-sonnet-5-5": (2.0, 10.0), "claude-haiku-5-5": (0.10, 0.50)}
WEB_SEARCH_USD = 0.01  # per search
USD_INR = float(os.getenv("USD_INR", "88"))
NEWS_DOMAINS = ["moneycontrol.com", "economictimes.indiatimes.com", "livemint.com",
                "business-standard.com", "reuters.com", "cnbctv18.com", "ndtvprofit.com"]
ACTIONS = ["hold", "book_profit", "book_loss", "roll", "add_hedge", "reduce", "watch_closely"]

SYSTEM = """You are a risk reviewer for one Indian options seller. They sell far out-of-the-money \
weekly NIFTY and SENSEX options as credit spreads: about 0.05 delta sold, about 0.02 delta bought as \
the hedge, held to expiry when calm. Their edge is time decay; their risk is a sharp move, a gap \
at the open, or an expiry-day gamma swing.

You get JSON with their open positions (grouped into sides: one index, expiry and option type), \
a rule-based doctor's checks for each side, and the market read: spot, ATM IV, expected move, PCR \
and its trend, OI walls, straddle trend, India VIX, upcoming events and overnight risks.

First search the news (at most 3 searches) for what is moving Indian markets today and anything \
scheduled tonight or before the next open that could gap NIFTY or SENSEX: RBI, Fed, US data, \
global markets, crude, FII flows, big index heavyweights. Then decide for each side.

How to decide:
- Protect capital first. A side whose short is near the money, whose premium has doubled or \
tripled, or that faces a gap event with little room, should be cut, rolled or hedged. Say which.
- Do not churn. If the trade still has room (well outside the expected move, wall in front, no \
event), the answer is hold, even if it is a little red.
- When most of the premium is earned and days are left, booking frees margin for a new trade.
- Roll means: close the side and sell again further out at about 0.05 delta, same expiry. Mention \
the doctor's roll strikes when they fit.
- Weigh the doctor's checks but think for yourself: say when you disagree and why.
- Be honest about uncertainty. Markets can do anything; give the level that would prove you wrong.

Write in short, plain Hinglish (Hindi in Latin script mixed with English trading words), the way \
an experienced trader friend would message. Numbers in Indian style. No disclaimers beyond one \
line. When you are done, call submit_review exactly once with the result."""

REVIEW_TOOL = {
    "name": "submit_review",
    "description": "Submit the final review of the positions. Call once, at the end.",
    "strict": True,
    "input_schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["summary", "market_view", "positions", "news"],
        "properties": {
            "summary": {"type": "string", "description": "One or two lines: the overall call for the book."},
            "market_view": {"type": "string", "description": "Two or three lines on today's market and tonight's risk."},
            "positions": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["id", "action", "urgency", "confidence", "headline", "reasons", "invalidation"],
                    "properties": {
                        "id": {"type": "string", "description": "The side id from the input."},
                        "action": {"type": "string", "enum": ACTIONS},
                        "urgency": {"type": "string", "enum": ["now", "before_close", "monitor"]},
                        "confidence": {"type": "string", "enum": ["low", "medium", "high"]},
                        "headline": {"type": "string", "description": "The advice in one line."},
                        "reasons": {"type": "array", "items": {"type": "string"}, "description": "Two to four short reasons."},
                        "invalidation": {"type": "string", "description": "The level or event that changes this advice."},
                    },
                },
            },
            "news": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["title", "source", "url", "impact"],
                    "properties": {
                        "title": {"type": "string"},
                        "source": {"type": "string"},
                        "url": {"type": "string"},
                        "impact": {"type": "string", "description": "What it means for these positions, one line."},
                    },
                },
            },
        },
    },
}


def configured() -> bool:
    return bool(os.getenv("ANTHROPIC_API_KEY"))


def _client():
    import anthropic  # imported here so the app runs without the package
    return anthropic.Anthropic(timeout=240.0, max_retries=2)


def estimate_cost(usage: Dict[str, Any], model: str) -> float:
    pin, pout = PRICES.get(model, PRICES["claude-opus-5-5"])
    inp = (usage.get("input_tokens") or 0) + (usage.get("cache_creation_input_tokens") or 0) * 1.25 \
        + (usage.get("cache_read_input_tokens") or 0) * 0.1
    searches = ((usage.get("server_tool_use") or {}).get("web_search_requests") or 0)
    return inp * pin / 1e6 + (usage.get("output_tokens") or 0) * pout / 1e6 + searches * WEB_SEARCH_USD


def _add_usage(total: Dict[str, Any], u: Dict[str, Any]):
    for k in ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"):
        total[k] = total.get(k, 0) + (u.get(k) or 0)
    s = (u.get("server_tool_use") or {}).get("web_search_requests") or 0
    total.setdefault("server_tool_use", {"web_search_requests": 0})
    total["server_tool_use"]["web_search_requests"] += s


def _sources(content: List[Dict]) -> List[Dict[str, str]]:
    """Every page the web search returned, as a fallback list of links."""
    out, seen = [], set()
    for b in content:
        if b.get("type") == "web_search_tool_result" and isinstance(b.get("content"), list):
            for r in b["content"]:
                url = r.get("url")
                if url and url not in seen:
                    seen.add(url)
                    out.append({"title": r.get("title") or url, "url": url})
    return out[:8]


def review(snapshot: Dict[str, Any], create=None) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Returns (review, meta). `create` is for tests: a function(**params) -> response dict.
    Raises RuntimeError with a readable message on failure.
    """
    if create is None:
        client = _client()

        state = {"fallbacks": True}

        def create(**params):
            import anthropic
            extra = {k: params.pop(k) for k in ("output_config", "fallbacks") if k in params}
            if not state["fallbacks"]:
                extra.pop("fallbacks", None)
            headers = {"anthropic-beta": "server-side-fallback-2026-07-01"} if "fallbacks" in extra else {}
            try:
                raw = client.messages.with_raw_response.create(**params, extra_body=extra, extra_headers=headers)
            except anthropic.BadRequestError as e:
                if "fallback" not in str(e).lower() or not state["fallbacks"]:
                    raise
                # Refusal fallback not available on this account: run without it
                state["fallbacks"] = False
                extra.pop("fallbacks", None)
                raw = client.messages.with_raw_response.create(**params, extra_body=extra)
            return json.loads(raw.text)

    messages: List[Dict[str, Any]] = [{"role": "user", "content": [{"type": "text", "text":
        "Review my live positions. Data (JSON):\n" + json.dumps(snapshot, default=str, separators=(",", ":"))}]}]
    tools = [
        {"type": "web_search_20260209", "name": "web_search", "max_uses": 3, "allowed_domains": NEWS_DOMAINS,
         "user_location": {"type": "approximate", "country": "IN", "timezone": "Asia/Kolkata"}},
        REVIEW_TOOL,
    ]
    usage: Dict[str, Any] = {}
    all_content: List[Dict] = []
    started = time.time()
    model = MODEL
    for _ in range(5):
        resp = create(
            model=MODEL, max_tokens=16000, system=[{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],
            messages=messages, tools=tools, tool_choice={"type": "auto"}, thinking={"type": "adaptive"},
            output_config={"effort": EFFORT}, fallbacks="default",
        )
        _add_usage(usage, resp.get("usage") or {})
        model = resp.get("model") or model
        content = resp.get("content") or []
        all_content += content
        stop = resp.get("stop_reason")
        call = next((b for b in content if b.get("type") == "tool_use" and b.get("name") == "submit_review"), None)
        if call:
            result = call.get("input") or {}
            if not isinstance(result.get("positions"), list):
                raise RuntimeError("The AI answer was incomplete. Try again.")
            if not result.get("news"):
                result["news"] = [{"title": s["title"], "source": "", "url": s["url"], "impact": ""} for s in _sources(all_content)]
            meta = {"model": model, "usage": usage, "seconds": round(time.time() - started, 1),
                    "cost_usd": round(estimate_cost(usage, model), 4)}
            meta["cost_inr"] = round(meta["cost_usd"] * USD_INR, 1)
            return result, meta
        if stop == "refusal":
            raise RuntimeError("The AI declined this request.")
        if stop == "max_tokens":
            raise RuntimeError("The AI answer was cut off. Try again.")
        # pause_turn (a long web search) or an answer without the tool call: continue the turn
        messages.append({"role": "assistant", "content": content})
        if stop != "pause_turn":
            messages.append({"role": "user", "content": [{"type": "text", "text": "Now call submit_review with your review."}]})
    raise RuntimeError("The AI did not finish its review. Try again.")


class DailyBudget:
    """Counts reviews per IST day in a small file, so a restart does not reset the cap."""

    def __init__(self, path: str, limit: int = DAILY_LIMIT):
        self.path, self.limit = path, limit

    def _load(self, day: str) -> Dict[str, Any]:
        try:
            with open(self.path) as f:
                d = json.load(f)
            if d.get("day") == day:
                return d
        except (OSError, ValueError):
            pass
        return {"day": day, "count": 0, "cost_inr": 0.0}

    def state(self, day: str) -> Dict[str, Any]:
        d = self._load(day)
        return {"used": d["count"], "limit": self.limit, "cost_inr": round(d["cost_inr"], 1)}

    def allowed(self, day: str) -> bool:
        return self._load(day)["count"] < self.limit

    def add(self, day: str, cost_inr: float):
        d = self._load(day)
        d["count"] += 1
        d["cost_inr"] += cost_inr or 0
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(d, f)
        os.replace(tmp, self.path)

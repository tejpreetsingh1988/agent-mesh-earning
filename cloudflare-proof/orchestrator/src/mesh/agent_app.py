"""FastAPI factory: health + Agent Card + task endpoint.

Day 3: Scout and Analyst pass a handler; Critic/Writer/Orchestrator
still use the 501 stub until Day 4/5. A handler takes the task
payload dict and returns a JSON-serialisable result dict (an
EvidencePack for Scout, an Analysis for Analyst). The handler is
deliberately NOT an LLM call in v1 — logic is in mesh/scout.py and
mesh/analyst.py, so it is testable without a model.
"""
import inspect
import logging
import re
import uuid
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from .auth import is_authorized
from .cards import CARDS
from .schemas import BUILD

log = logging.getLogger(__name__)

# P1-11: one validation rule for ticker/quarter, shared by
# POST /tasks/send (here) and GET /tasks/stream (orchestrator
# worker_main imports this helper) so the two entry points can
# never drift apart again.
TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
MAX_QUARTER_LEN = 40
MAX_BODY_BYTES = 4 * 1024 * 1024


def validate_ticker_quarter(ticker, quarter, allow_empty_ticker=False) -> bool:
    """True when ticker looks like a ticker (upper-cased first,
    as the stream endpoint does) and quarter is a short label.
    Non-string values are invalid, never coerced."""
    if ticker is None:
        ticker = ""
    if quarter is None:
        quarter = ""
    if not isinstance(ticker, str) or not isinstance(quarter, str):
        return False
    ticker = ticker.strip().upper()
    if not ticker:
        if not allow_empty_ticker:
            return False
    elif not TICKER_RE.fullmatch(ticker):
        return False
    return len(quarter.strip()) <= MAX_QUARTER_LEN


def _payload_ticker_quarter(payload):
    """(ticker, quarter) as supplied, or (None, None) fields the
    payload does not carry. Agent payloads differ: Scout and
    Orchestrator carry ticker/quarter top-level (or under
    params); Analyst/Critic/Writer carry an evidence_pack whose
    ticker is validated when present. Absent fields are not
    this layer's business — the handler raises its own error."""
    if not isinstance(payload, dict):
        return None, None
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    ticker = payload.get("ticker", params.get("ticker"))
    quarter = payload.get("quarter", params.get("quarter"))
    if ticker is None:
        pack = payload.get("evidence_pack")
        if isinstance(pack, dict):
            ticker = pack.get("ticker")
    return ticker, quarter


def _public_error(e: Exception):
    """P1-12: generic public error for a handler failure. The
    full exception goes to the Worker log only; the response
    carries a stable code + safe message, never str(e) or an
    upstream body. Known safe shapes keep their taxonomy so
    the frontend/orchestrator can still branch: Critic refusal,
    Scout status (NOT_REPORTED_YET / UPSTREAM_ERROR), upstream
    HTTP status, timeout."""
    name = type(e).__name__
    if name == "CriticFailed":
        return "critic_fail", "The Critic gate refused to publish this analysis."
    m = re.match(r"^(REPORTED|NOT_REPORTED_YET|UPSTREAM_ERROR) for ", str(e))
    if m:
        status = m.group(1)
        return status.lower(), ("Upstream data source error — retry shortly."
                                 if status == "UPSTREAM_ERROR"
                                 else "This quarter has not been reported yet.")
    if name == "WorkerHTTPError":
        return "upstream_error", "Upstream data source error — retry shortly."
    if isinstance(e, (TimeoutError,)) or name == "TimeoutError":
        return "timeout", "A pipeline step timed out — retry shortly."
    if isinstance(e, ValueError):
        return "bad_request", "The request could not be processed."
    return "agent_error", "Internal agent error — retry shortly."


class _BodyCapMiddleware:
    """P1-11: reject an oversized POST /tasks/send before the
    JSON body is parsed (Content-Length check; a chunked body
    without the header still reaches the handler — the cap is
    a guardrail, not a parser). 4MB is far above a real pack."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("method") == "POST" \
                and scope.get("path") == "/tasks/send":
            length = None
            for k, v in scope.get("headers", []):
                if k.lower() == b"content-length":
                    try:
                        length = int(v)
                    except (TypeError, ValueError):
                        length = None
                    break
            if length is not None and length > MAX_BODY_BYTES:
                body = (b'{"task_id": null, "state": "failed", "code": "payload_too_large",'
                        b' "error": "Request body too large."}')
                await send({"type": "http.response.start", "status": 413,
                            "headers": [(b"content-type", b"application/json"),
                                        (b"access-control-allow-origin", b"*"),
                                        (b"content-length", str(len(body)).encode())]})
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)

class _CorsMiddleware:
    """Minimal CORS for the browser frontend (Cloudflare Pages
    calls the Orchestrator Worker cross-origin). Pure ASGI, no
    new dependency, and deliberately allow-all: these proof
    endpoints are public and carry no user data. Docker agents
    keep cors=False (the default) and are unaffected."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        if scope["method"] == "OPTIONS":
            async def _send(message):
                if message["type"] == "http.response.start":
                    headers = [(k, v) for k, v in message.get("headers", [])
                               if k.lower() != b"access-control-allow-origin"]
                    headers += [(b"access-control-allow-origin", b"*"),
                                (b"access-control-allow-methods", b"GET, POST, OPTIONS"),
                                (b"access-control-allow-headers", b"Content-Type, Authorization")]
                    message = {**message, "headers": headers}
                await send(message)
            await _send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b""})
            return

        async def _send_with_cors(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                headers.append((b"access-control-allow-origin", b"*"))
                message = {**message, "headers": headers}
            await send(message)
        await self.app(scope, receive, _send_with_cors)


def create_app(agent_name: str, handler=None, async_handler=None, cors=False,
               deep_health_fn=None, rate_limit_fn=None) -> FastAPI:
    """handler: sync callable (Docker agents, Analyst Worker).
    async_handler: awaitable callable (Scout Worker v2 — its tool
    calls are async fetch, which a sync endpoint cannot await in
    a Worker: no threads, no sync XHR). When async_handler is
    given, /tasks/send is an async endpoint; otherwise it stays
    exactly the sync endpoint it has always been.
    cors=True wraps the app in _CorsMiddleware (Orchestrator
    Worker only — the Pages frontend calls it cross-origin).
    rate_limit_fn (20261219c, Orchestrator only): optional
    callable(request, payload) -> retry_after_s | None, sync or
    async. A positive value refuses the POST with 429 +
    Retry-After before the handler runs; None lets it through.
    Fail-open: an exception in the hook never blocks a run."""
    app = FastAPI(title=f"earnings-{agent_name}")
    app.add_middleware(_BodyCapMiddleware)
    if cors:
        app.add_middleware(_CorsMiddleware)
    card = CARDS[agent_name]

    @app.get("/health")
    async def health(deep: int = 0):
        # writer_timeouts_s mirrors mesh/worker_ai.py constants
        # (not vendored to every proof, so literals here).
        body = {"status": "ok", "agent": agent_name, "build": BUILD,
                "version": "0.1.0-day3" if (handler or async_handler) else "0.1.0-day1",
                "writer_timeouts_s": {"story": 45, "kpi": 40, "fineprint": 30,
                                      "global": 120, "model_leg": 25}}
        if deep and deep_health_fn is not None:
            # Best-effort aggregation (orchestrator only): a deep
            # failure must never break plain /health.
            try:
                extra = deep_health_fn()
                if inspect.isawaitable(extra):
                    extra = await extra
                if isinstance(extra, dict):
                    body.update(extra)
            except Exception as e:  # noqa: BLE001
                body["deep_error"] = type(e).__name__
        return body

    @app.get("/.well-known/agent.json")
    def agent_card():
        return card

    @app.get("/")
    def root():
        return {"agent": agent_name, "card": "/.well-known/agent.json", "health": "/health",
                "note": "Day 3: Scout + Analyst live; Critic/Writer/Orchestrator land Day 4/5." if handler else "Day 1 stub — agent logic lands Day 3-5 (see ARCHITECTURE.md)."}

    def _unauthorized(task_id):
        return JSONResponse(status_code=401, content={"task_id": task_id, "state": "failed",
                "error": "Unauthorized: set AGENT_API_TOKEN in .env and send Authorization: Bearer <token>."})

    def _bad_request(task_id):
        return JSONResponse(status_code=400, content={"task_id": task_id, "state": "failed",
                "code": "bad_request",
                "error": "Invalid ticker or quarter; expected a ticker like GOOGL and a short quarter label."})

    def _failed(task_id, e):
        # Detail to logs, generic code/message to the caller.
        log.exception("agent %s task %s failed", agent_name, task_id)
        code, message = _public_error(e)
        return JSONResponse(status_code=500, content={"task_id": task_id,
                "state": "failed", "code": code, "error": message})

    def _unimplemented(task_id):
        return JSONResponse(status_code=501, content={"task_id": task_id, "state": "failed",
                "error": "Agent logic not yet implemented. See ARCHITECTURE.md Day 4-5."})

    if async_handler is not None:
        @app.post("/tasks/send")
        async def tasks_send_async(payload: dict, request: Request):
            task_id = str(uuid.uuid4())
            if not is_authorized(request.headers):
                return _unauthorized(task_id)
            ticker, quarter = _payload_ticker_quarter(payload)
            if (ticker is not None or quarter is not None) and \
                    not validate_ticker_quarter(ticker, quarter,
                                                allow_empty_ticker=ticker is None):
                return _bad_request(task_id)
            if rate_limit_fn is not None:
                try:
                    retry_after = rate_limit_fn(request, payload)
                    if inspect.isawaitable(retry_after):
                        retry_after = await retry_after
                except Exception:  # fail open, never block a run
                    retry_after = None
                if retry_after:
                    retry_after = max(1, int(retry_after))
                    msg = ("Too many briefing runs from your network "
                           "just now — wait a few minutes and try again. "
                           "Cached briefings still load instantly.")
                    return JSONResponse(
                        status_code=429,
                        content={"task_id": task_id, "state": "failed",
                                 "code": "rate_limited", "stage": "request",
                                 "retryable": True,
                                 "retry_after_s": retry_after,
                                 "error": msg, "message": msg},
                        headers={"Retry-After": str(retry_after)})
            try:
                result = await async_handler(payload)
            except Exception as e:
                return _failed(task_id, e)
            return {"task_id": task_id, "state": "completed", "result": result}
    else:
        @app.post("/tasks/send")
        def tasks_send(payload: dict, request: Request):
            task_id = str(uuid.uuid4())
            if not is_authorized(request.headers):
                return _unauthorized(task_id)
            ticker, quarter = _payload_ticker_quarter(payload)
            if (ticker is not None or quarter is not None) and \
                    not validate_ticker_quarter(ticker, quarter,
                                                allow_empty_ticker=ticker is None):
                return _bad_request(task_id)
            if handler is None:
                return _unimplemented(task_id)
            try:
                result = handler(payload)
            except Exception as e:
                return _failed(task_id, e)
            return {"task_id": task_id, "state": "completed", "result": result}
    return app

"""Orchestrator Worker — the Cloudflare twin of apps/orchestrator/main.py.

Same pipeline (Scout -> Analyst -> Critic gate -> Writer), but:
- Agent calls are async POSTs to the four agent Workers' public
  workers.dev URLs via mesh/worker_http (pyfetch in-Worker) —
  true agent-to-agent calls, not in-process function calls.
- The endpoint is async and CORS-enabled, so the Cloudflare
  Pages frontend can call it cross-origin from a browser.
- GET /tasks/stream?ticker=X is the live log: it runs the same
  pipeline with an on_event callback and streams one SSE data
  line per step (scout_started, scout_done, analyst_done,
  critic_attempt, writer_done), then a final briefing event
  with the full Briefing JSON, or an error event. POST
  /tasks/send stays exactly as it was, as the fallback.
  OPEN QUESTION, verified live not assumed: whether the Python
  Workers asgi adapter flushes each SSE chunk as it arrives or
  buffers the whole response. If it buffers, the log lines
  arrive all at once at the end — degraded, not broken — and
  the frontend renders them the same way, then the briefing.

Agent URLs default to the deployed Workers; override with
SCOUT_URL / ANALYST_URL / CRITIC_URL / WRITER_URL env vars
where the runtime surfaces them. Auth is off (no
AGENT_API_TOKEN set on the Workers), so no auth headers are
sent — auth_headers() returns {} without a token.
"""
import asyncio
import hashlib
import json
import re
import os
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import quote

from fastapi import Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from mesh.agent_app import create_app, validate_ticker_quarter
from mesh.auth import auth_headers
from mesh.filings import fetch_recent_filings_async
from mesh.filing_diff import filing_diff_cached
from mesh.insider_radar import insider_radar_cached
from mesh.earnings_quality import earnings_quality_cached
from mesh.balance_sheet import balance_sheet_cached
from mesh.cash_flow_anatomy import cash_flow_anatomy_cached
from mesh.margin_anatomy import margin_anatomy_cached
from mesh.per_share_anatomy import per_share_anatomy_cached
from mesh.filing_cadence import filing_cadence_cached
from mesh.capital_allocation import capital_allocation_cached
from mesh.material_events import material_events_cached
from mesh.tax_anatomy import tax_anatomy_cached
from mesh.ownership_atlas import ownership_atlas_cached
from mesh.lease_anatomy import lease_anatomy_cached
from mesh.history import history_for_ticker
from mesh.dividends import dividends_for_ticker
from mesh.shareholder_yield import shareholder_yield_for_ticker
from mesh.past_reactions import past_reactions_for_ticker
from mesh.calendar import calendar_for_month, calendar_for_week_of
from mesh.news_rss import news_for_ticker
from mesh.llm import deterministic_story
from mesh.orchestrator_async import error_event, run_briefing_async
from mesh.ownership import fetch_ownership_async
from mesh.run_cache import BriefingCache, InFlight, RateLimiter, cache_key, is_fresh
from mesh.schemas import BUILD, Analysis, EvidencePack
from mesh.writer import write_briefing
from mesh.worker_http import fetch_json, post_json

URLS = {
    "scout": os.environ.get("SCOUT_URL", "https://mesh-scout-proof.tejpreetsingh1988.workers.dev"),
    "analyst": os.environ.get("ANALYST_URL", "https://mesh-analyst-proof.tejpreetsingh1988.workers.dev"),
    "critic": os.environ.get("CRITIC_URL", "https://mesh-critic-proof.tejpreetsingh1988.workers.dev"),
    "writer": os.environ.get("WRITER_URL", "https://mesh-writer-proof.tejpreetsingh1988.workers.dev"),
}

AGENT_TIMEOUT_S = 300
# staging-2235: per-agent timeouts per attempt (was 300 for all).
# Scout fetches EDGAR (60s); Analyst/Critic are deterministic (30s).
AGENT_TIMEOUTS_S = {"scout": 60, "analyst": 30, "critic": 30}
# staging-2210 A2: writer phase global deadline + per-step
# budgets (mirror mesh/worker_ai.py; not vendored here).
WRITER_GLOBAL_DEADLINE_S = 120
WRITER_STEP_BUDGETS_S = {"story": 45, "kpi": 40, "fineprint": 30}

TRANSCRIPT_LOG_URL = os.environ.get(
    "TRANSCRIPT_LOG_URL",
    "https://mesh-transcript-log-proof.tejpreetsingh1988.workers.dev")

STREAM_LOG_URL = os.environ.get(
    "STREAM_LOG_URL",
    "https://mesh-stream-log-proof.tejpreetsingh1988.workers.dev")


async def _log_stream_event(run_id: str, seq: int, event: dict) -> None:
    """Batch 31: append one stream event to the run's event log.
    Best-effort — a failed POST never breaks the stream; it only
    means a later resume replays fewer steps. Queue-first
    (staging-2235): the client sees the event immediately; the
    D1 log POST follows with a 500ms cap so logging latency
    never stalls the stream."""
    try:
        await asyncio.wait_for(
            post_json(f"{STREAM_LOG_URL.rstrip('/')}/event", {
                "run_id": run_id, "seq": seq, "event": event,
            }, headers=auth_headers()),
            timeout=0.5)
    except Exception:
        pass


async def _save_checkpoint(run_id: str, ticker: str, quarter: str,
                           stage: str, **fields) -> None:
    """Batch 31: upsert the run's stage checkpoint. Awaited (unlike
    event logs) because the checkpoint is what a resume
    fast-forwards on — a stage is only 'done' once its output is
    stored. Failures are swallowed: the run continues, it is
    just not resumable past that stage."""
    body = {"run_id": run_id, "ticker": ticker, "quarter": quarter,
            "stage": stage}
    body.update(fields)
    try:
        await asyncio.wait_for(
            post_json(f"{STREAM_LOG_URL.rstrip('/')}/checkpoint", body,
                      headers=auth_headers()),
            timeout=5)
    except Exception:
        pass


async def _fetch_resume(run_id: str) -> dict | None:
    """Batch 31: GET a stored run + its events from the stream-log
    Worker. None on any failure (unknown run, log Worker down):
    the caller turns None into an unknown_run error event, and
    the frontend falls back to a fresh run — a missing log never
    breaks the stream path."""
    try:
        body = await asyncio.wait_for(
            fetch_json(f"{STREAM_LOG_URL.rstrip('/')}/resume?run_id={run_id}"),
            timeout=5)
        if isinstance(body, dict) and body.get("run"):
            return body
    except Exception:
        pass
    return None


async def _log_transcript(briefing: dict) -> None:
    """Phase 1 of the transcript archive (Batch 27): POST the
    Scout's excerpt to the transcript-log Worker after a briefing
    completes. Best-effort and never blocking — any failure is
    swallowed, and a briefing without a transcript (no excerpt
    or no URL) simply isn't logged. The log Worker dedupes on
    (ticker, quarter_end, source_url), so a Refresh re-run
    doesn't create a second row."""
    excerpt = (briefing or {}).get("transcript_excerpt") or ""
    url = (briefing or {}).get("transcript_url") or ""
    if not excerpt or not url:
        return
    try:
        await asyncio.wait_for(
            post_json(f"{TRANSCRIPT_LOG_URL.rstrip('/')}/log", {
                "ticker": briefing.get("ticker", ""),
                "quarter_label": briefing.get("quarter_label", ""),
                "quarter_end": briefing.get("quarter_end", ""),
                "source_url": url, "excerpt": excerpt,
                "source_type": "text",
            }, headers=auth_headers()),
            timeout=8)
    except Exception:
        pass



# --- Server cache + dedupe + rate limit (20261219c) ----------
# Completed briefings are cached by ticker+quarter (TTL mirrors
# the frontend localStorage freshness: latest 6h, explicit
# quarter 30d — mesh/run_cache.py), first in-isolate, then in
# the stream-log Worker's D1 briefing_cache table so hits
# survive isolate recycling. Concurrent identical requests join
# one shared pipeline run instead of starting duplicates. Fresh
# runs are rate-limited per IP (10 per rolling 10 min); cache
# hits and deduped joins never consume budget. Every layer
# fails open: a cache/limiter error never blocks a briefing.
_CACHE = BriefingCache()
_INFLIGHT = InFlight()
_LIMITER = RateLimiter()


def _client_ip(request) -> str:
    """Visitor IP for rate limiting: Cloudflare's header first,
    then X-Forwarded-For, then the ASGI peer. '' when unknown
    (local dev) — the limiter fails open on ''."""
    if request is None:
        return ""
    ip = (request.headers.get("cf-connecting-ip") or "").strip()
    if ip:
        return ip
    xff = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    if xff:
        return xff
    return request.client.host if request.client else ""


def _label_cached(briefing: dict, stored_at: float) -> dict:
    """Client copy of a cached briefing, labelled additive-only:
    cached=True + cached_at (ISO UTC). Existing fields and the
    stored copy are untouched."""
    out = dict(briefing)
    out["cached"] = True
    out["cached_at"] = datetime.fromtimestamp(
        stored_at, timezone.utc).isoformat()
    return out


async def _cache_lookup(ticker: str, quarter: str):
    """Labelled cached briefing for this request, or None.
    In-isolate first, then the stream-log D1 copy (2s cap);
    a D1 hit warms the isolate. Fail-open throughout."""
    try:
        hit = _CACHE.get(ticker, quarter)
        if hit is not None:
            return _label_cached(hit[0], hit[1])
    except Exception:
        pass
    try:
        body = await asyncio.wait_for(
            fetch_json(f"{STREAM_LOG_URL.rstrip('/')}/briefing-cache"
                       f"?key={quote(cache_key(ticker, quarter), safe='')}"),
            timeout=2)
        if (isinstance(body, dict)
                and isinstance(body.get("briefing"), dict)
                and is_fresh(body.get("stored_at"), quarter)):
            stored_at = float(body["stored_at"])
            client = _client_briefing(body["briefing"])
            _CACHE.put(ticker, quarter, client, now=stored_at)
            return _label_cached(client, stored_at)
    except Exception:
        pass
    return None


async def _cache_store(ticker: str, quarter: str, client_briefing: dict):
    """Store a completed briefing in-isolate + D1 (3s cap).
    Best-effort: a failed store only means the next identical
    request re-runs the pipeline."""
    stored_at = time.time()
    try:
        _CACHE.put(ticker, quarter, client_briefing, now=stored_at)
    except Exception:
        pass
    try:
        await asyncio.wait_for(
            post_json(f"{STREAM_LOG_URL.rstrip('/')}/briefing-cache", {
                "key": cache_key(ticker, quarter), "ticker": ticker,
                "quarter": quarter, "briefing": client_briefing,
                "stored_at": stored_at,
            }, headers=auth_headers()),
            timeout=3)
    except Exception:
        pass


class _SharedRun:
    """One in-flight pipeline run that duplicate requests join.
    Stream subscribers each get a queue; events broadcast to all
    of them and are kept for replay, so a joiner mid-run sees
    the steps already finished. POST joiners just await the
    task (waiters). The run is cancelled only when its last
    subscriber/waiter goes away — one client disconnecting no
    longer kills a run another client is watching."""

    def __init__(self, ticker: str, quarter: str):
        self.ticker = ticker
        self.quarter = quarter
        self.run_id = str(uuid.uuid4())
        self.queues = set()
        self.events = []
        self.waiters = 0
        self.task = None
        self.result = None      # client briefing dict on success
        self.error = None       # original exception on failure
        self.done = False
        self.seq = 0
        self.durations_ms = {}
        self.started_at = time.monotonic()

    async def broadcast(self, event: dict, log: bool = True):
        if isinstance(event.get("duration_ms"), (int, float)):
            self.durations_ms[str(event.get("event") or "stage")] = \
                int(event["duration_ms"])
        self.events.append(event)
        for q in list(self.queues):
            q.put_nowait(event)
        if log:
            self.seq += 1
            await _log_stream_event(self.run_id, self.seq, event)

    def maybe_cancel(self):
        if (not self.done and not self.queues and self.waiters == 0
                and self.task is not None and not self.task.done()):
            self.task.cancel()


async def _execute_shared(run: _SharedRun):
    """The pipeline for a shared run: same stages, checkpoints,
    event log and telemetry as a fresh stream run, broadcast to
    every subscriber. On success the briefing is cached before
    the terminal sentinel so an immediate repeat is a hit."""
    ticker, quarter = run.ticker, run.quarter

    async def _scout(t):
        pack = await _agent_call("scout", _scout_payload(t, quarter),
                                 timeout_s=AGENT_TIMEOUTS_S["scout"])
        await _save_checkpoint(run.run_id, ticker, quarter, "scout", pack=pack)
        return pack

    async def _analyst(pack):
        analysis = await _agent_call("analyst", {"evidence_pack": pack},
                                     timeout_s=AGENT_TIMEOUTS_S["analyst"])
        await _save_checkpoint(run.run_id, ticker, quarter, "analyst",
                               analysis=analysis)
        return analysis

    async def _critic(pack, analysis):
        critique = await _agent_call(
            "critic", {"evidence_pack": pack, "analysis": analysis},
            timeout_s=AGENT_TIMEOUTS_S["critic"])
        if critique.get("verdict") == "PASS":
            await _save_checkpoint(run.run_id, ticker, quarter, "critic",
                                   critique=critique, analysis=analysis)
        return critique

    async def _checkpoint_critic(analysis, critique, withheld_total, withheld):
        await _save_checkpoint(run.run_id, ticker, quarter, "critic",
                               critique=critique, analysis=analysis)

    try:
        await _save_checkpoint(run.run_id, ticker, quarter, "started")
        await run.broadcast({"event": "run_started", "run_id": run.run_id})

        async def _writer_steps_broadcast(pack, analysis, trace_id,
                                          on_event=None):
            # writer_step: broadcast-only, never D1-logged (A4).
            return await _writer_steps(
                pack, analysis, trace_id,
                on_event=lambda ev: run.broadcast(ev, log=False))

        briefing = await run_briefing_async(
            ticker,
            scout_fn=_scout,
            analyst_fn=_analyst,
            critic_fn=_critic,
            writer_steps_fn=_writer_steps_broadcast,
            on_event=run.broadcast,
            checkpoint_fn=_checkpoint_critic,
        )
        dumped = briefing.model_dump(mode="json")
        run.result = _client_briefing(dumped)
        await run.broadcast({"event": "briefing", "briefing": run.result})
        await _save_checkpoint(run.run_id, ticker, quarter, "done",
                               briefing=dumped)
        await _cache_store(ticker, quarter, run.result)
        await _log_transcript(dumped)
        run.durations_ms["total"] = int(
            (time.monotonic() - run.started_at) * 1000)
        await _emit_telemetry(run.run_id, ticker, "done",
                              durations_ms=run.durations_ms,
                              withheld_count=dumped.get("withheld_count"),
                              story_model=dumped.get("story_model"))
    except Exception as e:
        run.error = e
        ev = error_event(e)
        await run.broadcast(ev)
        run.durations_ms["total"] = int(
            (time.monotonic() - run.started_at) * 1000)
        await _emit_telemetry(run.run_id, ticker, "error",
                              durations_ms=run.durations_ms,
                              error_code=ev.get("code"))
    finally:
        run.done = True
        _INFLIGHT.finish(ticker, quarter, run)
        for q in list(run.queues):
            q.put_nowait(None)


def _start_or_join(ticker: str, quarter: str, ip: str = ""):
    """(run, started): join the in-flight run for this request
    when one exists, else register + launch a new shared run
    and record it against the caller's rate budget. Synchronous
    on purpose — no await between the registry check and the
    registration, so two racing requests cannot both start."""
    existing = _INFLIGHT.join(ticker, quarter)
    if existing is not None:
        return existing, False
    run = _SharedRun(ticker, quarter)
    owner = _INFLIGHT.start(ticker, quarter, run)
    if owner is not run:
        return owner, False
    if ip:
        _LIMITER.record(ip)
    run.task = asyncio.create_task(_execute_shared(run))
    return run, True


async def _await_shared(run: _SharedRun) -> dict:
    """POST-path join: wait for the shared run's briefing,
    re-raising its original exception so the agent_app error
    taxonomy is unchanged. Shielded so this caller's disconnect
    does not cancel a run others are watching."""
    run.waiters += 1
    try:
        await asyncio.shield(run.task)
    finally:
        run.waiters -= 1
        run.maybe_cancel()
    if run.error is not None:
        raise run.error
    return run.result


async def _post_rate_limit(request, payload):
    """rate_limit_fn for POST /tasks/send: retry_after_s when
    this IP is over budget for a FRESH run, else None. Cache
    hits and deduped joins are free; a fresh run records its
    slot here (the handler then starts it)."""
    ticker = payload.get("ticker") or payload.get("params", {}).get("ticker")
    quarter = payload.get("quarter") or payload.get("params", {}).get("quarter", "")
    if not ticker or not isinstance(ticker, str):
        return None
    ticker = ticker.strip().upper()
    quarter = quarter.strip() if isinstance(quarter, str) else ""
    if await _cache_lookup(ticker, quarter) is not None:
        return None
    if _INFLIGHT.join(ticker, quarter) is not None:
        return None
    ip = _client_ip(request)
    retry = _LIMITER.retry_after(ip)
    if retry is not None:
        return retry
    _LIMITER.record(ip)
    return None


def _shared_stream_response(run: _SharedRun) -> StreamingResponse:
    """SSE response subscribed to a shared run: replay the
    events already broadcast, then live ones, heartbeat on
    silence. Snapshot + subscribe is one synchronous block, so
    no event is missed or duplicated between replay and live."""
    queue: asyncio.Queue = asyncio.Queue()
    snapshot = list(run.events)
    already_done = run.done
    run.queues.add(queue)

    async def _generate():
        try:
            for ev in snapshot:
                yield f"data: {json.dumps(ev)}\n\n"
            if already_done:
                return
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15)
                except asyncio.TimeoutError:
                    yield ": heartbeat\n\n"
                    continue
                if item is None:
                    break
                yield f"data: {json.dumps(item)}\n\n"
        finally:
            run.queues.discard(queue)
            run.maybe_cancel()

    return StreamingResponse(_generate(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache",
                                      "X-Accel-Buffering": "no"})


async def _stream_fresh(ticker: str, quarter: str, request):
    """Fresh (non-resume) stream request: cache hit, deduped
    join, rate limit, or a new shared run — in that order, so a
    limited IP still gets cached/deduped briefings instantly."""
    cached = await _cache_lookup(ticker, quarter)
    if cached is not None:
        run_id = str(uuid.uuid4())
        stored = {k: v for k, v in cached.items()
                  if k not in ("cached", "cached_at")}
        await _save_checkpoint(run_id, ticker, quarter, "done",
                               briefing=stored)

        async def _gen_cached():
            yield ("data: " + json.dumps(
                {"event": "cache_hit", "ticker": ticker,
                 "cached_at": cached.get("cached_at")}) + "\n\n")
            yield ("data: " + json.dumps(
                {"event": "briefing", "briefing": cached}) + "\n\n")
        return StreamingResponse(_gen_cached(),
                                 media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache",
                                          "X-Accel-Buffering": "no"})
    existing = _INFLIGHT.join(ticker, quarter)
    if existing is not None:
        return _shared_stream_response(existing)
    ip = _client_ip(request)
    retry = _LIMITER.retry_after(ip)
    if retry is not None:
        msg = ("Too many briefing runs from your network just now "
               "— wait a few minutes and try again. Cached "
               "briefings still load instantly.")
        return JSONResponse(
            status_code=429,
            content={"event": "error", "code": "rate_limited",
                     "stage": "request", "retryable": True,
                     "retry_after_s": retry,
                     "error": msg, "message": msg},
            headers={"Retry-After": str(retry)})
    run, _started = _start_or_join(ticker, quarter, ip=ip)
    return _shared_stream_response(run)


def _story_model_class(model) -> str:
    """Coarse class only for telemetry — never the raw model id
    string a provider returned."""
    m = str(model or "").lower()
    if not m:
        return "none"
    if "deterministic" in m:
        return "deterministic"
    if "workers-ai" in m or "workers ai" in m or "@cf/" in m:
        return "workers_ai"
    if "openrouter" in m or "/" in m:
        return "openrouter"
    return "other"


async def _emit_telemetry(run_id: str, ticker: str, stage: str, *,
                          durations_ms: dict | None = None,
                          withheld_count=None, story_model=None,
                          error_code=None) -> None:
    """P1-7 run telemetry: one fail-open row per finished run
    (done/error) in the stream-log Worker's run_telemetry
    table. Whitelisted fields only — ticker, stage, stage
    durations, withheld count, story model CLASS, error code,
    build. No IP, no query text, no briefing content. A failed
    or slow POST (2s cap) never affects the run."""
    body = {"run_id": run_id, "ticker": (ticker or "")[:12],
            "stage": stage, "build": BUILD}
    if durations_ms:
        body["durations_ms"] = {str(k)[:32]: int(v) for k, v in
                                durations_ms.items()
                                if isinstance(v, (int, float))}
    if withheld_count is not None:
        try:
            body["withheld_count"] = int(withheld_count)
        except (TypeError, ValueError):
            pass
    if story_model is not None:
        body["story_model_class"] = _story_model_class(story_model)
    if error_code:
        body["error_code"] = str(error_code)[:64]
    try:
        await asyncio.wait_for(
            post_json(f"{STREAM_LOG_URL.rstrip('/')}/telemetry", body,
                      headers=auth_headers()),
            timeout=2)
    except Exception:
        pass


def _client_briefing(briefing):
    """Client-bound copy of a briefing dict (builder3): strip
    kpi_debug (internal extraction diagnostics — settled_on,
    errors, fetched_chars; the frontend tolerates its absence)
    and cap transcript_excerpt at 4000 chars. The full dict is
    untouched: the D1 done-checkpoint and transcript log keep
    the complete record; only what ships to the browser is
    trimmed."""
    if not isinstance(briefing, dict):
        return briefing
    out = dict(briefing)
    out.pop("kpi_debug", None)
    excerpt = out.get("transcript_excerpt")
    if isinstance(excerpt, str) and len(excerpt) > 4000:
        out["transcript_excerpt"] = excerpt[:4000]
    return out


async def _agent_call(agent: str, payload: dict, timeout_s: float = AGENT_TIMEOUT_S) -> dict:
    body = await asyncio.wait_for(
        post_json(f"{URLS[agent].rstrip('/')}/tasks/send", payload, headers=auth_headers()),
        timeout=timeout_s)
    if body.get("state") != "completed":
        raise RuntimeError(f"{agent} task failed: {body}")
    return body["result"]


async def _writer_steps(pack, analysis, trace_id, on_event=None):
    """Batch 42: the Writer's three steps as three SEQUENTIAL
    invocations of the Writer Worker, one per mode, one after
    the other — story, then KPI, then fine print. Batch 34 ran
    them in parallel (asyncio.gather) so each got its own
    2,000ms CPU budget, and a single invocation kept dying at
    exactly 2,010ms CPU on GOOGL. But the parallel calls proved
    worse in practice: the KPI leg works alone (12 items, live,
    Batch 41) yet returns empty in full runs, and the dashboard
    shows the Writer hitting the CPU limit in clusters
    ("Worker exceeded CPU time limit", 503, plus cascade resets
    of sibling requests) at the same minutes the parallel mode
    calls fire — three simultaneous Python isolates paying
    cold-start/import CPU at once, plus three concurrent
    Workers AI calls on one free-tier account and a doubled
    SEC fetch burst (the 99.1 fetched twice). Sequential calls
    warm one isolate and reuse it, and the three steps no
    longer contend for the model or for SEC. Cost: wall-clock
    is the sum (~40s story + ~64s KPI + ~21s fine print,
    inside the 300s agent timeout and the ~300s stream limit).
    The story call raises on failure — a briefing needs a
    story; the KPI and fine-print calls fall back to their
    hiding results (the section hides). The KPI call is retried
    once when it returns empty on exhaustion (Batch 43) —
    Workers AI's 60s timeout on this prompt is load variance,
    and a second attempt gets a fresh queue position. Returns
    (story_result, kpi_result, fine_print_result) for
    run_briefing_async to assemble into the Briefing."""
    deadline = time.monotonic() + WRITER_GLOBAL_DEADLINE_S

    async def _emit_step(mode, state, duration_ms=None, reason=None):
        # A4 writer_step events. The stream path passes a
        # queue-only emitter (no D1 log), so these are live
        # progress only and never enter resume replay.
        # staging-2235: state is truthful — done|failed|timeout|
        # skipped, with a reason on non-done terminal states.
        if on_event is None:
            return
        ev = {"event": "writer_step", "step": mode, "state": state}
        if duration_ms is not None:
            ev["duration_ms"] = duration_ms
        if reason:
            ev["reason"] = reason
        try:
            r = on_event(ev)
            if asyncio.iscoroutine(r):
                await r
        except Exception:
            pass

    def _story_fallback(reason):
        # staging-2235: a story transport failure must not kill a
        # Critic-PASSed run — deterministic story, labelled.
        pack_obj = EvidencePack.model_validate(pack)
        analysis_obj = Analysis.model_validate(analysis)
        return {"story": deterministic_story(pack_obj, analysis_obj),
                "model": f"deterministic (fallback: {reason})",
                "tokens_in": None, "tokens_out": None, "latency_s": None}

    async def _step(mode, key, fallback=None):
        # Per-step budget + 5s transport grace, hard-capped by
        # the 120s global writer deadline (A2).
        remaining = deadline - time.monotonic()
        if remaining < 5:
            await _emit_step(mode, "skipped", 0,
                             reason="writer deadline nearly exhausted "
                                    f"({remaining:.1f}s left)")
            if fallback is not None:
                return fallback
            return _story_fallback("story step skipped, deadline")
        timeout_s = max(1.0, min(WRITER_STEP_BUDGETS_S[mode] + 5, remaining))
        await _emit_step(mode, "started")
        t0 = time.monotonic()
        try:
            res = await _agent_call("writer", {"mode": mode, "evidence_pack": pack,
                                               "analysis": analysis, "trace_id": trace_id},
                                    timeout_s=timeout_s)
            await _emit_step(mode, "done", int((time.monotonic() - t0) * 1000))
            return res[key]
        except Exception as e:
            state = ("timeout" if isinstance(e, (TimeoutError, asyncio.TimeoutError))
                     else "failed")
            await _emit_step(mode, state, int((time.monotonic() - t0) * 1000),
                             reason=f"{type(e).__name__}: {e}"[:200])
            if fallback is not None:
                return fallback
            return _story_fallback(f"story step {state}")
    story = await _step("story", "story_result")
    if on_event is not None:
        # Second publish-after-Critic update: story landed,
        # KPI + fine print still pending. Queue-only (live).
        try:
            partial = write_briefing(
                EvidencePack.model_validate(pack),
                Analysis.model_validate(analysis), trace_id,
                story_result=story,
                kpi_result={"items": [], "diagram": None, "source_url": ""},
                fine_print_result={"items": [], "source_urls": []})
            pdata = partial.model_dump(mode="json")
            pdata["partial"] = True
            pdata["pending"] = ["kpi", "fineprint"]
            r = on_event({"event": "briefing_update", "partial": True,
                          "pending": ["kpi", "fineprint"],
                          "briefing": _client_briefing(pdata)})
            if asyncio.iscoroutine(r):
                await r
        except Exception:
            pass
    kpi = await _step("kpi", "kpi_result", {"items": [], "diagram": None, "source_url": ""})
    if not kpi.get("items"):
        # Batch 43: retry the KPI call ONCE on exhaustion. The
        # direct call proved Workers AI answers this prompt in
        # ~34s when the queue is quiet and times out at 60s when
        # it is busy (same prompt, same window, 08:35 vs 09:57
        # MST) — a second attempt gets a fresh queue position,
        # and the gateway/OpenRouter legs are rate-limited for
        # hours, so there is no other safety net. Retry only
        # when no model ever replied (settled_on "exhausted")
        # or the mode call itself failed (no debug at all) — a
        # clean empty settle means two models agreed the release
        # has no operating KPIs, and retrying that is waste.
        # Cost: up to ~65s extra on the Writer phase when the
        # first attempt fails (phase ~230s, run ~245s, inside
        # the 300s stream gap limit).
        dbg = kpi.get("debug") or {}
        # Retry only with KPI budget + fine-print reserve left
        # (40+30s, staging-2235) so fine print is never starved.
        if (dbg.get("settled_on") in (None, "exhausted")
                and deadline - time.monotonic()
                >= WRITER_STEP_BUDGETS_S["kpi"] + WRITER_STEP_BUDGETS_S["fineprint"]):
            retry = await _step("kpi", "kpi_result", {"items": [], "diagram": None, "source_url": ""})
            if retry.get("items") or retry.get("debug"):
                kpi = retry
    fp = await _step("fineprint", "fine_print_result", {"items": [], "source_urls": []})
    return story, kpi, fp


def _scout_payload(ticker: str, quarter: str = "") -> dict:
    """Scout agent payload. A requested quarter ("Q2 2026", or a
    fiscal label like "quarter ended 2026-07-26") rides
    along; empty means the most recent reported quarter."""
    payload = {"ticker": ticker}
    if quarter:
        payload["quarter"] = quarter
    return payload


async def _handler(payload: dict) -> dict:
    """POST /tasks/send: cache hit, deduped join, or a new
    shared run (20261219c). Rate limiting for fresh runs happens
    in _post_rate_limit via create_app's rate_limit_fn, before
    this handler; telemetry/checkpoints/cache-store happen once
    inside _execute_shared, whichever entry point started it."""
    ticker = payload.get("ticker") or payload.get("params", {}).get("ticker")
    quarter = payload.get("quarter") or payload.get("params", {}).get("quarter", "")
    if not ticker:
        raise ValueError("Orchestrator task needs a ticker, e.g. {\"ticker\": \"GOOGL\"}")
    ticker = str(ticker).strip().upper()
    quarter = quarter.strip() if isinstance(quarter, str) else ""
    cached = await _cache_lookup(ticker, quarter)
    if cached is not None:
        return cached
    run, _started = _start_or_join(ticker, quarter)
    return await _await_shared(run)


async def _deep_health() -> dict:
    """GET /health?deep=1: aggregate the five agent builds.
    Best-effort, 3s per agent, concurrent; never breaks plain
    /health (agent_app swallows deep failures too)."""
    async def _one(name, url):
        try:
            body = await asyncio.wait_for(
                fetch_json(f"{url.rstrip('/')}/health"), timeout=3)
            return name, (body or {}).get("build")
        except Exception:
            return name, None
    pairs = await asyncio.gather(
        *[_one(n, u) for n, u in URLS.items()])
    agents = dict(pairs)
    agents["orchestrator"] = BUILD
    builds = set(agents.values())
    return {"agents": agents,
            "builds_match": len(builds) == 1 and None not in builds}


app = create_app("orchestrator", async_handler=_handler, cors=True,
                 deep_health_fn=_deep_health,
                 rate_limit_fn=_post_rate_limit)


def _is_degraded(data) -> bool:
    """True when a data-endpoint payload is an error/empty
    degrade rather than a real result (builder3): such payloads
    must not sit in shared caches for the full TTL, or a
    transient upstream failure hides a card for 15-60 min.
    Generic over the endpoint shapes: a truthy top-level error,
    a null payload (shareholder-yield), an empty core list
    (filings/rows/news/series), ownership with both cards null,
    or a calendar whose every day failed."""
    if not isinstance(data, dict):
        return True
    if data.get("error"):
        return True
    for key in ("filings", "rows", "news", "series"):
        if key in data and not data[key]:
            return True
    if "insiders" in data and "funds" in data:
        if data["insiders"] is None and data["funds"] is None:
            return True
    days = data.get("days")
    if isinstance(days, list) and days and all(
            isinstance(d, dict) and d.get("error") for d in days):
        return True
    return False


def _cached(data, max_age_s: int, request: Request | None = None):
    """Cache-Control for public GET data endpoints (staging-2235):
    shared-cache friendly with stale-while-revalidate. Degraded
    payloads (builder3) get max-age=30 instead of the long TTL
    so a transient failure retries soon; normal payloads keep
    the caller's TTL unchanged.

    P2-13: strong ETag over the canonical JSON body; a matching
    If-None-Match gets a bodyless 304 (same Cache-Control/ETag),
    so a revalidating browser/CDN skips the payload. HEAD
    (explicit route, FastAPI GET does not imply it) returns
    the same headers with no body."""
    if _is_degraded(data):
        max_age_s = min(max_age_s, 30)
    cache_control = (f"public, max-age={max_age_s}, "
                     f"stale-while-revalidate={max_age_s}")
    try:
        canonical = json.dumps(data, sort_keys=True, separators=(",", ":"),
                               default=str).encode("utf-8")
    except (TypeError, ValueError):
        canonical = b""
    etag = '"' + hashlib.sha256(canonical).hexdigest()[:32] + '"'
    if request is not None:
        inm = request.headers.get("if-none-match") or ""
        candidates = [c.strip().removeprefix("W/") for c in inm.split(",")]
        if etag in candidates or "*" in candidates:
            return Response(status_code=304, headers={
                "Cache-Control": cache_control, "ETag": etag})
        if request.method == "HEAD":
            # Bodyless, with the GET body's length/type (P2-13).
            rendered = json.dumps(data, ensure_ascii=False,
                                  separators=(",", ":"),
                                  default=str).encode("utf-8")
            return Response(status_code=200, headers={
                "Cache-Control": cache_control, "ETag": etag,
                "Content-Type": "application/json",
                "Content-Length": str(len(rendered))})
    return JSONResponse(content=data, headers={
        "Cache-Control": cache_control, "ETag": etag})


@app.api_route("/ownership", methods=["GET", "HEAD"])
async def ownership(ticker: str = "", request: Request = None):
    """Company-level trading activity (Batch 24): Nasdaq insider
    trades + institutional holdings, fetched Worker-side because
    Nasdaq sends no CORS headers for browser fetches. Each card
    is null on failure so the frontend hides it. Veridion
    politician disclosures are NOT fetched here — the browser
    fetches those directly (the www host allows CORS, so the
    request counts against the visitor's own IP, not the
    Worker's shared egress IPs, against the free 60/hour tier).
    No auth: the data is public, and the ticker is strictly
    validated inside fetch_ownership_async."""
    try:
        return _cached(await fetch_ownership_async(ticker), 900, request)
    except ValueError as e:
        return JSONResponse(status_code=400, content={"error": str(e)})


@app.api_route("/filings", methods=["GET", "HEAD"])
async def filings(ticker: str = "", request: Request = None):
    """Recent filings card (Feature 12): newest 1x 10-K, 3x 10-Q,
    5x 8-K from the SEC submissions feed — metadata + links only,
    computed in mesh/filings.py. A failed fetch returns an error
    payload and the frontend hides the card."""
    return _cached(await fetch_recent_filings_async(ticker), 900, request)


@app.api_route("/filing-diff", methods=["GET", "HEAD"])
async def filing_diff(ticker: str = "", request: Request = None):
    """Filing Diff: latest 10-Q/10-K/20-F vs the prior filing of
    the same form, computed deterministically in
    mesh/filing_diff.py from the two primary SEC documents.
    Successful comparisons cache for six hours; unavailable states
    cache briefly; upstream errors carry a top-level error so the
    shared cache helper shortens them to 30 seconds.  HEAD does
    not trigger SEC work.  Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=21600, stale-while-revalidate=21600",
            "Content-Type": "application/json",
        })
    try:
        data = await filing_diff_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 21600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/insider-radar", methods=["GET", "HEAD"])
async def insider_radar(ticker: str = "", request: Request = None):
    """Insider & Filing Radar: SEC Form 4 open-market buys/sells
    (codes P/S only in headline totals; grants/exercises/tax
    withholding categorised separately) plus a decoded material-
    filing timeline, computed deterministically in
    mesh/insider_radar.py from EDGAR submissions + raw Form 4 XML.
    Successful scans cache for one hour; unavailable states cache
    briefly; upstream errors carry a top-level error so the shared
    cache helper shortens them to 30 seconds.  HEAD does not
    trigger SEC work.  Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await insider_radar_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/earnings-quality", methods=["GET", "HEAD"])
async def earnings_quality(ticker: str = "", request: Request = None):
    """Earnings Quality X-Ray: 12 quarters of SEC XBRL facts —
    net income vs operating/free cash flow, accrual gap, SBC and
    capex intensity, capital return vs FCF, net debt, dilution —
    computed deterministically in mesh/earnings_quality.py. Every
    metric cell links to its SEC filing; missing concepts stay
    missing. Successful scans cache for one hour; unavailable
    states cache briefly; upstream errors carry a top-level error
    so the shared cache helper shortens them to 30 seconds. HEAD
    does not trigger SEC work. Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await earnings_quality_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/balance-sheet", methods=["GET", "HEAD"])
async def balance_sheet(ticker: str = "", request: Request = None):
    """Balance Sheet X-Ray: 12 quarters of SEC XBRL balance-sheet
    facts — liquidity ratios, working capital, net debt against
    trailing operating cash flow and an operating-income-plus-
    depreciation proxy, interest coverage, cash conversion cycle,
    asset mix, goodwill burden — computed deterministically in
    mesh/balance_sheet.py. Every metric cell links to its SEC
    filing; missing concepts stay missing. Successful scans cache
    for one hour; unavailable states cache briefly; upstream
    errors carry a top-level error so the shared cache helper
    shortens them to 30 seconds. HEAD does not trigger SEC work.
    Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await balance_sheet_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/cash-flow-anatomy", methods=["GET", "HEAD"])
async def cash_flow_anatomy(ticker: str = "", request: Request = None):
    """Cash Flow Anatomy — sources & uses: 12 quarters of SEC XBRL
    cash-flow facts anchored on operating cash flow — the three
    sections reconciled against the reported net change in cash
    with the residual disclosed, free cash flow, allocation of
    operating cash flow, capital return vs FCF, net debt issuance
    and securities net flow — computed deterministically in
    mesh/cash_flow_anatomy.py. Every metric cell links to its SEC
    filing; missing concepts stay missing. Successful scans cache
    for one hour; unavailable states cache briefly; upstream
    errors carry a top-level error so the shared cache helper
    shortens them to 30 seconds. HEAD does not trigger SEC work.
    Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await cash_flow_anatomy_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/margin-anatomy", methods=["GET", "HEAD"])
async def margin_anatomy(ticker: str = "", request: Request = None):
    """Margin & Operating Leverage Anatomy: 12 quarters of SEC XBRL
    income-statement facts anchored on revenue — gross, operating
    and net margin, R&D and SG&A intensity, opex ratio, revenue
    growth, operating leverage, incremental operating margin and
    effective tax rate — computed deterministically in
    mesh/margin_anatomy.py. Every metric cell links to its SEC
    filing; missing concepts stay missing. Successful scans cache
    for one hour; unavailable states cache briefly; upstream
    errors carry a top-level error so the shared cache helper
    shortens them to 30 seconds. HEAD does not trigger SEC work.
    Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await margin_anatomy_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/per-share", methods=["GET", "HEAD"])
async def per_share(ticker: str = "", request: Request = None):
    """Per-Share & Dilution Anatomy: 12 quarters of SEC XBRL
    per-share facts anchored on diluted weighted shares —
    diluted/basic EPS,
    weighted-average share count and its change, dilution gap,
    revenue/OCF/FCF/SBC per diluted share, book value per share
    where equity and shares outstanding align, dividends
    declared per share — computed deterministically in
    mesh/per_share_anatomy.py. Q4 EPS/shares are derived from
    filed full-year and nine-month figures (marked derived).
    Every metric cell links to its SEC filing; missing concepts
    stay missing. Successful scans cache for one hour;
    unavailable states cache briefly; upstream errors carry a
    top-level error so the shared cache helper shortens them to
    30 seconds. HEAD does not trigger SEC work. Only an invalid
    ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await per_share_anatomy_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/filing-cadence", methods=["GET", "HEAD"])
async def filing_cadence(ticker: str = "", request: Request = None):
    """Disclosure & Filing Cadence Tracker: SEC submissions-feed
    metadata only — periodic-report lag (period end to filed)
    for the last ~12 10-Q/10-K reports with median and trend vs
    the company's own history, Item 2.02 earnings-release gaps,
    8-K item mix trailing 12 months, amendments, NT late-filing
    notices, Item 4.02 non-reliance flags, days since the last
    filing, and filing frequency by form group — computed
    deterministically in mesh/filing_cadence.py. Foreign 6-K/
    20-F filers get a labelled foreign view, never fake
    quarterly lags. Every row links to its SEC filing.
    Successful scans cache for one hour; unavailable states
    cache briefly; upstream errors carry a top-level error so
    the shared cache helper shortens them to 30 seconds. HEAD
    does not trigger SEC work. Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await filing_cadence_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/capital-allocation", methods=["GET", "HEAD"])
async def capital_allocation(ticker: str = "", request: Request = None):
    """Capital Allocation Anatomy: 12 quarters of SEC XBRL facts
    anchored on operating cash flow — cash deployment (capex +
    acquisitions + buybacks + dividends paid) and its mix, each
    use as a percent of OCF, R&D as expensed reinvestment (never
    double-counted into deployment), reinvestment ratio,
    shareholder return against free cash flow, net debt flow —
    computed deterministically in mesh/capital_allocation.py.
    Every metric cell links to its SEC filing; missing concepts
    stay missing. Successful scans cache for one hour;
    unavailable states cache briefly; upstream errors carry a
    top-level error so the shared cache helper shortens them to
    30 seconds. HEAD does not trigger SEC work. Only an invalid
    ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await capital_allocation_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/material-events", methods=["GET", "HEAD"])
async def material_events(ticker: str = "", request: Request = None):
    """Material Events Atlas: trailing-three-year SEC Form 8-K /
    8-K/A history from the submissions feed (bounded archive
    blocks fetched only when needed to reach three years),
    decoded into a plain-English category taxonomy with
    per-category counts and recency, spotlights, earnings-release
    cadence, and deterministic flag questions — computed in
    mesh/material_events.py. Exhibits-only filings counted
    separately; foreign 6-K filers get a labelled uncategorised
    list, never invented categories; any truncation of the
    requested window is disclosed in the payload. Every event
    links to its SEC document and filing index. Successful scans
    cache for one hour; unavailable states cache briefly;
    upstream errors carry a top-level error so the shared cache
    helper shortens them to 30 seconds. HEAD does not trigger
    SEC work. Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await material_events_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/tax-anatomy", methods=["GET", "HEAD"])
async def tax_anatomy(ticker: str = "", request: Request = None):
    """Tax Anatomy: 12 quarters of SEC XBRL facts anchored on
    pre-tax income — effective vs cash tax rate (shown only on
    positive pre-tax income), cash-vs-expense gap, current/
    deferred mix, net deferred position, unrecognized tax
    benefits, valuation allowance, taxes payable — computed
    deterministically in mesh/tax_anatomy.py. Every metric cell
    links to its SEC filing; missing concepts stay missing.
    Successful scans cache for one hour; unavailable states
    cache briefly; upstream errors carry a top-level error so
    the shared cache helper shortens them to 30 seconds. HEAD
    does not trigger SEC work. Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await tax_anatomy_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/ownership-atlas", methods=["GET", "HEAD"])
async def ownership_atlas(ticker: str = "", request: Request = None):
    """Ownership & Control Atlas: trailing-three-year SEC
    ownership and proxy filings (SC 13D/13D/A activist-intent,
    SC 13G/13G/A passive, DEF 14A, DEFA14A, DEF 14C, PRE 14A)
    from the submissions feed, bounded archive blocks fetched
    only when needed — computed in mesh/ownership_atlas.py.
    Filing counts only: holder names and percentages inside
    documents are not parsed, so no holder leaderboard is
    claimed; Forms 3/4/5 counted as context only. Foreign
    6-K/20-F issuers labelled; truncation disclosed. Every
    filing links to its SEC document and index. Successful
    scans cache for one hour; unavailable states cache
    briefly; upstream errors carry a top-level error so the
    shared cache helper shortens them to 30 seconds. HEAD
    does not trigger SEC work. Only an invalid ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await ownership_atlas_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)

@app.api_route("/lease-anatomy", methods=["GET", "HEAD"])
async def lease_anatomy(ticker: str = "", request: Request = None):
    """Lease & Commitments Anatomy: 12 quarters of SEC XBRL facts
    anchored on total-assets period ends — operating vs finance
    lease liability (tagged total wins, otherwise current plus
    noncurrent, derived current disclosed), current share,
    liability % of assets, right-of-use assets, lease cost, known
    cash lease payments, new leases signed, discount rates —
    computed deterministically in mesh/lease_anatomy.py. A class
    the filer does not tag is never assumed zero; totals are
    labelled tagged. Every metric cell links to its SEC filing.
    Successful scans cache for one hour; unavailable states cache
    briefly; HEAD does not trigger SEC work. Only an invalid
    ticker is a 400."""
    if request is not None and request.method == "HEAD":
        return Response(status_code=200, headers={
            "Cache-Control": "public, max-age=3600, stale-while-revalidate=3600",
            "Content-Type": "application/json",
        })
    try:
        data = await lease_anatomy_cached(ticker)
    except ValueError as e:
        return JSONResponse(status_code=400, content={
            "status": "error",
            "error": str(e),
            "reason": {"code": "invalid_ticker", "message": str(e),
                       "retryable": False},
        })
    ttl = 3600 if data.get("status") == "ok" else 900
    return _cached(data, ttl, request)


@app.api_route("/history", methods=["GET", "HEAD"])
async def history(ticker: str = "", metric: str = "total_revenue", request: Request = None):
    """Long-history charts (Batch 26): up to 40 quarters of one
    XBRL series + total-return vs-chart data, computed in
    mesh/history.py. Data failures degrade to empty/null parts
    in the payload; only a bad ticker or metric is a 400."""
    try:
        return _cached(await history_for_ticker(ticker, metric), 3600, request)
    except ValueError as e:
        return JSONResponse(status_code=400, content={"error": str(e)})


@app.api_route("/dividends", methods=["GET", "HEAD"])
async def dividends(ticker: str = "", request: Request = None):
    """Dividend card data (Feature 14): last 4 Cash dividends +
    trailing yield, computed in mesh/dividends.py. A failed fetch
    degrades to empty rows (the frontend hides the card); only a
    bad ticker is a 400."""
    try:
        return _cached(await dividends_for_ticker(ticker), 900, request)
    except ValueError as e:
        return JSONResponse(status_code=400, content={"error": str(e)})


@app.api_route("/shareholder-yield", methods=["GET", "HEAD"])
async def shareholder_yield(ticker: str = "", request: Request = None):
    """Shareholder yield (Feature 15): (trailing buybacks +
    trailing dividends) / market cap, computed in
    mesh/shareholder_yield.py. A missing input degrades to null
    (the frontend hides the card); only a bad ticker is a 400."""
    try:
        return _cached(await shareholder_yield_for_ticker(ticker), 900, request)
    except ValueError as e:
        return JSONResponse(status_code=400, content={"error": str(e)})


@app.api_route("/past-reactions", methods=["GET", "HEAD"])
async def past_reactions(ticker: str = "", request: Request = None):
    """Past earnings reactions (Feature 20): last 4 earnings
    moves, computed in mesh/past_reactions.py. A quarter whose
    earnings 8-K cannot be identified is omitted, never
    approximated; fewer than 2 rows hides the card. Only a bad
    ticker is a 400."""
    try:
        return _cached(await past_reactions_for_ticker(ticker), 900, request)
    except ValueError as e:
        return JSONResponse(status_code=400, content={"error": str(e)})


@app.api_route("/calendar", methods=["GET", "HEAD"])
async def calendar(month: str = "", week: str = "", request: Request = None):
    """Earnings calendar (Feature 11, Batch 66/67): `?week=YYYY-MM-DD`
    returns the Monday–Sunday week containing that date (the
    week view); `?month=YYYY-MM` returns that month (the month
    grid); no params returns the current month. The frontend
    filters to directory tickers; a failed day carries error:
    true and the grid marks it unavailable. An unparseable
    param falls back to the current month, never an error."""
    import re
    from datetime import date as _date
    today = _date.today()
    w = (week or "").strip()
    if w:
        try:
            y, mo, d = (int(x) for x in w.split("-"))
            return _cached(await calendar_for_week_of(_date(y, mo, d)), 300, request)
        except (ValueError, TypeError):
            pass
    m = re.fullmatch(r"(\d{4})-(\d{2})", (month or "").strip())
    if m and 1 <= int(m.group(2)) <= 12:
        return _cached(await calendar_for_month(int(m.group(1)), int(m.group(2))), 300, request)
    return _cached(await calendar_for_month(today.year, today.month), 300, request)


@app.api_route("/news", methods=["GET", "HEAD"])
async def news(ticker: str = "", request: Request = None):
    """News around earnings (Feature 24): headlines ±7 days
    around the briefing's report date, computed in
    mesh/news_rss.py from Google News RSS. A missing report
    date, a failed feed, or nothing in the window degrades to
    an empty list (the frontend hides the card); only a bad
    ticker is a 400."""
    try:
        return _cached(await news_for_ticker(ticker), 1800, request)
    except ValueError as e:
        return JSONResponse(status_code=400, content={"error": str(e)})


@app.get("/tasks/stream")
async def tasks_stream(ticker: str = "", quarter: str = "", resume_run_id: str = "",
                       request: Request = None):
    """SSE live log for one briefing. Same pipeline as POST
    /tasks/send, but each step is streamed as it happens so the
    frontend can show progress instead of a spinner. The queue
    decouples the pipeline task from the response generator:
    the pipeline pushes events, the generator yields them as
    `data: {...}` lines, and a None sentinel ends the stream
    after the final briefing (or error) event. A missing ticker
    is an error event, not a 400, so the frontend's stream
    reader handles every outcome through one code path.

    Batch 31 — resume: every run gets a run_id (first event,
    run_started) and every event + stage checkpoint is stored
    in the stream-log Worker. When the connection breaks, the
    generator's finally cancels the pipeline task — the run
    DIES, it does not keep completing server-side — but its
    checkpoint survives. A later request with
    ?resume_run_id=<id> replays the stored events, then runs
    only the unfinished stages (run_briefing_async resume_from),
    under the SAME run_id, so a second break is resumable too.
    An unknown run_id is a single unknown_run error event; the
    frontend falls back to a fresh run. A run whose checkpoint
    says "done" replays straight to its briefing with no
    pipeline run at all."""
    ticker = (ticker or "").strip().upper()
    quarter = (quarter or "").strip()
    resume_run_id = (resume_run_id or "").strip()
    # Input validation (builder3): a supplied ticker must look
    # like one and quarter is a short label — refuse junk before
    # it reaches Scout/EDGAR or the checkpoint store. Error
    # EVENT, not a 400, matching the unknown_run shape so the
    # frontend's stream reader handles it on the same path. An
    # empty ticker stays allowed here (resume fills it; the
    # missing-ticker error fires inside _run as before).
    if not validate_ticker_quarter(ticker, quarter,
                                   allow_empty_ticker=True):
        async def _gen_bad():
            msg = ("Invalid ticker or quarter; expected a ticker "
                   "like GOOGL and a short quarter label.")
            yield ("data: " + json.dumps(
                {"event": "error", "code": "bad_request",
                 "reason": "bad_request", "stage": "request",
                 "retryable": False,
                 "error": msg, "message": msg}) + "\n\n")
        return StreamingResponse(_gen_bad(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache",
                                          "X-Accel-Buffering": "no"})
    resume_data = None
    if resume_run_id:
        resume_data = await _fetch_resume(resume_run_id)
        run = (resume_data or {}).get("run") or {}
        # Resume ticker/quarter mismatch (staging-2235): never
        # silently render the stored company for a different
        # request — unknown_run-style error, frontend starts fresh.
        mismatch = bool(resume_data) and (
            (ticker and (run.get("ticker") or "").upper() != ticker)
            or (quarter and (run.get("quarter") or "") != quarter))
        if resume_data is None or mismatch:
            async def _gen_unknown():
                msg = ("Resume does not match the requested ticker/quarter; "
                       "start a fresh run." if mismatch
                       else "Unknown run_id; start a fresh run.")
                yield ("data: " + json.dumps(
                    {"event": "error", "code": "unknown_run",
                     "reason": "resume_mismatch" if mismatch else "unknown_run",
                     "stage": "resume", "retryable": False,
                     "error": msg, "message": msg}) + "\n\n")
            return StreamingResponse(_gen_unknown(), media_type="text/event-stream",
                                     headers={"Cache-Control": "no-cache",
                                              "X-Accel-Buffering": "no"})
        ticker = (run.get("ticker") or ticker).upper()
        quarter = run.get("quarter") or ""
    if not resume_run_id:
        # Fresh run (20261219c): server cache / dedupe / rate
        # limit / shared pipeline. Resume keeps the original
        # replay path below, untouched.
        if not ticker:
            async def _gen_no_ticker():
                msg = ('Orchestrator task needs a ticker, '
                       'e.g. /tasks/stream?ticker=GOOGL')
                yield ("data: " + json.dumps(
                    {"event": "error", "code": "bad_request",
                     "stage": "request", "retryable": False,
                     "error": msg, "message": msg}) + "\n\n")
            return StreamingResponse(_gen_no_ticker(),
                                     media_type="text/event-stream",
                                     headers={"Cache-Control": "no-cache",
                                              "X-Accel-Buffering": "no"})
        return await _stream_fresh(ticker, quarter, request)
    run_id = resume_run_id or str(uuid.uuid4())
    # New events continue after the highest stored seq, so the
    # log's (run_id, seq) primary key never collides on resume.
    seq = [0]
    for stored in (resume_data or {}).get("events") or []:
        try:
            seq[0] = max(seq[0], int(stored.get("seq") or 0))
        except (TypeError, ValueError):
            pass
    queue: asyncio.Queue = asyncio.Queue()

    durations_ms: dict = {}
    run_started_at = time.monotonic()

    async def _on_event(event: dict):
        # Queue first, then log (staging-2235, 500ms cap in
        # _log_stream_event): stream latency never waits on D1.
        # Stage durations are collected for the P1-7 telemetry
        # row emitted when the run finishes.
        if isinstance(event, dict) and isinstance(event.get("duration_ms"), (int, float)):
            durations_ms[str(event.get("event") or "stage")] = int(event["duration_ms"])
        seq[0] += 1
        await queue.put(event)
        await _log_stream_event(run_id, seq[0], event)

    async def _scout(t):
        pack = await _agent_call("scout", _scout_payload(t, quarter),
                                 timeout_s=AGENT_TIMEOUTS_S["scout"])
        await _save_checkpoint(run_id, ticker, quarter, "scout", pack=pack)
        return pack

    async def _analyst(pack):
        analysis = await _agent_call("analyst", {"evidence_pack": pack},
                                     timeout_s=AGENT_TIMEOUTS_S["analyst"])
        await _save_checkpoint(run_id, ticker, quarter, "analyst", analysis=analysis)
        return analysis

    async def _critic(pack, analysis):
        critique = await _agent_call("critic", {"evidence_pack": pack, "analysis": analysis},
                                     timeout_s=AGENT_TIMEOUTS_S["critic"])
        # Only a PASS checkpoints: a FAIL leaves the stage at
        # "analyst", so a resume re-runs the Critic loop fresh.
        # P0 (staging-2235): checkpoint the exact analysis that
        # PASSed — after prune-repair that is the repaired subset,
        # not the original analyst checkpoint — so resume cannot
        # republish withheld claims. run_briefing_async's
        # checkpoint_fn then enriches critique with withheld
        # metadata.
        if critique.get("verdict") == "PASS":
            await _save_checkpoint(run_id, ticker, quarter, "critic",
                                   critique=critique, analysis=analysis)
        return critique

    async def _checkpoint_critic(analysis, critique, withheld_total, withheld):
        await _save_checkpoint(run_id, ticker, quarter, "critic",
                               critique=critique, analysis=analysis)

    async def _run():
        try:
            if resume_data is not None:
                for stored in resume_data.get("events") or []:
                    ev = stored.get("event")
                    if isinstance(ev, dict):
                        if isinstance(ev.get("briefing"), dict):
                            # Older stored events may carry
                            # kpi_debug/full excerpt (builder3).
                            ev = {**ev, "briefing":
                                  _client_briefing(ev["briefing"])}
                        await queue.put(ev)
                run = resume_data.get("run") or {}
                if (run.get("stage") or "") == "done" and run.get("briefing"):
                    await queue.put({"event": "briefing",
                                     "briefing": _client_briefing(run["briefing"])})
                    return
                resume_from = {k: run[k] for k in ("pack", "analysis", "critique")
                               if run.get(k)}
                _crit = run.get("critique") or {}
                if isinstance(_crit, dict):
                    if _crit.get("withheld_total") is not None:
                        resume_from["withheld_total"] = _crit["withheld_total"]
                    if _crit.get("withheld"):
                        resume_from["withheld"] = _crit["withheld"]
            else:
                resume_from = None
            if not ticker:
                raise ValueError('Orchestrator task needs a ticker, e.g. /tasks/stream?ticker=GOOGL')
            if resume_from is None:
                # The "started" checkpoint creates the run row, so
                # even a break during Scout leaves a resumable run
                # (replay only, full pipeline — nothing was stored
                # to fast-forward past yet).
                await _save_checkpoint(run_id, ticker, quarter, "started")
                await _on_event({"event": "run_started", "run_id": run_id})
            async def _writer_steps_stream(pack, analysis, trace_id, on_event=None):
                # writer_step bypasses _on_event/D1 log (A4):
                # queue-only, live progress, not replayed.
                return await _writer_steps(
                    pack, analysis, trace_id,
                    on_event=lambda ev: queue.put(ev))
            briefing = await run_briefing_async(
                ticker,
                scout_fn=_scout,
                analyst_fn=_analyst,
                critic_fn=_critic,
                writer_steps_fn=_writer_steps_stream,
                on_event=_on_event,
                resume_from=resume_from,
                checkpoint_fn=_checkpoint_critic,
            )
            dumped = briefing.model_dump(mode="json")
            # Batch 34: the "done" checkpoint used to be saved
            # inside the old _writer fn; the step-split Writer
            # assembles the Briefing in run_briefing_async, so
            # the checkpoint is saved here, on its return.
            # Queue the briefing before the done-checkpoint
            # (staging-2235): client renders immediately; a break
            # in between resumes from the critic checkpoint.
            await queue.put({"event": "briefing",
                             "briefing": _client_briefing(dumped)})
            await _save_checkpoint(run_id, ticker, quarter, "done", briefing=dumped)
            await _log_transcript(dumped)
            durations_ms["total"] = int((time.monotonic() - run_started_at) * 1000)
            await _emit_telemetry(run_id, ticker, "done",
                                  durations_ms=durations_ms,
                                  withheld_count=dumped.get("withheld_count"),
                                  story_model=dumped.get("story_model"))
        except Exception as e:
            ev = error_event(e)
            await queue.put(ev)
            durations_ms["total"] = int((time.monotonic() - run_started_at) * 1000)
            await _emit_telemetry(run_id, ticker, "error",
                                  durations_ms=durations_ms,
                                  error_code=ev.get("code"))
        finally:
            await queue.put(None)

    task = asyncio.create_task(_run())

    async def _generate():
        try:
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15)
                except asyncio.TimeoutError:
                    yield ": heartbeat\n\n"  # A4 keepalive comment
                    continue
                if item is None:
                    break
                yield f"data: {json.dumps(item)}\n\n"
        finally:
            if not task.done():
                task.cancel()

    return StreamingResponse(_generate(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache",
                                      "X-Accel-Buffering": "no"})


# Cloudflare Workers entrypoint. In the Worker runtime, `workers` is provided;
# locally it is absent, so the import is guarded and Default stays None there.
try:
    from workers import asgi as _worker_asgi
    Default = _worker_asgi.entrypoint(app)
except ImportError:  # local dev / tests only
    Default = None

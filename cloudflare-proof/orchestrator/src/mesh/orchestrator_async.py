"""Async Orchestrator — the Worker twin of mesh/orchestrator.py.

run_briefing_async mirrors run_briefing exactly (Scout ->
Analyst -> Critic gate with max 2 attempts -> Writer; Writer
only on Critic PASS; NOT_REPORTED_YET raises before Analyst),
except every agent call is awaited. The sync run_briefing stays
untouched for Docker, the eval harness and the Streamlit path.
This module is imported only by the Cloudflare Orchestrator
Worker proof and by tests.

Progress events: pass on_event to receive one dict per step
(scout_started, scout_done, analyst_done, critic_attempt,
writer_done). The SSE endpoint on the Orchestrator Worker
forwards these to the browser. Each event carries the step's
OUTCOME, not just its name, so the frontend can render each
agent's card the moment it finishes instead of waiting for
the final briefing: scout_done carries the fact list,
analyst_done the claim list, critic_attempt the verdict and
issue list, writer_done the story and its model — plus
duration_ms, how long that agent's call took. The old count
keys (facts, claims) stay exactly as they were, so existing
consumers keep working. Errors are NOT emitted here — they
propagate to the caller, which turns them into the stream's
error event, so a failed run still ends the stream cleanly
instead of hanging it.
"""
import asyncio
import inspect
import re
import time
import uuid

from .orchestrator import (CriticFailed, _emit_withheld, _staleness_only_fail,
                           minimum_evidence_issues, prune_failed_claims)
from .schemas import Analysis, Briefing, EvidencePack
from .writer import write_briefing

_STATUS_RE = re.compile(r"^(REPORTED|NOT_REPORTED_YET|UPSTREAM_ERROR) for ")


def error_event(e: Exception) -> dict:
    """Final stream event for a failed run. A Critic refusal carries
    its verdict and issues in structured form so the frontend can
    render the gate's decision (final FAIL + reasons) instead of
    guessing from a stringified exception. Every other failure
    stays a plain error event, as before. Batch 61: the Scout's
    status rides along as `status` (parsed from the raise's
    "<STATUS> for <ticker>: ..." prefix), so the frontend can
    tell an upstream rate limit (retryable) from a genuine
    not-reported (not retryable) without string-matching."""
    # Structured taxonomy (staging-2235), additive: code/stage/
    # retryable/message for the UI; raw exception text only in
    # detail. `error` stays as the human message for compat.
    if isinstance(e, CriticFailed):
        msg = "The Critic gate refused to publish this analysis."
        return {"event": "error", "error": msg, "message": msg,
                "code": "critic_fail", "stage": "critic",
                "retryable": False, "detail": str(e),
                "verdict": "FAIL", "issues": e.issues}
    raw = str(e)
    m = _STATUS_RE.match(raw)
    if m:
        status = m.group(1)
        retryable = status == "UPSTREAM_ERROR"
        msg = ("Upstream data source error — retry shortly."
               if retryable else
               "This quarter has not been reported yet.")
        return {"event": "error", "error": msg, "message": msg,
                "code": status.lower(), "stage": "scout",
                "retryable": retryable, "detail": raw,
                "status": status}
    if isinstance(e, (TimeoutError, asyncio.TimeoutError)):
        msg = "A pipeline step timed out — retry shortly."
        return {"event": "error", "error": msg, "message": msg,
                "code": "timeout", "stage": "pipeline",
                "retryable": True, "detail": raw}
    if isinstance(e, ValueError):
        msg = "The request could not be processed."
        return {"event": "error", "error": msg, "message": msg,
                "code": "bad_request", "stage": "pipeline",
                "retryable": False, "detail": raw}
    msg = "The briefing run failed — retry shortly."
    return {"event": "error", "error": msg, "message": msg,
            "code": "pipeline_error", "stage": "pipeline",
            "retryable": True, "detail": raw}


async def _emit(on_event, event: dict):
    if on_event is None:
        return
    result = on_event(event)
    if asyncio.iscoroutine(result):
        await result


async def run_briefing_async(ticker: str, scout_fn, analyst_fn, critic_fn, writer_fn=None,
                             writer_steps_fn=None,
                             on_event=None, resume_from=None,
                             checkpoint_fn=None) -> Briefing:
    """scout_fn(ticker) -> awaitable EvidencePack dict
    analyst_fn(pack dict) -> awaitable Analysis dict
    critic_fn(pack dict, analysis dict) -> awaitable Critique dict
    writer_fn(pack dict, analysis dict, trace_id) -> awaitable Briefing dict
    (optional; defaults to local write_briefing).
    writer_steps_fn(pack dict, analysis dict, trace_id) -> awaitable
    (story_result, kpi_result, fine_print_result) — Batch 42: when
    given, the Writer step runs through it (the cloud path: three
    sequential Writer mode calls, one invocation per step — Batch
    34 ran them in parallel, but the parallel calls contended
    for the Workers AI free tier, for SEC, and for the 2,000ms
    CPU budget, so the KPI and fine-print legs came back empty
    in full runs while working alone — plus one KPI retry on
    exhaustion (Batch 43)) and the Briefing is assembled here
    with write_briefing. Takes precedence over writer_fn.
    on_event(event dict) -> optional callback, sync or async,
    called once per pipeline step with the step's outcome.
    resume_from (optional dict with "pack"/"analysis"/"critique")
    -> a stage present here is SKIPPED: no agent call, no events
    for it, and the stored output feeds the next stage. A stored
    critique is honoured only when its verdict is PASS (a stored
    FAIL means the Critic loop runs fresh, as if nothing were
    stored). A stored pack is honoured only when its status is
    REPORTED (Batch 74: a failed Scout's pack is discarded and
    Scout re-runs live — see below). This is Batch 31's
    fast-forward: a resumed run replays the stored events, then
    runs only the stages the original run never finished."""
    trace_id = str(uuid.uuid4())
    resume_from = resume_from or {}
    pack_data = resume_from.get("pack")
    if pack_data is not None and str(pack_data.get("ticker", "")).upper() != str(ticker).upper():
        # Stored pack is for a different ticker — discard it and
        # everything derived from it; scout fresh for this request.
        pack_data = None
        resume_from = {}
    if pack_data is not None:
        # Batch 74: a stored pack fast-forwards Scout ONLY when it
        # REPORTED. A failed Scout checkpoints its pack too, so a
        # resume used to skip Scout and then raise on the bad
        # status — "Run again" replayed the SEC 429 failure in
        # 0.5s instead of re-fetching. Discard the pack, and with
        # it any analysis/critique derived from it, so the resumed
        # run fetches live. (Mirrors the stored-critique rule
        # below: only a PASS is honoured.)
        if EvidencePack.model_validate(pack_data).status != "REPORTED":
            pack_data = None
            resume_from = {}
    if pack_data is None:
        await _emit(on_event, {"event": "scout_started", "ticker": ticker})
        started = time.monotonic()
        pack_data = await scout_fn(ticker)
        scout_ms = int((time.monotonic() - started) * 1000)
        pack = EvidencePack.model_validate(pack_data)
        await _emit(on_event, {"event": "scout_done", "status": pack.status,
                               "facts": len(pack.facts),
                               "duration_ms": scout_ms,
                               "quarter_label": pack.quarter_label,
                               "company_name": pack.company_name,
                               "transcript_status": (pack.transcript or {}).get("status")
                               if isinstance(pack.transcript, dict) else
                               getattr(pack.transcript, "status", None),
                               "fact_list": pack.model_dump(mode="json")["facts"]})
    else:
        pack = EvidencePack.model_validate(pack_data)
    if pack.status != "REPORTED":
        raise ValueError(f"{pack.status} for {ticker}: {pack.missing}")
    analysis_data = resume_from.get("analysis")
    if analysis_data is not None and (
            str(analysis_data.get("ticker", "")).upper() != str(ticker).upper()
            or analysis_data.get("quarter_label") != pack.quarter_label):
        # Stored analysis does not belong to this ticker/quarter —
        # discard it and any critique of it; re-run Analyst.
        analysis_data = None
        resume_from = {k: v for k, v in resume_from.items() if k != "critique"}
    if analysis_data is None:
        await _emit(on_event, {"event": "analyst_started", "attempt": 1})
        started = time.monotonic()
        analysis_data = await analyst_fn(pack_data)
        analyst_ms = int((time.monotonic() - started) * 1000)
        analysis = Analysis.model_validate(analysis_data)
        await _emit(on_event, {"event": "analyst_done",
                               "claims": len(analysis.claims),
                               "duration_ms": analyst_ms,
                               "claim_list": analysis.model_dump(mode="json")["claims"]})
    else:
        analysis = Analysis.model_validate(analysis_data)

    stored_critique = resume_from.get("critique")
    # A stored PASS is honoured only for this ticker/quarter: if
    # the critique carries ticker/quarter_label they must match,
    # and the analysis it approved must be the stored analysis
    # for this pack's quarter (validated above).
    _critique_matches = (
        isinstance(stored_critique, dict)
        and str(stored_critique.get("ticker", ticker)).upper() == str(ticker).upper()
        and stored_critique.get("quarter_label", pack.quarter_label) == pack.quarter_label
        and analysis_data.get("quarter_label") == pack.quarter_label)
    passed = _critique_matches and stored_critique.get("verdict") == "PASS"
    # Resume-after-prune (staging-2235 P0): the checkpointed
    # analysis is the REPAIRED one and the critique checkpoint
    # carries withheld_total/withheld (stream-log has no column
    # for them, so they ride the critique dict). Restore both so
    # a resumed PASS never republishes withheld claims and the
    # disclosure count survives.
    withheld_items = []
    withheld_total = 0
    if passed:
        src = stored_critique if isinstance(stored_critique, dict) else {}
        withheld_items = [w for w in (src.get("withheld")
                                      or resume_from.get("withheld") or [])
                          if isinstance(w, dict) and not w.get("repair")]
        try:
            withheld_total = int(src.get("withheld_total")
                                 or resume_from.get("withheld_total")
                                 or len(withheld_items))
        except (TypeError, ValueError):
            withheld_total = len(withheld_items)
    critique_data = stored_critique if passed else {"verdict": "FAIL", "issues": []}
    if not passed:
        # Attempt 1. On FAIL: prune-repair, never an identical
        # resubmit (Analyst is deterministic — re-running it and
        # re-critiquing the same analysis could never pass).
        # Claims named in the fail issues are withheld, disclosed
        # in risks_and_watch, and the repaired analysis is
        # re-critiqued ONCE (attempt 2). Publish the subset only
        # on PASS with >=3 claims left; otherwise CriticFailed.
        attempts = 0
        prune_round = 0
        while True:
            attempts += 1
            await _emit(on_event, {"event": "critic_started",
                                   "attempt": attempts})
            started = time.monotonic()
            critique_data = await critic_fn(pack_data, analysis_data)
            critic_ms = int((time.monotonic() - started) * 1000)
            await _emit(on_event, {"event": "critic_attempt", "attempt": attempts,
                                   "verdict": critique_data.get("verdict"),
                                   "duration_ms": critic_ms,
                                   "withheld_count": withheld_total,
                                   "prune_round": prune_round,
                                   "issue_list": critique_data.get("issues", [])})
            if critique_data.get("verdict") == "PASS":
                break
            if _staleness_only_fail(critique_data.get("issues", [])):
                # Estimated quarter_end artefact only: publish with
                # the issue disclosed in the attempt event above.
                break
            issues = critique_data.get("issues", [])
            if prune_round >= 3:
                raise CriticFailed(issues)
            repaired_data, withheld = prune_failed_claims(
                analysis_data, issues, pack_data)
            if not withheld:
                raise CriticFailed(issues)
            prune_round += 1
            withheld_total += len([w for w in withheld if not w.get("repair")])
            withheld_items.extend(w for w in withheld if not w.get("repair"))
            analysis_data = repaired_data
            analysis = Analysis.model_validate(analysis_data)
            if len(analysis.claims) < 3:
                raise CriticFailed(list(issues) + [{
                    "severity": "fail", "check": "prune_repair",
                    "message": f"Repaired analysis has only {len(analysis.claims)} claim(s) (<3) — not publishing a subset."}])
            # Repair is not an Analyst run: no duration_ms (the old
            # 0 claimed an instant analyst), repair flag + counts.
            await _emit(on_event, {"event": "analyst_done",
                                   "claims": len(analysis.claims),
                                   "repair": True,
                                   "prune_round": prune_round,
                                   "withheld_count": withheld_total,
                                   "prune_repair": {
                                       "round": prune_round,
                                       "withheld": [w["text"] for w in withheld
                                                    if not w.get("repair")],
                                       "synthesized": [w["text"] for w in withheld
                                                       if w.get("repair")]},
                                   "claim_list": analysis.model_dump(mode="json")["claims"]})
    # 6 minimum-evidence floor, universal (incl. resumed PASS)
    floor = minimum_evidence_issues(pack_data, analysis_data)
    if floor:
        raise CriticFailed(floor)
    if checkpoint_fn is not None and not passed:
        # Checkpoint the REPAIRED analysis + withheld metadata
        # with the critic stage (P0): a disconnect during Writer
        # resumes from exactly what the Critic approved.
        enriched = dict(critique_data or {})
        enriched["withheld_total"] = withheld_total
        enriched["withheld"] = withheld_items
        try:
            r = checkpoint_fn(analysis_data, enriched,
                              withheld_total, withheld_items)
            if asyncio.iscoroutine(r):
                await r
        except Exception:
            pass  # checkpoint failure never kills a PASSed run
    if on_event is not None:
        # Publish-after-Critic (staging-2235 P0): verified subset
        # is publishable now; story/KPI/fine-print still pending.
        # Additive partial/pending; final briefing unchanged.
        try:
            partial = write_briefing(
                pack, analysis, trace_id,
                story_result={"story": "", "model": ""},
                kpi_result={"items": [], "diagram": None, "source_url": ""},
                fine_print_result={"items": [], "source_urls": []})
            pdata = _emit_withheld(partial.model_dump(mode="json"),
                                   withheld_total, withheld_items)
            pdata["partial"] = True
            pdata["pending"] = ["story", "kpi", "fineprint"]
            await _emit(on_event, {"event": "briefing_update",
                                   "partial": True,
                                   "pending": ["story", "kpi", "fineprint"],
                                   "briefing": pdata})
        except Exception:
            pass  # partial publish is progressive enhancement
    started = time.monotonic()
    if writer_steps_fn is not None:
        # Batch 34: the three Writer steps arrive separately
        # (three parallel Writer mode calls); the Briefing is
        # assembled here. story_result is never None from a
        # mode call (a timed-out story chain returns the
        # deterministic story), so write_briefing never falls
        # back to its sync build_story path on a Worker.
        # A4: pass on_event through when the steps fn accepts it
        # (the orchestrator worker emits writer_step events);
        # plain 3-arg stubs keep working unchanged.
        try:
            params = inspect.signature(writer_steps_fn).parameters
            accepts_event = ("on_event" in params or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()))
        except (TypeError, ValueError):
            accepts_event = False
        if accepts_event:
            story_result, kpi_result, fine_print_result = await writer_steps_fn(
                pack_data, analysis_data, trace_id, on_event=on_event)
        else:
            story_result, kpi_result, fine_print_result = await writer_steps_fn(
                pack_data, analysis_data, trace_id)
        briefing = write_briefing(pack, analysis, trace_id,
                                  story_result=story_result,
                                  kpi_result=kpi_result,
                                  fine_print_result=fine_print_result)
        briefing = Briefing.model_validate(_emit_withheld(
            briefing.model_dump(mode="json"), withheld_total, withheld_items))
        writer_ms = int((time.monotonic() - started) * 1000)
        await _emit(on_event, {"event": "writer_done",
                               "story_model": briefing.story_model,
                               "duration_ms": writer_ms,
                               "story": briefing.story})
        return briefing
    if writer_fn is not None:
        briefing_data = await writer_fn(pack_data, analysis_data, trace_id)
        briefing_data = _emit_withheld(briefing_data, withheld_total, withheld_items)
        writer_ms = int((time.monotonic() - started) * 1000)
        await _emit(on_event, {"event": "writer_done",
                               "story_model": briefing_data.get("story_model"),
                               "duration_ms": writer_ms,
                               "withheld_count": withheld_total,
                               "story": briefing_data.get("story", "")})
        return Briefing.model_validate(briefing_data)
    briefing = write_briefing(pack, analysis, trace_id)
    briefing = Briefing.model_validate(_emit_withheld(
        briefing.model_dump(mode="json"), withheld_total, withheld_items))
    writer_ms = int((time.monotonic() - started) * 1000)
    await _emit(on_event, {"event": "writer_done",
                           "story_model": briefing.story_model,
                           "duration_ms": writer_ms,
                           "withheld_count": withheld_total,
                           "story": briefing.story})
    return briefing

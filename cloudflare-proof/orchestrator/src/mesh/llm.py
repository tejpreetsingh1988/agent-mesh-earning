"""LLM story layer — OpenRouter, validated, never trusted blindly.

The LLM's ONLY job here is to tie the story together in prose:
what drove the quarter, why the headline numbers and the EPS
story can point in different directions, and what management
signalled on the call. It does no math, no evidence gathering,
and no verification — those stay deterministic (Analyst, Critic).

Models (Oct 29, 2026, live-checked with a real key): primary
nvidia/nemotron-3-ultra-550b-a55b:free, then fallbacks
google/gemma-4-31b-it:free, then cohere/north-mini-code:free.
Ultra was provider-overloaded (503) at check time, Gemma was
upstream rate-limited (429), Cohere answered — so a chain, not a
single fallback, is what makes this work in practice. Nemotron 3
Super :free is NOT in the chain: it returned 404, paid only, on
Oct 29. Ultra's free route does not enforce structured JSON
output, which is fine here because the story is prose, not JSON
— and because the story is validated below, not trusted. Env
overrides: LLM_MODEL_PRIMARY, LLM_MODEL_FALLBACKS,
OPENROUTER_API_KEY (from the host .env in Docker; never in the
repo or a zip).

Validation — the part that makes this safe to ship:
- Every $ amount, % figure, and billion/million quantity in the
  LLM text must appear, as a number, in the verified claims, the
  pack consensus/facts, or the transcript excerpt/takeaways.
  A number that appears nowhere is a hallucination until proven
  otherwise, so the whole LLM story is dropped, not patched.
- Every quoted string must appear verbatim (normalised) in the
  transcript text. An invented quote is the same failure.
- Recommendation language ("price target", "buy rating",
  "recommend buying/selling") fails the story: v1 gives no
  investment advice.
On any validation failure, or if there is no OpenRouter key, or
if both model calls fail, the story is the deterministic fallback
below — verdict + drivers + transcript takeaways, in plain
sentences, with no LLM claim at all. The Briefing records which
path was taken in story_model, so the UI and log never claim a
model wrote something it did not.
"""
import json
import os
import re
import time
import urllib.error
import urllib.request

PRIMARY = os.environ.get("LLM_MODEL_PRIMARY") or "nvidia/nemotron-3-ultra-550b-a55b:free"
# Fallback chain, in order. Oct 29, 2026 live check with a real key:
# - Nemotron 3 Super :free is GONE (404, paid only) — do not use it
#   as the sole fallback, whatever older notes say.
# - Gemma 4 31B :free exists but was upstream rate-limited (429) at
#   check time — transient, worth retrying after Ultra.
# - Cohere North Mini Code :free was the only model that answered
#   consistently in the VM check, so it is the last resort here.
# LLM_MODEL_FALLBACKS (comma-separated) overrides this list;
# the legacy single LLM_MODEL_FALLBACK is tried first if set.
_fallbacks_env = os.environ.get("LLM_MODEL_FALLBACKS")
if _fallbacks_env:
    FALLBACK_MODELS = [s.strip() for s in _fallbacks_env.split(",") if s.strip()]
else:
    _legacy = os.environ.get("LLM_MODEL_FALLBACK")
    FALLBACK_MODELS = ([_legacy] if _legacy else []) + [
        "google/gemma-4-31b-it:free",
        "cohere/north-mini-code:free",
    ]
MODELS = [PRIMARY] + [m for m in FALLBACK_MODELS if m and m != PRIMARY]
API_URL = "https://openrouter.ai/api/v1/chat/completions"

_MONEY_PCT_RE = re.compile(
    r"\$[\d,]+(?:\.\d+)?\s*(?:trillion|billion|million|B|M)?|[\d,]+(?:\.\d+)?\s*%|[\d,]+(?:\.\d+)?\s*(?:trillion|billion|million)\b",
    re.I)
_NUM_RE = re.compile(r"[\d,]+(?:\.\d+)?")
_QUOTE_RE = re.compile(r'"([^"]{10,})"|\u201c([^\u201d]{10,})\u201d')
# Notes that describe a tool failure rather than a business risk
# (a missing module, a failed fetch). The Pages frontend
# partitions these into Data notes with the same pattern.
_TOOL_NOTE_RE = re.compile(r"No module named|failed:")
# Data-honesty disclosures (withheld claims, stale-pair skips,
# prune-repair notes) belong in guidance_and_watch / Data notes,
# never in the story's "What to watch" — they describe the
# pipeline's evidence limits, not what to watch next quarter.
_DISCLOSURE_RE = re.compile(
    r"Withheld after Critic review|withheld_count|Prune-repair:|"
    r"more than 200 days before the reported quarter|"
    r"latest available pair ends|stale, so no .* claim is made|"
    r"No fact in this pack is for the reported quarter|"
    r"no common filed period", re.I)
# Recommendation language, as word-boundary regexes so ordinary
# earnings prose survives: "buybacks" and "holdings" must not
# trip the buy/hold rules.
_FORBIDDEN_RES = tuple(re.compile(p, re.I) for p in (
    r"\bprice target\b",
    r"\btarget price\b",
    r"\b(?:buy|sell|hold|overweight|underweight) rating\b",
    r"\brecommend(?:s|ed|ing)? (?:buying|selling|holding)\b",
    r"\bwe recommend (?:a )?(?:buy|sell|hold)\b",
    r"\b(?:buy|sell) the (?:stock|shares)\b",
))


def _numbers(text: str) -> set[float]:
    out = set()
    for m in _MONEY_PCT_RE.finditer(text or ""):
        num = _NUM_RE.search(m.group(0))
        if num:
            try:
                out.add(round(float(num.group(0).replace(",", "")), 4))
            except ValueError:
                pass
    return out


def _allowed_numbers(pack, analysis) -> set[float]:
    texts = [c.text for c in (analysis.claims or [])]
    texts += [str(b.get("estimate")) for b in (analysis.beat_miss or []) if b.get("estimate") is not None]
    texts += [str(b.get("actual")) for b in (analysis.beat_miss or []) if b.get("actual") is not None]
    cons = pack.consensus or {}
    for key in ("eps_estimate", "eps_reported", "revenue_usd_b", "revenue_estimate_low_b",
                "revenue_estimate_high_b"):
        if cons.get(key) is not None:
            texts.append(str(cons[key]))
    tr = pack.transcript or {}
    if isinstance(tr, dict):
        texts += list(tr.get("takeaways") or [])
        texts.append(tr.get("summary") or "")
        texts.append(tr.get("excerpt") or "")
    allowed: set[float] = set()
    for t in texts:
        allowed |= _numbers(str(t))
    # Facts themselves (values are in USD_B / USD, claims already
    # carry them formatted, but include them raw as well).
    for f in (pack.facts or []):
        allowed.add(round(float(f.value), 4))
    return allowed


def _norm(text: str) -> str:
    folded = (text or "").replace("\u2018", "'").replace("\u2019", "'") \
        .replace("\u201c", '"').replace("\u201d", '"')
    return re.sub(r"\s+", " ", folded.lower()).strip()


MIN_STORY_CHARS = 350
MAX_STORY_CHARS = 2400
MIN_STORY_PARAGRAPHS = 3

_HEADING_LINE_RE = re.compile(
    r"(?<!\n)\n(?=\*\*[^*\n]+:\*\*)")


def _paragraph_count(text: str) -> int:
    """Paragraphs, normalising single-newline heading lines: a
    story whose **Section:** headings are separated from the
    previous section by one newline (not a blank line) still
    counts each section as its own paragraph."""
    normalised = _HEADING_LINE_RE.sub("\n\n", text or "")
    return len([p for p in normalised.split("\n\n") if p.strip()])


def validate_story(text: str, pack, analysis) -> tuple[bool, str]:
    """Return (ok, reason). A failed story is dropped, never edited."""
    if not text or len(text.strip()) < MIN_STORY_CHARS:
        return False, f"LLM story too short to provide context: {len((text or '').strip())} chars, need at least {MIN_STORY_CHARS}"
    if len(text.strip()) > MAX_STORY_CHARS:
        return False, f"LLM story too long: {len(text.strip())} chars, need at most {MAX_STORY_CHARS}"
    paragraphs = _paragraph_count(text)
    if paragraphs < MIN_STORY_PARAGRAPHS:
        return False, f"LLM story too thin: {paragraphs} paragraphs, need at least {MIN_STORY_PARAGRAPHS}"
    for pattern in _FORBIDDEN_RES:
        m = pattern.search(text)
        if m:
            return False, f"recommendation language found: {m.group(0)!r}"
    allowed = _allowed_numbers(pack, analysis)
    for m in _MONEY_PCT_RE.finditer(text):
        num = _NUM_RE.search(m.group(0))
        if not num:
            continue
        try:
            val = round(float(num.group(0).replace(",", "")), 4)
        except ValueError:
            continue
        if val not in allowed and not any(abs(val - a) < 0.051 for a in allowed):
            return False, f"number {m.group(0)!r} appears in the LLM story but not in verified claims or the transcript"
    tr = pack.transcript or {}
    transcript_text = ""
    if isinstance(tr, dict):
        transcript_text = _norm(" ".join(tr.get("takeaways") or []) + " " +
                                (tr.get("summary") or "") + " " + (tr.get("excerpt") or ""))
    for straight, curly in _QUOTE_RE.findall(text):
        quote = straight or curly
        if not transcript_text:
            return False, f"quote {quote[:60]!r} present but no transcript text to verify it against"
        if _norm(quote) not in transcript_text:
            return False, f"quote {quote[:60]!r} does not appear verbatim in the transcript excerpt"
    return True, ""


def _list_block(heading: str, items) -> str:
    lines = [heading] + [f"- {str(i).strip().lstrip('- ').strip()}"
                         for i in items if str(i).strip()]
    return "\n".join(lines)


def deterministic_story(pack, analysis) -> str:
    """Deterministic story — short, structured, no dump.

    Lede verdict, at most three headline claims in one paragraph,
    then capped list blocks (drivers / call / watch, three items
    each) under the prefixes the frontend parses, with "- item"
    lines. The old full-record dump paragraph restated
    every claim the claims table already shows, so it is gone.
    No new numbers: every figure comes from a claim, a driver, or
    a transcript takeaway already in the pack."""
    parts = [analysis.verdict_draft]
    if analysis.claims:
        # Headline = revenue YoY + operating margin + EPS vs
        # consensus (the three numbers a reader scans for), not
        # whatever the Analyst happened to emit first. Fill any
        # remaining slots in claim order.
        def _pick(prefixes):
            for pre in prefixes:
                for c in analysis.claims:
                    if c.text.startswith(pre) and c not in picked:
                        return c
            return None
        picked: list = []
        for prefixes in (("Revenue YoY growth", "Revenue QoQ growth"),
                         ("Operating margin",),
                         ("EPS vs consensus", "GAAP EPS vs consensus",
                          "Revenue vs consensus")):
            c = _pick(prefixes)
            if c is not None:
                picked.append(c)
        for c in analysis.claims:
            if len(picked) >= 3:
                break
            if c not in picked:
                picked.append(c)
        headline = []
        for c in picked[:3]:
            s = str(c.text).strip()
            headline.append(s if s.endswith((".", "!", "?")) else s + ".")
        parts.append(" ".join(headline))
    if analysis.drivers:
        parts.append(_list_block("What drove the quarter:",
                                 analysis.drivers[:3]))
    tr = pack.transcript or {}
    if isinstance(tr, dict) and tr.get("status") == "available" and tr.get("takeaways"):
        parts.append(_list_block("On the earnings call, management highlighted:",
                                 tr["takeaways"][:3]))
        parts.append("Those are management's words from the call transcript, not verified results — "
                     "the claims table below is the verified record.")
    elif isinstance(tr, dict) and tr.get("status") != "available":
        parts.append("No earnings-call transcript was available for this quarter, so this story "
                     "is drawn only from the verified claims in the claims table below.")
    # Tool-error notes are honest data notes — the frontend shows
    # them under Data notes — but they are not "what to watch"
    # prose, and printing them inside the story made the fallback
    # read like an error log (AMZN, Nov 2, 2026). Filter them
    # here; if nothing but tool notes remains, the block is
    # dropped, not printed empty.
    watch = [r for r in analysis.risks_and_watch
             if not _TOOL_NOTE_RE.search(r) and not _DISCLOSURE_RE.search(r)]
    if watch:
        parts.append(_list_block("What to watch:", watch[:3]))
    return "\n\n".join(parts)


def _prompt(pack, analysis) -> tuple[str, str]:
    claims = "\n".join(f"- {c.text}" for c in analysis.claims)
    drivers = "; ".join(analysis.drivers) or "none stated by the deterministic Analyst"
    tr = pack.transcript or {}
    transcript_block = "No transcript available."
    if isinstance(tr, dict) and tr.get("status") == "available":
        transcript_block = (
            f"Source: {tr.get('source', 'Motley Fool transcript')} — {tr.get('url', '')}\n"
            f"Takeaways:\n" + "\n".join(f"- {t}" for t in (tr.get("takeaways") or [])[:6]) +
            f"\nSummary: {tr.get('summary', '')}\n"
            f"Prepared-remarks excerpt: {(tr.get('excerpt') or '')[:2500]}")
    system = (
        "You write the story section of an earnings briefing. You MUST use only the numbers "
        "in the verified claims below and in the transcript block. Do not invent, round into, "
        "or paraphrase any other number. Do not quote anyone unless the quote is verbatim in "
        "the transcript block, and attribute it to the speaker. Label anything from the call "
        "as management commentary or guidance, and label guidance as forward-looking, not a "
        "result. Do not give a buy/sell/hold recommendation or a price target. "
        "Write four short sections, 450 to 900 characters in total, separated by blank "
        "lines, each starting with its bold heading exactly as shown: "
        "**Headline:** the quarter in one or two sentences, using at most three headline "
        "numbers — do not restate every claim, the claims table carries the full record. "
        "**What drove it:** the one or two drivers that mattered most. "
        "**On the call:** what management signalled — include this section only if a "
        "transcript is provided below. "
        "**What to watch:** the main risk or open question next quarter; mention guidance "
        "only if management actually gave it, and explain an EPS divergence only if the "
        "claims actually show one — never force either. "
        "No semicolon-separated lists: use separate short sentences or '- ' list lines. "
        "No '#' headings. Plain language, no marketing copy, no filler.")
    user = (
        f"{pack.company_name} ({pack.ticker}), {pack.quarter_label}.\n\n"
        f"Verdict (deterministic): {analysis.verdict_draft}\n\n"
        f"Verified claims:\n{claims}\n\nDrivers: {drivers}\n\n"
        f"Transcript (management commentary only):\n{transcript_block}\n\n"
        "Now write the four short sections. Every number must come from "
        "the claims or the transcript above.")
    return system, user


def _call_openrouter(model: str, system: str, user: str, api_key: str,
                     max_tokens: int = 400) -> dict:
    # urllib, not httpx: httpx fails in the assistant VM on its egress
    # proxy ("Invalid port") while urllib — already used by mesh/edgar.py
    # for live EDGAR/Nasdaq calls — works. urllib is stdlib, so this
    # also works unchanged in Docker on Windows.
    started = time.monotonic()
    payload = json.dumps({
        "model": model,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "temperature": 0.2,
        "max_tokens": max_tokens,
    }).encode("utf-8")
    req = urllib.request.Request(API_URL, data=payload, headers={
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "HTTP-Referer": "https://example.com/agent-mesh-earnings",
        "X-Title": "Agent Mesh Earnings",
    }, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            body = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="ignore")[:300]
        raise RuntimeError(f"OpenRouter HTTP {e.code}: {detail}") from e
    # OpenRouter can return HTTP 200 with a top-level "error" (e.g.
    # provider overloaded, 503 inside the body). That is a failed
    # call, not an empty story — raise so the fallback model is tried.
    if isinstance(body, dict) and body.get("error"):
        err = body["error"]
        raise RuntimeError(f"OpenRouter error {err.get('code', '')}: {err.get('message', '')}")
    text = (body.get("choices") or [{}])[0].get("message", {}).get("content", "") or ""
    usage = body.get("usage") or {}
    return {"text": text, "model": model,
            "tokens_in": usage.get("prompt_tokens"), "tokens_out": usage.get("completion_tokens"),
            "latency_s": round(time.monotonic() - started, 1)}


def _call_langchain_or_legacy(model: str, system: str, user: str, api_key: str) -> dict:
    """Primary story call: LangChain (mesh/langchain_story.py).

    Only a missing LangChain install falls back to the legacy
    urllib client — and only for that model. A provider error from
    LangChain propagates, so build_story() moves to the next model
    in the chain instead of silently retrying the same model twice
    through a different client."""
    try:
        from .langchain_story import run_langchain_story
    except ImportError:
        return _call_openrouter(model, system, user, api_key)
    try:
        return run_langchain_story(model, system, user, api_key)
    except ImportError:
        return _call_openrouter(model, system, user, api_key)


def build_story(pack, analysis, llm_call=None, api_key: str | None = None) -> dict:
    """Return {story, model, tokens_in, tokens_out, latency_s}.

    llm_call(model, system, user) -> dict is injected by tests; in
    production it defaults to the real OpenRouter call. If there is
    no key, or the call fails, or validation fails, the story is
    deterministic and model says so — never a silent LLM claim."""
    key = api_key if api_key is not None else os.environ.get("OPENROUTER_API_KEY", "")
    system, user = _prompt(pack, analysis)
    if llm_call is None and not key:
        return {"story": deterministic_story(pack, analysis),
                "model": "deterministic (no OPENROUTER_API_KEY configured)",
                "tokens_in": None, "tokens_out": None, "latency_s": None}
    caller = llm_call or (lambda model, s, u: _call_langchain_or_legacy(model, s, u, key))
    errors: list[str] = []
    for model in MODELS:
        try:
            result = caller(model, system, user)
        except Exception as e:
            errors.append(f"{model}: {e}")
            continue
        text = (result or {}).get("text", "") or ""
        ok, reason = validate_story(text, pack, analysis)
        if not ok:
            # A bad story from one model is NOT a final failure — it
            # is a reason to try the next model in the chain. The old
            # code returned deterministic here, so a too-short reply
            # from the first model that answered (e.g. Ultra returning
            # empty content) never reached Gemma or Cohere. Only after
            # every model has failed does the deterministic story ship,
            # with every model's failure listed in the model note.
            errors.append(f"{model}: validation failed: {reason}")
            continue
        note = " (fallback model)" if model != PRIMARY else ""
        return {"story": text.strip(),
                "model": f"{result.get('model', model)}{note}",
                "tokens_in": result.get("tokens_in"), "tokens_out": result.get("tokens_out"),
                "latency_s": result.get("latency_s")}
    return {"story": deterministic_story(pack, analysis),
            "model": f"deterministic (LLM calls failed: {'; '.join(errors)[:300]})",
            "tokens_in": None, "tokens_out": None, "latency_s": None}

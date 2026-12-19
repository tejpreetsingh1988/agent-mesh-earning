"""Company KPIs from the earnings release (exhibit 99.1) — Batch 22.

Why a release, not XBRL: the metrics Tej asked for (Dutch Bros
same-shop sales, system sales, shop counts, outlook) are not
standard XBRL tags — they live in the earnings release attached
to the quarter's 8-K as exhibit 99.1. So this module fetches
that exhibit, asks one LLM call (the same free chain the story
uses) to extract {name, value, unit, period} items plus outlook
items, and validates every value verbatim against the release
text before anything reaches the user. An item whose value is
not in the release is dropped, never patched.

Placement rules (ADR 043, binding):
- The KPI step runs AFTER the Critic gate, so a KPI failure can
  never block a verified briefing. Any exception anywhere here
  yields ([], "") — the section hides, the briefing stands.
- KPIs are NOT part of the Critic-verified claims and are NOT
  fed to the Writer's story prompt in v1 (the story validator
  only allows numbers from claims + transcript; a KPI number in
  the story would drop the whole story).
- The frontend labels the section release-extracted, never
  Critic-verified, and links the exhibit.

8-K selection: the quarter's earnings 8-K is picked from the
submissions feed as the earliest 8-K filed after the pack's
quarter_end and within 75 days (the Batch 7 window). It is
deliberately independent of the Scout's filing pick, so it
works for older-quarter views too. V1 limit: only the
submissions "recent" window is searched — a very old quarter
whose 8-K has rolled into the older-filings shards yields no
KPIs, gracefully.
"""
import asyncio
import gzip
import html as _html
import json
import re
import urllib.error
import time
import urllib.request
from datetime import date as _date

from .edgar import EDGAR_HEADERS, exhibit_991_candidates
from .edgar import UA as EDGAR_UA
from .gateway_binding import GATEWAY_TIMEOUT_S, call_gateway_binding
from .llm import MODELS, _call_openrouter
from .worker_ai import (DIAGRAM_MAX_TOKENS, KPI_MAX_TOKENS, MODEL_LEG_TIMEOUT_S,
                        WORKERS_AI_MODEL, WORKERS_AI_TIMEOUT_S,
                        WRITER_STEP_BUDGETS_S, call_workers_ai)
from .worker_http import fetch_json as _afetch_json
from .worker_http import fetch_text as _afetch_text

# Batch 54: EXHIBIT_991_RE / exhibit_991_candidates / EDGAR_HEADERS
# moved to mesh/edgar.py (the Orchestrator proof vendors edgar.py
# but not this module); re-exported here so existing imports
# (fineprint, tests) keep working.
EXHIBIT_991_RE = re.compile(r"ex(?:hibit)?[-_]?99[-_.]?1", re.I)
# Batch 41: was 20,000. The Batch 40 split (KPIs alone, no diagram)
# still timed out on Workers AI - output length was not the cause.
# The remaining difference from the story prompt, which completes,
# is input size: 20,000 chars (~5,000 tokens) of prefill. 6,000
# chars puts the KPI prompt in the story prompt's input class. The
# highlights bullets (same-shop sales, openings) sit in the first
# ~2,000 chars of a typical release; later-window KPIs (shop counts,
# AUV, ~14,000 chars in BROS) are lost by this cut - a thinner KPI
# section is better than none, and a targeted second window is a
# follow-up, not this batch.
# P1-8 interim isolate cache: company_tickers.json is ~800KB
# and every KPI/fine-print step used to refetch + rescan it.
# Cache the ticker->CIK map in module state for the isolate's
# life (TTL below); fineprint.py shares this cache via the
# helpers here. Only the real fetchers populate it — injected
# test fetchers bypass, so tests never see a stale map.
TICKERS_CACHE_TTL_S = 6 * 3600
_tickers_cache = {"at": 0.0, "map": None}


def _cik_map(tickers) -> dict:
    out = {}
    for v in (tickers or {}).values():
        if isinstance(v, dict) and v.get("ticker") and v.get("cik_str") is not None:
            try:
                out[str(v["ticker"]).upper()] = int(v["cik_str"])
            except (TypeError, ValueError):
                continue
    return out


def _cached_cik_map():
    if _tickers_cache["map"] is not None and \
            time.monotonic() - _tickers_cache["at"] < TICKERS_CACHE_TTL_S:
        return _tickers_cache["map"]
    return None


async def cik_for_ticker_async(ticker: str, fetch_json=None, use_cache=None):
    """CIK for ticker via company_tickers.json, isolate-cached.
    fetch_json=None means the real fetcher (and the cache);
    an injected fetcher bypasses the cache unless use_cache."""
    t = ticker.strip().upper()
    if use_cache is None:
        use_cache = fetch_json is None
    if fetch_json is None:
        fetch_json = _afetch_json
    if use_cache:
        cached = _cached_cik_map()
        if cached is not None:
            return cached.get(t)
    tickers = await fetch_json("https://www.sec.gov/files/company_tickers.json",
                               headers=EDGAR_HEADERS)
    mapping = _cik_map(tickers)
    if use_cache and mapping:
        _tickers_cache.update(at=time.monotonic(), map=mapping)
    return mapping.get(t)


def cik_for_ticker_sync(ticker: str, get_json=None, use_cache=None):
    """Sync twin; get_json injectable. Cache is used by default
    only for the real fetcher; a production caller with its own
    getter (fineprint) opts in with use_cache=True, tests that
    inject a fake stay uncached unless they ask."""
    t = ticker.strip().upper()
    if use_cache is None:
        use_cache = get_json is None
    if get_json is None:
        get_json = _sync_get_json
    if use_cache:
        cached = _cached_cik_map()
        if cached is not None:
            return cached.get(t)
    mapping = _cik_map(get_json("https://www.sec.gov/files/company_tickers.json"))
    if use_cache and mapping:
        _tickers_cache.update(at=time.monotonic(), map=mapping)
    return mapping.get(t)


RELEASE_TEXT_CAP = 6000
MAX_KPIS = 12


def strip_html(raw: str) -> str:
    """Release HTML -> plain text: drop scripts/styles, strip
    tags, unescape entities, collapse whitespace. A typical
    500KB exhibit becomes ~30KB of text."""
    text = re.sub(r"<script.*?</script>", " ", raw, flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = _html.unescape(text)
    text = re.sub(r"[ \t\r\u00a0]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def _norm(s: str) -> str:
    """Normalization for the verbatim check: case, currency
    symbols, thousands separators and whitespace are formatting,
    not content — "5.4%", "$5.4 %" and "5.4" all normalize alike
    only when the digits match."""
    return re.sub(r"[\s$,]", "", str(s).lower())


def value_in_text(value: str, text: str) -> bool:
    """True when the value's digits appear in the release text
    under normalization. A trailing % is optional on either side
    ("5.4" in the text satisfies a "5.4%" value and vice versa).
    Small integers match weakly by construction — the same
    standard the story validator applies to numbers — so the
    section label, not this check, carries the honesty."""
    n_text = _norm(text)
    v = _norm(value)
    if not v:
        return False
    if v in n_text:
        return True
    if v.endswith("%") and v[:-1] in n_text:
        return True
    if v + "%" in n_text:
        return True
    return False


def _quarter_label(quarter_end_iso: str) -> str:
    """"2026-09-30" -> "Q3 2026". Empty when the quarter end
    is missing or unparseable (the period rule then stays off)."""
    try:
        d = _date.fromisoformat(quarter_end_iso)
    except (ValueError, TypeError):
        return ""
    return f"Q{(d.month - 1) // 3 + 1} {d.year}"


def _period_matches(period: str, quarter_end_iso: str) -> bool:
    """True when the item's period is consistent with the
    release's quarter. Empty, the expected label, or a
    non-quarter label (TTM/LTM/YTD) passes — the verbatim
    check already gates the value, and dropping on an
    unparseable period would lose real KPIs. A different
    quarter (Q3 2025) or a different bare year (2027) fails."""
    p = (period or "").strip()
    if not p:
        return True
    expected = _quarter_label(quarter_end_iso)
    if not expected:
        return True
    if p == expected:
        return True
    m = re.search(r"Q([1-4])\s+(\d{4})", p, re.I)
    if m:
        return f"Q{int(m.group(1))} {m.group(2)}" == expected
    m = re.fullmatch(r"(\d{4})", p)
    if m:
        return int(m.group(1)) == int(expected.split()[1])
    return True


# Batch 56: names that ARE a standard financial the prompt
# excludes (revenue, net income, EPS, EBITDA — the Analyst
# already covers them). Matched on the whole normalized name,
# so "Revenue per shop" (a real operating KPI) survives while
# "Total Revenues" does not.
_STANDARD_FINANCIALS = {"total revenue", "total revenues", "revenue", "revenues",
                        "net income", "net earnings", "eps", "diluted eps",
                        "ebitda", "adjusted ebitda", "earnings per share"}


def validate_kpis(items, release_text: str, quarter_end_iso: str = "") -> list:
    """Drop every item whose value is not verbatim in the release
    (never patched), normalize kinds, cap the list. Batch 56
    adds two deterministic enforcements the prompt alone does
    not achieve (the live BROS run carried 2 revenue items and
    5 guidance items labelled 2027): a name that IS a standard
    financial is dropped, and a period naming a different
    quarter or year than the release's is dropped. Without a
    quarter_end_iso both new rules stay off, so existing callers
    are unaffected."""
    out = []
    for it in items or []:
        if not isinstance(it, dict):
            continue
        name = str(it.get("name", "")).strip()
        value = str(it.get("value", "")).strip()
        if not name or not value:
            continue
        if not value_in_text(value, release_text):
            continue
        norm_name = re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", "", name.lower())).strip()
        if norm_name in _STANDARD_FINANCIALS:
            continue
        if not _period_matches(str(it.get("period", "")), quarter_end_iso):
            continue
        out.append({"name": name, "value": value,
                    "unit": str(it.get("unit", "")).strip(),
                    "period": str(it.get("period", "")).strip(),
                    "kind": "outlook" if str(it.get("kind", "")).strip().lower() == "outlook" else "metric"})
    return out[:MAX_KPIS]


def kpi_prompt(release_text: str) -> tuple:
    """KPIs only (Batch 40 split). Standard financials are excluded
    on purpose: revenue, net income, EPS and EBITDA already live
    in the Critic-verified claims, so repeating them here would
    add noise, not signal. The diagram is a separate, smaller
    call (diagram_prompt) — the combined prompt's long JSON
    output timed out on Workers AI (60s) while the story prompt
    completes, so the two halves run apart."""
    system = ("You extract company-specific operating KPIs from an earnings release. "
              "Return JSON only, no prose, no markdown outside the JSON object.")
    user = ("Extract the company's operating KPIs from this earnings release. "
            "Include same-store / same-shop sales, shop or store counts and openings, "
            "sales volumes, users, subscribers, transactions, backlog, and any outlook "
            "or guidance figures. Mark outlook/guidance items \"kind\": \"outlook\", "
            "everything else \"kind\": \"metric\". Copy each value EXACTLY as written "
            "in the text (including % and $ signs). Only include numbers that appear "
            "in the text. Do NOT include revenue, net income, EPS, EBITDA or margins — "
            "those are covered elsewhere. If nothing qualifies, return {\"kpis\": []}. "
            "Period is the quarter or year the value refers to (e.g. \"Q3 2026\").\n\n"
            f"Release text:\n\n{release_text[:RELEASE_TEXT_CAP]}\n\n"
            "Return {\"kpis\": [{\"name\": ..., \"value\": ..., \"unit\": ..., "
            "\"period\": ..., \"kind\": \"metric\"|\"outlook\"}]}.")
    return system, user


DIAGRAM_TEXT_CAP = 2500  # A11 (was 6000)


def diagram_prompt(kpis: list, release_text: str) -> tuple:
    """Diagram only (Batch 40 split): the business-model flow,
    grounded only in this release text — its company description
    and highlights, which sit early in a typical release (BROS's
    About paragraph is 14% through its text, inside the 6,000-char
    window). The extracted KPIs ride along so the model knows the
    business. Small input, small output: it finishes well inside
    the 60s Workers AI timeout that killed the combined call."""
    names = ", ".join(str(k.get("name", "")) for k in kpis if isinstance(k, dict))
    system = ("You describe how a company makes money as a flow diagram. "
              "Return JSON only, no prose, no markdown outside the JSON object.")
    user = (f"The company's operating KPIs are: {names}. "
            "Describe how the company makes money as a \"diagram\" object, "
            "grounded ONLY in this release text (its company description and "
            "highlights): {\"nodes\": [{\"id\": ..., \"label\": ..., \"role\": ...}], "
            "\"edges\": [{\"from\": ..., \"to\": ..., \"kind\": ..., \"label\": ...}]}. "
            "Roles are exactly: company (the company itself, exactly one node), "
            "payer (who pays), user (who uses the product), partner (channels, "
            "creators or suppliers who help deliver it). Node labels are 1-3 words, "
            "edge labels at most 4 words, at most 8 nodes and 10 edges. NO numbers "
            "anywhere in any label. Edge kind is \"money\" for cash flowing or "
            "\"value\" for product, service or attention flowing. If the release "
            "does not describe a clear model, return {\"diagram\": null}.\n\n"
            f"Release text:\n\n{release_text[:DIAGRAM_TEXT_CAP]}\n\n"
            "Return {\"diagram\": {\"nodes\": [...], \"edges\": [...]}}.")
    return system, user


def _extract_json_obj_ex(text: str):
    """(obj, ok, repaired): repaired=True when the trailing-
    comma repair was needed — a repaired empty reply must not
    settle the KPI chain (A8)."""
    """The JSON object in one model reply, or (None, False).
    Shared by the KPI and diagram parsers: fence-stripped, first
    { to last }, one retry with trailing commas stripped (Batch
    36 — the one unambiguous repair). Anything else garbled
    (unclosed strings, truncated output) fails cleanly."""
    if not text:
        return None, False, False
    cleaned = re.sub(r"```(?:json)?", "", text).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start < 0 or end <= start:
        return None, False, False
    try:
        obj = json.loads(cleaned[start:end + 1])
        repaired_flag = False
    except (ValueError, TypeError):
        repaired = re.sub(r",\s*([}\]])", r"\1", cleaned[start:end + 1])
        if repaired != cleaned[start:end + 1]:
            try:
                obj = json.loads(repaired)
                repaired_flag = True
            except (ValueError, TypeError):
                return None, False, False
        else:
            return None, False, False
    if not isinstance(obj, dict):
        return None, False, False
    return obj, True, repaired_flag


def _extract_json_obj(text: str):
    obj, ok, _repaired = _extract_json_obj_ex(text)
    return obj, ok


def parse_kpi_response(text: str) -> tuple:
    """Parse one extraction reply: (kpi items, diagram dict-or-None,
    parsed-ok). A reply that parses to no KPIs and no diagram is a
    real answer (the release has nothing), distinct from a garbled
    reply (parsed-ok False) — the chain treats them differently."""
    obj, ok = _extract_json_obj(text)
    if not ok:
        return [], None, False
    items = obj.get("kpis", obj.get("metrics", []))
    if not isinstance(items, list):
        items = []
    diagram = obj.get("diagram")
    if not isinstance(diagram, dict):
        diagram = None
    return items, diagram, True


def parse_diagram_response(text: str) -> tuple:
    """Parse one diagram reply (Batch 40 split): (diagram
    dict-or-None, parsed-ok)."""
    obj, ok = _extract_json_obj(text)
    if not ok:
        return None, False
    diagram = obj.get("diagram")
    if not isinstance(diagram, dict):
        return None, True
    return diagram, True


def parse_kpi_json(text: str) -> list:
    """Items only (parse_kpi_response's first element)."""
    return parse_kpi_response(text)[0]


DIAGRAM_ROLES = {"payer", "user", "company", "partner"}


def _clean_label(value, max_words: int, allow_empty: bool):
    """A diagram label: word-capped, digit-free (the no-numbers
    rule — a label like "250 shops" would smuggle a figure into
    an unverified visual). None when invalid."""
    t = str(value or "").strip()
    if not t and not allow_empty:
        return None
    if re.search(r"\d", t):
        return None
    words = t.split()
    if len(words) > max_words:
        return None
    if not words and not allow_empty:
        return None
    return t


def validate_diagram(spec) -> dict | None:
    """Validate + salvage a diagram spec. Invalid nodes/edges are
    dropped (edges referencing dropped nodes go with them); the
    result must still have at least 2 nodes, at least 1 edge, and
    exactly one company node, or there is no diagram at all.
    The spec's icon field, if any, is dropped: the role fixes the
    icon at render time, so the model cannot invent icon names."""
    if not isinstance(spec, dict):
        return None
    nodes_in = spec.get("nodes", [])
    edges_in = spec.get("edges", [])
    if not isinstance(nodes_in, list) or not isinstance(edges_in, list):
        return None
    nodes, seen = [], set()
    for n in nodes_in[:8]:
        if not isinstance(n, dict):
            continue
        nid = str(n.get("id", "")).strip()
        role = str(n.get("role", "")).strip().lower().replace("_", "-")
        role = {"partner-channel": "partner"}.get(role, role)
        label = _clean_label(n.get("label", ""), 3, allow_empty=False)
        if not nid or nid in seen or role not in DIAGRAM_ROLES or label is None:
            continue
        seen.add(nid)
        nodes.append({"id": nid, "label": label, "role": role})
    if sum(1 for n in nodes if n["role"] == "company") != 1:
        return None
    edges = []
    for e in edges_in[:10]:
        if not isinstance(e, dict):
            continue
        f = str(e.get("from", "")).strip()
        t = str(e.get("to", "")).strip()
        kind = str(e.get("kind", "")).strip().lower()
        label = _clean_label(e.get("label", ""), 4, allow_empty=True)
        if f not in seen or t not in seen or kind not in ("money", "value") or label is None:
            continue
        edges.append({"from": f, "to": t, "kind": kind, "label": label or ""})
    if len(nodes) < 2 or not edges:
        return None
    return {"nodes": nodes, "edges": edges}


def pick_earnings_8k(recent: dict, quarter_end_iso: str):
    """Earliest 8-K filed after quarter_end and within 75 days,
    from a submissions 'recent' block ({form, filingDate,
    accessionNumber} parallel lists). None when nothing fits.
    Batch 65: foreign private issuers file 6-K, not 8-K — when
    no 8-K fits, fall back to the earliest 6-K in the same
    window (its Exhibit 99.1 is the results release)."""
    try:
        from datetime import date, timedelta
        qe = date.fromisoformat(quarter_end_iso)
    except (ValueError, TypeError):
        return None
    forms = recent.get("form", []) or []
    dates = recent.get("filingDate", []) or []
    accs = recent.get("accessionNumber", []) or []
    for want in ("8-K", "6-K"):
        best = None
        for f, d, a in zip(forms, dates, accs):
            if f != want:
                continue
            try:
                fd = date.fromisoformat(d)
            except (ValueError, TypeError):
                continue
            if qe < fd <= qe + timedelta(days=75):
                if best is None or fd < best[0]:
                    best = (fd, a)
        if best is not None:
            return best[1]
    return None


async def fetch_release_text_async(ticker: str, quarter_end_iso: str,
                                   fetch_json=None, fetch_text=None):
    """(stripped release text, exhibit URL) for the quarter's
    earnings 8-K exhibit 99.1, or (None, "") when anything is
    missing. fetch_* are injectable for tests."""
    cik = await cik_for_ticker_async(ticker, fetch_json=fetch_json)
    if fetch_json is None:
        fetch_json = _afetch_json
    if fetch_text is None:
        fetch_text = _afetch_text
    if not cik:
        return None, ""
    subs = await fetch_json(f"https://data.sec.gov/submissions/CIK{cik:010d}.json",
                            headers=EDGAR_HEADERS)
    accession = pick_earnings_8k((subs.get("filings", {}) or {}).get("recent", {}), quarter_end_iso)
    if not accession:
        return None, ""
    base = f"https://www.sec.gov/Archives/edgar/data/{cik}/{accession.replace('-', '')}/"
    index = await fetch_json(base + "index.json", headers=EDGAR_HEADERS)
    for name in exhibit_991_candidates((index.get("directory", {}) or {}).get("item", [])):
        raw = await fetch_text(base + name, headers=EDGAR_HEADERS)
        stripped = strip_html(raw)
        if len(stripped) > 2000:
            return stripped, base + name
    return None, ""


def _sync_get_json(url: str):
    req = urllib.request.Request(url, headers=EDGAR_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
            return json.loads(raw)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"EDGAR HTTP {e.code} for {url}") from None


def _sync_get_text(url: str) -> str:
    req = urllib.request.Request(url, headers=EDGAR_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
            return raw.decode("utf-8", errors="ignore")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"EDGAR HTTP {e.code} for {url}") from None


def fetch_release_text_sync(ticker: str, quarter_end_iso: str):
    """Sync twin of fetch_release_text_async (Docker path)."""
    cik = cik_for_ticker_sync(ticker)
    if not cik:
        return None, ""
    subs = _sync_get_json(f"https://data.sec.gov/submissions/CIK{cik:010d}.json")
    accession = pick_earnings_8k((subs.get("filings", {}) or {}).get("recent", {}), quarter_end_iso)
    if not accession:
        return None, ""
    base = f"https://www.sec.gov/Archives/edgar/data/{cik}/{accession.replace('-', '')}/"
    index = _sync_get_json(base + "index.json")
    for name in exhibit_991_candidates((index.get("directory", {}) or {}).get("item", [])):
        stripped = strip_html(_sync_get_text(base + name))
        if len(stripped) > 2000:
            return stripped, base + name
    return None, ""


def _settle_kpis_reply(text: str, release_text: str, allow_empty: bool = True,
                       quarter_end_iso: str = ""):
    """Phase-1 settle (Batch 40 split): (settled?, valid_items).
    Settled when the reply yields valid KPIs. A clean-empty parse
    settles only when allow_empty: the first model that returns
    successfully must never settle on empty — a small model often
    misses KPIs the next model finds (Batch 36: BROS's release has
    KPIs, but the chain stopped after one empty reply). Unsettled
    when the reply is garbled or everything in it fails validation
    (try the next model). The diagram is a separate phase now, so
    this function never looks at it."""
    obj, ok, repaired = _extract_json_obj_ex(text)
    if not ok:
        return False, None
    items = obj.get("kpis", obj.get("metrics", []))
    if not isinstance(items, list):
        return False, None  # malformed, not a clean empty
    valid = validate_kpis(items, release_text, quarter_end_iso)
    if valid:
        return True, valid
    if items == []:
        # A8: accept the FIRST clean empty (saves a whole leg);
        # a repaired or truncated-looking reply (does not end
        # in the closing brace) is not clean — try next leg.
        cleaned = re.sub(r"```(?:json)?", "", text or "").strip()
        clean = not repaired and cleaned.endswith("}")
        return (True, []) if (allow_empty and clean) else (False, None)
    return False, None


async def extract_kpis_async(release_text: str, llm_call=None, ai=None, api_key: str = "",
                             debug: dict | None = None, quarter_end_iso: str = ""):
    """Two-phase extraction down the story chain (Workers AI, then
    gateway models, then direct OpenRouter), returning
    (kpi items, diagram-or-None). Phase 1 extracts KPIs alone;
    phase 2 draws the diagram from the extracted KPIs, best-effort,
    on the legs from the KPI winner onward. Batch 40 split: the
    combined prompt's long JSON output timed out on Workers AI
    (60s) while the story prompt completes, so each half runs
    apart and finishes inside the timeout. No deterministic
    fallback: no KPIs and no diagram is a valid, hiding result.
    debug (optional dict, filled in place, Batches 38-39):
    {replies, settled_on, last_parse_ok, last_reply_head, errors,
    diagram} — replies counts phase-1 returns only."""
    started = time.monotonic()
    system, user = kpi_prompt(release_text)
    # Batch 36: allow_empty turns on only from the SECOND model
    # that returns successfully — a single empty verdict never
    # ends the chain. `replies` counts successful returns only:
    # a timeout or provider error does not count as an opinion.
    replies = 0
    last_text = ""
    last_ok = False

    def _note(text):
        nonlocal last_text, last_ok
        last_text = text or ""
        last_ok = parse_kpi_response(last_text)[2]
        if debug is not None:
            debug["replies"] = replies
            debug["last_parse_ok"] = last_ok
            debug["last_reply_head"] = last_text[:200]

    def _fail(leg, exc):
        # Batch 39: record HOW each leg failed (timeout vs instant
        # error vs auth) — error strings name the failure, never
        # a secret.
        if debug is not None:
            debug.setdefault("errors", []).append(
                {"leg": leg, "error": f"{type(exc).__name__}: {exc}"[:160]})

    # Ordered legs: (name, async call, timeout). Phase 2 resumes
    # from the phase-1 winner, so the legs list is built once.
    # A3/A6: legs are (name, fn(s,u,max_tokens), timeout),
    # capped at 4 total: Workers AI + 2 gateway + 1 direct
    # (direct-only runs keep the full 3-model chain).
    legs = []
    if ai is not None:
        legs.append(("workers_ai",
                     lambda s, u, mt: call_workers_ai(ai, WORKERS_AI_MODEL, s, u, max_tokens=mt),
                     WORKERS_AI_TIMEOUT_S))
        for m in MODELS[:2]:
            legs.append((f"gateway:{m}",
                         lambda s, u, mt, m=m: call_gateway_binding(ai, m, s, u, max_tokens=mt),
                         GATEWAY_TIMEOUT_S))
    openrouter_caller = None
    if llm_call is not None or api_key:
        openrouter_caller = llm_call or (
            lambda model, s, u, mt=KPI_MAX_TOKENS:
            _call_openrouter_async(model, s, u, api_key, max_tokens=mt))
        direct = MODELS[:1] if ai is not None else MODELS
        for m in direct:
            if llm_call is not None:
                legs.append((f"openrouter:{m}",
                             lambda s, u, mt, m=m: openrouter_caller(m, s, u),
                             MODEL_LEG_TIMEOUT_S))
            else:
                legs.append((f"openrouter:{m}",
                             lambda s, u, mt, m=m: openrouter_caller(m, s, u, mt),
                             MODEL_LEG_TIMEOUT_S))
    legs = legs[:4]

    # Phase 1: KPIs alone.
    items = None
    winner = None
    for idx, (leg, fn, timeout) in enumerate(legs):
        try:
            result = await asyncio.wait_for(fn(system, user, KPI_MAX_TOKENS), timeout=timeout)
            replies += 1
            _note((result or {}).get("text", ""))
            settled, valid = _settle_kpis_reply(last_text, release_text, allow_empty=True, quarter_end_iso=quarter_end_iso)
            if settled:
                items = valid
                winner = idx
                break
        except Exception as exc:
            _fail(leg, exc)
            continue
    if items is None:
        if debug is not None:
            # No OpenRouter leg to try at all (and the AI legs, if
            # any, all failed) — the old "no_key" outcome.
            debug["settled_on"] = "no_key" if openrouter_caller is None else "exhausted"
            debug["replies"] = replies
        return [], None
    if debug is not None:
        debug["settled_on"] = "items" if items else "empty"

    # Phase 2: diagram from the extracted KPIs, best-effort. A
    # failed diagram never loses the KPIs; it runs even on an
    # empty KPI settle (a release can have a clear business model
    # and no operating KPIs).
    # A7: diagram only when KPI items settled AND <50% of the
    # 40s step budget elapsed; single winner leg, 20s cap
    # (also bounded by remaining step budget).
    diagram = None
    elapsed = time.monotonic() - started
    if items and elapsed < 0.5 * WRITER_STEP_BUDGETS_S["kpi"]:
        dsystem, duser = diagram_prompt(items, release_text)
        leg, fn, _timeout = legs[winner]
        cap = min(20, max(1.0, WRITER_STEP_BUDGETS_S["kpi"] - elapsed))
        try:
            result = await asyncio.wait_for(fn(dsystem, duser, DIAGRAM_MAX_TOKENS), timeout=cap)
            draw_raw, ok = parse_diagram_response((result or {}).get("text", ""))
            if ok:
                diagram = validate_diagram(draw_raw)
        except Exception as exc:
            _fail(f"diagram:{leg}", exc)
    elif debug is not None:
        debug["diagram_skipped"] = "no_items" if not items else "budget" 
    if debug is not None:
        debug["diagram"] = "ok" if diagram is not None else "none"
    return items, diagram


async def _call_openrouter_async(model: str, system: str, user: str, api_key: str,
                                 max_tokens: int = KPI_MAX_TOKENS) -> dict:
    """Async twin of llm._call_openrouter (worker_http POST)."""
    from .worker_http import post_json
    payload = {"model": model,
               "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
               "temperature": 0.2, "max_tokens": max_tokens}
    headers = {"Authorization": f"Bearer {api_key}",
               "HTTP-Referer": "https://example.com/agent-mesh-earnings",
               "X-Title": "Agent Mesh Earnings"}
    body = await post_json("https://openrouter.ai/api/v1/chat/completions", payload, headers=headers)
    if isinstance(body, dict) and body.get("error"):
        err = body["error"]
        raise RuntimeError(f"OpenRouter error {err.get('code', '')}: {err.get('message', '')}")
    text = (body.get("choices") or [{}])[0].get("message", {}).get("content", "") or ""
    return {"text": text, "model": model}


def extract_kpis_sync(release_text: str, llm_call=None, api_key: str = "",
                      debug: dict | None = None, quarter_end_iso: str = ""):
    """Sync twin (Docker path): direct OpenRouter chain only,
    returning (kpi items, diagram-or-None). Same Batch 40
    two-phase split as the async twin. debug: same Batches 38-39
    telemetry dict, filled in place."""
    if llm_call is None and not api_key:
        if debug is not None:
            debug["settled_on"] = "no_key"
            debug["replies"] = 0
        return [], None
    started = time.monotonic()
    system, user = kpi_prompt(release_text)
    caller = llm_call or (lambda model, s, u, mt=KPI_MAX_TOKENS:
                          _call_openrouter(model, s, u, api_key, max_tokens=mt))
    # Batch 36: same rule as the async twin — a single empty
    # verdict never ends the chain; only the second successful
    # reply may settle on empty.
    replies = 0
    last_text = ""
    last_ok = False

    def _note(text):
        nonlocal last_text, last_ok
        last_text = text or ""
        last_ok = parse_kpi_response(last_text)[2]
        if debug is not None:
            debug["replies"] = replies
            debug["last_parse_ok"] = last_ok
            debug["last_reply_head"] = last_text[:200]

    def _fail(leg, exc):
        if debug is not None:
            debug.setdefault("errors", []).append(
                {"leg": leg, "error": f"{type(exc).__name__}: {exc}"[:160]})

    # Phase 1: KPIs alone.
    items = None
    winner = None
    for idx, model in enumerate(MODELS[:4]):
        try:
            result = caller(model, system, user) if llm_call is not None else caller(model, system, user, KPI_MAX_TOKENS)
            replies += 1
            _note((result or {}).get("text", ""))
            settled, valid = _settle_kpis_reply(last_text, release_text, allow_empty=True, quarter_end_iso=quarter_end_iso)
            if settled:
                items = valid
                winner = idx
                break
        except Exception as exc:
            _fail(f"openrouter:{model}", exc)
            continue
    if items is None:
        if debug is not None:
            debug["settled_on"] = "exhausted"
            debug["replies"] = replies
        return [], None
    if debug is not None:
        debug["settled_on"] = "items" if items else "empty"

    # Phase 2: diagram from the extracted KPIs, best-effort.
    diagram = None
    elapsed = time.monotonic() - started
    if items and elapsed < 0.5 * WRITER_STEP_BUDGETS_S["kpi"]:
        dsystem, duser = diagram_prompt(items, release_text)
        model = MODELS[winner]
        try:
            result = caller(model, dsystem, duser) if llm_call is not None else caller(model, dsystem, duser, DIAGRAM_MAX_TOKENS)
            draw_raw, ok = parse_diagram_response((result or {}).get("text", ""))
            if ok:
                diagram = validate_diagram(draw_raw)
        except Exception as exc:
            _fail(f"diagram:openrouter:{model}", exc)
    elif debug is not None:
        debug["diagram_skipped"] = "no_items" if not items else "budget" 
    if debug is not None:
        debug["diagram"] = "ok" if diagram is not None else "none"
    return items, diagram


async def kpis_for_pack_async(ticker: str, quarter_end_iso: str, llm_call=None,
                              ai=None, api_key: str = "", debug: dict | None = None):
    """Best-effort end-to-end async KPI step: (items, diagram,
    source_url). Any failure — no 8-K, no exhibit, no key, every
    model failing — yields ([], None, ""), never an exception, so
    the briefing stands. debug (optional dict, Batch 38) records
    the fetch outcome and the extraction telemetry."""
    try:
        text, url = await fetch_release_text_async(ticker, quarter_end_iso)
        if debug is not None:
            debug["fetched_chars"] = len(text or "")
            debug["fetched_url"] = url or ""
        if not text:
            if debug is not None:
                debug["settled_on"] = "no_text"
            return [], None, ""
        items, diagram = await extract_kpis_async(text, llm_call=llm_call, ai=ai, api_key=api_key, debug=debug, quarter_end_iso=quarter_end_iso)
        return items, diagram, url if (items or diagram is not None) else ""
    except Exception:
        if debug is not None:
            debug["settled_on"] = "error"
        return [], None, ""


def kpis_for_pack_sync(ticker: str, quarter_end_iso: str, llm_call=None, api_key: str = "",
                       debug: dict | None = None):
    """Best-effort sync twin."""
    try:
        text, url = fetch_release_text_sync(ticker, quarter_end_iso)
        if debug is not None:
            debug["fetched_chars"] = len(text or "")
            debug["fetched_url"] = url or ""
        if not text:
            if debug is not None:
                debug["settled_on"] = "no_text"
            return [], None, ""
        items, diagram = extract_kpis_sync(text, llm_call=llm_call, api_key=api_key, debug=debug, quarter_end_iso=quarter_end_iso)
        return items, diagram, url if (items or diagram is not None) else ""
    except Exception:
        if debug is not None:
            debug["settled_on"] = "error"
        return [], None, ""

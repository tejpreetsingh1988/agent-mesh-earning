"""Server-side briefing cache, in-flight dedupe and per-IP rate
limit logic for the Orchestrator Worker (build 20261219c).

Pure logic only — no I/O, no asyncio — so it is unit-testable
offline (tests/unit/test_run_cache.py). The Worker wiring lives
in apps/orchestrator/worker_main.py: an in-isolate instance of
each structure here, plus a durable copy of completed briefings
in the stream-log Worker's D1 (briefing_cache table) so a cache
hit survives isolate recycling. Every layer fails open: a cache
or limiter error must never block a briefing run.

Freshness semantics mirror the frontend's localStorage cache
(web/app.js CACHE_LATEST_MAX_AGE_MS / CACHE_MAX_AGE_MS): a
"latest quarter" briefing is reusable for 6 hours (a new quarter
can land any day), an explicitly requested quarter for 30 days
(that quarter's filing does not change). Cached responses are
labelled with additive `cached` / `cached_at` fields — existing
contracts are untouched.
"""
import re
import time

# TTLs in seconds, mirroring web/app.js freshness semantics.
TTL_LATEST_S = 6 * 60 * 60          # 6h, matches CACHE_LATEST_MAX_AGE_MS
TTL_QUARTER_S = 30 * 24 * 60 * 60   # 30d, matches CACHE_MAX_AGE_MS

# Per-IP run budget: 10 fresh pipeline runs per rolling 10
# minutes. Cache hits and deduped joins do not consume budget
# (they cost no upstream calls); only a run that actually starts
# the Scout->Writer pipeline counts.
RATE_LIMIT_MAX_RUNS = 10
RATE_LIMIT_WINDOW_S = 10 * 60

# Bound in-isolate memory: briefings are ~50-200KB of JSON each.
MAX_CACHE_ENTRIES = 64
MAX_RATE_LIMIT_IPS = 4096

_QUARTER_RE = re.compile(r"^Q([1-4])\s+(\d{4})$", re.IGNORECASE)
_QUARTER_ENDED_RE = re.compile(r"^quarter ended\s+(\d{4}-\d{2}-\d{2})$",
                               re.IGNORECASE)


def canonical_quarter(quarter) -> str:
    """Canonical quarter key, same rules as web/app.js
    canonicalQuarterKey: 'Q2 2026' / 'quarter ended 2026-07-26'
    normalized, anything else whitespace-collapsed as-is, empty
    means LATEST."""
    q = re.sub(r"\s+", " ", str(quarter or "").strip())
    m = _QUARTER_RE.match(q)
    if m:
        return f"Q{m.group(1)} {m.group(2)}"
    m = _QUARTER_ENDED_RE.match(q)
    if m:
        return f"quarter ended {m.group(1)}"
    return q or "LATEST"


def cache_key(ticker, quarter) -> str:
    """Cache/dedupe key for one briefing request."""
    return f"{str(ticker or '').strip().upper()}|{canonical_quarter(quarter)}"


def ttl_for_quarter(quarter) -> int:
    """Seconds a completed briefing for this request stays fresh."""
    return TTL_LATEST_S if canonical_quarter(quarter) == "LATEST" \
        else TTL_QUARTER_S


def is_fresh(stored_at, quarter, now=None) -> bool:
    """True when a briefing stored at epoch `stored_at` is still
    within its TTL. A stored_at in the future (clock skew beyond
    5 minutes, mirroring web/app.js cacheEntryExpired) or an
    unparseable value is never fresh."""
    try:
        stored = float(stored_at)
    except (TypeError, ValueError):
        return False
    now = time.time() if now is None else now
    if stored > now + 5 * 60:
        return False
    return now - stored <= ttl_for_quarter(quarter)


class BriefingCache:
    """In-isolate completed-briefing cache: key -> (stored_at,
    briefing dict). Bounded FIFO eviction; expiry checked on
    read against the request's quarter TTL."""

    def __init__(self, max_entries=MAX_CACHE_ENTRIES):
        self._entries = {}
        self._max = max_entries

    def get(self, ticker, quarter, now=None):
        """(briefing, stored_at) on a fresh hit, else None.
        Expired entries are dropped on sight."""
        key = cache_key(ticker, quarter)
        entry = self._entries.get(key)
        if entry is None:
            return None
        stored_at, briefing = entry
        if not is_fresh(stored_at, quarter, now=now):
            self._entries.pop(key, None)
            return None
        return briefing, stored_at

    def put(self, ticker, quarter, briefing, now=None):
        if not isinstance(briefing, dict) or not briefing:
            return
        key = cache_key(ticker, quarter)
        self._entries.pop(key, None)
        self._entries[key] = (time.time() if now is None else now, briefing)
        while len(self._entries) > self._max:
            self._entries.pop(next(iter(self._entries)))

    def __len__(self):
        return len(self._entries)


class InFlight:
    """Registry of currently-running pipelines, keyed like the
    cache. Values are opaque to this module (the Worker stores
    its shared-run object); join() returns the existing run for
    a duplicate request instead of starting a second pipeline."""

    def __init__(self):
        self._runs = {}

    def join(self, ticker, quarter):
        """Existing in-flight run for this request, or None."""
        return self._runs.get(cache_key(ticker, quarter))

    def start(self, ticker, quarter, run):
        """Register `run`; returns the run that owns the key —
        the pre-existing one if a duplicate raced in first, so
        the caller joins it instead of running twice."""
        key = cache_key(ticker, quarter)
        existing = self._runs.get(key)
        if existing is not None:
            return existing
        self._runs[key] = run
        return run

    def finish(self, ticker, quarter, run):
        """Drop the registration, but only if `run` still owns
        the key (a newer run for the same key is never evicted
        by an older one's cleanup)."""
        key = cache_key(ticker, quarter)
        if self._runs.get(key) is run:
            self._runs.pop(key, None)

    def __len__(self):
        return len(self._runs)


class RateLimiter:
    """Per-IP sliding-window limiter over fresh pipeline runs.
    check() is read-only; record() consumes one slot. Splitting
    them lets the Worker check before the cache lookup (a limited
    IP still gets cache hits) and record only when a pipeline
    actually starts."""

    def __init__(self, max_runs=RATE_LIMIT_MAX_RUNS,
                 window_s=RATE_LIMIT_WINDOW_S,
                 max_ips=MAX_RATE_LIMIT_IPS):
        self._hits = {}
        self._max_runs = max_runs
        self._window_s = window_s
        self._max_ips = max_ips

    def _prune(self, ip, now):
        hits = [t for t in self._hits.get(ip, [])
                if now - t < self._window_s]
        if hits:
            self._hits[ip] = hits
        else:
            self._hits.pop(ip, None)
        return hits

    def retry_after(self, ip, now=None):
        """Seconds until this IP may start another fresh run, or
        None when it is within budget. Unknown/empty IP (local
        dev, missing header) is never limited — fail open."""
        if not ip:
            return None
        now = time.time() if now is None else now
        hits = self._prune(ip, now)
        if len(hits) < self._max_runs:
            return None
        return max(1, int(hits[0] + self._window_s - now) + 1)

    def record(self, ip, now=None):
        if not ip:
            return
        now = time.time() if now is None else now
        hits = self._prune(ip, now)
        hits.append(now)
        self._hits[ip] = hits
        while len(self._hits) > self._max_ips:
            self._hits.pop(next(iter(self._hits)))

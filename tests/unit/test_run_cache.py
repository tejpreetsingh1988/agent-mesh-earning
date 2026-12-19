"""Server cache + dedupe + rate limit (20261219c): pure logic
in mesh/run_cache.py and the agent_app 429 hook. Offline only —
no Worker, no network."""
import asyncio

from mesh.run_cache import (BriefingCache, InFlight, RateLimiter,
                            cache_key, canonical_quarter, is_fresh,
                            ttl_for_quarter, TTL_LATEST_S, TTL_QUARTER_S)

NOW = 1_800_000_000.0


def test_canonical_quarter_matches_frontend_rules():
    assert canonical_quarter("") == "LATEST"
    assert canonical_quarter(None) == "LATEST"
    assert canonical_quarter(" q2   2026 ") == "Q2 2026"
    assert canonical_quarter("Quarter Ended 2026-07-26") == \
        "quarter ended 2026-07-26"
    assert canonical_quarter("FY2026") == "FY2026"


def test_cache_key_normalizes_ticker_and_quarter():
    assert cache_key(" aapl ", "") == "AAPL|LATEST"
    assert cache_key("AAPL", "q1 2026") == cache_key("aapl", "Q1  2026")
    assert cache_key("AAPL", "") != cache_key("AAPL", "Q1 2026")


def test_ttl_latest_6h_quarter_30d():
    assert ttl_for_quarter("") == TTL_LATEST_S == 6 * 60 * 60
    assert ttl_for_quarter("Q1 2026") == TTL_QUARTER_S == 30 * 24 * 60 * 60


def test_is_fresh_boundaries_and_skew():
    assert is_fresh(NOW - TTL_LATEST_S, "", now=NOW)
    assert not is_fresh(NOW - TTL_LATEST_S - 1, "", now=NOW)
    # Same age is fresh for an explicit quarter (30d TTL).
    assert is_fresh(NOW - TTL_LATEST_S - 1, "Q1 2026", now=NOW)
    assert not is_fresh(NOW - TTL_QUARTER_S - 1, "Q1 2026", now=NOW)
    # Clock skew beyond 5 min / junk values never fresh.
    assert is_fresh(NOW + 60, "", now=NOW)
    assert not is_fresh(NOW + 3600, "", now=NOW)
    assert not is_fresh("junk", "", now=NOW)
    assert not is_fresh(None, "", now=NOW)


def test_briefing_cache_hit_expiry_and_eviction():
    cache = BriefingCache(max_entries=2)
    cache.put("AAPL", "", {"ticker": "AAPL"}, now=NOW)
    hit = cache.get("aapl", "", now=NOW + 60)
    assert hit == ({"ticker": "AAPL"}, NOW)
    # Expired entries miss and are dropped.
    assert cache.get("AAPL", "", now=NOW + TTL_LATEST_S + 1) is None
    assert len(cache) == 0
    # FIFO eviction at capacity; re-put refreshes position.
    cache.put("A", "", {"n": 1}, now=NOW)
    cache.put("B", "", {"n": 2}, now=NOW)
    cache.put("A", "", {"n": 3}, now=NOW)
    cache.put("C", "", {"n": 4}, now=NOW)
    assert cache.get("B", "", now=NOW) is None
    assert cache.get("A", "", now=NOW)[0] == {"n": 3}
    # Junk briefings are never stored.
    cache.put("D", "", None, now=NOW)
    cache.put("D", "", {}, now=NOW)
    assert cache.get("D", "", now=NOW) is None


def test_inflight_join_start_finish():
    inflight = InFlight()
    run1, run2 = object(), object()
    assert inflight.join("AAPL", "") is None
    assert inflight.start("AAPL", "", run1) is run1
    # A duplicate joins the existing run, never replaces it.
    assert inflight.join("aapl", "") is run1
    assert inflight.start("AAPL", "", run2) is run1
    # Different quarter is a different run.
    assert inflight.start("AAPL", "Q1 2026", run2) is run2
    # finish only evicts the owning run.
    inflight.finish("AAPL", "", run2)
    assert inflight.join("AAPL", "") is run1
    inflight.finish("AAPL", "", run1)
    assert inflight.join("AAPL", "") is None
    assert len(inflight) == 1


def test_rate_limiter_window_and_retry_after():
    limiter = RateLimiter(max_runs=3, window_s=600)
    ip = "203.0.113.7"
    assert limiter.retry_after(ip, now=NOW) is None
    for i in range(3):
        limiter.record(ip, now=NOW + i)
    retry = limiter.retry_after(ip, now=NOW + 10)
    assert retry is not None and 590 <= retry <= 601
    # Other IPs unaffected; window expiry frees the budget.
    assert limiter.retry_after("198.51.100.9", now=NOW + 10) is None
    assert limiter.retry_after(ip, now=NOW + 601) is None
    # Unknown IP fails open, record is a no-op.
    assert limiter.retry_after("", now=NOW) is None
    limiter.record("", now=NOW)
    assert limiter.retry_after("", now=NOW) is None


def test_agent_app_rate_limit_hook_429_and_fail_open():
    from fastapi.testclient import TestClient
    from mesh.agent_app import create_app

    async def handler(payload):
        return {"ok": True}

    def limited(request, payload):
        return 123

    client = TestClient(create_app("orchestrator", async_handler=handler,
                                   cors=True, rate_limit_fn=limited))
    resp = client.post("/tasks/send", json={"ticker": "AAPL"})
    assert resp.status_code == 429
    assert resp.headers["Retry-After"] == "123"
    body = resp.json()
    assert body["state"] == "failed"
    assert body["code"] == "rate_limited"
    assert body["retry_after_s"] == 123
    assert "Too many briefing runs" in body["error"]

    async def broken(request, payload):
        raise RuntimeError("limiter down")

    client = TestClient(create_app("orchestrator", async_handler=handler,
                                   cors=True, rate_limit_fn=broken))
    resp = client.post("/tasks/send", json={"ticker": "AAPL"})
    assert resp.status_code == 200
    assert resp.json()["state"] == "completed"


def test_shared_run_dedupe_and_cache_wiring_offline():
    """worker_main shared-run machinery with the pipeline stubbed:
    two concurrent identical requests run the pipeline once; the
    completed briefing is then a labelled cache hit."""
    import importlib.util
    import pathlib
    spec = importlib.util.spec_from_file_location(
        "worker_main",
        pathlib.Path(__file__).resolve().parents[2]
        / "apps/orchestrator/worker_main.py")
    wm = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wm)

    calls = []

    class FakeBriefing:
        def model_dump(self, mode="json"):
            return {"ticker": "ZZZZ", "quarter_label": "Q1 2026",
                    "withheld_count": 0, "story_model": "stub"}

    async def fake_pipeline(ticker, **kwargs):
        calls.append(ticker)
        await kwargs["on_event"]({"event": "scout_started"})
        await asyncio.sleep(0.05)
        return FakeBriefing()

    async def noop(*args, **kwargs):
        return None

    wm.run_briefing_async = fake_pipeline
    wm._save_checkpoint = noop
    wm._log_stream_event = noop
    wm._log_transcript = noop
    wm._emit_telemetry = noop

    async def fake_store(ticker, quarter, briefing):
        wm._CACHE.put(ticker, quarter, briefing)

    wm._cache_store = fake_store

    async def no_network(*args, **kwargs):
        raise RuntimeError("offline test: no D1 cache")
    wm.fetch_json = no_network

    async def scenario():
        run1, started1 = wm._start_or_join("ZZZZ", "")
        run2, started2 = wm._start_or_join("ZZZZ", "")
        assert started1 and not started2 and run1 is run2
        results = await asyncio.gather(wm._await_shared(run1),
                                       wm._await_shared(run2))
        assert results[0] == results[1]
        assert results[0]["ticker"] == "ZZZZ"
        assert len(calls) == 1  # pipeline ran once for two requests
        # Completed briefing is now a labelled cache hit.
        cached = await wm._cache_lookup("ZZZZ", "")
        assert cached["cached"] is True and cached["cached_at"]
        # Rate-limit hook: cache hit is free even over budget.
        for _ in range(20):
            wm._LIMITER.record("203.0.113.7")
        assert wm._LIMITER.retry_after("203.0.113.7") is not None

        class Req:
            headers = {"cf-connecting-ip": "203.0.113.7"}
            client = None
        assert await wm._post_rate_limit(Req(), {"ticker": "ZZZZ"}) is None
        assert await wm._post_rate_limit(Req(), {"ticker": "YYYY"}) \
            is not None

    asyncio.run(scenario())

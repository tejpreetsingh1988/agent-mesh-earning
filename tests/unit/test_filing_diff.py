"""Filing Diff: pair selection, section extraction, deterministic
paragraph diff, number highlighting data, unavailable states, and
the orchestrator route.  No live SEC calls in this file."""
import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import mesh.filing_diff as fd
from mesh.worker_http import WorkerHTTPError

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def clear_cache():
    fd._clear_filing_diff_cache()
    yield
    fd._clear_filing_diff_cache()


def recent(rows):
    """rows: (form, filed, period, accession, primary) newest first."""
    return {
        "form": [row[0] for row in rows],
        "filingDate": [row[1] for row in rows],
        "reportDate": [row[2] for row in rows],
        "accessionNumber": [row[3] for row in rows],
        "primaryDocument": [row[4] for row in rows],
        "size": [123456] * len(rows),
    }


def test_pair_selects_latest_10q_vs_prior_10q():
    pair = fd.select_filing_pair(789019, recent([
        ("8-K", "2026-12-01", "", "0001-26-000009", "event.htm"),
        ("10-Q", "2026-11-01", "2026-09-30", "0001-26-000008", "q3.htm"),
        ("10-K", "2026-08-01", "2026-06-30", "0001-26-000007", "annual.htm"),
        ("10-Q", "2026-05-01", "2026-03-31", "0001-26-000006", "q1.htm"),
    ]))
    assert pair["status"] == "ok"
    assert pair["form"] == "10-Q"
    assert pair["current"]["period_end"] == "2026-09-30"
    assert pair["previous"]["period_end"] == "2026-03-31"
    assert pair["current"]["accession"] == "0001-26-000008"
    assert pair["current"]["url"] == (
        "https://www.sec.gov/Archives/edgar/data/789019/"
        "000126000008/q3.htm")


def test_pair_selects_latest_10k_vs_prior_10k_when_annual_is_latest():
    pair = fd.select_filing_pair(320193, recent([
        ("10-K", "2026-11-01", "2026-09-26", "a3", "fy26.htm"),
        ("10-Q", "2026-08-01", "2026-06-27", "a2", "q3.htm"),
        ("10-K", "2025-11-01", "2025-09-27", "a1", "fy25.htm"),
    ]))
    assert pair["form"] == "10-K"
    assert pair["current"]["primary_document"] == "fy26.htm"
    assert pair["previous"]["primary_document"] == "fy25.htm"


def test_pair_supports_20f_vs_prior_20f():
    pair = fd.select_filing_pair(123, recent([
        ("6-K", "2026-08-01", "", "a3", "release.htm"),
        ("20-F", "2026-04-01", "2025-12-31", "a2", "fy25.htm"),
        ("20-F", "2025-04-01", "2024-12-31", "a1", "fy24.htm"),
    ]))
    assert pair["status"] == "ok"
    assert pair["form"] == "20-F"


def test_pair_unavailable_states_never_compare_unlike_forms():
    six_k = fd.select_filing_pair(123, recent([
        ("6-K", "2026-08-01", "", "a2", "release.htm"),
        ("6-K", "2026-05-01", "", "a1", "release2.htm"),
    ]))
    assert six_k["status"] == "unavailable"
    assert six_k["code"] == "foreign_6k_only"

    forty_f = fd.select_filing_pair(123, recent([
        ("40-F", "2026-03-01", "2025-12-31", "a2", "annual.htm"),
        ("6-K", "2026-02-01", "", "a1", "release.htm"),
    ]))
    assert forty_f["code"] == "foreign_40f"
    assert forty_f["current"]["form"] == "40-F"

    one = fd.select_filing_pair(123, recent([
        ("10-Q", "2026-11-01", "2026-09-30", "a2", "q.htm"),
        ("10-K", "2026-02-01", "2025-12-31", "a1", "k.htm"),
    ]))
    assert one["code"] == "insufficient_pair"
    assert one["current"]["form"] == "10-Q"


def test_newer_amendment_is_disclosed_not_substituted():
    pair = fd.select_filing_pair(123, recent([
        ("10-Q/A", "2026-11-15", "2026-09-30", "a4", "amended.htm"),
        ("10-Q", "2026-11-01", "2026-09-30", "a3", "q3.htm"),
        ("10-Q", "2026-08-01", "2026-06-30", "a2", "q2.htm"),
    ]))
    assert pair["status"] == "ok"
    assert pair["current"]["primary_document"] == "q3.htm"
    assert any("10-Q/A" in note for note in pair["limitations"])


def test_section_extraction_rejects_toc_and_page_headers():
    text = """
TABLE OF CONTENTS
ITEM 2. MANAGEMENT'S DISCUSSION AND ANALYSIS ........ 28
ITEM 3. QUANTITATIVE AND QUALITATIVE DISCLOSURES ABOUT MARKET RISK ........ 40
ITEM 1A. RISK FACTORS ........ 43

PART I
ITEM 2.
MANAGEMENT'S DISCUSSION AND ANALYSIS OF FINANCIAL CONDITION AND RESULTS OF OPERATIONS

Revenue increased because customer demand remained strong across every major segment during the quarter.

PART I
42

Operating expenses increased as the company invested in data center capacity and product development.

ITEM 3. QUANTITATIVE AND QUALITATIVE DISCLOSURES ABOUT MARKET RISK

Foreign exchange movements could affect reported revenue and operating income in future periods.

PART II
ITEM 1A. RISK FACTORS

Supply constraints could affect product availability, component costs, and customer delivery schedules.

Item 2. Unregistered Sales of Equity Securities and Use of Proceeds

None during the period covered by this report.
"""
    sections = fd.extract_sections(text, "10-Q")
    assert "Revenue increased" in sections["mda"]["text"]
    assert "Operating expenses increased" in sections["mda"]["text"]
    assert "Foreign exchange" not in sections["mda"]["text"]
    assert "Supply constraints" in sections["risk_factors"]["text"]
    assert "Unregistered" not in sections["risk_factors"]["text"]


def test_section_extraction_handles_merged_table_of_contents_heading():
    # COST merges page furniture into the heading line; the Item 2
    # boundary must still end Risk Factors instead of leaking the
    # share-repurchase table into it.
    text = """
PART II
Item 1A—Risk Factors

There have been no material changes in our risk factors from those disclosed in our Annual Report on Form 10-K for the fiscal year ended August 30, 2026.

Table of Contents Item 2—Unregistered Sales of Equity Securities and Use of Proceeds

The following table sets forth information on our common stock repurchase activity for the first quarter.
"""
    sections = fd.extract_sections(text, "10-Q")
    assert "no material changes" in sections["risk_factors"]["text"]
    assert "Unregistered" not in sections["risk_factors"]["text"]
    assert "repurchase activity" not in sections["risk_factors"]["text"]


def test_diff_detects_added_removed_changed_and_unchanged():
    old = """Revenue was $10 million and operating margin was 20% during the quarter.

Liquidity remained strong with cash and investments of $5 billion available for operations.

The company expects capital spending to remain elevated while new capacity is installed."""
    new = """Revenue was $12 million and operating margin was 22% during the quarter.

A restructuring program is expected to reduce annual operating costs by $300 million.

The company expects capital spending to remain elevated while new capacity is installed."""
    diff = fd.diff_section_texts(old, new, "mda", "MD&A")
    assert diff["counts"] == {
        "unchanged": 1, "added": 1, "removed": 1, "changed": 1}
    changed = next(item for item in diff["changes"] if item["type"] == "changed")
    assert changed["numbers_removed"] == ["$10 million", "20%"]
    assert changed["numbers_added"] == ["$12 million", "22%"]
    for span in changed["number_spans_old"]:
        assert changed["old_text"][span["start"]:span["end"]] == span["text"]
    for span in changed["number_spans_new"]:
        assert changed["new_text"][span["start"]:span["end"]] == span["text"]
    assert diff["number_change_paragraphs"] == 1
    assert diff["word_churn"] > 0


def test_diff_caps_returned_changes_but_keeps_full_counts():
    old = "Baseline disclosure remained unchanged for this comparison period."
    new = "\n\n".join(
        [old] + [
            f"New disclosure paragraph {index} describes a distinct operational "
            f"development with revenue of ${index + 10} million and detailed context."
            for index in range(100)
        ])
    diff = fd.diff_section_texts(old, new, "risk_factors", "Risk Factors")
    assert diff["counts"]["added"] == 100
    assert diff["total_changes"] == 100
    assert diff["returned_changes"] <= fd.MAX_RETURNED_PER_SECTION
    assert diff["changes_truncated"] is True


def test_missing_section_is_labelled_not_fabricated():
    current = """
ITEM 2. MANAGEMENT'S DISCUSSION AND ANALYSIS
Revenue increased during the quarter because demand improved across the principal product categories.

ITEM 1A. RISK FACTORS
Cybersecurity incidents could disrupt operations and harm customer confidence in future periods.
"""
    previous = """
ITEM 2. MANAGEMENT'S DISCUSSION AND ANALYSIS
Revenue decreased during the prior quarter because demand weakened across the principal product categories.
"""
    payload = fd.build_filing_diff_payload(
        "TEST", "Test Corp", 123,
        {"form": "10-Q"}, {"form": "10-Q"}, current, previous)
    assert payload["status"] == "ok"
    risk = next(section for section in payload["sections"]
                if section["key"] == "risk_factors")
    assert risk["status"] == "missing_previous"
    assert risk["changes"] == []
    assert "no added-text diff is fabricated" in risk["note"]


def test_html_to_text_preserves_paragraphs_and_neutralizes_markup():
    raw = """
    <html><head><title>Ignore</title><script>evil()</script></head>
    <body><ix:header>hidden xbrl</ix:header>
    <div>Rev<span>enue</span> was &lt;script&gt;alert(1)&lt;/script&gt; $10&nbsp;million.</div>
    <table><tr><td>Revenue</td><td>$10</td></tr><tr><td>Margin</td><td>20%</td></tr></table>
    </body></html>
    """
    text = fd.html_to_text(raw)
    assert "Revenue was <script>alert(1)</script> $10 million." in text
    assert "evil" not in text
    assert "hidden xbrl" not in text
    assert "Revenue | $10" in text


def test_frontend_never_injects_filing_text_as_html():
    js = (ROOT / "web" / "filing-diff.js").read_text()
    assert ".innerHTML" not in js
    assert "textContent" in js
    assert "safeHttpUrl" in js
    assert 'url.protocol === "http:"' in js
    assert 'url.protocol === "https:"' in js


def _fake_company(monkeypatch, rows):
    async def fake_facts(ticker):
        return {
            "ticker": ticker,
            "company_name": "Test Corp",
            "cik": 123,
            "cik_padded": "0000000123",
        }

    async def fake_submissions(padded):
        assert padded == "0000000123"
        return {"filings": {"recent": recent(rows)}}

    monkeypatch.setattr(fd, "async_get_company_facts", fake_facts)
    monkeypatch.setattr(fd, "_submissions", fake_submissions)


def _filing_html(revenue):
    filler = "\n".join(
        f"<p>Operating context paragraph {index} explains customer demand, "
        "capacity investment, pricing, and segment performance in enough "
        "detail for section extraction and comparison.</p>"
        for index in range(35))
    return f"""
    <html><body>
    <div>PART I</div>
    <div>ITEM 2. MANAGEMENT'S DISCUSSION AND ANALYSIS</div>
    <p>Revenue was ${revenue} million and operating margin improved during the quarter.</p>
    {filler}
    <div>ITEM 4. CONTROLS AND PROCEDURES</div>
    <p>Management evaluated disclosure controls and concluded that they were effective.</p>
    <div>PART II</div>
    <div>ITEM 1. LEGAL PROCEEDINGS</div>
    <p>The company is involved in ordinary legal proceedings arising in the normal course of business.</p>
    <div>ITEM 1A. RISK FACTORS</div>
    <p>Supply constraints and cybersecurity incidents could affect operations and customer confidence.</p>
    <div>ITEM 2. UNREGISTERED SALES OF EQUITY SECURITIES</div>
    <p>None.</p>
    </body></html>
    """.encode()


def test_async_diff_and_cache(monkeypatch):
    _fake_company(monkeypatch, [
        ("10-Q", "2026-11-01", "2026-09-30", "a2", "current.htm"),
        ("10-Q", "2026-08-01", "2026-06-30", "a1", "previous.htm"),
    ])
    calls = []

    async def fake_fetch(url, headers=None, timeout=30):
        calls.append(url)
        assert headers["User-Agent"] == fd.edgar_mod.UA
        return _filing_html(12 if "current" in url else 10)

    monkeypatch.setattr(fd, "fetch_bytes", fake_fetch)
    first = asyncio.run(fd.filing_diff_cached("test"))
    second = asyncio.run(fd.filing_diff_cached("TEST"))
    assert first["status"] == "ok"
    assert first["summary"]["sections_compared"] >= 4
    assert first["summary"]["changed"] >= 1
    assert first["cache_hit"] is False
    assert second["cache_hit"] is True
    assert len(calls) == 2


def test_async_foreign_unavailable(monkeypatch):
    _fake_company(monkeypatch, [
        ("6-K", "2026-08-01", "", "a2", "release.htm"),
        ("6-K", "2026-05-01", "", "a1", "release2.htm"),
    ])
    payload = asyncio.run(fd.filing_diff_for_ticker("TEST"))
    assert payload["status"] == "unavailable"
    assert payload["reason"]["code"] == "foreign_6k_only"
    assert "error" not in payload


def test_async_oversized_document_is_unavailable(monkeypatch):
    _fake_company(monkeypatch, [
        ("10-Q", "2026-11-01", "2026-09-30", "a2", "current.htm"),
        ("10-Q", "2026-08-01", "2026-06-30", "a1", "previous.htm"),
    ])
    monkeypatch.setattr(fd, "MAX_DOCUMENT_BYTES", 100)

    async def fake_fetch(url, headers=None, timeout=30):
        return b"x" * 101

    monkeypatch.setattr(fd, "fetch_bytes", fake_fetch)
    payload = asyncio.run(fd.filing_diff_for_ticker("TEST"))
    assert payload["status"] == "unavailable"
    assert payload["reason"]["code"] == "oversized_document"
    assert payload["current"]["url"].startswith("https://www.sec.gov/")


def test_async_sec_rate_limit_is_retryable_error(monkeypatch):
    async def fake_facts(ticker):
        raise WorkerHTTPError(429, "https://www.sec.gov/files/company_tickers.json")

    monkeypatch.setattr(fd, "async_get_company_facts", fake_facts)
    payload = asyncio.run(fd.filing_diff_for_ticker("TEST"))
    assert payload["status"] == "error"
    assert payload["reason"]["code"] == "sec_rate_limited"
    assert payload["reason"]["retryable"] is True
    assert payload["error"]


def test_document_fetch_cancelled_error_is_retried(monkeypatch):
    # Live Dec 24, 2026: first loads died as Cloudflare 1101 at
    # 45.4-46.4s, exactly the old fetch timeout.  In the Python
    # Worker a wait_for-cancelled pyfetch can surface as
    # CancelledError (BaseException), escaping fetch_bytes'
    # retry loop and every except-Exception handler.  The
    # filing-diff wrapper must treat it as a fetch timeout and
    # retry, not die.
    _fake_company(monkeypatch, [
        ("10-Q", "2026-11-01", "2026-09-30", "a2", "current.htm"),
        ("10-Q", "2026-08-01", "2026-06-30", "a1", "previous.htm"),
    ])
    monkeypatch.setattr(fd, "DOC_FETCH_RETRY_DELAYS_S", (0, 0))
    attempts = {"current": 0, "previous": 0}

    async def flaky_fetch(url, headers=None, timeout=30):
        assert timeout == fd.DOC_FETCH_TIMEOUT_S
        role = "current" if "current" in url else "previous"
        attempts[role] += 1
        if attempts[role] == 1:
            raise asyncio.CancelledError()
        return _filing_html(12 if role == "current" else 10)

    monkeypatch.setattr(fd, "fetch_bytes", flaky_fetch)
    payload = asyncio.run(fd.filing_diff_for_ticker("TEST"))
    assert payload["status"] == "ok"
    assert attempts == {"current": 2, "previous": 2}


def test_document_fetch_cancel_exhaustion_is_retryable_error(monkeypatch):
    _fake_company(monkeypatch, [
        ("10-Q", "2026-11-01", "2026-09-30", "a2", "current.htm"),
        ("10-Q", "2026-08-01", "2026-06-30", "a1", "previous.htm"),
    ])
    monkeypatch.setattr(fd, "DOC_FETCH_RETRY_DELAYS_S", (0, 0))
    calls = []

    async def hanging_fetch(url, headers=None, timeout=30):
        calls.append(url)
        raise asyncio.CancelledError()

    monkeypatch.setattr(fd, "fetch_bytes", hanging_fetch)
    payload = asyncio.run(fd.filing_diff_for_ticker("TEST"))
    assert payload["status"] == "error"
    assert payload["reason"]["code"] == "sec_timeout"
    assert payload["reason"]["retryable"] is True
    # Bounded: DOC_FETCH_ATTEMPTS per document, both documents.
    assert len(calls) == 2 * fd.DOC_FETCH_ATTEMPTS


def test_metadata_cancelled_error_is_retryable_error(monkeypatch):
    async def cancelled_facts(ticker):
        raise asyncio.CancelledError()

    monkeypatch.setattr(fd, "DOC_FETCH_RETRY_DELAYS_S", (0, 0))
    monkeypatch.setattr(fd, "async_get_company_facts", cancelled_facts)
    payload = asyncio.run(fd.filing_diff_for_ticker("TEST"))
    assert payload["status"] == "error"
    assert payload["reason"]["code"] == "sec_timeout"
    assert payload["reason"]["retryable"] is True


def test_extract_sections_pre_cleaned_matches_default():
    raw = """
    <html><body>
    <div>ITEM 2. MANAGEMENT'S DISCUSSION AND ANALYSIS</div>
    <p>Revenue increased during the quarter because demand improved
    across the principal product categories and regions.</p>
    <div>ITEM 1A. RISK FACTORS</div>
    <p>Cybersecurity incidents could disrupt operations and harm
    customer confidence in future periods.</p>
    </body></html>
    """
    cleaned = fd.html_to_text(raw)
    default = fd.extract_sections(cleaned, "10-Q")
    fast = fd.extract_sections(cleaned, "10-Q", pre_cleaned=True)
    assert {key: section["text"] for key, section in fast.items()} == {
        key: section["text"] for key, section in default.items()}


def test_orchestrator_route_cache_head_and_validation(monkeypatch):
    import apps.orchestrator.worker_main as worker_main

    calls = []

    async def fake_diff(ticker):
        calls.append(ticker)
        if ticker == "BAD!":
            raise ValueError("Enter a valid ticker symbol.")
        return {"status": "ok", "ticker": ticker, "sections": []}

    monkeypatch.setattr(worker_main, "filing_diff_cached", fake_diff)
    client = TestClient(worker_main.app)

    response = client.get("/filing-diff?ticker=MSFT")
    assert response.status_code == 200
    assert response.json()["ticker"] == "MSFT"
    assert "max-age=21600" in response.headers["cache-control"]
    assert response.headers["etag"]

    head = client.head("/filing-diff?ticker=MSFT")
    assert head.status_code == 200
    assert calls == ["MSFT"]  # HEAD must not trigger SEC work.

    invalid = client.get("/filing-diff?ticker=BAD!")
    assert invalid.status_code == 400
    assert invalid.json()["reason"]["code"] == "invalid_ticker"

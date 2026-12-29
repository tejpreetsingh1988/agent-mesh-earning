"""Disclosure & Filing Cadence Tracker: lags, gaps, flags.

Fixtures only — a synthetic SEC submissions payload, no live SEC.
"""
import asyncio
from datetime import date

import pytest

from mesh.filing_cadence import (
    build_filing_cadence_payload,
    filing_cadence_cached,
)

TODAY = date(2026, 12, 29)
CIK = 789019


def _submissions(rows, archive_files=None, name="MICROSOFT CORP"):
    """rows: list of dicts newest first, as filings.recent orders
    them.  Builds the parallel-array shape the SEC feed uses."""
    recent = {
        "form": [], "filingDate": [], "reportDate": [],
        "accessionNumber": [], "primaryDocument": [],
        "primaryDocDescription": [], "items": [],
    }
    for i, row in enumerate(rows):
        recent["form"].append(row["form"])
        recent["filingDate"].append(row["filed"])
        recent["reportDate"].append(row.get("report", ""))
        recent["accessionNumber"].append(
            row.get("accession", f"0000789019-26-{i:06d}"))
        recent["primaryDocument"].append(
            row.get("primary", f"doc{i}.htm"))
        recent["primaryDocDescription"].append(row.get("desc", ""))
        recent["items"].append(row.get("items", ""))
    return {"name": name,
            "filings": {"recent": recent,
                        "files": archive_files or []}}


def _domestic_rows():
    """12 periodic reports, lag 30d for the newest 4 and 40d for
    the earlier 8 (trend: faster), each with an Item 2.02 release
    20 days after period end (10-20 days before the report)."""
    rows = []
    periods = [
        ("10-Q", "2026-09-30"), ("10-K", "2026-06-30"),
        ("10-Q", "2026-03-31"), ("10-Q", "2025-12-31"),
        ("10-Q", "2025-09-30"), ("10-K", "2025-06-30"),
        ("10-Q", "2025-03-31"), ("10-Q", "2024-12-31"),
        ("10-Q", "2024-09-30"), ("10-K", "2024-06-30"),
        ("10-Q", "2024-03-31"), ("10-Q", "2023-12-31"),
    ]
    from datetime import timedelta
    for idx, (form, end) in enumerate(periods):
        end_d = date.fromisoformat(end)
        lag = 30 if idx < 4 else 40
        rows.append({"form": form, "report": end,
                     "filed": (end_d + timedelta(days=lag)).isoformat()})
        rows.append({"form": "8-K", "report": "",
                     "items": "2.02,9.01",
                     "filed": (end_d + timedelta(days=20)).isoformat()})
    rows.sort(key=lambda r: r["filed"], reverse=True)
    return rows


def _payload(rows=None, **kwargs):
    return build_filing_cadence_payload(
        "MSFT", "MICROSOFT CORP", CIK,
        _submissions(rows if rows is not None else _domestic_rows(),
                     **kwargs),
        today=TODAY)


def test_ok_payload_lags_median_and_trend():
    p = _payload()
    assert p["status"] == "ok"
    assert p["filer_kind"] == "domestic"
    assert p["window"]["periodic_shown"] == 12
    assert p["summary"]["median_lag_days"] == 40
    assert p["summary"]["latest_lag_days"] == 30
    assert p["summary"]["median_lag_10q_days"] == 40
    trend = p["summary"]["trend"]
    assert trend["direction"] == "faster"
    assert trend["recent_median_days"] == 30
    assert trend["earlier_median_days"] == 40
    assert trend["delta_days"] == -10
    latest = p["periodic_reports"][0]
    assert latest["form"] == "10-Q"
    assert latest["report_date"] == "2026-09-30"
    assert latest["filed_date"] == "2026-10-30"
    assert latest["lag_days"] == 30
    assert latest["lag_vs_median_days"] == -10
    assert latest["url"].startswith(
        "https://www.sec.gov/Archives/edgar/data/789019/")
    assert latest["index_url"].endswith("-index.htm")


def test_earnings_release_matching_and_gap():
    p = _payload()
    latest = p["periodic_reports"][0]
    release = latest["earnings_release"]
    assert release is not None
    assert release["filed_date"] == "2026-10-20"
    assert release["gap_days"] == 20
    assert release["days_before_periodic_filed"] == 10
    assert p["summary"]["earnings_releases_matched"] == 12
    assert p["summary"]["median_earnings_gap_days"] == 20
    first = p["earnings_releases"][0]
    assert first["matched_period_end"] == "2026-09-30"
    assert first["gap_days"] == 20
    assert {it["code"] for it in first["items"]} == {"2.02", "9.01"}


def test_eightk_item_mix_trailing_12m_with_labels():
    p = _payload()
    mix = p["eightk_items_12m"]
    # Releases filed 2026-01-20, 2026-04-20, 2026-07-20,
    # 2026-10-20 fall in the trailing 365 days to 2026-12-29.
    assert mix["total_8k_filings"] == 4
    by_code = {it["code"]: it for it in mix["items"]}
    assert by_code["2.02"]["count"] == 4
    assert by_code["2.02"]["label"] == \
        "Results of operations (earnings)"
    assert by_code["9.01"]["label"] == \
        "Financial statements and exhibits"
    assert by_code["2.02"]["latest_url"].startswith("https://")


def test_frequency_groups_sum_to_total():
    rows = _domestic_rows() + [
        {"form": "4", "filed": "2026-12-01"},
        {"form": "4/A", "filed": "2026-12-02"},
        {"form": "SC 13G/A", "filed": "2026-11-15"},
        {"form": "DEF 14A", "filed": "2026-10-01"},
        {"form": "S-8", "filed": "2026-09-01"},
        {"form": "NT 10-Q", "filed": "2026-08-01"},
    ]
    rows.sort(key=lambda r: r["filed"], reverse=True)
    p = _payload(rows)
    freq = p["frequency_12m"]
    assert sum(g["count"] for g in freq["groups"]) == freq["total"]
    by_key = {g["key"]: g for g in freq["groups"]}
    # /A forms count under amendments, never their base group.
    assert by_key["amendments"]["count"] == 2
    assert by_key["insider"]["count"] == 1
    assert by_key["late_notices"]["count"] == 1
    assert by_key["proxy"]["count"] == 1
    assert by_key["offering"]["count"] == 1
    assert p["summary"]["days_since_last_filing"] == 27
    assert p["summary"]["last_filing_form"] == "4/A"


def test_flags_fire_on_late_notice_amendment_and_402():
    rows = _domestic_rows() + [
        {"form": "NT 10-K", "filed": "2026-08-05",
         "report": "2026-06-30"},
        {"form": "10-Q/A", "filed": "2026-11-10",
         "report": "2026-09-30"},
        {"form": "8-K", "filed": "2026-05-01", "items": "4.02,8.01"},
    ]
    rows.sort(key=lambda r: r["filed"], reverse=True)
    p = _payload(rows)
    codes = {f["code"] for f in p["flags"]}
    assert "late_filing_notice" in codes
    assert "amendments_present" in codes
    assert "non_reliance_402" in codes
    non_reliance = [f for f in p["flags"]
                    if f["code"] == "non_reliance_402"][0]
    assert non_reliance["severity"] == "prominent"
    assert p["non_reliance"]["count_in_recent_feed"] == 1
    assert p["non_reliance"]["listed"][0]["items"][0]["label"] == \
        "Non-reliance on prior financial statements"
    assert p["amendments"]["count_trailing_12m"] == 1
    assert p["late_notices"]["count_trailing_12m"] == 1
    # Every flag is a question with disclosed threshold evidence.
    for flag in p["flags"]:
        assert flag["question"].endswith("?")
        assert flag["evidence"]


def test_lag_lengthening_and_early_release_flags():
    rows = _domestic_rows()
    # Latest 10-Q filed 55 days after period end (earlier median
    # 40 -> threshold 50); its release stays at +20 days, i.e.
    # 35 days before the report (threshold 14).
    for row in rows:
        if row["form"] == "10-Q" and row["report"] == "2026-09-30":
            row["filed"] = "2026-11-24"
    rows.sort(key=lambda r: r["filed"], reverse=True)
    p = _payload(rows)
    codes = {f["code"] for f in p["flags"]}
    assert "lag_lengthening" in codes
    assert "earnings_well_before_periodic" in codes


def test_no_flags_on_clean_fixture():
    p = _payload()
    # Latest release is 10 days before the report (< 14), latest
    # lag is below the earlier median, last filing 2026-10-30 is
    # 60 days before TODAY (< 90).  Nothing should fire.
    assert p["flags"] == []


def test_long_silence_flag():
    rows = [r for r in _domestic_rows() if r["filed"] < "2026-06-01"]
    p = _payload(rows)
    codes = {f["code"] for f in p["flags"]}
    assert "long_silence" in codes
    assert p["summary"]["days_since_last_filing"] > 90


def test_unmatched_earnings_release_has_no_invented_gap():
    rows = _domestic_rows() + [
        {"form": "8-K", "filed": "2026-12-15", "items": "2.02"}]
    rows.sort(key=lambda r: r["filed"], reverse=True)
    p = _payload(rows)
    first = p["earnings_releases"][0]
    assert first["filed_date"] == "2026-12-15"
    # Filed after the latest period end but the latest quarter
    # already claimed its (earlier) release, so this one stays
    # unmatched rather than stealing the match.
    assert first["matched_period_end"] is None
    assert first["gap_days"] is None


def test_foreign_filer_view_no_fake_quarterly_lag():
    rows = [
        {"form": "6-K", "filed": "2026-11-20"},
        {"form": "6-K", "filed": "2026-08-21"},
        {"form": "20-F", "filed": "2026-04-15",
         "report": "2025-12-31"},
        {"form": "6-K", "filed": "2026-02-19"},
        {"form": "6-K", "filed": "2025-11-20"},
    ]
    p = build_filing_cadence_payload(
        "BN", "BROOKFIELD CORP", 1001085, _submissions(rows),
        today=TODAY)
    assert p["status"] == "ok"
    assert p["filer_kind"] == "foreign"
    assert p["foreign"] is not None
    # 2025-11-20 is outside the trailing 365 days.
    assert p["foreign"]["sixk_count_trailing_12m"] == 3
    assert p["foreign"]["sixk_count_in_recent_feed"] == 4
    assert p["foreign"]["sixk_median_gap_days"] == 91
    assert p["foreign"]["days_since_last_6k"] == 39
    # Annual lag only: 2025-12-31 -> 2026-04-15 = 105 days.
    assert p["periodic_reports"][0]["form"] == "20-F"
    assert p["periodic_reports"][0]["lag_days"] == 105
    assert p["periodic_reports"][0]["earnings_release"] is None
    assert p["summary"]["trend"]["direction"] == "unavailable"
    assert any("Foreign private issuer" in note
               for note in p["limitations"])


def test_no_periodic_history_is_honestly_unavailable():
    rows = [{"form": "N-CSR", "filed": "2026-10-01"},
            {"form": "497", "filed": "2026-09-01"}]
    p = _payload(rows)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "no_periodic_filing_history"
    assert p["flags"] == []
    # Frequency still computed for API consumers.
    assert p["frequency_12m"]["total"] == 2


def test_recent_cap_truncation_disclosed():
    p = _payload(archive_files=[{"name": "CIK0000789019-001.json"}])
    assert p["window"]["history_may_be_truncated"] is True
    assert p["window"]["archive_files_listed"] == 1
    assert any("recent block was scanned" in note
               for note in p["limitations"])
    clean = _payload()
    assert clean["window"]["history_may_be_truncated"] is False


def test_thin_history_trend_unavailable():
    rows = [r for r in _domestic_rows()
            if r["filed"] >= "2026-01-01"]
    p = _payload(rows)
    assert p["status"] == "ok"
    assert p["summary"]["periodic_shown"] == 4
    assert p["summary"]["trend"]["direction"] == "unavailable"


def test_invalid_ticker_raises_value_error():
    with pytest.raises(ValueError):
        asyncio.run(filing_cadence_cached("not a ticker!"))
    with pytest.raises(ValueError):
        asyncio.run(filing_cadence_cached(""))

"""Ownership & Control Atlas: categorisation, cadence, flags,
honesty.  Fixtures only — synthetic SEC submissions payloads."""
import asyncio
from datetime import date

import pytest

from mesh.ownership_atlas import (
    build_ownership_atlas_payload,
    ownership_atlas_cached,
)

TODAY = date(2026, 12, 31)
CIK = 789019


def _block(rows):
    block = {k: [] for k in (
        "form", "filingDate", "reportDate", "accessionNumber",
        "primaryDocument", "primaryDocDescription", "items")}
    for i, row in enumerate(rows):
        block["form"].append(row["form"])
        block["filingDate"].append(row["filed"])
        block["reportDate"].append(row.get("report", ""))
        block["accessionNumber"].append(
            row.get("accession", f"0000789019-26-{i:06d}"))
        block["primaryDocument"].append(row.get("primary", f"d{i}.htm"))
        block["primaryDocDescription"].append(row.get("desc", ""))
        block["items"].append(row.get("items", ""))
    return block


def _submissions(rows, archive_files=None, name="MICROSOFT CORP"):
    return {"name": name,
            "filings": {"recent": _block(rows),
                        "files": archive_files or []}}


def _domestic_rows():
    return [
        {"form": "SC 13D/A", "filed": "2026-11-20"},
        {"form": "SC 13D/A", "filed": "2026-10-25"},
        {"form": "SC 13D/A", "filed": "2026-10-01"},
        {"form": "SC 13D", "filed": "2026-08-15"},
        {"form": "DEF 14A", "filed": "2026-10-20"},
        {"form": "DEFA14A", "filed": "2026-10-22"},
        {"form": "SC 13G/A", "filed": "2026-02-10"},
        {"form": "SC 13G", "filed": "2025-06-01"},
        {"form": "SC 13G", "filed": "2024-06-03"},
        {"form": "DEF 14A", "filed": "2025-10-22"},
        {"form": "DEF 14A", "filed": "2024-10-24"},
        {"form": "PRE 14A", "filed": "2025-09-30"},
        {"form": "DEF 14C", "filed": "2025-05-01"},
        {"form": "4", "filed": "2026-11-01"},
        {"form": "4", "filed": "2026-09-01"},
        {"form": "3", "filed": "2026-01-15"},
        {"form": "5", "filed": "2025-02-01"},
        {"form": "8-K", "filed": "2026-10-28", "items": "2.02"},
        {"form": "NT 10-Q", "filed": "2026-11-05"},
        {"form": "10-Q", "filed": "2026-10-30", "report": "2026-09-30"},
        {"form": "SC 13D", "filed": "2023-01-10"},
    ]


def _payload(rows=None, **kw):
    return build_ownership_atlas_payload(
        "MSFT", "MICROSOFT CORP", CIK,
        _submissions(rows or _domestic_rows(),
                     archive_files=kw.pop("archive_files", None)),
        today=TODAY, **kw)


def test_categorisation_counts_and_window():
    p = _payload()
    assert p["status"] == "ok" and p["filer_kind"] == "domestic"
    assert p["window"]["requested_from"] == "2024-01-01"
    s = p["summary"]
    # 2023-01-10 13D outside window; 8-K/NT excluded from timeline.
    assert s["total_ownership_proxy_filings"] == 13
    assert all(f["form"] not in ("8-K", "NT 10-Q", "4")
               for f in p["filings"])
    cats = {c["id"]: c for c in p["categories"]}
    assert cats["activist_13d"]["count"] == 4
    assert cats["passive_13g"]["count"] == 3
    assert cats["proxy_definitive"]["count"] == 3
    assert cats["proxy_soliciting"]["count"] == 1
    assert cats["proxy_info_prelim"]["count"] == 2
    assert cats["activist_13d"]["latest_filed_date"] == "2026-11-20"
    assert cats["activist_13d"]["count_trailing_12m"] == 4
    forms = {f["form"]: f for f in p["by_form"]}
    assert forms["SC 13D"]["count"] == 1
    assert forms["SC 13D/A"]["is_amendment"] is True
    assert "intent to influence" in forms["SC 13D"]["label"]
    assert "passive" in forms["SC 13G"]["label"]
    years = {y["year"]: y["count"] for y in p["by_year"]}
    assert years == {2026: 7, 2025: 4, 2024: 2}


def test_balance_and_amendment_intensity():
    s = _payload()["summary"]
    assert s["activist_total"] == 4 and s["passive_total"] == 3
    assert s["activist_share_of_13d13g_pct"] == pytest.approx(57.1)
    assert s["passive_share_of_13d13g_pct"] == pytest.approx(42.9)
    assert s["amendments_per_13d_original"] == 3.0
    assert s["amendments_per_13g_original"] == 0.5
    assert s["amendments_per_original_overall"] == pytest.approx(1.33)


def test_proxy_cadence():
    proxy = _payload()["proxy"]
    assert proxy["def14a_count"] == 3
    assert proxy["last_def14a_date"] == "2026-10-20"
    assert proxy["days_since_last_def14a"] == 72
    # Gaps: 2026-10-20 minus 2025-10-22 = 363; minus 2024-10-24 = 363.
    assert proxy["median_gap_days"] == 363
    assert proxy["min_gap_days"] == 363
    assert proxy["max_gap_days"] == 363
    assert proxy["defa14a_count"] == 1
    assert proxy["pre14a_count"] == 1 and proxy["def14c_count"] == 1


def test_insider_counts_context_only():
    s = _payload()["summary"]
    assert s["insider_filing_count"] == 4
    assert s["insider_form_counts"]["4"] == 2
    assert s["insider_form_counts"]["3"] == 1
    assert s["insider_form_counts"]["5"] == 1
    assert any("Insider Radar" in t
               for t in _payload()["limitations"])


def test_every_filing_source_linked_and_labelled():
    p = _payload()
    for f in p["filings"]:
        assert f["url"].startswith(
            "https://www.sec.gov/Archives/edgar/data/789019/")
        assert f["index_url"].endswith("-index.htm")
        assert f["form_label"] and f["category"]


def test_flags_activist_cluster_and_form_switch():
    p = _payload()
    ids = {f["id"] for f in p["flags"]}
    assert "activist_13d_recent" in ids
    assert "amendment_cluster_13da" in ids
    assert "form_switch_13g_to_13d" in ids
    assert "proxy_stale" not in ids
    switch = [f for f in p["flags"]
              if f["id"] == "form_switch_13g_to_13d"][0]
    assert "never evidence" in switch["detail"]
    assert "same holder" in switch["detail"]
    for flag in p["flags"]:
        assert flag["question"].endswith("?")


def test_no_holder_leaderboard_limitation_stated():
    p = _payload()
    assert any("no holder leaderboard" in t
               for t in p["limitations"])
    assert "not parsed" in p["source"]["description"]


def test_proxy_stale_flag():
    rows = [
        {"form": "DEF 14A", "filed": "2025-01-01"},
        {"form": "10-K", "filed": "2026-03-01", "report": "2025-12-31"},
    ]
    p = _payload(rows)
    assert p["proxy"]["days_since_last_def14a"] == 729
    assert "proxy_stale" in {f["id"] for f in p["flags"]}


def test_proxy_missing_flag_domestic():
    rows = [{"form": "10-K", "filed": "2026-03-01",
             "report": "2025-12-31"}]
    p = _payload(rows)
    assert p["status"] == "ok"
    assert p["summary"]["total_ownership_proxy_filings"] == 0
    assert p["summary"]["activist_share_of_13d13g_pct"] is None
    assert p["summary"]["amendments_per_13d_original"] is None
    assert "proxy_missing" in {f["id"] for f in p["flags"]}


def test_soliciting_burst_flag():
    rows = [{"form": "DEFA14A", "filed": d} for d in
            ("2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22")]
    rows.append({"form": "DEF 14A", "filed": "2026-10-20"})
    rows.append({"form": "10-Q", "filed": "2026-10-30",
                 "report": "2026-09-30"})
    p = _payload(rows)
    assert "soliciting_burst" in {f["id"] for f in p["flags"]}


def test_no_flags_when_quiet():
    rows = [
        {"form": "DEF 14A", "filed": "2026-10-20"},
        {"form": "SC 13G", "filed": "2025-06-01"},
        {"form": "10-Q", "filed": "2026-10-30", "report": "2026-09-30"},
    ]
    assert _payload(rows)["flags"] == []


def test_archive_blocks_extend_and_dedupe():
    archive = _block([
        {"form": "SC 13D/A", "filed": "2026-11-20",
         "accession": "0000789019-26-000000"},
        {"form": "DEF 14A", "filed": "2024-02-01",
         "accession": "0000789019-24-000777"},
    ])
    p = _payload(archive_blocks=[archive],
                 archive_meta={"archive_fetch_failures": 0,
                               "archives_unfetched_overlapping": 0})
    assert p["summary"]["total_ownership_proxy_filings"] == 14
    assert p["proxy"]["def14a_count"] == 4
    assert p["window"]["archive_files_fetched"] == 1
    assert p["window"]["history_may_be_truncated"] is False


def test_truncation_disclosed_when_archives_unfetched():
    rows = [{"form": "DEF 14A", "filed": "2026-10-20"},
            {"form": "10-Q", "filed": "2026-11-01",
             "report": "2026-09-30"}]
    p = _payload(rows,
                 archive_files=[{"name": "CIK0000789019-"
                                         "submissions-001.json",
                                 "filingFrom": "2020-01-01",
                                 "filingTo": "2026-10-01"}],
                 archive_meta={"archive_fetch_failures": 0,
                               "archives_unfetched_overlapping": 1})
    assert p["window"]["history_may_be_truncated"] is True
    assert "could not be scanned" in p["limitations"][0]


def test_foreign_filer_labelled_shows_what_exists():
    rows = [
        {"form": "6-K", "filed": "2026-11-05", "desc": "Report"},
        {"form": "40-F", "filed": "2026-03-01", "report": "2025-12-31"},
    ]
    p = build_ownership_atlas_payload(
        "BN", "BROOKFIELD CORP", 1001085, _submissions(rows),
        today=TODAY)
    assert p["status"] == "ok" and p["filer_kind"] == "foreign"
    assert p["filings"] == [] and p["flags"] == []
    assert p["summary"]["sixk_count_in_window"] == 1
    assert "Foreign private issuer" in p["limitations"][0]


def test_foreign_with_13g_shows_it_without_flags():
    rows = [
        {"form": "SC 13G", "filed": "2026-02-01"},
        {"form": "6-K", "filed": "2026-11-05"},
        {"form": "20-F", "filed": "2026-03-01", "report": "2025-12-31"},
    ]
    p = build_ownership_atlas_payload(
        "XYZ", "FOREIGN CO", 12345, _submissions(rows), today=TODAY)
    assert p["status"] == "ok" and p["filer_kind"] == "foreign"
    assert p["summary"]["passive_total"] == 1
    assert len(p["filings"]) == 1
    assert p["flags"] == []


def test_short_feed_history_disclosed_not_truncated():
    rows = [{"form": "6-K", "filed": "2026-12-07"},
            {"form": "6-K", "filed": "2026-12-01"}]
    p = build_ownership_atlas_payload(
        "BN", "BROOKFIELD CORP", 1001085, _submissions(rows),
        today=TODAY)
    assert p["window"]["history_may_be_truncated"] is False
    assert any("feed for this CIK begins 2026-12-01" in t
               for t in p["limitations"])


def test_unknown_filer_unavailable():
    p = _payload([{"form": "NPORT-P", "filed": "2026-11-01"}])
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "no_ownership_history"


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(ownership_atlas_cached("!!bad"))
    with pytest.raises(ValueError):
        asyncio.run(ownership_atlas_cached(""))

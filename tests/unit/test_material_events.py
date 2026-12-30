"""Material Events Atlas: taxonomy, counts, flags, honesty.

Fixtures only — synthetic SEC submissions payloads, no live SEC.
"""
import asyncio
from datetime import date

import pytest

from mesh.material_events import (
    build_material_events_payload,
    material_events_cached,
)

TODAY = date(2026, 12, 30)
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
        {"form": "8-K", "filed": "2026-10-28", "items": "2.02,9.01"},
        {"form": "8-K", "filed": "2026-09-15", "items": "5.02"},
        {"form": "8-K", "filed": "2026-08-01", "items": "5.02,5.03"},
        {"form": "8-K/A", "filed": "2026-07-20", "items": "2.06,9.01"},
        {"form": "8-K", "filed": "2026-06-10", "items": "5.02"},
        {"form": "8-K", "filed": "2026-04-29", "items": "2.02,7.01"},
        {"form": "8-K", "filed": "2026-03-01", "items": "9.01"},
        {"form": "8-K", "filed": "2026-02-01", "items": ""},
        {"form": "10-Q", "filed": "2026-10-30", "report": "2026-09-30"},
        {"form": "8-K", "filed": "2025-10-29", "items": "2.02"},
        {"form": "8-K", "filed": "2024-05-01", "items": "1.01,2.03"},
        {"form": "8-K", "filed": "2023-01-10", "items": "8.01"},
    ]


def _payload(rows=None, **kw):
    return build_material_events_payload(
        "MSFT", "MICROSOFT CORP", CIK,
        _submissions(rows or _domestic_rows(),
                     archive_files=kw.pop("archive_files", None)),
        today=TODAY, **kw)


def test_taxonomy_counts_and_window():
    p = _payload()
    assert p["status"] == "ok"
    assert p["filer_kind"] == "domestic"
    # 2023-01-10 is outside the trailing 3 years (from 2023-12-31).
    assert p["window"]["requested_from"] == "2023-12-31"
    s = p["summary"]
    assert s["total_8k_filings"] == 10
    assert s["total_headline_events"] == 8
    assert s["exhibits_only_count"] == 1
    assert s["no_item_codes_count"] == 1
    assert s["amendment_count"] == 1
    cats = {c["id"]: c for c in p["categories"]}
    assert cats["results_guidance"]["count"] == 3
    assert cats["leadership_governance"]["count"] == 3
    # 5.03 sits in both governance and capital.
    assert cats["capital_listings"]["count"] == 2
    assert cats["impairments_restructuring"]["count"] == 1
    assert cats["agreements"]["count"] == 1
    assert cats["cybersecurity"]["count"] == 0
    assert cats["cybersecurity"]["latest_filed_date"] is None
    assert cats["leadership_governance"]["latest_filed_date"] == \
        "2026-09-15"
    years = {y["year"]: y["count"] for y in p["by_year"]}
    assert years == {2026: 6, 2025: 1, 2024: 1}
    items = {i["code"]: i["count"] for i in p["by_item"]}
    assert items["2.02"] == 3 and "9.01" not in items
    assert s["earnings_release_count"] == 3
    assert s["leadership_change_count"] == 3
    assert s["days_since_last_event"] == 63


def test_every_event_source_linked_and_labelled():
    p = _payload()
    for ev in p["events"]:
        assert ev["url"].startswith(
            "https://www.sec.gov/Archives/edgar/data/789019/")
        assert ev["index_url"].endswith("-index.htm")
        for item in ev["items"]:
            assert item["label"]
    exhibits = [e for e in p["events"] if e["exhibits_only"]]
    assert len(exhibits) == 1
    assert exhibits[0]["is_headline"] is False
    assert exhibits[0]["categories"] == []


def test_flags_leadership_cluster_and_impairment():
    p = _payload()
    ids = {f["id"] for f in p["flags"]}
    assert "leadership_cluster" in ids
    assert "recent_impairment" in ids
    assert "non_reliance_402" not in ids
    for flag in p["flags"]:
        assert flag["question"].endswith("?")


def test_non_reliance_cyber_delisting_auditor_flags():
    rows = [
        {"form": "8-K", "filed": "2026-11-01", "items": "4.02,9.01"},
        {"form": "8-K", "filed": "2026-10-01", "items": "1.05"},
        {"form": "8-K", "filed": "2026-09-01", "items": "3.01"},
        {"form": "8-K", "filed": "2026-08-01", "items": "4.01"},
        {"form": "10-K", "filed": "2026-07-01", "report": "2026-06-30"},
    ]
    p = _payload(rows)
    ids = {f["id"] for f in p["flags"]}
    assert {"non_reliance_402", "cybersecurity_incident",
            "delisting_notice", "auditor_change"} <= ids
    assert p["summary"]["non_reliance_count"] == 1
    assert p["spotlights"]["cybersecurity"]["count"] == 1
    assert p["spotlights"]["delisting"]["latest_filed_date"] == \
        "2026-09-01"


def test_archive_blocks_extend_window_and_dedupe():
    archive = _block([
        {"form": "8-K", "filed": "2026-10-28", "items": "2.02,9.01",
         "accession": "0000789019-26-000000"},
        {"form": "8-K", "filed": "2024-01-15", "items": "5.07",
         "accession": "0000789019-24-000777"},
    ])
    p = _payload(archive_blocks=[archive],
                 archive_meta={"archive_fetch_failures": 0,
                               "archives_unfetched_overlapping": 0})
    # Duplicate accession counted once; archive event included.
    assert p["summary"]["total_8k_filings"] == 11
    cats = {c["id"]: c["count"] for c in p["categories"]}
    assert cats["leadership_governance"] == 4
    assert p["window"]["archive_files_fetched"] == 1
    assert p["window"]["history_may_be_truncated"] is False


def test_truncation_disclosed_when_archives_unfetched():
    rows = [{"form": "8-K", "filed": "2026-12-01", "items": "8.01"},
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


def test_foreign_6k_labelled_uncategorised():
    rows = [
        {"form": "6-K", "filed": "2026-11-05", "desc": "Report"},
        {"form": "6-K", "filed": "2026-08-05", "desc": "Report"},
        {"form": "40-F", "filed": "2026-03-01", "report": "2025-12-31"},
    ]
    p = build_material_events_payload(
        "BN", "BROOKFIELD CORP", 1001085, _submissions(rows),
        today=TODAY)
    assert p["status"] == "ok"
    assert p["filer_kind"] == "foreign"
    assert len(p["foreign_events"]) == 2
    assert p["events"] == []
    assert p["flags"] == []
    assert "uncategorised" in p["limitations"][0]
    assert all(c["count"] == 0 for c in p["categories"])


def test_short_feed_history_disclosed_not_truncated():
    rows = [
        {"form": "6-K", "filed": "2026-12-07", "desc": "Report"},
        {"form": "6-K", "filed": "2026-12-01", "desc": "Report"},
    ]
    p = build_material_events_payload(
        "BN", "BROOKFIELD CORP", 1001085, _submissions(rows),
        today=TODAY)
    assert p["window"]["history_may_be_truncated"] is False
    assert p["window"]["actual_from"] == "2026-12-01"
    assert any("feed for this CIK begins 2026-12-01" in text
               for text in p["limitations"])


def test_unknown_filer_unavailable():
    rows = [{"form": "NPORT-P", "filed": "2026-11-01"}]
    p = _payload(rows)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "no_material_event_history"


def test_domestic_no_8k_is_ok_empty():
    rows = [{"form": "10-K", "filed": "2026-03-01",
             "report": "2025-12-31"}]
    p = _payload(rows)
    assert p["status"] == "ok"
    assert p["summary"]["total_headline_events"] == 0
    assert p["summary"]["days_since_last_event"] is None


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(material_events_cached("!!bad"))
    with pytest.raises(ValueError):
        asyncio.run(material_events_cached(""))

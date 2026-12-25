"""Insider & Filing Radar: parser, selection, aggregation contracts."""
from datetime import date

import pytest

from mesh.insider_radar import (
    build_radar_payload,
    insider_radar_cached,
    parse_form4_xml,
    pick_radar_filings,
    select_form4_filings,
)

TODAY = date(2026, 12, 25)
FILING = {
    "accession": "0000789019-26-000292",
    "filed_date": "2026-12-15",
    "url": "https://www.sec.gov/Archives/edgar/data/789019/000078901926000292/xslF345X06/form4.xml",
    "xml_url": "https://www.sec.gov/Archives/edgar/data/789019/000078901926000292/form4.xml",
}


def _xml(transactions: str, aff: str = "", footnotes: str = "") -> bytes:
    return f"""<?xml version="1.0"?>
<ownershipDocument>
<schemaVersion>X0609</schemaVersion>
<documentType>4</documentType>
<periodOfReport>2026-12-15</periodOfReport>
{aff}
<issuer><issuerCik>0000789019</issuerCik><issuerName>MICROSOFT CORP</issuerName>
<issuerTradingSymbol>MSFT</issuerTradingSymbol></issuer>
<reportingOwner>
<reportingOwnerId><rptOwnerCik>0001234567</rptOwnerCik>
<rptOwnerName>DOE JANE</rptOwnerName></reportingOwnerId>
<reportingOwnerRelationship><isDirector>0</isDirector><isOfficer>1</isOfficer>
<isTenPercentOwner>0</isTenPercentOwner><isOther>0</isOther>
<officerTitle>Chief Financial Officer</officerTitle></reportingOwnerRelationship>
</reportingOwner>
<nonDerivativeTable>{transactions}</nonDerivativeTable>
<footnotes>{footnotes}</footnotes>
</ownershipDocument>""".encode()


def _txn(code="S", shares="1000", price="500.25", when="2026-12-14",
         ad="D", owned="9000"):
    return f"""<nonDerivativeTransaction>
<securityTitle><value>Common Stock</value></securityTitle>
<transactionDate><value>{when}</value></transactionDate>
<transactionCoding><transactionFormType>4</transactionFormType>
<transactionCode>{code}</transactionCode></transactionCoding>
<transactionAmounts>
<transactionShares><value>{shares}</value></transactionShares>
<transactionPricePerShare><value>{price}</value></transactionPricePerShare>
<transactionAcquiredDisposedCode><value>{ad}</value></transactionAcquiredDisposedCode>
</transactionAmounts>
<postTransactionAmounts><sharesOwnedFollowingTransaction>
<value>{owned}</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
<ownershipNature><directOrIndirectOwnership><value>D</value>
</directOrIndirectOwnership></ownershipNature>
</nonDerivativeTransaction>"""


def test_parse_open_market_sale_with_value_and_source_links():
    rows = parse_form4_xml(_xml(_txn()), FILING)
    assert len(rows) == 1
    row = rows[0]
    assert row["insider"] == "DOE JANE"
    assert row["roles"] == ["Officer"]
    assert row["officer_title"] == "Chief Financial Officer"
    assert row["category"] == "open_market_sell"
    assert row["value"] == 500250.0
    assert row["shares_owned_after"] == 9000
    assert row["url"] == FILING["url"]
    assert row["xml_url"] == FILING["xml_url"]
    assert row["plan_10b5_1"] is None


def test_grant_with_zero_price_has_no_value_not_zero():
    rows = parse_form4_xml(_xml(_txn(code="A", price="0", ad="A")), FILING)
    assert rows[0]["category"] == "grant_award"
    assert rows[0]["price"] is None
    assert rows[0]["value"] is None


def test_10b5_1_checkbox_and_footnote():
    rows = parse_form4_xml(
        _xml(_txn(), aff="<aff10b5One>1</aff10b5One>"), FILING)
    assert rows[0]["plan_10b5_1"] is True
    rows = parse_form4_xml(
        _xml(_txn(), footnotes="<footnote id='F1'>Rule 10b5-1 plan.</footnote>"),
        FILING)
    assert rows[0]["plan_10b5_1"] is True
    rows = parse_form4_xml(
        _xml(_txn(), aff="<aff10b5One>0</aff10b5One>"), FILING)
    assert rows[0]["plan_10b5_1"] is False


def test_parse_rejects_doctype_and_garbage():
    with pytest.raises(ValueError):
        parse_form4_xml(b"<!DOCTYPE x [<!ENTITY e 'x'>]><ownershipDocument/>",
                        FILING)
    with pytest.raises(ValueError):
        parse_form4_xml(b"not xml", FILING)
    with pytest.raises(ValueError):
        parse_form4_xml(b"<html></html>", FILING)


def _recent(rows):
    keys = ["form", "filingDate", "accessionNumber", "primaryDocument",
            "reportDate", "items"]
    return {k: [r.get(k, "") for r in rows] for k in keys}


def test_select_form4_window_cap_and_raw_xml_url():
    rows = [
        {"form": "4", "filingDate": "2026-12-15",
         "accessionNumber": "0000789019-26-000292",
         "primaryDocument": "xslF345X06/form4.xml"},
        {"form": "4/A", "filingDate": "2026-12-16",
         "accessionNumber": "0000789019-26-000293",
         "primaryDocument": "xslF345X06/form4.xml"},
        {"form": "4", "filingDate": "2025-01-01",
         "accessionNumber": "0000789019-25-000001",
         "primaryDocument": "xslF345X06/form4.xml"},
    ]
    sel = select_form4_filings(789019, _recent(rows), TODAY)
    assert sel["in_window"] == 1  # amendment + stale excluded
    assert sel["truncated"] is False
    assert sel["any_form4_in_feed"] is True
    filing = sel["filings"][0]
    assert filing["xml_url"].endswith("/000078901926000292/form4.xml")
    assert "/xslF345X06/form4.xml" in filing["url"]

    many = [{"form": "4", "filingDate": "2026-12-01",
             "accessionNumber": f"0000789019-26-{i:06d}",
             "primaryDocument": "xslF345X06/form4.xml"} for i in range(70)]
    sel = select_form4_filings(789019, _recent(many), TODAY)
    assert sel["in_window"] == 70
    assert len(sel["filings"]) == 60
    assert sel["truncated"] is True


def test_radar_decodes_8k_items_and_categories():
    rows = [
        {"form": "8-K", "filingDate": "2026-12-20",
         "accessionNumber": "0000789019-26-000300",
         "primaryDocument": "msft-8k.htm", "reportDate": "2026-12-19",
         "items": "2.02,9.01"},
        {"form": "SC 13G/A", "filingDate": "2026-12-18",
         "accessionNumber": "0001104659-26-000001",
         "primaryDocument": "sc13ga.htm"},
        {"form": "PX14A6G", "filingDate": "2026-12-18",
         "accessionNumber": "0000000000-26-000002",
         "primaryDocument": "px.htm"},
        {"form": "8-K", "filingDate": "2025-01-01",
         "accessionNumber": "0000789019-25-000003",
         "primaryDocument": "old.htm", "items": "5.02"},
    ]
    radar = pick_radar_filings(789019, _recent(rows), TODAY)
    assert [r["form"] for r in radar] == ["8-K", "SC 13G/A"]
    assert radar[0]["category"] == "material_event"
    assert radar[0]["items"][0] == {
        "code": "2.02", "label": "Results of operations (earnings)"}
    assert radar[1]["category"] == "ownership_stake"


def _row(insider, category, value, when="2026-12-10", code=None):
    return {
        "date": when, "filed_date": when, "insider": insider,
        "roles": ["Officer"], "officer_title": "", "is_director": False,
        "is_officer": True, "is_ten_percent_owner": False,
        "code": code or ("P" if category == "open_market_buy" else "S"),
        "code_label": "", "category": category, "security": "Common Stock",
        "shares": 100.0, "price": (value / 100 if value else None),
        "value": value, "acquired_disposed": "A",
        "shares_owned_after": None, "direct_or_indirect": "D",
        "plan_10b5_1": None, "accession": "x", "url": "https://sec.gov/x",
        "xml_url": "https://sec.gov/x.xml",
    }


def test_aggregation_excludes_grants_from_headline_and_finds_cluster():
    rows = [
        _row("A One", "open_market_buy", 100_000, "2026-12-01"),
        _row("B Two", "open_market_buy", 200_000, "2026-12-10"),
        _row("C Three", "open_market_buy", 300_000, "2026-12-20"),
        _row("A One", "open_market_sell", 50_000, "2026-11-01"),
        _row("A One", "grant_award", None, "2026-12-05", code="A"),
        _row("B Two", "tax_withholding", 10_000, "2026-12-06", code="F"),
    ]
    selection = {"filings": [FILING], "in_window": 1, "truncated": False,
                 "any_form4_in_feed": True}
    payload = build_radar_payload("MSFT", "MICROSOFT CORP", 789019,
                                  selection, rows, 0, [], TODAY)
    summary = payload["summary"]
    assert summary["open_market_buys"]["value"] == 600_000
    assert summary["open_market_buys"]["insiders"] == 3
    assert summary["open_market_sells"]["value"] == 50_000
    assert summary["net_open_market_value"] == 550_000
    assert summary["buy_sell_value_ratio"] == 12.0
    assert summary["other_code_transactions"] == 2
    clusters = summary["cluster_windows"]
    assert len(clusters) == 1
    assert clusters[0]["direction"] == "buy"
    assert clusters[0]["insiders"] == ["A One", "B Two", "C Three"]
    dec = [m for m in payload["monthly"] if m["month"] == "2026-12"][0]
    assert dec["buy_value"] == 600_000 and dec["buy_transactions"] == 3
    assert len(payload["monthly"]) == 12
    a_one = [i for i in payload["insiders"] if i["name"] == "A One"][0]
    assert a_one["net_value"] == 50_000
    assert payload["insider_status"] == "ok"


def test_no_form4_states_are_honest():
    base = {"filings": [], "in_window": 0, "truncated": False}
    payload = build_radar_payload(
        "BN", "BROOKFIELD CORP", 1001085,
        {**base, "any_form4_in_feed": False}, [], 0, [], TODAY)
    assert payload["insider_status"] == "no_form4_in_recent_feed"
    assert "6-K/20-F" in payload["insider_message"]
    assert payload["summary"]["buy_sell_value_ratio"] is None

    payload = build_radar_payload(
        "MSFT", "MICROSOFT CORP", 789019,
        {**base, "any_form4_in_feed": True}, [], 0, [], TODAY)
    assert payload["insider_status"] == "none_in_window"


def test_invalid_ticker_raises_value_error():
    import asyncio
    with pytest.raises(ValueError):
        asyncio.run(insider_radar_cached("not a ticker!"))
    with pytest.raises(ValueError):
        asyncio.run(insider_radar_cached(""))


def test_fetch_all_retries_failed_filings_once(monkeypatch):
    import asyncio

    import mesh.insider_radar as ir

    attempts = {}

    async def fake_fetch(filing, semaphore):
        acc = filing["accession"]
        attempts[acc] = attempts.get(acc, 0) + 1
        if acc == "flaky" and attempts[acc] == 1:
            return [], RuntimeError("throttled")
        if acc == "dead":
            return [], RuntimeError("gone")
        return [{"accession": acc}], None

    monkeypatch.setattr(ir, "_fetch_form4", fake_fetch)
    monkeypatch.setattr(ir.asyncio, "sleep", lambda *_: _noop())
    filings = [{"accession": a} for a in ("ok", "flaky", "dead")]
    rows, failures = asyncio.run(ir._fetch_all_form4(filings))
    assert sorted(r["accession"] for r in rows) == ["flaky", "ok"]
    assert failures == 1
    assert attempts == {"ok": 1, "flaky": 2, "dead": 2}


async def _noop():
    return None

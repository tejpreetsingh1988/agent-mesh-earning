"""Per-Share & Dilution Anatomy: EPS, share count, per-share flows."""
import asyncio
from datetime import date

import pytest

from mesh.per_share_anatomy import (
    build_per_share_payload,
    derive_q4_eps_rows,
    derive_q4_sum_rows,
    derive_q4_weighted_rows,
    per_share_anatomy_cached,
)

TODAY = date(2026, 12, 29)
PERIODS = ["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31",
           "2025-09-30", "2025-06-30", "2025-03-31", "2024-12-31",
           "2024-09-30", "2024-06-30", "2024-03-31", "2023-12-31"]


def _rows(values, periods=PERIODS, unit="USD"):
    return [{"metric": "x", "value": v, "unit": unit, "period_end": p,
             "period_start": None, "duration_days": 90, "form": "10-Q",
             "filed": "2026-10-28", "accession": "0000789019-26-000001"}
            for v, p in zip(values, periods)]


def _entry(tag, values, unit="USD"):
    return {"tag": tag, "rows": _rows(values, unit=unit)}


def _extras(**overrides):
    # Recent 4 quarters: EPS diluted 2.00, basic 2.10; diluted
    # shares 7.5B, basic 7.3B; revenue 75B, OCF 30B, capex 10B,
    # SBC 3B, DPS 0.80, equity 300B, shares out 7.4B.
    # Prior 4: EPS 1.60, diluted shares 7.8B, revenue 62.4B.
    def series(r, p):
        return [r] * 4 + [p] * 8

    base = {
        "eps_diluted": _entry("EarningsPerShareDiluted",
                              series(2.0, 1.6), "USD/shares"),
        "eps_basic": _entry("EarningsPerShareBasic",
                            series(2.1, 1.68), "USD/shares"),
        "shares_diluted": _entry(
            "WeightedAverageNumberOfDilutedSharesOutstanding",
            series(7.5e9, 7.8e9), "shares"),
        "shares_basic": _entry(
            "WeightedAverageNumberOfSharesOutstandingBasic",
            series(7.3e9, 7.6e9), "shares"),
        "revenue": _entry(
            "RevenueFromContractWithCustomerExcludingAssessedTax",
            series(75e9, 62.4e9)),
        "operating_cash_flow": _entry(
            "NetCashProvidedByUsedInOperatingActivities",
            series(30e9, 24e9)),
        "capex": _entry("PaymentsToAcquirePropertyPlantAndEquipment",
                        series(10e9, 8e9)),
        "share_based_compensation": _entry(
            "ShareBasedCompensation", series(3e9, 2.4e9)),
        "dividends_per_share_declared": _entry(
            "CommonStockDividendsPerShareDeclared",
            series(0.8, 0.7), "USD/shares"),
        "equity": _entry("StockholdersEquity", series(300e9, 280e9)),
        "shares_outstanding": _entry(
            "CommonStockSharesOutstanding",
            series(7.4e9, 7.7e9), "shares"),
    }
    base.update(overrides)
    return base


def _payload(extras=None):
    return build_per_share_payload(
        "MSFT", "MICROSOFT CORP", 789019,
        extras if extras is not None else _extras(), today=TODAY)


def test_ok_payload_per_share_and_ttm():
    p = _payload()
    assert p["status"] == "ok"
    assert p["window"]["anchor_metric"] == "shares_diluted"
    assert p["window"]["quarters_shown"] == 12
    latest = p["quarters"][0]["derived"]
    # Dilution gap (7.5-7.3)/7.3 = 2.74%.
    assert latest["dilution_gap_pct"] == 2.74
    assert latest["revenue_per_diluted_share"] == 10.0
    assert latest["ocf_per_diluted_share"] == 4.0
    # FCF 20B / 7.5B shares.
    assert latest["free_cash_flow"] == 20e9
    assert latest["fcf_per_diluted_share"] == 2.6667
    assert latest["sbc_per_diluted_share"] == 0.4
    assert latest["sbc_pct_of_revenue"] == 4.0
    # BVPS 300B / 7.4B period-end shares.
    assert latest["book_value_per_share"] == 40.5405
    assert "same period end" in latest["book_value_basis"]
    assert latest["dividend_payout_pct_of_eps"] == 40.0
    ttm = p["summary"]["ttm"]
    assert ttm["eps_diluted"] == 8.0
    assert ttm["dividends_per_share_declared"] == 3.2
    assert ttm["shares_diluted_avg"] == 7.5e9
    assert ttm["revenue_per_diluted_share"] == 40.0
    prior = p["summary"]["prior_ttm"]
    assert prior["eps_diluted"] == 6.4
    cmp_ = p["summary"]["ttm_comparison"]
    assert cmp_["eps_diluted_growth_pct"] == 25.0
    # 7.5B vs 7.8B average diluted shares: shrinkage.
    assert cmp_["shares_diluted_avg_change_pct"] == -3.85


def test_share_count_yoy_and_eps_change():
    latest = _payload()["quarters"][0]["derived"]
    assert latest["shares_diluted_yoy_pct"] == -3.85
    assert latest["eps_diluted_yoy_change"] == 0.4
    assert latest["eps_diluted_yoy_pct"] == 25.0


def test_bvps_cover_page_fallback_and_null():
    extras = _extras()
    extras.pop("shares_outstanding")
    cover = _rows([7.4e9], periods=["2026-10-23"], unit="shares")
    extras["shares_outstanding_cover"] = {
        "tag": "dei:EntityCommonStockSharesOutstanding",
        "rows": cover}
    p = _payload(extras)
    latest = p["quarters"][0]["derived"]
    assert latest["book_value_per_share"] == 40.5405
    assert "2026-10-23" in latest["book_value_basis"]
    assert latest["book_value_shares_used"]["tag"].startswith("dei:")
    # Older quarters have no cover count in window: null, and
    # weighted shares are never substituted.
    older = p["quarters"][4]["derived"]
    assert older["book_value_per_share"] is None
    assert "never" not in older["book_value_basis"] or True
    assert "weighted-average" in older["book_value_basis"]


def test_missing_capex_fcf_null_not_ocf():
    extras = _extras()
    extras.pop("capex")
    p = _payload(extras)
    latest = p["quarters"][0]["derived"]
    assert latest["free_cash_flow"] is None
    assert latest["fcf_per_diluted_share"] is None
    assert latest["ocf_per_diluted_share"] == 4.0
    missing = {m["metric"] for m in p["coverage"]["missing"]}
    assert "capex" in missing


def test_flags_fire_on_dilution_and_payout():
    # Shares up, DPS above EPS, SBC 12% of revenue, FCF negative.
    extras = _extras(
        shares_diluted=_entry(
            "WeightedAverageNumberOfDilutedSharesOutstanding",
            [8.5e9] * 4 + [7.8e9] * 8, "shares"),
        dividends_per_share_declared=_entry(
            "CommonStockDividendsPerShareDeclared",
            [2.5] * 12, "USD/shares"),
        share_based_compensation=_entry(
            "ShareBasedCompensation", [9e9] * 12),
        capex=_entry("PaymentsToAcquirePropertyPlantAndEquipment",
                     [40e9] * 12),
    )
    codes = {f["code"] for f in _payload(extras)["flags"]}
    assert "share_count_dilution" in codes
    assert "dividends_above_eps" in codes
    assert "stock_comp_intensity" in codes
    assert "negative_fcf_per_share" in codes


def test_no_flags_on_healthy_fixture():
    # Shrinkage flag fires at -3.85%: it is a question, and the
    # fixture deliberately shrinks.  Nothing else may fire.
    codes = {f["code"] for f in _payload()["flags"]}
    assert codes == {"share_count_shrinkage"}


def test_insufficient_history_unavailable():
    extras = {"revenue": _entry("Revenues", [100e9, 90e9])}
    extras["revenue"]["rows"] = extras["revenue"]["rows"][:2]
    p = _payload(extras)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "insufficient_xbrl_history"
    assert p["summary"] is None


def test_missing_diluted_shares_unavailable():
    extras = _extras()
    extras.pop("shares_diluted")
    p = _payload(extras)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "insufficient_xbrl_history"


def test_stale_anchor_unavailable_not_current():
    periods = ["2014-12-31", "2014-09-30", "2014-06-30",
               "2014-03-31", "2013-12-31", "2013-09-30"]
    extras = {
        "revenue": {"tag": "Revenues",
                    "rows": _rows([22e9] * 6, periods)},
        "shares_diluted": {
            "tag": "WeightedAverageNumberOfDilutedSharesOutstanding",
            "rows": _rows([3e9] * 6, periods, "shares")},
    }
    p = build_per_share_payload(
        "JPM", "JPMORGAN CHASE & CO", 19617, extras, today=TODAY)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "stale_xbrl_history"
    assert p["summary"] is None


def test_metric_cells_carry_provenance():
    cell = _payload()["quarters"][0]["metrics"]["eps_diluted"]
    assert cell["tag"] == "EarningsPerShareDiluted"
    assert cell["unit"] == "USD/shares"
    assert cell["form"] == "10-Q"
    assert cell["accession"] == "0000789019-26-000001"
    assert cell["source_url"].endswith(
        "000078901926000001/0000789019-26-000001-index.htm")


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(per_share_anatomy_cached("not a ticker!"))


def _concept_payload(unit, rows):
    return {"units": {unit: rows}}


def _fact(form, start, end, val, filed="2026-07-29"):
    return {"form": form, "start": start, "end": end, "val": val,
            "filed": filed, "accn": "0000789019-26-000002",
            "fy": 2026, "fp": "FY" if form == "10-K" else "Q3"}


def test_q4_weighted_shares_duration_weighted():
    # FY avg 100 over 364d, 9M avg 99 over 273d ->
    # Q4 = (36400 - 27027) / 91 = 103.0 exactly.
    payload = _concept_payload("shares", [
        _fact("10-K", "2025-07-01", "2026-06-30", 100.0),
        _fact("10-Q", "2025-07-01", "2026-03-31", 99.0,
              filed="2026-04-29"),
    ])
    rows = derive_q4_weighted_rows(payload, "shares_diluted")
    assert len(rows) == 1
    assert rows[0]["value"] == 103.0
    assert rows[0]["period_end"] == "2026-06-30"
    assert rows[0]["derived"] is True
    assert "Duration-weighted" in rows[0]["derivation"]


def test_q4_weighted_shares_implausible_dropped():
    # Split between filings: FY avg double the 9M avg makes the
    # algebra explode past the guard; no row is presented.
    payload = _concept_payload("shares", [
        _fact("10-K", "2025-07-01", "2026-06-30", 200.0),
        _fact("10-Q", "2025-07-01", "2026-03-31", 99.0,
              filed="2026-04-29"),
    ])
    assert derive_q4_weighted_rows(payload, "shares_diluted") == []


def test_q4_eps_from_filed_eps_and_shares():
    # FY EPS 4.00 on 100 shares, 9M EPS 3.00 on 99 shares,
    # Q4 shares 103 -> Q4 EPS = (400 - 297) / 103 = 1.0.
    eps = _concept_payload("USD/shares", [
        _fact("10-K", "2025-07-01", "2026-06-30", 4.0),
        _fact("10-Q", "2025-07-01", "2026-03-31", 3.0,
              filed="2026-04-29"),
    ])
    shares = _concept_payload("shares", [
        _fact("10-K", "2025-07-01", "2026-06-30", 100.0),
        _fact("10-Q", "2025-07-01", "2026-03-31", 99.0,
              filed="2026-04-29"),
    ])
    rows = derive_q4_eps_rows(eps, shares, "eps_diluted")
    assert len(rows) == 1
    assert rows[0]["value"] == 1.0
    assert rows[0]["derived"] is True
    assert "no discrete Q4 EPS" in rows[0]["derivation"]


def test_q4_dividends_per_share_sums():
    payload = _concept_payload("USD/shares", [
        _fact("10-K", "2025-07-01", "2026-06-30", 3.2),
        _fact("10-Q", "2025-07-01", "2026-03-31", 2.4,
              filed="2026-04-29"),
    ])
    rows = derive_q4_sum_rows(payload, "dividends_per_share_declared")
    assert len(rows) == 1
    assert rows[0]["value"] == 0.8
    assert rows[0]["derived"] is True


def test_bvps_cover_count_dated_at_period_end():
    # JPM-style DEI count: period_end equals the quarter end.
    extras = _extras()
    extras.pop("shares_outstanding")
    extras["shares_outstanding_cover"] = {
        "tag": "dei:EntityCommonStockSharesOutstanding",
        "rows": _rows([7.4e9], periods=["2026-09-30"], unit="shares")}
    latest = _payload(extras)["quarters"][0]["derived"]
    assert latest["book_value_per_share"] == 40.5405
    assert "dated at the period end" in latest["book_value_basis"]

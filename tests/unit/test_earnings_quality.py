"""Earnings Quality X-Ray: alignment, ratio guards, flags, coverage."""
import asyncio
from datetime import date

import pytest

from mesh.earnings_quality import (
    build_quality_payload,
    derive_discrete_ytd_by_start,
    earnings_quality_cached,
    merge_flow_rows,
    parse_instant_by_period,
    resolve_total_debt,
)

TODAY = date(2026, 12, 26)
PERIODS = ["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31",
           "2025-09-30", "2025-06-30", "2025-03-31", "2024-12-31"]


def _rows(values, periods=PERIODS, form="10-Q"):
    return [{"metric": "x", "value": v, "unit": "USD", "period_end": p,
             "period_start": None, "duration_days": 90, "form": form,
             "filed": "2026-10-28", "accession": "0000789019-26-000001"}
            for v, p in zip(values, periods)]


def _quarterly(**overrides):
    base = {
        "total_revenue": {"tag": "RevenueFromContractWithCustomerExcludingAssessedTax",
                          "rows": _rows([100e9] * 8)},
        "net_income": {"tag": "NetIncomeLoss", "rows": _rows([25e9] * 8)},
        "shares_outstanding": {"tag": "dei:EntityCommonStockSharesOutstanding",
                               "rows": _rows([7.4e9, 7.45e9, 7.5e9, 7.55e9, 7.6e9],
                                             periods=["2026-10-22", "2026-07-23",
                                                      "2026-04-22", "2026-01-21",
                                                      "2025-10-22"])},
    }
    base.update(overrides)
    return base


def _extras(**overrides):
    base = {
        "operating_cash_flow": {"tag": "NetCashProvidedByUsedInOperatingActivities",
                                "rows": _rows([30e9] * 8)},
        "capex": {"tag": "PaymentsToAcquirePropertyPlantAndEquipment",
                  "rows": _rows([10e9] * 8)},
        "buybacks": {"tag": "PaymentsForRepurchaseOfCommonStock",
                     "rows": _rows([5e9] * 8)},
        "share_based_compensation": {"tag": "ShareBasedCompensation",
                                     "rows": _rows([3e9] * 8)},
        "gross_profit": {"tag": "GrossProfit", "rows": _rows([60e9] * 8)},
        "dividends_paid": {"tag": "PaymentsOfDividendsCommonStock",
                           "rows": _rows([6e9] * 8)},
        "cash_and_equivalents": {"tag": "CashAndCashEquivalentsAtCarryingValue",
                                 "rows": _rows([20e9] * 8)},
        "short_term_investments": {"tag": "ShortTermInvestments",
                                   "rows": _rows([80e9] * 8)},
        "total_assets": {"tag": "Assets", "rows": _rows([700e9] * 8)},
        "total_debt": {"tag": "LongTermDebtNoncurrent + LongTermDebtCurrent",
                       "rows": _rows([40e9] * 8), "basis": "test basis"},
    }
    base.update(overrides)
    return base


def _payload(quarterly=None, extras=None):
    return build_quality_payload(
        "MSFT", "MICROSOFT CORP", 789019,
        quarterly if quarterly is not None else _quarterly(),
        extras if extras is not None else _extras(), today=TODAY)


def test_ok_payload_ttm_ratios_and_balance():
    p = _payload()
    assert p["status"] == "ok"
    assert p["window"]["quarters_shown"] == 8
    assert p["window"]["to_period_end"] == "2026-09-30"
    ttm = p["summary"]["ttm"]
    assert ttm["revenue"] == 400e9
    assert ttm["net_income"] == 100e9
    assert ttm["capital_return"] == 44e9
    ratios = p["summary"]["ratios"]
    assert ratios["cash_conversion_ocf_ttm"] == 1.2
    assert ratios["fcf_conversion_ttm"] == 0.8
    assert ratios["sbc_pct_revenue_ttm"] == 3.0
    assert ratios["capex_pct_ocf_ttm"] == pytest.approx(33.33, abs=0.01)
    assert ratios["capital_return_pct_fcf_ttm"] == 55.0
    balance = p["summary"]["balance"]
    assert balance["as_of"] == "2026-09-30"
    assert balance["net_debt"] == -60e9
    assert balance["is_net_cash"] is True
    assert balance["net_debt_to_ttm_ocf"] is None
    shares = p["summary"]["shares"]
    assert shares["latest_date"] == "2026-10-22"
    assert shares["year_ago_date"] == "2025-10-22"
    assert shares["change_pct"] == pytest.approx(-2.63, abs=0.01)
    assert p["flags"] == []


def test_quarter_cells_carry_source_and_ratios():
    q = _payload()["quarters"][0]
    cell = q["metrics"]["net_income"]
    assert cell["tag"] == "NetIncomeLoss"
    assert cell["source_url"] == (
        "https://www.sec.gov/Archives/edgar/data/789019/"
        "000078901926000001/0000789019-26-000001-index.htm")
    assert q["ratios"]["accrual_gap"] == -5e9
    assert q["ratios"]["cash_conversion_ocf"] == 1.2
    assert q["ratios"]["gross_margin_pct"] == 60.0
    assert q["ratios"]["capital_return"] == 11e9


def test_conversion_null_when_net_income_not_positive():
    quarterly = _quarterly(net_income={
        "tag": "NetIncomeLoss",
        "rows": _rows([-5e9, 25e9, 25e9, 25e9, 25e9, 25e9, 25e9, 25e9])})
    p = _payload(quarterly=quarterly)
    assert p["quarters"][0]["ratios"]["cash_conversion_ocf"] is None
    assert p["quarters"][0]["ratios"]["fcf_conversion"] is None
    # Accrual gap is still defined and disclosed.
    assert p["quarters"][0]["ratios"]["accrual_gap"] == -35e9


def test_ttm_null_when_a_quarter_is_missing_the_metric():
    extras = _extras(dividends_paid={
        "tag": "PaymentsOfDividendsCommonStock",
        "rows": _rows([6e9] * 3, periods=PERIODS[:3])})
    p = _payload(extras=extras)
    assert p["summary"]["ttm"]["dividends_paid"] is None
    # Capital return needs both components: a buybacks-only sum
    # presented as the total would understate it, so it is null.
    assert p["summary"]["ttm"]["capital_return"] is None


def test_missing_metrics_are_coverage_not_estimates():
    extras = _extras(gross_profit=None, capex=None)
    p = _payload(extras=extras)
    missing = {m["metric"] for m in p["coverage"]["missing"]}
    assert {"capex", "free_cash_flow", "gross_profit"} <= missing
    gp = next(m for m in p["coverage"]["missing"] if m["metric"] == "gross_profit")
    assert gp["tags_tried"] == ["GrossProfit"]
    assert p["quarters"][0]["metrics"]["capex"] is None
    assert p["quarters"][0]["ratios"]["capex_pct_revenue"] is None


def test_insufficient_history_is_unavailable_not_faked():
    quarterly = _quarterly(net_income={
        "tag": "NetIncomeLoss", "rows": _rows([25e9, 24e9], periods=PERIODS[:2])})
    p = _payload(quarterly=quarterly)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "insufficient_xbrl_history"
    assert p["summary"] is None
    assert p["window"]["quarters_shown"] == 2


def test_flags_fire_with_disclosed_thresholds():
    quarterly = _quarterly()
    extras = _extras(
        operating_cash_flow={"tag": "OCF", "rows": _rows([20e9] * 8)},
        capex={"tag": "CapEx", "rows": _rows([25e9, 21e9, 10e9, 22e9,
                                              10e9, 10e9, 10e9, 10e9])},
        share_based_compensation={"tag": "ShareBasedCompensation",
                                  "rows": _rows([15e9] * 8)},
        total_debt={"tag": "LongTermDebt", "rows": _rows([500e9] * 8),
                    "basis": "test"},
        cash_and_equivalents={"tag": "Cash", "rows": _rows([20e9] * 8)},
        short_term_investments=None,
    )
    p = _payload(quarterly=quarterly, extras=extras)
    ids = {f["id"] for f in p["flags"]}
    assert "ttm_ocf_below_net_income" in ids
    assert "sbc_intensity" in ids
    assert "capex_intensity" in ids
    assert "capital_return_over_fcf" in ids
    assert "net_debt_leverage" in ids
    assert "repeated_negative_fcf" in ids
    for flag in p["flags"]:
        assert flag["detail"] and flag["question"]


def test_parse_instant_by_period_keeps_current_and_comparative():
    payload = {"units": {"USD": [
        {"end": "2026-06-30", "val": 758, "accn": "a1", "fy": 2027,
         "fp": "Q1", "form": "10-Q", "filed": "2026-10-28"},
        {"end": "2026-09-30", "val": 779, "accn": "a1", "fy": 2027,
         "fp": "Q1", "form": "10-Q", "filed": "2026-10-28"},
        {"end": "2026-09-30", "val": 780, "accn": "a2", "fy": 2027,
         "fp": "Q2", "form": "10-Q", "filed": "2027-01-28"},
        {"end": "2026-09-30", "val": 1, "accn": "a3", "form": "8-K",
         "filed": "2026-11-01"},
        {"start": "2026-07-01", "end": "2026-09-30", "val": 2,
         "accn": "a4", "form": "10-Q", "filed": "2026-10-28"},
    ]}}
    rows = parse_instant_by_period(payload, "total_assets")
    assert [(r["period_end"], r["value"]) for r in rows] == [
        ("2026-09-30", 780), ("2026-06-30", 758)]


def test_resolve_total_debt_prefers_noncurrent_plus_current():
    tag, rows, basis = resolve_total_debt(
        _rows([30e9], periods=["2026-09-30"]),
        _rows([10e9], periods=["2026-09-30"]),
        _rows([99e9], periods=["2026-09-30"]),
        "2026-09-30")
    assert rows[0]["value"] == 40e9
    assert rows[0]["derived"] is True
    assert "Noncurrent" in basis


def test_resolve_total_debt_retired_tag_is_not_current():
    tag, rows, _basis = resolve_total_debt(
        _rows([30e9], periods=["2013-12-31"]), [],
        _rows([99e9], periods=["2013-12-31"]),
        "2026-09-30")
    assert tag is None and rows == []


def test_merge_flow_rows_parsed_wins_over_ytd_derived():
    parsed = _rows([3e9], periods=["2026-09-30"])
    ytd = _rows([9e9, 3e9], periods=["2026-09-30", "2026-06-30"])
    merged = merge_flow_rows(parsed, ytd)
    assert [(r["period_end"], r["value"]) for r in merged] == [
        ("2026-09-30", 3e9), ("2026-06-30", 3e9)]


def test_cached_rejects_invalid_ticker():
    with pytest.raises(ValueError):
        asyncio.run(earnings_quality_cached("not a ticker!"))


def test_ytd_derivation_groups_by_fiscal_year_start():
    # Current-year and prior-year comparative YTD rows share fy/fp;
    # grouping by start date must keep both years' quarters.
    payload = {"units": {"USD": [
        {"start": "2026-01-26", "end": "2026-04-26", "val": 50, "accn": "a1",
         "fy": 2027, "fp": "Q1", "form": "10-Q", "filed": "2026-05-20"},
        {"start": "2026-01-26", "end": "2026-07-26", "val": 74, "accn": "a2",
         "fy": 2027, "fp": "Q2", "form": "10-Q", "filed": "2026-08-26"},
        {"start": "2026-01-26", "end": "2026-10-25", "val": 123, "accn": "a3",
         "fy": 2027, "fp": "Q3", "form": "10-Q", "filed": "2026-12-09"},
        {"start": "2025-01-27", "end": "2025-04-27", "val": 27, "accn": "a1",
         "fy": 2027, "fp": "Q1", "form": "10-Q", "filed": "2026-05-20"},
        {"start": "2025-01-27", "end": "2025-07-27", "val": 43, "accn": "a2",
         "fy": 2027, "fp": "Q2", "form": "10-Q", "filed": "2026-08-26"},
        {"start": "2025-01-27", "end": "2025-10-26", "val": 67, "accn": "a3",
         "fy": 2027, "fp": "Q3", "form": "10-Q", "filed": "2026-12-09"},
    ]}}
    rows = derive_discrete_ytd_by_start(payload, "operating_cash_flow")
    assert [(r["period_end"], r["value"]) for r in rows] == [
        ("2026-10-25", 49), ("2026-07-26", 24),
        ("2025-10-26", 24), ("2025-07-27", 16)]

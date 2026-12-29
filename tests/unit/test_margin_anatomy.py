"""Margin & Operating Leverage Anatomy: margins, leverage, flags."""
import asyncio
from datetime import date

import pytest

from mesh.margin_anatomy import (
    build_margin_payload,
    margin_anatomy_cached,
)

TODAY = date(2026, 12, 28)
PERIODS = ["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31",
           "2025-09-30", "2025-06-30", "2025-03-31", "2024-12-31",
           "2024-09-30", "2024-06-30", "2024-03-31", "2023-12-31"]


def _rows(values, periods=PERIODS):
    return [{"metric": "x", "value": v, "unit": "USD", "period_end": p,
             "period_start": None, "duration_days": 90, "form": "10-Q",
             "filed": "2026-10-28", "accession": "0000789019-26-000001"}
            for v, p in zip(values, periods)]


def _entry(tag, values):
    return {"tag": tag, "rows": _rows(values)}


def _extras(**overrides):
    # Latest four quarters: revenue 100, COGS 40, GP 60, R&D 10,
    # SG&A 15, opex 25, operating income 35, pretax 36, tax 7.2,
    # net 28.8.  Prior four: revenue 80, GP 44, R&D 8, SG&A 12,
    # opex 20, operating income 24, pretax 24, tax 4.8, net 19.2.
    recent, prior, older = [0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11]

    def series(r, p, o=None):
        values = [None] * 12
        for i in recent:
            values[i] = r
        for i in prior:
            values[i] = p
        for i in older:
            values[i] = p if o is None else o
        return values

    base = {
        "revenue": _entry(
            "RevenueFromContractWithCustomerExcludingAssessedTax",
            series(100e9, 80e9)),
        "cost_of_revenue": _entry("CostOfRevenue",
                                  series(40e9, 36e9)),
        "gross_profit": _entry("GrossProfit", series(60e9, 44e9)),
        "research_development": _entry(
            "ResearchAndDevelopmentExpense", series(10e9, 8e9)),
        "selling_general_admin": _entry(
            "SellingGeneralAndAdministrativeExpense",
            series(15e9, 12e9)),
        "operating_expenses": _entry("OperatingExpenses",
                                     series(25e9, 20e9)),
        "operating_income": _entry("OperatingIncomeLoss",
                                   series(35e9, 24e9)),
        "pretax_income": _entry(
            "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
            "ExtraordinaryItemsNoncontrollingInterest",
            series(36e9, 24e9)),
        "income_tax": _entry("IncomeTaxExpenseBenefit",
                             series(7.2e9, 4.8e9)),
        "net_income": _entry("NetIncomeLoss", series(28.8e9, 19.2e9)),
    }
    base.update(overrides)
    return base


def _payload(extras=None):
    return build_margin_payload(
        "MSFT", "MICROSOFT CORP", 789019,
        extras if extras is not None else _extras(), today=TODAY)


def test_ok_payload_margins_and_ttm():
    p = _payload()
    assert p["status"] == "ok"
    assert p["window"]["anchor_metric"] == "revenue"
    assert p["window"]["quarters_shown"] == 12
    latest = p["quarters"][0]["derived"]
    assert latest["gross_margin_pct"] == 60.0
    assert latest["operating_margin_pct"] == 35.0
    assert latest["net_margin_pct"] == 28.8
    assert latest["rd_pct_of_revenue"] == 10.0
    assert latest["sga_pct_of_revenue"] == 15.0
    assert latest["opex_ratio_pct"] == 25.0
    assert latest["effective_tax_rate_pct"] == 20.0
    ttm = p["summary"]["ttm"]
    assert ttm["revenue"] == 400e9
    assert ttm["gross_margin_pct"] == 60.0
    prior = p["summary"]["prior_ttm"]
    assert prior["revenue"] == 320e9
    assert prior["gross_margin_pct"] == 55.0


def test_growth_leverage_and_incremental_margin():
    p = _payload()
    latest = p["quarters"][0]["derived"]
    # Revenue 100 vs 80 year-ago; opex 25 vs 20.
    assert latest["revenue_yoy_pct"] == 25.0
    assert latest["opex_growth_yoy_pct"] == 25.0
    assert latest["operating_leverage_gap_pp"] == 0.0
    # Δ operating income 11 on Δ revenue 20.
    assert latest["incremental_operating_margin_pct"] == 55.0
    assert latest["gross_margin_yoy_pp"] == 5.0
    cmp_ = p["summary"]["ttm_comparison"]
    assert cmp_["revenue_growth_pct"] == 25.0
    assert cmp_["incremental_operating_margin_pct"] == 55.0
    assert cmp_["operating_margin_pp"] == 5.0


def test_revenue_bridge_residual_is_real_remainder():
    bridge = _payload()["summary"]["revenue_bridge"]
    parts = {row["key"]: row for row in bridge["parts"]}
    assert parts["cost_of_revenue"]["pct_of_revenue"] == 40.0
    assert parts["research_development"]["pct_of_revenue"] == 10.0
    assert parts["sga_total"]["pct_of_revenue"] == 15.0
    # 400 - 160 - 40 - 60 - 140 = 0 residual in this fixture.
    assert bridge["other_operating_residual"] == 0
    assert bridge["operating_margin_pct"] == 35.0


def test_bank_gaps_stay_missing_not_estimated():
    extras = _extras()
    for metric in ("cost_of_revenue", "gross_profit",
                   "research_development", "operating_expenses"):
        extras.pop(metric)
    p = _payload(extras)
    assert p["status"] == "ok"
    latest = p["quarters"][0]["derived"]
    assert latest["gross_margin_pct"] is None
    # Opex is not derived as revenue - operating income.
    assert latest["opex_total"] is None
    assert latest["operating_margin_pct"] == 35.0
    missing = {m["metric"] for m in p["coverage"]["missing"]}
    assert {"gross_profit", "cost_of_revenue"} <= missing
    gross_note = next(m["note"] for m in p["coverage"]["missing"]
                      if m["metric"] == "gross_profit")
    assert "Banks and insurers" in gross_note


def test_split_sga_and_derived_opex_basis():
    extras = _extras()
    extras.pop("selling_general_admin")
    extras.pop("operating_expenses")
    extras["selling_marketing"] = _entry(
        "SellingAndMarketingExpense", [9e9] * 12)
    extras["general_admin"] = _entry(
        "GeneralAndAdministrativeExpense", [6e9] * 12)
    p = _payload(extras)
    latest = p["quarters"][0]["derived"]
    assert latest["sga_total"] == 15e9
    assert "both as filed" in latest["sga_basis"]
    # Opex derived as gross profit 60 - operating income 35.
    assert latest["opex_total"] == 25e9
    assert "Gross profit minus operating income" in latest["opex_basis"]


def test_partial_sga_is_null_not_partial():
    extras = _extras()
    extras.pop("selling_general_admin")
    extras["selling_marketing"] = _entry(
        "SellingAndMarketingExpense", [9e9] * 12)
    latest = _payload(extras)["quarters"][0]["derived"]
    assert latest["sga_total"] is None
    assert latest["sga_pct_of_revenue"] is None


def test_flags_fire_on_compression_and_leverage_gap():
    # Recent revenue flat vs prior, opex up, margins down.
    extras = _extras(
        revenue=_entry("Revenues", [80e9] * 12),
        gross_profit=_entry("GrossProfit",
                            [40e9] * 4 + [44e9] * 8),
        operating_expenses=_entry("OperatingExpenses",
                                  [28e9] * 4 + [20e9] * 8),
        operating_income=_entry("OperatingIncomeLoss",
                                [12e9] * 4 + [24e9] * 8),
        net_income=_entry("NetIncomeLoss",
                          [10e9] * 4 + [19.2e9] * 8),
    )
    codes = {f["code"] for f in _payload(extras)["flags"]}
    assert "gross_margin_compression" in codes
    assert "operating_margin_compression" in codes
    assert "opex_outgrowing_revenue" in codes


def test_no_flags_on_healthy_fixture():
    assert _payload()["flags"] == []


def test_insufficient_history_unavailable():
    extras = {"revenue": _entry("Revenues", [100e9, 90e9])}
    extras["revenue"]["rows"] = extras["revenue"]["rows"][:2]
    p = _payload(extras)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "insufficient_xbrl_history"
    assert p["summary"] is None


def test_metric_cells_carry_provenance():
    cell = _payload()["quarters"][0]["metrics"]["revenue"]
    assert cell["tag"].startswith("RevenueFromContract")
    assert cell["form"] == "10-Q"
    assert cell["accession"] == "0000789019-26-000001"
    assert cell["source_url"].endswith(
        "000078901926000001/0000789019-26-000001-index.htm")


def test_negative_pretax_tax_rate_null():
    extras = _extras(
        pretax_income=_entry(
            "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
            "ExtraordinaryItemsNoncontrollingInterest",
            [-5e9] * 12),
        income_tax=_entry("IncomeTaxExpenseBenefit", [1e9] * 12),
    )
    latest = _payload(extras)["quarters"][0]["derived"]
    assert latest["effective_tax_rate_pct"] is None


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(margin_anatomy_cached("not a ticker!"))


def test_stale_revenue_tag_unavailable_not_current():
    # JPM-style retired tag: quarters end in 2014.
    periods = ["2014-12-31", "2014-09-30", "2014-06-30",
               "2014-03-31", "2013-12-31", "2013-09-30"]
    extras = {"revenue": {"tag": "Revenues",
                          "rows": _rows([22e9] * 6, periods)}}
    p = build_margin_payload("JPM", "JPMORGAN CHASE & CO", 19617,
                             extras, today=TODAY)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "stale_xbrl_history"
    assert p["summary"] is None


def test_gross_profit_derived_from_cogs_when_untagged():
    extras = _extras()
    extras.pop("gross_profit")
    p = _payload(extras)
    latest = p["quarters"][0]["derived"]
    # Revenue 100 - COGS 40 = 60 derived gross profit.
    assert latest["gross_profit_total"] == 60e9
    assert latest["gross_margin_pct"] == 60.0
    assert "Revenue minus cost of revenue" in latest["gross_profit_basis"]
    assert p["summary"]["ttm"]["gross_margin_pct"] == 60.0

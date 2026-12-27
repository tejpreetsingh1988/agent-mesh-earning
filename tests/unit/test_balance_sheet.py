"""Balance Sheet X-Ray: alignment, ratio guards, cycle, flags."""
import asyncio
from datetime import date

import pytest

from mesh.balance_sheet import (
    balance_sheet_cached,
    build_balance_payload,
)

TODAY = date(2026, 12, 27)
PERIODS = ["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31",
           "2025-09-30", "2025-06-30", "2025-03-31", "2024-12-31"]


def _rows(values, periods=PERIODS):
    return [{"metric": "x", "value": v, "unit": "USD", "period_end": p,
             "period_start": None, "duration_days": 90, "form": "10-Q",
             "filed": "2026-10-28", "accession": "0000789019-26-000001"}
            for v, p in zip(values, periods)]


def _entry(tag, values):
    return {"tag": tag, "rows": _rows(values)}


def _quarterly(**overrides):
    base = {"total_revenue": _entry(
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        [100e9] * 8)}
    base.update(overrides)
    return base


def _extras(**overrides):
    base = {
        "total_assets": _entry("Assets", [700e9] * 8),
        "current_assets": _entry("AssetsCurrent", [200e9] * 8),
        "cash_and_equivalents": _entry(
            "CashAndCashEquivalentsAtCarryingValue", [20e9] * 8),
        "short_term_investments": _entry("ShortTermInvestments",
                                         [80e9] * 8),
        "receivables": _entry("AccountsReceivableNetCurrent",
                              [50e9] * 8),
        "inventory": _entry("InventoryNet", [10e9] * 8),
        "ppe_net": _entry("PropertyPlantAndEquipmentNet", [150e9] * 8),
        "goodwill": _entry("Goodwill", [80e9] * 8),
        "intangibles": _entry("IntangibleAssetsNetExcludingGoodwill",
                              [20e9] * 8),
        "current_liabilities": _entry("LiabilitiesCurrent", [100e9] * 8),
        "payables": _entry("AccountsPayableCurrent", [20e9] * 8),
        "total_liabilities": _entry("Liabilities", [300e9] * 8),
        "total_debt": {**_entry("LongTermDebtNoncurrent + "
                                "LongTermDebtCurrent", [40e9] * 8),
                       "basis": "test basis"},
        "equity": _entry("StockholdersEquity", [400e9] * 8),
        "retained_earnings": _entry("RetainedEarningsAccumulatedDeficit",
                                    [100e9] * 8),
        "cost_of_revenue": _entry("CostOfRevenue", [40e9] * 8),
        "operating_income": _entry("OperatingIncomeLoss", [30e9] * 8),
        "interest_expense": _entry("InterestExpense", [1e9] * 8),
        "depreciation_amortization": _entry(
            "DepreciationDepletionAndAmortization", [5e9] * 8),
        "operating_cash_flow": _entry(
            "NetCashProvidedByUsedInOperatingActivities", [35e9] * 8),
    }
    base.update(overrides)
    return base


def _payload(quarterly=None, extras=None):
    return build_balance_payload(
        "MSFT", "MICROSOFT CORP", 789019,
        quarterly if quarterly is not None else _quarterly(),
        extras if extras is not None else _extras(), today=TODAY)


def test_ok_payload_ratios_cycle_and_mix():
    p = _payload()
    assert p["status"] == "ok"
    assert p["window"]["anchor_metric"] == "total_assets"
    assert p["window"]["quarters_shown"] == 8
    ratios = p["summary"]["ratios"]
    assert ratios["current_ratio"] == 2.0
    assert ratios["quick_ratio"] == 1.5
    assert ratios["cash_ratio"] == 1.0
    assert ratios["equity_ratio_pct"] == pytest.approx(57.14, abs=0.01)
    assert ratios["goodwill_intangibles_pct_assets"] == \
        pytest.approx(14.29, abs=0.01)
    # Net cash: leverage multiples are null, never negative.
    assert p["summary"]["latest"]["net_debt"] == -60e9
    assert p["summary"]["latest"]["is_net_cash"] is True
    assert ratios["net_debt_to_ebitda_proxy"] is None
    assert ratios["net_debt_to_ttm_ocf"] is None
    assert ratios["interest_coverage_ttm"] == 30.0
    assert p["summary"]["ttm"]["ebitda_proxy"] == 140e9
    cycle = p["summary"]["cycle"]
    assert cycle["dso_days"] == pytest.approx(45.6, abs=0.1)
    assert cycle["dio_days"] == pytest.approx(22.8, abs=0.1)
    assert cycle["dpo_days"] == pytest.approx(45.6, abs=0.1)
    assert cycle["ccc_days"] == pytest.approx(22.8, abs=0.1)
    mix = p["summary"]["asset_mix"]
    assert mix[-1]["key"] == "other"
    assert mix[-1]["value"] == 700e9 - (100e9 + 50e9 + 10e9
                                        + 150e9 + 100e9)
    assert p["summary"]["latest"]["tangible_equity"] == 300e9
    assert p["flags"] == []


def test_quarter_cells_carry_source():
    q = _payload()["quarters"][0]
    cell = q["metrics"]["total_assets"]
    assert cell["tag"] == "Assets"
    assert cell["source_url"] == (
        "https://www.sec.gov/Archives/edgar/data/789019/"
        "000078901926000001/0000789019-26-000001-index.htm")
    assert q["ratios"]["working_capital"] == 100e9


def test_missing_current_classification_stays_missing():
    # Bank-style: no AssetsCurrent / LiabilitiesCurrent at all.
    extras = _extras(current_assets=None, current_liabilities=None,
                     inventory=None, payables=None)
    p = _payload(extras=extras)
    assert p["status"] == "ok"
    assert p["summary"]["ratios"]["current_ratio"] is None
    assert p["summary"]["cycle"]["ccc_days"] is None
    missing = {m["metric"] for m in p["coverage"]["missing"]}
    assert {"current_assets", "current_liabilities",
            "inventory"} <= missing
    # Equity cushion still computable from Assets + equity.
    assert p["summary"]["ratios"]["equity_ratio_pct"] is not None


def test_flags_fire_with_evidence():
    extras = _extras(
        current_assets=_entry("AssetsCurrent", [80e9] * 8),
        receivables=_entry("AccountsReceivableNetCurrent",
                           [90e9, 80e9, 70e9, 60e9,
                            50e9, 50e9, 50e9, 50e9]),
        total_debt={**_entry("LongTermDebt", [900e9] * 8),
                    "basis": "test"},
        equity=_entry("StockholdersEquity", [100e9] * 8),
        goodwill=_entry("Goodwill", [400e9] * 8),
        interest_expense=_entry("InterestExpense", [20e9] * 8),
    )
    p = _payload(extras=extras)
    codes = {f["code"] for f in p["flags"]}
    assert "current_ratio_below_one" in codes
    assert "net_debt_ebitda_high" in codes
    assert "interest_coverage_thin" in codes
    assert "equity_cushion_thin" in codes
    assert "goodwill_heavy" in codes
    assert "receivables_outgrowing_sales" in codes
    for flag in p["flags"]:
        assert flag["evidence"] and flag["question"]


def test_insufficient_history_unavailable():
    extras = _extras(total_assets=_entry("Assets", [700e9, 690e9]))
    # _entry zips to PERIODS, so two rows only.
    p = _payload(extras=extras)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "insufficient_xbrl_history"
    assert p["summary"] is None


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(balance_sheet_cached("not a ticker!"))

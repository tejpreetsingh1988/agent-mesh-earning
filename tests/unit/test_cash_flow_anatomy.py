"""Cash Flow Anatomy: reconciliation, allocation, flags, coverage."""
import asyncio
from datetime import date

import pytest

from mesh.cash_flow_anatomy import (
    build_cash_flow_payload,
    cash_flow_anatomy_cached,
)
from mesh.earnings_quality import derive_discrete_ytd_by_start

TODAY = date(2026, 12, 28)
PERIODS = ["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31",
           "2025-09-30", "2025-06-30", "2025-03-31", "2024-12-31"]


def _rows(values, periods=PERIODS):
    return [{"metric": "x", "value": v, "unit": "USD", "period_end": p,
             "period_start": None, "duration_days": 90, "form": "10-Q",
             "filed": "2026-10-28", "accession": "0000789019-26-000001"}
            for v, p in zip(values, periods)]


def _entry(tag, values):
    return {"tag": tag, "rows": _rows(values)}


def _extras(**overrides):
    # Per quarter: OCF 35, investing -15, financing -18, FX -1
    # => computed change +1 = reported +1 (exact reconciliation).
    # Cash balance rises 1 per quarter, matching the report.
    base = {
        "operating_cash_flow": _entry(
            "NetCashProvidedByUsedInOperatingActivities", [35e9] * 8),
        "investing_cash_flow": _entry(
            "NetCashProvidedByUsedInInvestingActivities", [-15e9] * 8),
        "financing_cash_flow": _entry(
            "NetCashProvidedByUsedInFinancingActivities", [-18e9] * 8),
        "net_change_in_cash": _entry(
            "CashCashEquivalentsRestrictedCashAndRestrictedCash"
            "EquivalentsPeriodIncreaseDecreaseIncluding"
            "ExchangeRateEffect", [1e9] * 8),
        "fx_effect_on_cash": _entry(
            "EffectOfExchangeRateOnCashAndCashEquivalents",
            [-1e9] * 8),
        "capex": _entry("PaymentsToAcquirePropertyPlantAndEquipment",
                        [10e9] * 8),
        "acquisitions": _entry(
            "PaymentsToAcquireBusinessesNetOfCashAcquired", [2e9] * 8),
        "securities_purchases": _entry(
            "PaymentsToAcquireAvailableForSaleSecurities", [8e9] * 8),
        "securities_proceeds": _entry(
            "ProceedsFromSaleOfAvailableForSaleSecurities",
            [6e9] * 8),
        "buybacks": _entry("PaymentsToRepurchaseCommonStock",
                           [9e9] * 8),
        "dividends_paid": _entry("PaymentsOfDividendsCommonStock",
                                 [6e9] * 8),
        "debt_proceeds": _entry("ProceedsFromIssuanceOfLongTermDebt",
                                [5e9] * 8),
        "debt_repayments": _entry("RepaymentsOfLongTermDebt",
                                  [3e9] * 8),
        "stock_issuance_proceeds": _entry(
            "ProceedsFromIssuanceOfCommonStock", [1e9] * 8),
        "share_based_compensation": _entry("ShareBasedCompensation",
                                           [3e9] * 8),
        "depreciation_amortization": _entry(
            "DepreciationDepletionAndAmortization", [5e9] * 8),
        "net_income": _entry("NetIncomeLoss", [25e9] * 8),
        "cash_and_equivalents": _entry(
            "CashAndCashEquivalentsAtCarryingValue",
            [27e9, 26e9, 25e9, 24e9, 23e9, 22e9, 21e9, 20e9]),
        "short_term_investments": _entry("ShortTermInvestments",
                                         [80e9] * 8),
    }
    base.update(overrides)
    return base


def _payload(extras=None):
    return build_cash_flow_payload(
        "MSFT", "MICROSOFT CORP", 789019,
        extras if extras is not None else _extras(), today=TODAY)


def test_ok_payload_ttm_allocation_and_reconciliation():
    p = _payload()
    assert p["status"] == "ok"
    assert p["window"]["anchor_metric"] == "operating_cash_flow"
    assert p["window"]["quarters_shown"] == 8
    ttm = p["summary"]["ttm"]
    assert ttm["operating_cash_flow"] == 140e9
    assert ttm["free_cash_flow"] == 100e9
    assert ttm["capital_return"] == 60e9
    assert ttm["capital_return_pct_fcf"] == 60.0
    assert ttm["capital_return_minus_fcf"] == -40e9
    assert ttm["allocation_pct_of_ocf"]["capex"] == \
        pytest.approx(28.57, abs=0.01)
    assert ttm["allocation_pct_of_ocf"]["buybacks"] == \
        pytest.approx(25.71, abs=0.01)
    assert ttm["net_debt_issuance"] == 8e9
    assert ttm["securities_net_flow"] == -8e9
    assert ttm["sbc_pct_of_ocf"] == pytest.approx(8.57, abs=0.01)
    recon = ttm["reconciliation"]
    assert recon["computed_change"] == 4e9
    assert recon["reported_change"] == 4e9
    assert recon["residual"] == 0
    assert recon["status"] == "reconciled"
    assert p["summary"]["prior_ttm"]["operating_cash_flow"] == 140e9
    uses = {r["key"]: r for r in p["summary"]["sources_uses"]["uses"]}
    assert uses["capex"]["value"] == 40e9
    assert p["flags"] == []


def test_quarter_derived_and_cash_balance_gap():
    q = _payload()["quarters"][0]
    derived = q["derived"]
    assert derived["free_cash_flow"] == 25e9
    assert derived["capital_return"] == 15e9
    assert derived["reconciliation"]["residual"] == 0
    assert derived["cash_balance_change"] == 1e9
    assert derived["cash_balance_gap_vs_reported"] == 0
    cell = q["metrics"]["operating_cash_flow"]
    assert cell["tag"] == "NetCashProvidedByUsedInOperatingActivities"
    assert cell["source_url"] == (
        "https://www.sec.gov/Archives/edgar/data/789019/"
        "000078901926000001/0000789019-26-000001-index.htm")


def test_reconciliation_residual_exact_and_flag():
    # Reported change 5e9 vs computed 1e9 => residual 4e9,
    # gross flows 35+15+18+1=69e9 => 5.797% > 1% threshold.
    extras = _extras(net_change_in_cash=_entry(
        "CashAndCashEquivalentsPeriodIncreaseDecrease", [5e9] * 8))
    p = _payload(extras)
    recon = p["quarters"][0]["derived"]["reconciliation"]
    assert recon["computed_change"] == 1e9
    assert recon["residual"] == 4e9
    assert recon["residual_pct_gross"] == pytest.approx(5.797, abs=0.001)
    assert recon["status"] == "residual"
    assert p["quarters"][0]["derived"][
        "cash_balance_gap_vs_reported"] == -4e9
    codes = {f["code"] for f in p["flags"]}
    assert "reconciliation_residual_large" in codes


def test_reconciliation_missing_input_is_null_not_estimated():
    extras = _extras(investing_cash_flow=None)
    p = _payload(extras)
    recon = p["quarters"][0]["derived"]["reconciliation"]
    assert recon["status"] == "unavailable"
    assert recon["computed_change"] is None
    assert recon["residual"] is None
    assert "investing" in recon["note"]
    missing = {m["metric"]: m for m in p["coverage"]["missing"]}
    assert "investing_cash_flow" in missing
    assert "NetCashProvidedByUsedInInvestingActivities" in \
        missing["investing_cash_flow"]["tags_tried"]


def test_fx_absent_basis_disclosed():
    extras = _extras(
        fx_effect_on_cash=None,
        net_change_in_cash=_entry(
            "CashAndCashEquivalentsPeriodIncreaseDecrease", [2e9] * 8))
    p = _payload(extras)
    recon = p["quarters"][0]["derived"]["reconciliation"]
    assert recon["fx_reported"] is False
    assert "treated as zero" in recon["fx_basis"]
    assert recon["computed_change"] == 2e9
    assert recon["residual"] == 0


def test_flags_fire_with_evidence():
    extras = _extras(
        operating_cash_flow=_entry(
            "NetCashProvidedByUsedInOperatingActivities",
            [20e9] * 8),
        capex=_entry("PaymentsToAcquirePropertyPlantAndEquipment",
                     [30e9] * 8),
        acquisitions=_entry(
            "PaymentsToAcquireBusinessesNetOfCashAcquired",
            [25e9] * 8),
        buybacks=_entry("PaymentsToRepurchaseCommonStock", [10e9] * 8),
        dividends_paid=_entry("PaymentsOfDividendsCommonStock",
                              [5e9] * 8),
        share_based_compensation=_entry("ShareBasedCompensation",
                                        [8e9] * 8),
    )
    p = _payload(extras)
    codes = {f["code"] for f in p["flags"]}
    # FCF TTM = 80-120 = -40e9, capital return 60e9, net debt
    # issuance +8e9, acquisitions 100e9 > OCF 80e9, capex > OCF,
    # SBC 32e9 = 40% of OCF.
    assert "fcf_negative_capital_return" in codes
    assert "debt_funded_returns" in codes
    assert "acquisitions_exceed_ocf" in codes
    assert "capex_exceeds_ocf" in codes
    assert "sbc_high_share_ocf" in codes
    # Exceeds-FCF flag requires positive FCF (the negative case
    # has its own flag), so it must not double-fire.
    assert "capital_return_exceeds_fcf" not in codes
    for flag in p["flags"]:
        assert flag["evidence"] and flag["question"]


def test_negative_ocf_flag_and_allocation_suppressed():
    extras = _extras(operating_cash_flow=_entry(
        "NetCashProvidedByUsedInOperatingActivities", [-5e9] * 8))
    p = _payload(extras)
    codes = {f["code"] for f in p["flags"]}
    assert "ocf_negative_ttm" in codes
    alloc = p["summary"]["ttm"]["allocation_pct_of_ocf"]
    assert all(v is None for v in alloc.values())
    assert p["summary"]["ttm"]["sbc_pct_of_ocf"] is None


def test_capital_return_untagged_component_and_blocked():
    # No dividends tag at all: return is buybacks alone.
    p = _payload(_extras(dividends_paid=None))
    assert p["summary"]["ttm"]["capital_return"] == 36e9
    # Dividends tagged but missing the latest quarter: the
    # quarterly total is null, never buybacks-only-as-whole.
    rows = _rows([6e9] * 7, periods=PERIODS[1:])
    extras = _extras(dividends_paid={
        "tag": "PaymentsOfDividendsCommonStock", "rows": rows})
    p = _payload(extras)
    assert p["quarters"][0]["derived"]["capital_return"] is None
    assert p["quarters"][1]["derived"]["capital_return"] == 15e9


def test_net_debt_issuance_requires_both_sides():
    p = _payload(_extras(debt_repayments=None))
    assert p["quarters"][0]["derived"]["net_debt_issuance"] is None
    assert p["summary"]["ttm"]["net_debt_issuance"] is None
    p = _payload(_extras(securities_proceeds=None))
    assert p["summary"]["ttm"]["securities_net_flow"] is None


def test_discrete_ytd_derivation_feeds_anchor():
    # YTD rows sharing a fiscal-year start difference into
    # discrete quarters (the helper the fetch path merges in).
    payload = {"units": {"USD": [
        {"form": "10-Q", "fp": "Q1", "start": "2026-01-01",
         "end": "2026-03-31", "val": 10e9, "filed": "2026-04-28",
         "accn": "0000789019-26-000001"},
        {"form": "10-Q", "fp": "Q2", "start": "2026-01-01",
         "end": "2026-06-30", "val": 25e9, "filed": "2026-07-28",
         "accn": "0000789019-26-000002"},
        {"form": "10-Q", "fp": "Q3", "start": "2026-01-01",
         "end": "2026-09-30", "val": 45e9, "filed": "2026-10-28",
         "accn": "0000789019-26-000003"},
    ]}}
    rows = derive_discrete_ytd_by_start(payload, "operating_cash_flow")
    by_end = {r["period_end"]: r for r in rows}
    assert by_end["2026-06-30"]["value"] == 15e9
    assert by_end["2026-09-30"]["value"] == 20e9
    assert by_end["2026-09-30"]["derived"] is True


def test_insufficient_history_unavailable():
    extras = _extras(operating_cash_flow=_entry(
        "NetCashProvidedByUsedInOperatingActivities", [35e9, 34e9]))
    p = _payload(extras)
    assert p["status"] == "unavailable"
    assert p["reason"]["code"] == "insufficient_xbrl_history"
    assert p["summary"] is None
    assert "6-K" in p["error"]


def test_no_ocf_at_all_unavailable_with_coverage():
    p = _payload({})
    assert p["status"] == "unavailable"
    assert p["window"]["quarters_shown"] == 0
    missing = {m["metric"] for m in p["coverage"]["missing"]}
    assert "operating_cash_flow" in missing


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(cash_flow_anatomy_cached("not a ticker!"))

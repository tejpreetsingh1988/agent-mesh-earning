"""Tax Anatomy: effective/cash rates, mix, deferred, flags."""
import asyncio
from datetime import date

import pytest

from mesh.tax_anatomy import build_tax_anatomy_payload, tax_anatomy_cached

TODAY = date(2026, 12, 31)
PERIODS = ["2026-09-30", "2026-06-30", "2026-03-31", "2025-12-31",
           "2025-09-30", "2025-06-30", "2025-03-31", "2024-12-31",
           "2024-09-30", "2024-06-30", "2024-03-31", "2023-12-31"]


def _rows(values, periods=PERIODS):
    return [{"metric": "x", "value": v, "unit": "USD",
             "period_end": p, "period_start": None,
             "duration_days": 90, "form": "10-Q",
             "filed": "2026-10-28",
             "accession": "0000789019-26-000001"}
            for v, p in zip(values, periods)]


def _entry(tag, values):
    return {"tag": tag, "rows": _rows(values)}


def _extras(**overrides):
    # Recent 4 quarters each: pretax 25B, tax 5B (20%), current
    # 4B, deferred 1B, cash taxes 4.5B (18%), net 20B, rev 80B.
    # Prior 8: pretax 20B, tax 3B (15%), current 2.4B, deferred
    # 0.6B, cash 3.6B (18%), net 17B, rev 70B.
    # Instants flat: DTA 10B, DTL 14B, UTB 3B, VA 1B, payable 1B.
    def series(r, p):
        return [r] * 4 + [p] * 8

    base = {
        "pretax_income": _entry(
            "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
            "ExtraordinaryItemsNoncontrollingInterest",
            series(25e9, 20e9)),
        "income_tax": _entry("IncomeTaxExpenseBenefit",
                             series(5e9, 3e9)),
        "current_tax": _entry("CurrentIncomeTaxExpenseBenefit",
                              series(4e9, 2.4e9)),
        "deferred_tax": _entry("DeferredIncomeTaxExpenseBenefit",
                               series(1e9, 0.6e9)),
        "cash_taxes_paid": _entry("IncomeTaxesPaid",
                                  series(4.5e9, 3.6e9)),
        "net_income": _entry("NetIncomeLoss", series(20e9, 17e9)),
        "revenue": _entry(
            "RevenueFromContractWithCustomerExcludingAssessedTax",
            series(80e9, 70e9)),
        "deferred_tax_assets": _entry(
            "DeferredTaxAssetsNetNoncurrent", [10e9] * 12),
        "deferred_tax_liabilities": _entry(
            "DeferredTaxLiabilitiesNoncurrent", [14e9] * 12),
        "unrecognized_tax_benefits": _entry(
            "UnrecognizedTaxBenefits", [3e9] * 12),
        "valuation_allowance": _entry(
            "DeferredTaxAssetsValuationAllowance", [1e9] * 12),
        "income_taxes_payable": _entry(
            "IncomeTaxesPayable", [1e9] * 12),
    }
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


def _payload(**overrides):
    return build_tax_anatomy_payload(
        "MSFT", "Microsoft", 789019, _extras(**overrides),
        today=TODAY)


def test_ok_payload_rates_mix_and_deferred():
    data = _payload()
    assert data["status"] == "ok"
    assert data["window"]["quarters_shown"] == 12
    assert data["window"]["anchor_metric"] == "pretax_income"
    ttm = data["summary"]["ttm"]
    assert ttm["pretax_income"] == 100e9
    assert ttm["income_tax"] == 20e9
    assert ttm["effective_tax_rate_pct"] == 20.0
    assert ttm["cash_taxes_paid"] == 18e9
    assert ttm["cash_tax_rate_pct"] == 18.0
    assert ttm["cash_vs_expense_gap"] == -2e9
    assert ttm["cash_vs_expense_gap_pp"] == -2.0
    assert ttm["current_tax_share_pct"] == 80.0
    assert ttm["deferred_tax_share_pct"] == 20.0
    assert ttm["current_plus_deferred"] == 20e9
    assert ttm["current_deferred_gap_vs_total"] == 0.0
    # Instants are latest balances, never summed over quarters.
    assert ttm["deferred_tax_assets"] == 10e9
    assert ttm["deferred_tax_liabilities"] == 14e9
    assert ttm["net_deferred_position"] == -4e9
    assert ttm["unrecognized_tax_benefits"] == 3e9
    assert ttm["utb_pct_of_pretax"] == 3.0
    assert ttm["valuation_allowance_pct"] == pytest.approx(
        9.09, abs=0.01)
    assert ttm["taxes_payable_pct_of_tax_expense"] == 5.0
    assert ttm["net_income_gap"] == 0.0
    assert data["flags"] == []


def test_comparison_vs_prior_ttm():
    data = _payload()
    cmp_ = data["summary"]["comparison"]
    assert cmp_["pretax_growth_pct"] == 25.0
    assert cmp_["income_tax_growth_pct"] == pytest.approx(
        66.67, abs=0.01)
    assert cmp_["cash_taxes_growth_pct"] == 25.0
    # Effective 20% vs prior 15% = +5pp; cash flat at 18%.
    assert cmp_["effective_rate_pp"] == 5.0
    assert cmp_["cash_rate_pp"] == 0.0
    assert cmp_["net_deferred_change"] == 0.0
    assert cmp_["utb_change"] == 0.0
    prior = data["summary"]["prior_ttm"]
    assert prior["instant_as_of"] == "2025-09-30"


def test_quarter_cells_source_linked_and_derived():
    data = _payload()
    q = data["quarters"][0]
    cell = q["metrics"]["income_tax"]
    assert cell["tag"] == "IncomeTaxExpenseBenefit"
    assert cell["accession"] == "0000789019-26-000001"
    assert cell["source_url"].endswith(
        "000078901926000001/0000789019-26-000001-index.htm")
    assert q["derived"]["effective_tax_rate_pct"] == 20.0
    assert q["derived"]["cash_tax_rate_pct"] == 18.0
    # Quarter UTB share uses quarter pretax (3/25), TTM uses TTM.
    assert q["derived"]["utb_pct_of_pretax"] == 12.0


def test_loss_period_rates_null_with_reason():
    data = _payload(pretax_income=_entry(
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
        "ExtraordinaryItemsNoncontrollingInterest",
        [-5e9] * 12))
    assert data["status"] == "ok"
    ttm = data["summary"]["ttm"]
    assert ttm["effective_tax_rate_pct"] is None
    assert ttm["cash_tax_rate_pct"] is None
    assert ttm["cash_vs_expense_gap_pp"] is None
    assert "loss period" in ttm["effective_tax_basis"]
    assert ttm["utb_pct_of_pretax"] is None
    codes = {f["code"] for f in data["flags"]}
    assert "pretax_loss_ttm" in codes
    # Tax expense on a loss is its own question.
    assert "tax_expense_despite_loss" in codes


def test_high_effective_rate_and_benefit_flags():
    high = _payload(income_tax=_entry(
        "IncomeTaxExpenseBenefit", [10e9] * 12))
    assert "effective_rate_high" in {f["code"] for f in high["flags"]}
    benefit = _payload(income_tax=_entry(
        "IncomeTaxExpenseBenefit", [-1e9] * 12))
    codes = {f["code"] for f in benefit["flags"]}
    assert "tax_benefit_profitable_ttm" in codes
    assert benefit["summary"]["ttm"]["effective_tax_rate_pct"] == -4.0
    # Shares of a negative total stay null.
    assert benefit["summary"]["ttm"]["current_tax_share_pct"] is None


def test_cash_divergence_and_rate_swing_flags():
    data = _payload(cash_taxes_paid=_entry(
        "IncomeTaxesPaid", [9e9] * 4 + [3.6e9] * 8))
    codes = {f["code"] for f in data["flags"]}
    # Cash rate 36% vs effective 20% = +16pp.
    assert "cash_rate_diverges" in codes
    swing = _payload(income_tax=_entry(
        "IncomeTaxExpenseBenefit", [8e9] * 4 + [2e9] * 8))
    # Effective 32% vs prior 10% = +22pp.
    assert "effective_rate_swing" in {
        f["code"] for f in swing["flags"]}


def test_utb_deferred_and_valuation_flags():
    data = _payload(
        unrecognized_tax_benefits=_entry(
            "UnrecognizedTaxBenefits", [30e9] * 12),
        deferred_tax=_entry("DeferredIncomeTaxExpenseBenefit",
                            [4e9] * 12),
        current_tax=_entry("CurrentIncomeTaxExpenseBenefit",
                           [1e9] * 12),
        valuation_allowance=_entry(
            "DeferredTaxAssetsValuationAllowance", [5e9] * 12))
    codes = {f["code"] for f in data["flags"]}
    assert "utb_large_vs_pretax" in codes  # 30% of TTM pretax
    assert "deferred_share_dominant" in codes  # 80% deferred
    assert "valuation_allowance_large" in codes  # 5/(10+5)=33%


def test_net_deferred_large_flags_both_directions():
    dta = _payload(deferred_tax_assets=_entry(
        "DeferredTaxAssetsNetNoncurrent", [130e9] * 12),
        deferred_tax_liabilities=_entry(
            "DeferredTaxLiabilitiesNoncurrent", [10e9] * 12))
    assert "net_dta_large_vs_pretax" in {
        f["code"] for f in dta["flags"]}
    dtl = _payload(deferred_tax_liabilities=_entry(
        "DeferredTaxLiabilitiesNoncurrent", [130e9] * 12))
    assert "net_dtl_large_vs_pretax" in {
        f["code"] for f in dtl["flags"]}


def test_payable_and_mismatch_flags():
    data = _payload(
        income_taxes_payable=_entry("IncomeTaxesPayable",
                                    [15e9] * 12),
        current_tax=_entry("CurrentIncomeTaxExpenseBenefit",
                           [2e9] * 12))
    codes = {f["code"] for f in data["flags"]}
    assert "taxes_payable_large" in codes  # 15/20 = 75%
    # Current+deferred = 12B vs total 20B, gap 40% of total.
    assert "current_deferred_mismatch" in codes


def test_missing_concepts_stay_missing():
    data = _payload(cash_taxes_paid=None,
                    unrecognized_tax_benefits=None,
                    valuation_allowance=None)
    ttm = data["summary"]["ttm"]
    assert ttm["cash_tax_rate_pct"] is None
    assert ttm["cash_vs_expense_gap"] is None
    assert ttm["utb_pct_of_pretax"] is None
    assert ttm["valuation_allowance_pct"] is None
    missing = {m["metric"]: m for m in data["coverage"]["missing"]}
    assert missing["cash_taxes_paid"]["tags_tried"] == [
        "IncomeTaxesPaid", "IncomeTaxesPaidNet"]
    assert "pretax_income" in {
        m["metric"] for m in data["coverage"]["available"]}


def test_one_sided_deferred_null_net_position():
    data = _payload(deferred_tax_liabilities=None)
    assert data["summary"]["ttm"]["net_deferred_position"] is None
    assert data["quarters"][0]["derived"][
        "net_deferred_position"] is None


def test_tagged_flow_missing_quarter_blocks_ttm():
    rows = [r for i, r in enumerate(_rows([5e9] * 12)) if i != 1]
    data = _payload(income_tax={
        "tag": "IncomeTaxExpenseBenefit", "rows": rows})
    assert data["summary"]["ttm"]["income_tax"] is None
    assert data["summary"]["ttm"]["effective_tax_rate_pct"] is None


def test_stale_anchor_unavailable():
    old = ["2020-09-30", "2020-06-30", "2020-03-31", "2019-12-31"]
    extras = _extras(pretax_income={
        "tag": "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
               "ExtraordinaryItemsNoncontrollingInterest",
        "rows": _rows([25e9] * 4, periods=old)})
    data = build_tax_anatomy_payload(
        "OLD", "Old Co", 1, extras, today=TODAY)
    assert data["status"] == "unavailable"
    assert data["reason"]["code"] == "stale_xbrl_history"
    assert data["summary"] is None


def test_insufficient_history_unavailable():
    extras = _extras(pretax_income={
        "tag": "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
               "ExtraordinaryItemsNoncontrollingInterest",
        "rows": _rows([25e9] * 2, periods=PERIODS[:2])})
    data = build_tax_anatomy_payload(
        "BN", "Foreign Co", 2, extras, today=TODAY)
    assert data["status"] == "unavailable"
    assert data["reason"]["code"] == "insufficient_xbrl_history"


def test_derived_q4_cell_marked():
    rows = _rows([25e9] * 12)
    rows[3]["derived"] = True
    rows[3]["derivation"] = "Full year minus nine months."
    data = _payload(pretax_income={
        "tag": "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
               "ExtraordinaryItemsNoncontrollingInterest",
        "rows": rows})
    cell = data["quarters"][3]["metrics"]["pretax_income"]
    assert cell["derived"] is True
    assert "nine months" in cell["derivation"]


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(tax_anatomy_cached("!!bad!!"))
    with pytest.raises(ValueError):
        asyncio.run(tax_anatomy_cached(""))


def test_coverage_names_tags_tried():
    data = _payload(deferred_tax_assets=None, current_tax=None)
    missing = {m["metric"]: m for m in data["coverage"]["missing"]}
    assert "DeferredTaxAssetsNet" in \
        missing["deferred_tax_assets"]["tags_tried"]
    assert missing["current_tax"]["tags_tried"] == [
        "CurrentIncomeTaxExpenseBenefit"]
    assert "annual 10-K" in missing["deferred_tax_assets"]["note"]

"""Lease Anatomy: liability resolution, shares, flags, guards."""
import asyncio
from datetime import date

import pytest

from mesh.lease_anatomy import (
    _parse_rate_by_period,
    _resolve_liability,
    build_lease_anatomy_payload,
    lease_anatomy_cached,
)

TODAY = date(2027, 1, 1)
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
    # Assets 400B. Operating: tagged total 30B, noncurrent 24B
    # (current derived 6B). Finance: current 2B + noncurrent 8B
    # = 10B. Tagged total 40B = 10% assets, current 8B = 20%,
    # finance share 25%. ROU 28B + 9B = 37B (92.5%).
    # Flows/q: op cost 1B, fin amort .3B, fin interest .2B
    # (known cost 1.5B/q = 6B TTM); cash op .9B + fin princ .4B
    # = 1.3B/q; new ROU .5B + .25B; revenue 50B/q; OCF 20B/q.
    base = {
        "total_assets": _entry("Assets", [400e9] * 12),
        "operating_lease_liability_noncurrent": _entry(
            "OperatingLeaseLiabilityNoncurrent", [24e9] * 12),
        "operating_lease_liability_tagged_total": _entry(
            "OperatingLeaseLiability", [30e9] * 12),
        "finance_lease_liability_current": _entry(
            "FinanceLeaseLiabilityCurrent", [2e9] * 12),
        "finance_lease_liability_noncurrent": _entry(
            "FinanceLeaseLiabilityNoncurrent", [8e9] * 12),
        "operating_rou_asset": _entry(
            "OperatingLeaseRightOfUseAsset", [28e9] * 12),
        "finance_rou_asset": _entry(
            "FinanceLeaseRightOfUseAsset", [9e9] * 12),
        "operating_discount_rate": _entry(
            "OperatingLeaseWeightedAverageDiscountRatePercent",
            [0.041] * 12),
        "finance_discount_rate": _entry(
            "FinanceLeaseWeightedAverageDiscountRatePercent",
            [0.045] * 12),
        "cash_and_equivalents": _entry(
            "CashAndCashEquivalentsAtCarryingValue", [50e9] * 12),
        "long_term_debt_current": _entry(
            "LongTermDebtCurrent", [5e9] * 12),
        "long_term_debt_noncurrent": _entry(
            "LongTermDebtNoncurrent", [55e9] * 12),
        "operating_lease_cost": _entry(
            "OperatingLeaseCost", [1e9] * 12),
        "finance_lease_amortization": _entry(
            "FinanceLeaseRightOfUseAssetAmortization", [0.3e9] * 12),
        "finance_lease_interest": _entry(
            "FinanceLeaseInterestExpense", [0.2e9] * 12),
        "operating_lease_payments": _entry(
            "OperatingLeasePayments", [0.9e9] * 12),
        "finance_lease_principal_payments": _entry(
            "FinanceLeasePrincipalPayments", [0.4e9] * 12),
        "rou_obtained_operating": _entry(
            "RightOfUseAssetObtainedInExchangeForOperatingLeaseLiability",
            [0.5e9] * 12),
        "rou_obtained_finance": _entry(
            "RightOfUseAssetObtainedInExchangeForFinanceLeaseLiability",
            [0.25e9] * 12),
        "revenue": _entry(
            "RevenueFromContractWithCustomerExcludingAssessedTax",
            [50e9] * 12),
        "operating_cash_flow": _entry(
            "NetCashProvidedByUsedInOperatingActivities",
            [20e9] * 12),
    }
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


def _payload(**overrides):
    return build_lease_anatomy_payload(
        "MSFT", "Microsoft", 789019, _extras(**overrides),
        today=TODAY)


def test_ok_payload_resolution_and_shares():
    data = _payload()
    assert data["status"] == "ok"
    assert data["window"]["quarters_shown"] == 12
    assert data["window"]["anchor_metric"] == "total_assets"
    ttm = data["summary"]["ttm"]
    # Tagged total wins for operating; current derived 30-24=6.
    assert ttm["operating_lease_liability"] == 30e9
    assert "derived as tagged total" in \
        ttm["operating_lease_liability_basis"]
    # Finance total is current + noncurrent.
    assert ttm["finance_lease_liability"] == 10e9
    assert ttm["tagged_lease_liability"] == 40e9
    assert ttm["current_lease_liability"] == 8e9
    assert ttm["current_share_pct"] == 20.0
    assert ttm["lease_liability_pct_assets"] == 10.0
    assert ttm["finance_share_pct"] == 25.0
    assert ttm["rou_assets_tagged"] == 37e9
    assert ttm["rou_vs_liability_pct"] == 92.5
    assert ttm["tagged_debt"] == 60e9
    assert ttm["lease_share_of_lease_plus_debt_pct"] == 40.0
    assert ttm["current_lease_vs_cash_pct"] == 16.0
    assert ttm["operating_discount_rate_pct"] == pytest.approx(4.1)
    assert ttm["finance_discount_rate_pct"] == pytest.approx(4.5)
    # Flows sum over four quarters; instants never sum.
    assert ttm["total_assets"] == 400e9
    assert ttm["lease_cost_known"] == pytest.approx(6e9)
    assert ttm["lease_cost_pct_revenue"] == pytest.approx(3.0)
    assert ttm["cash_lease_payments_known"] == pytest.approx(5.2e9)
    assert ttm["cash_lease_pct_operating_cash_flow"] == \
        pytest.approx(6.5)
    assert ttm["new_rou_obtained_known"] == pytest.approx(3e9)
    assert ttm["new_rou_pct_of_liability"] == pytest.approx(7.5)
    assert data["flags"] == []


def test_missing_finance_class_not_assumed_zero():
    data = _payload(
        finance_lease_liability_current=None,
        finance_lease_liability_noncurrent=None,
        finance_rou_asset=None)
    ttm = data["summary"]["ttm"]
    assert ttm["finance_lease_liability"] is None
    assert ttm["tagged_lease_liability"] == 30e9
    assert "not assumed to be zero" in \
        ttm["tagged_lease_liability_basis"]
    missing = {m["metric"] for m in data["coverage"]["missing"]}
    assert "finance_lease_liability_current" in missing


def test_resolve_liability_paths():
    assert _resolve_liability(2, 8, None)[0] == 10
    assert _resolve_liability(None, 24, 30)[:2] == (30, 6)
    assert _resolve_liability(6, 24, 31)[0] == 31  # tagged wins
    assert _resolve_liability(None, 24, None)[0] is None
    assert _resolve_liability(None, None, None) == (None, None, None)


def test_flags_fire_with_thresholds():
    data = _payload(
        total_assets=_entry("Assets", [200e9] * 12),
        operating_discount_rate=_entry(
            "OperatingLeaseWeightedAverageDiscountRatePercent",
            [0.09] * 12),
        cash_and_equivalents=_entry(
            "CashAndCashEquivalentsAtCarryingValue", [5e9] * 12))
    codes = {f["code"] for f in data["flags"]}
    assert "leases_large_vs_assets" in codes  # 40/200 = 20%
    assert "operating_discount_rate_high" in codes
    assert "current_lease_exceeds_cash" in codes  # 8/5 = 160%
    for flag in data["flags"]:
        assert "threshold" in flag["evidence"]


def test_growth_flag_and_comparison():
    # Latest balance 40B vs prior-window 20B: operating total
    # doubles in the newest four quarters.
    totals = [30e9] * 4 + [15e9] * 8
    noncurrent = [24e9] * 4 + [12e9] * 8
    data = _payload(
        operating_lease_liability_tagged_total=_entry(
            "OperatingLeaseLiability", totals),
        operating_lease_liability_noncurrent=_entry(
            "OperatingLeaseLiabilityNoncurrent", noncurrent))
    cmp_ = data["summary"]["comparison"]
    # Prior instant is quarter 5 (index 4): 15 + 10 = 25B.
    assert cmp_["tagged_lease_liability_change"] == 15e9
    assert cmp_["tagged_lease_liability_growth_pct"] == 60.0
    codes = {f["code"] for f in data["flags"]}
    assert "lease_book_expanding_fast" in codes


def test_stale_anchor_unavailable():
    old = ["2024-09-30", "2024-06-30", "2024-03-31", "2023-12-31"]
    data = _payload(total_assets={
        "tag": "Assets", "rows": _rows([400e9] * 4, old)})
    assert data["status"] == "unavailable"
    assert data["reason"]["code"] == "stale_xbrl_history"
    assert data["summary"] is None


def test_insufficient_history_unavailable():
    data = build_lease_anatomy_payload(
        "BN", "Brookfield", 1, {}, today=TODAY)
    assert data["status"] == "unavailable"
    assert data["reason"]["code"] == "insufficient_xbrl_history"


def test_rate_parser_pure_unit_and_dedupe():
    payload = {"units": {"pure": [
        {"end": "2026-09-30", "val": 0.041, "form": "10-Q",
         "filed": "2026-10-28", "accn": "a1"},
        {"end": "2026-09-30", "val": 0.04, "form": "10-Q",
         "filed": "2026-10-01", "accn": "a0"},
        {"end": "2026-06-30", "val": 0.04, "form": "10-Q",
         "filed": "2026-07-28", "accn": "a2",
         "start": "2026-04-01"},
    ]}}
    rows = _parse_rate_by_period(payload, "operating_discount_rate")
    assert len(rows) == 1
    assert rows[0]["value"] == 0.041  # latest filed wins


def test_invalid_ticker_rejected():
    with pytest.raises(ValueError):
        asyncio.run(lease_anatomy_cached("!!bad!!"))
    with pytest.raises(ValueError):
        asyncio.run(lease_anatomy_cached(""))

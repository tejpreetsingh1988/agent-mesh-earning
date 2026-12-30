"""Capital Allocation Anatomy: deployment mix, %OCF, flags."""
import asyncio
from datetime import date

import pytest

from mesh.capital_allocation import (
    build_capital_allocation_payload,
    capital_allocation_cached,
)

TODAY = date(2026, 12, 30)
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
    # Recent 4 quarters each: OCF 40B, capex 10B, R&D 8B,
    # acquisitions 2B, buybacks 6B, dividends 4B, debt issued 3B,
    # debt repaid 5B, SBC 2B, net income 25B, revenue 80B.
    # Prior 8: OCF 32B, capex 6B, R&D 8B, buybacks 3B, div 4B.
    def series(r, p):
        return [r] * 4 + [p] * 8

    base = {
        "operating_cash_flow": _entry(
            "NetCashProvidedByUsedInOperatingActivities",
            series(40e9, 32e9)),
        "capex": _entry("PaymentsToAcquirePropertyPlantAndEquipment",
                        series(10e9, 6e9)),
        "research_development": _entry(
            "ResearchAndDevelopmentExpense", series(8e9, 8e9)),
        "acquisitions": _entry(
            "PaymentsToAcquireBusinessesNetOfCashAcquired",
            series(2e9, 0.0)),
        "buybacks": _entry("PaymentsToRepurchaseCommonStock",
                           series(6e9, 3e9)),
        "dividends_paid": _entry("PaymentsOfDividendsCommonStock",
                                 series(4e9, 4e9)),
        "debt_issued": _entry("ProceedsFromIssuanceOfLongTermDebt",
                              series(3e9, 3e9)),
        "debt_repaid": _entry("RepaymentsOfLongTermDebt",
                              series(5e9, 5e9)),
        "share_based_compensation": _entry(
            "ShareBasedCompensation", series(2e9, 2e9)),
        "net_income": _entry("NetIncomeLoss", series(25e9, 20e9)),
        "revenue": _entry(
            "RevenueFromContractWithCustomerExcludingAssessedTax",
            series(80e9, 70e9)),
    }
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


def _payload(**overrides):
    return build_capital_allocation_payload(
        "MSFT", "Microsoft", 789019, _extras(**overrides),
        today=TODAY)


def test_ok_payload_deployment_mix_and_pct_ocf():
    data = _payload()
    assert data["status"] == "ok"
    assert data["window"]["quarters_shown"] == 12
    ttm = data["summary"]["ttm"]
    assert ttm["operating_cash_flow"] == 160e9
    # Deployment = capex 40 + acq 8 + buybacks 24 + div 16 = 88B.
    # R&D (32B TTM) is NOT in deployment (no double-count).
    assert ttm["cash_deployment"] == 88e9
    assert ttm["deployment_pct_of_ocf"] == 55.0
    assert ttm["mix_shares"]["capex"] == pytest.approx(45.45, abs=0.01)
    assert ttm["mix_shares"]["buybacks"] == pytest.approx(27.27, abs=0.01)
    assert ttm["pct_of_ocf"]["capex"] == 25.0
    assert ttm["pct_of_ocf"]["research_development"] == 20.0
    assert ttm["free_cash_flow"] == 120e9
    assert ttm["shareholder_return"] == 40e9
    assert ttm["shareholder_return_pct_ocf"] == 25.0
    assert ttm["shareholder_return_pct_fcf"] == pytest.approx(
        33.33, abs=0.01)
    # Reinvestment = capex 40 + R&D 32 + acq 8 = 80B = 50% of OCF.
    assert ttm["reinvestment"] == 80e9
    assert ttm["reinvestment_ratio_pct"] == 50.0
    assert ttm["net_debt_flow"] == -8e9
    assert ttm["sbc_pct_of_ocf"] == 5.0


def test_mix_shift_vs_prior_ttm():
    data = _payload()
    shift = data["summary"]["mix_shift"]
    # Capex %OCF: 25.0 now vs 6/32=18.75 prior -> +6.25pp.
    assert shift["pct_of_ocf_pp"]["capex"] == 6.25
    # R&D %OCF: 20.0 vs 25.0 -> -5pp; buybacks 15 vs 9.375 -> +5.63.
    assert shift["pct_of_ocf_pp"]["research_development"] == -5.0
    assert shift["ocf_growth_pct"] == 25.0
    codes = {f["code"] for f in data["flags"]}
    assert "capex_intensity_rising" in codes
    assert "rd_intensity_falling_buybacks_rising" in codes


def test_quarter_cells_source_linked():
    data = _payload()
    q = data["quarters"][0]
    cell = q["metrics"]["capex"]
    assert cell["tag"] == "PaymentsToAcquirePropertyPlantAndEquipment"
    assert cell["accession"] == "0000789019-26-000001"
    assert cell["source_url"].endswith(
        "000078901926000001/0000789019-26-000001-index.htm")
    assert q["derived"]["cash_deployment"] == 22e9


def test_return_exceeds_fcf_and_deployment_flags():
    data = _payload(buybacks=_entry(
        "PaymentsToRepurchaseCommonStock", [30e9] * 12))
    codes = {f["code"] for f in data["flags"]}
    # Return TTM = 120+16=136B > FCF 120B; deployment 184B > OCF.
    assert "shareholder_return_exceeds_fcf" in codes
    assert "deployment_exceeds_ocf" in codes


def test_buybacks_with_net_borrowing_flag():
    data = _payload(debt_issued=_entry(
        "ProceedsFromIssuanceOfLongTermDebt", [9e9] * 12))
    codes = {f["code"] for f in data["flags"]}
    assert "buybacks_with_net_borrowing" in codes
    assert data["summary"]["ttm"]["net_debt_flow"] == 16e9


def test_acquisitions_and_capex_exceed_ocf_flags():
    data = _payload(
        acquisitions=_entry(
            "PaymentsToAcquireBusinessesNetOfCashAcquired",
            [50e9] * 12),
        capex=_entry("PaymentsToAcquirePropertyPlantAndEquipment",
                     [45e9] * 12))
    codes = {f["code"] for f in data["flags"]}
    assert "acquisitions_exceed_ocf" in codes
    assert "capex_exceeds_ocf" in codes


def test_negative_ocf_no_pct_shares():
    data = _payload(operating_cash_flow=_entry(
        "NetCashProvidedByUsedInOperatingActivities",
        [-5e9] * 12))
    assert data["status"] == "ok"
    ttm = data["summary"]["ttm"]
    assert ttm["deployment_pct_of_ocf"] is None
    assert ttm["pct_of_ocf"]["capex"] is None
    assert ttm["mix_shares"]["capex"] is not None  # mix still ok
    codes = {f["code"] for f in data["flags"]}
    assert "ocf_negative_ttm" in codes
    assert "fcf_negative_shareholder_return" in codes


def test_untagged_dividends_return_is_buybacks_only():
    data = _payload(dividends_paid=None)
    ttm = data["summary"]["ttm"]
    assert ttm["shareholder_return"] == 24e9
    assert ttm["cash_deployment"] == 72e9
    missing = {m["metric"] for m in data["coverage"]["missing"]}
    assert "dividends_paid" in missing


def test_tagged_component_missing_quarter_blocks_total():
    rows = _rows([4e9] * 12)
    rows[1]["value"] = None
    # None value row still aligns; use a missing period instead.
    rows = [r for i, r in enumerate(_rows([4e9] * 12)) if i != 1]
    data = _payload(dividends_paid={
        "tag": "PaymentsOfDividendsCommonStock", "rows": rows})
    assert data["summary"]["ttm"]["dividends_paid"] is None
    assert data["summary"]["ttm"]["shareholder_return"] is None
    assert data["summary"]["ttm"]["cash_deployment"] is None


def test_no_rd_reinvestment_null_but_deployment_ok():
    data = _payload(research_development=None)
    ttm = data["summary"]["ttm"]
    assert ttm["reinvestment"] is None
    assert ttm["reinvestment_ratio_pct"] is None
    assert ttm["cash_deployment"] == 88e9


def test_one_sided_debt_null_net_flow():
    data = _payload(debt_repaid=None)
    assert data["summary"]["ttm"]["net_debt_flow"] is None


def test_stale_anchor_unavailable():
    old = ["2020-09-30", "2020-06-30", "2020-03-31", "2019-12-31"]
    extras = _extras(operating_cash_flow={
        "tag": "NetCashProvidedByUsedInOperatingActivities",
        "rows": _rows([40e9] * 4, periods=old)})
    data = build_capital_allocation_payload(
        "OLD", "Old Co", 1, extras, today=TODAY)
    assert data["status"] == "unavailable"
    assert data["reason"]["code"] == "stale_xbrl_history"
    assert data["summary"] is None


def test_insufficient_history_unavailable():
    extras = _extras(operating_cash_flow={
        "tag": "NetCashProvidedByUsedInOperatingActivities",
        "rows": _rows([40e9] * 2, periods=PERIODS[:2])})
    data = build_capital_allocation_payload(
        "BN", "Foreign Co", 2, extras, today=TODAY)
    assert data["status"] == "unavailable"
    assert data["reason"]["code"] == "insufficient_xbrl_history"


def test_derived_q4_cell_marked():
    rows = _rows([40e9] * 12)
    rows[3]["derived"] = True
    rows[3]["derivation"] = "Full year minus nine months."
    data = _payload(operating_cash_flow={
        "tag": "NetCashProvidedByUsedInOperatingActivities",
        "rows": rows})
    cell = data["quarters"][3]["metrics"]["operating_cash_flow"]
    assert cell["derived"] is True
    assert "nine months" in cell["derivation"]


def test_invalid_ticker_raises():
    with pytest.raises(ValueError):
        asyncio.run(capital_allocation_cached("!!bad!!"))
    with pytest.raises(ValueError):
        asyncio.run(capital_allocation_cached(""))


def test_coverage_names_tags_tried():
    data = _payload(acquisitions=None, research_development=None)
    missing = {m["metric"]: m for m in data["coverage"]["missing"]}
    assert "PaymentsToAcquireBusinessesGross" in \
        missing["acquisitions"]["tags_tried"]
    assert missing["research_development"]["tags_tried"] == [
        "ResearchAndDevelopmentExpense"]
    available = {m["metric"] for m in data["coverage"]["available"]}
    assert "operating_cash_flow" in available


def test_stale_unaligned_acquisitions_do_not_block_deployment():
    # Rows exist under the tag but none align to the shown
    # quarters (an old deal): deployment must still build from
    # the aligned uses, and coverage lists acquisitions missing.
    old = ["2020-09-30", "2020-06-30"]
    data = _payload(acquisitions={
        "tag": "PaymentsToAcquireBusinessesNetOfCashAcquired",
        "rows": _rows([9e9, 9e9], periods=old)})
    ttm = data["summary"]["ttm"]
    assert ttm["acquisitions"] is None
    assert ttm["cash_deployment"] == 80e9  # 40 capex+24 bb+16 div
    assert ttm["reinvestment"] == 72e9  # capex 40 + R&D 32
    missing = {m["metric"] for m in data["coverage"]["missing"]}
    assert "acquisitions" in missing

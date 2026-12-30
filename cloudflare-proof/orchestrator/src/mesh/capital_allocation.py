"""Capital Allocation Anatomy — where does the operating cash go?

Deterministic, SEC-XBRL-only dissection of how a company deploys
its operating cash flow over the last 12 fiscal quarters, anchored
on discrete operating-cash-flow quarters (the same 270-day
anchor-recency guard Margin and Per-Share Anatomy use, so a filer
whose standard OCF tag went stale gets an honest
``stale_xbrl_history`` unavailable state instead of old quarters
presented as current).

Cash deployment is capex + acquisitions + buybacks + dividends
paid — the four filed cash uses.  Research & development is shown
separately as *expensed* reinvestment: it already reduced net
income (and therefore operating cash flow), so adding it to cash
deployment would double-count it.  The reinvestment ratio
((capex + R&D + acquisitions) / OCF) states that basis wherever
it appears.  Shareholder return (buybacks + dividends paid) is
set against both operating cash flow and free cash flow (OCF
minus capex); long-term debt issued and repaid give the net debt
flow, so borrowing alongside buybacks is visible rather than
inferred.  Stock-based compensation, net income and revenue are
context lines.  Trailing twelve months are set against the prior
twelve, and the deployment mix (each use's share of total cash
deployment) shows how the mix itself has shifted.

Cash-flow concepts are reported year-to-date in 10-Qs, so discrete
quarters — including Q4 as full year minus nine months — are
differenced from the YTD rows exactly as in Cash Flow Anatomy and
marked derived.  Every metric cell carries its XBRL tag, form,
filed date and a link to the SEC filing it came from.  A derived
figure whose inputs are missing is null, never estimated, and a
concept the filer does not tag (banks, for example, often tag no
comparable capex or acquisition line) stays missing and is listed
in ``coverage`` with the tags tried.  Flags are questions with
disclosed thresholds, not a score and not a verdict.
"""
from __future__ import annotations

import asyncio
import re
import time
from datetime import date, datetime, timezone

from .async_tools import _fetch_concept, async_get_company_facts
from .earnings_quality import (
    derive_discrete_ytd_by_start,
    merge_flow_rows,
    quarter_label,
)
from .edgar_facts import _rows_from_payload, pick_latest_tag
from .worker_http import WorkerHTTPError

__all__ = [
    "build_capital_allocation_payload",
    "capital_allocation_cached",
    "capital_allocation_for_ticker",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
MIN_QUARTERS = 4
ANCHOR_RECENCY_DAYS = 270
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

METRIC_LABELS = {
    "operating_cash_flow": "Operating cash flow (quarter)",
    "capex": "Capital expenditure (quarter)",
    "research_development":
        "Research & development expense — expensed, not a "
        "cash-flow line (quarter)",
    "acquisitions": "Acquisitions (quarter)",
    "buybacks": "Share buybacks (quarter)",
    "dividends_paid": "Dividends paid (quarter)",
    "debt_issued": "Long-term debt issued (quarter)",
    "debt_repaid": "Long-term debt repaid (quarter)",
    "share_based_compensation":
        "Stock-based compensation (quarter)",
    "net_income": "Net income (quarter)",
    "revenue": "Revenue (quarter)",
}

# metric -> candidate tags.  Recency decides between candidates
# (pick_latest_tag): a retired tag never beats a current one.
# Every concept is a flow: cash-flow lines are YTD in 10-Qs and
# income-statement lines carry discrete quarters plus YTD; both
# get the same discrete + derived-Q4 treatment as the siblings.
# Payment tags are filed as positive amounts (cash out).
CONCEPTS = {
    "operating_cash_flow": [
        "NetCashProvidedByUsedInOperatingActivities",
        "NetCashProvidedByUsedInOperatingActivities"
        "ContinuingOperations"],
    "capex": [
        "PaymentsToAcquirePropertyPlantAndEquipment",
        "PaymentsToAcquireProductiveAssets"],
    "research_development": ["ResearchAndDevelopmentExpense"],
    # Net-of-cash-acquired is the tag Cash Flow Anatomy verified
    # live; the gross spelling is the fallback some filers use.
    "acquisitions": [
        "PaymentsToAcquireBusinessesNetOfCashAcquired",
        "PaymentsToAcquireBusinessesGross"],
    # PaymentsToRepurchaseCommonStock is the tag Earnings Quality
    # X-Ray verified live; PaymentsForRepurchaseOfCommonStock is
    # the other spelling some filers use.
    "buybacks": [
        "PaymentsToRepurchaseCommonStock",
        "PaymentsForRepurchaseOfCommonStock"],
    "dividends_paid": [
        "PaymentsOfDividendsCommonStock",
        "PaymentsOfDividends"],
    "debt_issued": [
        "ProceedsFromIssuanceOfLongTermDebt",
        "ProceedsFromIssuanceOfSeniorLongTermDebt",
        "ProceedsFromDebtNetOfIssuanceCosts",
        "ProceedsFromIssuanceOfDebt"],
    "debt_repaid": [
        "RepaymentsOfLongTermDebt",
        "RepaymentsOfSeniorDebt",
        "RepaymentsOfDebt"],
    "share_based_compensation": [
        "ShareBasedCompensation",
        "AllocatedShareBasedCompensationExpense"],
    "net_income": ["NetIncomeLoss", "ProfitLoss"],
    "revenue": [
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "Revenues",
        "SalesRevenueNet",
        "RevenueFromContractWithCustomerIncludingAssessedTax"],
}

FLOW_METRICS = list(METRIC_LABELS)
# The four filed cash uses.  R&D is deliberately absent: it is
# expensed inside operating cash flow, never added to deployment.
DEPLOYMENT_USES = ("capex", "acquisitions", "buybacks",
                   "dividends_paid")
RETURN_USES = ("buybacks", "dividends_paid")


def _num(value):
    try:
        if value is None:
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def _pct_of_positive(numerator, denominator):
    """Share only when the denominator can support it (> 0)."""
    n, d = _num(numerator), _num(denominator)
    if n is None or d is None or d <= 0:
        return None
    return round(n / d * 100, 2)


def _growth(now, before):
    n, b = _num(now), _num(before)
    if n is None or b is None or b <= 0:
        return None
    return round((n - b) / b * 100, 2)


def _pp(now, before):
    n, b = _num(now), _num(before)
    if n is None or b is None:
        return None
    return round(n - b, 2)


def _fmt_money(value) -> str:
    v = _num(value)
    if v is None:
        return "not available"
    sign = "-" if v < 0 else ""
    v = abs(v)
    if v >= 1e12:
        return f"{sign}${v / 1e12:.2f}T"
    if v >= 1e9:
        return f"{sign}${v / 1e9:.2f}B"
    if v >= 1e6:
        return f"{sign}${v / 1e6:.1f}M"
    return f"{sign}${v:,.0f}"


def _fmt_pct(value) -> str:
    v = _num(value)
    return "not available" if v is None else f"{v:.1f}%"


def _span_days(later: str, earlier: str):
    try:
        return (date.fromisoformat(later)
                - date.fromisoformat(earlier)).days
    except (TypeError, ValueError):
        return None


def _source_url(cik: int, accession) -> str | None:
    if not accession:
        return None
    acc = str(accession)
    return (f"https://www.sec.gov/Archives/edgar/data/{cik}/"
            f"{acc.replace('-', '')}/{acc}-index.htm")


def _metric_cell(cik: int, tag, row) -> dict | None:
    if row is None:
        return None
    cell = {
        "value": _num(row.get("value")),
        "tag": tag,
        "form": row.get("form"),
        "filed": row.get("filed"),
        "accession": row.get("accession"),
        "source_url": _source_url(cik, row.get("accession")),
    }
    if row.get("derived"):
        cell["derived"] = True
        cell["derivation"] = row.get("derivation")
    return cell


def _sum_tagged(val: dict, tagged: set, metrics):
    """Sum only the components the filer tags at all (a
    non-dividend-payer's return is its buybacks).  A tagged
    component missing for the period blocks the sum — null,
    never a partial total presented as whole."""
    parts, blocked = [], False
    for metric in metrics:
        if val.get(metric) is not None:
            parts.append(val[metric])
        elif metric in tagged:
            blocked = True
    if not parts or blocked:
        return None
    return round(sum(parts), 2)


def _derived(val: dict, tagged: set) -> dict:
    ocf, capex = val.get("operating_cash_flow"), val.get("capex")
    rd = val.get("research_development")
    fcf = (round(ocf - capex, 2)
           if ocf is not None and capex is not None else None)
    deployment = _sum_tagged(val, tagged, DEPLOYMENT_USES)
    shareholder_return = _sum_tagged(val, tagged, RETURN_USES)
    # Reinvestment numerator needs capex and R&D present;
    # acquisitions joins only when tagged (same rule as above).
    reinvestment = None
    if capex is not None and rd is not None:
        extra = _sum_tagged(val, tagged, ("acquisitions",))
        if extra is not None or "acquisitions" not in tagged:
            reinvestment = round(capex + rd + (extra or 0), 2)
    debt_issued, debt_repaid = (val.get("debt_issued"),
                                val.get("debt_repaid"))
    return {
        "free_cash_flow": fcf,
        "free_cash_flow_basis":
            "Operating cash flow minus capital expenditure, both "
            "as filed for the same period.",
        "cash_deployment": deployment,
        "cash_deployment_basis":
            "Capex + acquisitions + buybacks + dividends paid — "
            "the filed cash uses, summing only components the "
            "filer tags; a tagged component missing for the "
            "period makes the total null. R&D is excluded: it is "
            "expensed inside operating cash flow, so adding it "
            "here would double-count it.",
        "deployment_pct_of_ocf": _pct_of_positive(deployment, ocf),
        "mix_shares": {
            metric: _pct_of_positive(val.get(metric), deployment)
            for metric in DEPLOYMENT_USES
        },
        "mix_basis":
            "Each cash use as a share of total cash deployment "
            "(capex + acquisitions + buybacks + dividends paid), "
            "shown only when deployment is positive.",
        "pct_of_ocf": {
            metric: _pct_of_positive(val.get(metric), ocf)
            for metric in DEPLOYMENT_USES + ("research_development",)
        },
        "pct_of_ocf_basis":
            "Each use as a percent of operating cash flow, shown "
            "only when operating cash flow is positive. The R&D "
            "percent is expensed reinvestment relative to OCF — "
            "R&D already reduced OCF through net income, so it "
            "is a scale comparison, not an additional cash use.",
        "reinvestment": reinvestment,
        "reinvestment_ratio_pct": _pct_of_positive(reinvestment, ocf),
        "reinvestment_basis":
            "(Capex + R&D expense + acquisitions) / operating "
            "cash flow. Capex and acquisitions are cash uses; "
            "R&D is expensed reinvestment that already reduced "
            "operating cash flow, included here to size total "
            "reinvestment effort against OCF — the ratio can "
            "therefore exceed what cash deployment alone implies "
            "and is never added to cash deployment.",
        "shareholder_return": shareholder_return,
        "shareholder_return_basis":
            "Buybacks plus dividends paid, summing only the "
            "components the filer tags; a tagged component "
            "missing for the period makes the total null.",
        "shareholder_return_pct_ocf": _pct_of_positive(
            shareholder_return, ocf),
        "shareholder_return_pct_fcf": _pct_of_positive(
            shareholder_return, fcf),
        "shareholder_return_minus_fcf": (
            round(shareholder_return - fcf, 2)
            if shareholder_return is not None and fcf is not None
            else None),
        "net_debt_flow": (
            round(debt_issued - debt_repaid, 2)
            if debt_issued is not None and debt_repaid is not None
            else None),
        "net_debt_flow_basis":
            "Long-term debt issued minus long-term debt repaid; "
            "both sides must be reported, so a filer tagging "
            "only one side shows null rather than a one-sided "
            "figure. Positive is net borrowing.",
        "sbc_pct_of_ocf": _pct_of_positive(
            val.get("share_based_compensation"), ocf),
        "capex_pct_of_revenue": _pct_of_positive(
            capex, val.get("revenue")),
        "rd_pct_of_revenue": _pct_of_positive(
            rd, val.get("revenue")),
    }


def _ttm_sum(quarters: list[dict], metric: str):
    total = 0.0
    for q in quarters:
        cell = q["metrics"].get(metric)
        if not cell or cell["value"] is None:
            return None
        total += cell["value"]
    return round(total, 2) if quarters else None


def _ttm_block(quarters: list[dict], tagged: set) -> dict:
    ttm = {m: _ttm_sum(quarters, m) for m in FLOW_METRICS}
    ttm["quarters"] = len(quarters)
    ttm["period_ends"] = [q["period_end"] for q in quarters]
    if len(quarters) < 4:
        # A partial window is not a trailing twelve months.
        for metric in FLOW_METRICS:
            ttm[metric] = None
    ttm.update(_derived(ttm, tagged))
    return ttm


def _mix_shift(ttm: dict, prior: dict) -> dict:
    """How the deployment mix and OCF shares moved, TTM vs prior
    TTM, in percentage points.  Null wherever either side is."""
    return {
        "basis": (
            "Trailing twelve months minus the prior twelve, in "
            "percentage points. A missing figure means one of "
            "the two windows could not be built — never zero."),
        "mix_share_pp": {
            m: _pp((ttm.get("mix_shares") or {}).get(m),
                   (prior.get("mix_shares") or {}).get(m))
            for m in DEPLOYMENT_USES},
        "pct_of_ocf_pp": {
            m: _pp((ttm.get("pct_of_ocf") or {}).get(m),
                   (prior.get("pct_of_ocf") or {}).get(m))
            for m in DEPLOYMENT_USES + ("research_development",)},
        "deployment_pct_of_ocf_pp": _pp(
            ttm.get("deployment_pct_of_ocf"),
            prior.get("deployment_pct_of_ocf")),
        "reinvestment_ratio_pp": _pp(
            ttm.get("reinvestment_ratio_pct"),
            prior.get("reinvestment_ratio_pct")),
        "shareholder_return_pct_fcf_pp": _pp(
            ttm.get("shareholder_return_pct_fcf"),
            prior.get("shareholder_return_pct_fcf")),
        "ocf_growth_pct": _growth(ttm.get("operating_cash_flow"),
                                  prior.get("operating_cash_flow")),
        "capex_growth_pct": _growth(ttm.get("capex"),
                                    prior.get("capex")),
        "buybacks_growth_pct": _growth(ttm.get("buybacks"),
                                       prior.get("buybacks")),
        "rd_growth_pct": _growth(ttm.get("research_development"),
                                 prior.get("research_development")),
    }


def _build_flags(summary: dict, quarters: list[dict]) -> list[dict]:
    """Deterministic questions with disclosed thresholds."""
    flags = []
    ttm = summary.get("ttm") or {}
    prior = summary.get("prior_ttm") or {}
    shift = summary.get("mix_shift") or {}
    ocf = ttm.get("operating_cash_flow")
    fcf = ttm.get("free_cash_flow")
    ret = ttm.get("shareholder_return")
    deployment = ttm.get("cash_deployment")

    def add(code, title, evidence, question):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question})

    if ocf is not None and ocf < 0:
        add("ocf_negative_ttm",
            "Operating cash flow is negative over twelve months",
            f"Trailing operating cash flow is {_fmt_money(ocf)}, "
            f"so deployment shares of OCF are not shown.",
            "What is funding capex, buybacks or dividends while "
            "operations consume cash — the balance sheet, debt, "
            "or equity — and how long can that run?")
    if (fcf is not None and fcf > 0 and ret is not None
            and ret > fcf):
        add("shareholder_return_exceeds_fcf",
            "Shareholder return exceeds free cash flow",
            f"Buybacks plus dividends paid of {_fmt_money(ret)} "
            f"against trailing free cash flow of "
            f"{_fmt_money(fcf)} "
            f"({_fmt_pct(ttm.get('shareholder_return_pct_fcf'))} "
            "of FCF; threshold 100%).",
            "Is the excess a deliberate draw on a cash pile, or "
            "is the payout running ahead of what the business "
            "generates after capex?")
    if (fcf is not None and fcf < 0 and ret is not None
            and ret > 0):
        add("fcf_negative_shareholder_return",
            "Free cash flow is negative while cash is returned",
            f"Trailing free cash flow is {_fmt_money(fcf)} while "
            f"buybacks plus dividends paid {_fmt_money(ret)}.",
            "Where did the returned cash come from if the "
            "business did not generate it after capex — reserves, "
            "asset sales, or borrowing?")
    acquisitions = ttm.get("acquisitions")
    if (acquisitions is not None and ocf is not None
            and ocf > 0 and acquisitions > ocf):
        add("acquisitions_exceed_ocf",
            "Acquisitions cost more than operating cash flow",
            f"Trailing acquisitions are {_fmt_money(acquisitions)} "
            f"against operating cash flow of {_fmt_money(ocf)} "
            "(threshold 100% of OCF).",
            "How was the deal funded — debt, stock, or reserves "
            "— and what does the acquired cash flow have to "
            "deliver to justify it?")
    capex = ttm.get("capex")
    if (capex is not None and ocf is not None and ocf > 0
            and capex > ocf):
        add("capex_exceeds_ocf",
            "Capital expenditure exceeds operating cash flow",
            f"Trailing capex is {_fmt_money(capex)} against "
            f"operating cash flow of {_fmt_money(ocf)} "
            "(threshold 100% of OCF).",
            "Is this a build-out with a dated payoff (capacity, "
            "data centres, plant), and what funds the gap until "
            "it arrives?")
    capex_pp = (shift.get("pct_of_ocf_pp") or {}).get("capex")
    if capex_pp is not None and capex_pp >= 5:
        add("capex_intensity_rising",
            "Capex intensity is rising against operating cash flow",
            f"Capex is "
            f"{_fmt_pct((ttm.get('pct_of_ocf') or {}).get('capex'))} "
            "of trailing operating cash flow, up "
            f"{capex_pp:.1f} percentage points from the prior "
            "twelve months (threshold +5pp).",
            "Is the step-up a dated investment cycle with "
            "returns attached, or is maintaining the asset base "
            "getting more expensive?")
    net_debt = ttm.get("net_debt_flow")
    buybacks = ttm.get("buybacks")
    if (net_debt is not None and net_debt > 0
            and buybacks is not None and buybacks > 0):
        add("buybacks_with_net_borrowing",
            "Buybacks alongside net debt issuance",
            f"Net long-term debt flow is +{_fmt_money(net_debt)} "
            f"(issued minus repaid) while buybacks were "
            f"{_fmt_money(buybacks)} over the same twelve "
            "months.",
            "Is borrowing effectively funding the buyback, and "
            "what happens to the repurchase pace when the debt "
            "matures or reprices?")
    rd_pp = (shift.get("pct_of_ocf_pp") or {}).get(
        "research_development")
    buyback_pp = (shift.get("pct_of_ocf_pp") or {}).get("buybacks")
    if (rd_pp is not None and rd_pp <= -2
            and buyback_pp is not None and buyback_pp >= 2):
        add("rd_intensity_falling_buybacks_rising",
            "R&D intensity falling while buybacks rise",
            f"R&D expense is "
            f"{_fmt_pct((ttm.get('pct_of_ocf') or {}).get('research_development'))} "
            f"of operating cash flow ({rd_pp:.1f}pp vs the prior "
            f"twelve months) while buybacks rose "
            f"{buyback_pp:.1f}pp to "
            f"{_fmt_pct((ttm.get('pct_of_ocf') or {}).get('buybacks'))} "
            "(thresholds −2pp / +2pp). R&D is expensed, so this "
            "compares reinvestment effort, not two cash uses.",
            "Is the product engine being harvested to fund "
            "returns, or did a research programme genuinely "
            "finish?")
    if (deployment is not None and ocf is not None and ocf > 0
            and deployment > ocf):
        add("deployment_exceeds_ocf",
            "Total cash deployment exceeds operating cash flow",
            f"Capex + acquisitions + buybacks + dividends paid "
            f"total {_fmt_money(deployment)}, "
            f"{_fmt_pct(ttm.get('deployment_pct_of_ocf'))} of "
            f"operating cash flow of {_fmt_money(ocf)} "
            "(threshold 100%).",
            "What covered the difference — opening cash, debt "
            "issuance, asset sales — and is that source "
            "repeatable next year?")
    sbc_pct = ttm.get("sbc_pct_of_ocf")
    if sbc_pct is not None and sbc_pct > 25:
        add("sbc_high_share_ocf",
            "Stock-based compensation is over a quarter of "
            "operating cash flow",
            f"Trailing stock-based compensation is "
            f"{_fmt_money(ttm.get('share_based_compensation'))}, "
            f"{sbc_pct:.1f}% of operating cash flow "
            "(threshold 25%).",
            "Operating cash flow adds SBC back, so how much of "
            "the deployable cash survives the dilution — and "
            "how much of the buyback merely offsets it?")
    prior_ret_pct = prior.get("shareholder_return_pct_fcf")
    ret_pct = ttm.get("shareholder_return_pct_fcf")
    if (ret_pct is not None and prior_ret_pct is not None
            and ret_pct - prior_ret_pct >= 20):
        add("payout_ratio_jump",
            "Payout against free cash flow jumped",
            f"Shareholder return is {_fmt_pct(ret_pct)} of "
            f"trailing free cash flow, up "
            f"{ret_pct - prior_ret_pct:.1f} percentage points "
            "from the prior twelve months (threshold +20pp).",
            "Did free cash flow fall, did the payout rise, or "
            "both — and which of those is the durable one?")
    return flags


def build_capital_allocation_payload(
        ticker: str, company_name: str, cik: int, extras: dict,
        today: date | None = None) -> dict:
    """Assemble the Anatomy payload from fetched XBRL facts.

    ``extras`` maps metric -> {"tag", "rows"} for CONCEPTS.
    Pure: no fetching here.  Quarters are anchored on discrete
    operating-cash-flow quarters, newest first.
    """
    today = today or datetime.now(timezone.utc).date()
    extras = extras or {}

    series: dict[str, tuple] = {}
    for metric in METRIC_LABELS:
        entry = extras.get(metric)
        if entry and entry.get("rows"):
            series[metric] = (entry.get("tag"), entry["rows"])
    anchor_rows = series.get("operating_cash_flow", (None, []))[1]
    period_ends = []
    for row in anchor_rows:
        pe = row.get("period_end")
        if pe and pe not in period_ends:
            period_ends.append(pe)
        if len(period_ends) >= QUARTERS_SHOWN:
            break

    by_period = {
        metric: {r["period_end"]: r for r in rows
                 if r.get("period_end")}
        for metric, (_tag, rows) in series.items()
    }

    # A concept counts as tagged only if a row aligns to a shown
    # quarter.  Rows that exist solely outside the window (an old
    # acquisition, a retired debt line) must not block deployment
    # totals for the shown quarters — coverage lists them missing.
    tagged = {
        metric for metric in METRIC_LABELS
        if any(pe in by_period.get(metric, {}) for pe in period_ends)
    }

    quarters = []
    for pe in period_ends:
        metrics = {}
        for metric in METRIC_LABELS:
            tag, _rows = series.get(metric, (None, []))
            metrics[metric] = _metric_cell(
                cik, tag, by_period.get(metric, {}).get(pe))
        val = {m: (metrics[m]["value"] if metrics[m] else None)
               for m in METRIC_LABELS}
        quarters.append({
            "period_end": pe,
            "label": quarter_label(pe),
            "metrics": metrics,
            "derived": _derived(val, tagged),
        })

    coverage_available, coverage_missing = [], []
    for metric, label in METRIC_LABELS.items():
        aligned = any(q["metrics"].get(metric) for q in quarters)
        if aligned:
            coverage_available.append({
                "metric": metric, "label": label,
                "tag": series.get(metric, (None, []))[0]})
        else:
            note = ("No quarterly XBRL rows found under the tags "
                    "tried; shown as missing, never estimated. "
                    "Banks and other financials often tag no "
                    "comparable line for this concept.")
            if metric in series:
                note = ("Rows exist under the tag tried but none "
                        "align to the shown fiscal quarters "
                        "(retired tag or different period ends); "
                        "shown as missing, never estimated.")
            coverage_missing.append({
                "metric": metric, "label": label,
                "tags_tried": CONCEPTS[metric], "note": note})

    base = {
        "ticker": ticker,
        "company_name": company_name,
        "cik": cik,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "window": {
            "quarters_requested": QUARTERS_SHOWN,
            "quarters_shown": len(quarters),
            "from_period_end": period_ends[-1] if period_ends else None,
            "to_period_end": period_ends[0] if period_ends else None,
            "anchor_metric": "operating_cash_flow",
        },
        "quarters": quarters,
        "coverage": {"available": coverage_available,
                     "missing": coverage_missing},
        "limitations": [
            "Cash-flow facts are SEC XBRL facts reported "
            "year-to-date in 10-Qs and differenced into discrete "
            "quarters (Q4 is full year minus nine months); "
            "derived cells are marked with their derivation. "
            "R&D, net income and revenue are income-statement "
            "facts on the same discrete-quarter basis.",
            "Cash deployment is capex + acquisitions + buybacks "
            "+ dividends paid. R&D is expensed reinvestment that "
            "already reduced operating cash flow through net "
            "income, so it is never added to deployment; the "
            "reinvestment ratio ((capex + R&D + acquisitions) / "
            "OCF) states that basis and can exceed what cash "
            "deployment alone implies.",
            "Deployment, shareholder return and reinvestment "
            "sum only the components the filer tags; a tagged "
            "component missing for a period makes the total "
            "null rather than partial. A filer that tags no "
            "dividends line is treated as paying none only in "
            "the sense that the component is absent — coverage "
            "names what was not found.",
            "Percents of operating cash flow are shown only "
            "when OCF is positive; a negative-OCF period has no "
            "meaningful allocation share and shows none. Mix "
            "shares are of total cash deployment and need "
            "positive deployment.",
            "Free cash flow is operating cash flow minus capex "
            "as filed — it does not subtract finance-lease "
            "principal or other investing lines. Net debt flow "
            "needs both debt issued and debt repaid reported; "
            "one-sided tagging shows null.",
            "Payment concepts (capex, acquisitions, buybacks, "
            "dividends, debt repaid) are filed as positive "
            "amounts; operating cash flow and debt issued carry "
            "their filed sign. Acquisitions are net of cash "
            "acquired where that tag is used — the coverage "
            "section names the tag.",
            "One tag per concept is used — the candidate whose "
            "rows reach the most recent quarter. Filers that "
            "split a concept across tags (for example several "
            "debt issuance lines) will show only the picked "
            "tag's amount; the coverage section names the tag "
            "used.",
            "Foreign private issuers filing 20-F/40-F with 6-K "
            "results have no quarterly 10-Q XBRL facts, so the "
            "Anatomy is unavailable for them rather than "
            "approximated from annual data.",
            "Flags are deterministic questions with disclosed "
            "thresholds. There is no allocation score and no "
            "recommendation; a flag can have a benign "
            "explanation in the filing itself.",
        ],
        "source": {
            "description": (
                "SEC EDGAR XBRL company-concept facts; every "
                "metric cell links to the filing (accession) it "
                "was taken from and names the XBRL tag used."),
        },
    }

    latest_end = quarters[0]["period_end"] if quarters else None
    anchor_age = _span_days(today.isoformat(), latest_end) \
        if latest_end else None
    if anchor_age is not None and anchor_age > ANCHOR_RECENCY_DAYS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"The most recent operating-cash-flow XBRL "
                      f"quarter found for {ticker} ends "
                      f"{latest_end}, over {ANCHOR_RECENCY_DAYS} "
                      "days ago — the standard tag this filer "
                      "used has been retired or replaced with a "
                      "company-specific tag, so a current Capital "
                      "Allocation Anatomy cannot be built from "
                      "standard tags. Shown as unavailable rather "
                      "than presenting stale quarters as current."),
            "reason": {"code": "stale_xbrl_history",
                       "message": "Operating-cash-flow XBRL "
                                  "history is stale.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    if len(quarters) < MIN_QUARTERS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"Only {len(quarters)} anchored quarter(s) "
                      f"of operating-cash-flow XBRL facts were "
                      f"found for {ticker}; at least "
                      f"{MIN_QUARTERS} are needed for a "
                      "trailing-four-quarter Anatomy. This is "
                      "expected for 20-F/40-F foreign issuers "
                      "filing 6-K results and very recent "
                      "listings."),
            "reason": {"code": "insufficient_xbrl_history",
                       "message": "Not enough quarterly XBRL history.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    ttm = _ttm_block(quarters[:4], tagged)
    prior_ttm = _ttm_block(quarters[4:8], tagged)
    summary = {
        "latest": {
            "as_of": quarters[0]["period_end"],
            "label": quarters[0]["label"],
        },
        "ttm": ttm,
        "prior_ttm": prior_ttm,
        "mix_shift": _mix_shift(ttm, prior_ttm),
    }
    return {
        **base,
        "status": "ok",
        "summary": summary,
        "flags": _build_flags(summary, quarters),
    }


def _error_payload(ticker: str, code: str, message: str,
                   status: str = "error",
                   retryable: bool = True) -> dict:
    return {
        "status": status,
        "ticker": ticker,
        "company_name": "",
        "cik": None,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "error": message,
        "reason": {"code": code, "message": message,
                   "retryable": retryable},
        "window": {"quarters_requested": QUARTERS_SHOWN,
                   "quarters_shown": 0, "from_period_end": None,
                   "to_period_end": None,
                   "anchor_metric": "operating_cash_flow"},
        "summary": None,
        "flags": [],
        "quarters": [],
        "coverage": {"available": [], "missing": []},
        "limitations": [],
        "source": {"description":
                   "SEC EDGAR XBRL company-concept facts."},
    }


async def _fetch_concept_rows(cik: int, metric: str,
                              tags: list[str]):
    """Fetch every candidate tag concurrently; recency pick wins."""
    async def _one(tag):
        try:
            payload = await _fetch_concept(cik, tag)
        except Exception:  # noqa: BLE001 - untagged concept 404s
            return tag, [], {}
        return tag, _rows_from_payload(payload, metric), payload

    gathered = await asyncio.gather(*[_one(tag) for tag in tags])
    picked = pick_latest_tag([(tag, rows) for tag, rows, _ in gathered])
    if not picked:
        return metric, None
    tag, rows = picked
    payload = next(p for t, _r, p in gathered if t == tag)
    rows = merge_flow_rows(
        rows, derive_discrete_ytd_by_start(payload, metric))
    return metric, {"tag": tag, "rows": rows}


async def capital_allocation_for_ticker(ticker: str) -> dict:
    normalized = str(ticker or "").strip().upper()
    if not TICKER_RE.fullmatch(normalized):
        raise ValueError("Enter a valid ticker symbol.")
    try:
        facts = await async_get_company_facts(normalized)
        if not isinstance(facts, dict) or facts.get("error"):
            return _error_payload(
                normalized, "ticker_not_found",
                f"{normalized} was not found in SEC EDGAR's company "
                "ticker list. It may be private, delisted, or use a "
                "different SEC ticker.",
                status="unavailable", retryable=False)
        cik = int(facts["cik"])

        tasks = [
            asyncio.create_task(
                _fetch_concept_rows(cik, metric, tags))
            for metric, tags in CONCEPTS.items()
        ]
        extras = dict(await asyncio.gather(*tasks))

        return build_capital_allocation_payload(
            normalized, facts.get("company_name", ""), cik, extras)
    except WorkerHTTPError as exc:
        if exc.code == 429:
            return _error_payload(
                normalized, "sec_rate_limited",
                "SEC EDGAR is rate-limiting requests right now. "
                "Wait a moment and retry.", retryable=True)
        return _error_payload(
            normalized, "sec_upstream_error",
            "SEC EDGAR could not be reached or returned an error. "
            "Retry shortly.", retryable=True)
    except (TimeoutError, asyncio.TimeoutError, asyncio.CancelledError):
        return _error_payload(
            normalized, "sec_timeout",
            "SEC EDGAR took too long to respond. Retry shortly.",
            retryable=True)
    except ValueError:
        raise
    except Exception:  # noqa: BLE001 - honest error, never a 500 page
        return _error_payload(
            normalized, "capital_allocation_error",
            "Capital Allocation Anatomy could not complete this "
            "scan. Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_capital_allocation_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def capital_allocation_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Per-Share)."""
    normalized = str(ticker or "").strip().upper()
    if not TICKER_RE.fullmatch(normalized):
        raise ValueError("Enter a valid ticker symbol.")

    now = time.monotonic()
    cached = _CACHE.get(normalized)
    if cached and cached[0] > now:
        payload = dict(cached[1])
        payload["cache_hit"] = True
        return payload
    if cached:
        _CACHE.pop(normalized, None)

    task = _INFLIGHT.get(normalized)
    if task is not None and task.get_loop() is not asyncio.get_running_loop():
        _INFLIGHT.pop(normalized, None)
        task = None
    if task is None:
        task = asyncio.create_task(
            capital_allocation_for_ticker(normalized))
        _INFLIGHT[normalized] = task
    try:
        payload = await task
    finally:
        if _INFLIGHT.get(normalized) is task and task.done():
            _INFLIGHT.pop(normalized, None)

    if payload.get("status") in {"ok", "unavailable"}:
        ttl = (CACHE_TTL_OK_S if payload["status"] == "ok"
               else CACHE_TTL_UNAVAILABLE_S)
        _CACHE.pop(normalized, None)
        _CACHE[normalized] = (time.monotonic() + ttl, payload)
        while len(_CACHE) > MAX_CACHE_ENTRIES:
            _CACHE.pop(next(iter(_CACHE)))
    return payload

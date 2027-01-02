"""Lease & Commitments Anatomy — what does the company owe for
the space and equipment it does not own?

Deterministic, SEC-XBRL-only dissection of operating and finance
leases over the last 12 fiscal quarters, anchored on total-assets
period ends (the same 270-day anchor-recency guard the other
Anatomies use, so a stale standard tag yields an honest
``stale_xbrl_history`` unavailable state instead of old quarters
presented as current).

Filers tag leases inconsistently: some tag a total liability
(``OperatingLeaseLiability``) plus the noncurrent portion, others
tag current plus noncurrent and only total annually.  Resolution
is therefore explicit and disclosed per figure: a tagged total
wins, otherwise current plus noncurrent; a missing current portion
is derived as total minus noncurrent when both are tagged at the
same period end, and marked derived in its basis.  A component a
filer does not tag (many filers have no finance leases) is never
assumed to be zero — totals are labelled "tagged lease liability",
the sum of the components actually found.

Instant concepts (liabilities, right-of-use assets, cash, debt,
assets, discount rates) align to the quarter end and are never
differenced.  Flow concepts (lease cost, cash paid, new
right-of-use assets obtained, revenue, operating cash flow) are
differenced from year-to-date rows into discrete quarters exactly
as in Tax Anatomy, Q4 as full year minus nine months, marked
derived.  Every metric cell carries its XBRL tag, form, filed
date, accession and a link to the SEC filing.  Flags are
questions with disclosed thresholds, not a score.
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
    parse_instant_by_period,
    quarter_label,
)
from .edgar_facts import _rows_from_payload, pick_latest_tag
from .worker_http import WorkerHTTPError

__all__ = [
    "build_lease_anatomy_payload",
    "lease_anatomy_cached",
    "lease_anatomy_for_ticker",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
MIN_QUARTERS = 4
ANCHOR_RECENCY_DAYS = 270
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

METRIC_LABELS = {
    "total_assets": "Total assets (period end)",
    "operating_lease_liability_current":
        "Operating lease liability, current (period end)",
    "operating_lease_liability_noncurrent":
        "Operating lease liability, noncurrent (period end)",
    "operating_lease_liability_tagged_total":
        "Operating lease liability, tagged total (period end)",
    "finance_lease_liability_current":
        "Finance lease liability, current (period end)",
    "finance_lease_liability_noncurrent":
        "Finance lease liability, noncurrent (period end)",
    "finance_lease_liability_tagged_total":
        "Finance lease liability, tagged total (period end)",
    "operating_rou_asset":
        "Operating lease right-of-use asset (period end)",
    "finance_rou_asset":
        "Finance lease right-of-use asset (period end)",
    "operating_discount_rate":
        "Operating lease weighted-average discount rate",
    "finance_discount_rate":
        "Finance lease weighted-average discount rate",
    "cash_and_equivalents": "Cash and equivalents (period end)",
    "long_term_debt_current":
        "Long-term debt, current portion (period end)",
    "long_term_debt_noncurrent":
        "Long-term debt, noncurrent (period end)",
    "short_term_borrowings": "Short-term borrowings (period end)",
    "operating_lease_cost": "Operating lease cost (quarter)",
    "finance_lease_amortization":
        "Finance lease right-of-use amortization (quarter)",
    "finance_lease_interest":
        "Finance lease interest expense (quarter)",
    "operating_lease_payments":
        "Cash paid for operating leases (quarter)",
    "finance_lease_principal_payments":
        "Cash paid for finance lease principal (quarter)",
    "rou_obtained_operating":
        "New operating right-of-use assets obtained (quarter)",
    "rou_obtained_finance":
        "New finance right-of-use assets obtained (quarter)",
    "revenue": "Revenue (quarter)",
    "operating_cash_flow": "Operating cash flow (quarter)",
}

# metric -> (candidate tags, kind).  "rate" facts are unitless
# (XBRL unit "pure", filed as a decimal fraction) and need their
# own instant parser; everything else follows Tax Anatomy.
CONCEPTS = {
    "total_assets": (["Assets"], "instant"),
    "operating_lease_liability_current":
        (["OperatingLeaseLiabilityCurrent"], "instant"),
    "operating_lease_liability_noncurrent":
        (["OperatingLeaseLiabilityNoncurrent"], "instant"),
    "operating_lease_liability_tagged_total":
        (["OperatingLeaseLiability"], "instant"),
    "finance_lease_liability_current":
        (["FinanceLeaseLiabilityCurrent"], "instant"),
    "finance_lease_liability_noncurrent":
        (["FinanceLeaseLiabilityNoncurrent"], "instant"),
    "finance_lease_liability_tagged_total":
        (["FinanceLeaseLiability"], "instant"),
    "operating_rou_asset":
        (["OperatingLeaseRightOfUseAsset"], "instant"),
    "finance_rou_asset": (["FinanceLeaseRightOfUseAsset"], "instant"),
    "operating_discount_rate": (
        ["OperatingLeaseWeightedAverageDiscountRatePercent"], "rate"),
    "finance_discount_rate": (
        ["FinanceLeaseWeightedAverageDiscountRatePercent"], "rate"),
    "cash_and_equivalents": ([
        "CashAndCashEquivalentsAtCarryingValue",
        "CashAndCashEquivalentsAtCarryingValueIncludingDiscontinuedOperations",
    ], "instant"),
    "long_term_debt_current": (["LongTermDebtCurrent"], "instant"),
    "long_term_debt_noncurrent":
        (["LongTermDebtNoncurrent"], "instant"),
    "short_term_borrowings": (["ShortTermBorrowings"], "instant"),
    "operating_lease_cost": (["OperatingLeaseCost"], "flow"),
    "finance_lease_amortization":
        (["FinanceLeaseRightOfUseAssetAmortization"], "flow"),
    "finance_lease_interest": (["FinanceLeaseInterestExpense"], "flow"),
    "operating_lease_payments": (["OperatingLeasePayments"], "flow"),
    "finance_lease_principal_payments":
        (["FinanceLeasePrincipalPayments"], "flow"),
    "rou_obtained_operating": (
        ["RightOfUseAssetObtainedInExchangeForOperatingLeaseLiability"],
        "flow"),
    "rou_obtained_finance": (
        ["RightOfUseAssetObtainedInExchangeForFinanceLeaseLiability"],
        "flow"),
    "revenue": ([
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "Revenues",
    ], "flow"),
    "operating_cash_flow":
        (["NetCashProvidedByUsedInOperatingActivities"], "flow"),
}

FLOW_METRICS = [m for m, (_t, k) in CONCEPTS.items() if k == "flow"]
INSTANT_METRICS = [m for m, (_t, k) in CONCEPTS.items()
                   if k in ("instant", "rate")]


def _num(value):
    try:
        if value is None:
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def _pct_of_positive(numerator, denominator):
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


def _resolve_liability(current, noncurrent, tagged_total):
    """(total, current_resolved, basis) for one lease class.

    Tagged total wins; otherwise current + noncurrent.  A missing
    current portion is total minus noncurrent when both exist.
    Nothing is assumed zero: with only one piece tagged and no
    total, the total stays null.
    """
    if tagged_total is not None:
        total = tagged_total
        how = "tagged total"
    elif current is not None and noncurrent is not None:
        total = round(current + noncurrent, 2)
        how = "current plus noncurrent as tagged"
    else:
        total, how = None, None
    if current is not None:
        current_resolved, current_how = current, "tagged current"
    elif total is not None and noncurrent is not None:
        current_resolved = round(total - noncurrent, 2)
        current_how = "derived as tagged total minus noncurrent"
    else:
        current_resolved, current_how = None, None
    basis = None
    if total is not None:
        basis = (f"Total is the {how}; current portion is the "
                 f"{current_how}." if current_resolved is not None
                 else f"Total is the {how}; no current portion "
                      "could be tagged or derived.")
    return total, current_resolved, basis


def _rate_pct(value):
    """Discount rates are filed as decimal fractions (0.041);
    a value above 1 is read as already-percent and disclosed."""
    v = _num(value)
    if v is None:
        return None
    return round(v * 100, 3) if v <= 1 else round(v, 3)


def _sum_known(*values):
    known = [v for v in values if v is not None]
    return round(sum(known), 2) if known else None


def _derived(val: dict) -> dict:
    """Derived lease figures for one period (a quarter, or a TTM
    block whose flows are trailing sums and whose instants are
    the latest period-end balances)."""
    op_total, op_current, op_basis = _resolve_liability(
        val.get("operating_lease_liability_current"),
        val.get("operating_lease_liability_noncurrent"),
        val.get("operating_lease_liability_tagged_total"))
    fin_total, fin_current, fin_basis = _resolve_liability(
        val.get("finance_lease_liability_current"),
        val.get("finance_lease_liability_noncurrent"),
        val.get("finance_lease_liability_tagged_total"))
    tagged_total = _sum_known(op_total, fin_total)
    current_total = _sum_known(op_current, fin_current)
    rou_total = _sum_known(val.get("operating_rou_asset"),
                           val.get("finance_rou_asset"))
    debt_total = _sum_known(val.get("long_term_debt_current"),
                            val.get("long_term_debt_noncurrent"),
                            val.get("short_term_borrowings"))
    lease_cost = _sum_known(val.get("operating_lease_cost"),
                            val.get("finance_lease_amortization"),
                            val.get("finance_lease_interest"))
    cash_paid = _sum_known(val.get("operating_lease_payments"),
                           val.get("finance_lease_principal_payments"))
    new_rou = _sum_known(val.get("rou_obtained_operating"),
                         val.get("rou_obtained_finance"))
    return {
        "operating_lease_liability": op_total,
        "operating_lease_liability_basis": op_basis,
        "finance_lease_liability": fin_total,
        "finance_lease_liability_basis": fin_basis,
        "tagged_lease_liability": tagged_total,
        "tagged_lease_liability_basis":
            "Operating plus finance lease liability, counting "
            "only the classes the filer tags at this period end. "
            "A missing class is not assumed to be zero — many "
            "filers genuinely have no finance leases, others "
            "tag them under company-specific tags — so this is "
            "the tagged commitment, labelled as such.",
        "current_lease_liability": current_total,
        "current_share_pct": _pct_of_positive(current_total,
                                              tagged_total),
        "current_share_basis":
            "Current lease liability (due within twelve months) "
            "as a share of tagged lease liability. The current "
            "portion is the tagged current where filed, "
            "otherwise tagged total minus noncurrent, derived "
            "and disclosed in each class basis.",
        "lease_liability_pct_assets": _pct_of_positive(
            tagged_total, val.get("total_assets")),
        "lease_liability_pct_assets_basis":
            "Tagged lease liability divided by total assets at "
            "the same period end — how much of the balance "
            "sheet is leased rather than owned, on the "
            "liability side.",
        "finance_share_pct": _pct_of_positive(fin_total, tagged_total),
        "finance_share_basis":
            "Finance lease liability as a share of tagged lease "
            "liability. Finance leases behave like secured "
            "borrowing (amortization plus interest); operating "
            "leases run through a single lease-cost line.",
        "rou_assets_tagged": rou_total,
        "rou_vs_liability_pct": _pct_of_positive(rou_total,
                                                 tagged_total),
        "rou_vs_liability_basis":
            "Tagged right-of-use assets as a percent of tagged "
            "lease liability. Near 100% is typical; well below "
            "can mean impairments, incentives, or a class whose "
            "asset is tagged but whose liability is not (or "
            "the reverse) — coverage names what was found.",
        "tagged_debt": debt_total,
        "lease_share_of_lease_plus_debt_pct": _pct_of_positive(
            tagged_total,
            (tagged_total + debt_total)
            if tagged_total is not None and debt_total is not None
            else None),
        "lease_share_basis":
            "Tagged lease liability as a share of itself plus "
            "tagged debt (current and noncurrent long-term "
            "debt plus short-term borrowings, counting only "
            "tagged pieces). It answers how much of the "
            "fixed-obligation stack is leases rather than debt.",
        "current_lease_vs_cash_pct": _pct_of_positive(
            current_total, val.get("cash_and_equivalents")),
        "current_lease_vs_cash_basis":
            "Current lease liability as a percent of cash and "
            "equivalents at the period end — the next twelve "
            "months of lease payments already on the balance "
            "sheet, set against cash on hand.",
        "operating_discount_rate_pct": _rate_pct(
            val.get("operating_discount_rate")),
        "finance_discount_rate_pct": _rate_pct(
            val.get("finance_discount_rate")),
        "discount_rate_basis":
            "Weighted-average discount rate as filed (a decimal "
            "fraction converted to percent; a filed value above "
            "1 is read as already-percent). Often tagged only "
            "in the annual 10-K, so quarterly alignment can be "
            "sparse — missing stays missing.",
        "lease_cost_known": lease_cost,
        "lease_cost_basis":
            "Operating lease cost plus finance right-of-use "
            "amortization plus finance interest expense, "
            "counting only tagged components. Short-term and "
            "variable lease cost are separate lines many filers "
            "tag only annually and are not included.",
        "lease_cost_pct_revenue": _pct_of_positive(
            lease_cost, val.get("revenue")),
        "cash_lease_payments_known": cash_paid,
        "cash_lease_payments_basis":
            "Cash paid for operating leases plus cash paid for "
            "finance lease principal, counting only tagged "
            "components. Finance lease interest paid in cash "
            "is not in a standard tag most filers use, so known "
            "cash lease payments understate total lease cash "
            "where finance leases are material.",
        "cash_lease_pct_operating_cash_flow": _pct_of_positive(
            cash_paid, val.get("operating_cash_flow")),
        "new_rou_obtained_known": new_rou,
        "new_rou_basis":
            "Right-of-use assets obtained in exchange for new "
            "lease liabilities (operating plus finance, tagged "
            "components only) — the non-cash additions line. "
            "Set against the liability, it shows whether the "
            "lease book is expanding or running off.",
        "new_rou_pct_of_liability": _pct_of_positive(new_rou,
                                                     tagged_total),
    }


def _ttm_sum(quarters: list[dict], metric: str):
    total = 0.0
    for q in quarters:
        cell = q["metrics"].get(metric)
        if not cell or cell["value"] is None:
            return None
        total += cell["value"]
    return round(total, 2) if quarters else None


def _ttm_block(quarters: list[dict]) -> dict:
    ttm = {m: _ttm_sum(quarters, m) for m in FLOW_METRICS}
    ttm["quarters"] = len(quarters)
    ttm["period_ends"] = [q["period_end"] for q in quarters]
    if len(quarters) < 4:
        for metric in FLOW_METRICS:
            ttm[metric] = None
    for metric in INSTANT_METRICS:
        cell = (quarters[0]["metrics"].get(metric)
                if quarters else None)
        ttm[metric] = cell["value"] if cell else None
    ttm["instant_as_of"] = (quarters[0]["period_end"]
                            if quarters else None)
    ttm.update(_derived(ttm))
    return ttm


def _comparison(ttm: dict, prior: dict) -> dict:
    return {
        "basis": (
            "Trailing twelve months against the prior twelve. "
            "Balances compare the latest period end with the "
            "period end four quarters earlier; shares and rates "
            "move in percentage points. A missing figure means "
            "one of the two windows could not be built."),
        "tagged_lease_liability_change": (
            round(ttm["tagged_lease_liability"]
                  - prior["tagged_lease_liability"], 2)
            if ttm.get("tagged_lease_liability") is not None
            and prior.get("tagged_lease_liability") is not None
            else None),
        "tagged_lease_liability_growth_pct": _growth(
            ttm.get("tagged_lease_liability"),
            prior.get("tagged_lease_liability")),
        "lease_pct_assets_pp": _pp(
            ttm.get("lease_liability_pct_assets"),
            prior.get("lease_liability_pct_assets")),
        "current_share_pp": _pp(ttm.get("current_share_pct"),
                                prior.get("current_share_pct")),
        "finance_share_pp": _pp(ttm.get("finance_share_pct"),
                                prior.get("finance_share_pct")),
        "operating_discount_rate_pp": _pp(
            ttm.get("operating_discount_rate_pct"),
            prior.get("operating_discount_rate_pct")),
        "lease_cost_growth_pct": _growth(
            ttm.get("lease_cost_known"), prior.get("lease_cost_known")),
        "cash_lease_payments_growth_pct": _growth(
            ttm.get("cash_lease_payments_known"),
            prior.get("cash_lease_payments_known")),
        "new_rou_growth_pct": _growth(
            ttm.get("new_rou_obtained_known"),
            prior.get("new_rou_obtained_known")),
        "revenue_growth_pct": _growth(ttm.get("revenue"),
                                      prior.get("revenue")),
    }


def _build_flags(summary: dict, quarters: list[dict]) -> list[dict]:
    flags = []
    ttm = summary.get("ttm") or {}
    cmp_ = summary.get("comparison") or {}
    liability = ttm.get("tagged_lease_liability")

    def add(code, title, evidence, question):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question})

    pct_assets = ttm.get("lease_liability_pct_assets")
    if pct_assets is not None and pct_assets > 10:
        add("leases_large_vs_assets",
            "Lease liability is large against total assets",
            f"Tagged lease liability of {_fmt_money(liability)} "
            f"is {pct_assets:.1f}% of total assets "
            f"({_fmt_money(ttm.get('total_assets'))}; threshold "
            "10%).",
            "How much of the operating footprint is leased "
            "rather than owned, and what happens to costs at "
            "renewal or exit?")
    growth = cmp_.get("tagged_lease_liability_growth_pct")
    if growth is not None and growth > 25:
        add("lease_book_expanding_fast",
            "Lease liability grew more than 25% in a year",
            f"Tagged lease liability is {_fmt_money(liability)}, "
            f"up {growth:.1f}% on the balance four quarters "
            "earlier (threshold 25%).",
            "New space, new equipment, data-centre commitments, "
            "or an acquisition — and does revenue growth "
            "support the added fixed cost?")
    if growth is not None and growth < -25:
        add("lease_book_shrinking_fast",
            "Lease liability fell more than 25% in a year",
            f"Tagged lease liability is {_fmt_money(liability)}, "
            f"down {abs(growth):.1f}% on the balance four "
            "quarters earlier (threshold 25%).",
            "Exits, impairments, a sale-leaseback in reverse, "
            "or purchases of previously leased assets — and is "
            "the footprint shrinking with it?")
    current_share = ttm.get("current_share_pct")
    if current_share is not None and current_share > 30:
        add("current_share_high",
            "A large share of the lease book is due within a year",
            f"Current lease liability of "
            f"{_fmt_money(ttm.get('current_lease_liability'))} "
            f"is {current_share:.1f}% of tagged lease liability "
            "(threshold 30%).",
            "Short remaining terms or a maturity wall — what "
            "renews, at what rent, in the next twelve months?")
    finance_share = ttm.get("finance_share_pct")
    if finance_share is not None and finance_share > 50:
        add("finance_lease_dominant",
            "Finance leases are most of the lease book",
            f"Finance lease liability of "
            f"{_fmt_money(ttm.get('finance_lease_liability'))} "
            f"is {finance_share:.1f}% of tagged lease liability "
            "(threshold 50%).",
            "These behave like secured borrowing — what assets "
            "sit behind them, and how does the implied cost "
            "compare with issuing debt?")
    lease_share = ttm.get("lease_share_of_lease_plus_debt_pct")
    if lease_share is not None and lease_share > 40:
        add("leases_vs_debt",
            "Leases rival debt in the obligation stack",
            f"Tagged lease liability is {lease_share:.1f}% of "
            "leases plus tagged debt "
            f"({_fmt_money(ttm.get('tagged_debt'))} of debt; "
            "threshold 40%).",
            "Would leverage ratios that ignore leases misstate "
            "the fixed obligations here?")
    new_rou_pct = ttm.get("new_rou_pct_of_liability")
    if new_rou_pct is not None and new_rou_pct > 50:
        add("new_leases_large",
            "New leases signed exceed half the lease book",
            f"New right-of-use assets obtained were "
            f"{_fmt_money(ttm.get('new_rou_obtained_known'))} "
            f"trailing, {new_rou_pct:.1f}% of tagged lease "
            "liability (threshold 50%).",
            "What was committed this year, over what terms, "
            "and when does the cash cost start?")
    cash_pct_ocf = ttm.get("cash_lease_pct_operating_cash_flow")
    if cash_pct_ocf is not None and cash_pct_ocf > 25:
        add("lease_cash_vs_ocf",
            "Lease cash payments are large against operating "
            "cash flow",
            f"Known cash lease payments of "
            f"{_fmt_money(ttm.get('cash_lease_payments_known'))} "
            f"are {cash_pct_ocf:.1f}% of trailing operating "
            "cash flow (threshold 25%; finance interest paid "
            "in cash is not included).",
            "How much operating cash is pre-committed to "
            "landlords and lessors before anything else?")
    cost_growth = cmp_.get("lease_cost_growth_pct")
    rev_growth = cmp_.get("revenue_growth_pct")
    if (cost_growth is not None and rev_growth is not None
            and cost_growth - rev_growth > 10):
        add("lease_cost_outrunning_revenue",
            "Lease cost is growing well ahead of revenue",
            f"Known lease cost grew {cost_growth:.1f}% trailing "
            f"against revenue growth of {rev_growth:.1f}% "
            "(threshold: 10 points ahead).",
            "Capacity signed ahead of demand, rent escalation, "
            "or mix shift — when does revenue catch up?")
    rou_pct = ttm.get("rou_vs_liability_pct")
    if rou_pct is not None and rou_pct < 80:
        add("rou_below_liability",
            "Right-of-use assets sit well below the liability",
            f"Tagged right-of-use assets of "
            f"{_fmt_money(ttm.get('rou_assets_tagged'))} are "
            f"{rou_pct:.1f}% of tagged lease liability "
            "(threshold 80%).",
            "Impairments, landlord incentives, or a tagging "
            "gap between the asset and liability classes — the "
            "lease footnote settles which.")
    for key, label in (("operating_discount_rate_pct", "Operating"),
                       ("finance_discount_rate_pct", "Finance")):
        rate = ttm.get(key)
        if rate is not None and rate > 8:
            add(f"{label.lower()}_discount_rate_high",
                f"{label} lease discount rate above 8%",
                f"The weighted-average {label.lower()} lease "
                f"discount rate is {rate:.1f}% (threshold 8%).",
                "A high discount rate shrinks the liability "
                "relative to undiscounted payments — what are "
                "the undiscounted commitments in the footnote?")
    vs_cash = ttm.get("current_lease_vs_cash_pct")
    if vs_cash is not None and vs_cash > 100:
        add("current_lease_exceeds_cash",
            "Next year's lease payments exceed cash on hand",
            f"Current lease liability of "
            f"{_fmt_money(ttm.get('current_lease_liability'))} "
            f"is {vs_cash:.1f}% of cash and equivalents "
            f"({_fmt_money(ttm.get('cash_and_equivalents'))}; "
            "threshold 100%).",
            "Operating cash flow normally covers this — how "
            "dependent is that cover on a strong year?")
    if liability is not None and ttm.get("lease_cost_known") is None:
        add("lease_cost_untagged",
            "Lease liability is tagged but lease cost is not",
            f"Tagged lease liability is {_fmt_money(liability)} "
            "but no trailing lease-cost component could be "
            "built from standard tags.",
            "The cost lines may be tagged only annually or "
            "under company-specific tags — the lease footnote "
            "has the expense the XBRL does not.")
    return flags


def build_lease_anatomy_payload(ticker: str, company_name: str,
                                cik: int, extras: dict,
                                today: date | None = None) -> dict:
    """Assemble the payload from fetched XBRL facts.  Pure."""
    today = today or datetime.now(timezone.utc).date()
    extras = extras or {}

    series: dict[str, tuple] = {}
    for metric in METRIC_LABELS:
        entry = extras.get(metric)
        if entry and entry.get("rows"):
            series[metric] = (entry.get("tag"), entry["rows"])
    anchor_rows = series.get("total_assets", (None, []))[1]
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
            "derived": _derived(val),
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
                    "tried; shown as missing, never estimated. A "
                    "missing lease class can mean the filer has "
                    "none, or tags it only annually.")
            if metric in series:
                note = ("Rows exist under the tag tried but none "
                        "align to the shown fiscal quarters "
                        "(annual-only tagging or different period "
                        "ends); shown as missing, never estimated.")
            coverage_missing.append({
                "metric": metric, "label": label,
                "tags_tried": CONCEPTS[metric][0], "note": note})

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
            "anchor_metric": "total_assets",
        },
        "quarters": quarters,
        "coverage": {"available": coverage_available,
                     "missing": coverage_missing},
        "limitations": [
            "Lease liabilities are resolved per class: a tagged "
            "total wins, otherwise current plus noncurrent; a "
            "missing current portion is derived as tagged total "
            "minus noncurrent and disclosed in the basis. "
            "Filers differ — some tag totals quarterly, others "
            "only in the 10-K — so the resolution path can "
            "change across quarters.",
            "Totals are labelled tagged lease liability: the "
            "sum of the operating and finance classes actually "
            "found. A class a filer does not tag is never "
            "assumed to be zero, so the tagged total can "
            "understate commitments where tagging is partial.",
            "Instant facts (liabilities, right-of-use assets, "
            "cash, debt, assets, discount rates) align to the "
            "quarter end and are never differenced; the "
            "trailing block carries the latest period-end "
            "balance. Discount rates and some lease lines are "
            "tagged only annually by many filers, so aligned "
            "quarters can be sparse.",
            "Flow facts (lease cost, cash paid, new "
            "right-of-use assets, revenue, operating cash flow) "
            "are differenced from year-to-date rows into "
            "discrete quarters, Q4 as the full year minus nine "
            "months, marked derived. A trailing total needs "
            "four aligned quarters or it stays missing.",
            "Known cash lease payments are operating lease "
            "payments plus finance lease principal. Finance "
            "lease interest paid in cash has no standard tag "
            "most filers use, so known payments understate "
            "total lease cash where finance leases matter. "
            "Short-term and variable lease cost are likewise "
            "outside known lease cost.",
            "Lease liabilities are present values at the "
            "filer's discount rate; undiscounted commitments "
            "and the maturity table live in the lease footnote "
            "and are not reconstructed here. The current "
            "portion is the next twelve months on the balance "
            "sheet, not a payment forecast.",
            "One tag per concept is used — the candidate whose "
            "rows reach the most recent quarter. The coverage "
            "section names the tag used and the tags tried for "
            "anything missing.",
            "Foreign private issuers filing 20-F/40-F with 6-K "
            "results have no quarterly 10-Q XBRL facts, so the "
            "Anatomy is unavailable for them rather than "
            "approximated from annual data.",
            "Flags are deterministic questions with disclosed "
            "thresholds. There is no lease score and no "
            "recommendation; a flag can have a benign "
            "explanation in the lease footnote itself.",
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
            "error": (f"The most recent total-assets XBRL quarter "
                      f"found for {ticker} ends {latest_end}, over "
                      f"{ANCHOR_RECENCY_DAYS} days ago, so a "
                      "current Lease Anatomy cannot be built from "
                      "standard tags. Shown as unavailable rather "
                      "than presenting stale quarters as current."),
            "reason": {"code": "stale_xbrl_history",
                       "message": "Total-assets XBRL history is stale.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    if len(quarters) < MIN_QUARTERS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"Only {len(quarters)} anchored quarter(s) "
                      f"of total-assets XBRL facts were found for "
                      f"{ticker}; at least {MIN_QUARTERS} are "
                      "needed for a trailing-four-quarter Anatomy. "
                      "This is expected for 20-F/40-F foreign "
                      "issuers filing 6-K results and very recent "
                      "listings."),
            "reason": {"code": "insufficient_xbrl_history",
                       "message": "Not enough quarterly XBRL history.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    ttm = _ttm_block(quarters[:4])
    prior_ttm = _ttm_block(quarters[4:8])
    summary = {
        "latest": {
            "as_of": quarters[0]["period_end"],
            "label": quarters[0]["label"],
        },
        "ttm": ttm,
        "prior_ttm": prior_ttm,
        "comparison": _comparison(ttm, prior_ttm),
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
                   "anchor_metric": "total_assets"},
        "summary": None,
        "flags": [],
        "quarters": [],
        "coverage": {"available": [], "missing": []},
        "limitations": [],
        "source": {"description":
                   "SEC EDGAR XBRL company-concept facts."},
    }


def _parse_rate_by_period(payload: dict, metric: str) -> list[dict]:
    """Discount-rate facts: unitless ("pure") instant rows."""
    out = []
    for unit, rows in ((payload or {}).get("units") or {}).items():
        if unit not in ("pure", "USD"):
            continue
        for row in rows:
            if row.get("form") not in ("10-Q", "10-K"):
                continue
            if row.get("start") or not row.get("end") \
                    or row.get("val") is None:
                continue
            out.append({
                "metric": metric,
                "value": row.get("val"),
                "unit": unit,
                "period_end": row.get("end"),
                "period_start": None,
                "duration_days": None,
                "form": row.get("form"),
                "filed": row.get("filed"),
                "accession": row.get("accn"),
            })
    out.sort(key=lambda r: r["filed"] or "", reverse=True)
    seen: set = set()
    deduped = []
    for row in out:
        if row["period_end"] in seen:
            continue
        seen.add(row["period_end"])
        deduped.append(row)
    deduped.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return deduped


async def _fetch_concept_rows(cik: int, metric: str,
                              tags: list[str], kind: str):
    async def _one(tag):
        try:
            payload = await _fetch_concept(cik, tag)
        except Exception:  # noqa: BLE001 - untagged concept 404s
            return tag, [], {}
        if kind == "instant":
            return tag, parse_instant_by_period(payload, metric), payload
        if kind == "rate":
            return tag, _parse_rate_by_period(payload, metric), payload
        return tag, _rows_from_payload(payload, metric), payload

    gathered = await asyncio.gather(*[_one(tag) for tag in tags])
    picked = pick_latest_tag([(tag, rows) for tag, rows, _ in gathered])
    if not picked:
        return metric, None
    tag, rows = picked
    if kind == "flow":
        payload = next(p for t, _r, p in gathered if t == tag)
        rows = merge_flow_rows(
            rows, derive_discrete_ytd_by_start(payload, metric))
    return metric, {"tag": tag, "rows": rows}


async def lease_anatomy_for_ticker(ticker: str) -> dict:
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
                _fetch_concept_rows(cik, metric, tags, kind))
            for metric, (tags, kind) in CONCEPTS.items()
        ]
        extras = dict(await asyncio.gather(*tasks))

        return build_lease_anatomy_payload(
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
            normalized, "lease_anatomy_error",
            "Lease Anatomy could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_lease_anatomy_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def lease_anatomy_cached(ticker: str) -> dict:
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
        task = asyncio.create_task(lease_anatomy_for_ticker(normalized))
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

"""Tax Anatomy — what does the tax line actually say?

Deterministic, SEC-XBRL-only dissection of a company's income-tax
position over the last 12 fiscal quarters, anchored on discrete
pre-tax-income quarters (the same 270-day anchor-recency guard
Margin and Capital Allocation Anatomy use, so a filer whose
standard pre-tax tag went stale gets an honest
``stale_xbrl_history`` unavailable state instead of old quarters
presented as current).

Flow concepts (pre-tax income, income tax expense/benefit,
current and deferred tax expense, cash taxes paid, net income,
revenue) are reported year-to-date in 10-Qs where applicable, so
discrete quarters — including Q4 as full year minus nine months —
are differenced from the YTD rows exactly as in Capital
Allocation Anatomy and marked derived.  Instant concepts
(deferred tax assets/liabilities net, unrecognized tax benefits,
valuation allowance, income taxes payable) are balance-sheet
facts aligned to the quarter end and are never differenced.

The effective tax rate (income tax expense / pre-tax income) and
the cash tax rate (cash taxes paid / pre-tax income) are shown
only when pre-tax income is positive: in a loss period the ratio
flips sign and meaning, so it stays null and the basis states
why.  The cash-vs-expense gap, the current/deferred mix of tax
expense, the net deferred position (deferred tax assets minus
deferred tax liabilities), unrecognized tax benefits against
trailing pre-tax income, and trailing twelve months against the
prior twelve complete the picture.  Every metric cell carries its
XBRL tag, form, filed date, accession and a link to the SEC
filing it came from.  A derived figure whose inputs are missing
is null, never estimated, and a concept the filer does not tag
stays missing and is listed in ``coverage`` with the tags tried.
Flags are questions with disclosed thresholds, not a score and
not a verdict.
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
    "build_tax_anatomy_payload",
    "tax_anatomy_cached",
    "tax_anatomy_for_ticker",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
MIN_QUARTERS = 4
ANCHOR_RECENCY_DAYS = 270
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

METRIC_LABELS = {
    "pretax_income": "Pre-tax income (quarter)",
    "income_tax": "Income tax expense / (benefit) (quarter)",
    "current_tax": "Current income tax expense (quarter)",
    "deferred_tax": "Deferred income tax expense (quarter)",
    "cash_taxes_paid": "Cash taxes paid (quarter)",
    "net_income": "Net income (quarter)",
    "revenue": "Revenue (quarter)",
    "deferred_tax_assets": "Deferred tax assets, net (period end)",
    "deferred_tax_liabilities":
        "Deferred tax liabilities, net (period end)",
    "unrecognized_tax_benefits":
        "Unrecognized tax benefits (period end)",
    "valuation_allowance":
        "Deferred tax asset valuation allowance (period end)",
    "income_taxes_payable": "Income taxes payable (period end)",
}

# metric -> (candidate tags, kind).  Recency decides between
# candidates (pick_latest_tag): a retired tag never beats a
# current one.  Flow concepts get the discrete + derived-Q4
# treatment; instant concepts are aligned to the quarter end
# and never differenced (Balance Sheet X-Ray pattern).
CONCEPTS = {
    "pretax_income": ([
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
        "ExtraordinaryItemsNoncontrollingInterest",
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
        "MinorityInterestAndIncomeLossFromEquityMethodInvestments",
    ], "flow"),
    "income_tax": (["IncomeTaxExpenseBenefit"], "flow"),
    "current_tax": (["CurrentIncomeTaxExpenseBenefit"], "flow"),
    "deferred_tax": (["DeferredIncomeTaxExpenseBenefit"], "flow"),
    "cash_taxes_paid": ([
        "IncomeTaxesPaid",
        "IncomeTaxesPaidNet",
    ], "flow"),
    "net_income": (["NetIncomeLoss", "ProfitLoss"], "flow"),
    "revenue": ([
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "Revenues",
        "SalesRevenueNet",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
    ], "flow"),
    "deferred_tax_assets": ([
        "DeferredTaxAssetsNetNoncurrent",
        "DeferredTaxAssetsNet",
        "DeferredTaxAssetsNetCurrent",
    ], "instant"),
    "deferred_tax_liabilities": ([
        "DeferredTaxLiabilitiesNoncurrent",
        "DeferredTaxLiabilitiesNetNoncurrent",
        "DeferredTaxLiabilities",
        "DeferredTaxLiabilitiesCurrent",
    ], "instant"),
    "unrecognized_tax_benefits": ([
        "UnrecognizedTaxBenefits",
    ], "instant"),
    "valuation_allowance": ([
        "DeferredTaxAssetsValuationAllowance",
    ], "instant"),
    "income_taxes_payable": ([
        "IncomeTaxesPayable",
        "IncomeTaxesPayableCurrent",
        "AccruedIncomeTaxesCurrent",
    ], "instant"),
}

FLOW_METRICS = [m for m, (_t, k) in CONCEPTS.items() if k == "flow"]
INSTANT_METRICS = [m for m, (_t, k) in CONCEPTS.items()
                   if k == "instant"]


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


def _derived(val: dict) -> dict:
    """Derived tax figures for one period (a quarter, or a TTM
    block whose flow values are trailing sums and whose instant
    values are the latest period-end balances in the window)."""
    pretax = val.get("pretax_income")
    tax = val.get("income_tax")
    current = val.get("current_tax")
    deferred = val.get("deferred_tax")
    cash = val.get("cash_taxes_paid")
    dta = val.get("deferred_tax_assets")
    dtl = val.get("deferred_tax_liabilities")
    utb = val.get("unrecognized_tax_benefits")
    va = val.get("valuation_allowance")
    payable = val.get("income_taxes_payable")

    effective = _pct_of_positive(tax, pretax)
    cash_rate = _pct_of_positive(cash, pretax)
    current_plus_deferred = (
        round(current + deferred, 2)
        if current is not None and deferred is not None else None)
    return {
        "effective_tax_rate_pct": effective,
        "effective_tax_basis":
            "Income tax expense divided by pre-tax income, shown "
            "only when pre-tax income is positive. When pre-tax "
            "income is zero or negative the rate is null: the "
            "ratio flips sign and meaning in a loss period, so "
            "no rate is presented rather than a misleading one. "
            "A negative rate on positive pre-tax income is a "
            "net tax benefit.",
        "cash_tax_rate_pct": cash_rate,
        "cash_tax_basis":
            "Cash taxes paid divided by pre-tax income, shown "
            "only when pre-tax income is positive (same guard "
            "as the effective rate). Cash taxes paid is a "
            "cash-flow-statement fact, differenced from "
            "year-to-date rows into discrete quarters; it "
            "reflects payments and refunds in the period, "
            "including settlements of earlier years, so it "
            "need not track the expense.",
        "cash_vs_expense_gap": (
            round(cash - tax, 2)
            if cash is not None and tax is not None else None),
        "cash_vs_expense_gap_pp": _pp(cash_rate, effective),
        "cash_vs_expense_basis":
            "Cash taxes paid minus income tax expense, in "
            "dollars and in percentage points of pre-tax income "
            "(cash rate minus effective rate; the points figure "
            "needs positive pre-tax income). Positive means "
            "more cash left for taxes than the expense "
            "recognised; negative means the expense ran ahead "
            "of cash paid.",
        "current_plus_deferred": current_plus_deferred,
        "current_deferred_gap_vs_total": (
            round(current_plus_deferred - tax, 2)
            if current_plus_deferred is not None
            and tax is not None else None),
        "current_tax_share_pct": _pct_of_positive(current, tax),
        "deferred_tax_share_pct": _pct_of_positive(deferred, tax),
        "current_deferred_mix_basis":
            "Current and deferred tax expense each as a share "
            "of total income tax expense, shown only when total "
            "tax expense is positive. Current plus deferred "
            "should reconcile to the total; any gap is shown "
            "as filed (other components, discontinued "
            "operations, or tagging differences), never plugged.",
        "net_deferred_position": (
            round(dta - dtl, 2)
            if dta is not None and dtl is not None else None),
        "net_deferred_basis":
            "Deferred tax assets, net, minus deferred tax "
            "liabilities, net, at the period end. Positive is "
            "a net deferred tax asset (future deductions / "
            "credits recognised); negative is a net deferred "
            "tax liability (future taxable amounts). Both "
            "sides must be tagged at the same period end; a "
            "filer tagging only one side shows null. Netting "
            "follows the filed net tags — jurisdictional "
            "offsets inside them are as reported.",
        "utb_pct_of_pretax": _pct_of_positive(utb, pretax),
        "utb_basis":
            "Unrecognized tax benefits at the period end as a "
            "percent of pre-tax income for the period (for the "
            "trailing block, trailing-twelve-month pre-tax "
            "income), shown only when pre-tax income is "
            "positive. Unrecognized tax benefits are the "
            "reserve for tax positions that may not be "
            "sustained on examination.",
        "valuation_allowance_pct": (
            _pct_of_positive(va, dta + va)
            if va is not None and dta is not None else None),
        "valuation_allowance_basis":
            "Valuation allowance divided by (net deferred tax "
            "assets plus the allowance) — an approximation of "
            "the share of gross deferred tax assets management "
            "does not expect to realise, since the filed net "
            "asset is already after the allowance. Shown only "
            "when both are tagged.",
        "taxes_payable_pct_of_tax_expense": _pct_of_positive(
            payable, tax),
        "taxes_payable_basis":
            "Income taxes payable at the period end as a "
            "percent of income tax expense for the period "
            "(trailing expense in the trailing block), shown "
            "only when tax expense is positive.",
        "pretax_margin_pct": _pct_of_positive(
            pretax, val.get("revenue")),
        "net_income_gap": (
            round(pretax - tax - val["net_income"], 2)
            if pretax is not None and tax is not None
            and val.get("net_income") is not None else None),
        "net_income_gap_basis":
            "Pre-tax income minus income tax expense minus net "
            "income. Near zero for most filers; a material gap "
            "is typically income attributable to noncontrolling "
            "interests, discontinued operations, or equity-"
            "method lines between pre-tax income and net "
            "income — shown, never allocated.",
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
    """Trailing block: flows sum over four quarters (a partial
    window is not twelve months, so sums stay null); instants
    take the latest period-end balance inside the window and
    are never summed."""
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
    """TTM vs prior TTM: growth, rate movement in points, and
    balance movement in dollars.  Null wherever either side is."""
    return {
        "basis": (
            "Trailing twelve months against the prior twelve. "
            "Rates move in percentage points; instant balances "
            "compare the latest period end with the period end "
            "four quarters earlier. A missing figure means one "
            "of the two windows could not be built — never zero."),
        "pretax_growth_pct": _growth(ttm.get("pretax_income"),
                                     prior.get("pretax_income")),
        "income_tax_growth_pct": _growth(ttm.get("income_tax"),
                                         prior.get("income_tax")),
        "cash_taxes_growth_pct": _growth(
            ttm.get("cash_taxes_paid"), prior.get("cash_taxes_paid")),
        "effective_rate_pp": _pp(
            ttm.get("effective_tax_rate_pct"),
            prior.get("effective_tax_rate_pct")),
        "cash_rate_pp": _pp(ttm.get("cash_tax_rate_pct"),
                            prior.get("cash_tax_rate_pct")),
        "cash_vs_expense_gap_pp_change": _pp(
            ttm.get("cash_vs_expense_gap_pp"),
            prior.get("cash_vs_expense_gap_pp")),
        "current_share_pp": _pp(ttm.get("current_tax_share_pct"),
                                prior.get("current_tax_share_pct")),
        "deferred_share_pp": _pp(
            ttm.get("deferred_tax_share_pct"),
            prior.get("deferred_tax_share_pct")),
        "net_deferred_change": (
            round(ttm["net_deferred_position"]
                  - prior["net_deferred_position"], 2)
            if ttm.get("net_deferred_position") is not None
            and prior.get("net_deferred_position") is not None
            else None),
        "utb_change": (
            round(ttm["unrecognized_tax_benefits"]
                  - prior["unrecognized_tax_benefits"], 2)
            if ttm.get("unrecognized_tax_benefits") is not None
            and prior.get("unrecognized_tax_benefits") is not None
            else None),
        "utb_growth_pct": _growth(
            ttm.get("unrecognized_tax_benefits"),
            prior.get("unrecognized_tax_benefits")),
    }


def _build_flags(summary: dict, quarters: list[dict]) -> list[dict]:
    """Deterministic questions with disclosed thresholds."""
    flags = []
    ttm = summary.get("ttm") or {}
    cmp_ = summary.get("comparison") or {}
    pretax = ttm.get("pretax_income")
    tax = ttm.get("income_tax")
    eff = ttm.get("effective_tax_rate_pct")
    cash_rate = ttm.get("cash_tax_rate_pct")

    def add(code, title, evidence, question):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question})

    if pretax is not None and pretax <= 0:
        add("pretax_loss_ttm",
            "Pre-tax loss over twelve months — rates not shown",
            f"Trailing pre-tax income is {_fmt_money(pretax)}, "
            "so effective and cash tax rates are not presented "
            "(they flip sign and meaning in a loss period).",
            "Is a tax benefit being recognised on the loss, is "
            "a valuation allowance blocking it, and what "
            "carryforwards are being created?")
    if eff is not None and eff > 35:
        add("effective_rate_high",
            "Effective tax rate above 35%",
            f"Trailing effective tax rate is {eff:.1f}% "
            f"({_fmt_money(tax)} of tax expense on "
            f"{_fmt_money(pretax)} of pre-tax income; "
            "threshold 35%).",
            "State taxes, non-deductible items, valuation "
            "allowances, or a high-tax geographic mix — and "
            "what rate should be modelled going forward?")
    if (pretax is not None and pretax > 0
            and tax is not None and tax < 0):
        add("tax_benefit_profitable_ttm",
            "Net tax benefit despite positive pre-tax income",
            f"Trailing income tax is a benefit of "
            f"{_fmt_money(abs(tax))} on pre-tax income of "
            f"{_fmt_money(pretax)} — an effective rate of "
            f"{_fmt_pct(eff)} (threshold: below 0%).",
            "What discrete item created the benefit — a "
            "valuation-allowance release, a settlement, a law "
            "change — and does any of it repeat?")
    if (pretax is not None and pretax < 0
            and tax is not None and tax > 0):
        add("tax_expense_despite_loss",
            "Tax expense despite a pre-tax loss",
            f"Trailing tax expense is {_fmt_money(tax)} on a "
            f"pre-tax loss of {_fmt_money(pretax)}.",
            "Profitable jurisdictions taxed while losses get no "
            "benefit, non-deductible charges, or a valuation "
            "allowance — which is it in the rate reconciliation?")
    gap_pp = ttm.get("cash_vs_expense_gap_pp")
    if gap_pp is not None and abs(gap_pp) > 10:
        add("cash_rate_diverges",
            "Cash tax rate diverges from the effective rate",
            f"Cash tax rate is {_fmt_pct(cash_rate)} against "
            f"an effective rate of {_fmt_pct(eff)} — a gap of "
            f"{gap_pp:+.1f} points (threshold 10 points). Cash "
            f"taxes paid were {_fmt_money(ttm.get('cash_taxes_paid'))} "
            f"against tax expense of {_fmt_money(tax)}.",
            "Settlements of earlier years, refunds, deferred "
            "timing, or instalment timing — and which rate is "
            "the better guide to next year's cash?")
    rate_pp = cmp_.get("effective_rate_pp")
    if rate_pp is not None and abs(rate_pp) > 10:
        add("effective_rate_swing",
            "Effective tax rate swung more than 10 points",
            f"Trailing effective rate is {_fmt_pct(eff)}, "
            f"{rate_pp:+.1f} points against the prior twelve "
            "months (threshold 10 points).",
            "Discrete items in either window, a mix shift, or "
            "a law change — what is the underlying rate with "
            "the one-offs removed?")
    utb_pct = ttm.get("utb_pct_of_pretax")
    if utb_pct is not None and utb_pct > 25:
        add("utb_large_vs_pretax",
            "Unrecognized tax benefits are large against "
            "pre-tax income",
            f"Unrecognized tax benefits of "
            f"{_fmt_money(ttm.get('unrecognized_tax_benefits'))} "
            f"are {utb_pct:.1f}% of trailing pre-tax income "
            "(threshold 25%).",
            "Which positions are reserved, when do statutes "
            "lapse or examinations conclude, and how much "
            "would hit cash or the rate if they settle "
            "adversely?")
    deferred_share = ttm.get("deferred_tax_share_pct")
    if deferred_share is not None and deferred_share > 50:
        add("deferred_share_dominant",
            "Deferred tax is most of the tax expense",
            f"Deferred tax expense of "
            f"{_fmt_money(ttm.get('deferred_tax'))} is "
            f"{deferred_share:.1f}% of trailing tax expense "
            f"(threshold 50%); current tax is "
            f"{_fmt_pct(ttm.get('current_tax_share_pct'))}.",
            "What temporary differences are building — "
            "depreciation, stock comp, intangibles — and when "
            "do they reverse into cash tax?")
    net_deferred = ttm.get("net_deferred_position")
    if (net_deferred is not None and pretax is not None
            and pretax > 0 and net_deferred > pretax):
        add("net_dta_large_vs_pretax",
            "Net deferred tax asset exceeds a year of "
            "pre-tax income",
            f"Net deferred tax asset is "
            f"{_fmt_money(net_deferred)} against trailing "
            f"pre-tax income of {_fmt_money(pretax)} "
            "(threshold 100%).",
            "What future taxable income realises this asset, "
            "when do carryforwards expire, and is a valuation "
            "allowance contemplated?")
    if (net_deferred is not None and pretax is not None
            and pretax > 0 and net_deferred < -pretax):
        add("net_dtl_large_vs_pretax",
            "Net deferred tax liability exceeds a year of "
            "pre-tax income",
            f"Net deferred tax liability is "
            f"{_fmt_money(abs(net_deferred))} against trailing "
            f"pre-tax income of {_fmt_money(pretax)} "
            "(threshold 100%).",
            "Which temporary differences drive it — typically "
            "accelerated depreciation or acquired intangibles "
            "— and over what horizon do they become cash tax?")
    va_pct = ttm.get("valuation_allowance_pct")
    if va_pct is not None and va_pct > 25:
        add("valuation_allowance_large",
            "Valuation allowance covers much of the deferred "
            "tax asset",
            f"Valuation allowance of "
            f"{_fmt_money(ttm.get('valuation_allowance'))} is "
            f"about {va_pct:.1f}% of gross deferred tax assets "
            "(allowance over net asset plus allowance; "
            "threshold 25%).",
            "Which jurisdictions or attributes are not "
            "expected to be realised, and what would have to "
            "change for a release — a future rate benefit?")
    payable_pct = ttm.get("taxes_payable_pct_of_tax_expense")
    if payable_pct is not None and payable_pct > 50:
        add("taxes_payable_large",
            "Income taxes payable is large against the tax "
            "expense",
            f"Income taxes payable of "
            f"{_fmt_money(ttm.get('income_taxes_payable'))} is "
            f"{payable_pct:.1f}% of trailing tax expense "
            "(threshold 50%).",
            "Instalment timing, an unpaid settlement, or "
            "amounts under dispute — when is this payable "
            "expected to leave as cash?")
    mix_gap = ttm.get("current_deferred_gap_vs_total")
    if (mix_gap is not None and tax is not None and tax > 0
            and abs(mix_gap) > 0.1 * tax):
        add("current_deferred_mismatch",
            "Current plus deferred does not reconcile to "
            "total tax",
            f"Current plus deferred tax is "
            f"{_fmt_money(ttm.get('current_plus_deferred'))} "
            f"against total tax expense of {_fmt_money(tax)} "
            f"— a gap of {_fmt_money(mix_gap)} (threshold 10% "
            "of the total).",
            "Discontinued operations, other comprehensive "
            "income allocation, or tagging differences — the "
            "tax footnote's components table settles it.")
    return flags


def build_tax_anatomy_payload(ticker: str, company_name: str,
                              cik: int, extras: dict,
                              today: date | None = None) -> dict:
    """Assemble the Anatomy payload from fetched XBRL facts.

    ``extras`` maps metric -> {"tag", "rows"} for CONCEPTS.
    Pure: no fetching here.  Quarters are anchored on discrete
    pre-tax-income quarters, newest first.
    """
    today = today or datetime.now(timezone.utc).date()
    extras = extras or {}

    series: dict[str, tuple] = {}
    for metric in METRIC_LABELS:
        entry = extras.get(metric)
        if entry and entry.get("rows"):
            series[metric] = (entry.get("tag"), entry["rows"])
    anchor_rows = series.get("pretax_income", (None, []))[1]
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
                    "tried; shown as missing, never estimated.")
            if metric in series:
                note = ("Rows exist under the tag tried but none "
                        "align to the shown fiscal quarters "
                        "(retired tag or different period ends); "
                        "shown as missing, never estimated.")
            if metric in INSTANT_METRICS:
                note += (" Balance-sheet tax facts are often "
                         "tagged only in the annual 10-K, so "
                         "some quarters legitimately have no "
                         "aligned balance.")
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
            "anchor_metric": "pretax_income",
        },
        "quarters": quarters,
        "coverage": {"available": coverage_available,
                     "missing": coverage_missing},
        "limitations": [
            "Flow facts (pre-tax income, tax expense and its "
            "current/deferred split, cash taxes paid, net "
            "income, revenue) are SEC XBRL duration facts: "
            "discrete quarters as filed in 10-Qs, Q4 derived "
            "as the full year minus nine months, and "
            "year-to-date cash-flow rows differenced within a "
            "fiscal year. Derived cells are marked with their "
            "derivation.",
            "Instant facts (deferred tax assets/liabilities "
            "net, unrecognized tax benefits, valuation "
            "allowance, income taxes payable) are balance-"
            "sheet facts aligned to the quarter end and never "
            "differenced or summed; the trailing block carries "
            "the latest period-end balance. Many filers tag "
            "these only annually, so aligned quarters can be "
            "sparse — missing stays missing.",
            "Effective and cash tax rates divide by pre-tax "
            "income and are shown only when pre-tax income is "
            "positive; in a loss period they are null with "
            "the reason stated, never a sign-flipped rate. "
            "Discrete tax items (settlements, valuation-"
            "allowance moves, law changes) can move a single "
            "quarter far from any statutory rate.",
            "Cash taxes paid is the cash-flow-statement "
            "supplemental fact as tagged (net of refunds "
            "where the net tag is used — coverage names the "
            "tag). It includes settlements and instalments "
            "for other years, so the cash rate is a cash "
            "record, not a statutory rate.",
            "Current plus deferred tax expense should "
            "reconcile to total tax expense; any gap is shown "
            "as filed, never plugged. Shares of the total "
            "need positive total tax expense.",
            "The net deferred position subtracts the filed "
            "net liability from the filed net asset; both "
            "sides must align to the same period end. "
            "Jurisdictional netting inside the filed tags is "
            "as reported, and the gross components behind the "
            "nets are not reconstructed.",
            "One tag per concept is used — the candidate whose "
            "rows reach the most recent quarter. Filers that "
            "split a concept across tags will show only the "
            "picked tag's amount; the coverage section names "
            "the tag used.",
            "Foreign private issuers filing 20-F/40-F with 6-K "
            "results have no quarterly 10-Q XBRL facts, so the "
            "Anatomy is unavailable for them rather than "
            "approximated from annual data.",
            "Flags are deterministic questions with disclosed "
            "thresholds. There is no tax score and no "
            "recommendation; a flag can have a benign "
            "explanation in the tax footnote itself.",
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
            "error": (f"The most recent pre-tax-income XBRL "
                      f"quarter found for {ticker} ends "
                      f"{latest_end}, over {ANCHOR_RECENCY_DAYS} "
                      "days ago — the standard tag this filer "
                      "used has been retired or replaced with a "
                      "company-specific tag, so a current Tax "
                      "Anatomy cannot be built from standard "
                      "tags. Shown as unavailable rather than "
                      "presenting stale quarters as current."),
            "reason": {"code": "stale_xbrl_history",
                       "message": "Pre-tax-income XBRL history "
                                  "is stale.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    if len(quarters) < MIN_QUARTERS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"Only {len(quarters)} anchored quarter(s) "
                      f"of pre-tax-income XBRL facts were found "
                      f"for {ticker}; at least {MIN_QUARTERS} "
                      "are needed for a trailing-four-quarter "
                      "Anatomy. This is expected for 20-F/40-F "
                      "foreign issuers filing 6-K results and "
                      "very recent listings."),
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
                   "anchor_metric": "pretax_income"},
        "summary": None,
        "flags": [],
        "quarters": [],
        "coverage": {"available": [], "missing": []},
        "limitations": [],
        "source": {"description":
                   "SEC EDGAR XBRL company-concept facts."},
    }


async def _fetch_concept_rows(cik: int, metric: str,
                              tags: list[str], kind: str):
    """Fetch every candidate tag concurrently; recency pick wins."""
    async def _one(tag):
        try:
            payload = await _fetch_concept(cik, tag)
        except Exception:  # noqa: BLE001 - untagged concept 404s
            return tag, [], {}
        if kind == "instant":
            return tag, parse_instant_by_period(payload, metric), payload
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


async def tax_anatomy_for_ticker(ticker: str) -> dict:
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

        return build_tax_anatomy_payload(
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
            normalized, "tax_anatomy_error",
            "Tax Anatomy could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_tax_anatomy_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def tax_anatomy_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Capital
    Allocation)."""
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
        task = asyncio.create_task(tax_anatomy_for_ticker(normalized))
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

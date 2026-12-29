"""Margin & Operating Leverage Anatomy — where does revenue go?

Deterministic, SEC-XBRL-only dissection of the income statement
over the last 12 fiscal quarters, anchored on discrete revenue
quarters: gross, operating and net margin, R&D and SG&A
intensity, the total opex ratio, revenue growth year-on-year and
sequential, opex growth against revenue growth (operating
leverage), incremental operating margin on the year-on-year
revenue change, and the effective tax rate where it is
computable.  Trailing twelve months are set against the prior
twelve, and a revenue-composition bridge shows what share of
each revenue dollar cost of revenue, R&D, SG&A, other operating
expense and operating income take.

Every metric cell carries its XBRL tag, form, filed date and a
link to the SEC filing it came from; derived figures (margins,
growth, incremental margin, the bridge residual) say so and
state their formula.  Income-statement concepts are duration
facts: discrete quarters are filed directly in 10-Qs, Q4 is the
full year minus nine months, and year-to-date rows are
differenced within a fiscal year only to fill gaps — the same
machinery Earnings Quality and Cash Flow Anatomy use.  Banks and
insurers do not file a classified gross profit / cost of
revenue, so those margins stay missing and are listed in
``coverage`` with the tags tried; nothing is estimated.  Flags
are questions with disclosed thresholds, not a score and not a
verdict.
"""
from __future__ import annotations

import asyncio
import re
import time
from datetime import date, datetime, timezone

from .async_tools import _fetch_concept, async_get_company_facts
from .earnings_quality import derive_discrete_ytd_by_start, merge_flow_rows, quarter_label
from .edgar_facts import _rows_from_payload, pick_latest_tag
from .worker_http import WorkerHTTPError

__all__ = [
    "build_margin_payload",
    "margin_anatomy_cached",
    "margin_anatomy_for_ticker",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
# Extra anchored quarters kept only so the oldest shown quarter
# still has a year-ago comparison; they are not displayed.
QUARTERS_ANCHORED = 16
MIN_QUARTERS = 4
# Latest anchored quarter must end within this many days of
# today, else the picked revenue tag is retired (JPM's
# Revenues tag ends in 2014) and presenting it as
# current would be wrong.
ANCHOR_RECENCY_DAYS = 270
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

METRIC_LABELS = {
    "revenue": "Revenue (quarter)",
    "cost_of_revenue": "Cost of revenue (quarter)",
    "gross_profit": "Gross profit (quarter)",
    "research_development": "Research & development (quarter)",
    "selling_general_admin": "Selling, general & administrative (quarter)",
    "selling_marketing": "Selling & marketing (quarter)",
    "general_admin": "General & administrative (quarter)",
    "operating_expenses": "Operating expenses (quarter)",
    "operating_income": "Operating income (quarter)",
    "pretax_income": "Pre-tax income (quarter)",
    "income_tax": "Income tax expense (quarter)",
    "net_income": "Net income (quarter)",
}

# metric -> candidate tags.  Recency decides between candidates
# (pick_latest_tag): a retired tag never beats a current one.
CONCEPTS = {
    "revenue": [
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "Revenues",
        "SalesRevenueNet",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
    ],
    "cost_of_revenue": [
        "CostOfRevenue",
        "CostOfGoodsAndServicesSold",
        "CostOfGoodsSold",
    ],
    "gross_profit": ["GrossProfit"],
    "research_development": ["ResearchAndDevelopmentExpense"],
    "selling_general_admin": ["SellingGeneralAndAdministrativeExpense"],
    "selling_marketing": ["SellingAndMarketingExpense"],
    "general_admin": ["GeneralAndAdministrativeExpense"],
    "operating_expenses": ["OperatingExpenses"],
    "operating_income": ["OperatingIncomeLoss"],
    "pretax_income": [
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
        "ExtraordinaryItemsNoncontrollingInterest",
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxes"
        "MinorityInterestAndIncomeLossFromEquityMethodInvestments",
    ],
    "income_tax": ["IncomeTaxExpenseBenefit"],
    "net_income": ["NetIncomeLoss", "ProfitLoss"],
}

FLOW_METRICS = list(METRIC_LABELS)


def _num(value):
    try:
        if value is None:
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def _pct(numerator, denominator):
    n, d = _num(numerator), _num(denominator)
    if n is None or d is None or d == 0:
        return None
    return round(n / d * 100, 2)


def _pct_of_positive(numerator, denominator):
    """Share only when the denominator can support it (> 0)."""
    n, d = _num(numerator), _num(denominator)
    if n is None or d is None or d <= 0:
        return None
    return round(n / d * 100, 2)


def _growth(now, before):
    """Percent change; a non-positive base has no meaningful
    growth rate, so it stays null rather than flipping sign."""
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


def _gross_profit_total(val: dict):
    """Gross profit as filed, else revenue minus cost of revenue
    (WMT/COST/CVX/BROS tag COGS but no GrossProfit line).
    Returns (value, basis)."""
    filed = val.get("gross_profit")
    if filed is not None:
        return filed, "Gross profit as filed."
    revenue, cost = val.get("revenue"), val.get("cost_of_revenue")
    if revenue is not None and cost is not None:
        return (round(revenue - cost, 2),
                "Revenue minus cost of revenue, both as filed — "
                "the filer does not tag a gross-profit line.")
    return None, ("No gross profit or cost-of-revenue concept is "
                  "tagged comparably (expected for banks and "
                  "insurers).")


def _sga_total(val: dict):
    """SG&A as filed, or selling/marketing + general/admin where
    the filer splits it.  Returns (value, basis)."""
    combined = val.get("selling_general_admin")
    if combined is not None:
        return combined, "Selling, general & administrative as filed."
    selling = val.get("selling_marketing")
    general = val.get("general_admin")
    if selling is not None and general is not None:
        return (round(selling + general, 2),
                "Selling & marketing plus general & administrative, "
                "both as filed — the filer does not tag a combined "
                "SG&A line.")
    if selling is not None or general is not None:
        return None, ("Only one half of SG&A is tagged (selling & "
                      "marketing or general & administrative), so "
                      "no SG&A total is presented rather than a "
                      "partial one.")
    return None, "No SG&A concept is tagged comparably."


def _opex_total(val: dict):
    """Operating expenses as filed, else gross profit minus
    operating income.  Returns (value, basis).  Revenue minus
    operating income is deliberately NOT used: for banks and
    insurers that gap contains provisions and non-operating
    lines, so it would mislabel them as opex."""
    filed = val.get("operating_expenses")
    if filed is not None:
        return filed, "Operating expenses as filed."
    gross, _gb = _gross_profit_total(val)
    op = val.get("operating_income")
    if gross is not None and op is not None:
        return (round(gross - op, 2),
                "Gross profit minus operating income, both as "
                "filed — the filer does not tag an operating-"
                "expenses total.")
    return None, ("No operating-expenses total is tagged and "
                  "gross profit is unavailable, so opex is not "
                  "derived from revenue (that gap is not opex "
                  "for banks and insurers).")


def _margins(val: dict) -> dict:
    revenue = val.get("revenue")
    sga, sga_basis = _sga_total(val)
    opex, opex_basis = _opex_total(val)
    pretax, tax = val.get("pretax_income"), val.get("income_tax")
    gross_total, gross_basis = _gross_profit_total(val)
    return {
        "gross_profit_total": gross_total,
        "gross_profit_basis": gross_basis,
        "gross_margin_pct": _pct_of_positive(gross_total, revenue),
        "operating_margin_pct": _pct_of_positive(
            val.get("operating_income"), revenue),
        "net_margin_pct": _pct_of_positive(
            val.get("net_income"), revenue),
        "cost_of_revenue_pct": _pct_of_positive(
            val.get("cost_of_revenue"), revenue),
        "rd_pct_of_revenue": _pct_of_positive(
            val.get("research_development"), revenue),
        "sga_total": sga,
        "sga_basis": sga_basis,
        "sga_pct_of_revenue": _pct_of_positive(sga, revenue),
        "opex_total": opex,
        "opex_basis": opex_basis,
        "opex_ratio_pct": _pct_of_positive(opex, revenue),
        "effective_tax_rate_pct": (
            _pct(tax, pretax)
            if pretax is not None and pretax > 0 else None),
        "effective_tax_basis": (
            "Income tax expense divided by pre-tax income; shown "
            "only when pre-tax income is positive, because the "
            "ratio flips sign and meaning in a loss period."),
        "nonoperating_gap": (
            round(pretax - val["operating_income"], 2)
            if pretax is not None
            and val.get("operating_income") is not None else None),
        "nonoperating_gap_basis": (
            "Pre-tax income minus operating income: interest, "
            "investment and other non-operating lines as filed, "
            "in aggregate."),
    }


def _span_days(newer: str, older: str):
    try:
        return (date.fromisoformat(newer)
                - date.fromisoformat(older)).days
    except (TypeError, ValueError):
        return None


def _derived(val: dict, prior_val, year_ago_val,
             prior_span, year_ago_span) -> dict:
    out = _margins(val)
    revenue = val.get("revenue")

    seq_ok = prior_val is not None and prior_span is not None \
        and 60 <= prior_span <= 120
    yoy_ok = year_ago_val is not None and year_ago_span is not None \
        and 300 <= year_ago_span <= 430

    out["revenue_seq_pct"] = (
        _growth(revenue, prior_val.get("revenue")) if seq_ok else None)
    out["revenue_yoy_pct"] = (
        _growth(revenue, year_ago_val.get("revenue"))
        if yoy_ok else None)
    out["growth_basis"] = (
        "Sequential growth compares with the prior anchored "
        "quarter only when it ends one fiscal quarter earlier; "
        "year-on-year compares with the quarter four back only "
        "when it ends roughly a year earlier. Growth on a "
        "non-positive base is null.")

    if yoy_ok:
        ya = _margins(year_ago_val)
        out["gross_margin_yoy_pp"] = _pp(
            out["gross_margin_pct"], ya["gross_margin_pct"])
        out["operating_margin_yoy_pp"] = _pp(
            out["operating_margin_pct"], ya["operating_margin_pct"])
        out["net_margin_yoy_pp"] = _pp(
            out["net_margin_pct"], ya["net_margin_pct"])
        out["rd_intensity_yoy_pp"] = _pp(
            out["rd_pct_of_revenue"], ya["rd_pct_of_revenue"])
        out["sga_intensity_yoy_pp"] = _pp(
            out["sga_pct_of_revenue"], ya["sga_pct_of_revenue"])
        out["opex_ratio_yoy_pp"] = _pp(
            out["opex_ratio_pct"], ya["opex_ratio_pct"])
        out["opex_growth_yoy_pct"] = _growth(
            out["opex_total"], ya["opex_total"])
        out["operating_leverage_gap_pp"] = _pp(
            out["revenue_yoy_pct"], out["opex_growth_yoy_pct"])
        d_rev = (revenue - year_ago_val["revenue"]
                 if revenue is not None
                 and year_ago_val.get("revenue") is not None else None)
        d_op = (val["operating_income"]
                - year_ago_val["operating_income"]
                if val.get("operating_income") is not None
                and year_ago_val.get("operating_income") is not None
                else None)
        out["incremental_operating_margin_pct"] = (
            _pct(d_op, d_rev)
            if d_op is not None and d_rev not in (None, 0) else None)
    else:
        for key in ("gross_margin_yoy_pp", "operating_margin_yoy_pp",
                    "net_margin_yoy_pp", "rd_intensity_yoy_pp",
                    "sga_intensity_yoy_pp", "opex_ratio_yoy_pp",
                    "opex_growth_yoy_pct",
                    "operating_leverage_gap_pp",
                    "incremental_operating_margin_pct"):
            out[key] = None
    out["incremental_margin_basis"] = (
        "Change in operating income year-on-year divided by the "
        "change in revenue year-on-year. Above the operating "
        "margin, growth is dropping through at a richer rate; "
        "negative while revenue grows means costs absorbed more "
        "than the new revenue. Null when revenue did not change.")
    out["operating_leverage_basis"] = (
        "Revenue growth minus opex growth, year-on-year, in "
        "percentage points. Positive is operating leverage; "
        "negative means opex is growing faster than revenue.")
    return out


def _ttm_sum(quarters: list[dict], metric: str):
    total = 0.0
    for q in quarters:
        cell = q["metrics"].get(metric)
        if not cell or cell["value"] is None:
            return None
        total += cell["value"]
    return round(total, 2) if quarters else None


def _ttm_block(quarters: list[dict]) -> dict:
    """Trailing totals over exactly four quarters; a partial
    window is not a trailing twelve months, so sums stay null."""
    ttm = {m: _ttm_sum(quarters, m) for m in FLOW_METRICS}
    ttm["quarters"] = len(quarters)
    ttm["period_ends"] = [q["period_end"] for q in quarters]
    if len(quarters) < 4:
        for metric in FLOW_METRICS:
            ttm[metric] = None
    ttm.update(_margins(ttm))
    return ttm


def _ttm_comparison(ttm: dict, prior: dict) -> dict:
    out = {
        "revenue_growth_pct": _growth(
            ttm.get("revenue"), prior.get("revenue")),
        "operating_income_growth_pct": _growth(
            ttm.get("operating_income"), prior.get("operating_income")),
        "net_income_growth_pct": _growth(
            ttm.get("net_income"), prior.get("net_income")),
        "opex_growth_pct": _growth(
            ttm.get("opex_total"), prior.get("opex_total")),
        "gross_margin_pp": _pp(ttm.get("gross_margin_pct"),
                               prior.get("gross_margin_pct")),
        "operating_margin_pp": _pp(
            ttm.get("operating_margin_pct"),
            prior.get("operating_margin_pct")),
        "net_margin_pp": _pp(ttm.get("net_margin_pct"),
                             prior.get("net_margin_pct")),
        "rd_intensity_pp": _pp(ttm.get("rd_pct_of_revenue"),
                               prior.get("rd_pct_of_revenue")),
        "sga_intensity_pp": _pp(ttm.get("sga_pct_of_revenue"),
                                prior.get("sga_pct_of_revenue")),
        "opex_ratio_pp": _pp(ttm.get("opex_ratio_pct"),
                             prior.get("opex_ratio_pct")),
    }
    out["operating_leverage_gap_pp"] = _pp(
        out["revenue_growth_pct"], out["opex_growth_pct"])
    d_rev = (ttm["revenue"] - prior["revenue"]
             if ttm.get("revenue") is not None
             and prior.get("revenue") is not None else None)
    d_op = (ttm["operating_income"] - prior["operating_income"]
            if ttm.get("operating_income") is not None
            and prior.get("operating_income") is not None else None)
    out["incremental_operating_margin_pct"] = (
        _pct(d_op, d_rev)
        if d_op is not None and d_rev not in (None, 0) else None)
    return out


def _revenue_bridge(ttm: dict) -> dict:
    """Where each trailing revenue dollar went, in percents.
    The residual is a real remainder (other operating expense,
    restructuring, amortization), disclosed — never plugged
    into a named line."""
    revenue = ttm.get("revenue")
    rows = [
        ("cost_of_revenue", "Cost of revenue"),
        ("research_development", "Research & development"),
        ("sga_total", "Selling, general & administrative"),
    ]
    parts = []
    known = 0.0
    complete = revenue is not None and revenue > 0
    for key, label in rows:
        value = ttm.get(key)
        parts.append({
            "key": key, "label": label, "value": value,
            "pct_of_revenue": _pct_of_positive(value, revenue),
        })
        if value is None:
            complete = False
        else:
            known += value
    op = ttm.get("operating_income")
    residual = None
    if complete and op is not None:
        residual = round(revenue - known - op, 2)
    return {
        "basis": (
            "Trailing-twelve-month filed amounts as percents of "
            "trailing revenue. The residual is revenue minus "
            "cost of revenue, R&D, SG&A and operating income — "
            "other operating expense lines the filer tags "
            "separately (restructuring, amortization, impairments) "
            "live there. It is shown only when every named part "
            "is reported; a missing row is not zero."),
        "parts": parts,
        "other_operating_residual": residual,
        "other_operating_residual_pct": _pct_of_positive(
            residual, revenue),
        "operating_income": op,
        "operating_margin_pct": ttm.get("operating_margin_pct"),
    }


def _build_flags(summary: dict, quarters: list[dict]) -> list[dict]:
    """Deterministic questions with disclosed thresholds."""
    flags = []
    ttm = summary.get("ttm") or {}
    cmp_ = summary.get("ttm_comparison") or {}

    def add(code, title, evidence, question):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question})

    gross_pp = cmp_.get("gross_margin_pp")
    if gross_pp is not None and gross_pp <= -2:
        add("gross_margin_compression",
            "Gross margin compressed at least 2 points",
            f"Trailing gross margin is "
            f"{_fmt_pct(ttm.get('gross_margin_pct'))}, "
            f"{abs(gross_pp):.1f} points below the prior twelve "
            "months (threshold 2 points).",
            "Is this price, mix, input cost, or a one-off charge "
            "in cost of revenue — and does management guide to it "
            "recovering?")
    op_pp = cmp_.get("operating_margin_pp")
    if op_pp is not None and op_pp <= -2:
        add("operating_margin_compression",
            "Operating margin compressed at least 2 points",
            f"Trailing operating margin is "
            f"{_fmt_pct(ttm.get('operating_margin_pct'))}, "
            f"{abs(op_pp):.1f} points below the prior twelve "
            "months (threshold 2 points).",
            "Which line took the margin — gross profit, R&D, "
            "SG&A, or a separately tagged charge — and is the "
            "spend investment with a dated payoff?")
    rev_growth = cmp_.get("revenue_growth_pct")
    if rev_growth is not None and rev_growth < 0:
        add("revenue_decline_ttm",
            "Revenue declined over twelve months",
            f"Trailing revenue of {_fmt_money(ttm.get('revenue'))} "
            f"is {abs(rev_growth):.1f}% below the prior twelve "
            "months.",
            "Is the decline volume, price, a divestiture, or a "
            "lost customer — and are costs coming down with it?")
    gap = cmp_.get("operating_leverage_gap_pp")
    if gap is not None and gap <= -5:
        add("opex_outgrowing_revenue",
            "Operating expenses are growing much faster than "
            "revenue",
            f"Trailing opex grew "
            f"{_fmt_pct(cmp_.get('opex_growth_pct'))} against "
            f"revenue growth of {_fmt_pct(rev_growth)} — a gap of "
            f"{abs(gap):.1f} points (threshold 5).",
            "What is the opex buying — headcount, marketing, a "
            "new segment — and when does revenue have to show up "
            "to justify it?")
    incremental = cmp_.get("incremental_operating_margin_pct")
    if (incremental is not None and incremental < 0
            and rev_growth is not None and rev_growth > 0):
        add("negative_incremental_margin",
            "Revenue grew but operating income fell",
            f"Incremental operating margin is "
            f"{incremental:.1f}%: operating income fell while "
            f"revenue grew {rev_growth:.1f}% over twelve months.",
            "Where did the new revenue go — cost of revenue, "
            "opex, or a one-off — and is that spend finished?")
    rd_pp = cmp_.get("rd_intensity_pp")
    if rd_pp is not None and rd_pp >= 2:
        add("rd_intensity_rising",
            "R&D intensity rose at least 2 points",
            f"R&D is {_fmt_pct(ttm.get('rd_pct_of_revenue'))} of "
            f"trailing revenue, {rd_pp:.1f} points above the "
            "prior twelve months (threshold 2 points).",
            "Is this a product cycle, an AI/data-centre build, "
            "or acquired R&D — and what ships because of it?")
    sga_pp = cmp_.get("sga_intensity_pp")
    if sga_pp is not None and sga_pp >= 2:
        add("sga_intensity_rising",
            "SG&A intensity rose at least 2 points",
            f"SG&A is {_fmt_pct(ttm.get('sga_pct_of_revenue'))} "
            f"of trailing revenue, {sga_pp:.1f} points above "
            "the prior twelve months (threshold 2 points).",
            "Sales capacity, marketing, or overhead creep — and "
            "does revenue per SG&A dollar recover?")
    op_income = ttm.get("operating_income")
    if op_income is not None and op_income < 0:
        add("operating_loss_ttm",
            "Operating loss over twelve months",
            f"Trailing operating income is "
            f"{_fmt_money(op_income)} on revenue of "
            f"{_fmt_money(ttm.get('revenue'))}.",
            "What funds the loss — the balance sheet, debt, or "
            "equity — and what has to change for the core "
            "business to cover its costs?")
    net_margin = ttm.get("net_margin_pct")
    op_margin = ttm.get("operating_margin_pct")
    if (net_margin is not None and op_margin is not None
            and net_margin - op_margin >= 5):
        add("net_margin_above_operating",
            "Net margin is far above operating margin",
            f"Trailing net margin is {net_margin:.1f}% against "
            f"an operating margin of {op_margin:.1f}% — a gap of "
            f"{net_margin - op_margin:.1f} points (threshold 5).",
            "How much of net income is non-operating — "
            "investment gains, tax benefits, one-offs — rather "
            "than the business itself?")
    tax_rate = ttm.get("effective_tax_rate_pct")
    if tax_rate is not None and (tax_rate > 35 or tax_rate < 0):
        add("effective_tax_rate_unusual",
            "Effective tax rate is outside the usual band",
            f"Trailing effective tax rate is {tax_rate:.1f}% "
            "(flagged above 35% or below 0%).",
            "Valuation allowances, discrete items, or a changed "
            "geographic mix — and what rate should be modelled "
            "going forward?")
    latest = quarters[0] if quarters else {}
    latest_derived = latest.get("derived") or {}
    seq = latest_derived.get("revenue_seq_pct")
    yoy = latest_derived.get("revenue_yoy_pct")
    if seq is not None and yoy is not None and seq <= -10 and yoy > 0:
        add("sequential_revenue_drop",
            "Latest quarter's revenue dropped sharply in sequence",
            f"Revenue fell {abs(seq):.1f}% sequentially in the "
            f"quarter ended {latest.get('period_end')} while "
            f"still growing {yoy:.1f}% year-on-year "
            "(threshold −10% sequential).",
            "Seasonality, a slipped deal, or a demand change — "
            "what does the same quarter look like in prior "
            "years?")
    return flags


def build_margin_payload(ticker: str, company_name: str, cik: int,
                         extras: dict,
                         today: date | None = None) -> dict:
    """Assemble the Anatomy payload from fetched XBRL facts.

    ``extras`` maps metric -> {"tag", "rows"} for CONCEPTS.
    Pure: no fetching here.  Quarters are anchored on discrete
    revenue quarters, newest first; up to QUARTERS_ANCHORED are
    built so year-ago comparisons exist, QUARTERS_SHOWN are
    returned.
    """
    today = today or datetime.now(timezone.utc).date()
    extras = extras or {}

    series: dict[str, tuple] = {}
    for metric in METRIC_LABELS:
        entry = extras.get(metric)
        if entry and entry.get("rows"):
            series[metric] = (entry.get("tag"), entry["rows"])

    anchor_rows = series.get("revenue", (None, []))[1]
    period_ends = []
    for row in anchor_rows:
        pe = row.get("period_end")
        if pe and pe not in period_ends:
            period_ends.append(pe)
        if len(period_ends) >= QUARTERS_ANCHORED:
            break

    by_period = {
        metric: {r["period_end"]: r for r in rows if r.get("period_end")}
        for metric, (_tag, rows) in series.items()
    }

    built = []
    for pe in period_ends:
        metrics = {}
        for metric in METRIC_LABELS:
            tag, _rows = series.get(metric, (None, []))
            metrics[metric] = _metric_cell(
                cik, tag, by_period.get(metric, {}).get(pe))
        val = {m: (metrics[m]["value"] if metrics[m] else None)
               for m in METRIC_LABELS}
        built.append({
            "period_end": pe,
            "label": quarter_label(pe),
            "metrics": metrics,
            "_val": val,
        })
    for i, q in enumerate(built):
        prior = built[i + 1] if i + 1 < len(built) else None
        year_ago = built[i + 4] if i + 4 < len(built) else None
        q["derived"] = _derived(
            q["_val"],
            prior["_val"] if prior else None,
            year_ago["_val"] if year_ago else None,
            _span_days(q["period_end"], prior["period_end"])
            if prior else None,
            _span_days(q["period_end"], year_ago["period_end"])
            if year_ago else None)
    quarters = built[:QUARTERS_SHOWN]
    for q in built:
        del q["_val"]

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
            if metric in ("gross_profit", "cost_of_revenue"):
                note += (" Banks and insurers do not file a "
                         "classified gross profit, so this is "
                         "expected for them.")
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
            "from_period_end": (quarters[-1]["period_end"]
                                if quarters else None),
            "to_period_end": (quarters[0]["period_end"]
                              if quarters else None),
            "anchor_metric": "revenue",
        },
        "quarters": quarters,
        "coverage": {"available": coverage_available,
                     "missing": coverage_missing},
        "limitations": [
            "Income-statement facts are SEC XBRL duration facts: "
            "discrete quarters as filed in 10-Qs, Q4 derived as "
            "the full year minus nine months, and year-to-date "
            "rows differenced within a fiscal year only to fill "
            "gaps. Derived cells are marked with their "
            "derivation.",
            "Margins and intensity ratios divide by revenue and "
            "are shown only when revenue is positive. Growth "
            "rates on a non-positive base are null, because the "
            "sign would mislead.",
            "Banks and insurers do not file classified gross "
            "profit or cost of revenue, and many do not tag a "
            "comparable operating-expenses total; those margins "
            "stay missing rather than estimated. Opex is never "
            "derived as revenue minus operating income, because "
            "for financials that gap contains provisions and "
            "non-operating lines.",
            "SG&A is the combined line as filed, or selling & "
            "marketing plus general & administrative where the "
            "filer splits it; the basis is stated. Operating "
            "expenses are as filed, else gross profit minus "
            "operating income.",
            "Incremental operating margin divides the "
            "year-on-year change in operating income by the "
            "change in revenue; it is volatile when the revenue "
            "change is small and null when revenue did not "
            "change. One-off charges inside operating income "
            "move it directly.",
            "The effective tax rate is income tax expense over "
            "pre-tax income, shown only when pre-tax income is "
            "positive; discrete tax items can move a single "
            "quarter far from the statutory rate.",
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
            "thresholds. There is no margin score and no "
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
            "error": (f"The most recent revenue XBRL quarter found "
                      f"for {ticker} ends {latest_end}, over "
                      f"{ANCHOR_RECENCY_DAYS} days ago — the revenue "
                      "tag this filer used has been retired or "
                      "replaced with a company-specific tag, so a "
                      "current Margin Anatomy cannot be built from "
                      "standard tags. Shown as unavailable rather "
                      "than presenting stale quarters as current."),
            "reason": {"code": "stale_xbrl_history",
                       "message": "Revenue XBRL history is stale.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    if len(quarters) < MIN_QUARTERS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"Only {len(quarters)} anchored quarter(s) "
                      f"of revenue XBRL facts were found for "
                      f"{ticker}; at least {MIN_QUARTERS} are "
                      "needed for a trailing-four-quarter "
                      "Anatomy. This is expected for 20-F/40-F "
                      "foreign issuers filing 6-K results and "
                      "very recent listings."),
            "reason": {"code": "insufficient_xbrl_history",
                       "message": "Not enough quarterly XBRL history.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    ttm = _ttm_block(built[:4])
    prior_ttm = _ttm_block(built[4:8])
    latest_q = quarters[0]
    latest = {
        "as_of": latest_q["period_end"],
        "label": latest_q["label"],
        "revenue": (latest_q["metrics"]["revenue"]["value"]
                    if latest_q["metrics"].get("revenue") else None),
        "derived": latest_q["derived"],
    }
    summary = {
        "latest": latest,
        "ttm": ttm,
        "prior_ttm": prior_ttm,
        "ttm_comparison": _ttm_comparison(ttm, prior_ttm),
        "revenue_bridge": _revenue_bridge(ttm),
    }
    return {
        **base,
        "status": "ok",
        "summary": summary,
        "flags": _build_flags(summary, quarters),
    }


def _error_payload(ticker: str, code: str, message: str,
                   status: str = "error", retryable: bool = True) -> dict:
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
                   "anchor_metric": "revenue"},
        "summary": None,
        "flags": [],
        "quarters": [],
        "coverage": {"available": [], "missing": []},
        "limitations": [],
        "source": {"description":
                   "SEC EDGAR XBRL company-concept facts."},
    }


async def _fetch_concept_rows(cik: int, metric: str, tags: list[str]):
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


async def margin_anatomy_for_ticker(ticker: str) -> dict:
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
            asyncio.create_task(_fetch_concept_rows(cik, metric, tags))
            for metric, tags in CONCEPTS.items()
        ]
        extras = dict(await asyncio.gather(*tasks))

        return build_margin_payload(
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
            normalized, "margin_anatomy_error",
            "Margin Anatomy could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_margin_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def margin_anatomy_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Cash Flow)."""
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
        task = asyncio.create_task(margin_anatomy_for_ticker(normalized))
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

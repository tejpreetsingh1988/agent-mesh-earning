"""Cash Flow Anatomy — sources & uses: where did the cash go?

Deterministic, SEC-XBRL-only view of the last 12 fiscal quarters,
anchored on discrete operating-cash-flow quarters: the three
cash-flow sections (operating, investing, financing), the FX
effect, and the reported net change in cash, reconciled against
each other quarter by quarter with the residual disclosed rather
than hidden.  On top of the sections it tracks what the operating
cash was spent on — capex, acquisitions, securities purchases,
buybacks, dividends, debt raised and repaid, stock issued — plus
free cash flow, allocation of operating cash flow, and capital
return against free cash flow, per quarter and trailing twelve
months against the prior twelve.

Every metric cell carries its XBRL tag, form, filed date and a
link to the SEC filing it came from; derived figures (free cash
flow, capital return, net debt issuance, reconciliation residual)
say so and state their formula.  Cash-flow concepts are reported
year-to-date in 10-Qs, so discrete quarters are differenced from
the YTD rows exactly as in Earnings Quality X-Ray.  A derived
figure whose inputs are missing is null, never estimated, and a
concept the filer does not tag stays missing and is listed in
``coverage`` with the tags tried.  Flags are questions with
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
    parse_instant_by_period,
    quarter_label,
)
from .edgar_facts import _rows_from_payload, pick_latest_tag
from .worker_http import WorkerHTTPError

__all__ = [
    "build_cash_flow_payload",
    "cash_flow_anatomy_cached",
    "cash_flow_anatomy_for_ticker",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
MIN_QUARTERS = 4
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

METRIC_LABELS = {
    "operating_cash_flow": "Operating cash flow (quarter)",
    "investing_cash_flow": "Investing cash flow (quarter)",
    "financing_cash_flow": "Financing cash flow (quarter)",
    "net_change_in_cash": "Reported net change in cash (quarter)",
    "fx_effect_on_cash": "FX effect on cash (quarter)",
    "capex": "Capital expenditure (quarter)",
    "acquisitions": "Acquisitions, net of cash acquired (quarter)",
    "securities_purchases": "Securities / investment purchases (quarter)",
    "securities_proceeds": "Securities sale & maturity proceeds (quarter)",
    "buybacks": "Share buybacks (quarter)",
    "dividends_paid": "Dividends paid (quarter)",
    "debt_proceeds": "Debt issuance proceeds (quarter)",
    "debt_repayments": "Debt repayments (quarter)",
    "stock_issuance_proceeds": "Common-stock issuance proceeds (quarter)",
    "share_based_compensation": "Stock-based compensation (quarter)",
    "depreciation_amortization": "Depreciation & amortization (quarter)",
    "net_income": "Net income (quarter)",
    "cash_and_equivalents": "Cash and equivalents (period end)",
    "short_term_investments": "Short-term investments (period end)",
}

# metric -> (candidate tags, kind).  Every flow concept is
# reported year-to-date in 10-Qs, so all of them get the
# YTD-difference treatment; the two balance items are instants.
# Payment tags are filed as positive amounts (cash out); section
# totals and proceeds carry their filed sign.
CONCEPTS = {
    "operating_cash_flow": (
        ["NetCashProvidedByUsedInOperatingActivities",
         "NetCashProvidedByUsedInOperatingActivities"
         "ContinuingOperations"], "flow_ytd"),
    "investing_cash_flow": (
        ["NetCashProvidedByUsedInInvestingActivities",
         "NetCashProvidedByUsedInInvestingActivities"
         "ContinuingOperations"], "flow_ytd"),
    "financing_cash_flow": (
        ["NetCashProvidedByUsedInFinancingActivities",
         "NetCashProvidedByUsedInFinancingActivities"
         "ContinuingOperations"], "flow_ytd"),
    "net_change_in_cash": (
        ["CashCashEquivalentsRestrictedCashAndRestrictedCash"
         "EquivalentsPeriodIncreaseDecreaseIncludingExchangeRateEffect",
         "CashAndCashEquivalentsPeriodIncreaseDecrease",
         "CashPeriodIncreaseDecrease"], "flow_ytd"),
    "fx_effect_on_cash": (
        ["EffectOfExchangeRateOnCashCashEquivalentsRestrictedCash"
         "AndRestrictedCashEquivalents",
         "EffectOfExchangeRateOnCashAndCashEquivalents",
         "EffectOfExchangeRateOnCash"], "flow_ytd"),
    "capex": (
        ["PaymentsToAcquirePropertyPlantAndEquipment",
         "PaymentsToAcquireProductiveAssets"], "flow_ytd"),
    "acquisitions": (
        ["PaymentsToAcquireBusinessesNetOfCashAcquired"], "flow_ytd"),
    "securities_purchases": (
        ["PaymentsToAcquireAvailableForSaleSecurities",
         "PaymentsToAcquireShortTermInvestments",
         "PaymentsToAcquireInvestments"], "flow_ytd"),
    "securities_proceeds": (
        ["ProceedsFromSaleOfAvailableForSaleSecurities",
         "ProceedsFromMaturitiesPrepaymentsAndCallsOf"
         "AvailableForSaleSecurities",
         "ProceedsFromSaleAndMaturityOfAvailableForSaleSecurities",
         "ProceedsFromSaleOfShortTermInvestments"], "flow_ytd"),
    # PaymentsToRepurchaseCommonStock is the tag Earnings Quality
    # X-Ray verified live; PaymentsForRepurchaseOfCommonStock is
    # the other spelling some filers use.  Recency decides.
    "buybacks": (
        ["PaymentsToRepurchaseCommonStock",
         "PaymentsForRepurchaseOfCommonStock"], "flow_ytd"),
    "dividends_paid": (
        ["PaymentsOfDividendsCommonStock",
         "PaymentsOfDividends"], "flow_ytd"),
    "debt_proceeds": (
        ["ProceedsFromIssuanceOfLongTermDebt",
         "ProceedsFromIssuanceOfSeniorLongTermDebt",
         "ProceedsFromDebtNetOfIssuanceCosts",
         "ProceedsFromIssuanceOfDebt"], "flow_ytd"),
    "debt_repayments": (
        ["RepaymentsOfLongTermDebt",
         "RepaymentsOfSeniorDebt",
         "RepaymentsOfDebt"], "flow_ytd"),
    "stock_issuance_proceeds": (
        ["ProceedsFromIssuanceOfCommonStock"], "flow_ytd"),
    "share_based_compensation": (
        ["ShareBasedCompensation",
         "AllocatedShareBasedCompensationExpense"], "flow_ytd"),
    "depreciation_amortization": (
        ["DepreciationDepletionAndAmortization",
         "DepreciationAmortizationAndAccretionNet",
         "Depreciation"], "flow_ytd"),
    "net_income": (["NetIncomeLoss", "ProfitLoss"], "flow_ytd"),
    "cash_and_equivalents": (
        ["CashAndCashEquivalentsAtCarryingValue"], "instant"),
    "short_term_investments": (
        ["ShortTermInvestments", "MarketableSecuritiesCurrent",
         "AvailableForSaleSecuritiesCurrent"], "instant"),
}

FLOW_METRICS = [m for m, (_t, kind) in CONCEPTS.items()
                if kind == "flow_ytd"]
ALLOCATION_USES = ("capex", "acquisitions", "buybacks",
                   "dividends_paid")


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


def _ttm_sum(quarters: list[dict], metric: str):
    """Sum a flow metric over exactly the quarters given; any
    missing quarter makes the trailing total null, never partial."""
    total = 0.0
    for q in quarters:
        cell = q["metrics"].get(metric)
        if not cell or cell["value"] is None:
            return None
        total += cell["value"]
    return round(total, 2) if quarters else None


def _capital_return(val: dict, tagged: set):
    """Buybacks + dividends paid, summing only the components the
    filer tags at all (a non-dividend-payer's return is its
    buybacks).  A tagged component missing for the period blocks
    the sum — null, never a partial total presented as whole."""
    parts, blocked = [], False
    for metric in ("buybacks", "dividends_paid"):
        if val.get(metric) is not None:
            parts.append(val[metric])
        elif metric in tagged:
            blocked = True
    if not parts or blocked:
        return None
    return round(sum(parts), 2)


def _reconciliation(val: dict) -> dict:
    """Operating + investing + financing (+ FX where reported)
    against the reported net change in cash.

    The three sections and the reported change are required; the
    FX line is not filed by every company, so where it is absent
    it is treated as zero and the basis says so — any real FX
    effect then sits inside the disclosed residual.
    """
    ocf = val.get("operating_cash_flow")
    inv = val.get("investing_cash_flow")
    fin = val.get("financing_cash_flow")
    reported = val.get("net_change_in_cash")
    fx = val.get("fx_effect_on_cash")
    out = {
        "computed_change": None,
        "reported_change": reported,
        "fx_reported": fx is not None,
        "fx_basis": (
            "FX effect as reported is included in the computed "
            "change." if fx is not None else
            "No FX-effect line is reported for this period; it is "
            "treated as zero, so any FX effect sits inside the "
            "residual."),
        "residual": None,
        "residual_pct_gross": None,
        "gross_flows": None,
        "status": "unavailable",
        "note": None,
    }
    missing = [label for label, v in (
        ("operating", ocf), ("investing", inv),
        ("financing", fin), ("reported net change", reported))
        if v is None]
    if missing:
        out["note"] = (
            "Reconciliation unavailable: no " +
            ", ".join(missing) +
            " cash-flow figure aligns to this quarter. Shown as "
            "missing, never estimated.")
        return out
    computed = round(ocf + inv + fin + (fx or 0), 2)
    gross = round(abs(ocf) + abs(inv) + abs(fin) + abs(fx or 0), 2)
    residual = round(reported - computed, 2)
    out.update({
        "computed_change": computed,
        "residual": residual,
        "gross_flows": gross,
        "residual_pct_gross": (
            round(abs(residual) / gross * 100, 3) if gross else None),
        "status": "reconciled" if residual == 0 else "residual",
        "note": (
            "Sections plus FX equal the reported net change "
            "exactly." if residual == 0 else
            "Residual is reported net change minus (operating + "
            "investing + financing + FX). A non-zero residual "
            "usually means a section total and the net-change "
            "line were tagged on different bases (for example "
            "restricted cash included in one and not the other) "
            "or a discontinued-operations split."),
    })
    return out


def _derived(val: dict, tagged: set) -> dict:
    ocf, capex = val.get("operating_cash_flow"), val.get("capex")
    fcf = (round(ocf - capex, 2)
           if ocf is not None and capex is not None else None)
    capital_return = _capital_return(val, tagged)
    debt_proceeds = val.get("debt_proceeds")
    debt_repayments = val.get("debt_repayments")
    sec_purchases = val.get("securities_purchases")
    sec_proceeds = val.get("securities_proceeds")
    return {
        "free_cash_flow": fcf,
        "free_cash_flow_basis":
            "Operating cash flow minus capital expenditure, both "
            "as filed for the same quarter.",
        "capital_return": capital_return,
        "capital_return_basis":
            "Buybacks plus dividends paid, summing only the "
            "components the filer tags; a tagged component "
            "missing for the period makes the total null.",
        "capital_return_pct_fcf": _pct_of_positive(
            capital_return, fcf),
        "capital_return_minus_fcf": (
            round(capital_return - fcf, 2)
            if capital_return is not None and fcf is not None
            else None),
        "allocation_pct_of_ocf": {
            metric: _pct_of_positive(val.get(metric), ocf)
            for metric in ALLOCATION_USES
        },
        "allocation_basis":
            "Each use as a percent of operating cash flow, shown "
            "only when operating cash flow is positive.",
        "net_debt_issuance": (
            round(debt_proceeds - debt_repayments, 2)
            if debt_proceeds is not None
            and debt_repayments is not None else None),
        "net_debt_issuance_basis":
            "Debt issuance proceeds minus debt repayments; both "
            "sides must be reported, so a filer tagging only one "
            "side shows null rather than a one-sided figure.",
        "securities_net_flow": (
            round(sec_proceeds - sec_purchases, 2)
            if sec_proceeds is not None
            and sec_purchases is not None else None),
        "securities_net_flow_basis":
            "Securities sale/maturity proceeds minus securities "
            "purchases; both sides must be reported. Positive is "
            "net liquidation, negative is net buying.",
        "sbc_pct_of_ocf": _pct_of_positive(
            val.get("share_based_compensation"), ocf),
        "reconciliation": _reconciliation(val),
    }


def _ttm_block(quarters: list[dict], tagged: set) -> dict:
    """Trailing totals over exactly the quarters given (4 for a
    TTM, fewer only when history runs out — then sums that need
    four quarters stay null because the caller passes what
    exists and ``quarters`` says how many)."""
    ttm = {m: _ttm_sum(quarters, m) for m in FLOW_METRICS}
    ttm["quarters"] = len(quarters)
    ttm["period_ends"] = [q["period_end"] for q in quarters]
    if len(quarters) < 4:
        # A partial window is not a trailing twelve months.
        for metric in FLOW_METRICS:
            ttm[metric] = None
    ocf, capex = ttm["operating_cash_flow"], ttm["capex"]
    fcf = (round(ocf - capex, 2)
           if ocf is not None and capex is not None else None)
    # Capital return TTM: component TTMs with the same
    # tagged-component rule as the quarterly figure.
    capital_return = _capital_return(ttm, tagged)
    ttm["free_cash_flow"] = fcf
    ttm["capital_return"] = capital_return
    ttm["capital_return_pct_fcf"] = _pct_of_positive(
        capital_return, fcf)
    ttm["capital_return_minus_fcf"] = (
        round(capital_return - fcf, 2)
        if capital_return is not None and fcf is not None else None)
    ttm["allocation_pct_of_ocf"] = {
        metric: _pct_of_positive(ttm.get(metric), ocf)
        for metric in ALLOCATION_USES
    }
    ttm["net_debt_issuance"] = (
        round(ttm["debt_proceeds"] - ttm["debt_repayments"], 2)
        if ttm["debt_proceeds"] is not None
        and ttm["debt_repayments"] is not None else None)
    ttm["securities_net_flow"] = (
        round(ttm["securities_proceeds"]
              - ttm["securities_purchases"], 2)
        if ttm["securities_proceeds"] is not None
        and ttm["securities_purchases"] is not None else None)
    ttm["sbc_pct_of_ocf"] = _pct_of_positive(
        ttm["share_based_compensation"], ocf)
    ttm["reconciliation"] = _reconciliation(ttm)
    return ttm


def _sources_uses(ttm: dict) -> dict:
    ocf = ttm.get("operating_cash_flow")
    sources = [
        ("operating_cash_flow", "Operating cash flow"),
        ("debt_proceeds", "Debt issuance proceeds"),
        ("stock_issuance_proceeds", "Stock issuance proceeds"),
        ("securities_proceeds", "Securities proceeds / maturities"),
    ]
    uses = [
        ("capex", "Capital expenditure"),
        ("acquisitions", "Acquisitions (net of cash acquired)"),
        ("securities_purchases", "Securities purchases"),
        ("buybacks", "Share buybacks"),
        ("dividends_paid", "Dividends paid"),
        ("debt_repayments", "Debt repayments"),
    ]

    def rows(pairs):
        return [{
            "key": key, "label": label, "value": ttm.get(key),
            "pct_of_ocf": _pct_of_positive(ttm.get(key), ocf),
        } for key, label in pairs]

    return {
        "basis": (
            "Trailing-twelve-month filed amounts. Percents are of "
            "trailing operating cash flow and are shown only when "
            "it is positive. A missing row means the filer does "
            "not tag that concept comparably — it is not zero."),
        "sources": rows(sources),
        "uses": rows(uses),
    }


def _build_flags(summary: dict, quarters: list[dict]) -> list[dict]:
    """Deterministic questions with disclosed thresholds."""
    flags = []
    ttm = summary.get("ttm") or {}
    ocf = ttm.get("operating_cash_flow")
    fcf = ttm.get("free_cash_flow")
    capital_return = ttm.get("capital_return")

    def add(code, title, evidence, question):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question})

    if ocf is not None and ocf < 0:
        add("ocf_negative_ttm",
            "Operating cash flow is negative over twelve months",
            f"Trailing operating cash flow is {_fmt_money(ocf)}.",
            "What is funding the business while operations consume "
            "cash — the balance sheet, debt, or equity — and how "
            "long can that run?")
    if (fcf is not None and fcf < 0
            and capital_return is not None and capital_return > 0):
        add("fcf_negative_capital_return",
            "Free cash flow is negative while cash is returned",
            f"Trailing free cash flow is {_fmt_money(fcf)} while "
            f"buybacks plus dividends paid {_fmt_money(capital_return)}.",
            "Where did the returned cash come from if the business "
            "did not generate it after capex — reserves, asset "
            "sales, or borrowing?")
    if (fcf is not None and fcf > 0
            and capital_return is not None
            and capital_return > fcf):
        add("capital_return_exceeds_fcf",
            "Capital return exceeds free cash flow",
            f"Buybacks plus dividends of "
            f"{_fmt_money(capital_return)} against trailing free "
            f"cash flow of {_fmt_money(fcf)} "
            f"({ttm.get('capital_return_pct_fcf')}%).",
            "Is the excess a deliberate draw on a cash pile, or is "
            "the payout running ahead of what the business "
            "generates?")
    acquisitions = ttm.get("acquisitions")
    if (acquisitions is not None and ocf is not None
            and acquisitions > ocf):
        add("acquisitions_exceed_ocf",
            "Acquisitions cost more than operating cash flow",
            f"Trailing acquisitions (net of cash acquired) are "
            f"{_fmt_money(acquisitions)} against operating cash "
            f"flow of {_fmt_money(ocf)}.",
            "How was the deal funded — debt, stock, or reserves — "
            "and what does the acquired cash flow have to deliver "
            "to justify it?")
    net_debt_issuance = ttm.get("net_debt_issuance")
    if (net_debt_issuance is not None and net_debt_issuance > 0
            and capital_return is not None and fcf is not None
            and capital_return > fcf):
        add("debt_funded_returns",
            "Net borrowing alongside returns above free cash flow",
            f"Net debt issuance is {_fmt_money(net_debt_issuance)} "
            f"while capital return of {_fmt_money(capital_return)} "
            f"exceeds free cash flow of {_fmt_money(fcf)}.",
            "Is borrowing effectively funding buybacks or "
            "dividends, and what happens to the payout when the "
            "debt matures or reprices?")
    capex = ttm.get("capex")
    if capex is not None and ocf is not None and capex > ocf:
        add("capex_exceeds_ocf",
            "Capital expenditure exceeds operating cash flow",
            f"Trailing capex is {_fmt_money(capex)} against "
            f"operating cash flow of {_fmt_money(ocf)}.",
            "Is this a build-out with a dated payoff (capacity, "
            "data centres, plant), and what funds the gap until "
            "it arrives?")
    worst = None
    for q in quarters[:4]:
        recon = (q.get("derived") or {}).get("reconciliation") or {}
        pct = recon.get("residual_pct_gross")
        if pct is not None and (worst is None or pct > worst[1]):
            worst = (q, pct, recon)
    if worst is not None and worst[1] > 1:
        q, pct, recon = worst
        add("reconciliation_residual_large",
            "Cash-flow sections do not reconcile to the reported "
            "change in cash",
            f"In the quarter ended {q['period_end']} the residual "
            f"is {_fmt_money(recon.get('residual'))}, {pct:.2f}% of "
            "gross section flows (threshold 1%).",
            "Are the section totals and the net-change line tagged "
            "on different bases — restricted cash, discontinued "
            "operations — or is a line missing from the tags used "
            "here? The filing's cash-flow statement settles it.")
    sbc_pct = ttm.get("sbc_pct_of_ocf")
    if sbc_pct is not None and sbc_pct > 25:
        add("sbc_high_share_ocf",
            "Stock-based compensation is over a quarter of "
            "operating cash flow",
            f"Trailing stock-based compensation is "
            f"{_fmt_money(ttm.get('share_based_compensation'))}, "
            f"{sbc_pct:.1f}% of operating cash flow "
            "(threshold 25%).",
            "Operating cash flow adds SBC back, so how much of the "
            "cash generation survives the dilution — and what do "
            "buybacks spend offsetting it?")
    return flags


def build_cash_flow_payload(ticker: str, company_name: str, cik: int,
                            extras: dict,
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
    tagged = set(series)

    anchor_rows = series.get("operating_cash_flow", (None, []))[1]
    period_ends = []
    for row in anchor_rows:
        pe = row.get("period_end")
        if pe and pe not in period_ends:
            period_ends.append(pe)
        if len(period_ends) >= QUARTERS_SHOWN:
            break

    by_period = {
        metric: {r["period_end"]: r for r in rows if r.get("period_end")}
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
            "derived": _derived(val, tagged),
            "_val": val,
        })

    # Cash-balance change against the next older anchored
    # quarter, only where the two period ends are one fiscal
    # quarter apart; the gap to the reported net change is
    # disclosed (restricted-cash basis differences live there).
    for i, q in enumerate(quarters):
        balance_change = gap = None
        note = None
        older = quarters[i + 1] if i + 1 < len(quarters) else None
        cash_now = q["_val"]["cash_and_equivalents"]
        cash_prev = older["_val"]["cash_and_equivalents"] if older else None
        if older is None:
            note = ("No older anchored quarter is shown, so the "
                    "cash-balance change cannot be computed.")
        elif cash_now is None or cash_prev is None:
            note = ("Cash and equivalents are not reported at both "
                    "period ends, so the balance change is "
                    "unavailable.")
        else:
            try:
                span = (date.fromisoformat(q["period_end"])
                        - date.fromisoformat(older["period_end"])).days
            except ValueError:
                span = None
            if span is None or not (60 <= span <= 120):
                note = ("The next older anchored quarter is not one "
                        "fiscal quarter earlier, so a balance "
                        "change would span the wrong period.")
            else:
                balance_change = round(cash_now - cash_prev, 2)
                reported = q["_val"]["net_change_in_cash"]
                if reported is not None:
                    gap = round(balance_change - reported, 2)
        q["derived"]["cash_balance_change"] = balance_change
        q["derived"]["cash_balance_gap_vs_reported"] = gap
        q["derived"]["cash_balance_basis"] = (
            "Cash and equivalents at this period end minus the "
            "prior anchored quarter's. The reported net-change "
            "line often includes restricted cash, which the "
            "balance-sheet cash line excludes — that basis "
            "difference is the usual source of a gap."
            if balance_change is not None else note)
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
            "anchor_metric": "operating_cash_flow",
        },
        "quarters": quarters,
        "coverage": {"available": coverage_available,
                     "missing": coverage_missing},
        "limitations": [
            "Cash-flow facts are SEC XBRL facts reported "
            "year-to-date in 10-Qs and differenced into discrete "
            "quarters (derived cells are marked with their "
            "derivation); cash and short-term investments are "
            "instant facts at each fiscal period end.",
            "Payment concepts (capex, buybacks, dividends, debt "
            "repayments) are filed as positive amounts; section "
            "totals carry their filed sign. Free cash flow is "
            "operating cash flow minus capex as filed — it does "
            "not subtract finance-lease principal or other "
            "investing lines.",
            "The reconciliation compares operating + investing + "
            "financing + FX (FX treated as zero where no FX line "
            "is reported, and the payload says so) with the "
            "reported net change in cash. A residual is disclosed, "
            "never plugged; restricted-cash and discontinued-"
            "operations basis differences are the usual cause.",
            "Capital return sums only the components the filer "
            "tags (buybacks, dividends paid); a tagged component "
            "missing for a period makes the total null. Net debt "
            "issuance and securities net flow require both sides "
            "to be reported.",
            "Allocation percents are shares of operating cash "
            "flow and are shown only when it is positive; a "
            "negative-OCF period has no meaningful allocation "
            "share and shows none.",
            "One tag per concept is used — the candidate whose "
            "rows reach the most recent quarter. Filers that split "
            "a concept across tags (for example several debt "
            "issuance lines) will show only the picked tag's "
            "amount; the coverage section names the tag used.",
            "Foreign private issuers filing 20-F/40-F with 6-K "
            "results have no quarterly 10-Q XBRL facts, so the "
            "Anatomy is unavailable for them rather than "
            "approximated from annual data.",
            "Flags are deterministic questions with disclosed "
            "thresholds. There is no cash-flow score and no "
            "recommendation; a flag can have a benign explanation "
            "in the filing itself.",
        ],
        "source": {
            "description": (
                "SEC EDGAR XBRL company-concept facts; every "
                "metric cell links to the filing (accession) it "
                "was taken from and names the XBRL tag used."),
        },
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
    latest_q = quarters[0]
    latest_val = {m: (latest_q["metrics"][m]["value"]
                      if latest_q["metrics"].get(m) else None)
                  for m in METRIC_LABELS}
    latest = {
        "as_of": latest_q["period_end"],
        "label": latest_q["label"],
        "cash_and_equivalents": latest_val["cash_and_equivalents"],
        "short_term_investments":
            latest_val["short_term_investments"],
        "liquid_assets": (
            round(latest_val["cash_and_equivalents"]
                  + (latest_val["short_term_investments"] or 0), 2)
            if latest_val["cash_and_equivalents"] is not None
            else None),
        "liquid_basis": (
            "Cash plus short-term investments as filed."
            if latest_val["short_term_investments"] is not None else
            "Cash only — no short-term investments row aligns to "
            "this period end."),
        "reconciliation": latest_q["derived"]["reconciliation"],
    }
    summary = {
        "latest": latest,
        "ttm": ttm,
        "prior_ttm": prior_ttm,
        "sources_uses": _sources_uses(ttm),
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
    if kind == "flow_ytd":
        payload = next(p for t, _r, p in gathered if t == tag)
        rows = merge_flow_rows(
            rows, derive_discrete_ytd_by_start(payload, metric))
    return metric, {"tag": tag, "rows": rows}


async def cash_flow_anatomy_for_ticker(ticker: str) -> dict:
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

        return build_cash_flow_payload(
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
            normalized, "cash_flow_anatomy_error",
            "Cash Flow Anatomy could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_cash_flow_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def cash_flow_anatomy_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Balance Sheet)."""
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
            cash_flow_anatomy_for_ticker(normalized))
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

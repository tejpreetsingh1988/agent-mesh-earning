"""Earnings Quality X-Ray — is reported profit turning into cash?

Deterministic, SEC-XBRL-only view of the last 12 fiscal quarters:
net income against operating cash flow and free cash flow, the
accrual gap between them, stock-based compensation intensity,
capex intensity, capital return (buybacks + dividends paid)
against free cash flow, balance-sheet net debt, and share-count
dilution.  Every metric row carries its XBRL tag, form, filed
date and a link to the SEC filing it came from; derived rows
(free cash flow, Q4/YTD differences, total debt, capital return)
say so and carry their derivation.

Ratios are computed only from facts aligned to the same fiscal
period end, and only when the denominator supports them (cash
conversion is undefined when net income is zero or negative —
the payload returns null, never a misleading multiple).  Flags
are questions with disclosed thresholds, not a score and not a
verdict.  Metrics a filer does not tag (banks and insurers often
have no capex or gross-profit concept, foreign 20-F/40-F filers
have no quarterly 10-Q facts) stay missing and are listed in
``coverage`` with the tags that were tried — never estimated.
"""
from __future__ import annotations

import asyncio
import re
import time
from datetime import date, datetime, timezone

from .async_tools import (
    _fetch_companyfacts,
    _fetch_concept,
    async_get_company_facts,
    async_get_quarterly_facts,
)
from .edgar_facts import _rows_from_payload, pick_latest_tag
from .worker_http import WorkerHTTPError

__all__ = [
    "build_quality_payload",
    "earnings_quality_cached",
    "earnings_quality_for_ticker",
    "derive_discrete_ytd_by_start",
    "merge_flow_rows",
    "parse_instant_by_period",
    "resolve_total_debt",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
FACTS_LIMIT = 16
MIN_QUARTERS = 4
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32
# A balance-sheet tag whose latest row is older than this relative
# to the newest anchored quarter is treated as retired, not current
# (the same recency lesson as edgar_facts.pick_latest_tag).
BALANCE_RECENCY_DAYS = 400

SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

METRIC_LABELS = {
    "revenue": "Revenue",
    "gross_profit": "Gross profit",
    "net_income": "Net income",
    "operating_cash_flow": "Operating cash flow",
    "capex": "Capital expenditure",
    "free_cash_flow": "Free cash flow (derived)",
    "share_based_compensation": "Stock-based compensation",
    "buybacks": "Share buybacks",
    "dividends_paid": "Dividends paid",
    "cash_and_equivalents": "Cash and equivalents",
    "short_term_investments": "Short-term investments",
    "total_assets": "Total assets",
    "total_debt": "Total debt",
}

# Display metric -> key in the async_get_quarterly_facts result.
QUARTERLY_KEYS = {
    "revenue": "total_revenue",
    "net_income": "net_income",
}

# Extra concepts fetched directly: metric -> (tags, kind).
# Cash / short-term investments are re-fetched here (instead of
# reusing the quarterly-facts entries) because the shared instant
# parser dedupes by (fy, fp), which drops the current balance when
# a filing carries the prior year-end comparative under the same
# fy/fp — verified live on MSFT Assets/cash, Dec 26, 2026 (latest
# row came back Jun 2026 instead of Sep 2026).  This module's
# instant parser dedupes by period end, latest filed wins.
EXTRA_CONCEPTS = {
    # Cash-flow concepts are resolved here rather than reused from
    # quarterly facts: the shared YTD derivation keys rows by
    # (fy, fp), but a filing's prior-year comparative YTD row
    # carries the same fy/fp as the current-year row, so current
    # Q2/Q3 discrete quarters are lost (verified live on NVDA
    # OCF/buybacks, Dec 26, 2026).  derive_discrete_ytd_by_start
    # below groups by fiscal-year start date instead.  Capex also
    # needs the productive-assets tag: NVDA retired
    # PaymentsToAcquirePropertyPlantAndEquipment in 2020.
    "operating_cash_flow": (
        ["NetCashProvidedByUsedInOperatingActivities",
         "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
        "flow"),
    "capex": (
        ["PaymentsToAcquirePropertyPlantAndEquipment",
         "PaymentsToAcquireProductiveAssets"], "flow"),
    "buybacks": (
        ["PaymentsToRepurchaseCommonStock",
         "PaymentsForRepurchaseOfCommonStock"], "flow"),
    "share_based_compensation": (
        ["ShareBasedCompensation", "AllocatedShareBasedCompensationExpense"],
        "flow"),
    "gross_profit": (["GrossProfit"], "flow"),
    "dividends_paid": (
        ["PaymentsOfDividendsCommonStock", "PaymentsOfDividends"], "flow"),
    "cash_and_equivalents": (
        ["CashAndCashEquivalentsAtCarryingValue"], "instant"),
    "short_term_investments": (
        ["ShortTermInvestments", "MarketableSecuritiesCurrent",
         "AvailableForSaleSecuritiesCurrent"], "instant"),
    "total_assets": (["Assets"], "instant"),
    "_lt_debt_noncurrent": (["LongTermDebtNoncurrent"], "instant"),
    "_lt_debt_total": (["LongTermDebt"], "instant"),
    "_current_debt": (["LongTermDebtCurrent", "DebtCurrent"], "instant"),
}


def quarter_label(period_end: str) -> str:
    try:
        d = date.fromisoformat(period_end)
    except (TypeError, ValueError):
        return period_end or ""
    return f"{SHORT_MONTHS[d.month - 1]} {d.year}"


def parse_instant_by_period(payload: dict, metric: str) -> list[dict]:
    """Balance-sheet rows deduped by period end, latest filed wins.

    Unlike edgar_facts.parse_instant_rows (fy/fp dedupe, built for
    cover-page share counts), a balance sheet carries the current
    balance and the prior year-end comparative in the same filing
    under the same fy/fp — period-end dedupe keeps both, and the
    latest-filed copy of each period wins restatements.
    """
    out = []
    for unit, rows in ((payload or {}).get("units") or {}).items():
        if unit != "USD":
            continue
        for row in rows:
            if row.get("form") not in ("10-Q", "10-K"):
                continue
            if row.get("start") or not row.get("end") or row.get("val") is None:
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


def derive_discrete_ytd_by_start(payload: dict, metric: str) -> list[dict]:
    """Discrete quarters from YTD cash-flow rows, grouped by the
    fiscal-year start date the YTD rows share.

    The shared edgar_facts derivation keys by (fy, fp); a 10-Q's
    prior-year comparative YTD row carries the same fy/fp as the
    current-year row, so one of the two is dropped and current
    Q2/Q3 quarters go missing (NVDA, verified Dec 26, 2026).
    Grouping by start date keeps both years apart.  Negative
    differences are kept: a discrete quarter of negative operating
    cash flow is real (banks especially), not an artifact to hide.
    Latest-filed row wins per (start, end) for restatements.
    """
    by_span: dict[tuple, dict] = {}
    for unit, rows in ((payload or {}).get("units") or {}).items():
        if unit != "USD":
            continue
        for row in rows:
            if row.get("form") != "10-Q" or row.get("fp") not in ("Q1", "Q2", "Q3"):
                continue
            start, end = row.get("start"), row.get("end")
            if not start or not end or row.get("val") is None:
                continue
            key = (start, end)
            prev = by_span.get(key)
            if prev is None or (row.get("filed") or "") > (prev.get("filed") or ""):
                by_span[key] = row
    by_start: dict[str, list[dict]] = {}
    for (start, _end), row in by_span.items():
        by_start.setdefault(start, []).append(row)
    out = []
    for start, rows in by_start.items():
        rows.sort(key=lambda r: r["end"])
        for prev, cur in zip(rows, rows[1:]):
            try:
                gap = (date.fromisoformat(cur["end"])
                       - date.fromisoformat(prev["end"])).days
                value = float(cur["val"]) - float(prev["val"])
            except (TypeError, ValueError):
                continue
            if not (60 <= gap <= 120):
                continue
            out.append({
                "metric": metric, "value": value, "unit": "USD",
                "period_end": cur["end"], "period_start": prev["end"],
                "duration_days": gap, "form": "10-Q",
                "filed": cur.get("filed"), "accession": cur.get("accn"),
                "derived": True,
                "derivation": f"YTD {cur['val']} minus YTD {prev['val']}",
            })
    out.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return out


def merge_flow_rows(rows: list[dict], ytd_rows: list[dict]) -> list[dict]:
    """Discrete quarterly rows plus YTD-difference fill, parsed wins."""
    merged = list(rows or [])
    have = {r["period_end"] for r in merged}
    for row in ytd_rows or []:
        if row["period_end"] not in have:
            merged.append(row)
            have.add(row["period_end"])
    merged.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return merged


def _is_current(rows: list[dict], anchor_latest: str | None) -> bool:
    if not rows or not anchor_latest:
        return bool(rows)
    try:
        latest = date.fromisoformat(rows[0]["period_end"])
        anchor = date.fromisoformat(anchor_latest)
    except (TypeError, ValueError, KeyError):
        return bool(rows)
    return (anchor - latest).days <= BALANCE_RECENCY_DAYS


def resolve_total_debt(noncurrent: list[dict], current: list[dict],
                       total: list[dict], anchor_latest: str | None):
    """(tag_label, rows, basis) for total debt, or (None, [], basis).

    Prefer LongTermDebtNoncurrent + LongTermDebtCurrent where both
    are filed for the same period end.  LongTermDebt as filed is
    the fallback and is never added to the current portion (for
    many filers it already includes it — adding would double
    count).  A retired tag (latest row far behind the anchored
    quarters) is not presented as current debt.
    """
    if _is_current(noncurrent, anchor_latest):
        current_by_period = {r["period_end"]: r for r in current or []}
        rows = []
        for r in noncurrent:
            c = current_by_period.get(r["period_end"])
            if c is not None:
                rows.append({
                    **r,
                    "value": float(r["value"]) + float(c["value"]),
                    "derived": True,
                    "derivation": (
                        f"Long-term debt (noncurrent) {r['value']} + "
                        f"current portion {c['value']}"),
                })
            else:
                rows.append({
                    **r,
                    "derived": True,
                    "derivation": (
                        "Long-term debt (noncurrent) only — no current-"
                        "portion row filed for this period end"),
                })
        return ("LongTermDebtNoncurrent + LongTermDebtCurrent", rows,
                "Noncurrent long-term debt plus the current portion "
                "where filed for the same period end.")
    if _is_current(total, anchor_latest):
        return ("LongTermDebt", list(total),
                "LongTermDebt as filed (for many filers this already "
                "includes the current portion, so nothing is added).")
    return (None, [],
            "No current LongTermDebtNoncurrent or LongTermDebt rows "
            "were found for this filer.")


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


def _multiple(numerator, denominator):
    """Ratio only when the denominator is positive — a conversion
    multiple against zero/negative earnings misleads, so null."""
    n, d = _num(numerator), _num(denominator)
    if n is None or d is None or d <= 0:
        return None
    return round(n / d, 3)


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
    return {
        "value": _num(row.get("value")),
        "tag": tag,
        "form": row.get("form"),
        "filed": row.get("filed"),
        "accession": row.get("accession"),
        "source_url": _source_url(cik, row.get("accession")),
        "derived": bool(row.get("derived")),
        "derivation": row.get("derivation") or "",
    }


def _ttm_sum(quarters: list[dict], metric: str):
    """Sum a metric over exactly the given quarters; null unless
    every quarter carries it (a 3-quarter 'TTM' is never shown)."""
    if len(quarters) != 4:
        return None
    values = []
    for q in quarters:
        cell = q["metrics"].get(metric)
        if not cell or cell["value"] is None:
            return None
        values.append(cell["value"])
    return round(sum(values), 2)


def _build_flags(summary: dict) -> list[dict]:
    flags = []
    ttm = summary.get("ttm") or {}
    ratios = summary.get("ratios") or {}
    balance = summary.get("balance") or {}
    shares = summary.get("shares") or {}
    counts = summary.get("counts") or {}

    ni, ocf, fcf = ttm.get("net_income"), ttm.get("operating_cash_flow"), ttm.get("free_cash_flow")
    if ni is not None and ocf is not None and ni > 0 and ocf < ni:
        flags.append({
            "id": "ttm_ocf_below_net_income",
            "title": "Trailing profit has not fully turned into operating cash",
            "detail": (f"Trailing four quarters: net income {_fmt_money(ni)} vs "
                       f"operating cash flow {_fmt_money(ocf)} "
                       f"(cash conversion {ratios.get('cash_conversion_ocf_ttm')}x). "
                       "Flag threshold: TTM operating cash flow below TTM net income."),
            "question": "What is sitting in receivables, inventory, or other "
                        "working capital instead of arriving as cash — and is "
                        "it timing or a change in the business?"
                        + (" Note: free cash flow is not computable for this "
                           "filer (no capex concept), which is typical of "
                           "banks/insurers whose operating cash flow swings "
                           "with balance-sheet flows."
                           if fcf is None else ""),
        })
    accrual_pct = ratios.get("accrual_ratio_assets_latest_pct")
    if accrual_pct is not None and accrual_pct > 5:
        flags.append({
            "id": "accrual_gap_vs_assets",
            "title": "Latest accrual gap is large against the balance sheet",
            "detail": (f"Latest quarter net income minus operating cash flow "
                       f"equals {accrual_pct:.1f}% of total assets. "
                       "Flag threshold: above 5%."),
            "question": "Which non-cash items drive the gap this quarter, "
                        "and do they reverse in later quarters?",
        })
    sbc_pct = ratios.get("sbc_pct_revenue_ttm")
    if sbc_pct is not None and sbc_pct > 10:
        flags.append({
            "id": "sbc_intensity",
            "title": "Stock-based compensation is a large share of revenue",
            "detail": (f"Trailing stock-based compensation is {sbc_pct:.1f}% of "
                       f"revenue ({_fmt_money(ttm.get('share_based_compensation'))}). "
                       "Flag threshold: above 10% of TTM revenue. SBC is a real "
                       "cost paid in shares even though it is non-cash."),
            "question": "How much of the buyback is merely offsetting SBC "
                        "dilution rather than shrinking the share count?",
        })
    capex_ocf = ratios.get("capex_pct_ocf_ttm")
    if capex_ocf is not None and capex_ocf > 50:
        flags.append({
            "id": "capex_intensity",
            "title": "Capex consumes over half of operating cash flow",
            "detail": (f"Trailing capex {_fmt_money(ttm.get('capex'))} is "
                       f"{capex_ocf:.1f}% of operating cash flow. "
                       "Flag threshold: above 50%."),
            "question": "Is this growth capex with a visible return, or "
                        "maintenance spending the business cannot defer?",
        })
    payout = ratios.get("capital_return_pct_fcf_ttm")
    if payout is not None and payout > 100:
        flags.append({
            "id": "capital_return_over_fcf",
            "title": "Buybacks plus dividends exceed free cash flow",
            "detail": (f"Trailing capital return {_fmt_money(ttm.get('capital_return'))} "
                       f"is {payout:.1f}% of free cash flow {_fmt_money(fcf)}. "
                       "Flag threshold: above 100% of TTM FCF."),
            "question": "What funds the difference — cash on hand, new debt, "
                        "or asset sales — and how long can that continue?",
        })
    elif fcf is not None and fcf <= 0 and (ttm.get("capital_return") or 0) > 0:
        flags.append({
            "id": "capital_return_without_fcf",
            "title": "Capital is being returned while free cash flow is not positive",
            "detail": (f"Trailing free cash flow is {_fmt_money(fcf)} while "
                       f"buybacks plus dividends total "
                       f"{_fmt_money(ttm.get('capital_return'))}."),
            "question": "What funds the payout while FCF is negative, and "
                        "what would make FCF cover it again?",
        })
    leverage = balance.get("net_debt_to_ttm_ocf")
    if leverage is not None and leverage > 3:
        flags.append({
            "id": "net_debt_leverage",
            "title": "Net debt is over 3x trailing operating cash flow",
            "detail": (f"Net debt {_fmt_money(balance.get('net_debt'))} as of "
                       f"{balance.get('as_of')} is {leverage:.1f}x trailing "
                       "operating cash flow. Flag threshold: above 3x."),
            "question": "When does the debt mature, at what rates, and what "
                        "happens to cash conversion if refinancing costs rise?",
        })
    change = shares.get("change_pct")
    if change is not None and change > 1 and (ttm.get("buybacks") or 0) > 0:
        flags.append({
            "id": "dilution_despite_buybacks",
            "title": "Share count is rising despite buybacks",
            "detail": (f"Shares outstanding rose {change:.1f}% year over year "
                       f"while trailing buybacks were {_fmt_money(ttm.get('buybacks'))}. "
                       "Flag threshold: share count up more than 1% with buybacks present."),
            "question": "How much new stock is being issued (SBC, acquisitions, "
                        "conversions) relative to what buybacks retire?",
        })
    if (counts.get("quarters_fcf_negative") or 0) >= 2:
        flags.append({
            "id": "repeated_negative_fcf",
            "title": "Free cash flow was negative in multiple shown quarters",
            "detail": (f"FCF was negative in {counts['quarters_fcf_negative']} of "
                       f"{counts.get('quarters_compared')} compared quarters. "
                       "Flag threshold: 2 or more negative-FCF quarters."),
            "question": "Are the negative quarters seasonal, investment-led, "
                        "or a sign the core business is not self-funding?",
        })
    return flags


def build_quality_payload(ticker: str, company_name: str, cik: int,
                          quarterly: dict, extras: dict,
                          today: date | None = None) -> dict:
    """Assemble the X-Ray payload from fetched XBRL facts.

    ``quarterly`` is the async_get_quarterly_facts result;
    ``extras`` maps metric -> {"tag", "rows"} (or None) for the
    EXTRA_CONCEPTS metrics plus a resolved "total_debt" entry that
    may carry a "basis" string.  Pure: no fetching here.
    """
    today = today or datetime.now(timezone.utc).date()
    quarterly = quarterly or {}
    extras = extras or {}

    # metric -> (tag, rows newest first)
    series: dict[str, tuple] = {}
    for metric, key in QUARTERLY_KEYS.items():
        entry = quarterly.get(key)
        if entry and entry.get("rows"):
            series[metric] = (entry.get("tag"), entry["rows"])
    for metric in ("operating_cash_flow", "capex", "buybacks",
                   "share_based_compensation", "gross_profit",
                   "dividends_paid", "cash_and_equivalents",
                   "short_term_investments", "total_assets", "total_debt"):
        entry = extras.get(metric)
        if entry and entry.get("rows"):
            series[metric] = (entry.get("tag"), entry["rows"])

    # Anchor quarters on net income (revenue if NI is untagged).
    anchor_metric = "net_income" if "net_income" in series else "revenue"
    anchor_rows = series.get(anchor_metric, (None, []))[1]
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
        # Free cash flow is derived here from the aligned OCF and
        # capex cells, so it can never disagree with the numbers
        # shown beside it.
        ocf_cell, capex_cell = metrics["operating_cash_flow"], metrics["capex"]
        if (ocf_cell and capex_cell and ocf_cell["value"] is not None
                and capex_cell["value"] is not None):
            metrics["free_cash_flow"] = {
                "value": round(ocf_cell["value"] - capex_cell["value"], 2),
                "tag": "derived (operating cash flow - capex)",
                "form": ocf_cell["form"], "filed": ocf_cell["filed"],
                "accession": ocf_cell["accession"],
                "source_url": ocf_cell["source_url"],
                "derived": True,
                "derivation": (f"Operating cash flow {ocf_cell['value']} "
                               f"minus capex {capex_cell['value']}"),
            }
        val = {m: (metrics[m]["value"] if metrics[m] else None)
               for m in METRIC_LABELS}
        buybacks, dividends = val["buybacks"], val["dividends_paid"]
        # Capital return needs both components, unless the filer
        # never tags one of them at all (e.g. no dividend program):
        # a one-component sum presented as the total would understate.
        capital_return = None
        if buybacks is not None and dividends is not None:
            capital_return = round(buybacks + dividends, 2)
        elif buybacks is not None and "dividends_paid" not in series:
            capital_return = round(buybacks, 2)
        elif dividends is not None and "buybacks" not in series:
            capital_return = round(dividends, 2)
        accrual_gap = None
        if val["net_income"] is not None and val["operating_cash_flow"] is not None:
            accrual_gap = round(val["net_income"] - val["operating_cash_flow"], 2)
        ratios = {
            "net_margin_pct": _pct(val["net_income"], val["revenue"]),
            "gross_margin_pct": _pct(val["gross_profit"], val["revenue"]),
            "ocf_margin_pct": _pct(val["operating_cash_flow"], val["revenue"]),
            "fcf_margin_pct": _pct(val["free_cash_flow"], val["revenue"]),
            "cash_conversion_ocf": _multiple(
                val["operating_cash_flow"], val["net_income"]),
            "fcf_conversion": _multiple(val["free_cash_flow"], val["net_income"]),
            "accrual_gap": accrual_gap,
            "accrual_ratio_assets_pct": _pct(accrual_gap, val["total_assets"]),
            "sbc_pct_revenue": _pct(val["share_based_compensation"], val["revenue"]),
            "capex_pct_revenue": _pct(val["capex"], val["revenue"]),
            "capital_return": capital_return,
            "capital_return_pct_fcf": (
                _pct(capital_return, val["free_cash_flow"])
                if (val["free_cash_flow"] or 0) > 0 else None),
        }
        quarters.append({
            "period_end": pe,
            "label": quarter_label(pe),
            "metrics": metrics,
            "ratios": ratios,
        })

    coverage_available, coverage_missing = [], []
    for metric, label in METRIC_LABELS.items():
        aligned = any(q["metrics"].get(metric) for q in quarters)
        if aligned:
            tag = series.get(metric, (None, []))[0]
            if metric == "free_cash_flow":
                tag = "derived (operating cash flow - capex)"
            coverage_available.append(
                {"metric": metric, "label": label, "tag": tag})
        else:
            tags = []
            if metric in EXTRA_CONCEPTS:
                tags = EXTRA_CONCEPTS[metric][0]
            elif metric == "total_debt":
                tags = ["LongTermDebtNoncurrent", "LongTermDebtCurrent",
                        "LongTermDebt"]
            elif metric == "free_cash_flow":
                tags = ["derived (operating cash flow - capex)"]
            note = ("No quarterly XBRL rows found under the tags tried; "
                    "shown as missing, never estimated.")
            if metric in series:
                note = ("Rows exist under the tag tried but none align "
                        "to the shown fiscal quarters (retired tag or "
                        "different period ends); shown as missing, "
                        "never estimated.")
            coverage_missing.append({
                "metric": metric, "label": label, "tags_tried": tags,
                "note": note,
            })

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
            "anchor_metric": anchor_metric,
        },
        "quarters": quarters,
        "coverage": {"available": coverage_available,
                     "missing": coverage_missing},
        "limitations": [
            "Quarterly facts come from SEC XBRL company-concept data "
            "(10-Q discrete quarters, Q4 derived as fiscal year minus "
            "nine months, cash-flow YTD figures differenced into "
            "discrete quarters). Derived rows are marked and carry "
            "their derivation.",
            "Ratios use only facts aligned to the same fiscal period "
            "end. Cash conversion is shown only when net income is "
            "positive; against zero or negative earnings it is null, "
            "not a multiple.",
            "Free cash flow is operating cash flow minus capex "
            "(PaymentsToAcquirePropertyPlantAndEquipment). It does "
            "not subtract other investing outflows, leases, or "
            "acquisitions.",
            "Banks, insurers and some financials do not tag capex, "
            "gross profit or a comparable operating-cash-flow "
            "concept; those metrics stay missing and ratios that "
            "need them are null. Operating cash flow for banks "
            "swings with balance-sheet flows and is not comparable "
            "to industrial cash conversion.",
            "Foreign private issuers filing 20-F/40-F with 6-K "
            "results have no quarterly 10-Q XBRL facts, so the "
            "X-Ray is unavailable for them rather than approximated "
            "from annual data.",
            "Flags are deterministic questions with disclosed "
            "thresholds. There is no quality score and no "
            "recommendation; a flag can have a benign explanation "
            "in the filing itself.",
        ],
        "source": {
            "description": (
                "SEC EDGAR XBRL company-concept facts; every metric "
                "cell links to the filing (accession) it was taken "
                "from and names the XBRL tag used."),
        },
    }

    if len(quarters) < MIN_QUARTERS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"Only {len(quarters)} anchored quarter(s) of "
                      "quarterly XBRL facts were found for "
                      f"{ticker}; at least {MIN_QUARTERS} are needed "
                      "for a trailing-four-quarter X-Ray. This is "
                      "expected for 20-F/40-F foreign issuers and "
                      "very recent listings."),
            "reason": {"code": "insufficient_xbrl_history",
                       "message": "Not enough quarterly XBRL history.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    latest4 = quarters[:4]
    prior4 = quarters[4:8]
    ttm = {m: _ttm_sum(latest4, m) for m in (
        "revenue", "net_income", "operating_cash_flow", "free_cash_flow",
        "capex", "share_based_compensation", "buybacks", "dividends_paid")}
    if ttm["buybacks"] is not None and ttm["dividends_paid"] is not None:
        ttm["capital_return"] = round(ttm["buybacks"] + ttm["dividends_paid"], 2)
    elif ttm["buybacks"] is not None and "dividends_paid" not in series:
        ttm["capital_return"] = ttm["buybacks"]
    elif ttm["dividends_paid"] is not None and "buybacks" not in series:
        ttm["capital_return"] = ttm["dividends_paid"]
    else:
        ttm["capital_return"] = None
    ttm["quarters"] = 4
    ttm["period_ends"] = [q["period_end"] for q in latest4]

    prior_ttm = {m: _ttm_sum(prior4, m) for m in (
        "revenue", "net_income", "operating_cash_flow", "free_cash_flow")}
    growth = {}
    for metric in prior_ttm:
        cur, prev = ttm.get(metric), prior_ttm.get(metric)
        growth[f"{metric}_pct"] = (
            _pct(cur - prev, abs(prev))
            if cur is not None and prev not in (None, 0) else None)
    if all(v is None for v in growth.values()):
        growth = None

    ratios = {
        "cash_conversion_ocf_ttm": _multiple(
            ttm["operating_cash_flow"], ttm["net_income"]),
        "fcf_conversion_ttm": _multiple(ttm["free_cash_flow"], ttm["net_income"]),
        "sbc_pct_revenue_ttm": _pct(
            ttm["share_based_compensation"], ttm["revenue"]),
        "capex_pct_revenue_ttm": _pct(ttm["capex"], ttm["revenue"]),
        "capex_pct_ocf_ttm": (
            _pct(ttm["capex"], ttm["operating_cash_flow"])
            if (ttm["operating_cash_flow"] or 0) > 0 else None),
        "fcf_margin_ttm": _pct(ttm["free_cash_flow"], ttm["revenue"]),
        "net_margin_ttm": _pct(ttm["net_income"], ttm["revenue"]),
        "capital_return_pct_fcf_ttm": (
            _pct(ttm["capital_return"], ttm["free_cash_flow"])
            if (ttm["free_cash_flow"] or 0) > 0 else None),
        "accrual_ratio_assets_latest_pct": (
            quarters[0]["ratios"]["accrual_ratio_assets_pct"]),
    }

    # Balance sheet: most recent shown quarter carrying both cash
    # and debt (usually the latest; never a stale retired tag).
    balance = None
    debt_basis = (extras.get("total_debt") or {}).get("basis") or ""
    for q in quarters:
        cash = q["metrics"]["cash_and_equivalents"]
        debt = q["metrics"]["total_debt"]
        if cash and debt and cash["value"] is not None and debt["value"] is not None:
            st = q["metrics"]["short_term_investments"]
            st_value = st["value"] if st else None
            liquid = cash["value"] + (st_value or 0)
            net_debt = round(debt["value"] - liquid, 2)
            balance = {
                "as_of": q["period_end"],
                "cash_and_equivalents": cash["value"],
                "short_term_investments": st_value,
                "total_debt": debt["value"],
                "debt_basis": debt_basis,
                "liquid_basis": (
                    "Cash plus short-term investments as filed."
                    if st_value is not None else
                    "Cash only — no short-term investments row aligns "
                    "to this period end, so net debt may overstate "
                    "the position."),
                "net_debt": net_debt,
                "is_net_cash": net_debt < 0,
                "net_debt_to_ttm_ocf": (
                    round(net_debt / ttm["operating_cash_flow"], 2)
                    if net_debt > 0 and (ttm["operating_cash_flow"] or 0) > 0
                    else None),
            }
            break

    # Share count: cover-page dates, latest vs closest to a year
    # earlier (300–430 days).  Not aligned to quarter ends, and
    # the payload carries both dates so the page can say so.
    shares = None
    share_rows = (quarterly.get("shares_outstanding") or {}).get("rows") or []
    share_rows = [r for r in share_rows if _num(r.get("value"))]
    if share_rows:
        latest = share_rows[0]
        try:
            latest_date = date.fromisoformat(latest["period_end"])
        except (TypeError, ValueError, KeyError):
            latest_date = None
        if latest_date:
            best = None
            for row in share_rows[1:]:
                try:
                    d = date.fromisoformat(row["period_end"])
                except (TypeError, ValueError, KeyError):
                    continue
                gap = (latest_date - d).days
                if 300 <= gap <= 430 and (
                        best is None or abs(gap - 365) < abs(best[0] - 365)):
                    best = (gap, row)
            if best:
                year_ago = best[1]
                shares = {
                    "latest": _num(latest["value"]),
                    "latest_date": latest["period_end"],
                    "year_ago": _num(year_ago["value"]),
                    "year_ago_date": year_ago["period_end"],
                    "change_pct": _pct(
                        _num(latest["value"]) - _num(year_ago["value"]),
                        _num(year_ago["value"])),
                }

    compared = [q for q in quarters
                if q["metrics"]["net_income"] and q["metrics"]["operating_cash_flow"]]
    counts = {
        "quarters_ocf_below_net_income": sum(
            1 for q in compared
            if q["metrics"]["operating_cash_flow"]["value"]
            < q["metrics"]["net_income"]["value"]),
        "quarters_fcf_negative": sum(
            1 for q in quarters
            if q["metrics"]["free_cash_flow"]
            and q["metrics"]["free_cash_flow"]["value"] is not None
            and q["metrics"]["free_cash_flow"]["value"] < 0),
        "quarters_compared": len(compared),
    }

    summary = {
        "ttm": ttm,
        "ratios": ratios,
        "balance": balance,
        "shares": shares,
        "counts": counts,
        "prior_ttm_growth": growth,
    }
    return {
        **base,
        "status": "ok",
        "summary": summary,
        "flags": _build_flags(summary),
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
        "reason": {"code": code, "message": message, "retryable": retryable},
        "window": {"quarters_requested": QUARTERS_SHOWN, "quarters_shown": 0,
                   "from_period_end": None, "to_period_end": None,
                   "anchor_metric": None},
        "summary": None,
        "flags": [],
        "quarters": [],
        "coverage": {"available": [], "missing": []},
        "limitations": [],
        "source": {"description": "SEC EDGAR XBRL company-concept facts."},
    }


async def _fetch_extra(cik: int, metric: str, tags: list[str], kind: str):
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
        rows = merge_flow_rows(rows, derive_discrete_ytd_by_start(payload, metric))
    return metric, {"tag": tag, "rows": rows}


async def earnings_quality_for_ticker(ticker: str) -> dict:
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

        quarterly_task = asyncio.create_task(async_get_quarterly_facts(
            cik, limit=FACTS_LIMIT, companyfacts_fetch=_fetch_companyfacts))
        extra_tasks = [
            asyncio.create_task(_fetch_extra(cik, metric, tags, kind))
            for metric, (tags, kind) in EXTRA_CONCEPTS.items()
        ]
        quarterly = await quarterly_task
        extras = dict(await asyncio.gather(*extra_tasks))

        # Anchor latest period (for debt-tag recency) from net income.
        ni_rows = (quarterly.get("net_income") or {}).get("rows") or []
        rev_rows = (quarterly.get("total_revenue") or {}).get("rows") or []
        anchor_latest = None
        for rows in (ni_rows, rev_rows):
            if rows:
                anchor_latest = rows[0].get("period_end")
                break

        noncurrent = (extras.pop("_lt_debt_noncurrent") or {}).get("rows") or []
        total = (extras.pop("_lt_debt_total") or {}).get("rows") or []
        current = (extras.pop("_current_debt") or {}).get("rows") or []
        debt_tag, debt_rows, debt_basis = resolve_total_debt(
            noncurrent, current, total, anchor_latest)
        extras["total_debt"] = (
            {"tag": debt_tag, "rows": debt_rows, "basis": debt_basis}
            if debt_rows else {"tag": None, "rows": [], "basis": debt_basis})

        return build_quality_payload(
            normalized, facts.get("company_name", ""), cik, quarterly, extras)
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
    except Exception:  # noqa: BLE001 - honest error payload, never a 500 page
        return _error_payload(
            normalized, "earnings_quality_error",
            "Earnings Quality X-Ray could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_earnings_quality_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def earnings_quality_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Insider Radar)."""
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
        task = asyncio.create_task(earnings_quality_for_ticker(normalized))
        _INFLIGHT[normalized] = task
    try:
        payload = await task
    finally:
        if _INFLIGHT.get(normalized) is task and task.done():
            _INFLIGHT.pop(normalized, None)

    if payload.get("status") in {"ok", "unavailable"}:
        ttl = CACHE_TTL_OK_S if payload["status"] == "ok" else CACHE_TTL_UNAVAILABLE_S
        _CACHE.pop(normalized, None)
        _CACHE[normalized] = (time.monotonic() + ttl, payload)
        while len(_CACHE) > MAX_CACHE_ENTRIES:
            _CACHE.pop(next(iter(_CACHE)))
    return payload

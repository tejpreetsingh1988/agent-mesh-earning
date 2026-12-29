"""Per-Share & Dilution Anatomy — what does one share own?

Deterministic, SEC-XBRL-only dissection of the share count and
per-share economics over the last 12 fiscal quarters, anchored
on diluted weighted-average share quarters (discrete 10-Q
quarters plus the derived Q4 below; the same 270-day anchor-
recency guard Margin Anatomy uses).  Anchoring on shares —
not revenue — keeps banks in scope: JPM's standard revenue
tags are retired (latest quarter 2014), so its revenue per
share stays honestly missing while EPS, share count, cash
flow per share and book value still build:
diluted and basic EPS as filed, diluted and basic weighted-
average shares, the dilution gap between them, share-count
change year-on-year (buyback shrinkage against issuance
dilution), revenue / operating cash flow / free cash flow /
stock-based compensation per diluted share, book value per
share where equity and shares outstanding align, and dividends
declared per share.  Trailing twelve months are set against the
prior twelve.

The Q4 problem, stated plainly: filers do not tag a discrete
fourth quarter for EPS or weighted-average shares — the 10-K
carries the full year and the Q3 10-Q carries nine months.
Weighted-average shares ARE recoverable for Q4, because a
weighted average over the year is the duration-weighted mean
of the nine-month and fourth-quarter averages:
Q4 = (FY x FY days - 9M x 9M days) / Q4 days.  Q4 EPS is then
(FY EPS x FY shares - 9M EPS x 9M shares) / Q4 shares, which
recovers the fourth quarter's attributable earnings from the
filed EPS figures themselves.  Both are marked derived with
the formula; they can differ by a cent from a filer-reported
Q4 EPS because filed EPS is rounded.  Instant facts (equity,
shares outstanding) are never differenced.  Book value per
share divides equity at the period end by shares outstanding
at the same period end where the filer tags that, else by the
DEI cover-page count dated within 75 days after the period
end (the cover date is named in the basis); if neither aligns
it stays null.

Every metric cell carries its XBRL tag, form, filed date and a
link to the SEC filing it came from; derived figures say so
and state their formula.  Flags are questions with disclosed
thresholds, not a score and not a verdict.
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
    "build_per_share_payload",
    "derive_q4_eps_rows",
    "derive_q4_sum_rows",
    "derive_q4_weighted_rows",
    "per_share_anatomy_cached",
    "per_share_anatomy_for_ticker",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
QUARTERS_ANCHORED = 16
MIN_QUARTERS = 4
MIN_SHARE_QUARTERS = 4
ANCHOR_RECENCY_DAYS = 270
# DEI cover-page share count may stand in for period-end shares
# outstanding only when dated within this window after period end.
COVER_SHARES_MAX_DAYS = 75
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

METRIC_LABELS = {
    "eps_diluted": "Diluted EPS (quarter)",
    "eps_basic": "Basic EPS (quarter)",
    "shares_diluted": "Weighted-average diluted shares (quarter)",
    "shares_basic": "Weighted-average basic shares (quarter)",
    "revenue": "Revenue (quarter)",
    "operating_cash_flow": "Operating cash flow (quarter)",
    "capex": "Capital expenditure (quarter)",
    "share_based_compensation": "Stock-based compensation (quarter)",
    "dividends_per_share_declared": "Dividends declared per share (quarter)",
    "equity": "Shareholders' equity (period end)",
    "shares_outstanding": "Shares outstanding (period end)",
    "shares_outstanding_cover": "Shares outstanding (DEI cover page)",
}

# metric -> (candidate tags, kind).  Recency decides between
# candidates (pick_latest_tag): a retired tag never beats a
# current one.  Kinds: "eps" and "weighted" get discrete rows
# plus the derived Q4 described in the module docstring;
# "dps" gets discrete rows plus Q4 = FY minus 9M (declared
# per-share amounts sum over the year); "flow" is the Margin /
# Cash Flow treatment; "instant" is never differenced.
CONCEPTS = {
    "eps_diluted": (["EarningsPerShareDiluted"], "eps"),
    "eps_basic": (["EarningsPerShareBasic"], "eps"),
    "shares_diluted": (
        ["WeightedAverageNumberOfDilutedSharesOutstanding"],
        "weighted"),
    "shares_basic": (
        ["WeightedAverageNumberOfSharesOutstandingBasic"],
        "weighted"),
    "revenue": (
        ["RevenueFromContractWithCustomerExcludingAssessedTax",
         "Revenues",
         "SalesRevenueNet",
         "RevenueFromContractWithCustomerIncludingAssessedTax"],
        "flow"),
    "operating_cash_flow": (
        ["NetCashProvidedByUsedInOperatingActivities",
         "NetCashProvidedByUsedInOperatingActivities"
         "ContinuingOperations"], "flow"),
    "capex": (
        ["PaymentsToAcquirePropertyPlantAndEquipment",
         "PaymentsToAcquireProductiveAssets"], "flow"),
    "share_based_compensation": (
        ["ShareBasedCompensation",
         "AllocatedShareBasedCompensationExpense"], "flow"),
    "dividends_per_share_declared": (
        ["CommonStockDividendsPerShareDeclared"], "dps"),
    "equity": (
        ["StockholdersEquity",
         "StockholdersEquityIncludingPortionAttributableTo"
         "NoncontrollingInterest"], "instant"),
    "shares_outstanding": (["CommonStockSharesOutstanding"], "instant_shares"),
    "shares_outstanding_cover": (
        ["dei:EntityCommonStockSharesOutstanding"], "instant_shares"),
}

FLOW_METRICS = ["revenue", "operating_cash_flow", "capex",
                "share_based_compensation"]


def _num(value):
    try:
        if value is None:
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def _round(value, places=4):
    v = _num(value)
    return None if v is None else round(v, places)


def _per_share(flow, shares):
    f, s = _num(flow), _num(shares)
    if f is None or s is None or s <= 0:
        return None
    return round(f / s, 4)


def _pct(numerator, denominator):
    n, d = _num(numerator), _num(denominator)
    if n is None or d is None or d == 0:
        return None
    return round(n / d * 100, 2)


def _growth(now, before):
    """Percent change; a non-positive base has no meaningful
    growth rate, so it stays null rather than flipping sign.
    Share counts have positive bases, so shrinkage shows as a
    negative percent."""
    n, b = _num(now), _num(before)
    if n is None or b is None or b <= 0:
        return None
    return round((n - b) / b * 100, 2)


def _change(now, before):
    n, b = _num(now), _num(before)
    if n is None or b is None:
        return None
    return round(n - b, 4)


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


def _fmt_ps(value) -> str:
    v = _num(value)
    return "not available" if v is None else f"${v:,.2f}"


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
        "unit": row.get("unit"),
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


def _span_days(newer: str, older: str):
    try:
        return (date.fromisoformat(newer)
                - date.fromisoformat(older)).days
    except (TypeError, ValueError):
        return None


# --- Discrete-quarter parsing for EPS / shares / DPS ----------
#
# The shared parse_concept_rows takes only 10-Q rows; a filer
# that tags a discrete Q4 in its 10-K (duration ~3 months)
# should keep it, so this parser accepts 10-Q and 10-K rows
# whose duration is one quarter and nothing else.  Full-year
# and year-to-date rows are handled only by the Q4 derivations
# below, never presented as quarters.

def _duration(row):
    try:
        return (date.fromisoformat(row["end"])
                - date.fromisoformat(row["start"])).days
    except (TypeError, ValueError, KeyError):
        return None


def parse_discrete_rows(payload: dict, metric: str) -> list[dict]:
    out = []
    for unit, rows in ((payload or {}).get("units") or {}).items():
        for row in rows:
            if row.get("form") not in ("10-Q", "10-K"):
                continue
            duration = _duration(row)
            if duration is None or not (60 <= duration <= 100):
                continue
            if row.get("val") is None:
                continue
            out.append({
                "metric": metric, "value": row.get("val"),
                "unit": unit, "period_end": row.get("end"),
                "period_start": row.get("start"),
                "duration_days": duration, "form": row.get("form"),
                "filed": row.get("filed"),
                "accession": row.get("accn"),
            })
    out.sort(key=lambda r: r["filed"] or "", reverse=True)
    seen, deduped = set(), []
    for row in out:
        key = (row["period_start"], row["period_end"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(row)
    deduped.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return deduped


def parse_instant_shares(payload: dict, metric: str) -> list[dict]:
    """Instant share counts (any unit, normally "shares"):
    period-end balance-sheet counts and DEI cover-page counts.
    Never differenced; latest filed wins per period end."""
    out = []
    for unit, rows in ((payload or {}).get("units") or {}).items():
        for row in rows:
            if row.get("form") not in ("10-Q", "10-K"):
                continue
            if row.get("start") or not row.get("end") \
                    or row.get("val") is None:
                continue
            out.append({
                "metric": metric, "value": row.get("val"),
                "unit": unit, "period_end": row.get("end"),
                "period_start": None, "duration_days": None,
                "form": row.get("form"), "filed": row.get("filed"),
                "accession": row.get("accn"),
            })
    out.sort(key=lambda r: r["filed"] or "", reverse=True)
    seen, deduped = set(), []
    for row in out:
        if row["period_end"] in seen:
            continue
        seen.add(row["period_end"])
        deduped.append(row)
    deduped.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return deduped


def _fy_and_9m(payload: dict):
    """{fiscal_year_start: (fy_row, nine_month_row, unit)}.

    Pairing is by shared start date, so fiscal calendars pair
    correctly and a prior-year comparative (different start)
    can never be differenced against the current year.  Latest
    filed wins within each slot (restatements)."""
    fy, ytd = {}, {}
    for unit, rows in ((payload or {}).get("units") or {}).items():
        for row in rows:
            duration = _duration(row)
            if duration is None or row.get("val") is None:
                continue
            start = row.get("start")
            if row.get("form") == "10-K" and 330 <= duration <= 380:
                slot = fy
            elif row.get("form") == "10-Q" and 240 <= duration <= 290:
                slot = ytd
            else:
                continue
            prev = slot.get(start)
            if prev is None or (row.get("filed") or "") \
                    >= (prev[0].get("filed") or ""):
                slot[start] = (row, unit, duration)
    return {start: (fy[start], ytd[start])
            for start in fy.keys() & ytd.keys()}


def _weighted_q4(fy_value, fy_days, ytd_value, ytd_days):
    q4_days = fy_days - ytd_days
    if q4_days < 60 or q4_days > 120:
        return None
    value = (fy_value * fy_days - ytd_value * ytd_days) / q4_days
    # A split or restatement between the 9M and FY filings can
    # make the algebra explode; a Q4 average wildly unlike the
    # full-year average is not presented.
    if value <= 0 or fy_value <= 0:
        return None
    if not (0.5 * fy_value <= value <= 2.0 * fy_value):
        return None
    return value


def derive_q4_weighted_rows(payload: dict, metric: str) -> list[dict]:
    """Q4 weighted-average shares from FY and 9M weighted
    averages, duration-weighted (see module docstring)."""
    out = []
    for (fy_row, fy_unit, fy_days), (ytd_row, _u, ytd_days) \
            in _fy_and_9m(payload).values():
        try:
            fy_value = float(fy_row["val"])
            ytd_value = float(ytd_row["val"])
        except (TypeError, ValueError):
            continue
        value = _weighted_q4(fy_value, fy_days, ytd_value, ytd_days)
        if value is None:
            continue
        out.append({
            "metric": metric, "value": round(value, 2),
            "unit": fy_unit, "period_end": fy_row.get("end"),
            "period_start": ytd_row.get("end"),
            "duration_days": fy_days - ytd_days,
            "form": "10-K (derived Q4)", "filed": fy_row.get("filed"),
            "accession": fy_row.get("accn"), "derived": True,
            "derivation": (
                f"Duration-weighted: (FY average {fy_value:,.0f} x "
                f"{fy_days} days - 9-month average {ytd_value:,.0f} "
                f"x {ytd_days} days) / {fy_days - ytd_days} days. "
                "Filers tag no discrete Q4 weighted-average share "
                "count; this recovers it from the filed averages."),
        })
    out.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return out


def derive_q4_eps_rows(eps_payload: dict, shares_payload: dict,
                       metric: str) -> list[dict]:
    """Q4 EPS from filed FY/9M EPS and weighted shares:
    (FY EPS x FY shares - 9M EPS x 9M shares) / Q4 shares.
    EPS itself is never differenced or duration-weighted."""
    eps_pairs = _fy_and_9m(eps_payload)
    share_pairs = _fy_and_9m(shares_payload)
    out = []
    for start in eps_pairs.keys() & share_pairs.keys():
        (eps_fy, eps_unit, _ed), (eps_9m, _eu, _e9) = eps_pairs[start]
        (sh_fy, _su, fy_days), (sh_9m, _s9u, ytd_days) = \
            share_pairs[start]
        try:
            eps_fy_v = float(eps_fy["val"])
            eps_9m_v = float(eps_9m["val"])
            sh_fy_v = float(sh_fy["val"])
            sh_9m_v = float(sh_9m["val"])
        except (TypeError, ValueError):
            continue
        sh_q4 = _weighted_q4(sh_fy_v, fy_days, sh_9m_v, ytd_days)
        if sh_q4 is None:
            continue
        value = (eps_fy_v * sh_fy_v - eps_9m_v * sh_9m_v) / sh_q4
        out.append({
            "metric": metric, "value": round(value, 4),
            "unit": eps_unit, "period_end": eps_fy.get("end"),
            "period_start": eps_9m.get("end"),
            "duration_days": fy_days - ytd_days,
            "form": "10-K (derived Q4)", "filed": eps_fy.get("filed"),
            "accession": eps_fy.get("accn"), "derived": True,
            "derivation": (
                f"(FY EPS {eps_fy_v} x FY weighted shares "
                f"{sh_fy_v:,.0f} - 9-month EPS {eps_9m_v} x "
                f"9-month weighted shares {sh_9m_v:,.0f}) / "
                f"derived Q4 weighted shares {sh_q4:,.0f}. Filers "
                "tag no discrete Q4 EPS; filed EPS is rounded to "
                "cents, so this can differ by about a cent from a "
                "filer-reported Q4 EPS."),
        })
    out.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return out


def derive_q4_sum_rows(payload: dict, metric: str) -> list[dict]:
    """Q4 for a per-share amount that sums over the year
    (dividends declared per share): FY minus 9M."""
    out = []
    for (fy_row, fy_unit, fy_days), (ytd_row, _u, ytd_days) \
            in _fy_and_9m(payload).values():
        try:
            value = float(fy_row["val"]) - float(ytd_row["val"])
        except (TypeError, ValueError):
            continue
        if value < 0:
            continue
        out.append({
            "metric": metric, "value": round(value, 4),
            "unit": fy_unit, "period_end": fy_row.get("end"),
            "period_start": ytd_row.get("end"),
            "duration_days": fy_days - ytd_days,
            "form": "10-K (derived Q4)", "filed": fy_row.get("filed"),
            "accession": fy_row.get("accn"), "derived": True,
            "derivation": (
                f"FY declared per share {fy_row['val']} minus "
                f"9-month declared per share {ytd_row['val']}; "
                "declared per-share amounts sum over the year."),
        })
    out.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return out


def _merge_discrete(rows, derived_rows):
    merged = list(rows or [])
    have = {r["period_end"] for r in merged}
    for row in derived_rows or []:
        if row["period_end"] not in have:
            merged.append(row)
            have.add(row["period_end"])
    merged.sort(key=lambda r: r["period_end"] or "", reverse=True)
    return merged


# --- Derived per-quarter figures -------------------------------

def _bvps(val: dict, period_end: str, cover_rows: list[dict],
          cover_tag, cik: int):
    """Book value per share + basis + the share count used.

    Equity must sit exactly on the period end.  Shares are the
    period-end count where tagged, else the earliest DEI cover
    count dated after the period end within the window (the
    cover date is disclosed).  Anything else is null."""
    equity = val.get("equity")
    if equity is None:
        return None, ("No equity fact aligns to this period end, "
                      "so book value per share is not shown."), None
    exact = val.get("shares_outstanding")
    if exact is not None and exact > 0:
        return (round(equity / exact, 4),
                "Equity at period end divided by shares "
                "outstanding at the same period end, both as "
                "filed.", None)
    candidates = []
    for row in cover_rows or []:
        gap = _span_days(row.get("period_end") or "", period_end)
        if gap is not None and 0 <= gap <= COVER_SHARES_MAX_DAYS \
                and _num(row.get("value")):
            candidates.append((gap, row))
    if candidates:
        gap, row = min(candidates, key=lambda c: c[0])
        shares = _num(row["value"])
        if shares and shares > 0:
            used = _metric_cell(cik, cover_tag, row)
            when = ("dated at the period end" if gap == 0 else
                    f"dated {row['period_end']} ({gap} days after "
                    "period end)")
            return (round(equity / shares, 4),
                    f"Equity at period end ({period_end}) divided "
                    f"by the DEI cover-page share count {when} — "
                    "the filer tags no period-end share count, so "
                    "this is approximate to the cover date.", used)
    return None, ("Equity aligns to this period end but no share "
                  "count does (no period-end count, and no DEI "
                  f"cover count within {COVER_SHARES_MAX_DAYS} "
                  "days after it), so book value per share is "
                  "not shown rather than approximated from "
                  "weighted-average shares."), None


def _derived(val: dict, year_ago_val, year_ago_span,
             period_end: str, cover_rows, cover_tag, cik) -> dict:
    shares_d = val.get("shares_diluted")
    shares_b = val.get("shares_basic")
    ocf, capex = val.get("operating_cash_flow"), val.get("capex")
    fcf = (round(ocf - capex, 2)
           if ocf is not None and capex is not None else None)
    bvps, bvps_basis, bvps_shares = _bvps(
        val, period_end, cover_rows, cover_tag, cik)
    out = {
        "dilution_gap_shares": (
            round(shares_d - shares_b, 2)
            if shares_d is not None and shares_b is not None
            else None),
        "dilution_gap_pct": (
            _pct(shares_d - shares_b, shares_b)
            if shares_d is not None and shares_b is not None
            and shares_b > 0 else None),
        "dilution_gap_basis": (
            "(Diluted weighted shares - basic weighted shares) / "
            "basic weighted shares: the dilutive securities "
            "(options, RSUs, convertibles) the diluted count "
            "adds, as a percent of the basic count."),
        "free_cash_flow": fcf,
        "fcf_basis": (
            "Operating cash flow minus capital expenditure, both "
            "discrete-quarter filed amounts. Capex is the "
            "property/plant/equipment (or productive-assets) "
            "payments tag named in coverage; banks and insurers "
            "often tag no comparable capex, so FCF stays null "
            "for them rather than equalling operating cash flow."),
        "revenue_per_diluted_share": _per_share(
            val.get("revenue"), shares_d),
        "ocf_per_diluted_share": _per_share(ocf, shares_d),
        "fcf_per_diluted_share": _per_share(fcf, shares_d),
        "sbc_per_diluted_share": _per_share(
            val.get("share_based_compensation"), shares_d),
        "sbc_pct_of_revenue": (
            _pct(val.get("share_based_compensation"),
                 val.get("revenue"))
            if val.get("revenue") is not None
            and val.get("revenue") > 0 else None),
        "per_share_basis": (
            "Discrete-quarter filed flow divided by the same "
            "quarter's diluted weighted-average shares. A "
            "missing flow or share count makes the figure null, "
            "never zero."),
        "book_value_per_share": bvps,
        "book_value_basis": bvps_basis,
        "book_value_shares_used": bvps_shares,
        "dividend_payout_pct_of_eps": (
            _pct(val.get("dividends_per_share_declared"),
                 val.get("eps_diluted"))
            if val.get("eps_diluted") is not None
            and val.get("eps_diluted") > 0 else None),
        "dividend_payout_basis": (
            "Dividends declared per share divided by diluted "
            "EPS for the same quarter; shown only when EPS is "
            "positive. Declaration timing can shift a quarter's "
            "payout, so the trailing figure is the steadier "
            "read."),
    }
    yoy_ok = year_ago_val is not None and year_ago_span is not None \
        and 300 <= year_ago_span <= 430
    if yoy_ok:
        ya = year_ago_val
        out["shares_diluted_yoy_pct"] = _growth(
            shares_d, ya.get("shares_diluted"))
        out["shares_basic_yoy_pct"] = _growth(
            shares_b, ya.get("shares_basic"))
        out["eps_diluted_yoy_change"] = _change(
            val.get("eps_diluted"), ya.get("eps_diluted"))
        out["eps_diluted_yoy_pct"] = _growth(
            val.get("eps_diluted"), ya.get("eps_diluted"))
        ya_rev_ps = _per_share(ya.get("revenue"),
                               ya.get("shares_diluted"))
        out["revenue_per_share_yoy_pct"] = _growth(
            out["revenue_per_diluted_share"], ya_rev_ps)
    else:
        for key in ("shares_diluted_yoy_pct", "shares_basic_yoy_pct",
                    "eps_diluted_yoy_change", "eps_diluted_yoy_pct",
                    "revenue_per_share_yoy_pct"):
            out[key] = None
    out["share_count_basis"] = (
        "Weighted-average shares against the quarter four back, "
        "only when it ends roughly a year earlier. Negative is "
        "shrinkage (buybacks outpacing issuance); positive is "
        "dilution. Stock splits restate prior share counts in "
        "later filings, and the latest-filed copy wins here.")
    return out


def _ttm_block(quarters: list[dict]) -> dict:
    """Trailing totals over exactly four quarters.  EPS and
    dividends per share sum; share counts average; flow-per-
    share divides the trailing flow by the average diluted
    share count (stated in the basis, and slightly different
    from summing quarterly per-share figures)."""
    block = {"quarters": len(quarters),
             "period_ends": [q["period_end"] for q in quarters]}
    complete = len(quarters) == 4

    def cell_sum(metric):
        if not complete:
            return None
        total = 0.0
        for q in quarters:
            cell = q["metrics"].get(metric)
            if not cell or cell["value"] is None:
                return None
            total += cell["value"]
        return round(total, 4)

    def cell_avg(metric):
        total = cell_sum(metric)
        return None if total is None else round(total / 4, 2)

    for metric in FLOW_METRICS:
        block[metric] = cell_sum(metric)
    block["eps_diluted"] = cell_sum("eps_diluted")
    block["eps_basic"] = cell_sum("eps_basic")
    block["dividends_per_share_declared"] = cell_sum(
        "dividends_per_share_declared")
    block["shares_diluted_avg"] = cell_avg("shares_diluted")
    block["shares_basic_avg"] = cell_avg("shares_basic")
    ocf, capex = block["operating_cash_flow"], block["capex"]
    block["free_cash_flow"] = (
        round(ocf - capex, 2)
        if ocf is not None and capex is not None else None)
    shares = block["shares_diluted_avg"]
    block["revenue_per_diluted_share"] = _per_share(
        block["revenue"], shares)
    block["ocf_per_diluted_share"] = _per_share(ocf, shares)
    block["fcf_per_diluted_share"] = _per_share(
        block["free_cash_flow"], shares)
    block["sbc_per_diluted_share"] = _per_share(
        block["share_based_compensation"], shares)
    block["sbc_pct_of_revenue"] = (
        _pct(block["share_based_compensation"], block["revenue"])
        if block["revenue"] is not None and block["revenue"] > 0
        else None)
    basic = block["shares_basic_avg"]
    block["dilution_gap_pct"] = (
        _pct(shares - basic, basic)
        if shares is not None and basic is not None and basic > 0
        else None)
    block["dividend_payout_pct_of_eps"] = (
        _pct(block["dividends_per_share_declared"],
             block["eps_diluted"])
        if block["eps_diluted"] is not None
        and block["eps_diluted"] > 0 else None)
    block["basis"] = (
        "Exactly four quarters or null. EPS and dividends "
        "declared per share are summed across the four quarters "
        "(Q4 EPS is derived as described); weighted share "
        "counts are averaged; flow-per-share is the trailing "
        "flow divided by the average diluted share count.")
    return block


def _ttm_comparison(ttm: dict, prior: dict) -> dict:
    return {
        "eps_diluted_growth_pct": _growth(
            ttm.get("eps_diluted"), prior.get("eps_diluted")),
        "eps_diluted_change": _change(
            ttm.get("eps_diluted"), prior.get("eps_diluted")),
        "shares_diluted_avg_change_pct": _growth(
            ttm.get("shares_diluted_avg"),
            prior.get("shares_diluted_avg")),
        "shares_basic_avg_change_pct": _growth(
            ttm.get("shares_basic_avg"),
            prior.get("shares_basic_avg")),
        "dilution_gap_pp": _pp(ttm.get("dilution_gap_pct"),
                               prior.get("dilution_gap_pct")),
        "revenue_growth_pct": _growth(
            ttm.get("revenue"), prior.get("revenue")),
        "revenue_per_share_growth_pct": _growth(
            ttm.get("revenue_per_diluted_share"),
            prior.get("revenue_per_diluted_share")),
        "ocf_per_share_growth_pct": _growth(
            ttm.get("ocf_per_diluted_share"),
            prior.get("ocf_per_diluted_share")),
        "fcf_per_share_growth_pct": _growth(
            ttm.get("fcf_per_diluted_share"),
            prior.get("fcf_per_diluted_share")),
        "fcf_per_share_change": _change(
            ttm.get("fcf_per_diluted_share"),
            prior.get("fcf_per_diluted_share")),
        "dividends_per_share_change": _change(
            ttm.get("dividends_per_share_declared"),
            prior.get("dividends_per_share_declared")),
        "sbc_per_share_change": _change(
            ttm.get("sbc_per_diluted_share"),
            prior.get("sbc_per_diluted_share")),
    }


def _build_flags(summary: dict, quarters: list[dict]) -> list[dict]:
    """Deterministic questions with disclosed thresholds."""
    flags = []
    ttm = summary.get("ttm") or {}
    cmp_ = summary.get("ttm_comparison") or {}

    def add(code, title, evidence, question):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question})

    share_change = cmp_.get("shares_diluted_avg_change_pct")
    if share_change is not None and share_change >= 2:
        add("share_count_dilution",
            "Diluted share count grew at least 2%",
            f"Average diluted shares are {share_change:.1f}% "
            "above the prior twelve months (threshold 2%).",
            "What issued the shares — stock compensation, a "
            "convertible, an acquisition, a capital raise — and "
            "did per-share figures keep up?")
    if share_change is not None and share_change <= -2:
        add("share_count_shrinkage",
            "Diluted share count shrank at least 2%",
            f"Average diluted shares are {abs(share_change):.1f}% "
            "below the prior twelve months (threshold 2%).",
            "Buybacks are shrinking the count — are they funded "
            "by free cash flow or by debt, and at what price "
            "relative to book value per share?")
    gap = ttm.get("dilution_gap_pct")
    if gap is not None and gap >= 5:
        add("dilution_gap_wide",
            "Dilutive securities add at least 5% to the share "
            "count",
            f"Trailing diluted shares sit {gap:.1f}% above basic "
            "shares (threshold 5%).",
            "Which instruments drive the gap — options, RSUs, "
            "convertibles — and how much of it vests or converts "
            "regardless of performance?")
    rev_growth = cmp_.get("revenue_growth_pct")
    rev_ps_growth = cmp_.get("revenue_per_share_growth_pct")
    if (rev_growth is not None and rev_ps_growth is not None
            and rev_growth > 0 and rev_ps_growth < 0):
        add("dilution_eating_revenue_growth",
            "Revenue grew but revenue per share fell",
            f"Trailing revenue grew {rev_growth:.1f}% while "
            f"revenue per diluted share fell "
            f"{abs(rev_ps_growth):.1f}%.",
            "Is the issuance buying growth that has not arrived "
            "yet, or is existing growth being spread over more "
            "shares?")
    eps_ttm = ttm.get("eps_diluted")
    ocf_ps = ttm.get("ocf_per_diluted_share")
    if (eps_ttm is not None and ocf_ps is not None and eps_ttm > 0
            and ocf_ps < 0.8 * eps_ttm):
        add("eps_above_cash_per_share",
            "EPS is well above operating cash flow per share",
            f"Trailing diluted EPS is {_fmt_ps(eps_ttm)} against "
            f"operating cash flow per share of {_fmt_ps(ocf_ps)} "
            "(flagged below 80% of EPS).",
            "Working capital, non-cash gains, or capitalised "
            "costs — what keeps reported profit from arriving "
            "as cash?")
    fcf_ps = ttm.get("fcf_per_diluted_share")
    if fcf_ps is not None and fcf_ps < 0:
        add("negative_fcf_per_share",
            "Free cash flow per share is negative",
            f"Trailing free cash flow per diluted share is "
            f"{_fmt_ps(fcf_ps)} (operating cash flow minus "
            "capex, over average diluted shares).",
            "Is the capex a build with a dated payoff, and what "
            "funds the gap — the balance sheet, debt, or new "
            "shares?")
    sbc_pct = ttm.get("sbc_pct_of_revenue")
    if sbc_pct is not None and sbc_pct >= 10:
        add("stock_comp_intensity",
            "Stock-based compensation is at least 10% of revenue",
            f"Trailing stock-based compensation is "
            f"{_fmt_ps(ttm.get('sbc_per_diluted_share'))} per "
            f"diluted share, {sbc_pct:.1f}% of trailing revenue "
            "(threshold 10%).",
            "How much of the share-count growth is this, and "
            "what would EPS look like with the comp paid in "
            "cash?")
    dps_ttm = ttm.get("dividends_per_share_declared")
    if (dps_ttm is not None and eps_ttm is not None
            and dps_ttm > 0 and (eps_ttm <= 0 or dps_ttm > eps_ttm)):
        add("dividends_above_eps",
            "Dividends declared exceed diluted EPS",
            f"Trailing dividends declared are {_fmt_ps(dps_ttm)} "
            f"per share against diluted EPS of "
            f"{_fmt_ps(eps_ttm)}.",
            "Is the payout covered by free cash flow per share "
            "and the balance sheet, or is it borrowing from "
            "future quarters?")
    latest = quarters[0] if quarters else {}
    bvps = (latest.get("derived") or {}).get("book_value_per_share")
    if bvps is not None and bvps < 0:
        add("negative_book_value_per_share",
            "Book value per share is negative",
            f"Book value per share is {_fmt_ps(bvps)} at "
            f"{latest.get('period_end')} on the basis stated in "
            "the quarter table.",
            "Buybacks above book value, accumulated losses, or "
            "both — and what does the balance sheet look like "
            "without the equity cushion?")
    eps_growth = cmp_.get("eps_diluted_growth_pct")
    if (eps_growth is not None and rev_ps_growth is not None
            and eps_growth > 0 and rev_ps_growth < 0):
        add("eps_growth_without_per_share_revenue",
            "EPS grew while revenue per share fell",
            f"Trailing diluted EPS grew {eps_growth:.1f}% while "
            f"revenue per diluted share fell "
            f"{abs(rev_ps_growth):.1f}%.",
            "Margin, buybacks, tax, or one-offs — which lever "
            "grew EPS, and is it repeatable?")
    return flags


def build_per_share_payload(ticker: str, company_name: str, cik: int,
                            extras: dict,
                            today: date | None = None) -> dict:
    """Assemble the Anatomy payload from fetched XBRL facts.

    ``extras`` maps metric -> {"tag", "rows"} for CONCEPTS.
    Pure: no fetching here.  Quarters are anchored on diluted
    weighted-share quarters, newest first; up to
    QUARTERS_ANCHORED are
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

    anchor_rows = series.get("shares_diluted", (None, []))[1]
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
    cover_tag, cover_rows = series.get(
        "shares_outstanding_cover", (None, []))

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
        year_ago = built[i + 4] if i + 4 < len(built) else None
        q["derived"] = _derived(
            q["_val"],
            year_ago["_val"] if year_ago else None,
            _span_days(q["period_end"], year_ago["period_end"])
            if year_ago else None,
            q["period_end"], cover_rows, cover_tag, cik)
    quarters = built[:QUARTERS_SHOWN]
    for q in built:
        del q["_val"]

    coverage_available, coverage_missing = [], []
    for metric, label in METRIC_LABELS.items():
        aligned = any(q["metrics"].get(metric) for q in quarters)
        # The DEI cover count aligns by window, not period end,
        # so it is available when any quarter's BVPS used it or
        # rows exist near the shown window.
        if metric == "shares_outstanding_cover" and not aligned:
            aligned = any(
                (q["derived"].get("book_value_shares_used") or {})
                .get("tag") == cover_tag and cover_tag
                for q in quarters)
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
                        "(retired tag, cover-page dates, or "
                        "different period ends); shown as missing, "
                        "never estimated.")
            if metric == "dividends_per_share_declared":
                note += (" Many filers declare dividends without "
                         "tagging a per-share declared amount, and "
                         "non-payers have nothing to tag.")
            if metric in ("capex", "share_based_compensation"):
                note += (" Banks and insurers often tag no "
                         "comparable concept here.")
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
            "from_period_end": (quarters[-1]["period_end"]
                                if quarters else None),
            "to_period_end": (quarters[0]["period_end"]
                              if quarters else None),
            "anchor_metric": "shares_diluted",
        },
        "quarters": quarters,
        "coverage": {"available": coverage_available,
                     "missing": coverage_missing},
        "limitations": [
            "Quarters are anchored on diluted weighted-average "
            "share quarters (10-Q quarters as filed plus the "
            "derived Q4 below), so banks whose standard revenue "
            "tags are retired still build, with revenue per "
            "share missing. Flow quarters are 10-Q quarters as "
            "filed, Q4 as the full year minus nine months, and "
            "year-to-date flow rows differenced within a fiscal "
            "year only to fill gaps. Derived cells are marked "
            "with their derivation.",
            "Filers tag no discrete Q4 EPS or weighted-average "
            "share count. Q4 weighted shares are recovered by "
            "duration-weighting the filed full-year and "
            "nine-month averages, and Q4 EPS as (FY EPS x FY "
            "shares - 9M EPS x 9M shares) / Q4 shares. Both are "
            "marked derived; filed EPS is rounded to cents, so "
            "derived Q4 EPS can differ by about a cent from a "
            "filer-reported figure. EPS is never differenced "
            "directly and instant facts are never differenced.",
            "Per-share flows divide the discrete-quarter filed "
            "flow by the same quarter's diluted weighted-average "
            "shares. Trailing flow-per-share divides the "
            "four-quarter flow by the average diluted share "
            "count, which differs slightly from summing the "
            "quarterly per-share figures.",
            "Free cash flow is operating cash flow minus capex "
            "as tagged (property/plant/equipment or productive-"
            "assets payments). Banks and insurers often tag no "
            "comparable capex, so their FCF per share stays null "
            "rather than equalling operating cash flow per share.",
            "Book value per share needs equity exactly at the "
            "period end and either shares outstanding at the "
            "same period end or a DEI cover-page count dated "
            f"within {COVER_SHARES_MAX_DAYS} days after it (the "
            "cover date is named in the basis). Weighted-average "
            "shares are never substituted. Equity is the tag "
            "named in coverage — where that is the including-"
            "noncontrolling-interest tag, book value includes "
            "the minority claim.",
            "Dividends declared per share is as tagged; "
            "declaration timing can shift amounts between "
            "quarters, and many filers do not tag it at all. "
            "Payout against EPS is shown only when EPS is "
            "positive.",
            "Share counts are as restated in the latest filing "
            "that carries each quarter, so splits are reflected; "
            "a split between the nine-month and full-year "
            "filings can still distort a derived Q4 count, and "
            "implausible derived counts are dropped rather than "
            "shown.",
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
            "thresholds. There is no per-share score and no "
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
            "error": (f"The most recent diluted-share XBRL "
                      f"quarter found for {ticker} ends "
                      f"{latest_end}, over {ANCHOR_RECENCY_DAYS} "
                      "days ago — the share-count tag this filer "
                      "used has been retired or replaced with a "
                      "company-specific tag, so a current "
                      "Per-Share Anatomy cannot be built from "
                      "standard tags. Shown as unavailable rather "
                      "than presenting stale quarters as current."),
            "reason": {"code": "stale_xbrl_history",
                       "message": "Share-count XBRL history is stale.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    share_quarters = sum(
        1 for q in quarters if q["metrics"].get("shares_diluted"))
    if len(quarters) < MIN_QUARTERS \
            or share_quarters < MIN_SHARE_QUARTERS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"Only {len(quarters)} anchored quarter(s) "
                      f"of diluted weighted-average shares were "
                      f"found for {ticker}; at least {MIN_QUARTERS} "
                      "are needed for a Per-Share Anatomy. "
                      "This is expected for 20-F/40-F foreign "
                      "issuers filing 6-K results and very recent "
                      "listings."),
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
        "eps_diluted": (latest_q["metrics"]["eps_diluted"]["value"]
                        if latest_q["metrics"].get("eps_diluted")
                        else None),
        "shares_diluted": (
            latest_q["metrics"]["shares_diluted"]["value"]
            if latest_q["metrics"].get("shares_diluted") else None),
        "derived": latest_q["derived"],
    }
    summary = {
        "latest": latest,
        "ttm": ttm,
        "prior_ttm": prior_ttm,
        "ttm_comparison": _ttm_comparison(ttm, prior_ttm),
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
                   "anchor_metric": "shares_diluted"},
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
    """Fetch every candidate tag concurrently; recency pick wins.
    Returns (metric, entry_or_None, picked_payload)."""
    async def _one(tag):
        try:
            payload = await _fetch_concept(cik, tag)
        except Exception:  # noqa: BLE001 - untagged concept 404s
            return tag, [], {}
        if kind == "instant":
            rows = parse_instant_by_period(payload, metric)
        elif kind == "instant_shares":
            rows = parse_instant_shares(payload, metric)
        elif kind in ("eps", "weighted", "dps"):
            rows = parse_discrete_rows(payload, metric)
            if kind == "weighted":
                rows = _merge_discrete(
                    rows, derive_q4_weighted_rows(payload, metric))
            elif kind == "dps":
                rows = _merge_discrete(
                    rows, derive_q4_sum_rows(payload, metric))
            # EPS Q4 needs the matching share-count payload, so
            # it is derived after all concepts are fetched.
        else:
            rows = _rows_from_payload(payload, metric)
        return tag, rows, payload

    gathered = await asyncio.gather(*[_one(tag) for tag in tags])
    picked = pick_latest_tag([(tag, rows) for tag, rows, _ in gathered])
    if not picked:
        return metric, None, {}
    tag, rows = picked
    payload = next(p for t, _r, p in gathered if t == tag)
    if kind == "flow":
        rows = merge_flow_rows(
            rows, derive_discrete_ytd_by_start(payload, metric))
    return metric, {"tag": tag, "rows": rows}, payload


async def per_share_anatomy_for_ticker(ticker: str) -> dict:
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
        fetched = await asyncio.gather(*tasks)
        extras = {metric: entry for metric, entry, _p in fetched}
        payloads = {metric: payload
                    for metric, _e, payload in fetched}
        for eps_metric, shares_metric in (
                ("eps_diluted", "shares_diluted"),
                ("eps_basic", "shares_basic")):
            entry = extras.get(eps_metric)
            if entry and payloads.get(shares_metric):
                entry["rows"] = _merge_discrete(
                    entry["rows"],
                    derive_q4_eps_rows(payloads[eps_metric],
                                       payloads[shares_metric],
                                       eps_metric))

        return build_per_share_payload(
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
            normalized, "per_share_anatomy_error",
            "Per-Share Anatomy could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_per_share_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def per_share_anatomy_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Margin)."""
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
            per_share_anatomy_for_ticker(normalized))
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

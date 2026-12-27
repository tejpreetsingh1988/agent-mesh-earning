"""Balance Sheet X-Ray — can the balance sheet carry the business?

Deterministic, SEC-XBRL-only view of the last 12 fiscal quarters:
liquidity (current / quick / cash ratios, working capital),
leverage (net debt against trailing operating cash flow and an
operating-income-plus-depreciation proxy, interest coverage,
equity cushion), the cash conversion cycle (receivable, inventory
and payable days from trailing-twelve-month flows), asset mix
(including goodwill and intangibles as a share of assets), and
whether receivables or inventory are growing faster than the sales
or cost lines they support.

Every metric cell carries its XBRL tag, form, filed date and a
link to the SEC filing it came from; derived cells (total debt,
tangible equity, working capital) say so.  Ratios use only facts
aligned to the same fiscal period end, and a ratio whose inputs
are missing — or whose denominator cannot support it — is null,
never estimated.  Flags are questions with disclosed thresholds,
not a score and not a verdict.  Banks and insurers do not file a
classified balance sheet, so current-asset ratios stay missing
for them and are listed in ``coverage`` with the tags tried.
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
    resolve_total_debt,
)
from .edgar_facts import _rows_from_payload, pick_latest_tag
from .worker_http import WorkerHTTPError

__all__ = [
    "balance_sheet_cached",
    "balance_sheet_for_ticker",
    "build_balance_payload",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
QUARTERS_SHOWN = 12
MIN_QUARTERS = 4
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

METRIC_LABELS = {
    "total_assets": "Total assets",
    "current_assets": "Current assets",
    "cash_and_equivalents": "Cash and equivalents",
    "short_term_investments": "Short-term investments",
    "receivables": "Receivables (current, net)",
    "inventory": "Inventory (net)",
    "ppe_net": "Property, plant & equipment (net)",
    "goodwill": "Goodwill",
    "intangibles": "Intangible assets (net)",
    "current_liabilities": "Current liabilities",
    "payables": "Accounts payable (current)",
    "total_liabilities": "Total liabilities",
    "total_debt": "Total debt",
    "equity": "Total equity",
    "retained_earnings": "Retained earnings / (deficit)",
    "revenue": "Revenue (quarter)",
    "cost_of_revenue": "Cost of revenue (quarter)",
    "operating_income": "Operating income (quarter)",
    "interest_expense": "Interest expense (quarter)",
    "depreciation_amortization": "Depreciation & amortization (quarter)",
    "operating_cash_flow": "Operating cash flow (quarter)",
}

# metric -> (candidate tags, kind).  Flow concepts that filers
# report year-to-date in 10-Qs (cash flow, depreciation) get the
# same YTD-difference treatment as Earnings Quality X-Ray.
CONCEPTS = {
    "total_assets": (["Assets"], "instant"),
    "current_assets": (["AssetsCurrent"], "instant"),
    "cash_and_equivalents": (
        ["CashAndCashEquivalentsAtCarryingValue"], "instant"),
    "short_term_investments": (
        ["ShortTermInvestments", "MarketableSecuritiesCurrent",
         "AvailableForSaleSecuritiesCurrent"], "instant"),
    "receivables": (
        ["AccountsReceivableNetCurrent", "ReceivablesNetCurrent",
         "AccountsNotesAndLoansReceivableNetCurrent"], "instant"),
    "inventory": (["InventoryNet"], "instant"),
    "ppe_net": (["PropertyPlantAndEquipmentNet"], "instant"),
    "goodwill": (["Goodwill"], "instant"),
    "intangibles": (
        ["IntangibleAssetsNetExcludingGoodwill",
         "FiniteLivedIntangibleAssetsNet"], "instant"),
    "current_liabilities": (["LiabilitiesCurrent"], "instant"),
    "payables": (["AccountsPayableCurrent"], "instant"),
    "total_liabilities": (["Liabilities"], "instant"),
    "equity": (
        ["StockholdersEquityIncludingPortionAttributableTo"
         "NoncontrollingInterest", "StockholdersEquity"], "instant"),
    "retained_earnings": (
        ["RetainedEarningsAccumulatedDeficit"], "instant"),
    "_lt_debt_noncurrent": (["LongTermDebtNoncurrent"], "instant"),
    "_lt_debt_total": (["LongTermDebt"], "instant"),
    "_current_debt": (["LongTermDebtCurrent", "DebtCurrent"], "instant"),
    "cost_of_revenue": (
        ["CostOfRevenue", "CostOfGoodsAndServicesSold",
         "CostOfGoodsSold"], "flow"),
    "operating_income": (["OperatingIncomeLoss"], "flow"),
    "interest_expense": (
        ["InterestExpense", "InterestExpenseDebt",
         "InterestExpenseNonoperating", "InterestAndDebtExpense"],
        "flow"),
    "depreciation_amortization": (
        ["DepreciationDepletionAndAmortization",
         "DepreciationAmortizationAndAccretionNet",
         "Depreciation"], "flow_ytd"),
    "operating_cash_flow": (
        ["NetCashProvidedByUsedInOperatingActivities",
         "NetCashProvidedByUsedInOperatingActivities"
         "ContinuingOperations"], "flow_ytd"),
}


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
    """Ratio only when the denominator is positive."""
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


def _days(balance, ttm_flow):
    """Days of trailing flow tied up in a balance-sheet item."""
    b, f = _num(balance), _num(ttm_flow)
    if b is None or f is None or f <= 0:
        return None
    return round(b / f * 365, 1)


def _cycle(quarter: dict | None, ttm: dict) -> dict:
    """Cash conversion cycle for one balance-sheet date against
    the trailing-twelve-month flows ending at that date."""
    if not quarter:
        return {"dso_days": None, "dio_days": None,
                "dpo_days": None, "ccc_days": None}
    val = {m: (quarter["metrics"][m]["value"]
               if quarter["metrics"].get(m) else None)
           for m in METRIC_LABELS}
    dso = _days(val["receivables"], ttm.get("revenue"))
    dio = _days(val["inventory"], ttm.get("cost_of_revenue"))
    dpo = _days(val["payables"], ttm.get("cost_of_revenue"))
    ccc = (round(dso + dio - dpo, 1)
           if None not in (dso, dio, dpo) else None)
    return {"dso_days": dso, "dio_days": dio,
            "dpo_days": dpo, "ccc_days": ccc}


def _growth_pct(current, prior):
    c, p = _num(current), _num(prior)
    if c is None or p is None or p == 0:
        return None
    return round((c - p) / abs(p) * 100, 2)


def _build_flags(summary: dict) -> list[dict]:
    """Deterministic questions with disclosed thresholds."""
    flags = []
    latest = summary.get("latest") or {}
    ratios = summary.get("ratios") or {}
    cycle = summary.get("cycle") or {}
    growth = summary.get("growth") or {}

    def add(code, title, evidence, question):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question})

    current = ratios.get("current_ratio")
    if current is not None and current < 1:
        add("current_ratio_below_one",
            "Current liabilities exceed current assets",
            f"Current ratio {current:.2f}× at "
            f"{latest.get('as_of', 'the latest period end')}.",
            "Which current liabilities come due first, and what "
            "funds them — operating cash flow, a revolver, or "
            "refinancing? Some business models (subscriptions, "
            "payables-funded retail) run below 1× by design.")
    quick = ratios.get("quick_ratio")
    if quick is not None and quick < 0.5:
        add("quick_ratio_low",
            "Liquid assets cover less than half of current "
            "liabilities",
            f"Quick ratio {quick:.2f}× (cash + short-term "
            "investments + receivables, over current liabilities).",
            "How much of the current-asset base is inventory or "
            "prepayments that cannot pay a bill this quarter?")
    net_debt_ebitda = ratios.get("net_debt_to_ebitda_proxy")
    if net_debt_ebitda is not None and net_debt_ebitda > 4:
        add("net_debt_ebitda_high",
            "Net debt is more than 4× the earnings proxy",
            f"Net debt {_fmt_money(latest.get('net_debt'))} is "
            f"{net_debt_ebitda:.1f}× trailing operating income "
            "plus depreciation & amortization.",
            "When does this debt mature, what does it cost, and "
            "what covenants attach? The proxy is not covenant "
            "EBITDA — the filing's debt footnote is.")
    coverage = ratios.get("interest_coverage_ttm")
    if coverage is not None and coverage < 3:
        add("interest_coverage_thin",
            "Operating income covers interest less than 3×",
            f"Trailing operating income is {coverage:.1f}× "
            "trailing interest expense.",
            "Is the thin coverage a weak year, a rate reset, or "
            "new borrowing — and does the maturity schedule force "
            "refinancing into it?")
    equity_ratio = ratios.get("equity_ratio_pct")
    if equity_ratio is not None and equity_ratio < 20:
        add("equity_cushion_thin",
            "Equity funds less than a fifth of assets",
            f"Equity is {equity_ratio:.1f}% of total assets.",
            "For a bank or insurer this is normal; for an "
            "operating company, what loss could the equity "
            "cushion absorb before creditors are exposed?")
    gw_pct = ratios.get("goodwill_intangibles_pct_assets")
    if gw_pct is not None and gw_pct > 50:
        add("goodwill_heavy",
            "Goodwill and intangibles are over half of assets",
            f"Goodwill plus intangible assets are {gw_pct:.1f}% "
            "of total assets; tangible equity is "
            f"{_fmt_money(latest.get('tangible_equity'))}.",
            "Which acquisitions created this balance, and what "
            "would an impairment do to equity and covenants?")
    ccc, ccc_prior = cycle.get("ccc_days"), cycle.get("ccc_days_year_ago")
    if ccc is not None and ccc_prior is not None and ccc - ccc_prior > 15:
        add("cash_cycle_lengthening",
            "The cash conversion cycle lengthened by over two weeks",
            f"Cycle is {ccc:.0f} days versus {ccc_prior:.0f} days "
            "a year earlier (receivable + inventory − payable days).",
            "Are customers paying slower, is inventory building, "
            "or are suppliers being paid faster — and is it "
            "deliberate?")
    rec_g, rev_g = (growth.get("receivables_yoy_pct"),
                    growth.get("revenue_ttm_yoy_pct"))
    if rec_g is not None and rev_g is not None and rec_g - rev_g > 10:
        add("receivables_outgrowing_sales",
            "Receivables are growing much faster than revenue",
            f"Receivables {rec_g:+.1f}% year over year versus "
            f"trailing revenue {rev_g:+.1f}%.",
            "Is this looser credit terms, a few large customers "
            "paying late, or revenue recognised well before "
            "collection?")
    inv_g, cost_g = (growth.get("inventory_yoy_pct"),
                     growth.get("cost_ttm_yoy_pct"))
    if inv_g is not None and cost_g is not None and inv_g - cost_g > 10:
        add("inventory_outgrowing_cost",
            "Inventory is growing much faster than cost of revenue",
            f"Inventory {inv_g:+.1f}% year over year versus "
            f"trailing cost of revenue {cost_g:+.1f}%.",
            "Is stock being built ahead of demand, or is it "
            "ageing toward a write-down?")
    return flags


def build_balance_payload(ticker: str, company_name: str, cik: int,
                          quarterly: dict, extras: dict,
                          today: date | None = None) -> dict:
    """Assemble the X-Ray payload from fetched XBRL facts.

    ``quarterly`` is the async_get_quarterly_facts result (revenue
    is taken from there); ``extras`` maps metric -> {"tag", "rows"}
    for CONCEPTS plus a resolved "total_debt" entry that may carry
    a "basis" string.  Pure: no fetching here.
    """
    today = today or datetime.now(timezone.utc).date()
    quarterly = quarterly or {}
    extras = extras or {}

    series: dict[str, tuple] = {}
    revenue_entry = quarterly.get("total_revenue")
    if revenue_entry and revenue_entry.get("rows"):
        series["revenue"] = (revenue_entry.get("tag"),
                             revenue_entry["rows"])
    for metric in METRIC_LABELS:
        if metric == "revenue":
            continue
        entry = extras.get(metric)
        if entry and entry.get("rows"):
            series[metric] = (entry.get("tag"), entry["rows"])

    # Anchor quarters on total assets (every filer tags it, banks
    # included); fall back to equity, then revenue.
    anchor_metric = next(
        (m for m in ("total_assets", "equity", "revenue")
         if m in series), None)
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
        val = {m: (metrics[m]["value"] if metrics[m] else None)
               for m in METRIC_LABELS}
        # Accounting identity, only when the filer does not tag
        # the total itself (e.g. WMT tags assets and equity but
        # not Liabilities): derived and marked, never silent.
        if (val["total_liabilities"] is None
                and val["total_assets"] is not None
                and val["equity"] is not None):
            val["total_liabilities"] = round(
                val["total_assets"] - val["equity"], 2)
            metrics["total_liabilities"] = {
                "value": val["total_liabilities"],
                "tag": "derived (total assets - total equity)",
                "form": metrics["total_assets"]["form"],
                "filed": metrics["total_assets"]["filed"],
                "accession": metrics["total_assets"]["accession"],
                "source_url": metrics["total_assets"]["source_url"],
                "derived": True,
                "derivation": (
                    f"Total assets {val['total_assets']} minus "
                    f"total equity {val['equity']} (the filer "
                    "does not tag Liabilities directly)"),
            }
        liquid = None
        if val["cash_and_equivalents"] is not None:
            liquid = val["cash_and_equivalents"] + (
                val["short_term_investments"] or 0)
        quick_assets = None
        if liquid is not None and val["receivables"] is not None:
            quick_assets = liquid + val["receivables"]
        working_capital = (
            round(val["current_assets"] - val["current_liabilities"], 2)
            if val["current_assets"] is not None
            and val["current_liabilities"] is not None else None)
        net_debt = (
            round(val["total_debt"] - liquid, 2)
            if val["total_debt"] is not None and liquid is not None
            else None)
        # Sum the components the filer actually tags: a company
        # with no goodwill tag at all (AAPL) or no intangibles
        # tag (WMT) still gets a tangible-equity figure, while a
        # tagged-but-unaligned component keeps the sum null.
        gw_parts = [val[m] for m in ("goodwill", "intangibles")
                    if val[m] is not None]
        gw_blocked = any(
            val[m] is None and m in series
            for m in ("goodwill", "intangibles"))
        goodwill_intangibles = (
            round(sum(gw_parts), 2)
            if gw_parts and not gw_blocked else None)
        tangible_equity = (
            round(val["equity"] - goodwill_intangibles, 2)
            if val["equity"] is not None
            and goodwill_intangibles is not None else None)
        ratios = {
            "working_capital": working_capital,
            "current_ratio": _multiple(
                val["current_assets"], val["current_liabilities"]),
            "quick_ratio": _multiple(
                quick_assets, val["current_liabilities"]),
            "cash_ratio": _multiple(
                liquid, val["current_liabilities"]),
            "liquid_assets": (round(liquid, 2)
                              if liquid is not None else None),
            "net_debt": net_debt,
            "is_net_cash": (net_debt < 0 if net_debt is not None
                            else None),
            "debt_to_assets_pct": _pct(
                val["total_debt"], val["total_assets"]),
            "liabilities_to_assets_pct": _pct(
                val["total_liabilities"], val["total_assets"]),
            "equity_ratio_pct": _pct(val["equity"], val["total_assets"]),
            "debt_to_equity": _multiple(val["total_debt"], val["equity"]),
            "goodwill_intangibles": goodwill_intangibles,
            "goodwill_intangibles_pct_assets": _pct(
                goodwill_intangibles, val["total_assets"]),
            "tangible_equity": tangible_equity,
            "receivables_pct_current_assets": _pct(
                val["receivables"], val["current_assets"]),
            "inventory_pct_current_assets": _pct(
                val["inventory"], val["current_assets"]),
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
            coverage_available.append({
                "metric": metric, "label": label,
                "tag": series.get(metric, (None, []))[0]})
        else:
            tags = CONCEPTS.get(metric, ([], ""))[0]
            if metric == "total_debt":
                tags = ["LongTermDebtNoncurrent", "LongTermDebtCurrent",
                        "LongTermDebt"]
            elif metric == "revenue":
                tags = ["RevenueFromContractWithCustomerExcluding"
                        "AssessedTax", "Revenues", "SalesRevenueNet"]
            note = ("No quarterly XBRL rows found under the tags "
                    "tried; shown as missing, never estimated.")
            if metric in series:
                note = ("Rows exist under the tag tried but none "
                        "align to the shown fiscal quarters "
                        "(retired tag or different period ends); "
                        "shown as missing, never estimated.")
            coverage_missing.append({
                "metric": metric, "label": label,
                "tags_tried": tags, "note": note})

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
            "Balance-sheet facts are SEC XBRL instant facts at "
            "each fiscal period end (10-Q and 10-K); flow facts "
            "are discrete quarters, with cash-flow and "
            "depreciation year-to-date figures differenced into "
            "quarters. Derived rows are marked and carry their "
            "derivation.",
            "Ratios use only facts aligned to the same fiscal "
            "period end. A missing input makes the ratio null — "
            "it is never estimated from a neighbouring quarter.",
            "Quick assets are cash + short-term investments + "
            "receivables. If no short-term-investments row aligns "
            "to a period end, liquid assets are cash only and net "
            "debt may overstate the position; the payload says "
            "which basis was used.",
            "The earnings proxy for leverage is trailing "
            "operating income plus depreciation & amortization. "
            "It is not covenant EBITDA and excludes other "
            "add-backs; the debt footnote in the filing governs.",
            "Banks, insurers and some financials do not file a "
            "classified balance sheet, so current assets, "
            "current liabilities and the ratios built on them "
            "stay missing. Leverage and equity-cushion figures "
            "for financials are not comparable to operating "
            "companies.",
            "Foreign private issuers filing 20-F/40-F with 6-K "
            "results have no quarterly 10-Q XBRL facts, so the "
            "X-Ray is unavailable for them rather than "
            "approximated from annual data.",
            "Flags are deterministic questions with disclosed "
            "thresholds. There is no solvency score and no "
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

    if len(quarters) < MIN_QUARTERS:
        return {
            **base,
            "status": "unavailable",
            "error": (f"Only {len(quarters)} anchored quarter(s) "
                      f"of balance-sheet XBRL facts were found for "
                      f"{ticker}; at least {MIN_QUARTERS} are "
                      "needed for a trailing-four-quarter X-Ray. "
                      "This is expected for 20-F/40-F foreign "
                      "issuers and very recent listings."),
            "reason": {"code": "insufficient_xbrl_history",
                       "message": "Not enough quarterly XBRL history.",
                       "retryable": False},
            "summary": None,
            "flags": [],
        }

    latest4, prior4 = quarters[:4], quarters[4:8]
    flow_metrics = ("revenue", "cost_of_revenue", "operating_income",
                    "interest_expense", "depreciation_amortization",
                    "operating_cash_flow")
    ttm = {m: _ttm_sum(latest4, m) for m in flow_metrics}
    prior_ttm = {m: _ttm_sum(prior4, m) for m in flow_metrics}
    ttm["quarters"] = 4
    ttm["period_ends"] = [q["period_end"] for q in latest4]
    ebitda_proxy = (
        round(ttm["operating_income"]
              + ttm["depreciation_amortization"], 2)
        if ttm["operating_income"] is not None
        and ttm["depreciation_amortization"] is not None else None)
    ttm["ebitda_proxy"] = ebitda_proxy

    latest_q = quarters[0]
    year_ago_q = quarters[4] if len(quarters) > 4 else None
    latest_val = {m: (latest_q["metrics"][m]["value"]
                      if latest_q["metrics"].get(m) else None)
                  for m in METRIC_LABELS}
    latest_ratios = latest_q["ratios"]
    debt_basis = (extras.get("total_debt") or {}).get("basis") or ""
    latest = {
        "as_of": latest_q["period_end"],
        "label": latest_q["label"],
        "total_assets": latest_val["total_assets"],
        "cash_and_equivalents": latest_val["cash_and_equivalents"],
        "short_term_investments": latest_val["short_term_investments"],
        "liquid_assets": latest_ratios["liquid_assets"],
        "liquid_basis": (
            "Cash plus short-term investments as filed."
            if latest_val["short_term_investments"] is not None else
            "Cash only — no short-term investments row aligns to "
            "this period end, so net debt may overstate the "
            "position."),
        "total_debt": latest_val["total_debt"],
        "debt_basis": debt_basis,
        "net_debt": latest_ratios["net_debt"],
        "is_net_cash": latest_ratios["is_net_cash"],
        "working_capital": latest_ratios["working_capital"],
        "tangible_equity": latest_ratios["tangible_equity"],
        "equity": latest_val["equity"],
        "total_liabilities": latest_val["total_liabilities"],
    }

    # Asset mix at the latest date; "other" is only shown when
    # every named component is present, so the residual is real.
    mix_components = [
        ("liquid", "Cash + short-term investments",
         latest_ratios["liquid_assets"]),
        ("receivables", "Receivables", latest_val["receivables"]),
        ("inventory", "Inventory", latest_val["inventory"]),
        ("ppe_net", "Property, plant & equipment",
         latest_val["ppe_net"]),
        ("goodwill_intangibles", "Goodwill + intangibles",
         latest_ratios["goodwill_intangibles"]),
    ]
    asset_mix = None
    if (latest_val["total_assets"]
            and all(v is not None for _k, _l, v in mix_components)):
        named = sum(v for _k, _l, v in mix_components)
        other = round(latest_val["total_assets"] - named, 2)
        if other >= 0:
            asset_mix = [
                {"key": k, "label": label, "value": round(v, 2),
                 "pct_assets": _pct(v, latest_val["total_assets"])}
                for k, label, v in mix_components
            ] + [{"key": "other", "label": "All other assets",
                  "value": other,
                  "pct_assets": _pct(other,
                                     latest_val["total_assets"])}]

    cycle = _cycle(latest_q, ttm)
    cycle_prior = _cycle(year_ago_q, prior_ttm)
    cycle["ccc_days_year_ago"] = cycle_prior["ccc_days"]
    cycle["year_ago_as_of"] = (year_ago_q["period_end"]
                               if year_ago_q else None)

    def _yoy(metric):
        if not year_ago_q:
            return None
        prior_cell = year_ago_q["metrics"].get(metric)
        return _growth_pct(
            latest_val[metric],
            prior_cell["value"] if prior_cell else None)

    growth = {
        "receivables_yoy_pct": _yoy("receivables"),
        "inventory_yoy_pct": _yoy("inventory"),
        "payables_yoy_pct": _yoy("payables"),
        "total_assets_yoy_pct": _yoy("total_assets"),
        "total_debt_yoy_pct": _yoy("total_debt"),
        "equity_yoy_pct": _yoy("equity"),
        "revenue_ttm_yoy_pct": _growth_pct(ttm["revenue"],
                                           prior_ttm["revenue"]),
        "cost_ttm_yoy_pct": _growth_pct(ttm["cost_of_revenue"],
                                        prior_ttm["cost_of_revenue"]),
    }

    ratios = {
        "current_ratio": latest_ratios["current_ratio"],
        "quick_ratio": latest_ratios["quick_ratio"],
        "cash_ratio": latest_ratios["cash_ratio"],
        "debt_to_assets_pct": latest_ratios["debt_to_assets_pct"],
        "liabilities_to_assets_pct":
            latest_ratios["liabilities_to_assets_pct"],
        "equity_ratio_pct": latest_ratios["equity_ratio_pct"],
        "debt_to_equity": latest_ratios["debt_to_equity"],
        "goodwill_intangibles_pct_assets":
            latest_ratios["goodwill_intangibles_pct_assets"],
        "net_debt_to_ttm_ocf": (
            _multiple(latest["net_debt"], ttm["operating_cash_flow"])
            if (latest["net_debt"] or 0) > 0 else None),
        "net_debt_to_ebitda_proxy": (
            _multiple(latest["net_debt"], ebitda_proxy)
            if (latest["net_debt"] or 0) > 0 else None),
        "interest_coverage_ttm": (
            _multiple(ttm["operating_income"], ttm["interest_expense"])
            if (ttm["interest_expense"] or 0) > 0
            and (ttm["operating_income"] or 0) > 0 else None),
        "gross_margin_ttm_pct": (
            _pct(ttm["revenue"] - ttm["cost_of_revenue"],
                 ttm["revenue"])
            if ttm["revenue"] is not None
            and ttm["cost_of_revenue"] is not None else None),
    }

    summary = {
        "latest": latest,
        "ttm": ttm,
        "ratios": ratios,
        "cycle": cycle,
        "growth": growth,
        "asset_mix": asset_mix,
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
        "reason": {"code": code, "message": message,
                   "retryable": retryable},
        "window": {"quarters_requested": QUARTERS_SHOWN,
                   "quarters_shown": 0, "from_period_end": None,
                   "to_period_end": None, "anchor_metric": None},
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


async def balance_sheet_for_ticker(ticker: str) -> dict:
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

        # Revenue only from the quarterly-facts family: fetching
        # the full async_get_quarterly_facts sweep (~15 extra
        # concepts) pushed first loads toward the page timeout
        # for one series, so fetch its tags directly.
        revenue_task = asyncio.create_task(_fetch_concept_rows(
            cik, "revenue",
            ["RevenueFromContractWithCustomerExcludingAssessedTax",
             "Revenues", "SalesRevenueNet"], "flow"))
        extra_tasks = [
            asyncio.create_task(
                _fetch_concept_rows(cik, metric, tags, kind))
            for metric, (tags, kind) in CONCEPTS.items()
        ]
        _rev_metric, revenue_entry = await revenue_task
        quarterly = {"total_revenue": revenue_entry} \
            if revenue_entry else {}
        extras = dict(await asyncio.gather(*extra_tasks))

        anchor_rows = ((extras.get("total_assets") or {})
                       .get("rows") or [])
        anchor_latest = (anchor_rows[0].get("period_end")
                         if anchor_rows else None)
        noncurrent = (extras.pop("_lt_debt_noncurrent") or {}) \
            .get("rows") or []
        total = (extras.pop("_lt_debt_total") or {}).get("rows") or []
        current = (extras.pop("_current_debt") or {}).get("rows") or []
        debt_tag, debt_rows, debt_basis = resolve_total_debt(
            noncurrent, current, total, anchor_latest)
        extras["total_debt"] = (
            {"tag": debt_tag, "rows": debt_rows, "basis": debt_basis}
            if debt_rows else
            {"tag": None, "rows": [], "basis": debt_basis})

        return build_balance_payload(
            normalized, facts.get("company_name", ""), cik,
            quarterly, extras)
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
            normalized, "balance_sheet_error",
            "Balance Sheet X-Ray could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_balance_sheet_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def balance_sheet_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Quality X-Ray)."""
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
        task = asyncio.create_task(balance_sheet_for_ticker(normalized))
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

"""Insider & Filing Radar — deterministic SEC Form 4 + filing timeline.

The headline signal is deliberately narrow: only open-market
purchases (transaction code P) and open-market sales (code S) from
the non-derivative table of Form 4 count toward buy/sell totals.
Grants (A), option exercises (M), tax withholding (F), gifts (G)
and every other code are parsed and shown, but in their own
categories, so routine compensation mechanics can never inflate
the open-market signal.  Every transaction row links to the SEC
filing it came from (human-readable rendering and raw XML).

Bounds are part of the contract: Form 4 filings filed in the last
365 days, newest first, at most MAX_FORM4_FILINGS parsed; the
payload says when the cap truncated the window.  Form 4/A
amendments are listed on the filing radar but not re-counted, so
an amended filing cannot double-count its original; the
limitation is disclosed.  The derivative table is excluded (an
exercise appears there and again as a non-derivative acquisition;
counting both would double-count shares).

No interpretation: the payload reports what was filed, never a
bullish/bearish verdict.
"""
from __future__ import annotations

import asyncio
import re
import time
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone

from . import edgar as edgar_mod
from .async_tools import _submissions, async_get_company_facts
from .filings import filing_url
from .worker_http import WorkerHTTPError, fetch_bytes

__all__ = [
    "build_radar_payload",
    "insider_radar_cached",
    "insider_radar_for_ticker",
    "parse_form4_xml",
    "pick_radar_filings",
    "select_form4_filings",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
WINDOW_DAYS = 365
RADAR_DAYS = 180
# Cap is bounded by the Workers subrequest limit: live evidence
# Dec 25, 2026 showed exactly 48 of 60 Form 4 fetches succeeding
# in-Worker (48 + company_tickers + submissions = 50 subrequests)
# while the same scan locally lost none.  40 leaves headroom for
# the retry pass inside the same request.
MAX_FORM4_FILINGS = 40
MAX_RADAR_FILINGS = 40
MAX_XML_BYTES = 2 * 1024 * 1024
FETCH_CONCURRENCY = 6
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32
CLUSTER_WINDOW_DAYS = 30
CLUSTER_MIN_INSIDERS = 3
MAX_CLUSTERS = 5

# SEC Form 4 transaction codes (non-derivative table).  Labels are
# the SEC's own code definitions, shortened.
CODE_LABELS = {
    "P": "Open-market purchase",
    "S": "Open-market sale",
    "A": "Grant / award",
    "D": "Disposition to issuer",
    "F": "Tax withholding (shares surrendered)",
    "I": "Discretionary transaction (401k etc.)",
    "M": "Option / derivative exercise",
    "C": "Conversion of derivative",
    "E": "Expiration of short derivative",
    "H": "Expiration of long derivative",
    "O": "Exercise of out-of-the-money option",
    "X": "Exercise of in-the-money option",
    "G": "Gift",
    "L": "Small acquisition",
    "W": "Acquisition / disposition by will or descent",
    "Z": "Voting-trust deposit / withdrawal",
    "J": "Other acquisition / disposition",
    "K": "Equity swap",
    "U": "Tender-offer disposition",
    "V": "Voluntarily reported earlier",
}

CODE_CATEGORIES = {
    "P": "open_market_buy",
    "S": "open_market_sell",
    "A": "grant_award",
    "M": "option_exercise",
    "X": "option_exercise",
    "O": "option_exercise",
    "C": "option_exercise",
    "F": "tax_withholding",
    "G": "gift",
}

# 8-K item numbers -> short labels (SEC Form 8-K item headings).
ITEM_8K_LABELS = {
    "1.01": "Material definitive agreement",
    "1.02": "Termination of material agreement",
    "1.03": "Bankruptcy / receivership",
    "1.04": "Mine safety",
    "1.05": "Material cybersecurity incident",
    "2.01": "Acquisition / disposition of assets",
    "2.02": "Results of operations (earnings)",
    "2.03": "Material direct financial obligation",
    "2.04": "Triggering event for financial obligation",
    "2.05": "Exit / disposal costs",
    "2.06": "Material impairment",
    "3.01": "Delisting / listing-standard notice",
    "3.02": "Unregistered sale of equity",
    "3.03": "Material modification to security-holder rights",
    "4.01": "Change in certifying accountant",
    "4.02": "Non-reliance on prior financial statements",
    "5.01": "Change in control",
    "5.02": "Director / officer departure or appointment",
    "5.03": "Charter / bylaw amendment",
    "5.04": "Trading blackout (benefit plans)",
    "5.05": "Code of ethics amendment / waiver",
    "5.06": "Shell-company status change",
    "5.07": "Shareholder vote results",
    "5.08": "Shareholder director nominations",
    "6.01": "ABS informational / computational material",
    "6.02": "Change of servicer / trustee",
    "6.03": "Change in credit enhancement",
    "6.04": "Failure to make required distribution",
    "6.05": "Securities Act updating disclosure",
    "7.01": "Regulation FD disclosure",
    "8.01": "Other events",
    "9.01": "Financial statements and exhibits",
}

# Radar form -> (category, label).  Forms not listed are skipped:
# the radar is material filings, not the full EDGAR firehose.
RADAR_FORMS = {
    "8-K": ("material_event", "Current report (8-K)"),
    "8-K/A": ("material_event", "Current report amendment (8-K/A)"),
    "SC 13D": ("ownership_stake", "Beneficial ownership >5% — active (13D)"),
    "SC 13D/A": ("ownership_stake", "Beneficial ownership amendment (13D/A)"),
    "SC 13G": ("ownership_stake", "Beneficial ownership >5% — passive (13G)"),
    "SC 13G/A": ("ownership_stake", "Beneficial ownership amendment (13G/A)"),
    "S-1": ("offering_shelf", "Registration statement (S-1)"),
    "S-3": ("offering_shelf", "Shelf registration (S-3)"),
    "S-3ASR": ("offering_shelf", "Automatic shelf registration (S-3ASR)"),
    "424B2": ("offering_shelf", "Prospectus supplement (424B2)"),
    "424B5": ("offering_shelf", "Prospectus supplement (424B5)"),
    "DEF 14A": ("proxy", "Definitive proxy statement (DEF 14A)"),
    "DEFA14A": ("proxy", "Additional proxy material (DEFA14A)"),
    "NT 10-K": ("late_notice", "Late-filing notice — 10-K (NT 10-K)"),
    "NT 10-Q": ("late_notice", "Late-filing notice — 10-Q (NT 10-Q)"),
    "10-K": ("periodic", "Annual report (10-K)"),
    "10-Q": ("periodic", "Quarterly report (10-Q)"),
    "20-F": ("periodic", "Annual report — foreign issuer (20-F)"),
    "6-K": ("material_event", "Foreign issuer report (6-K)"),
    "4/A": ("insider_amendment", "Insider transaction amendment (Form 4/A)"),
    "144": ("planned_sale", "Proposed sale of restricted securities (144)"),
}


def _at(recent: dict, key: str, i: int) -> str:
    arr = (recent or {}).get(key) or []
    return str(arr[i]) if i < len(arr) and arr[i] is not None else ""


def _parse_date(value: str):
    try:
        return date.fromisoformat((value or "")[:10])
    except ValueError:
        return None


def select_form4_filings(cik: int, recent: dict, today: date,
                         window_days: int = WINDOW_DAYS,
                         cap: int = MAX_FORM4_FILINGS) -> dict:
    """Pure: Form 4 filings filed inside the window, newest first.

    Returns {filings, in_window, truncated, any_form4_in_feed}.
    ``in_window`` counts every Form 4 in the window even when the
    parse cap truncates the list actually fetched.
    """
    cutoff = today - timedelta(days=window_days)
    forms = (recent or {}).get("form") or []
    filings = []
    in_window = 0
    any_form4 = False
    for i, form in enumerate(forms):
        if form != "4":
            continue
        any_form4 = True
        filed = _parse_date(_at(recent, "filingDate", i))
        if filed is None or filed < cutoff or filed > today + timedelta(days=1):
            continue
        acc = _at(recent, "accessionNumber", i)
        primary = _at(recent, "primaryDocument", i)
        if not acc or not primary:
            continue
        in_window += 1
        if len(filings) >= cap:
            continue
        # Primary document is the XSL-rendered view
        # (xslF345X06/form4.xml); the raw ownership XML is the
        # same path without the xsl prefix directory.
        raw = primary.split("/", 1)[1] if "/" in primary else primary
        filings.append({
            "accession": acc,
            "filed_date": filed.isoformat(),
            "primary_document": primary,
            "url": filing_url(cik, acc, primary),
            "xml_url": filing_url(cik, acc, raw),
        })
    return {
        "filings": filings,
        "in_window": in_window,
        "truncated": in_window > len(filings),
        "any_form4_in_feed": any_form4,
    }


def pick_radar_filings(cik: int, recent: dict, today: date,
                       radar_days: int = RADAR_DAYS,
                       cap: int = MAX_RADAR_FILINGS) -> list:
    """Pure: material filings from the last ``radar_days`` days,
    newest first, with 8-K item numbers decoded."""
    cutoff = today - timedelta(days=radar_days)
    forms = (recent or {}).get("form") or []
    out = []
    for i, form in enumerate(forms):
        meta = RADAR_FORMS.get(form)
        if meta is None:
            continue
        filed = _parse_date(_at(recent, "filingDate", i))
        if filed is None or filed < cutoff or filed > today + timedelta(days=1):
            continue
        acc = _at(recent, "accessionNumber", i)
        primary = _at(recent, "primaryDocument", i)
        if not acc or not primary:
            continue
        items = []
        for code in _at(recent, "items", i).split(","):
            code = code.strip()
            if code:
                items.append({"code": code,
                              "label": ITEM_8K_LABELS.get(code, "8-K item " + code)})
        out.append({
            "form": form,
            "category": meta[0],
            "label": meta[1],
            "filed_date": filed.isoformat(),
            "report_date": _at(recent, "reportDate", i),
            "items": items,
            "accession": acc,
            "primary_document": primary,
            "url": filing_url(cik, acc, primary),
        })
        if len(out) >= cap:
            break
    return out


def _text(el, path: str) -> str:
    if el is None:
        return ""
    node = el.find(path)
    if node is None or node.text is None:
        return ""
    return node.text.strip()


def _value(el, path: str) -> str:
    """Form 4 wraps most leaf values in <value>…</value>."""
    return _text(el, path + "/value") or _text(el, path)


def _num(raw: str):
    try:
        value = float(str(raw).replace(",", ""))
    except (TypeError, ValueError):
        return None
    return value


def _flag(raw: str) -> bool:
    return raw.strip().lower() in {"1", "true", "y", "yes"}


def parse_form4_xml(raw: bytes, filing: dict) -> list:
    """Parse one Form 4 ownership XML into transaction rows.

    Non-derivative table only.  Raises ValueError on unparseable
    or oversized input; the caller counts it as a parse failure
    and discloses the count rather than dropping it silently.
    """
    if len(raw) > MAX_XML_BYTES:
        raise ValueError("oversized_form4")
    head = raw[:4096].lower()
    if b"<!doctype" in head or b"<!entity" in head:
        raise ValueError("doctype_not_allowed")
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as exc:
        raise ValueError("unparseable_form4") from exc
    if root.tag.rsplit("}", 1)[-1] != "ownershipDocument":
        raise ValueError("not_ownership_document")

    owners = []
    for owner in root.findall("reportingOwner"):
        rel = owner.find("reportingOwnerRelationship")
        roles = []
        is_director = _flag(_text(rel, "isDirector"))
        is_officer = _flag(_text(rel, "isOfficer"))
        is_ten = _flag(_text(rel, "isTenPercentOwner"))
        is_other = _flag(_text(rel, "isOther"))
        if is_director:
            roles.append("Director")
        if is_officer:
            roles.append("Officer")
        if is_ten:
            roles.append("10% owner")
        if is_other:
            roles.append(_text(rel, "otherText") or "Other")
        owners.append({
            "name": _text(owner, "reportingOwnerId/rptOwnerName"),
            "roles": roles,
            "officer_title": _text(rel, "officerTitle"),
            "is_director": is_director,
            "is_officer": is_officer,
            "is_ten_percent_owner": is_ten,
        })
    if not owners:
        owners = [{"name": "", "roles": [], "officer_title": "",
                   "is_director": False, "is_officer": False,
                   "is_ten_percent_owner": False}]

    aff = _text(root, "aff10b5One")
    footnotes = " ".join(
        (fn.text or "") for fn in root.findall("footnotes/footnote"))
    if aff:
        plan = _flag(aff)
    elif "10b5-1" in footnotes:
        plan = True
    else:
        plan = None

    rows = []
    table = root.find("nonDerivativeTable")
    if table is None:
        return rows
    for txn in table.findall("nonDerivativeTransaction"):
        code = _value(txn, "transactionCoding/transactionCode").upper()
        shares = _num(_value(txn, "transactionAmounts/transactionShares"))
        price = _num(_value(txn, "transactionAmounts/transactionPricePerShare"))
        if price is not None and price <= 0:
            price = None
        value = round(shares * price, 2) if (shares is not None and price) else None
        for owner in owners:
            rows.append({
                "date": _value(txn, "transactionDate")[:10],
                "filed_date": filing.get("filed_date", ""),
                "insider": owner["name"],
                "roles": list(owner["roles"]),
                "officer_title": owner["officer_title"],
                "is_director": owner["is_director"],
                "is_officer": owner["is_officer"],
                "is_ten_percent_owner": owner["is_ten_percent_owner"],
                "code": code,
                "code_label": CODE_LABELS.get(code, "Transaction code " + (code or "?")),
                "category": CODE_CATEGORIES.get(code, "other"),
                "security": _value(txn, "securityTitle"),
                "shares": shares,
                "price": price,
                "value": value,
                "acquired_disposed": _value(
                    txn, "transactionAmounts/transactionAcquiredDisposedCode").upper(),
                "shares_owned_after": _num(_value(
                    txn, "postTransactionAmounts/sharesOwnedFollowingTransaction")),
                "direct_or_indirect": _value(
                    txn, "ownershipNature/directOrIndirectOwnership").upper(),
                "plan_10b5_1": plan,
                "accession": filing.get("accession", ""),
                "url": filing.get("url", ""),
                "xml_url": filing.get("xml_url", ""),
            })
    return rows


def _side_totals(rows: list) -> dict:
    return {
        "transactions": len(rows),
        "shares": round(sum(r["shares"] or 0 for r in rows), 4),
        "value": round(sum(r["value"] or 0 for r in rows), 2),
        "insiders": len({r["insider"] for r in rows if r["insider"]}),
    }


def _cluster_windows(rows: list, direction: str) -> list:
    """Rolling 30-day windows with >=3 distinct insiders trading
    the same open-market direction.  Greedy non-overlapping,
    strongest (most insiders, then most value) first."""
    dated = sorted(
        (r for r in rows if _parse_date(r["date"])),
        key=lambda r: r["date"])
    candidates = []
    for i, start_row in enumerate(dated):
        start = _parse_date(start_row["date"])
        window = [r for r in dated[i:]
                  if (_parse_date(r["date"]) - start).days <= CLUSTER_WINDOW_DAYS]
        insiders = sorted({r["insider"] for r in window if r["insider"]})
        if len(insiders) >= CLUSTER_MIN_INSIDERS:
            candidates.append({
                "start": start.isoformat(),
                "end": max(r["date"] for r in window),
                "direction": direction,
                "insiders": insiders,
                "transactions": len(window),
                "value": round(sum(r["value"] or 0 for r in window), 2),
                "_span": (start, _parse_date(max(r["date"] for r in window))),
            })
    candidates.sort(key=lambda c: (-len(c["insiders"]), -c["value"], c["start"]))
    chosen = []
    for cand in candidates:
        s, e = cand["_span"]
        if any(not (e < cs or s > ce) for cs, ce in (c["_span"] for c in chosen)):
            continue
        chosen.append(cand)
        if len(chosen) >= MAX_CLUSTERS:
            break
    for cand in chosen:
        cand.pop("_span", None)
    chosen.sort(key=lambda c: c["start"], reverse=True)
    return chosen


def build_radar_payload(ticker: str, company_name: str, cik,
                        selection: dict, transactions: list,
                        parse_failures: int, radar: list,
                        today: date) -> dict:
    """Pure aggregation over parsed Form 4 rows + radar filings."""
    transactions = sorted(transactions,
                          key=lambda r: (r["date"], r["filed_date"]),
                          reverse=True)
    buys = [r for r in transactions if r["category"] == "open_market_buy"]
    sells = [r for r in transactions if r["category"] == "open_market_sell"]
    buy_totals = _side_totals(buys)
    sell_totals = _side_totals(sells)
    ratio = (round(buy_totals["value"] / sell_totals["value"], 4)
             if sell_totals["value"] > 0 else None)

    monthly_map = {}
    cursor = date(today.year, today.month, 1)
    months = []
    for _ in range(12):
        months.append(cursor.strftime("%Y-%m"))
        cursor = (date(cursor.year - 1, 12, 1) if cursor.month == 1
                  else date(cursor.year, cursor.month - 1, 1))
    for month in reversed(months):
        monthly_map[month] = {"month": month, "buy_value": 0.0,
                              "sell_value": 0.0, "buy_transactions": 0,
                              "sell_transactions": 0}
    for row in buys + sells:
        bucket = monthly_map.get(row["date"][:7])
        if bucket is None:
            continue
        side = "buy" if row["category"] == "open_market_buy" else "sell"
        bucket[side + "_value"] = round(bucket[side + "_value"] + (row["value"] or 0), 2)
        bucket[side + "_transactions"] += 1

    insiders_map = {}
    for row in transactions:
        name = row["insider"] or "(unnamed reporting owner)"
        entry = insiders_map.setdefault(name, {
            "name": name, "roles": [], "officer_title": "",
            "is_director": False, "is_officer": False,
            "is_ten_percent_owner": False,
            "buy_value": 0.0, "sell_value": 0.0,
            "buy_shares": 0.0, "sell_shares": 0.0,
            "transactions": 0, "last_date": "",
        })
        for role in row["roles"]:
            if role not in entry["roles"]:
                entry["roles"].append(role)
        entry["officer_title"] = entry["officer_title"] or row["officer_title"]
        entry["is_director"] = entry["is_director"] or row["is_director"]
        entry["is_officer"] = entry["is_officer"] or row["is_officer"]
        entry["is_ten_percent_owner"] = (
            entry["is_ten_percent_owner"] or row["is_ten_percent_owner"])
        entry["transactions"] += 1
        if row["date"] > entry["last_date"]:
            entry["last_date"] = row["date"]
        if row["category"] == "open_market_buy":
            entry["buy_value"] = round(entry["buy_value"] + (row["value"] or 0), 2)
            entry["buy_shares"] = round(entry["buy_shares"] + (row["shares"] or 0), 4)
        elif row["category"] == "open_market_sell":
            entry["sell_value"] = round(entry["sell_value"] + (row["value"] or 0), 2)
            entry["sell_shares"] = round(entry["sell_shares"] + (row["shares"] or 0), 4)
    insiders = sorted(insiders_map.values(),
                      key=lambda e: (-(e["buy_value"] + e["sell_value"]),
                                     e["name"]))
    for entry in insiders:
        entry["net_value"] = round(entry["buy_value"] - entry["sell_value"], 2)

    if transactions:
        insider_status = "ok"
        insider_message = None
    elif selection["any_form4_in_feed"]:
        insider_status = "none_in_window"
        insider_message = (
            "No Form 4 insider transactions were filed in the last "
            f"{WINDOW_DAYS} days. The filing radar below still shows "
            "recent material filings.")
    else:
        insider_status = "no_form4_in_recent_feed"
        insider_message = (
            "No Form 4 filings appear in this company's SEC "
            "recent-filings feed. Foreign private issuers generally "
            "report on Form 6-K/20-F and are not subject to Section 16 "
            "Form 4 reporting, so insider transactions may not be "
            "disclosed this way. The filing radar below still shows "
            "recent material filings.")

    limitations = [
        "Headline totals count only open-market purchases (code P) and "
        "sales (code S) from the Form 4 non-derivative table. Grants, "
        "option exercises, tax withholding and gifts are shown in their "
        "own categories and never added to the open-market totals.",
        "Transaction value is shares x reported price per share. Rows "
        "with no positive reported price carry no value (shown as —), "
        "never $0.",
        "The derivative table is excluded; an option exercise is "
        "counted once, as its non-derivative share acquisition.",
        "Form 4/A amendments appear on the filing radar but are not "
        "re-counted, so an amendment cannot double-count its original. "
        "If an amendment corrected a transaction, the original figures "
        "here may differ from the corrected filing — check the source.",
        "10b5-1 flags come from the filing's aff10b5One checkbox or a "
        "10b5-1 footnote mention; absence of a flag does not prove a "
        "trade was discretionary.",
        "This is filed evidence, not a verdict: insider sales are "
        "common for diversification, tax and pre-planned reasons, and "
        "nothing here is investment advice.",
    ]
    if selection["truncated"]:
        limitations.insert(0,
            f"{selection['in_window']} Form 4 filings were filed in the "
            f"window; only the newest {len(selection['filings'])} were "
            "parsed (cap). Totals cover the parsed filings, not the "
            "full window.")
    if parse_failures:
        limitations.insert(0,
            f"{parse_failures} Form 4 filing(s) could not be fetched or "
            "parsed and are excluded from the totals; the count is "
            "disclosed in the coverage line.")

    return {
        "status": "ok",
        "ticker": ticker,
        "company_name": company_name,
        "cik": cik,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "window": {
            "days": WINDOW_DAYS,
            "from": (today - timedelta(days=WINDOW_DAYS)).isoformat(),
            "to": today.isoformat(),
            "form4_filings_in_window": selection["in_window"],
            "form4_filings_scanned": len(selection["filings"]),
            "form4_filings_parsed": len(selection["filings"]) - parse_failures,
            "form4_parse_failures": parse_failures,
            "truncated": selection["truncated"],
            "cap": MAX_FORM4_FILINGS,
            "parsed_from": (min(f["filed_date"] for f in selection["filings"])
                            if selection["filings"] else None),
            "parsed_to": (max(f["filed_date"] for f in selection["filings"])
                          if selection["filings"] else None),
        },
        "insider_status": insider_status,
        "insider_message": insider_message,
        "summary": {
            "open_market_buys": buy_totals,
            "open_market_sells": sell_totals,
            "net_open_market_value": round(
                buy_totals["value"] - sell_totals["value"], 2),
            "buy_sell_value_ratio": ratio,
            "distinct_insiders": len(insiders_map),
            "latest_transaction_date": transactions[0]["date"] if transactions else None,
            "planned_10b5_1_transactions": sum(
                1 for r in transactions if r["plan_10b5_1"] is True),
            "other_code_transactions": len(transactions) - len(buys) - len(sells),
            "cluster_windows": (_cluster_windows(buys, "buy")
                                + _cluster_windows(sells, "sell")),
        },
        "monthly": [monthly_map[m] for m in sorted(monthly_map)],
        "insiders": insiders,
        "transactions": transactions,
        "radar": radar,
        "limitations": limitations,
        "source": {
            "description": (
                "SEC EDGAR submissions feed plus the raw ownership XML "
                "of each Form 4 filing; every transaction row links to "
                "its filing."),
        },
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
        "transactions": [],
        "radar": [],
        "limitations": [],
    }


async def _fetch_form4(filing: dict, semaphore: asyncio.Semaphore):
    async with semaphore:
        try:
            raw = await fetch_bytes(
                filing["xml_url"], headers={"User-Agent": edgar_mod.UA},
                timeout=25)
            return parse_form4_xml(raw, filing), None
        except Exception as exc:  # noqa: BLE001 - counted, disclosed
            return [], exc


async def _fetch_all_form4(filings: list):
    """Fetch+parse every filing; one spaced retry pass for failures.

    A single retry pass at lower concurrency recovers transiently
    throttled fetches (SEC rate-limits the Workers' shared egress
    IPs); anything still failing is counted and disclosed, never
    silently dropped.  The filing cap keeps total subrequests —
    including retries — inside the Workers limit.
    """
    semaphore = asyncio.Semaphore(FETCH_CONCURRENCY)
    results = await asyncio.gather(*(
        _fetch_form4(filing, semaphore) for filing in filings))
    transactions = []
    failed = []
    for filing, (rows, exc) in zip(filings, results):
        if exc is not None:
            failed.append(filing)
        transactions.extend(rows)
    if failed:
        await asyncio.sleep(2)
        retry_semaphore = asyncio.Semaphore(2)
        retry_results = await asyncio.gather(*(
            _fetch_form4(filing, retry_semaphore) for filing in failed))
        still_failed = 0
        for rows, exc in retry_results:
            if exc is not None:
                still_failed += 1
            transactions.extend(rows)
        return transactions, still_failed
    return transactions, 0

async def insider_radar_for_ticker(ticker: str) -> dict:
    """Fetch submissions, parse recent Form 4 XML, aggregate."""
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
        submissions = await _submissions(facts["cik_padded"])
        recent = ((submissions or {}).get("filings") or {}).get("recent") or {}
        today = datetime.now(timezone.utc).date()
        selection = select_form4_filings(cik, recent, today)
        radar = pick_radar_filings(cik, recent, today)

        transactions, parse_failures = await _fetch_all_form4(
            selection["filings"])
        if selection["filings"] and parse_failures == len(selection["filings"]):
            return _error_payload(
                normalized, "sec_upstream_error",
                "SEC EDGAR Form 4 documents could not be fetched right "
                "now. Retry shortly.", retryable=True)

        payload = build_radar_payload(
            normalized, facts.get("company_name", ""), cik,
            selection, transactions, parse_failures, radar, today)
        payload["source"]["submissions_url"] = (
            f"https://data.sec.gov/submissions/CIK{facts['cik_padded']}.json")
        return payload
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
    except Exception:
        return _error_payload(
            normalized, "insider_radar_error",
            "Insider & Filing Radar could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_insider_radar_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def insider_radar_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Filing Diff)."""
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
        task = asyncio.create_task(insider_radar_for_ticker(normalized))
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

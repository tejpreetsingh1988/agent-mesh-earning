"""Material Events Atlas — three years of 8-Ks, decoded.

A tracker/discovery lab, distinct in kind from the XBRL anatomy
labs and deeper than Filing Cadence's 12-month 8-K item mix: it
reads only the SEC submissions feed (recent block plus, when
needed to reach the trailing-three-year window, up to
MAX_ARCHIVE_FILES archive blocks listed in filings.files — a
bounded, disclosed number of extra subrequests), extracts every
8-K / 8-K/A in the window, decodes its item codes into a
plain-English category taxonomy, and links every event to its
SEC document and filing index.

Honesty bounds are part of the contract:
- The requested window is the trailing WINDOW_DAYS days.  If the
  feed blocks actually fetched do not reach back to the window
  start (very frequent filer, archive cap hit, archive fetch
  failed), the payload says so and names the exact range scanned
  — completeness is never faked.
- Exhibits-only 8-Ks (Item 9.01 and nothing else) and 8-Ks with
  no item codes in the feed are counted and listed separately;
  they are not counted as material-event headlines.
- One filing can belong to several categories (e.g. Item 5.03 is
  both governance and capital structure), so category counts can
  sum to more than the event count; that is disclosed.
- Foreign private issuers filing 6-Ks get a clearly labelled
  uncategorised 6-K list: 6-Ks carry no item codes in the feed,
  so no categories are invented for them.
- Flags are deterministic questions with disclosed thresholds,
  never a score or verdict.
"""
from __future__ import annotations

import asyncio
import re
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from statistics import median

from .async_tools import _submissions, async_get_company_facts
from .edgar import UA as EDGAR_UA
from .filings import filing_url
from .insider_radar import ITEM_8K_LABELS
from .worker_http import WorkerHTTPError, fetch_json

__all__ = [
    "build_material_events_payload",
    "material_events_cached",
    "material_events_for_ticker",
    "CATEGORIES",
    "ITEM_CATEGORY",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
ARCHIVE_NAME_RE = re.compile(r"CIK\d{10}-submissions-\d{3}\.json")
WINDOW_DAYS = 3 * 365
MAX_ARCHIVE_FILES = 4
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

# Flag thresholds (disclosed in the payload and on the page).
LEADERSHIP_CLUSTER_MIN = 3        # Item 5.02 filings in 12 months
LEADERSHIP_CLUSTER_DAYS = 365
IMPAIRMENT_RECENT_DAYS = 365      # Item 2.06 within this window
BURST_WINDOW_DAYS = 90
BURST_MIN_EVENTS = 8              # headline events in any 90 days
BURST_BASELINE_MULTIPLE = 2.0     # and > this x the window average
SILENCE_DAYS = 180                # no headline 8-K for this long

# Category taxonomy.  Order is display order.  An item code maps
# to every category listed for it in ITEM_CATEGORY below.
CATEGORIES = [
    {"id": "agreements", "label": "Agreements & deals",
     "description": "Material agreements entered or ended, and "
                    "acquisitions or dispositions of assets."},
    {"id": "results_guidance", "label": "Results & guidance",
     "description": "Earnings releases (Item 2.02) and Regulation "
                    "FD disclosures (Item 7.01), where guidance "
                    "is often furnished."},
    {"id": "leadership_governance", "label": "Leadership & governance",
     "description": "Director and officer departures or "
                    "appointments, charter/bylaw changes, and "
                    "shareholder vote results."},
    {"id": "impairments_restructuring",
     "label": "Impairments & restructuring",
     "description": "Material impairments and exit/disposal "
                    "(restructuring) costs."},
    {"id": "capital_listings", "label": "Capital & listings",
     "description": "Debt obligations, delisting or listing-"
                    "standard notices, equity sales, security-"
                    "holder rights, and control changes."},
    {"id": "controls_restatements",
     "label": "Controls & restatements",
     "description": "Auditor changes and Item 4.02 non-reliance "
                    "on prior financial statements."},
    {"id": "cybersecurity", "label": "Cybersecurity",
     "description": "Material cybersecurity incidents "
                    "(Item 1.05)."},
    {"id": "bankruptcy_exit", "label": "Bankruptcy / exit",
     "description": "Bankruptcy or receivership (Item 1.03)."},
    {"id": "other", "label": "Other events",
     "description": "Item 8.01 other events and remaining "
                    "standard items that fit no category above."},
]
CATEGORY_IDS = [c["id"] for c in CATEGORIES]

ITEM_CATEGORY = {
    "1.01": ["agreements"],
    "1.02": ["agreements"],
    "1.03": ["bankruptcy_exit"],
    "1.04": ["other"],
    "1.05": ["cybersecurity"],
    "2.01": ["agreements"],
    "2.02": ["results_guidance"],
    "2.03": ["capital_listings"],
    "2.04": ["capital_listings"],
    "2.05": ["impairments_restructuring"],
    "2.06": ["impairments_restructuring"],
    "3.01": ["capital_listings"],
    "3.02": ["capital_listings"],
    "3.03": ["capital_listings"],
    "4.01": ["controls_restatements"],
    "4.02": ["controls_restatements"],
    "5.01": ["capital_listings"],
    "5.02": ["leadership_governance"],
    "5.03": ["leadership_governance", "capital_listings"],
    "5.04": ["capital_listings"],
    "5.05": ["leadership_governance"],
    "5.06": ["capital_listings"],
    "5.07": ["leadership_governance"],
    "5.08": ["leadership_governance"],
    "6.01": ["capital_listings"],
    "6.02": ["capital_listings"],
    "6.03": ["capital_listings"],
    "6.04": ["capital_listings"],
    "6.05": ["capital_listings"],
    "7.01": ["results_guidance"],
    "8.01": ["other"],
    # 9.01 is exhibits only — handled separately, never a headline.
}


def _at(block: dict, key: str, i: int) -> str:
    arr = (block or {}).get(key) or []
    return str(arr[i]) if i < len(arr) and arr[i] is not None else ""


def _parse_date(value: str):
    try:
        return date.fromisoformat((value or "")[:10])
    except ValueError:
        return None


def _items(raw: str) -> list:
    out = []
    for code in (raw or "").split(","):
        code = code.strip()
        if code:
            out.append({"code": code,
                        "label": ITEM_8K_LABELS.get(
                            code, "8-K item " + code)})
    return out


def _rows_from_block(cik: int, block: dict) -> list:
    """Every filing in one submissions block (recent or archive)
    as a row dict.  Rows without a parseable filed date are
    dropped; rows without accession/primary document keep an
    empty url rather than a guessed one."""
    forms = (block or {}).get("form") or []
    rows = []
    for i, form in enumerate(forms):
        filed = _parse_date(_at(block, "filingDate", i))
        if filed is None:
            continue
        acc = _at(block, "accessionNumber", i)
        primary = _at(block, "primaryDocument", i)
        url = filing_url(cik, acc, primary) if acc and primary else ""
        index_url = ""
        if acc:
            index_url = (
                f"https://www.sec.gov/Archives/edgar/data/{cik}/"
                f"{acc.replace('-', '')}/{acc}-index.htm")
        rows.append({
            "form": str(form or ""),
            "filed_date": filed.isoformat(),
            "report_date": _at(block, "reportDate", i)[:10],
            "accession": acc,
            "primary_document": primary,
            "primary_doc_description":
                _at(block, "primaryDocDescription", i),
            "items": _items(_at(block, "items", i)),
            "url": url,
            "index_url": index_url,
            "_filed": filed,
        })
    return rows


def _event_from_row(row: dict) -> dict:
    codes = [it["code"] for it in row["items"]]
    material_codes = [c for c in codes if c != "9.01"]
    categories = []
    for code in material_codes:
        for cat in ITEM_CATEGORY.get(code, ["other"]):
            if cat not in categories:
                categories.append(cat)
    categories.sort(key=CATEGORY_IDS.index)
    exhibits_only = bool(codes) and not material_codes
    return {
        "form": row["form"],
        "is_amendment": row["form"].endswith("/A"),
        "filed_date": row["filed_date"],
        "report_date": row["report_date"],
        "accession": row["accession"],
        "primary_document": row["primary_document"],
        "primary_doc_description": row["primary_doc_description"],
        "items": row["items"],
        "item_codes": codes,
        "categories": categories,
        "exhibits_only": exhibits_only,
        "no_item_codes": not codes,
        "is_headline": bool(material_codes),
        "url": row["url"],
        "index_url": row["index_url"],
        "_filed": row["_filed"],
    }


def _public(event: dict) -> dict:
    return {k: v for k, v in event.items() if not k.startswith("_")}


def _median_or_none(values: list):
    vals = [v for v in values if v is not None]
    if not vals:
        return None
    med = median(vals)
    return int(med) if float(med).is_integer() else round(float(med), 1)


def _latest(events: list, predicate):
    for ev in events:  # newest first
        if predicate(ev):
            return ev
    return None


def _spotlight(events: list, predicate) -> dict:
    matched = [ev for ev in events if predicate(ev)]
    latest = matched[0] if matched else None
    return {
        "count": len(matched),
        "latest_filed_date": latest["filed_date"] if latest else None,
        "latest_url": latest["url"] if latest else None,
        "latest_index_url": latest["index_url"] if latest else None,
        "latest_accession": latest["accession"] if latest else None,
        "latest_items": latest["items"] if latest else [],
    }


def _burst(events: list, window_days_actual: int):
    """Largest headline-event count in any BURST_WINDOW_DAYS
    sliding window, with the window-average baseline.  Returns
    (count, start_date, baseline_expected) or (0, None, x)."""
    dates = sorted(ev["_filed"] for ev in events)
    if not dates:
        return 0, None, 0.0
    baseline = len(dates) * BURST_WINDOW_DAYS / max(window_days_actual, 1)
    best, best_start, j = 0, None, 0
    for i, start in enumerate(dates):
        if j < i:
            j = i
        while j < len(dates) and \
                (dates[j] - start).days < BURST_WINDOW_DAYS:
            j += 1
        if j - i > best:
            best, best_start = j - i, start
    return best, best_start, round(baseline, 1)


def _build_flags(headline: list, today: date,
                 window_days_actual: int) -> list:
    flags = []

    def add(fid, title, question, detail, ev=None):
        flags.append({
            "id": fid, "title": title, "question": question,
            "detail": detail,
            "filed_date": ev["filed_date"] if ev else None,
            "url": ev["url"] if ev else None,
            "index_url": ev["index_url"] if ev else None,
            "accession": ev["accession"] if ev else None,
        })

    non_reliance = [ev for ev in headline if "4.02" in ev["item_codes"]]
    if non_reliance:
        add("non_reliance_402",
            "Item 4.02 non-reliance in the window",
            "Which prior financial statements can no longer be "
            "relied on, and have corrected filings replaced them?",
            f"{len(non_reliance)} Item 4.02 filing(s) in the "
            f"window; newest filed "
            f"{non_reliance[0]['filed_date']}. Non-reliance means "
            "previously issued statements should not be relied "
            "on — read the filing before trusting older numbers.",
            non_reliance[0])

    cutoff = today - timedelta(days=LEADERSHIP_CLUSTER_DAYS)
    leadership_recent = [ev for ev in headline
                         if "5.02" in ev["item_codes"]
                         and ev["_filed"] > cutoff]
    if len(leadership_recent) >= LEADERSHIP_CLUSTER_MIN:
        add("leadership_cluster",
            "Leadership-change cluster",
            "Is this planned succession, or is the executive "
            "team turning over faster than the strategy?",
            f"{len(leadership_recent)} Item 5.02 director/officer "
            f"filings in the last {LEADERSHIP_CLUSTER_DAYS} days "
            f"(threshold: {LEADERSHIP_CLUSTER_MIN} or more). "
            "Item 5.02 covers appointments as well as departures "
            "— open them to see which.",
            leadership_recent[0])

    impairment_cutoff = today - timedelta(days=IMPAIRMENT_RECENT_DAYS)
    impairments = [ev for ev in headline
                   if "2.06" in ev["item_codes"]
                   and ev["_filed"] > impairment_cutoff]
    if impairments:
        add("recent_impairment",
            "Material impairment in the last 12 months",
            "What was written down, by how much, and was it a "
            "one-off or a sign the asset base was overvalued?",
            f"{len(impairments)} Item 2.06 impairment filing(s) "
            f"in the last {IMPAIRMENT_RECENT_DAYS} days; newest "
            f"filed {impairments[0]['filed_date']}.",
            impairments[0])

    cyber = [ev for ev in headline if "1.05" in ev["item_codes"]]
    if cyber:
        add("cybersecurity_incident",
            "Material cybersecurity incident disclosed",
            "What was accessed, what did remediation cost, and "
            "did later filings update the impact?",
            f"{len(cyber)} Item 1.05 filing(s) in the window; "
            f"newest filed {cyber[0]['filed_date']}. Item 1.05 "
            "is filed only when an incident is judged material.",
            cyber[0])

    delisting = [ev for ev in headline if "3.01" in ev["item_codes"]]
    if delisting:
        add("delisting_notice",
            "Delisting / listing-standard notice",
            "Which listing standard was breached, was it cured, "
            "and is the listing still at risk?",
            f"{len(delisting)} Item 3.01 filing(s) in the "
            f"window; newest filed {delisting[0]['filed_date']}.",
            delisting[0])

    auditor = [ev for ev in headline if "4.01" in ev["item_codes"]]
    if auditor:
        add("auditor_change",
            "Auditor change in the window",
            "Why did the certifying accountant change — fees, "
            "rotation, or a disagreement disclosed in the filing?",
            f"{len(auditor)} Item 4.01 filing(s) in the window; "
            f"newest filed {auditor[0]['filed_date']}.",
            auditor[0])

    bankruptcy = [ev for ev in headline if "1.03" in ev["item_codes"]]
    if bankruptcy:
        add("bankruptcy",
            "Bankruptcy / receivership filing",
            "What proceedings were filed, and what happened to "
            "the listing and the equity?",
            f"{len(bankruptcy)} Item 1.03 filing(s) in the "
            f"window; newest filed {bankruptcy[0]['filed_date']}.",
            bankruptcy[0])

    count, start, baseline = _burst(headline, window_days_actual)
    if count >= BURST_MIN_EVENTS and \
            count > BURST_BASELINE_MULTIPLE * baseline:
        add("event_burst",
            "Material-event burst",
            "What was happening in that quarter — a deal, a "
            "restructuring, a leadership reset — that needed "
            "this many current reports?",
            f"{count} headline 8-Ks in the {BURST_WINDOW_DAYS} "
            f"days from {start.isoformat()}, against a window "
            f"average of about {baseline} per "
            f"{BURST_WINDOW_DAYS} days (threshold: at least "
            f"{BURST_MIN_EVENTS} and more than "
            f"{BURST_BASELINE_MULTIPLE:g}x the average).")

    if headline:
        days_since = (today - headline[0]["_filed"]).days
        if days_since > SILENCE_DAYS:
            add("event_silence",
                "No headline 8-K for over six months",
                "Is the business genuinely quiet, or are material "
                "developments being disclosed somewhere other "
                "than Form 8-K?",
                f"Newest headline 8-K was filed "
                f"{headline[0]['filed_date']} ({days_since} days "
                f"ago; threshold: more than {SILENCE_DAYS} days). "
                "Earnings releases alone would normally break "
                "this silence, so check how results are furnished.",
                headline[0])
    return flags


def build_material_events_payload(ticker: str, company_name: str,
                                  cik: int, submissions: dict,
                                  archive_blocks: list | None = None,
                                  archive_meta: dict | None = None,
                                  today: date | None = None) -> dict:
    today = today or datetime.now(timezone.utc).date()
    filings = (submissions or {}).get("filings") or {}
    recent = filings.get("recent") or {}
    archive_files = filings.get("files") or []
    archive_blocks = archive_blocks or []
    archive_meta = archive_meta or {}

    rows = _rows_from_block(cik, recent)
    for block in archive_blocks:
        rows.extend(_rows_from_block(cik, block))
    # Dedupe by accession (blocks should not overlap, but a
    # re-filed archive boundary must never double-count), newest
    # first.
    seen, unique = set(), []
    for row in rows:
        key = row["accession"] or (
            row["form"], row["filed_date"], row["primary_document"])
        if key in seen:
            continue
        seen.add(key)
        unique.append(row)
    rows = sorted(unique, key=lambda r: r["_filed"], reverse=True)

    window_from = today - timedelta(days=WINDOW_DAYS)
    oldest_scanned = rows[-1]["_filed"] if rows else None
    newest_scanned = rows[0]["_filed"] if rows else None
    # Truncated when the scanned range does not reach the window
    # start AND older archive history exists that was not read.
    archives_unfetched = archive_meta.get(
        "archives_unfetched_overlapping")
    if archives_unfetched is None:
        archives_unfetched = max(
            0, len(archive_files) - len(archive_blocks))
    truncated = bool(
        oldest_scanned and oldest_scanned > window_from
        and archives_unfetched > 0)
    actual_from = max(window_from, oldest_scanned) \
        if oldest_scanned else window_from
    window_days_actual = max((today - actual_from).days, 1)

    in_window = [r for r in rows
                 if window_from < r["_filed"] <= today]
    eightk = [_event_from_row(r) for r in in_window
              if r["form"] in ("8-K", "8-K/A")]
    headline = [ev for ev in eightk if ev["is_headline"]]
    exhibits_only = [ev for ev in eightk if ev["exhibits_only"]]
    no_items = [ev for ev in eightk if ev["no_item_codes"]]
    sixk = [r for r in in_window if r["form"] == "6-K"]
    has_periodic = any(r["form"] in ("10-Q", "10-K") for r in rows)
    has_foreign_annual = any(r["form"] in ("20-F", "40-F")
                             for r in rows)

    if eightk or has_periodic:
        filer_kind = "domestic"
    elif sixk or has_foreign_annual:
        filer_kind = "foreign"
    else:
        filer_kind = "unknown"

    by_category = []
    for cat in CATEGORIES:
        matched = [ev for ev in headline
                   if cat["id"] in ev["categories"]]
        latest = matched[0] if matched else None
        by_category.append({
            **cat,
            "item_codes": sorted(
                code for code, cats in ITEM_CATEGORY.items()
                if cat["id"] in cats),
            "count": len(matched),
            "count_trailing_12m": len(
                [ev for ev in matched
                 if ev["_filed"] > today - timedelta(days=365)]),
            "latest_filed_date":
                latest["filed_date"] if latest else None,
            "days_since_latest":
                (today - latest["_filed"]).days if latest else None,
            "latest_url": latest["url"] if latest else None,
            "latest_index_url":
                latest["index_url"] if latest else None,
        })

    by_year_counter = Counter(ev["_filed"].year for ev in headline)
    by_year = [{"year": year, "count": by_year_counter[year]}
               for year in sorted(by_year_counter, reverse=True)]

    item_counter = Counter()
    for ev in headline:
        for code in ev["item_codes"]:
            if code != "9.01":
                item_counter[code] += 1
    by_item = [{
        "code": code,
        "label": ITEM_8K_LABELS.get(code, "8-K item " + code),
        "categories": ITEM_CATEGORY.get(code, ["other"]),
        "count": count,
    } for code, count in sorted(item_counter.items(),
                                key=lambda kv: (-kv[1], kv[0]))]

    earnings = [ev for ev in headline if "2.02" in ev["item_codes"]]
    earnings_dates = sorted((ev["_filed"] for ev in earnings),
                            reverse=True)
    earnings_gaps = [(a - b).days for a, b in
                     zip(earnings_dates, earnings_dates[1:])]
    leadership = [ev for ev in headline if "5.02" in ev["item_codes"]]
    non_reliance = [ev for ev in headline
                    if "4.02" in ev["item_codes"]]

    summary = {
        "filer_kind": filer_kind,
        "total_headline_events": len(headline),
        "total_8k_filings": len(eightk),
        "exhibits_only_count": len(exhibits_only),
        "no_item_codes_count": len(no_items),
        "amendment_count": len(
            [ev for ev in eightk if ev["is_amendment"]]),
        "events_trailing_12m": len(
            [ev for ev in headline
             if ev["_filed"] > today - timedelta(days=365)]),
        "last_event_date":
            headline[0]["filed_date"] if headline else None,
        "days_since_last_event":
            (today - headline[0]["_filed"]).days if headline else None,
        "earnings_release_count": len(earnings),
        "earnings_median_gap_days": _median_or_none(earnings_gaps),
        "earnings_min_gap_days":
            min(earnings_gaps) if earnings_gaps else None,
        "earnings_max_gap_days":
            max(earnings_gaps) if earnings_gaps else None,
        "leadership_change_count": len(leadership),
        "leadership_latest_date":
            leadership[0]["filed_date"] if leadership else None,
        "non_reliance_count": len(non_reliance),
        "sixk_count_in_window": len(sixk),
    }

    spotlights = {
        "leadership_change": _spotlight(
            headline, lambda ev: "5.02" in ev["item_codes"]),
        "impairment": _spotlight(
            headline, lambda ev: "2.06" in ev["item_codes"]),
        "restructuring": _spotlight(
            headline, lambda ev: "2.05" in ev["item_codes"]),
        "agreements": _spotlight(
            headline, lambda ev: "agreements" in ev["categories"]),
        "earnings": _spotlight(
            headline, lambda ev: "2.02" in ev["item_codes"]),
        "guidance_furnished": _spotlight(
            headline, lambda ev: "7.01" in ev["item_codes"]),
        "cybersecurity": _spotlight(
            headline, lambda ev: "1.05" in ev["item_codes"]),
        "delisting": _spotlight(
            headline, lambda ev: "3.01" in ev["item_codes"]),
        "auditor_change": _spotlight(
            headline, lambda ev: "4.01" in ev["item_codes"]),
        "non_reliance": _spotlight(
            headline, lambda ev: "4.02" in ev["item_codes"]),
    }

    limitations = [
        "Metadata only: this atlas reads the SEC submissions "
        "feed (form, filed date, report date, 8-K item codes, "
        "accession, primary document), never the filing "
        "contents. An item code says what kind of event was "
        "reported, not how large or favourable it was — open "
        "the linked filing for the substance.",
        "Categories are this site's plain-English grouping of "
        "the standard Form 8-K items, stated on the page. One "
        "filing can sit in several categories, so category "
        "counts can sum to more than the headline event count.",
        "Exhibits-only 8-Ks (Item 9.01 alone) and 8-Ks with no "
        "item codes in the feed are counted separately and are "
        "not headline events; they remain listed and linked.",
        "Item 7.01 is labelled 'guidance furnished' in the "
        "spotlights because guidance is often furnished there, "
        "but Regulation FD covers many other disclosures too — "
        "the filing itself says which.",
        "Flags are deterministic questions with disclosed "
        "thresholds. There is no event score and no "
        "recommendation; every flag can have a benign "
        "explanation in the filing itself.",
    ]
    if truncated:
        limitations.insert(0,
            f"The full trailing-three-year window could not be "
            f"scanned for this filer: filings actually scanned "
            f"run from {oldest_scanned.isoformat()} to "
            f"{newest_scanned.isoformat()} "
            f"({len(rows)} filings), and older archive history "
            f"listed by the SEC was not fetched (archive cap of "
            f"{MAX_ARCHIVE_FILES} blocks, or an archive fetch "
            "failed). Counts cover the scanned range only and "
            "may understate the full three years for this very "
            "frequent filer.")
    if not truncated and oldest_scanned \
            and oldest_scanned > window_from:
        limitations.insert(0,
            f"The SEC submissions feed for this CIK begins "
            f"{oldest_scanned.isoformat()} and lists no older "
            "archive files, so the atlas covers "
            f"{oldest_scanned.isoformat()} to "
            f"{today.isoformat()} rather than the full "
            "trailing three years. Earlier events filed under "
            "a predecessor CIK, if any, are not in this feed "
            "and are not shown.")
    if filer_kind == "foreign":
        limitations.insert(0,
            "Foreign private issuer view: this filer reports "
            "material events on Form 6-K, which carries no item "
            "codes in the submissions feed, so the 6-Ks below "
            "are listed uncategorised with their feed "
            "descriptions. No categories are invented for them.")

    base = {
        "ticker": ticker,
        "company_name": company_name
            or (submissions or {}).get("name", ""),
        "cik": int(cik),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "filer_kind": filer_kind,
        "window": {
            "requested_from": window_from.isoformat(),
            "requested_to": today.isoformat(),
            "requested_days": WINDOW_DAYS,
            "actual_from": actual_from.isoformat(),
            "oldest_filing_scanned":
                oldest_scanned.isoformat() if oldest_scanned else None,
            "newest_filing_scanned":
                newest_scanned.isoformat() if newest_scanned else None,
            "filings_scanned": len(rows),
            "archive_files_listed": len(archive_files),
            "archive_files_fetched": len(archive_blocks),
            "archive_fetch_failures":
                archive_meta.get("archive_fetch_failures", 0),
            "history_may_be_truncated": truncated,
        },
        "thresholds": {
            "leadership_cluster_min": LEADERSHIP_CLUSTER_MIN,
            "leadership_cluster_days": LEADERSHIP_CLUSTER_DAYS,
            "impairment_recent_days": IMPAIRMENT_RECENT_DAYS,
            "burst_window_days": BURST_WINDOW_DAYS,
            "burst_min_events": BURST_MIN_EVENTS,
            "burst_baseline_multiple": BURST_BASELINE_MULTIPLE,
            "silence_days": SILENCE_DAYS,
        },
        "summary": summary,
        "categories": by_category,
        "by_year": by_year,
        "by_item": by_item,
        "spotlights": spotlights,
        "events": [_public(ev) for ev in eightk],
        "foreign_events": [{
            "form": r["form"],
            "filed_date": r["filed_date"],
            "report_date": r["report_date"],
            "accession": r["accession"],
            "primary_document": r["primary_document"],
            "primary_doc_description":
                r["primary_doc_description"],
            "url": r["url"],
            "index_url": r["index_url"],
        } for r in sixk],
        "limitations": limitations,
        "source": {
            "description": (
                "SEC EDGAR submissions feed only (form, filed "
                "date, report date, 8-K item codes, accession, "
                "primary document); every event links to its "
                "SEC filing document and filing index."),
        },
    }

    if filer_kind == "unknown":
        return {
            **base,
            "status": "unavailable",
            "error": (
                f"No 8-K current reports and no 6-K foreign "
                f"reports for {ticker} appear in the SEC "
                "submissions feed range scanned, so there is no "
                "material-event history to atlas. This is "
                "expected for funds, trusts, and some holding "
                "structures that report on other forms."),
            "reason": {"code": "no_material_event_history",
                       "message": "No 8-K or 6-K history in the "
                                  "feed range scanned.",
                       "retryable": False},
            "flags": [],
        }

    return {
        **base,
        "status": "ok",
        "flags": _build_flags(headline, today, window_days_actual)
        if filer_kind == "domestic" else [],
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
        "filer_kind": "unknown",
        "error": message,
        "reason": {"code": code, "message": message,
                   "retryable": retryable},
        "window": {"requested_from": None, "requested_to": None,
                   "requested_days": WINDOW_DAYS,
                   "actual_from": None,
                   "oldest_filing_scanned": None,
                   "newest_filing_scanned": None,
                   "filings_scanned": 0,
                   "archive_files_listed": 0,
                   "archive_files_fetched": 0,
                   "archive_fetch_failures": 0,
                   "history_may_be_truncated": False},
        "thresholds": {},
        "summary": None,
        "categories": [],
        "by_year": [],
        "by_item": [],
        "spotlights": {},
        "events": [],
        "foreign_events": [],
        "flags": [],
        "limitations": [],
        "source": {"description": "SEC EDGAR submissions feed."},
    }


async def _fetch_archive_blocks(submissions: dict,
                                today: date) -> tuple:
    """Fetch archive blocks only while they overlap the window
    and the scanned range has not yet reached the window start,
    capped at MAX_ARCHIVE_FILES sequential fetches.  Returns
    (blocks, meta).  A failed archive fetch stops fetching and
    is disclosed, never silently treated as complete."""
    filings = (submissions or {}).get("filings") or {}
    archive_files = filings.get("files") or []
    recent = filings.get("recent") or {}
    window_from = today - timedelta(days=WINDOW_DAYS)

    recent_dates = [d for d in
                    (_parse_date(v)
                     for v in recent.get("filingDate") or [])
                    if d]
    oldest = min(recent_dates) if recent_dates else None
    blocks, failures = [], 0
    unfetched_overlapping = 0
    for entry in archive_files:
        name = str((entry or {}).get("name") or "")
        filing_to = _parse_date(str((entry or {}).get("filingTo") or ""))
        overlaps = filing_to is None or filing_to > window_from
        if not overlaps:
            continue
        if oldest is not None and oldest <= window_from:
            break
        if len(blocks) >= MAX_ARCHIVE_FILES or failures:
            unfetched_overlapping += 1
            continue
        if not ARCHIVE_NAME_RE.fullmatch(name):
            unfetched_overlapping += 1
            continue
        try:
            block = await fetch_json(
                f"https://data.sec.gov/submissions/{name}",
                headers={"User-Agent": EDGAR_UA})
        except Exception:  # noqa: BLE001 - disclosed, not fatal
            failures += 1
            unfetched_overlapping += 1
            continue
        if not isinstance(block, dict) or not block.get("form"):
            failures += 1
            unfetched_overlapping += 1
            continue
        blocks.append(block)
        block_dates = [d for d in
                       (_parse_date(v)
                        for v in block.get("filingDate") or [])
                       if d]
        if block_dates:
            oldest = min(block_dates)
    meta = {
        "archive_fetch_failures": failures,
        "archives_unfetched_overlapping": unfetched_overlapping,
    }
    return blocks, meta


async def material_events_for_ticker(ticker: str) -> dict:
    """Resolve ticker -> CIK, fetch the submissions feed, plus
    bounded archive blocks when needed for three years."""
    normalized = str(ticker or "").strip().upper()
    if not TICKER_RE.fullmatch(normalized):
        raise ValueError("Enter a valid ticker symbol.")
    try:
        facts = await async_get_company_facts(normalized)
        if not isinstance(facts, dict) or facts.get("error"):
            return _error_payload(
                normalized, "ticker_not_found",
                f"{normalized} was not found in SEC EDGAR's "
                "company ticker list. It may be private, "
                "delisted, or use a different SEC ticker.",
                status="unavailable", retryable=False)
        cik = int(facts["cik"])
        submissions = await _submissions(facts["cik_padded"])
        if not isinstance(submissions, dict) \
                or not (submissions.get("filings") or {}):
            return _error_payload(
                normalized, "sec_upstream_error",
                "SEC EDGAR returned no submissions feed for "
                f"{normalized}. Retry shortly.", retryable=True)
        today = datetime.now(timezone.utc).date()
        blocks, meta = await _fetch_archive_blocks(submissions, today)
        payload = build_material_events_payload(
            normalized, facts.get("company_name", ""), cik,
            submissions, archive_blocks=blocks,
            archive_meta=meta, today=today)
        payload["source"]["submissions_url"] = (
            "https://data.sec.gov/submissions/"
            f"CIK{facts['cik_padded']}.json")
        return payload
    except WorkerHTTPError as exc:
        if exc.code == 429:
            return _error_payload(
                normalized, "sec_rate_limited",
                "SEC EDGAR is rate-limiting requests right now. "
                "Wait a moment and retry.", retryable=True)
        return _error_payload(
            normalized, "sec_upstream_error",
            "SEC EDGAR could not be reached or returned an "
            "error. Retry shortly.", retryable=True)
    except (TimeoutError, asyncio.TimeoutError,
            asyncio.CancelledError):
        return _error_payload(
            normalized, "sec_timeout",
            "SEC EDGAR took too long to respond. Retry shortly.",
            retryable=True)
    except ValueError:
        raise
    except Exception:  # noqa: BLE001 - honest error, never a 500
        return _error_payload(
            normalized, "material_events_error",
            "Material Events Atlas could not complete this "
            "scan. Retry shortly, or open the SEC filings "
            "directly.", retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_material_events_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def material_events_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Cadence)."""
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
    if task is not None \
            and task.get_loop() is not asyncio.get_running_loop():
        _INFLIGHT.pop(normalized, None)
        task = None
    if task is None:
        task = asyncio.create_task(
            material_events_for_ticker(normalized))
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

"""Ownership & Control Atlas — who is filing around control?

A tracker/discovery lab distinct from the XBRL anatomies: it reads
only the SEC submissions feed (recent block plus, when needed to
reach the trailing-three-year window, up to MAX_ARCHIVE_FILES
archive blocks — a bounded, disclosed number of extra subrequests,
mirroring mesh/material_events.py) and decodes the ownership and
proxy forms in that feed into plain English:

- SC 13D / SC 13D/A — beneficial ownership above 5% filed with
  intent to influence control (activist/intent), and amendments.
- SC 13G / SC 13G/A — beneficial ownership above 5% filed as
  passive, and amendments.  "/A" always means amendment.
- DEF 14A — definitive proxy statement (annual meeting, director
  elections, executive-pay votes).
- DEFA14A — additional definitive proxy soliciting material.
- DEF 14C — definitive information statement; PRE 14A —
  preliminary proxy statement.
- Forms 3/4/5 are counted only as insider-filing context; the
  transaction detail lives in Insider Radar and is not duplicated.

Honesty bounds are part of the contract:
- Filing counts only.  Holder names, percentages, and meeting
  outcomes inside the documents are NOT parsed, so no holder
  leaderboard, stake size, or vote result is claimed.
- The requested window is the trailing WINDOW_DAYS days.  If the
  feed blocks fetched do not reach back to the window start, the
  payload names the exact range scanned — completeness is never
  faked.
- Foreign 6-K/20-F/40-F issuers may have no proxy or 13D/G filings
  in this feed; whatever exists is shown and labelled, nothing is
  invented.
- A 13G-then-13D sequence is a form-sequence observation only:
  filer identity is not parsed, so it is never claimed to be the
  same holder switching intent.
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
from .worker_http import WorkerHTTPError, fetch_json

__all__ = [
    "build_ownership_atlas_payload",
    "ownership_atlas_cached",
    "ownership_atlas_for_ticker",
    "CATEGORIES",
    "FORM_CATEGORY",
    "FORM_LABELS",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
ARCHIVE_NAME_RE = re.compile(r"CIK\d{10}-submissions-\d{3}\.json")
WINDOW_DAYS = 3 * 365
MAX_ARCHIVE_FILES = 4
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

# Flag thresholds (disclosed in the payload and on the page).
ACTIVIST_RECENT_DAYS = 365        # any SC 13D in trailing 12m
AMENDMENT_CLUSTER_MIN = 3         # SC 13D/A filings ...
AMENDMENT_CLUSTER_DAYS = 90       # ... within any 90 days
PROXY_STALE_DAYS = 400            # no DEF 14A for more than this
SOLICITING_BURST_MIN = 4          # DEFA14A filings ...
SOLICITING_BURST_DAYS = 30        # ... within any 30 days

CATEGORIES = [
    {"id": "activist_13d", "label": "Activist / intent (13D)",
     "description": "SC 13D and SC 13D/A: beneficial ownership "
                    "above 5% filed with intent to influence "
                    "control, plus amendments (/A)."},
    {"id": "passive_13g", "label": "Passive holders (13G)",
     "description": "SC 13G and SC 13G/A: beneficial ownership "
                    "above 5% filed as passive, plus amendments "
                    "(/A)."},
    {"id": "proxy_definitive", "label": "Definitive proxy (DEF 14A)",
     "description": "DEF 14A: the definitive proxy statement "
                    "for the annual meeting — director elections "
                    "and executive-pay votes."},
    {"id": "proxy_soliciting",
     "label": "Additional soliciting material (DEFA14A)",
     "description": "DEFA14A: additional definitive proxy "
                    "soliciting material filed around a meeting "
                    "or vote."},
    {"id": "proxy_info_prelim",
     "label": "Information / preliminary proxy",
     "description": "DEF 14C (definitive information "
                    "statement, no vote solicited) and PRE 14A "
                    "(preliminary proxy statement)."},
]
CATEGORY_IDS = [c["id"] for c in CATEGORIES]

FORM_CATEGORY = {
    "SC 13D": "activist_13d",
    "SC 13D/A": "activist_13d",
    "SC 13G": "passive_13g",
    "SC 13G/A": "passive_13g",
    "DEF 14A": "proxy_definitive",
    "DEFA14A": "proxy_soliciting",
    "DEF 14C": "proxy_info_prelim",
    "PRE 14A": "proxy_info_prelim",
}

FORM_LABELS = {
    "SC 13D": "Beneficial ownership >5% — intent to influence "
              "(activist)",
    "SC 13D/A": "Amendment to a 13D beneficial-ownership filing",
    "SC 13G": "Beneficial ownership >5% — passive holder",
    "SC 13G/A": "Amendment to a 13G beneficial-ownership filing",
    "DEF 14A": "Definitive proxy statement (annual meeting, "
               "directors, executive-pay votes)",
    "DEFA14A": "Additional definitive proxy soliciting material",
    "DEF 14C": "Definitive information statement (no vote "
               "solicited)",
    "PRE 14A": "Preliminary proxy statement",
}

INSIDER_FORMS = ("3", "4", "5", "3/A", "4/A", "5/A")


def _at(block: dict, key: str, i: int) -> str:
    arr = (block or {}).get(key) or []
    return str(arr[i]) if i < len(arr) and arr[i] is not None else ""


def _parse_date(value: str):
    try:
        return date.fromisoformat((value or "")[:10])
    except ValueError:
        return None


def _rows_from_block(cik: int, block: dict) -> list:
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
            "form": str(form or "").strip(),
            "filed_date": filed.isoformat(),
            "report_date": _at(block, "reportDate", i)[:10],
            "accession": acc,
            "primary_document": primary,
            "primary_doc_description":
                _at(block, "primaryDocDescription", i),
            "url": url,
            "index_url": index_url,
            "_filed": filed,
        })
    return rows


def _filing_from_row(row: dict) -> dict:
    form = row["form"]
    return {
        "form": form,
        "form_label": FORM_LABELS.get(form, form),
        "category": FORM_CATEGORY.get(form),
        "is_amendment": form.endswith("/A"),
        "filed_date": row["filed_date"],
        "report_date": row["report_date"],
        "accession": row["accession"],
        "primary_document": row["primary_document"],
        "primary_doc_description": row["primary_doc_description"],
        "url": row["url"],
        "index_url": row["index_url"],
        "_filed": row["_filed"],
    }


def _public(filing: dict) -> dict:
    return {k: v for k, v in filing.items()
            if not k.startswith("_")}


def _median_or_none(values: list):
    vals = [v for v in values if v is not None]
    if not vals:
        return None
    med = median(vals)
    return int(med) if float(med).is_integer() else round(float(med), 1)


def _ratio(numerator: int, denominator: int):
    if not denominator:
        return None
    return round(numerator / denominator, 2)


def _max_in_window(dates: list, window_days: int):
    """Largest count of dates in any window_days sliding window.
    Returns (count, window_start_date_or_None)."""
    ordered = sorted(dates)
    best, best_start, j = 0, None, 0
    for i, start in enumerate(ordered):
        if j < i:
            j = i
        while j < len(ordered) and \
                (ordered[j] - start).days < window_days:
            j += 1
        if j - i > best:
            best, best_start = j - i, start
    return best, best_start


def _build_flags(filings: list, today: date,
                 proxy: dict) -> list:
    flags = []

    def add(fid, title, question, detail, filing=None):
        flags.append({
            "id": fid, "title": title, "question": question,
            "detail": detail,
            "filed_date": filing["filed_date"] if filing else None,
            "url": filing["url"] if filing else None,
            "index_url": filing["index_url"] if filing else None,
            "accession": filing["accession"] if filing else None,
        })

    cutoff = today - timedelta(days=ACTIVIST_RECENT_DAYS)
    recent_13d = [f for f in filings
                  if f["form"] == "SC 13D" and f["_filed"] > cutoff]
    if recent_13d:
        add("activist_13d_recent",
            "Activist/intent 13D in the last 12 months",
            "Who crossed 5% with intent to influence, what do "
            "they want, and how has the board responded?",
            f"{len(recent_13d)} SC 13D filing(s) in the last "
            f"{ACTIVIST_RECENT_DAYS} days; newest filed "
            f"{recent_13d[0]['filed_date']}. A 13D (unlike a "
            "passive 13G) signals intent to influence control — "
            "holder identity and stake are inside the document, "
            "which this atlas does not parse.",
            recent_13d[0])

    amendments_13da = [f for f in filings if f["form"] == "SC 13D/A"]
    count, start = _max_in_window(
        [f["_filed"] for f in amendments_13da],
        AMENDMENT_CLUSTER_DAYS)
    if count >= AMENDMENT_CLUSTER_MIN:
        newest = amendments_13da[0]
        add("amendment_cluster_13da",
            "13D amendment cluster",
            "Is a position being built, trimmed, or negotiated "
            "in public — what changed across these amendments?",
            f"{count} SC 13D/A amendments in the "
            f"{AMENDMENT_CLUSTER_DAYS} days from "
            f"{start.isoformat()} (threshold: "
            f"{AMENDMENT_CLUSTER_MIN} or more). Amendments "
            "report material changes to a 13D position; the "
            "changes themselves are inside the documents.",
            newest)

    days_since_proxy = proxy.get("days_since_last_def14a")
    if days_since_proxy is not None \
            and days_since_proxy > PROXY_STALE_DAYS:
        add("proxy_stale",
            "No definitive proxy for over 400 days",
            "When is the next annual meeting, and why has no "
            "DEF 14A been filed on the usual annual cadence?",
            f"Newest DEF 14A in the window was filed "
            f"{proxy['last_def14a_date']} ({days_since_proxy} "
            f"days ago; threshold: more than {PROXY_STALE_DAYS} "
            "days). Annual meetings normally produce one "
            "definitive proxy a year.",
            proxy.get("_last_filing"))
    elif proxy.get("def14a_count") == 0:
        add("proxy_missing",
            "No definitive proxy in the window",
            "Is this issuer exempt from U.S. proxy rules "
            "(foreign, fund, or controlled structure), or is a "
            "meeting overdue?",
            "No DEF 14A appears in the window scanned "
            f"(threshold: none within {PROXY_STALE_DAYS} days "
            "would already flag; here there are none in three "
            "years). Foreign and some controlled issuers "
            "legitimately file none — the filer-kind line above "
            "states which view this is.")

    soliciting = [f for f in filings if f["form"] == "DEFA14A"]
    count, start = _max_in_window(
        [f["_filed"] for f in soliciting], SOLICITING_BURST_DAYS)
    if count >= SOLICITING_BURST_MIN:
        add("soliciting_burst",
            "Proxy soliciting-material burst",
            "What vote is being contested or campaigned for — "
            "a merger, a board fight, or a pay vote?",
            f"{count} DEFA14A filings in the "
            f"{SOLICITING_BURST_DAYS} days from "
            f"{start.isoformat()} (threshold: "
            f"{SOLICITING_BURST_MIN} or more). Bursts of "
            "additional soliciting material usually accompany "
            "a contested or closely watched vote.",
            soliciting[0])

    forms_13g = [f for f in filings if f["form"] == "SC 13G"]
    forms_13d = [f for f in filings if f["form"] == "SC 13D"]
    if forms_13g and forms_13d:
        oldest_13g = min(f["_filed"] for f in forms_13g)
        later_13d = [f for f in forms_13d
                     if f["_filed"] > oldest_13g]
        if later_13d:
            add("form_switch_13g_to_13d",
                "13G filings followed by a 13D (form sequence)",
                "Did a passive holder turn activist, or is this a "
                "different holder entirely — and what do the "
                "documents, not this feed, say about who filed "
                "each form?",
                "Form-sequence observation only: SC 13G "
                f"filing(s) from {oldest_13g.isoformat()} are "
                "followed by SC 13D filing(s), newest "
                f"{later_13d[0]['filed_date']}. Filer identity "
                "is not parsed here, so this is never evidence "
                "that the same holder switched from passive to "
                "activist.",
                later_13d[0])
    return flags


def build_ownership_atlas_payload(ticker: str, company_name: str,
                                  cik: int, submissions: dict,
                                  archive_blocks: list | None = None,
                                  archive_meta: dict | None = None,
                                  today: date | None = None) -> dict:
    today = today or datetime.now(timezone.utc).date()
    filings_meta = (submissions or {}).get("filings") or {}
    recent = filings_meta.get("recent") or {}
    archive_files = filings_meta.get("files") or []
    archive_blocks = archive_blocks or []
    archive_meta = archive_meta or {}

    rows = _rows_from_block(cik, recent)
    for block in archive_blocks:
        rows.extend(_rows_from_block(cik, block))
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

    in_window = [r for r in rows
                 if window_from < r["_filed"] <= today]
    ownership = [_filing_from_row(r) for r in in_window
                 if r["form"] in FORM_CATEGORY]
    insider_rows = [r for r in in_window
                    if r["form"] in INSIDER_FORMS]
    sixk = [r for r in in_window if r["form"] == "6-K"]
    has_periodic = any(r["form"] in ("10-Q", "10-K") for r in rows)
    has_foreign_annual = any(r["form"] in ("20-F", "40-F")
                             for r in rows)
    has_domestic_signal = has_periodic or any(
        r["form"] in ("8-K", "8-K/A") for r in rows)

    if has_domestic_signal:
        filer_kind = "domestic"
    elif sixk or has_foreign_annual:
        # Foreign issuers can still attract 13D/13G filings;
        # those are shown below, labelled foreign, with no
        # proxy-cadence flags invented for them.
        filer_kind = "foreign"
    elif ownership:
        filer_kind = "domestic"
    else:
        filer_kind = "unknown"

    trailing_cutoff = today - timedelta(days=365)
    by_category = []
    for cat in CATEGORIES:
        matched = [f for f in ownership
                   if f["category"] == cat["id"]]
        latest = matched[0] if matched else None
        by_category.append({
            **cat,
            "forms": sorted(form for form, cid
                            in FORM_CATEGORY.items()
                            if cid == cat["id"]),
            "count": len(matched),
            "count_trailing_12m": len(
                [f for f in matched
                 if f["_filed"] > trailing_cutoff]),
            "latest_filed_date":
                latest["filed_date"] if latest else None,
            "days_since_latest":
                (today - latest["_filed"]).days if latest else None,
            "latest_url": latest["url"] if latest else None,
            "latest_index_url":
                latest["index_url"] if latest else None,
        })

    by_form = []
    for form in FORM_CATEGORY:
        matched = [f for f in ownership if f["form"] == form]
        latest = matched[0] if matched else None
        by_form.append({
            "form": form,
            "label": FORM_LABELS[form],
            "category": FORM_CATEGORY[form],
            "is_amendment": form.endswith("/A"),
            "count": len(matched),
            "count_trailing_12m": len(
                [f for f in matched
                 if f["_filed"] > trailing_cutoff]),
            "latest_filed_date":
                latest["filed_date"] if latest else None,
            "days_since_latest":
                (today - latest["_filed"]).days if latest else None,
            "latest_url": latest["url"] if latest else None,
            "latest_index_url":
                latest["index_url"] if latest else None,
        })

    def count_form(form):
        return len([f for f in ownership if f["form"] == form])

    activist_originals = count_form("SC 13D")
    activist_amendments = count_form("SC 13D/A")
    passive_originals = count_form("SC 13G")
    passive_amendments = count_form("SC 13G/A")
    activist_total = activist_originals + activist_amendments
    passive_total = passive_originals + passive_amendments
    ownership_total = activist_total + passive_total

    def14a = [f for f in ownership if f["form"] == "DEF 14A"]
    def14a_dates = sorted((f["_filed"] for f in def14a),
                          reverse=True)
    proxy_gaps = [(a - b).days for a, b in
                  zip(def14a_dates, def14a_dates[1:])]
    proxy = {
        "def14a_count": len(def14a),
        "def14a_count_trailing_12m": len(
            [f for f in def14a if f["_filed"] > trailing_cutoff]),
        "last_def14a_date":
            def14a[0]["filed_date"] if def14a else None,
        "days_since_last_def14a":
            (today - def14a[0]["_filed"]).days if def14a else None,
        "median_gap_days": _median_or_none(proxy_gaps),
        "min_gap_days": min(proxy_gaps) if proxy_gaps else None,
        "max_gap_days": max(proxy_gaps) if proxy_gaps else None,
        "gap_count": len(proxy_gaps),
        "defa14a_count": count_form("DEFA14A"),
        "def14c_count": count_form("DEF 14C"),
        "pre14a_count": count_form("PRE 14A"),
        "_last_filing": def14a[0] if def14a else None,
    }

    insider_by_form = Counter(r["form"] for r in insider_rows)
    summary = {
        "filer_kind": filer_kind,
        "total_ownership_proxy_filings": len(ownership),
        "filings_trailing_12m": len(
            [f for f in ownership if f["_filed"] > trailing_cutoff]),
        "last_filing_date":
            ownership[0]["filed_date"] if ownership else None,
        "days_since_last_filing":
            (today - ownership[0]["_filed"]).days
            if ownership else None,
        "activist_13d_originals": activist_originals,
        "activist_13d_amendments": activist_amendments,
        "activist_total": activist_total,
        "passive_13g_originals": passive_originals,
        "passive_13g_amendments": passive_amendments,
        "passive_total": passive_total,
        # Balance is a filing-count share, never a stake share.
        "activist_share_of_13d13g_pct":
            round(100 * activist_total / ownership_total, 1)
            if ownership_total else None,
        "passive_share_of_13d13g_pct":
            round(100 * passive_total / ownership_total, 1)
            if ownership_total else None,
        "amendments_per_13d_original":
            _ratio(activist_amendments, activist_originals),
        "amendments_per_13g_original":
            _ratio(passive_amendments, passive_originals),
        "amendments_per_original_overall": _ratio(
            activist_amendments + passive_amendments,
            activist_originals + passive_originals),
        "insider_form_counts": {
            form: insider_by_form.get(form, 0)
            for form in INSIDER_FORMS},
        "insider_filing_count": len(insider_rows),
        "insider_filing_count_trailing_12m": len(
            [r for r in insider_rows
             if r["_filed"] > trailing_cutoff]),
        "sixk_count_in_window": len(sixk),
    }

    by_year_counter = Counter(f["_filed"].year for f in ownership)
    by_year = [{"year": year, "count": by_year_counter[year]}
               for year in sorted(by_year_counter, reverse=True)]

    limitations = [
        "Filing counts only: this atlas reads the SEC "
        "submissions feed (form, filed date, report date, "
        "accession, primary document), never the filing "
        "contents. Holder names, ownership percentages, "
        "meeting outcomes, and vote results inside the "
        "documents are not parsed, so no holder leaderboard "
        "or stake size is claimed — open the linked filing "
        "for who filed and what they hold.",
        "The activist-vs-passive balance is a share of "
        "13D/13G filing counts in the window, not a share of "
        "shares owned. One holder amending often can outweigh "
        "many quiet holders in these counts.",
        "Amendment intensity is amendments divided by "
        "original filings of the same schedule in the window. "
        "An amendment can report a small change or a full "
        "exit; the feed does not say which.",
        "Forms 3/4/5 appear as counts only, as insider-filing "
        "context. Transaction detail (who bought or sold, "
        "grants vs open-market trades) lives in Insider "
        "Radar, linked above, and is not duplicated here.",
        "Flags are deterministic questions with disclosed "
        "thresholds. There is no ownership score and no "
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
            "trailing three years. Earlier filings under a "
            "predecessor CIK, if any, are not in this feed and "
            "are not shown.")
    if filer_kind == "foreign":
        limitations.insert(0,
            "Foreign private issuer view: 6-K/20-F/40-F issuers "
            "may have no U.S. proxy statement and few or no "
            "13D/13G filings in this feed, because home-country "
            "rules govern meetings and major-holder disclosure. "
            "Whatever ownership/proxy filings exist are shown "
            "exactly as filed; none are invented.")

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
                oldest_scanned.isoformat()
                if oldest_scanned else None,
            "newest_filing_scanned":
                newest_scanned.isoformat()
                if newest_scanned else None,
            "filings_scanned": len(rows),
            "archive_files_listed": len(archive_files),
            "archive_files_fetched": len(archive_blocks),
            "archive_fetch_failures":
                archive_meta.get("archive_fetch_failures", 0),
            "history_may_be_truncated": truncated,
        },
        "thresholds": {
            "activist_recent_days": ACTIVIST_RECENT_DAYS,
            "amendment_cluster_min": AMENDMENT_CLUSTER_MIN,
            "amendment_cluster_days": AMENDMENT_CLUSTER_DAYS,
            "proxy_stale_days": PROXY_STALE_DAYS,
            "soliciting_burst_min": SOLICITING_BURST_MIN,
            "soliciting_burst_days": SOLICITING_BURST_DAYS,
        },
        "summary": summary,
        "categories": by_category,
        "by_form": by_form,
        "by_year": by_year,
        "proxy": {k: v for k, v in proxy.items()
                  if not k.startswith("_")},
        "filings": [_public(f) for f in ownership],
        "limitations": limitations,
        "source": {
            "description": (
                "SEC EDGAR submissions feed only (form, filed "
                "date, report date, accession, primary "
                "document); every filing links to its SEC "
                "document and filing index. Holder names and "
                "percentages inside documents are not parsed."),
        },
    }

    if filer_kind == "unknown":
        return {
            **base,
            "status": "unavailable",
            "error": (
                f"No ownership or proxy filings (SC 13D/13G, "
                f"DEF 14A, DEFA14A, DEF 14C, PRE 14A), no "
                f"periodic reports, and no 6-K foreign reports "
                f"for {ticker} appear in the SEC submissions "
                "feed range scanned, so there is no ownership "
                "history to atlas. This is expected for funds, "
                "trusts, and some holding structures that "
                "report on other forms."),
            "reason": {"code": "no_ownership_history",
                       "message": "No ownership/proxy history in "
                                  "the feed range scanned.",
                       "retryable": False},
            "flags": [],
        }

    flags = _build_flags(ownership, today, proxy) \
        if filer_kind == "domestic" else []
    return {**base, "status": "ok", "flags": flags}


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
        "by_form": [],
        "by_year": [],
        "proxy": {},
        "filings": [],
        "flags": [],
        "limitations": [],
        "source": {"description": "SEC EDGAR submissions feed."},
    }


async def _fetch_archive_blocks(submissions: dict,
                                today: date) -> tuple:
    """Bounded archive fetching, mirroring Material Events:
    only blocks overlapping the window, only until the scanned
    range reaches the window start, capped at MAX_ARCHIVE_FILES
    sequential fetches.  Failures are disclosed, never treated
    as complete."""
    filings_meta = (submissions or {}).get("filings") or {}
    archive_files = filings_meta.get("files") or []
    recent = filings_meta.get("recent") or {}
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
        filing_to = _parse_date(
            str((entry or {}).get("filingTo") or ""))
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


async def ownership_atlas_for_ticker(ticker: str) -> dict:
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
        blocks, meta = await _fetch_archive_blocks(
            submissions, today)
        payload = build_ownership_atlas_payload(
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
            normalized, "ownership_atlas_error",
            "Ownership & Control Atlas could not complete this "
            "scan. Retry shortly, or open the SEC filings "
            "directly.", retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_ownership_atlas_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def ownership_atlas_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe (mirrors Material
    Events)."""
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
            ownership_atlas_for_ticker(normalized))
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

"""Disclosure & Filing Cadence Tracker — how promptly, and how
often, does this company file?

A tracker/discovery lab, deliberately different in kind from the
XBRL anatomy labs: it reads no financial-statement facts at all.
Its only source is the SEC submissions feed
(https://data.sec.gov/submissions/CIK##########.json) — one fetch
after the shared company_tickers lookup — and everything shown is
filing metadata from that feed: form, period end (reportDate),
filed date (filingDate), 8-K item codes, accession and primary
document.  Every row links to the SEC filing document and its
filing index, built from CIK + accession + primaryDocument.

What it computes, deterministically:

- Periodic-report lag: for the last ~12 10-Q/10-K reports,
  filed date minus period end, in calendar days, with the median
  ("typical") lag and a trend read against the company's own
  earlier history (median of the newest 4 vs median of the next
  up-to-8; a move of at least 3 days either way is called
  faster/slower, anything smaller "broadly stable").
- Earnings-release gap: Item 2.02 8-Ks matched to a periodic
  report by a disclosed rule (the first Item 2.02 8-K filed on or
  after the period end, within 120 days of it, and before the
  next period end), so period end -> earnings release and
  earnings release -> periodic report filed are both visible.
  An unmatched Item 2.02 8-K is listed with no invented gap.
- 8-K item mix trailing 12 months, decoded with the shared
  standard item-label map (mesh.insider_radar.ITEM_8K_LABELS).
- Amendments (10-Q/A, 10-K/A, 8-K/A), late-filing notices
  (NT 10-Q / NT 10-K), and non-reliance Item 4.02 8-Ks, each
  counted and listed with SEC links.
- Days since the last filing of any kind, and filing frequency
  trailing 12 months by mutually exclusive form group.

Foreign private issuers (6-K / 20-F / 40-F, no 10-Q/10-K in the
feed) get a clearly labelled foreign-filer view instead of fake
quarterly lags: 20-F/40-F annual-report lag where present, 6-K
cadence (count trailing 12 months, median gap between 6-Ks,
last 12 6-Ks), and the same frequency / silence reads.  6-Ks
carry no item codes in the feed, so no earnings gap is claimed
for them.  A filer with neither periodic nor foreign forms in
the feed is honestly unavailable.

Bounds are part of the contract: only filings.recent is read
(about the last year of filings, or roughly the newest 1,000
for quiet filers — frequent filers can have far more); the
archive files listed in filings.files are NOT fetched, which
keeps this to two subrequests in a Worker.  When archive files
exist the payload says history may be truncated and names the
oldest filing actually scanned.

Flags are questions with disclosed thresholds, never a score:
a long lag can be an acquisition, an audit change, or a
restatement in progress — the flag asks, the filing answers.
"""
from __future__ import annotations

import asyncio
import re
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from statistics import median

from .async_tools import _submissions, async_get_company_facts
from .filings import filing_url
from .insider_radar import ITEM_8K_LABELS
from .worker_http import WorkerHTTPError

__all__ = [
    "build_filing_cadence_payload",
    "filing_cadence_cached",
    "filing_cadence_for_ticker",
    "ITEM_8K_LABELS",
]

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
PERIODIC_SHOWN = 12
EARNINGS_SHOWN = 12
LIST_SHOWN = 12
FOREIGN_ANNUAL_SHOWN = 6
SIXK_SHOWN = 12
TRAILING_DAYS = 365
# Earnings-release matching window: first Item 2.02 8-K on/after
# period end, no more than this many days after it, and before
# the next period end where one is known.
EARNINGS_MATCH_MAX_DAYS = 120
# Trend: newest-4 median vs next-up-to-8 median; a move smaller
# than this is "broadly stable", not a trend.
TREND_MIN_MOVE_DAYS = 3
TREND_RECENT_N = 4
# Flag thresholds (disclosed in the payload and on the page).
LAG_LENGTHENING_MIN_DAYS = 10       # latest lag >= own earlier median + this
EARNINGS_EARLY_MIN_DAYS = 14        # release >= this many days before 10-Q/10-K filed
EARNINGS_GAP_LONG_DAYS = 45         # latest matched release gap above this
SILENCE_DAYS_DOMESTIC = 90          # no filing of any kind for this long
SILENCE_DAYS_FOREIGN = 120          # 6-K filers are naturally quieter
CACHE_TTL_OK_S = 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

DOMESTIC_PERIODIC = ("10-Q", "10-K")
FOREIGN_ANNUAL = ("20-F", "40-F")
AMENDMENT_FORMS = ("10-Q/A", "10-K/A", "8-K/A")
LATE_NOTICE_FORMS = ("NT 10-Q", "NT 10-K", "NT 10-K/A", "NT 10-Q/A")
FORM_LABELS = {
    "10-Q": "Quarterly report (10-Q)",
    "10-K": "Annual report (10-K)",
    "20-F": "Annual report — foreign issuer (20-F)",
    "40-F": "Annual report — Canadian issuer (40-F)",
    "6-K": "Foreign issuer report (6-K)",
    "8-K": "Current report (8-K)",
    "8-K/A": "Current report amendment (8-K/A)",
    "10-Q/A": "Quarterly report amendment (10-Q/A)",
    "10-K/A": "Annual report amendment (10-K/A)",
    "NT 10-Q": "Late-filing notice — 10-Q (NT 10-Q)",
    "NT 10-K": "Late-filing notice — 10-K (NT 10-K)",
}

# Mutually exclusive frequency groups, checked in order.  Any
# "/A" form counts as an amendment, never also under its base
# form, so the groups sum to the trailing-12-month total.
FREQUENCY_GROUPS = [
    ("periodic", "Periodic reports (10-Q / 10-K / 20-F / 40-F)"),
    ("current_report", "Current reports (8-K)"),
    ("foreign_report", "Foreign issuer reports (6-K)"),
    ("amendments", "Amendments (any /A form)"),
    ("late_notices", "Late-filing notices (NT)"),
    ("insider", "Insider reports (Forms 3 / 4 / 5)"),
    ("ownership", "Ownership stakes (13D / 13G / 13F)"),
    ("offering", "Offerings & shelves (S- / F- / 424 / POS)"),
    ("proxy", "Proxy statements"),
    ("other", "Everything else"),
]


def _frequency_group(form: str) -> str:
    f = (form or "").strip().upper()
    if f.startswith("NT "):
        return "late_notices"
    if f.endswith("/A"):
        return "amendments"
    if f in DOMESTIC_PERIODIC or f in FOREIGN_ANNUAL:
        return "periodic"
    if f == "8-K":
        return "current_report"
    if f == "6-K":
        return "foreign_report"
    if f in ("3", "4", "5"):
        return "insider"
    if f.startswith("SC 13") or f.startswith("13F") or f in ("13D", "13G"):
        return "ownership"
    if (f.startswith(("S-", "F-", "424", "POS", "EFFECT"))
            or f in ("S-1", "S-3", "S-8")):
        return "offering"
    if f.startswith(("DEF", "DEFA", "PRE", "PX14")):
        return "proxy"
    return "other"


def _at(recent: dict, key: str, i: int) -> str:
    arr = (recent or {}).get(key) or []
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


def _rows_from_recent(cik: int, recent: dict) -> list:
    """Every filing in filings.recent as a row dict, newest first
    as the feed orders them.  Rows without an accession or a
    primary document keep an empty url rather than a guessed one;
    rows without a parseable filed date are dropped (nothing on
    this page can be placed without one)."""
    forms = (recent or {}).get("form") or []
    rows = []
    for i, form in enumerate(forms):
        filed = _parse_date(_at(recent, "filingDate", i))
        if filed is None:
            continue
        acc = _at(recent, "accessionNumber", i)
        primary = _at(recent, "primaryDocument", i)
        url = filing_url(cik, acc, primary) if acc and primary else ""
        index_url = ""
        if acc:
            index_url = (
                f"https://www.sec.gov/Archives/edgar/data/{cik}/"
                f"{acc.replace('-', '')}/{acc}-index.htm")
        rows.append({
            "form": str(form or ""),
            "form_label": FORM_LABELS.get(str(form or ""),
                                          str(form or "")),
            "filed_date": filed.isoformat(),
            "report_date": _at(recent, "reportDate", i)[:10],
            "accession": acc,
            "primary_document": primary,
            "primary_doc_description":
                _at(recent, "primaryDocDescription", i),
            "items": _items(_at(recent, "items", i)),
            "url": url,
            "index_url": index_url,
            "_filed": filed,
            "_report": _parse_date(_at(recent, "reportDate", i)),
        })
    return rows


def _public(row: dict) -> dict:
    return {k: v for k, v in row.items() if not k.startswith("_")}


def _median_or_none(values: list):
    vals = [v for v in values if v is not None]
    if not vals:
        return None
    med = median(vals)
    return int(med) if float(med).is_integer() else round(float(med), 1)


def _match_earnings(periodic: list, earnings: list) -> None:
    """Attach the matched earnings release to each periodic row
    (in place, on the internal copies).  Rule, disclosed on the
    page: the first Item 2.02 8-K filed on or after the period
    end, within EARNINGS_MATCH_MAX_DAYS of it, and before the
    next period end where one is known.  One release can match
    only one periodic report — the earliest period end that
    claims it keeps it."""
    # periodic is newest first; walk oldest first so an earlier
    # quarter claims its release before a later one can.
    claimed = set()
    ordered = list(reversed(periodic))
    for idx, row in enumerate(ordered):
        period_end = row["_report"]
        row["earnings_release"] = None
        if period_end is None:
            continue
        next_end = (ordered[idx + 1]["_report"]
                    if idx + 1 < len(ordered) else None)
        candidates = []
        for rel in earnings:
            if rel["accession"] in claimed:
                continue
            gap = (rel["_filed"] - period_end).days
            if gap < 0 or gap > EARNINGS_MATCH_MAX_DAYS:
                continue
            if next_end is not None and rel["_filed"] >= next_end:
                continue
            candidates.append((rel["_filed"], rel))
        if not candidates:
            continue
        candidates.sort(key=lambda pair: pair[0])
        rel = candidates[0][1]
        claimed.add(rel["accession"])
        rel["_matched_period_end"] = period_end.isoformat()
        rel["_matched_form"] = row["form"]
        row["earnings_release"] = {
            "form": rel["form"],
            "filed_date": rel["filed_date"],
            "gap_days": (rel["_filed"] - period_end).days,
            "days_before_periodic_filed":
                (row["_filed"] - rel["_filed"]).days,
            "accession": rel["accession"],
            "url": rel["url"],
            "index_url": rel["index_url"],
        }


def _trend(lags_newest_first: list) -> dict:
    """Recent-vs-earlier lag trend against the company's own
    history.  Needs at least 6 periodic reports (newest 4 plus
    at least 2 earlier); otherwise honestly unavailable."""
    lags = [v for v in lags_newest_first if v is not None]
    base = {
        "basis": (f"Median lag of the newest {TREND_RECENT_N} "
                  "periodic reports vs the median of the next "
                  f"up-to-{PERIODIC_SHOWN - TREND_RECENT_N}; a move "
                  f"of at least {TREND_MIN_MOVE_DAYS} days is "
                  "called faster/slower."),
        "recent_median_days": None,
        "earlier_median_days": None,
        "delta_days": None,
        "direction": "unavailable",
        "recent_n": 0,
        "earlier_n": 0,
    }
    if len(lags) < TREND_RECENT_N + 2:
        return base
    recent = lags[:TREND_RECENT_N]
    earlier = lags[TREND_RECENT_N:PERIODIC_SHOWN]
    recent_med = _median_or_none(recent)
    earlier_med = _median_or_none(earlier)
    delta = round(recent_med - earlier_med, 1)
    if delta <= -TREND_MIN_MOVE_DAYS:
        direction = "faster"
    elif delta >= TREND_MIN_MOVE_DAYS:
        direction = "slower"
    else:
        direction = "broadly_stable"
    return {**base,
            "recent_median_days": recent_med,
            "earlier_median_days": earlier_med,
            "delta_days": int(delta) if float(delta).is_integer() else delta,
            "direction": direction,
            "recent_n": len(recent),
            "earlier_n": len(earlier)}


def _frequency(rows: list, today: date) -> dict:
    cutoff = today - timedelta(days=TRAILING_DAYS)
    in_window = [r for r in rows if cutoff < r["_filed"] <= today]
    by_group = {key: [] for key, _label in FREQUENCY_GROUPS}
    for row in in_window:
        by_group[_frequency_group(row["form"])].append(row)
    groups = []
    for key, label in FREQUENCY_GROUPS:
        members = by_group[key]
        forms = Counter(r["form"] for r in members)
        groups.append({
            "key": key,
            "label": label,
            "count": len(members),
            "forms": [{"form": form, "count": count}
                      for form, count in sorted(
                          forms.items(),
                          key=lambda kv: (-kv[1], kv[0]))],
            "latest": (_public(members[0]) if members else None),
        })
    return {
        "window_days": TRAILING_DAYS,
        "from": (cutoff + timedelta(days=1)).isoformat(),
        "to": today.isoformat(),
        "total": len(in_window),
        "basis": ("Filings with a filed date in the trailing "
                  f"{TRAILING_DAYS} days, counted once each in a "
                  "mutually exclusive form group (any /A form "
                  "counts under Amendments, not its base form), "
                  "so the groups sum to the total."),
        "groups": groups,
    }


def _eightk_items(rows: list, today: date) -> dict:
    cutoff = today - timedelta(days=TRAILING_DAYS)
    counts = Counter()
    amendment_counts = Counter()
    latest = {}
    total_8k = 0
    for row in rows:
        if row["form"] not in ("8-K", "8-K/A"):
            continue
        if not (cutoff < row["_filed"] <= today):
            continue
        total_8k += 1
        for item in row["items"]:
            counts[item["code"]] += 1
            if row["form"] == "8-K/A":
                amendment_counts[item["code"]] += 1
            if item["code"] not in latest:
                latest[item["code"]] = row
    items = []
    for code, count in sorted(counts.items(),
                              key=lambda kv: (-kv[1], kv[0])):
        example = latest[code]
        items.append({
            "code": code,
            "label": ITEM_8K_LABELS.get(code, "8-K item " + code),
            "count": count,
            "count_in_amendments": amendment_counts.get(code, 0),
            "latest_filed_date": example["filed_date"],
            "latest_url": example["url"],
            "latest_index_url": example["index_url"],
            "latest_accession": example["accession"],
        })
    return {
        "window_days": TRAILING_DAYS,
        "from": (cutoff + timedelta(days=1)).isoformat(),
        "to": today.isoformat(),
        "total_8k_filings": total_8k,
        "basis": ("Item codes as listed in the submissions feed "
                  "for 8-K and 8-K/A filings in the trailing "
                  f"{TRAILING_DAYS} days; one filing can carry "
                  "several items, so item counts sum to more "
                  "than the filing count. Labels are the "
                  "standard Form 8-K item headings, shortened."),
        "items": items,
    }


def _section(rows: list, forms: tuple, today: date,
             item_code: str = "") -> dict:
    """Count + list for amendments / late notices / Item 4.02."""
    cutoff = today - timedelta(days=TRAILING_DAYS)
    matched = []
    for row in rows:
        if forms and row["form"] not in forms:
            continue
        if item_code and item_code not in {
                it["code"] for it in row["items"]}:
            continue
        matched.append(row)
    trailing = [r for r in matched if cutoff < r["_filed"] <= today]
    return {
        "count_trailing_12m": len(trailing),
        "count_in_recent_feed": len(matched),
        "listed": [_public(r) for r in matched[:LIST_SHOWN]],
        "listed_capped": len(matched) > LIST_SHOWN,
    }


def _build_flags(summary: dict, periodic: list, sections: dict,
                 filer_kind: str) -> list:
    flags = []

    def add(code, title, evidence, question, severity="question"):
        flags.append({"code": code, "title": title,
                      "evidence": evidence, "question": question,
                      "severity": severity})

    non_reliance = sections["non_reliance"]
    if non_reliance["count_in_recent_feed"]:
        latest = non_reliance["listed"][0]
        add("non_reliance_402",
            "Non-reliance notice on file (8-K Item 4.02)",
            f"{non_reliance['count_in_recent_feed']} Item 4.02 "
            "filing(s) in the recent feed; the newest was filed "
            f"{latest['filed_date']}. Item 4.02 means previously "
            "issued financial statements should no longer be "
            "relied upon.",
            "Which periods were restated, has the restatement "
            "been filed, and do the numbers you are using come "
            "from the corrected filings?",
            severity="prominent")

    late = sections["late_notices"]
    if late["count_trailing_12m"]:
        latest = late["listed"][0]
        add("late_filing_notice",
            "Late-filing notice in the last 12 months",
            f"{late['count_trailing_12m']} NT notice(s) trailing "
            f"12 months; newest {latest['form']} filed "
            f"{latest['filed_date']}. An NT notice says the "
            "periodic report could not be filed on time.",
            "What delayed the report — audit, controls, a "
            "transaction — and did the report that followed "
            "change anything material?")

    if periodic:
        latest = periodic[0]
        earlier_lags = [r["lag_days"] for r in periodic[1:]
                        if r["lag_days"] is not None]
        earlier_median = _median_or_none(earlier_lags)
        if (latest["lag_days"] is not None
                and earlier_median is not None
                and len(earlier_lags) >= 3
                and latest["lag_days"]
                >= earlier_median + LAG_LENGTHENING_MIN_DAYS):
            add("lag_lengthening",
                "Latest periodic report took materially longer "
                "than this company's own typical lag",
                f"Latest {latest['form']} (period end "
                f"{latest['report_date']}) was filed "
                f"{latest['lag_days']} days after period end, "
                f"against a median of {earlier_median} days for "
                f"the {len(earlier_lags)} earlier reports shown "
                f"(threshold: median + "
                f"{LAG_LENGTHENING_MIN_DAYS} days).",
                "What stretched this close — an acquisition, an "
                "auditor or controls issue, a restatement — and "
                "is the next deadline guided back to normal?")

        release = latest.get("earnings_release")
        if release and (release["days_before_periodic_filed"]
                        >= EARNINGS_EARLY_MIN_DAYS):
            add("earnings_well_before_periodic",
                "Earnings release landed well before the "
                "periodic report was filed",
                f"The Item 2.02 release for the period ended "
                f"{latest['report_date']} was filed "
                f"{release['filed_date']}, "
                f"{release['days_before_periodic_filed']} days "
                f"before the {latest['form']} itself "
                f"(threshold {EARNINGS_EARLY_MIN_DAYS} days). "
                "The market traded on the release while the "
                "full statements were still outstanding.",
                "Did the periodic report that followed change "
                "any released figure, and what held it up?")
        if release and release["gap_days"] > EARNINGS_GAP_LONG_DAYS:
            add("earnings_gap_long",
                "Latest earnings release came late after "
                "period end",
                f"The Item 2.02 release for the period ended "
                f"{latest['report_date']} arrived "
                f"{release['gap_days']} days after period end "
                f"(threshold {EARNINGS_GAP_LONG_DAYS} days).",
                "Is this company's normal rhythm, or did "
                "something delay the close this period?")
        if filer_kind == "domestic" and release is None \
                and latest["lag_days"] is not None:
            add("no_earnings_release_matched",
                "No Item 2.02 earnings release matched the "
                "latest periodic report",
                f"No Item 2.02 8-K was found on or after the "
                f"{latest['report_date']} period end within "
                f"{EARNINGS_MATCH_MAX_DAYS} days and before the "
                "next period end. Some filers furnish results "
                "under Item 7.01/8.01, or not at all.",
                "Where did this company actually announce "
                "results for the period, and under which item?")

    amendments = sections["amendments"]
    if amendments["count_trailing_12m"]:
        latest = amendments["listed"][0]
        add("amendments_present",
            "Periodic or current reports were amended in the "
            "last 12 months",
            f"{amendments['count_trailing_12m']} amendment(s) "
            "(10-Q/A, 10-K/A, 8-K/A) trailing 12 months; newest "
            f"{latest['form']} filed {latest['filed_date']}.",
            "What did the amendment correct — a number, an "
            "exhibit, a signature — and are you reading the "
            "amended version?")

    silence = summary.get("days_since_last_filing")
    threshold = (SILENCE_DAYS_FOREIGN if filer_kind == "foreign"
                 else SILENCE_DAYS_DOMESTIC)
    if silence is not None and silence > threshold:
        add("long_silence",
            "Long silence since the last filing of any kind",
            f"The newest filing in the feed is "
            f"{summary.get('last_filing_date')}, {silence} days "
            f"ago (threshold {threshold} days for a "
            f"{filer_kind} filer).",
            "Is a periodic report overdue, has the company "
            "gone dark or been acquired, or is this simply a "
            "quiet filer between deadlines?")

    return flags


def build_filing_cadence_payload(ticker: str, company_name: str,
                                 cik, submissions: dict,
                                 today: date = None) -> dict:
    """Pure aggregation over one SEC submissions payload."""
    today = today or datetime.now(timezone.utc).date()
    filings_block = (submissions or {}).get("filings") or {}
    recent = filings_block.get("recent") or {}
    archive_files = filings_block.get("files") or []
    rows = _rows_from_recent(int(cik), recent)
    # Future-dated rows (feed artefacts) cannot anchor "days
    # since"; keep them listed but out of recency math.
    dated = [r for r in rows if r["_filed"] <= today]
    last_filing = dated[0] if dated else None
    days_since = ((today - last_filing["_filed"]).days
                  if last_filing else None)
    oldest_scanned = rows[-1]["filed_date"] if rows else None
    truncated = bool(archive_files) or len(rows) >= 1000

    domestic = [r for r in rows if r["form"] in DOMESTIC_PERIODIC]
    foreign_annual = [r for r in rows if r["form"] in FOREIGN_ANNUAL]
    sixk = [r for r in rows if r["form"] == "6-K"]
    if domestic:
        filer_kind = "domestic"
    elif foreign_annual or sixk:
        filer_kind = "foreign"
    else:
        filer_kind = "unknown"

    earnings = [r for r in rows
                if r["form"] in ("8-K", "8-K/A")
                and "2.02" in {it["code"] for it in r["items"]}]
    for rel in earnings:
        rel["_matched_period_end"] = None
        rel["_matched_form"] = None

    periodic_internal = []
    if filer_kind == "domestic":
        periodic_internal = [dict(r) for r in domestic[:PERIODIC_SHOWN]]
    elif filer_kind == "foreign":
        periodic_internal = [dict(r) for r in
                             foreign_annual[:FOREIGN_ANNUAL_SHOWN]]
    for row in periodic_internal:
        row["lag_days"] = ((row["_filed"] - row["_report"]).days
                           if row["_report"] is not None else None)
    if filer_kind == "domestic":
        _match_earnings(periodic_internal, earnings)
    else:
        for row in periodic_internal:
            row["earnings_release"] = None

    lags = [r["lag_days"] for r in periodic_internal]
    median_lag = _median_or_none(lags)
    for row in periodic_internal:
        row["lag_vs_median_days"] = (
            round(row["lag_days"] - median_lag, 1)
            if row["lag_days"] is not None and median_lag is not None
            else None)
    periodic = []
    for row in periodic_internal:
        public = _public(row)
        public["lag_days"] = row["lag_days"]
        public["lag_vs_median_days"] = row["lag_vs_median_days"]
        public["earnings_release"] = row["earnings_release"]
        periodic.append(public)

    earnings_list = []
    for rel in earnings[:EARNINGS_SHOWN]:
        public = _public(rel)
        matched_end = rel.get("_matched_period_end")
        public["matched_period_end"] = matched_end
        public["matched_form"] = rel.get("_matched_form")
        public["gap_days"] = (
            (rel["_filed"] - _parse_date(matched_end)).days
            if matched_end else None)
        earnings_list.append(public)
    matched_gaps = [r["earnings_release"]["gap_days"]
                    for r in periodic_internal
                    if r.get("earnings_release")]

    sixk_gaps = []
    sixk_dates = sorted((r["_filed"] for r in sixk
                         if r["_filed"] <= today), reverse=True)
    for newer, older in zip(sixk_dates, sixk_dates[1:]):
        sixk_gaps.append((newer - older).days)
    cutoff = today - timedelta(days=TRAILING_DAYS)
    foreign_block = None
    if filer_kind == "foreign":
        foreign_block = {
            "basis": ("Foreign private issuer: no 10-Q/10-K in "
                      "the recent feed, so no quarterly lag is "
                      "shown. Annual-report lag uses the "
                      "20-F/40-F period end; 6-K cadence is "
                      "filing rhythm only — 6-Ks carry no item "
                      "codes in the feed, so no earnings-release "
                      "gap is claimed."),
            "annual_reports_shown": len(periodic),
            "sixk_count_trailing_12m": len(
                [r for r in sixk if cutoff < r["_filed"] <= today]),
            "sixk_count_in_recent_feed": len(sixk),
            "sixk_median_gap_days": _median_or_none(sixk_gaps[:24]),
            "sixk_latest": [_public(r) for r in sixk[:SIXK_SHOWN]],
            "days_since_last_6k": (
                (today - sixk_dates[0]).days if sixk_dates else None),
        }

    sections = {
        "amendments": _section(rows, AMENDMENT_FORMS, today),
        "late_notices": _section(rows, LATE_NOTICE_FORMS, today),
        "non_reliance": _section(rows, ("8-K", "8-K/A"), today,
                                 item_code="4.02"),
    }
    frequency = _frequency(rows, today)
    summary = {
        "filer_kind": filer_kind,
        "periodic_shown": len(periodic),
        "periodic_in_recent_feed": len(
            domestic if filer_kind == "domestic" else foreign_annual),
        "median_lag_days": median_lag,
        "latest_lag_days": lags[0] if lags else None,
        "min_lag_days": min([v for v in lags if v is not None],
                            default=None),
        "max_lag_days": max([v for v in lags if v is not None],
                            default=None),
        "median_lag_10q_days": _median_or_none(
            [r["lag_days"] for r in periodic_internal
             if r["form"] == "10-Q"]),
        "median_lag_10k_days": _median_or_none(
            [r["lag_days"] for r in periodic_internal
             if r["form"] == "10-K"]),
        "trend": _trend(lags) if filer_kind == "domestic" else {
            **_trend([]),
            "basis": ("Trend is a quarterly-rhythm read and is "
                      "not computed for annual-only foreign "
                      "filers.")},
        "median_earnings_gap_days": _median_or_none(matched_gaps),
        "earnings_releases_matched": len(matched_gaps),
        "last_filing_date": (last_filing["filed_date"]
                             if last_filing else None),
        "last_filing_form": (last_filing["form"]
                             if last_filing else None),
        "last_filing_url": (last_filing["url"]
                            if last_filing else None),
        "days_since_last_filing": days_since,
        "filings_trailing_12m": frequency["total"],
        "amendments_trailing_12m":
            sections["amendments"]["count_trailing_12m"],
        "late_notices_trailing_12m":
            sections["late_notices"]["count_trailing_12m"],
        "non_reliance_in_recent_feed":
            sections["non_reliance"]["count_in_recent_feed"],
    }

    limitations = [
        "Metadata only: this page reads the SEC submissions "
        "feed (form, period end, filed date, 8-K item codes), "
        "never the filing contents. A lag or a gap says when, "
        "not why — open the linked filing for the why.",
        "Lag is calendar days from period end (reportDate) to "
        "filed date (filingDate) as listed in the feed. It is "
        "not measured against the SEC deadline for the filer's "
        "size category, which the feed does not state; a long "
        "lag is not by itself a late filing, and an NT notice "
        "is the filer's own late signal.",
        f"Earnings releases are matched by rule: the first "
        f"Item 2.02 8-K filed on or after the period end, "
        f"within {EARNINGS_MATCH_MAX_DAYS} days of it and "
        "before the next period end. Filers that furnish "
        "results under Item 7.01/8.01, or announce without an "
        "8-K, will show no matched release — that absence is "
        "labelled, never filled in.",
        "Amendments are counted and listed, but the original "
        "periodic report keeps its original lag; an amended "
        "report's corrected figures are in the amendment, "
        "linked in the amendments section.",
        "Flags are deterministic questions with disclosed "
        "thresholds. There is no disclosure score and no "
        "recommendation; every flag can have a benign "
        "explanation in the filing itself.",
    ]
    if truncated:
        limitations.insert(0,
            f"Only the submissions feed's recent block was "
            f"scanned ({len(rows)} filings, oldest filed "
            f"{oldest_scanned}). That block holds about the "
            "last year of filings (roughly the newest 1,000 "
            "for quiet filers; frequent filers have far more), "
            "and the SEC lists older history in archive files, "
            "which are not fetched here — counts described as "
            "'in the recent feed' may therefore understate "
            "older history, and a very frequent filer may show "
            "fewer than 12 periodic reports because older ones "
            "have already rolled into the archive.")
    if filer_kind == "foreign":
        limitations.insert(0,
            "Foreign private issuer view: quarterly lags and "
            "earnings-release gaps are not shown because this "
            "filer reports on 6-K/20-F/40-F, and 6-Ks carry no "
            "item codes in the feed. Annual-report lag and 6-K "
            "rhythm are shown instead, clearly labelled.")
    if 0 < len(periodic) < 6 and filer_kind == "domestic":
        limitations.insert(0,
            f"Only {len(periodic)} periodic report(s) are in "
            "the recent feed (new listing, recent IPO, or a "
            "very frequent filer pushing older reports into the archive "
            "files), so the median and trend reads are thin "
            "or unavailable and are labelled as such.")

    base = {
        "ticker": ticker,
        "company_name": company_name
            or (submissions or {}).get("name", ""),
        "cik": int(cik),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "filer_kind": filer_kind,
        "window": {
            "periodic_shown": len(periodic),
            "periodic_requested": (PERIODIC_SHOWN
                                   if filer_kind == "domestic"
                                   else FOREIGN_ANNUAL_SHOWN),
            "recent_filings_scanned": len(rows),
            "oldest_filing_scanned": oldest_scanned,
            "newest_filing_scanned": (rows[0]["filed_date"]
                                      if rows else None),
            "archive_files_listed": len(archive_files),
            "history_may_be_truncated": truncated,
            "trailing_from": frequency["from"],
            "trailing_to": frequency["to"],
        },
        "thresholds": {
            "lag_lengthening_min_days": LAG_LENGTHENING_MIN_DAYS,
            "earnings_early_min_days": EARNINGS_EARLY_MIN_DAYS,
            "earnings_gap_long_days": EARNINGS_GAP_LONG_DAYS,
            "silence_days": (SILENCE_DAYS_FOREIGN
                             if filer_kind == "foreign"
                             else SILENCE_DAYS_DOMESTIC),
            "trend_min_move_days": TREND_MIN_MOVE_DAYS,
            "earnings_match_max_days": EARNINGS_MATCH_MAX_DAYS,
        },
        "summary": summary,
        "periodic_reports": periodic,
        "earnings_releases": earnings_list,
        "eightk_items_12m": _eightk_items(rows, today),
        "amendments": sections["amendments"],
        "late_notices": sections["late_notices"],
        "non_reliance": sections["non_reliance"],
        "frequency_12m": frequency,
        "foreign": foreign_block,
        "limitations": limitations,
        "source": {
            "description": (
                "SEC EDGAR submissions feed only (form, period "
                "end, filed date, 8-K item codes, accession, "
                "primary document); every row links to its SEC "
                "filing document and filing index."),
        },
    }

    if filer_kind == "unknown":
        return {
            **base,
            "status": "unavailable",
            "error": (
                f"No 10-Q/10-K periodic reports and no 6-K/20-F/"
                f"40-F foreign reports for {ticker} appear in "
                "the SEC recent-filings feed, so there is no "
                "filing cadence to measure. This is expected "
                "for funds, trusts, and some holding structures "
                "that report on other forms."),
            "reason": {"code": "no_periodic_filing_history",
                       "message": "No periodic or foreign filing "
                                  "history in the recent feed.",
                       "retryable": False},
            "flags": [],
        }

    return {
        **base,
        "status": "ok",
        "flags": _build_flags(summary, periodic, sections,
                              filer_kind),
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
        "window": {"periodic_shown": 0,
                   "periodic_requested": PERIODIC_SHOWN,
                   "recent_filings_scanned": 0,
                   "oldest_filing_scanned": None,
                   "newest_filing_scanned": None,
                   "archive_files_listed": 0,
                   "history_may_be_truncated": False,
                   "trailing_from": None, "trailing_to": None},
        "thresholds": {},
        "summary": None,
        "periodic_reports": [],
        "earnings_releases": [],
        "eightk_items_12m": {"items": [], "total_8k_filings": 0},
        "amendments": {"count_trailing_12m": 0,
                       "count_in_recent_feed": 0, "listed": []},
        "late_notices": {"count_trailing_12m": 0,
                         "count_in_recent_feed": 0, "listed": []},
        "non_reliance": {"count_trailing_12m": 0,
                         "count_in_recent_feed": 0, "listed": []},
        "frequency_12m": {"total": 0, "groups": []},
        "foreign": None,
        "flags": [],
        "limitations": [],
        "source": {"description":
                   "SEC EDGAR submissions feed."},
    }


async def filing_cadence_for_ticker(ticker: str) -> dict:
    """Resolve ticker -> CIK, fetch the submissions feed once,
    aggregate.  Two subrequests total (company_tickers, cached
    in-isolate by async_tools, plus submissions)."""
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
        payload = build_filing_cadence_payload(
            normalized, facts.get("company_name", ""), cik,
            submissions)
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
            normalized, "filing_cadence_error",
            "Filing Cadence could not complete this scan. "
            "Retry shortly, or open the SEC filings directly.",
            retryable=True)


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_filing_cadence_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def filing_cadence_cached(ticker: str) -> dict:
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
    if task is not None \
            and task.get_loop() is not asyncio.get_running_loop():
        _INFLIGHT.pop(normalized, None)
        task = None
    if task is None:
        task = asyncio.create_task(
            filing_cadence_for_ticker(normalized))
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

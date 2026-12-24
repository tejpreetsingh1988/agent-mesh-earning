"""Filing Diff — deterministic, source-linked SEC filing comparison.

The feature compares the latest periodic filing with the immediately
prior filing of the *same* form (10-Q/10-Q, 10-K/10-K, or 20-F/20-F).
It deliberately does not summarise or interpret the filing.  Section
text is extracted from the two primary SEC documents, unchanged
paragraphs are removed by normalized hashing, likely revisions are
paired inside the same section with capped shingle candidates, and the
remaining paragraphs are reported as added or removed.

The caps in this module are part of the contract: huge documents,
sections, candidate sets, and returned change lists are bounded so a
single request cannot turn into a quadratic diff or an unbounded JSON
payload.  When a cap or a missing section prevents a complete
comparison, the payload says so instead of fabricating a result.
"""
from __future__ import annotations

import asyncio
import html as html_lib
import math
import re
import time
from collections import Counter, defaultdict, deque
from datetime import datetime, timezone

from . import edgar as edgar_mod
from .async_tools import _submissions, async_get_company_facts
from .filings import filing_url
from .worker_http import WorkerHTTPError, fetch_bytes

__all__ = [
    "build_filing_diff_payload",
    "diff_section_texts",
    "extract_sections",
    "filing_diff_cached",
    "filing_diff_for_ticker",
    "html_to_text",
    "select_filing_pair",
]

MAX_DOCUMENT_BYTES = 16 * 1024 * 1024
MAX_TEXT_CHARS = 2_800_000
MAX_SECTION_CHARS = 420_000
MAX_UNITS_PER_SECTION = 1_400
MAX_RETURNED_PER_SECTION = 36
MAX_RETURNED_PER_CATEGORY = 14
MAX_CHANGE_TEXT_CHARS = 1_400
CACHE_TTL_OK_S = 6 * 60 * 60
CACHE_TTL_UNAVAILABLE_S = 15 * 60
MAX_CACHE_ENTRIES = 32

TICKER_RE = re.compile(r"[A-Z][A-Z0-9.\-]{0,9}")
PERIODIC_FORMS = ("10-Q", "10-K", "20-F")

# Display order puts the four sections users asked for first.  The
# item labels are form-specific; aliases are normalized headings.
_SECTION_ORDER = {
    "risk_factors": 0,
    "mda": 1,
    "operating_review": 1,
    "legal_proceedings": 2,
    "controls": 3,
    "business": 4,
    "cybersecurity": 5,
    "market_risk": 6,
    "other_information": 7,
}

_SECTION_SPECS = {
    "10-Q": [
        {
            "key": "mda",
            "label": "Management's Discussion and Analysis",
            "item_label": "Part I, Item 2",
            "items": ("2",),
            "aliases": (
                "MANAGEMENT S DISCUSSION AND ANALYSIS OF FINANCIAL CONDITION AND RESULTS OF OPERATIONS",
                "MANAGEMENT S DISCUSSION AND ANALYSIS",
                "MANAGEMENT DISCUSSION AND ANALYSIS",
            ),
        },
        {
            "key": "market_risk",
            "label": "Market Risk",
            "item_label": "Part I, Item 3",
            "items": ("3",),
            "aliases": (
                "QUANTITATIVE AND QUALITATIVE DISCLOSURES ABOUT MARKET RISK",
                "MARKET RISK",
            ),
        },
        {
            "key": "controls",
            "label": "Controls and Procedures",
            "item_label": "Part I, Item 4",
            "items": ("4",),
            "aliases": ("CONTROLS AND PROCEDURES",),
        },
        {
            "key": "legal_proceedings",
            "label": "Legal Proceedings",
            "item_label": "Part II, Item 1",
            "items": ("1",),
            "aliases": ("LEGAL PROCEEDINGS",),
        },
        {
            "key": "risk_factors",
            "label": "Risk Factors",
            "item_label": "Part II, Item 1A",
            "items": ("1A",),
            "aliases": ("RISK FACTORS",),
        },
        {
            "key": "other_information",
            "label": "Other Information",
            "item_label": "Part II, Item 5",
            "items": ("5",),
            "aliases": ("OTHER INFORMATION",),
        },
    ],
    "10-K": [
        {
            "key": "business",
            "label": "Business",
            "item_label": "Part I, Item 1",
            "items": ("1",),
            "aliases": ("BUSINESS",),
        },
        {
            "key": "risk_factors",
            "label": "Risk Factors",
            "item_label": "Part I, Item 1A",
            "items": ("1A",),
            "aliases": ("RISK FACTORS",),
        },
        {
            "key": "cybersecurity",
            "label": "Cybersecurity",
            "item_label": "Part I, Item 1C",
            "items": ("1C",),
            "aliases": ("CYBERSECURITY",),
        },
        {
            "key": "legal_proceedings",
            "label": "Legal Proceedings",
            "item_label": "Part I, Item 3",
            "items": ("3",),
            "aliases": ("LEGAL PROCEEDINGS",),
        },
        {
            "key": "mda",
            "label": "Management's Discussion and Analysis",
            "item_label": "Part II, Item 7",
            "items": ("7",),
            "aliases": (
                "MANAGEMENT S DISCUSSION AND ANALYSIS OF FINANCIAL CONDITION AND RESULTS OF OPERATIONS",
                "MANAGEMENT S DISCUSSION AND ANALYSIS",
                "MANAGEMENT DISCUSSION AND ANALYSIS",
            ),
        },
        {
            "key": "market_risk",
            "label": "Market Risk",
            "item_label": "Part II, Item 7A",
            "items": ("7A",),
            "aliases": (
                "QUANTITATIVE AND QUALITATIVE DISCLOSURES ABOUT MARKET RISK",
                "MARKET RISK",
            ),
        },
        {
            "key": "controls",
            "label": "Controls and Procedures",
            "item_label": "Part II, Item 9A",
            "items": ("9A",),
            "aliases": (
                "CONTROLS AND PROCEDURES",
                "MANAGEMENT S REPORT ON INTERNAL CONTROL OVER FINANCIAL REPORTING",
            ),
        },
    ],
    "20-F": [
        {
            "key": "risk_factors",
            "label": "Risk Factors",
            "item_label": "Item 3.D",
            "items": ("3D", "3"),
            "aliases": ("RISK FACTORS",),
        },
        {
            "key": "business",
            "label": "Business Overview",
            "item_label": "Item 4",
            "items": ("4",),
            "aliases": ("INFORMATION ON THE COMPANY", "BUSINESS OVERVIEW"),
        },
        {
            "key": "operating_review",
            "label": "Operating and Financial Review",
            "item_label": "Item 5",
            "items": ("5",),
            "aliases": (
                "OPERATING AND FINANCIAL REVIEW AND PROSPECTS",
                "OPERATING AND FINANCIAL REVIEW",
            ),
        },
        {
            "key": "legal_proceedings",
            "label": "Legal Proceedings",
            "item_label": "Item 8",
            "items": ("8",),
            "aliases": ("LEGAL PROCEEDINGS",),
        },
        {
            "key": "controls",
            "label": "Controls and Procedures",
            "item_label": "Item 15",
            "items": ("15",),
            "aliases": ("CONTROLS AND PROCEDURES",),
        },
    ],
}

_STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
    "has", "have", "in", "is", "it", "its", "of", "on", "or", "our",
    "that", "the", "their", "this", "to", "was", "we", "were", "with",
}

_MATERIAL_TERMS = {
    "bankruptcy", "breach", "covenant", "cybersecurity", "debt",
    "default", "dividend", "going", "guidance", "impairment",
    "investigation", "liquidity", "litigation", "material",
    "restructuring", "repurchase", "weakness",
}

_TOKEN_RE = re.compile(r"[a-z0-9]+(?:[.,][a-z0-9]+)*%?")
_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'’\-]*|\d[\d,]*(?:\.\d+)?%?")
_NUMBER_RE = re.compile(
    r"(?<![A-Za-z0-9])"
    r"(?P<currency>[$€£]\s*)?"
    r"(?P<open>\()?"
    r"(?P<sign>-)?"
    r"(?P<number>\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)"
    r"(?P<close>\))?"
    r"(?P<suffix>\s*(?:%|(?:percent|basis\s+points?|bps|million|billion|trillion|thousand)\b))?",
    re.IGNORECASE,
)
_HEADING_RE = re.compile(
    r"^\s*(?:PART\s+([IVX]+)\s*(?:[-.:]\s*)?)?"
    r"(?:ITEM\s+(\d+[A-Z]?)\s*(?:[-.:]\s*)?)?"
    r"(.*?)\s*$",
    re.IGNORECASE,
)
_PART_ONLY_RE = re.compile(r"^\s*PART\s+[IVX]+\s*(?:[-.:].*)?$", re.IGNORECASE)
_TOC_TAIL_RE = re.compile(r"(?:\.{2,}|…|\s{2,})\s*\d{1,4}\s*$")
_PAGE_NUMBER_RE = re.compile(r"^\s*(?:page\s*)?\d{1,4}\s*$", re.IGNORECASE)
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9(\"“])")


def _at(recent: dict, key: str, index: int):
    values = (recent or {}).get(key) or []
    return values[index] if index < len(values) else ""


def _filing_row(cik: int, recent: dict, index: int) -> dict | None:
    form = str(_at(recent, "form", index) or "").strip().upper()
    accession = str(_at(recent, "accessionNumber", index) or "").strip()
    primary = str(_at(recent, "primaryDocument", index) or "").strip()
    if not form or not accession or not primary:
        return None
    size = _at(recent, "size", index)
    try:
        size_bytes = int(size) if size not in ("", None) else None
    except (TypeError, ValueError):
        size_bytes = None
    return {
        "form": form,
        "period_end": str(_at(recent, "reportDate", index) or ""),
        "filed_date": str(_at(recent, "filingDate", index) or ""),
        "accession": accession,
        "primary_document": primary,
        "url": filing_url(cik, accession, primary),
        "size_bytes": size_bytes,
        "_index": index,
    }


def _public_filing(row: dict | None) -> dict | None:
    if not row:
        return None
    return {key: value for key, value in row.items() if not key.startswith("_")}


def select_filing_pair(cik: int, recent: dict) -> dict:
    """Select the latest exact-form periodic pair from SEC submissions.

    The submissions feed is newest first.  Amendments are not silently
    substituted for a complete periodic report: an amendment can cover
    only part of a filing, so comparing it as if it were the whole
    10-Q/10-K would manufacture removed text.  A newer amendment is
    disclosed in ``limitations`` instead.
    """
    forms = (recent or {}).get("form") or []
    rows = [row for i in range(len(forms))
            if (row := _filing_row(cik, recent, i)) is not None]
    periodic = [row for row in rows if row["form"] in PERIODIC_FORMS]
    periodic_or_40f = [
        row for row in rows if row["form"] in PERIODIC_FORMS or row["form"] == "40-F"
    ]
    if periodic_or_40f and periodic_or_40f[0]["form"] == "40-F":
        return {
            "status": "unavailable",
            "code": "foreign_40f",
            "message": (
                "This issuer reports annually on Form 40-F under the Canadian "
                "MJDS system. The 40-F primary document is a wrapper around "
                "separate annual disclosure documents, so Filing Diff does not "
                "pretend it is directly comparable to a 10-K or 20-F."
            ),
            "retryable": False,
            "form": "40-F",
            "current": _public_filing(periodic_or_40f[0]),
        }

    if not periodic:
        if any(row["form"] == "6-K" for row in rows):
            return {
                "status": "unavailable",
                "code": "foreign_6k_only",
                "message": (
                    "This issuer reports on Form 6-K rather than a comparable "
                    "10-Q, 10-K, or 20-F periodic report. Filing Diff does not "
                    "compare unlike forms, so no diff is shown."
                ),
                "retryable": False,
            }
        if any(row["form"].endswith("/A") for row in rows):
            return {
                "status": "unavailable",
                "code": "amendment_only",
                "message": (
                    "Only amended periodic filings were found in the recent SEC "
                    "feed. Amendments can cover part of a report, so Filing Diff "
                    "does not treat one as a complete comparable filing."
                ),
                "retryable": False,
            }
        return {
            "status": "unavailable",
            "code": "no_periodic_filing",
            "message": (
                "No 10-Q, 10-K, or 20-F periodic filing was found in the recent "
                "SEC submissions feed for this ticker."
            ),
            "retryable": False,
        }

    current = periodic[0]
    form = current["form"]
    previous = None
    for row in periodic[1:]:
        if row["form"] != form or row["accession"] == current["accession"]:
            continue
        current_period = current.get("period_end") or ""
        row_period = row.get("period_end") or ""
        # Skip duplicate/refiled copies of the same period and any
        # out-of-order row that is not actually earlier.
        if current_period and row_period and row_period >= current_period:
            continue
        previous = row
        break

    limitations = []
    amendment_form = f"{form}/A"
    if any(row["form"] == amendment_form and row["_index"] < current["_index"]
           for row in rows):
        limitations.append(
            f"A newer {amendment_form} amendment exists in the SEC feed. "
            "It was not used because amendments may cover only part of the "
            f"complete {form}; the comparison uses the latest complete {form}."
        )

    if previous is None:
        return {
            "status": "unavailable",
            "code": "insufficient_pair",
            "message": (
                f"Only one complete {form} was found, so there is no prior "
                f"{form} to compare it with. Filing Diff never substitutes a "
                "different form."
            ),
            "retryable": False,
            "form": form,
            "current": _public_filing(current),
            "limitations": limitations,
        }

    return {
        "status": "ok",
        "form": form,
        "current": _public_filing(current),
        "previous": _public_filing(previous),
        "limitations": limitations,
    }


def _clean_lines(text: str) -> list[str]:
    lines = []
    blank = 0
    for raw in (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = re.sub(r"[ \t\f\v]+", " ", raw).strip(" \t|")
        line = re.sub(r"\s*\|\s*", " | ", line).strip(" |")
        if not line:
            blank += 1
            if blank <= 1 and lines:
                lines.append("")
            continue
        blank = 0
        lines.append(line)
    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    return lines


def _html_to_text_with_meta(raw) -> tuple[str, bool]:
    if isinstance(raw, bytes):
        text = raw.decode("utf-8", errors="ignore")
    else:
        text = str(raw or "")

    truncated = False
    if len(text) > MAX_TEXT_CHARS * 3:
        # The byte cap is the primary guard.  This second cap keeps a
        # pathological text-heavy document from expanding without
        # bound during entity decoding and line normalization.
        text = text[:MAX_TEXT_CHARS * 3]
        truncated = True

    if "<" in text and ">" in text:
        # Inline XBRL headers and other non-filing chrome are not
        # disclosure text.  Remove them before block conversion.
        text = re.sub(r"<!--.*?-->", " ", text, flags=re.DOTALL)
        text = re.sub(
            r"<ix:header\b.*?</ix:header\s*>", "\n\n", text,
            flags=re.IGNORECASE | re.DOTALL,
        )
        text = re.sub(
            r"<(script|style|head|noscript|svg|canvas)\b.*?</\1\s*>",
            "\n\n", text, flags=re.IGNORECASE | re.DOTALL,
        )
        marker = "UNITED STATES SECURITIES"
        marker_at = text.upper().find(marker, 0, 400_000)
        if marker_at > 0:
            text = text[marker_at:]

        # Block elements become paragraph boundaries.  Inline tags
        # are removed without inserting a space, which preserves
        # words/numbers split across spans and inline XBRL tags.
        text = re.sub(r"<br\b[^>]*>", "\n", text, flags=re.IGNORECASE)
        text = re.sub(r"</t[dh]\s*>", " | ", text, flags=re.IGNORECASE)
        text = re.sub(r"</tr\s*>", "\n", text, flags=re.IGNORECASE)
        text = re.sub(
            r"</?(?:p|div|section|article|main|header|footer|h[1-6]|li|ul|ol|"
            r"table|thead|tbody|tfoot|blockquote|pre|hr)\b[^>]*>",
            "\n\n", text, flags=re.IGNORECASE,
        )
        text = re.sub(r"<[^>]+>", "", text)

    text = html_lib.unescape(text)
    text = (text.replace("\u00a0", " ").replace("\u200b", "")
            .replace("\u00ad", "").replace("\ufeff", ""))
    lines = _clean_lines(text)
    cleaned = "\n".join(lines)
    if len(cleaned) > MAX_TEXT_CHARS:
        cleaned = cleaned[:MAX_TEXT_CHARS]
        truncated = True
    return cleaned, truncated


def html_to_text(raw) -> str:
    """Convert a filing document to paragraph-preserving plain text."""
    return _html_to_text_with_meta(raw)[0]


def _normalize_heading(text: str) -> str:
    text = html_lib.unescape(str(text or "")).upper()
    text = text.replace("&", " AND ")
    text = re.sub(r"[^A-Z0-9]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _parse_heading(text: str) -> dict:
    raw = re.sub(r"\s+", " ", str(text or "")).strip()
    toc_like = bool(_TOC_TAIL_RE.search(raw)) or "..." in raw or "…" in raw
    cleaned = _TOC_TAIL_RE.sub("", raw).strip(" .:-")
    match = _HEADING_RE.match(cleaned)
    if not match:
        return {
            "part": "", "item": "", "title": cleaned,
            "title_norm": _normalize_heading(cleaned), "toc_like": toc_like,
        }
    part, item, title = match.groups()
    title = (title or "").strip(" .:-")
    # A table-of-contents row can be "Risk Factors 42" without dot
    # leaders.  Only strip the number when the remaining title is a
    # plausible heading; the toc_like flag still penalizes it.
    page_match = re.match(r"^(.*\D)\s+(\d{1,4})$", title)
    if page_match and len(page_match.group(1).split()) <= 16:
        title = page_match.group(1).strip(" .:-")
        toc_like = True
    return {
        "part": (part or "").upper(),
        "item": (item or "").upper(),
        "title": title,
        "title_norm": _normalize_heading(title),
        "toc_like": toc_like,
    }


def _alias_match(title_norm: str, aliases: tuple[str, ...]) -> tuple[bool, bool]:
    exact = title_norm in aliases
    prefixed = any(title_norm == alias or title_norm.startswith(alias + " ")
                   for alias in aliases)
    return exact, prefixed


def _is_generic_boundary(line: str, parsed: dict) -> bool:
    # A bare "PART I"/"PART II" line is usually a repeated page
    # header, not a section boundary.  The following Item heading
    # is the real boundary; treating every page header as one
    # truncates MD&A to its first page (observed on MSFT).
    if _PART_ONLY_RE.match(line or ""):
        return False
    if not parsed.get("item"):
        return False
    title = parsed.get("title") or ""
    if not title or len(title) > 110 or len(title.split()) > 16:
        return False
    if not title[:1].isalpha():
        return False
    item_number = re.match(r"(\d+)", parsed.get("item") or "")
    if not item_number or int(item_number.group(1)) > 20:
        return False
    if title.endswith(".") and len(title.split()) > 8:
        return False
    letters = [char for char in title if char.isalpha()]
    if not letters:
        return False
    upper_ratio = sum(char.isupper() for char in letters) / len(letters)
    words = [word for word in title.split() if word[:1].isalpha()]
    title_case_words = sum(word[:1].isupper() for word in words)
    # "Item 2. Unregistered Sales of Equity Securities and Use of
    # Proceeds" is a real boundary even though small connector
    # words are lowercase.  A short Item line with mostly title-case
    # words is heading-shaped; long cross-reference sentences are
    # already excluded by the length cap above.
    return upper_ratio >= 0.40 or title_case_words >= max(1, len(words) // 2)


def _heading_candidates(lines: list[str], specs: list[dict]) -> tuple[list[dict], list[int]]:
    candidates = []
    boundaries = {}

    for index, line in enumerate(lines):
        if not line or len(line) > 220:
            continue
        variants = [(line, index + 1)]
        if index + 1 < len(lines):
            next_line = lines[index + 1]
            if next_line and len(next_line) <= 180:
                first = _parse_heading(line)
                second = _parse_heading(next_line)
                first_norm = first["title_norm"]
                combined_norm = _normalize_heading(f"{first['title']} {second['title']}")
                should_combine = False
                if (first["item"] or first["part"]) and not first["title"]:
                    should_combine = True
                else:
                    for spec in specs:
                        for alias in spec["aliases"]:
                            if first_norm and alias.startswith(first_norm + " "):
                                should_combine = True
                            if combined_norm == alias:
                                should_combine = True
                if should_combine:
                    variants.append((f"{line} {next_line}", index + 2))

        for raw, content_line in variants:
            parsed = _parse_heading(raw)
            if _is_generic_boundary(raw, parsed) and not parsed["toc_like"]:
                boundaries.setdefault(index, None)
            title_norm = parsed["title_norm"]
            if not title_norm or len(title_norm.split()) > 22:
                continue
            for spec in specs:
                exact, prefixed = _alias_match(title_norm, spec["aliases"])
                if not prefixed:
                    continue
                # Short generic titles are common sentence openers
                # ("Other information related to leases...").  Only
                # MD&A/operating-review headings need prefix matching
                # for their long formal variants.
                if spec["key"] not in {"mda", "operating_review"} and not exact:
                    continue
                # "Business" is a common word.  Require the expected
                # item or a strongly heading-shaped line for it.
                if spec["key"] == "business" and not parsed["item"]:
                    letters = [char for char in raw if char.isalpha()]
                    upper_ratio = (
                        sum(char.isupper() for char in letters) / len(letters)
                        if letters else 0
                    )
                    if upper_ratio < 0.75:
                        continue
                candidates.append({
                    "key": spec["key"],
                    "spec": spec,
                    "start_line": index,
                    "content_line": content_line,
                    "heading": raw.strip(),
                    "item": parsed["item"],
                    "part": parsed["part"],
                    "exact_title": exact,
                    "item_match": parsed["item"] in spec["items"],
                    "toc_like": parsed["toc_like"],
                })
                if not parsed["toc_like"]:
                    boundaries[index] = spec["key"]

    # Dedupe the one-line/two-line variants at the same start,
    # keeping the variant that consumes the full heading.
    deduped = {}
    for candidate in candidates:
        key = (candidate["key"], candidate["start_line"])
        existing = deduped.get(key)
        if existing is None or candidate["content_line"] > existing["content_line"]:
            deduped[key] = candidate
    return list(deduped.values()), sorted(boundaries.items())


def extract_sections(text: str, form: str) -> dict:
    """Extract comparable major sections from cleaned filing text.

    Candidate headings are scored by exact title, expected item,
    position, and the amount of text before the next major heading.
    That combination rejects table-of-contents rows (short span,
    page-number tail, early position) without requiring every filer
    to format headings identically.
    """
    specs = _SECTION_SPECS.get((form or "").upper(), [])
    lines = _clean_lines(text or "")
    if not specs or not lines:
        return {}

    prefix = [0]
    for line in lines:
        prefix.append(prefix[-1] + len(line) + 1)
    total_chars = max(1, prefix[-1])
    candidates, boundaries = _heading_candidates(lines, specs)

    for candidate in candidates:
        end_line = len(lines)
        for boundary, boundary_key in boundaries:
            if boundary <= candidate["content_line"]:
                continue
            # A repeated heading for the same section is page-header
            # furniture, not the next section.
            if boundary_key == candidate["key"]:
                continue
            if boundary - candidate["start_line"] <= 2:
                continue
            end_line = boundary
            break
        candidate["end_line"] = end_line
        span_chars = max(
            0, prefix[end_line] - prefix[min(candidate["content_line"], len(lines))])
        candidate["span_chars"] = span_chars
        position = prefix[candidate["start_line"]] / total_chars
        score = min(span_chars, 12_000)
        score += 12_000 if candidate["item_match"] else 0
        score += 6_000 if candidate["exact_title"] else 0
        score += 4_000 if position > 0.03 else 0
        if candidate["item"] and not candidate["item_match"]:
            score -= 8_000
        if position < 0.015 and span_chars < 5_000:
            score -= 5_000
        if candidate["toc_like"]:
            score -= 30_000
        candidate["score"] = score

    selected = {}
    occupied = []
    for candidate in sorted(
            candidates,
            key=lambda item: (-item["score"], item["start_line"])):
        if candidate["key"] in selected or candidate["score"] <= 0:
            continue
        start, end = candidate["start_line"], candidate["end_line"]
        if any(start < other_end and other_start < end
               for other_start, other_end in occupied):
            continue
        section_text = "\n".join(
            lines[candidate["content_line"]:candidate["end_line"]]).strip()
        truncated = len(section_text) > MAX_SECTION_CHARS
        if truncated:
            section_text = section_text[:MAX_SECTION_CHARS]
        selected[candidate["key"]] = {
            "key": candidate["key"],
            "label": candidate["spec"]["label"],
            "item_label": candidate["spec"]["item_label"],
            "heading": candidate["heading"],
            "text": section_text,
            "chars": len(section_text),
            "span_chars": candidate["span_chars"],
            "truncated": truncated,
            "score": candidate["score"],
        }
        occupied.append((start, end))
    return selected


def _tokens(text: str) -> list[str]:
    return _TOKEN_RE.findall((text or "").lower())


def _content_tokens(text: str) -> list[str]:
    tokens = [token for token in _tokens(text) if token not in _STOPWORDS]
    return tokens or _tokens(text)


def _word_count(text: str) -> int:
    return len(_WORD_RE.findall(text or ""))


def _is_table_like(text: str) -> bool:
    tokens = _tokens(text)
    if not tokens:
        return False
    numeric = sum(any(char.isdigit() for char in token) for token in tokens)
    return "|" in text or numeric / len(tokens) >= 0.45


def _is_noise_unit(text: str) -> bool:
    stripped = re.sub(r"\s+", " ", text or "").strip()
    if not stripped:
        return True
    if _PAGE_NUMBER_RE.match(stripped):
        return True
    lower = stripped.lower()
    if lower in {"table of contents", "contents"}:
        return True
    if "..." in stripped or "…" in stripped:
        return True
    if re.match(r"^(form\s+)?(10-q|10-k|20-f)\b", lower) and len(stripped) < 90:
        return True
    words = _word_count(stripped)
    if words < 3:
        return True
    if len(stripped) < 18 and not any(char.isdigit() for char in stripped):
        return True
    return False


def _split_long_block(text: str) -> list[str]:
    if len(text) <= MAX_CHANGE_TEXT_CHARS:
        return [text]
    sentences = [part.strip() for part in _SENTENCE_SPLIT_RE.split(text) if part.strip()]
    if len(sentences) <= 1:
        return [text[:MAX_CHANGE_TEXT_CHARS].rstrip() + "…"]
    units = []
    current = ""
    for sentence in sentences:
        if len(sentence) > MAX_CHANGE_TEXT_CHARS:
            if current:
                units.append(current)
                current = ""
            units.append(sentence[:MAX_CHANGE_TEXT_CHARS].rstrip() + "…")
        elif not current:
            current = sentence
        elif len(current) + 1 + len(sentence) <= MAX_CHANGE_TEXT_CHARS:
            current = f"{current} {sentence}"
        else:
            units.append(current)
            current = sentence
    if current:
        units.append(current)
    return units


def _paragraph_units(section_text: str) -> tuple[list[dict], bool]:
    blocks = []
    for block in re.split(r"\n\s*\n", section_text or ""):
        lines = [line.strip() for line in block.splitlines() if line.strip()]
        if not lines:
            continue
        table_lines = sum(1 for line in lines if _is_table_like(line))
        if len(lines) > 1 and table_lines >= max(2, len(lines) // 2):
            blocks.extend(lines)
        else:
            joined = " ".join(lines)
            joined = re.sub(r"(\w)-\s+(\w)", r"\1\2", joined)
            blocks.append(re.sub(r"\s+", " ", joined).strip())

    # Filers often emit one visual line per div.  Rejoin obvious
    # continuations, but never merge table rows into prose.
    merged = []
    for block in blocks:
        if merged:
            previous = merged[-1]
            previous_terminal = previous.rstrip().endswith((".", "!", "?", ":", ";"))
            starts_continuation = bool(block[:1].islower() or block[:1].isdigit())
            if (not _is_table_like(previous) and not _is_table_like(block)
                    and ((len(previous) < 95 and not previous_terminal)
                         or (starts_continuation and not previous_terminal)
                         or previous.rstrip().endswith("-"))):
                separator = "" if previous.rstrip().endswith("-") else " "
                merged[-1] = f"{previous.rstrip()}{separator}{block}"
                continue
        merged.append(block)

    raw_units = []
    for block in merged:
        raw_units.extend(_split_long_block(block))

    units = []
    truncated = False
    for text in raw_units:
        text = re.sub(r"\s+", " ", text).strip(" |")
        if _is_noise_unit(text):
            continue
        if len(units) >= MAX_UNITS_PER_SECTION:
            truncated = True
            break
        tokens = _tokens(text)
        content = _content_tokens(text)
        units.append({
            "text": text,
            "normalized": " ".join(tokens),
            "tokens": Counter(tokens),
            "content_tokens": content,
            "content_counter": Counter(content),
            "words": _word_count(text),
            "index": len(units) + 1,
            "table_like": _is_table_like(text),
        })
    return units, truncated


def _number_occurrences(text: str) -> list[dict]:
    occurrences = []
    for match in _NUMBER_RE.finditer(text or ""):
        raw = match.group(0).strip()
        number = match.group("number") or ""
        suffix = re.sub(r"\s+", " ", (match.group("suffix") or "").strip().lower())
        currency = (match.group("currency") or "").strip()
        before = (text[max(0, match.start() - 16):match.start()] or "").lower()
        if re.search(r"\b(item|part|note|section|page)\s*$", before):
            continue
        # Bare one/two-digit integers are usually list markers or
        # cross-references.  Keep them when currency, decimals,
        # commas, or a unit makes the quantity explicit.
        if (len(number.replace(",", "").replace(".", "")) <= 2
                and "." not in number and "," not in number
                and not currency and not suffix):
            continue
        try:
            value = float(number.replace(",", ""))
        except ValueError:
            continue
        negative = bool(match.group("sign")) or bool(
            match.group("open") and match.group("close"))
        if negative:
            value = -value
        normalized_value = ("%.10f" % value).rstrip("0").rstrip(".")
        if normalized_value in {"-0", ""}:
            normalized_value = "0"
        suffix_key = "%" if suffix in {"%", "percent"} else suffix
        key = f"{currency}{normalized_value}{suffix_key}"
        start = match.start()
        end = match.end()
        while start < end and text[start].isspace():
            start += 1
        while end > start and text[end - 1].isspace():
            end -= 1
        occurrences.append({
            "text": text[start:end],
            "key": key,
            "start": start,
            "end": end,
            "is_year": bool(re.fullmatch(r"(?:19|20)\d{2}", number)) and not suffix and not currency,
        })
    return occurrences


def _number_diff(old_text: str, new_text: str) -> dict:
    old_occurrences = _number_occurrences(old_text or "")
    new_occurrences = _number_occurrences(new_text or "")
    old_counts = Counter(item["key"] for item in old_occurrences)
    new_counts = Counter(item["key"] for item in new_occurrences)

    def excess(occurrences, other_counts):
        seen = Counter()
        out = []
        for item in occurrences:
            seen[item["key"]] += 1
            if seen[item["key"]] > other_counts[item["key"]]:
                out.append(item)
        return out

    removed = excess(old_occurrences, new_counts)
    added = excess(new_occurrences, old_counts)
    return {
        "removed": list(dict.fromkeys(item["text"] for item in removed))[:20],
        "added": list(dict.fromkeys(item["text"] for item in added))[:20],
        "removed_spans": [
            {"start": item["start"], "end": item["end"], "text": item["text"]}
            for item in removed[:40]
        ],
        "added_spans": [
            {"start": item["start"], "end": item["end"], "text": item["text"]}
            for item in added[:40]
        ],
        "count": len(removed) + len(added),
        "non_year_count": sum(not item["is_year"] for item in removed + added),
    }


def _all_number_spans(text: str) -> list[dict]:
    return [
        {"start": item["start"], "end": item["end"], "text": item["text"]}
        for item in _number_occurrences(text or "")[:40]
    ]


def _dice(left: Counter, right: Counter) -> float:
    total = sum(left.values()) + sum(right.values())
    if not total:
        return 0.0
    overlap = sum((left & right).values())
    return 2 * overlap / total


def _symmetric_difference(left: Counter, right: Counter) -> int:
    return sum((left - right).values()) + sum((right - left).values())


def _rank_change(change_type: str, old_unit, new_unit, churn: int,
                 number_diff: dict) -> float:
    text = " ".join(unit["text"] for unit in (old_unit, new_unit) if unit)
    words = max(
        old_unit["words"] if old_unit else 0,
        new_unit["words"] if new_unit else 0,
    )
    score = min(churn, 180) * 0.55
    score += min(words, 220) * 0.18
    score += min(number_diff.get("non_year_count", 0), 12) * 14
    score += min(number_diff.get("count", 0), 16) * 2
    terms = set(_tokens(text))
    score += min(len(terms & _MATERIAL_TERMS), 5) * 7
    if change_type == "changed":
        score += 18
    if (old_unit and old_unit["table_like"]) or (new_unit and new_unit["table_like"]):
        score -= 22
    if words < 12:
        score -= 12
    return round(score, 1)


def _public_change(change: dict, section_key: str, section_label: str) -> dict:
    old_unit = change.get("old")
    new_unit = change.get("new")
    number_diff = change["number_diff"]
    return {
        "id": (
            f"{section_key}-{change['type']}-"
            f"{old_unit['index'] if old_unit else 0}-"
            f"{new_unit['index'] if new_unit else 0}"
        ),
        "type": change["type"],
        "section_key": section_key,
        "section_label": section_label,
        "old_text": old_unit["text"] if old_unit else "",
        "new_text": new_unit["text"] if new_unit else "",
        "old_index": old_unit["index"] if old_unit else None,
        "new_index": new_unit["index"] if new_unit else None,
        "similarity": (
            round(change["similarity"], 3)
            if change.get("similarity") is not None else None
        ),
        "word_churn": change["word_churn"],
        "numbers_removed": number_diff["removed"],
        "numbers_added": number_diff["added"],
        "number_spans_old": number_diff["removed_spans"],
        "number_spans_new": number_diff["added_spans"],
        "rank_score": change["rank_score"],
    }


def diff_section_texts(old_text: str, new_text: str, section_key: str = "section",
                       section_label: str = "Section") -> dict:
    """Diff two extracted section texts deterministically."""
    old_units, old_truncated = _paragraph_units(old_text or "")
    new_units, new_truncated = _paragraph_units(new_text or "")

    old_by_normalized = defaultdict(deque)
    for unit in old_units:
        old_by_normalized[unit["normalized"]].append(unit)

    unmatched_new = []
    matched_old_indexes = set()
    unchanged = 0
    for unit in new_units:
        queue = old_by_normalized.get(unit["normalized"])
        if queue:
            old_unit = queue.popleft()
            matched_old_indexes.add(old_unit["index"])
            unchanged += 1
        else:
            unmatched_new.append(unit)
    unmatched_old = [unit for unit in old_units
                     if unit["index"] not in matched_old_indexes]

    # Near-duplicate candidates come from shared four-word shingles.
    # Posting lists longer than 30 are boilerplate and are ignored,
    # which keeps candidate generation bounded on huge sections.
    shingle_index = defaultdict(list)
    token_index = defaultdict(list)
    old_by_index = {unit["index"]: unit for unit in unmatched_old}
    for unit in unmatched_old:
        tokens = unit["content_tokens"]
        if len(tokens) >= 4:
            shingles = {
                tuple(tokens[i:i + 4]) for i in range(len(tokens) - 3)
            }
        else:
            shingles = {(token,) for token in set(tokens)}
        unit["_shingles"] = shingles
        for shingle in shingles:
            if len(shingle_index[shingle]) <= 30:
                shingle_index[shingle].append(unit["index"])
        # Short, number-heavy paragraphs can lose every four-word
        # shingle when only the figures change ("Revenue was $10m"
        # -> "Revenue was $12m").  A capped token index for short
        # units keeps those revisions pairable without turning the
        # whole section into an all-pairs comparison.
        if unit["words"] <= 40:
            for token in set(tokens):
                if len(token_index[token]) <= 25:
                    token_index[token].append(unit["index"])

    candidate_pairs = []
    for new_unit in unmatched_new:
        tokens = new_unit["content_tokens"]
        if len(tokens) >= 4:
            shingles = {
                tuple(tokens[i:i + 4]) for i in range(len(tokens) - 3)
            }
        else:
            shingles = {(token,) for token in set(tokens)}
        shared = Counter()
        for shingle in shingles:
            posting = shingle_index.get(shingle) or []
            if len(posting) > 30:
                continue
            for old_index in posting:
                shared[old_index] += 3
        if new_unit["words"] <= 40:
            for token in set(tokens):
                posting = token_index.get(token) or []
                if len(posting) > 25:
                    continue
                for old_index in posting:
                    shared[old_index] += 1
        for old_index, _shared_count in shared.most_common(12):
            old_unit = old_by_index[old_index]
            similarity = _dice(
                old_unit["content_counter"], new_unit["content_counter"])
            number_diff = _number_diff(old_unit["text"], new_unit["text"])
            threshold = 0.58
            if min(old_unit["words"], new_unit["words"]) < 18:
                threshold = 0.66
            if old_unit["table_like"] and new_unit["table_like"]:
                old_alpha = [token for token in old_unit["content_tokens"]
                             if token.isalpha()][:3]
                new_alpha = [token for token in new_unit["content_tokens"]
                             if token.isalpha()][:3]
                if old_alpha and old_alpha == new_alpha:
                    threshold = min(threshold, 0.42)
            if number_diff["count"]:
                threshold = max(0.45, threshold - 0.08)
            length_ratio = (
                min(old_unit["words"], new_unit["words"])
                / max(1, max(old_unit["words"], new_unit["words"]))
            )
            if length_ratio < 0.45:
                threshold += 0.08
            if similarity >= threshold:
                candidate_pairs.append((
                    similarity,
                    -abs(old_unit["index"] - new_unit["index"]),
                    old_unit,
                    new_unit,
                    number_diff,
                ))

    paired_old = set()
    paired_new = set()
    changes = []
    for similarity, _distance, old_unit, new_unit, number_diff in sorted(
            candidate_pairs,
            key=lambda item: (-item[0], item[1],
                              item[2]["index"], item[3]["index"])):
        if old_unit["index"] in paired_old or new_unit["index"] in paired_new:
            continue
        paired_old.add(old_unit["index"])
        paired_new.add(new_unit["index"])
        churn = _symmetric_difference(old_unit["tokens"], new_unit["tokens"])
        changes.append({
            "type": "changed",
            "old": old_unit,
            "new": new_unit,
            "similarity": similarity,
            "word_churn": churn,
            "number_diff": number_diff,
            "rank_score": _rank_change(
                "changed", old_unit, new_unit, churn, number_diff),
        })

    for new_unit in unmatched_new:
        if new_unit["index"] in paired_new:
            continue
        numbers = _number_occurrences(new_unit["text"])
        number_diff = {
            "removed": [],
            "added": list(dict.fromkeys(item["text"] for item in numbers))[:20],
            "removed_spans": [],
            "added_spans": _all_number_spans(new_unit["text"]),
            "count": len(numbers),
            "non_year_count": sum(not item["is_year"] for item in numbers),
        }
        churn = new_unit["words"]
        changes.append({
            "type": "added",
            "old": None,
            "new": new_unit,
            "similarity": None,
            "word_churn": churn,
            "number_diff": number_diff,
            "rank_score": _rank_change(
                "added", None, new_unit, churn, number_diff),
        })

    for old_unit in unmatched_old:
        if old_unit["index"] in paired_old:
            continue
        numbers = _number_occurrences(old_unit["text"])
        number_diff = {
            "removed": list(dict.fromkeys(item["text"] for item in numbers))[:20],
            "added": [],
            "removed_spans": _all_number_spans(old_unit["text"]),
            "added_spans": [],
            "count": len(numbers),
            "non_year_count": sum(not item["is_year"] for item in numbers),
        }
        churn = old_unit["words"]
        changes.append({
            "type": "removed",
            "old": old_unit,
            "new": None,
            "similarity": None,
            "word_churn": churn,
            "number_diff": number_diff,
            "rank_score": _rank_change(
                "removed", old_unit, None, churn, number_diff),
        })

    for unit in old_units + new_units:
        unit.pop("_shingles", None)

    changes.sort(key=lambda item: (
        -item["rank_score"],
        {"changed": 0, "added": 1, "removed": 2}[item["type"]],
        (item["new"] or item["old"])["index"],
    ))

    # Return a readable ranked slice while preserving representation
    # from every category.  Counts below remain the full counts for
    # the compared text unless a truncation flag says otherwise.
    selected = []
    selected_ids = set()
    for change_type in ("changed", "added", "removed"):
        category = [item for item in changes if item["type"] == change_type]
        for item in category[:MAX_RETURNED_PER_CATEGORY]:
            selected.append(item)
            selected_ids.add(id(item))
    for item in changes:
        if len(selected) >= MAX_RETURNED_PER_SECTION:
            break
        if id(item) not in selected_ids:
            selected.append(item)
            selected_ids.add(id(item))
    selected = selected[:MAX_RETURNED_PER_SECTION]
    selected.sort(key=lambda item: (
        -item["rank_score"],
        {"changed": 0, "added": 1, "removed": 2}[item["type"]],
        (item["new"] or item["old"])["index"],
    ))

    counts = {
        "unchanged": unchanged,
        "added": sum(item["type"] == "added" for item in changes),
        "removed": sum(item["type"] == "removed" for item in changes),
        "changed": sum(item["type"] == "changed" for item in changes),
    }
    old_words = sum(unit["words"] for unit in old_units)
    new_words = sum(unit["words"] for unit in new_units)
    word_churn = sum(item["word_churn"] for item in changes)
    churn_pct = (
        round(100 * word_churn / max(1, old_words + new_words), 1)
        if old_words or new_words else 0.0
    )
    return {
        "status": "compared",
        "old": {
            "words": old_words,
            "paragraphs": len(old_units),
            "chars": len(old_text or ""),
        },
        "new": {
            "words": new_words,
            "paragraphs": len(new_units),
            "chars": len(new_text or ""),
        },
        "counts": counts,
        "word_churn": word_churn,
        "churn_pct": churn_pct,
        "number_change_paragraphs": sum(
            1 for item in changes
            if item["type"] == "changed" and item["number_diff"]["count"]
        ),
        "changes": [
            _public_change(item, section_key, section_label)
            for item in selected
        ],
        "returned_changes": len(selected),
        "total_changes": len(changes),
        "truncated": bool(old_truncated or new_truncated),
        "changes_truncated": len(selected) < len(changes),
    }


def _base_payload(ticker: str, company_name: str = "", cik=None) -> dict:
    return {
        "status": "unavailable",
        "ticker": ticker,
        "company_name": company_name,
        "cik": cik,
        "form": "",
        "current": None,
        "previous": None,
        "summary": {
            "sections_compared": 0,
            "sections_missing": 0,
            "added": 0,
            "removed": 0,
            "changed": 0,
            "unchanged": 0,
            "word_churn": 0,
            "churn_pct": 0.0,
            "number_change_paragraphs": 0,
            "largest_churn_section": None,
        },
        "sections": [],
        "limitations": [],
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source": {
            "name": "SEC EDGAR",
            "method": (
                "Deterministic paragraph comparison of the two primary "
                "filing documents. No AI summary or interpretation."
            ),
        },
        "cache_hit": False,
    }


def build_filing_diff_payload(ticker: str, company_name: str, cik,
                              current: dict, previous: dict,
                              current_text: str, previous_text: str,
                              limitations: list[str] | None = None) -> dict:
    """Build the public payload from two cleaned filing texts."""
    form = (current or {}).get("form") or (previous or {}).get("form") or ""
    specs = sorted(
        _SECTION_SPECS.get(form, []),
        key=lambda spec: _SECTION_ORDER.get(spec["key"], 99),
    )
    current_sections = extract_sections(current_text, form)
    previous_sections = extract_sections(previous_text, form)

    payload = _base_payload(ticker, company_name, cik)
    payload.update({
        "form": form,
        "current": current,
        "previous": previous,
        "limitations": list(limitations or []),
    })

    sections = []
    for spec in specs:
        key = spec["key"]
        current_section = current_sections.get(key)
        previous_section = previous_sections.get(key)
        base = {
            "key": key,
            "label": spec["label"],
            "item_label": spec["item_label"],
            "heading_current": current_section["heading"] if current_section else "",
            "heading_previous": previous_section["heading"] if previous_section else "",
        }
        if not current_section or not previous_section:
            if not current_section and not previous_section:
                status = "missing_both"
                note = "This section heading was not reliably detected in either filing."
            elif not current_section:
                status = "missing_current"
                note = (
                    "This section was detected in the prior filing but not "
                    "reliably detected in the current filing. It may be omitted, "
                    "incorporated by reference, or formatted differently; no "
                    "removed-text diff is fabricated."
                )
            else:
                status = "missing_previous"
                note = (
                    "This section was detected in the current filing but not "
                    "reliably detected in the prior filing. It may be new, "
                    "incorporated by reference previously, or formatted "
                    "differently; no added-text diff is fabricated."
                )
            present = current_section or previous_section
            sections.append({
                **base,
                "status": status,
                "note": note,
                "old": (
                    {"words": _word_count(previous_section["text"]),
                     "paragraphs": None, "chars": previous_section["chars"]}
                    if previous_section else None
                ),
                "new": (
                    {"words": _word_count(current_section["text"]),
                     "paragraphs": None, "chars": current_section["chars"]}
                    if current_section else None
                ),
                "counts": {"unchanged": 0, "added": 0, "removed": 0, "changed": 0},
                "word_churn": 0,
                "churn_pct": 0.0,
                "number_change_paragraphs": 0,
                "changes": [],
                "returned_changes": 0,
                "total_changes": 0,
                "truncated": bool(present and present.get("truncated")),
                "changes_truncated": False,
            })
            continue

        diff = diff_section_texts(
            previous_section["text"], current_section["text"],
            section_key=key, section_label=spec["label"],
        )
        note = ""
        if diff["total_changes"] == 0:
            note = "No added, removed, or materially changed paragraphs were detected in the compared text."
        elif diff["changes_truncated"]:
            note = (
                f"Showing the {diff['returned_changes']} highest-ranked of "
                f"{diff['total_changes']} detected changes in this section."
            )
        if current_section.get("truncated") or previous_section.get("truncated"):
            note = (note + " " if note else "") + (
                "This section exceeded the comparison size cap, so counts cover "
                "the capped portion only."
            )
        sections.append({
            **base,
            **diff,
            "note": note,
            "truncated": bool(
                diff["truncated"]
                or current_section.get("truncated")
                or previous_section.get("truncated")
            ),
        })

    compared = [section for section in sections if section["status"] == "compared"]
    missing = [section for section in sections if section["status"] != "compared"]
    total_old_words = sum(section["old"]["words"] for section in compared)
    total_new_words = sum(section["new"]["words"] for section in compared)
    word_churn = sum(section["word_churn"] for section in compared)
    largest = max(compared, key=lambda section: section["word_churn"], default=None)
    payload["sections"] = sections
    payload["summary"] = {
        "sections_compared": len(compared),
        "sections_missing": len(missing),
        "added": sum(section["counts"]["added"] for section in compared),
        "removed": sum(section["counts"]["removed"] for section in compared),
        "changed": sum(section["counts"]["changed"] for section in compared),
        "unchanged": sum(section["counts"]["unchanged"] for section in compared),
        "word_churn": word_churn,
        "churn_pct": (
            round(100 * word_churn / max(1, total_old_words + total_new_words), 1)
            if total_old_words or total_new_words else 0.0
        ),
        "number_change_paragraphs": sum(
            section["number_change_paragraphs"] for section in compared),
        "largest_churn_section": (
            {
                "key": largest["key"],
                "label": largest["label"],
                "word_churn": largest["word_churn"],
                "churn_pct": largest["churn_pct"],
            }
            if largest and largest["word_churn"] else None
        ),
    }

    if compared:
        payload["status"] = "ok"
    else:
        payload["status"] = "unavailable"
        payload["reason"] = {
            "code": "unparseable_sections",
            "message": (
                "The two filings were found, but no comparable major section "
                "could be reliably extracted from both primary documents. "
                "No diff is shown rather than guessing at section boundaries."
            ),
            "retryable": False,
        }
    return payload


def _unavailable_payload(ticker: str, company_name: str, cik, code: str,
                         message: str, retryable: bool = False,
                         form: str = "", current=None, previous=None,
                         limitations=None) -> dict:
    payload = _base_payload(ticker, company_name, cik)
    payload.update({
        "status": "unavailable",
        "form": form,
        "current": current,
        "previous": previous,
        "limitations": list(limitations or []),
        "reason": {
            "code": code,
            "message": message,
            "retryable": retryable,
        },
    })
    return payload


def _error_payload(ticker: str, code: str, message: str,
                   retryable: bool = True) -> dict:
    payload = _base_payload(ticker)
    payload.update({
        "status": "error",
        # Top-level error is intentional: the orchestrator cache
        # helper treats it as degraded and shortens HTTP cache TTL.
        "error": message,
        "reason": {
            "code": code,
            "message": message,
            "retryable": retryable,
        },
    })
    return payload


async def _fetch_document_text(filing: dict) -> tuple[str, bool, int]:
    raw = await fetch_bytes(
        filing["url"],
        headers={"User-Agent": edgar_mod.UA},
        timeout=45,
    )
    if len(raw) > MAX_DOCUMENT_BYTES:
        raise ValueError("oversized_document")
    text, truncated = _html_to_text_with_meta(raw)
    return text, truncated, len(raw)


async def filing_diff_for_ticker(ticker: str) -> dict:
    """Fetch and compare the latest comparable filing pair for a ticker."""
    normalized = str(ticker or "").strip().upper()
    if not TICKER_RE.fullmatch(normalized):
        raise ValueError("Enter a valid ticker symbol.")

    try:
        facts = await async_get_company_facts(normalized)
        if not isinstance(facts, dict) or facts.get("error"):
            return _unavailable_payload(
                normalized, "", None, "ticker_not_found",
                f"{normalized} was not found in SEC EDGAR's company ticker list. "
                "It may be private, delisted, or use a different SEC ticker.",
            )
        company_name = facts.get("company_name", "")
        cik = facts.get("cik")
        submissions = await _submissions(facts["cik_padded"])
        recent = ((submissions or {}).get("filings") or {}).get("recent") or {}
        pair = select_filing_pair(int(cik), recent)
        if pair["status"] != "ok":
            return _unavailable_payload(
                normalized, company_name, cik,
                pair.get("code", "unavailable"),
                pair.get("message", "Filing Diff is unavailable for this ticker."),
                retryable=bool(pair.get("retryable")),
                form=pair.get("form", ""),
                current=pair.get("current"),
                limitations=pair.get("limitations"),
            )

        current = pair["current"]
        previous = pair["previous"]
        limitations = list(pair.get("limitations") or [])
        # Sequential document fetches respect SEC fair access and
        # avoid bursting the Worker's shared egress address.
        try:
            current_text, current_truncated, current_bytes = await _fetch_document_text(current)
            previous_text, previous_truncated, previous_bytes = await _fetch_document_text(previous)
        except ValueError as exc:
            if str(exc) == "oversized_document":
                return _unavailable_payload(
                    normalized, company_name, cik, "oversized_document",
                    "One of the primary filing documents exceeds Filing Diff's "
                    f"{MAX_DOCUMENT_BYTES // (1024 * 1024)} MB safety cap. "
                    "The SEC source links are shown, but no partial diff is fabricated.",
                    form=pair["form"], current=current, previous=previous,
                    limitations=limitations,
                )
            raise

        current["document_bytes"] = current_bytes
        previous["document_bytes"] = previous_bytes
        if len(current_text) < 4_000 or len(previous_text) < 4_000:
            return _unavailable_payload(
                normalized, company_name, cik, "unparseable_document",
                "One of the primary documents did not contain enough extractable "
                "text to compare safely. It may be a scanned, image-only, or "
                "non-HTML filing. No diff is shown.",
                form=pair["form"], current=current, previous=previous,
                limitations=limitations,
            )
        if current_truncated or previous_truncated:
            limitations.append(
                "One document exceeded the extracted-text cap; section counts "
                "cover the capped text and are labelled where truncated."
            )
        limitations.extend([
            "Only the primary filing documents are compared; exhibits and material incorporated by reference are not included.",
            "Tables are flattened to text, so formatting or row-order changes can appear as text changes. Verify material passages in the linked SEC documents.",
            "Returned changes are ranked and capped for readability; section counts cover the compared text unless a truncation note says otherwise.",
        ])
        payload = build_filing_diff_payload(
            normalized, company_name, cik, current, previous,
            current_text, previous_text, limitations=limitations,
        )
        payload["source"]["submissions_url"] = (
            f"https://data.sec.gov/submissions/CIK{facts['cik_padded']}.json"
        )
        return payload
    except WorkerHTTPError as exc:
        if exc.code == 429:
            return _error_payload(
                normalized, "sec_rate_limited",
                "SEC EDGAR is rate-limiting requests right now. Wait a moment and retry.",
                retryable=True,
            )
        return _error_payload(
            normalized, "sec_upstream_error",
            "SEC EDGAR could not be reached or returned an error. Retry shortly.",
            retryable=True,
        )
    except (TimeoutError, asyncio.TimeoutError):
        return _error_payload(
            normalized, "sec_timeout",
            "SEC EDGAR took too long to respond. Retry shortly.",
            retryable=True,
        )
    except ValueError:
        raise
    except Exception:
        return _error_payload(
            normalized, "filing_diff_error",
            "Filing Diff could not complete this comparison. Retry shortly, or open the SEC filings directly.",
            retryable=True,
        )


_CACHE: dict[str, tuple[float, dict]] = {}
_INFLIGHT: dict[str, asyncio.Task] = {}


def _clear_filing_diff_cache() -> None:
    _CACHE.clear()
    _INFLIGHT.clear()


async def filing_diff_cached(ticker: str) -> dict:
    """In-isolate cache + in-flight dedupe around the SEC comparison.

    HTTP cache headers are set by the orchestrator route; this layer
    prevents duplicate SEC work inside a warm Worker isolate.
    """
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
        task = asyncio.create_task(filing_diff_for_ticker(normalized))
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

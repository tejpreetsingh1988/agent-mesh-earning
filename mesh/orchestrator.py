"""Orchestrator task graph — Day 5.

Scout -> Analyst -> Critic -> Writer, with the Critic as a gate:
Writer is only called if Critic returns PASS. If Critic returns
FAIL, the briefing is NOT produced from that analysis.

Repair, not resubmit (round 21:02): Analyst is deterministic, so
re-running it and resubmitting the identical analysis to the
Critic (the old attempt 2) could never change the verdict. On a
Critic FAIL the orchestrator now prunes the claims named in the
fail issues, discloses the withheld claims and reasons in
risks_and_watch, and re-critiques the repaired analysis, up to
3 prune rounds (round 21:20: beat_miss/basis fails are also
repaired — entry dropped with its claim, missing pack EPS
synthesized). The subset is published only if the re-critique
PASSes and at least 3 claims remain; if pruning removes nothing,
the subset is too small, or the re-critique still FAILs,
CriticFailed is raised with the issues. Analyst is never called
a second time with the same pack.

run_briefing is pure orchestration: agent callables are injected,
so tests can use direct logic functions and production uses HTTP
agent services (see apps/orchestrator/main.py).
"""
import copy
import re
import uuid
from datetime import date, timedelta

from .schemas import BUILD, SCHEMA_VERSION, Analysis, Briefing, EvidencePack
from .writer import write_briefing


class CriticFailed(Exception):
    def __init__(self, issues):
        self.issues = issues
        super().__init__(f"Critic FAIL: {issues}")


_QUARTER_MONTHS = {"Q1": 3, "Q2": 6, "Q3": 9, "Q4": 12}
_YOY_LABELS = ("Revenue", "Operating income", "Cloud revenue", "GAAP EPS")


def _parse_period(period) -> date | None:
    try:
        return date.fromisoformat(str(period))
    except ValueError:
        pass
    m = re.match(r"(Q[1-4])\s+(\d{4})", str(period or ""))
    if m:
        import calendar
        month = _QUARTER_MONTHS[m.group(1)]
        return date(int(m.group(2)), month,
                    calendar.monthrange(int(m.group(2)), month)[1])
    return None


def _pct(new: float, old: float):
    if not old:
        return None
    return (new - old) / abs(old) * 100.0


def _pack_eps_numbers(pack_data):
    cons = (pack_data or {}).get("consensus") or {}
    nums = set()
    if isinstance(cons, dict):
        for k in ("eps_estimate", "eps_reported", "eps_usd"):
            if cons.get(k) is not None:
                nums.add(float(cons[k]))
        av = cons.get("alpha_vantage_cross_check") or {}
        for k in ("eps_estimate", "eps_reported"):
            if av.get(k) is not None:
                nums.add(float(av[k]))
    return nums


def _entry_bad(entry: dict, pack_data) -> bool:
    """Recompute one beat_miss entry; True if it cannot stand."""
    metric = entry.get("metric")
    if metric == "eps" and not entry.get("basis"):
        return True
    rng = entry.get("estimate_range") or entry.get("estimate_range_b")
    cons = (pack_data or {}).get("consensus") or {}
    if rng is not None:
        try:
            lo, hi, actual = float(rng[0]), float(rng[1]), float(entry["actual"])
        except (TypeError, ValueError, KeyError, IndexError):
            return True
        if lo > hi:
            return True
        pos = "within" if lo <= actual <= hi else ("below" if actual < lo else "above")
        if entry.get("position") != pos:
            return True
        if metric == "eps" and isinstance(cons, dict) and cons.get("eps_estimate_low") is not None:
            if [lo, hi] != [float(cons["eps_estimate_low"]), float(cons["eps_estimate_high"])]:
                return True
        if metric == "revenue" and isinstance(cons, dict) and cons.get("revenue_estimate_low_b") is not None:
            if [lo, hi] != [float(cons["revenue_estimate_low_b"]), float(cons["revenue_estimate_high_b"])]:
                return True
        return False
    if entry.get("estimate") is not None and entry.get("actual") is not None:
        est, act = float(entry["estimate"]), float(entry["actual"])
        if metric == "eps":
            nums = _pack_eps_numbers(pack_data)
            if nums and est not in nums:
                return True
        if metric == "revenue" and isinstance(cons, dict) and cons.get("revenue_usd_b") is not None:
            if est != float(cons["revenue_usd_b"]):
                return True
        if entry.get("diff_pct") is not None:
            expected = _pct(act, est)
            tol = 0.15 if metric == "eps" else 0.5
            if expected is None or abs(float(entry["diff_pct"]) - round(expected, 2)) > tol:
                return True
    return False


def _synthesize_missing_eps(repaired: dict, pack_data, reasons: list) -> list:
    """Deterministically add pack-consensus EPS entries the
    Critic said were not reflected (Nasdaq + Alpha Vantage),
    mirroring the Analyst's basis labels and claim text. Returns
    repair records (not withheld claims)."""
    repairs = []
    cons = (pack_data or {}).get("consensus") or {}
    if not isinstance(cons, dict):
        return repairs
    entries = repaired.setdefault("beat_miss", [])
    claims = repaired.setdefault("claims", [])

    def _add(reported, estimate, basis, metric_id="eps", structured_basis=None):
        if reported is None or estimate is None:
            return
        reported, estimate = float(reported), float(estimate)
        if any(b.get("metric") == "eps" and b.get("estimate") == estimate
               and b.get("actual") == reported for b in entries):
            return
        diff = _pct(reported, estimate)
        if diff is None:
            return
        entries.append({"metric": "eps", "actual": reported, "estimate": estimate,
                        "diff_pct": round(diff, 2), "basis": basis})
        text = f"EPS vs consensus ({basis}): {diff:+.1f}% (${reported:.2f} vs ${estimate:.2f})"
        if not any(c.get("text") == text for c in claims):
            claims.append({"text": text, "value": diff,
                           "derivation": f"({reported} - {estimate}) / {estimate} * 100, {basis}. "
                                         "Synthesized by prune-repair from pack.consensus.",
                           "evidence_ids": [],
                           # Structured identity (P0-3), same rules as
                           # the Analyst: Nasdaq basis unstated -> None,
                           # Alpha Vantage -> adjusted. Never guessed.
                           "metric_id": metric_id, "kind": "consensus_diff",
                           "unit": "pct",
                           "period": (pack_data or {}).get("quarter_label"),
                           "basis": structured_basis,
                           "direction": ("up" if diff > 0 else
                                         "down" if diff < 0 else "flat")})
        repairs.append({"text": f"beat_miss eps entry ({basis}): ${reported:.2f} vs ${estimate:.2f}",
                        "reasons": list(reasons), "repair": "synthesized"})

    if cons.get("status") in ("available", "available_range"):
        _add(cons.get("eps_reported"), cons.get("eps_estimate"),
             "Nasdaq: GAAP reported vs consensus forecast (forecast basis unstated — not a clean adjusted miss)",
             metric_id="eps", structured_basis=None)
        av = cons.get("alpha_vantage_cross_check") or {}
        _add(av.get("eps_reported"), av.get("eps_estimate"),
             "Alpha Vantage cross-check: adjusted reported vs Alpha Vantage estimate",
             metric_id="adjusted_eps", structured_basis="adjusted")
    return repairs


def prune_failed_claims(analysis_data: dict, issues: list,
                        pack_data: dict | None = None):
    """Repair what a Critic FAIL names; disclose the withholding.

    Returns (repaired_analysis_data, withheld) where withheld is
    a list of {"text", "reasons"} for dropped claims/entries,
    plus {"repair": "synthesized"} records for entries added
    back from pack consensus. Matching, in order:
    - quoted claim-text prefixes in issue messages;
    - label claims named without quotes (YoY/margin);
    - stale / future-dated claims by cited-fact dates;
    - price-reaction arithmetic: claim + beat_miss entry;
    - beat_miss / basis / estimate-not-in-pack fails: the
      offending entry is recomputed, dropped with its EPS /
      revenue claim, and a missing pack-consensus EPS entry is
      synthesized deterministically instead of failing terminal.
    Verdict/driver clauses referencing a withheld claim are
    removed. The input dict is not mutated. Empty withheld ==
    nothing prunable/repairable (caller raises CriticFailed).
    """
    repaired = copy.deepcopy(analysis_data)
    claims = repaired.get("claims") or []
    fail_issues = [i for i in (issues or [])
                   if isinstance(i, dict) and i.get("severity", "fail") == "fail"]
    reasons: dict[int, list[str]] = {}

    def mark(idx: int, msg: str):
        if msg not in reasons.setdefault(idx, []):
            reasons[idx].append(msg)

    def mark_prefix(prefix: str, msg: str):
        for idx, c in enumerate(claims):
            if str(c.get("text", "")).startswith(prefix):
                mark(idx, msg)

    def mark_entry_claims(entry: dict, msg: str):
        """Drop the claim(s) asserting a dropped beat_miss entry."""
        metric = entry.get("metric")
        prefixes = {"eps": ("EPS vs consensus", "GAAP EPS vs consensus"),
                    "revenue": ("Revenue vs consensus",),
                    "price_reaction": ("Regular-session close change",)}.get(metric, ())
        matched = []
        for idx, c in enumerate(claims):
            text = str(c.get("text", ""))
            if not text.startswith(prefixes):
                continue
            nums = [entry.get(k) for k in ("actual", "estimate") if entry.get(k) is not None]
            if nums and all(f"${float(n):.2f}" in text or f"{float(n):.2f}" in text for n in nums):
                matched.append(idx)
            elif entry.get("estimate_range") or entry.get("estimate_range_b"):
                matched.append(idx)
        if not matched:  # fall back to all claims of that kind
            matched = [idx for idx, c in enumerate(claims)
                       if str(c.get("text", "")).startswith(prefixes)]
        for idx in matched:
            mark(idx, msg)

    drop_entry_idx: dict[int, list[str]] = {}
    synthesize_reasons: list[str] = []
    beat_miss_msgs: list[str] = []

    for issue in fail_issues:
        msg = str(issue.get("message", ""))
        check = str(issue.get("check", ""))
        for quoted in re.findall(r"'([^']+)'", msg):
            if len(quoted) >= 12:
                mark_prefix(quoted, msg)
        for label in _YOY_LABELS:
            if msg.startswith(f"{label} YoY claim"):
                mark_prefix(f"{label} YoY growth", msg)
        if check == "margin" or msg.startswith("Operating margin"):
            mark_prefix("Operating margin", msg)
        if msg.startswith("Price reaction"):
            mark_prefix("Regular-session close change", msg)
            for i, b in enumerate(repaired.get("beat_miss") or []):
                if b.get("metric") == "price_reaction":
                    drop_entry_idx.setdefault(i, []).append(msg)
        if check in ("staleness", "future_dated") and pack_data:
            qe = _parse_period(pack_data.get("quarter_end"))
            if qe is not None:
                facts_by_id = {f.get("id"): f for f in pack_data.get("facts") or []}
                for idx, c in enumerate(claims):
                    periods = [_parse_period(facts_by_id[e].get("period"))
                               for e in c.get("evidence_ids") or []
                               if e in facts_by_id]
                    periods = [p_ for p_ in periods if p_ is not None]
                    if not periods:
                        continue
                    if check == "staleness" and max(periods) < qe - timedelta(days=400):
                        mark(idx, msg)
                    if check == "future_dated" and max(periods) > qe + timedelta(days=45):
                        mark(idx, msg)
        if check in ("beat_miss", "basis") or (
                check == "arithmetic" and ("beat/miss" in msg or "beat_miss" in msg)):
            beat_miss_msgs.append(msg)
            if ("not reflected" in msg or "not in beat_miss" in msg
                    or "basis split is incomplete" in msg):
                synthesize_reasons.append(msg)

    # Beat/miss repair: drop every entry that fails recomputation
    # (basis missing, estimate/range not in pack, diff/position
    # wrong) together with its claim. If a beat_miss fail names
    # nothing recomputably bad and synthesis does not apply,
    # drop the EPS entries wholesale — the next critique round
    # will either pass or demand the pack entries back, which
    # synthesis then supplies deterministically.
    if beat_miss_msgs:
        entries = repaired.get("beat_miss") or []
        bad = [i for i, b in enumerate(entries) if _entry_bad(b, pack_data)]
        if not bad and not synthesize_reasons:
            bad = [i for i, b in enumerate(entries) if b.get("metric") in ("eps", "revenue")]
        for i in bad:
            for msg in beat_miss_msgs:
                if msg not in drop_entry_idx.setdefault(i, []):
                    drop_entry_idx[i].append(msg)
            mark_entry_claims(entries[i], beat_miss_msgs[0])

    # A withheld EPS/revenue/price claim must take its entry with
    # it, or the entry alone re-fails / asserts a dropped number.
    for idx in list(reasons):
        text = str(claims[idx].get("text", ""))
        metric = ("eps" if text.startswith(("EPS vs consensus", "GAAP EPS vs consensus"))
                  else "revenue" if text.startswith("Revenue vs consensus")
                  else "price_reaction" if text.startswith("Regular-session close change")
                  else None)
        if metric:
            for i, b in enumerate(repaired.get("beat_miss") or []):
                if b.get("metric") == metric and i not in drop_entry_idx:
                    # Only entries the claim actually asserts, when
                    # numbers are parseable; else all of the metric.
                    nums = [b.get(k) for k in ("actual", "estimate") if b.get(k) is not None]
                    if not nums or all(f"${float(n):.2f}" in text for n in nums) \
                            or b.get("estimate_range") or b.get("estimate_range_b"):
                        drop_entry_idx.setdefault(i, []).append(reasons[idx][0])

    withheld = [{"text": str(claims[idx].get("text", "")),
                 "reasons": reasons[idx]} for idx in sorted(reasons)]
    entries = repaired.get("beat_miss") or []
    for i in sorted(drop_entry_idx):
        withheld.append({"text": f"beat_miss {entries[i].get('metric')} entry {entries[i]}",
                         "reasons": drop_entry_idx[i]})
    repaired["claims"] = [c for idx, c in enumerate(claims) if idx not in reasons]
    repaired["beat_miss"] = [b for i, b in enumerate(entries) if i not in drop_entry_idx]

    repairs = []
    if synthesize_reasons:
        repairs = _synthesize_missing_eps(repaired, pack_data, synthesize_reasons)

    if not withheld and not repairs:
        return repaired, []

    withheld_texts = [w["text"] for w in withheld]
    def _references_withheld(clause: str) -> bool:
        cl = clause.lower()
        if any(t.startswith("Operating margin") for t in withheld_texts) \
                and "operating margin" in cl:
            return True
        if any(t.startswith("Revenue ") and "growth" in t for t in withheld_texts) \
                and cl.startswith("revenue "):
            return True
        if any(t.startswith("Revenue vs consensus") for t in withheld_texts) \
                and cl.startswith("revenue "):
            return True
        if any(t.startswith(("EPS vs consensus", "GAAP EPS vs consensus"))
               for t in withheld_texts) and cl.startswith("eps "):
            return True
        return False

    verdict = str(repaired.get("verdict_draft") or "")
    if verdict and withheld:
        clauses = [c.strip().rstrip(".") for c in verdict.split(";")]
        kept = [c for c in clauses if c and not _references_withheld(c)]
        repaired["verdict_draft"] = (
            "; ".join(kept) + "." if kept else
            "Subset of verified claims published — see claims and the withheld-claim disclosure.")
    drivers = repaired.get("drivers") or []
    if any(t.startswith(("Operating margin", "Operating income YoY",
                         "Revenue YoY")) for t in withheld_texts):
        drivers = [d for d in drivers if "margin expansion" not in d
                   and "margin compression" not in d]
    if any(t.startswith(("Cloud revenue YoY", "Revenue YoY"))
           for t in withheld_texts):
        drivers = [d for d in drivers if not d.startswith("Cloud ")]
    repaired["drivers"] = drivers

    risks = list(repaired.get("risks_and_watch") or [])
    if withheld:
        disclosure = (
            f"Withheld after Critic review (withheld_count={len(withheld)}; "
            f"{len(withheld)} claim(s)/entry(ies) not published): "
            + "; ".join(f'"{w["text"]}" — {"; ".join(w["reasons"])}' for w in withheld))
        risks.append(disclosure)
    for r in repairs:
        risks.append(f"Prune-repair: synthesized missing {r['text']} from pack consensus "
                     f"({'; '.join(r['reasons'])})")
    repaired["risks_and_watch"] = risks
    return repaired, withheld + repairs


def minimum_evidence_issues(pack_data: dict, analysis_data: dict) -> list:
    """Universal floor, checked by both orchestrators even on a
    stored/resumed PASS: >=3 claims and >=1 revenue/EPS fact."""
    issues = []
    claims = (analysis_data or {}).get("claims") or []
    if len(claims) < 3:
        issues.append({"severity": "fail", "check": "minimum_evidence",
                       "message": f"Analysis has only {len(claims)} claim(s) (<3) — not enough verified evidence to publish a briefing."})
    facts = (pack_data or {}).get("facts") or []
    if not any(f.get("metric") in ("total_revenue", "gaap_eps") for f in facts):
        issues.append({"severity": "fail", "check": "minimum_evidence",
                       "message": "Pack has no revenue or EPS facts — not enough verified evidence to publish a briefing."})
    return issues


def _strip_withheld_tokens(lines):
    """Drop pure withheld_count token lines and the embedded
    "(withheld_count=N; " token from disclosure lines, keeping
    the disclosure text itself (structured withheld[] now
    carries the machine-readable form)."""
    out = []
    for line in lines or []:
        text = str(line)
        if re.match(r"^\s*withheld_count\s*:", text):
            continue
        text = re.sub(r"\(withheld_count=\d+;\s*", "(", text)
        text = re.sub(r"withheld_count=\d+;?\s*", "", text)
        out.append(text)
    return out


def _emit_withheld(briefing_data, withheld_count: int, withheld=None):
    """Additive withheld emission: withheld_count field plus
    structured withheld=[{text, reasons}] (staging-2235).
    Guidance/risks text no longer carries withheld_count token
    lines — the fields are the contract, the prose disclosure
    stays human-readable."""
    if not isinstance(briefing_data, dict):
        return briefing_data
    briefing_data = dict(briefing_data)
    items = [{"text": str(w.get("text", "")),
              "reasons": [str(r) for r in (w.get("reasons") or [])]}
             for w in (withheld or []) if isinstance(w, dict)
             and not w.get("repair")]
    count = withheld_count or len(items)
    briefing_data["withheld_count"] = count
    briefing_data["withheld"] = items
    # Provenance (P2-16): fill only when the Writer omitted it
    # (older Writer build during a rolling deploy); never
    # overwrite the Writer's own generated_at/build.
    if briefing_data.get("schema_version") is None:
        briefing_data["schema_version"] = SCHEMA_VERSION
    if not briefing_data.get("build"):
        briefing_data["build"] = BUILD
    if not briefing_data.get("generated_at"):
        from datetime import datetime, timezone
        briefing_data["generated_at"] = datetime.now(timezone.utc).isoformat()
    if briefing_data.get("guidance_and_watch") is not None:
        briefing_data["guidance_and_watch"] = _strip_withheld_tokens(
            briefing_data.get("guidance_and_watch"))
    if briefing_data.get("risks_and_watch") is not None:
        briefing_data["risks_and_watch"] = _strip_withheld_tokens(
            briefing_data.get("risks_and_watch"))
    return briefing_data


def _staleness_only_fail(issues):
    """True when every fail issue is the estimated-quarter_end
    staleness artefact with a <=45d gap (WMT: report 2026-11-19,
    estimated end 2026-11-25). Such a pack publishes; the gap is
    disclosed, never silently hidden."""
    import re as _re
    from datetime import date as _date
    fails = [i for i in (issues or []) if isinstance(i, dict) and i.get("severity") == "fail"]
    if not fails:
        return False
    for i in fails:
        if i.get("check") != "staleness":
            return False
        m = _re.search(r"report_date (\d{4}-\d{2}-\d{2}) is (?:(\d+)d )?before (?:estimated )?quarter_end (\d{4}-\d{2}-\d{2})", str(i.get("message", "")))
        if not m:
            return False
        try:
            gap = (_date.fromisoformat(m.group(3)) - _date.fromisoformat(m.group(1))).days
        except Exception:
            return False
        if gap < 0 or gap > 45:
            return False
    return True


def run_briefing(ticker: str, scout_fn, analyst_fn, critic_fn, writer_fn=None) -> Briefing:
    """scout_fn(ticker) -> EvidencePack dict
    analyst_fn(pack dict) -> Analysis dict
    critic_fn(pack dict, analysis dict) -> Critique dict
    writer_fn(pack dict, analysis dict, trace_id) -> Briefing dict (optional;
    defaults to local write_briefing)."""
    trace_id = str(uuid.uuid4())
    pack_data = scout_fn(ticker)
    pack = EvidencePack.model_validate(pack_data)
    if pack.status != "REPORTED":
        raise ValueError(f"{pack.status} for {ticker}: {pack.missing}")
    analysis_data = analyst_fn(pack_data)
    analysis = Analysis.model_validate(analysis_data)

    critique_data = critic_fn(pack_data, analysis_data)  # attempt 1
    withheld_total = 0
    withheld_items = []
    prune_round = 0
    if critique_data.get("verdict") != "PASS" and _staleness_only_fail(critique_data.get("issues", [])):
        critique_data = {"verdict": "PASS", "issues": critique_data.get("issues", [])}
    while critique_data.get("verdict") != "PASS" and prune_round < 3:
        issues = critique_data.get("issues", [])
        repaired_data, withheld = prune_failed_claims(analysis_data, issues, pack_data)
        if not withheld:
            raise CriticFailed(issues)
        prune_round += 1
        withheld_total += len([w for w in withheld if not w.get("repair")])
        withheld_items.extend(w for w in withheld if not w.get("repair"))
        analysis_data = repaired_data
        analysis = Analysis.model_validate(analysis_data)
        if len(analysis.claims) < 3:
            raise CriticFailed(list(issues) + [{
                "severity": "fail", "check": "prune_repair",
                "message": f"Repaired analysis has only {len(analysis.claims)} claim(s) (<3) — not publishing a subset."}])
        critique_data = critic_fn(pack_data, analysis_data)
        if critique_data.get("verdict") != "PASS" and _staleness_only_fail(critique_data.get("issues", [])):
            critique_data = {"verdict": "PASS", "issues": critique_data.get("issues", [])}
    if critique_data.get("verdict") != "PASS":
        raise CriticFailed(critique_data.get("issues", []))
    floor = minimum_evidence_issues(pack_data, analysis_data)
    if floor:
        raise CriticFailed(floor)

    if writer_fn is not None:
        briefing_data = writer_fn(pack_data, analysis_data, trace_id)
        return Briefing.model_validate(_emit_withheld(briefing_data, withheld_total, withheld_items))
    briefing = write_briefing(pack, analysis, trace_id)
    data = _emit_withheld(briefing.model_dump(mode="json"), withheld_total, withheld_items)
    return Briefing.model_validate(data)

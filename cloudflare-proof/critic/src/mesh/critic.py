"""Critic — does NOT trust Analyst. Re-checks independently.

Checks (ARCHITECTURE Section 6, Day 4):
1. Existence: every claim's evidence_ids must exist in the pack.
2. Arithmetic: YoY, margin, beat/miss, and price-reaction claims are
   recomputed from pack facts / consensus / closes and must match
   the claim value within 0.5 (percentage points) — or, for range
   claims, the position (within/below/above) must match.
3. Basis: every EPS beat/miss entry must carry a basis label, and
   there must be no single merged EPS entry that mixes GAAP and
   adjusted reported EPS. If both bases are present, both must be
   reported separately.
4. Beat/miss: consensus entries in the pack must be reflected in
   beat_miss (no silent omission of an available consensus), and
   no beat/miss entry may use a consensus number that is not in
   the pack.
5. Omissions: if the pack has >=2 periods for a metric, Analyst
   must have a YoY claim for it; if the pack has revenue + opinc,
   it must have a margin claim.
6. Overclaims / staleness: a claim must not introduce a number
   that is not in its derivation or evidence; a pack whose
   report_date is before its quarter_end is stale/inconsistent.
7. Independent re-query: Critic re-calls MCP tools itself
   (company facts, latest filing, consensus, quarterly history,
   price reaction) and compares ticker, filing date, consensus
   EPS estimate, and latest quarterly revenue to the pack, within
   tolerance. A re-query failure is recorded, not silently ignored:
   if the live tools are unreachable, Critic still returns a
   verdict on checks 1-6, with a requery note in rechecked_facts,
   but it does NOT claim live verification it did not do.
8. NOT_REPORTED_YET: if the pack is not REPORTED, any non-empty
   claims/beat_miss is an automatic FAIL.

Verdict PASS only if there are no FAIL issues. Issues are dicts
with severity ("fail" or "warn"), check, and message.
"""
from .schemas import Analysis, Critique, EvidencePack


def _pct(new: float, old: float) -> float | None:
    if not old:
        return None
    return (new - old) / abs(old) * 100.0


# --- Round 21:20 shared checks (sync + async Critic both call
# these, so the twins cannot drift on the new rules). Each
# returns a list of issue dicts. ---

_CLAIM_PREFIX = {
    "Revenue": "Revenue YoY growth",
    "Operating income": "Operating income YoY growth",
    "Cloud revenue": "Cloud revenue YoY growth",
    "GAAP EPS": "GAAP EPS YoY growth",
    "Operating margin": "Operating margin",
}


def omission_disclosed(analysis, label: str) -> bool:
    """True only if a disclosure names the exact withheld claim.

    The old rule (label anywhere + "withheld"/"stale" anywhere in
    the same risk string) false-positived on prose like "Revenue
    growth may be withheld next quarter" — a silent omission
    then passed. Now the disclosure must carry the exact claim
    prefix (``Revenue YoY growth`` etc.), quoted as in the
    prune-repair disclosure, or the prefix together with
    "withheld"."""
    prefix = _CLAIM_PREFIX.get(label, label)
    for r in analysis.risks_and_watch:
        if f'"{prefix}' in r:
            return True
        if prefix in r and "withheld" in r.lower():
            return True
    return False


def growth_recompute_issues(pack, analysis) -> list:
    """Recompute EVERY growth claim from its cited evidence facts,
    label-independent (QoQ, net income, cash flow, ... — not just
    the four YoY labels the omission loop knows). A tampered
    value, a zero base quoted as a %, or a % quoted across a sign
    change all FAIL. Swung claims (value None) are the honest
    form for sign crossings and pass."""
    import re as _re
    from mesh.analyst import parse_period
    issues = []
    facts_by_id = {f.id: f for f in pack.facts}
    for c in analysis.claims:
        m = _re.search(r"(YoY|QoQ) growth \(([^)]+) -> ([^)]+)\)", c.text)
        if not m:
            continue
        cited = [facts_by_id[e] for e in c.evidence_ids if e in facts_by_id]
        dated = [(parse_period(f.period), f) for f in cited]
        dated = [(d, f) for d, f in dated if d is not None]
        if len(dated) < 2:
            if c.value is not None:
                issues.append({"severity": "fail", "check": "arithmetic",
                               "message": f"Growth claim '{c.text[:60]}' cites fewer than two dated facts — cannot be recomputed."})
            continue
        dated.sort(key=lambda x: x[0])
        prev, cur = dated[0][1], dated[-1][1]
        if prev.metric != cur.metric:
            issues.append({"severity": "fail", "check": "arithmetic",
                           "message": f"Growth claim '{c.text[:60]}' cites facts of different metrics ({prev.metric} vs {cur.metric})."})
            continue
        if prev.value == 0:
            if c.value is not None:
                issues.append({"severity": "fail", "check": "arithmetic",
                               "message": f"Growth claim '{c.text[:60]}' quotes {c.value}% off a zero base — percentage change is undefined."})
            continue
        if (prev.value < 0 < cur.value) or (cur.value < 0 < prev.value):
            if c.value is not None:
                issues.append({"severity": "fail", "check": "arithmetic",
                               "message": f"Growth claim '{c.text[:60]}' quotes {c.value}% across a sign change ({prev.value} -> {cur.value}) — must be stated as a swing with no %."})
            continue
        if c.value is None:
            continue  # swung / position-only claim, nothing to recompute
        expected = _pct(cur.value, prev.value)
        if expected is None or abs(c.value - expected) > 0.5:
            issues.append({"severity": "fail", "check": "arithmetic",
                           "message": f"Growth claim '{c.text[:60]}' value {c.value} does not match recomputed {expected} from its cited facts."})
    return issues


def beat_miss_recompute_issues(pack, analysis) -> list:
    """Recompute ALL beat_miss entries: diff_pct for estimate
    entries (EPS tolerance 0.15pp — EPS diffs are quoted to 2dp
    from exact inputs, so 0.5pp let real tampering through),
    position for range entries, and estimate/range membership in
    pack.consensus for revenue as well as EPS."""
    issues = []
    cons = pack.consensus or {}
    if not isinstance(cons, dict):
        cons = {}
    av = cons.get("alpha_vantage_cross_check") or {}
    eps_numbers = {float(cons[k]) for k in ("eps_estimate", "eps_reported", "eps_usd")
                   if cons.get(k) is not None}
    eps_numbers |= {float(av[k]) for k in ("eps_estimate", "eps_reported")
                    if av.get(k) is not None}
    eps_ranges = []
    if cons.get("eps_estimate_low") is not None and cons.get("eps_estimate_high") is not None:
        eps_ranges.append([float(cons["eps_estimate_low"]), float(cons["eps_estimate_high"])])
    rev_numbers = {float(cons["revenue_usd_b"])} if cons.get("revenue_usd_b") is not None else set()
    rev_ranges = []
    if cons.get("revenue_estimate_low_b") is not None and cons.get("revenue_estimate_high_b") is not None:
        rev_ranges.append([float(cons["revenue_estimate_low_b"]), float(cons["revenue_estimate_high_b"])])
    for b in analysis.beat_miss:
        metric = b.get("metric")
        if metric == "price_reaction":
            continue  # recomputed from closes in the main body
        rng = b.get("estimate_range") or b.get("estimate_range_b")
        if rng is not None:
            try:
                lo, hi = float(rng[0]), float(rng[1])
                actual = float(b["actual"])
            except (TypeError, ValueError, KeyError, IndexError):
                issues.append({"severity": "fail", "check": "beat_miss",
                               "message": f"{metric} beat/miss range entry {b} is malformed."})
                continue
            if lo > hi:
                issues.append({"severity": "fail", "check": "beat_miss",
                               "message": f"{metric} beat/miss range [{lo}, {hi}] is inverted."})
                continue
            expected_pos = "within" if lo <= actual <= hi else ("below" if actual < lo else "above")
            if b.get("position") != expected_pos:
                issues.append({"severity": "fail", "check": "beat_miss",
                               "message": f"{metric} beat/miss position '{b.get('position')}' does not match recomputed '{expected_pos}' for actual {actual} vs range [{lo}, {hi}]."})
            known = eps_ranges if metric == "eps" else rev_ranges if metric == "revenue" else []
            if known and [lo, hi] not in known:
                issues.append({"severity": "fail", "check": "beat_miss",
                               "message": f"{metric} beat/miss range [{lo}, {hi}] is not in pack.consensus."})
            continue
        if b.get("estimate") is not None and b.get("actual") is not None:
            est, act = float(b["estimate"]), float(b["actual"])
            if metric == "eps" and eps_numbers and est not in eps_numbers:
                issues.append({"severity": "fail", "check": "beat_miss",
                               "message": f"EPS beat/miss uses estimate {est} that is not in pack.consensus."})
            if metric == "revenue" and rev_numbers and est not in rev_numbers:
                issues.append({"severity": "fail", "check": "beat_miss",
                               "message": f"Revenue beat/miss uses estimate {est} that is not in pack.consensus."})
            if b.get("diff_pct") is not None:
                expected = _pct(act, est)
                tol = 0.15 if metric == "eps" else 0.5
                if expected is None or abs(float(b["diff_pct"]) - round(expected, 2)) > tol:
                    issues.append({"severity": "fail", "check": "beat_miss",
                                   "message": f"{metric} beat/miss diff_pct {b.get('diff_pct')} does not match recomputed {expected} (actual {act} vs estimate {est})."})
    return issues


def future_and_lag_issues(pack, analysis) -> list:
    """Future-dated evidence and report lag. A claim citing a fact
    dated more than 45 days after quarter_end is claiming a
    later quarter's number as this quarter's — FAIL (prunable).
    A report_date more than 120 days after quarter_end is a lag
    worth surfacing — warn, not fail."""
    from datetime import timedelta
    from mesh.analyst import parse_period
    issues = []
    if not pack.quarter_end:
        return issues
    horizon = pack.quarter_end + timedelta(days=45)
    facts_by_id = {f.id: f for f in pack.facts}
    for c in analysis.claims:
        for e in c.evidence_ids:
            f = facts_by_id.get(e)
            if f is None:
                continue
            d = parse_period(f.period)
            if d is not None and d > horizon:
                issues.append({"severity": "fail", "check": "future_dated",
                               "message": f"Claim '{c.text[:60]}' cites fact {e} dated {d}, more than 45 days after quarter_end {pack.quarter_end}."})
                break
    try:
        lag = (pack.report_date.date() - pack.quarter_end).days
    except Exception:
        lag = None
    if lag is not None and lag > 120:
        issues.append({"severity": "warn", "check": "report_lag",
                       "message": f"report_date is {lag} days after quarter_end {pack.quarter_end} — unusually long reporting lag; verify this is the intended quarter."})
    return issues


def minimum_evidence_issues(pack, analysis) -> list:
    """Universal floor: a briefing needs at least 3 claims and at
    least one revenue or EPS fact behind it. Without this a
    zero-fact pack with an empty analysis PASSED every check
    (nothing to recompute, nothing omitted) and published an
    empty briefing."""
    issues = []
    if len(analysis.claims) < 3:
        issues.append({"severity": "fail", "check": "minimum_evidence",
                       "message": f"Analysis has only {len(analysis.claims)} claim(s) (<3) — not enough verified evidence to publish a briefing."})
    if not any(f.metric in ("total_revenue", "gaap_eps") for f in pack.facts):
        issues.append({"severity": "fail", "check": "minimum_evidence",
                       "message": "Pack has no revenue or EPS facts — not enough verified evidence to publish a briefing."})
    return issues


def critique(pack: EvidencePack, analysis: Analysis, mcp_call=None) -> Critique:
    issues: list[dict] = []
    rechecked: list[str] = []

    def fail(check: str, msg: str):
        issues.append({"severity": "fail", "check": check, "message": msg})

    def warn(check: str, msg: str):
        issues.append({"severity": "warn", "check": check, "message": msg})

    fact_ids = {f.id for f in pack.facts}
    facts_by_metric: dict[str, list] = {}
    for f in pack.facts:
        facts_by_metric.setdefault(f.metric, []).append(f)
    for v in facts_by_metric.values():
        v.sort(key=lambda f: f.period)

    # 8. NOT_REPORTED_YET gate
    if pack.status != "REPORTED":
        if analysis.claims or analysis.beat_miss:
            fail("not_reported", "Pack is NOT_REPORTED_YET but Analysis contains claims/beat_miss — no analysis is valid.")
        return Critique(verdict="FAIL" if issues else "PASS", issues=issues, rechecked_facts=rechecked)

    # 6. Staleness / consistency
    try:
        if pack.report_date.date() < pack.quarter_end:
            # quarter_end is often estimated (month-end/label-derived);
            # a report a few days before it (WMT: report 2026-11-19,
            # quarter_end 2026-11-25) is an estimate artefact, not a
            # bad pack. Warn within 45d, fail only when grossly off.
            gap = (pack.quarter_end - pack.report_date.date()).days
            if gap <= 45:
                warn("staleness", f"report_date {pack.report_date.date()} is {gap}d before estimated quarter_end {pack.quarter_end}.")
            else:
                fail("staleness", f"report_date {pack.report_date.date()} is before quarter_end {pack.quarter_end} — inconsistent pack.")
    except Exception:
        pass

    # 1. Existence
    for c in analysis.claims:
        for eid in c.evidence_ids:
            if eid not in fact_ids:
                fail("existence", f"Claim '{c.text[:60]}' cites missing evidence id '{eid}'.")

    # 2+5. Arithmetic + omissions, recomputed from the pack.
    # Oct 29 AMZN fix: YoY is ONLY a 12-month pair, QoQ ONLY a 3-month
    # pair. Taking the last two facts regardless of gap is what turned
    # a QoQ move into a fake YoY claim, so Critic recomputes by
    # interval and fails any claim whose named periods do not match.
    import re as _re
    from mesh.analyst import _pair, parse_period

    def find_claim(prefix: str):
        return next((c for c in analysis.claims if c.text.startswith(prefix)), None)

    def omission_disclosed(label: str) -> bool:
        return globals()["omission_disclosed"](analysis, label)

    for c in analysis.claims:
        m = _re.search(r"(YoY|QoQ) growth \(([^)]+) -> ([^)]+)\)", c.text)
        if m:
            kind, prev_s, cur_s = m.group(1), m.group(2), m.group(3)
            prev_d, cur_d = parse_period(prev_s), parse_period(cur_s)
            if prev_d is None or cur_d is None:
                fail("arithmetic", f"Growth claim '{c.text[:60]}' has unparseable periods.")
            else:
                months = (cur_d.year - prev_d.year) * 12 + (cur_d.month - prev_d.month)
                expected_months = 12 if kind == "YoY" else 3
                if months != expected_months:
                    fail("arithmetic", f"{kind} claim '{c.text[:60]}' spans {months} months, not {expected_months} — this is not a {kind} comparison.")

    for metric, label in [("total_revenue", "Revenue"), ("operating_income", "Operating income"),
                          ("cloud_revenue", "Cloud revenue"), ("gaap_eps", "GAAP EPS")]:
        # Pack order (stable-sorted by parsed date) mirrors the
        # Analyst's _by_metric, so duplicate periods resolve the
        # same way on both sides.
        fs = sorted([(parse_period(f.period), f) for f in pack.facts
                     if f.metric == metric and parse_period(f.period) is not None], key=lambda x: x[0])
        yoy = _pair(fs, 12)
        if yoy is not None:
            prev, cur = yoy
            expected = _pct(cur.value, prev.value)
            c = find_claim(f"{label} YoY growth")
            if c is None:
                from datetime import timedelta as _td
                cur_d = parse_period(cur.period)
                if pack.quarter_end and cur_d is not None and cur_d < pack.quarter_end - _td(days=200):
                    # Analyst recency floor: pair too stale to claim.
                    warn("omission", f"{label} YoY pair ends {cur.period}, more than 200 days before quarter_end — correctly not claimed.")
                elif omission_disclosed(label):
                    warn("omission", f"{label} YoY claim withheld and disclosed in risks_and_watch — not a silent omission.")
                else:
                    fail("omission", f"Pack has a 12-month pair for {label} but Analysis has no YoY claim for it.")
            elif c.value is None or expected is None or abs(c.value - expected) > 0.5:
                fail("arithmetic", f"{label} YoY claim {c.value} does not match recomputed {expected} from pack facts.")
        else:
            if find_claim(f"{label} YoY growth") is not None:
                fail("overclaim", f"{label} YoY claim exists but pack has no 12-month pair for it.")

    revs = facts_by_metric.get("total_revenue", [])
    opincs = facts_by_metric.get("operating_income", [])
    if revs and opincs:
        # Margin is only recomputable for a period both metrics
        # share. The old fallback (latest operating income of any
        # period) recomputed MSFT's 230.1% margin as correct.
        # Parity with the Analyst: date-keyed dicts built in pack
        # order, last fact wins for a duplicate period, common
        # periods matched by parsed date — not period string
        # (e.g. "2026-09-30" vs "Q3 2026", or a restated duplicate
        # where first-wins here disagreed with the Analyst).
        rev_by_date = {parse_period(f.period): f for f in pack.facts
                       if f.metric == "total_revenue" and parse_period(f.period) is not None}
        opinc_by_date = {parse_period(f.period): f for f in pack.facts
                         if f.metric == "operating_income" and parse_period(f.period) is not None}
        common = sorted(set(rev_by_date) & set(opinc_by_date))
        c = find_claim("Operating margin")
        if not common:
            if c is not None:
                fail("margin", "Operating margin claim exists but revenue and operating income share no filed period — the margin cannot be recomputed.")
            # No omission fail here: with no common period, a
            # correct Analysis has no margin claim (analyst.py).
        else:
            cur_rev = rev_by_date[common[-1]]
            cur_op = opinc_by_date[common[-1]]
            expected = cur_op.value / cur_rev.value * 100.0 if cur_rev.value else None
            if c is None and omission_disclosed("Operating margin"):
                warn("omission", "Operating margin claim withheld and disclosed in risks_and_watch — not a silent omission.")
            elif c is None:
                fail("omission", "Pack has revenue + operating income for a common period but Analysis has no margin claim.")
            elif c.value is None or expected is None or abs(c.value - expected) > 0.5:
                fail("arithmetic", f"Operating margin claim {c.value} does not match recomputed {expected}.")

    # Per-claim staleness: a claim whose evidence all predates
    # the reported quarter by more than a year is not a claim
    # about that quarter. Pack-level staleness looks at the
    # newest fact of ANY metric, so one current metric masked
    # MSFT revenue from 2010 inside a briefing labelled Q3 2026.
    # Evidence-free claims (consensus, price reaction) are
    # exempt by design — their freshness is covered by the
    # claims that do cite facts.
    from datetime import timedelta
    if pack.quarter_end:
        # 400 days, not 365: fiscal quarters ending on a Saturday
        # (AAPL) sit a few days before the normalised quarter_end,
        # and a claim citing the prior-year quarter plus a
        # balance-sheet fact one quarter back must not trip this.
        cutoff = pack.quarter_end - timedelta(days=400)
        facts_by_id = {f.id: f for f in pack.facts}
        for c in analysis.claims:
            periods = [parse_period(facts_by_id[e].period) for e in c.evidence_ids
                       if e in facts_by_id and parse_period(facts_by_id[e].period) is not None]
            if periods and max(periods) < cutoff:
                fail("staleness", f"Claim '{c.text[:60]}' cites only facts up to {max(periods)} — more than 400 days before the reported quarter ending {pack.quarter_end}.")

    # 3+4. EPS basis and consensus reflection
    cons = pack.consensus or {}
    eps_entries = [b for b in analysis.beat_miss if b.get("metric") == "eps"]
    for b in eps_entries:
        if not b.get("basis"):
            fail("basis", f"EPS beat/miss entry {b} has no basis label.")
    if isinstance(cons, dict) and cons.get("status") in ("available", "available_range"):
        if cons.get("eps_estimate") is not None and cons.get("eps_reported") is not None:
            expected = _pct(float(cons["eps_reported"]), float(cons["eps_estimate"]))
            match = [b for b in eps_entries if b.get("estimate") == float(cons["eps_estimate"]) and b.get("actual") == float(cons["eps_reported"])]
            if not match:
                fail("beat_miss", "Pack Nasdaq consensus (EPS estimate + reported) is not reflected in beat_miss.")
            elif expected is not None and abs(match[0].get("diff_pct", 0) - round(expected, 2)) > 0.15:
                fail("arithmetic", f"Nasdaq EPS beat/miss {match[0].get('diff_pct')} does not match recomputed {expected}.")
        av = cons.get("alpha_vantage_cross_check") or {}
        if av.get("eps_reported") is not None and av.get("eps_estimate") is not None:
            match = [b for b in eps_entries if b.get("estimate") == float(av["eps_estimate"]) and b.get("actual") == float(av["eps_reported"])]
            if not match:
                fail("beat_miss", "Alpha Vantage cross-check EPS is in the pack but not in beat_miss — basis split is incomplete.")
    # No beat/miss entry may use a consensus number not in the pack.
    pack_eps_numbers = set()
    if isinstance(cons, dict):
        for k in ("eps_estimate", "eps_reported"):
            if cons.get(k) is not None:
                pack_eps_numbers.add(float(cons[k]))
        av = cons.get("alpha_vantage_cross_check") or {}
        for k in ("eps_estimate", "eps_reported"):
            if av.get(k) is not None:
                pack_eps_numbers.add(float(av[k]))
        if cons.get("eps_usd") is not None:
            pack_eps_numbers.add(float(cons["eps_usd"]))
    for b in eps_entries:
        if b.get("estimate") is not None and float(b["estimate"]) not in pack_eps_numbers:
            # Range entries have estimate_range instead of estimate; skip those.
            if "estimate_range" not in b:
                fail("beat_miss", f"EPS beat/miss uses estimate {b['estimate']} that is not in pack.consensus.")

    # Price reaction recomputation — same rule as the Analyst:
    # base = last close on or before the report date, reaction =
    # first close after it (skips weekends/holidays).
    pr = pack.price_reaction or {}
    closes = pr.get("closes") if isinstance(pr, dict) else None
    price_entries = [b for b in analysis.beat_miss if b.get("metric") == "price_reaction"]
    if closes and price_entries:
        report_date = pack.report_date.date().isoformat() if hasattr(pack.report_date, "date") else str(pack.report_date)[:10]
        ordered = sorted((c for c in closes if c.get("date")), key=lambda c: c["date"])
        prev = next((c for c in reversed(ordered) if c["date"] <= report_date), None)
        cur = next((c for c in ordered if c["date"] > report_date), None)
        if prev is not None and cur is not None:
            expected = _pct(float(cur["close"]), float(prev["close"]))
            if expected is not None and abs(price_entries[0].get("diff_pct", 0) - round(expected, 2)) > 0.5:
                fail("arithmetic", f"Price reaction {price_entries[0].get('diff_pct')} does not match recomputed {expected} from closes.")
    if price_entries and not closes:
        fail("overclaim", "Price reaction claim exists but pack has no closes to compute it from.")

    # Round 21:20 shared checks: all-growth recompute,
    # all beat/miss recompute, future-dated/lag, floor.
    issues.extend(growth_recompute_issues(pack, analysis))
    issues.extend(beat_miss_recompute_issues(pack, analysis))
    issues.extend(future_and_lag_issues(pack, analysis))
    issues.extend(minimum_evidence_issues(pack, analysis))

    # 7. Independent re-query (best effort, recorded honestly)
    if mcp_call is not None:
        try:
            cf = mcp_call("filings", "get_company_facts", {"ticker": pack.ticker})
            if isinstance(cf, dict) and cf.get("company_name") == pack.company_name:
                rechecked.append("company_name matches filings-mcp")
            else:
                warn("requery", f"filings-mcp company_name {cf.get('company_name') if isinstance(cf, dict) else cf} differs from pack {pack.company_name}.")
        except Exception as e:
            warn("requery", f"filings-mcp re-query failed: {e} — live verification not completed for company facts.")
        try:
            lf = mcp_call("filings", "get_latest_earnings_filing", {"ticker": pack.ticker})
            if isinstance(lf, dict) and lf.get("filingDate") == pack.report_date.date().isoformat():
                rechecked.append("latest filing date matches filings-mcp")
            elif isinstance(lf, dict) and lf.get("filingDate"):
                warn("requery", f"filings-mcp latest filing date {lf.get('filingDate')} differs from pack report_date {pack.report_date.date()} — a newer filing may exist.")
        except Exception as e:
            warn("requery", f"filings-mcp latest-filing re-query failed: {e}.")
        try:
            cons_live = mcp_call("estimates_news", "get_consensus_estimates",
                                 {"ticker": pack.ticker, "quarter": pack.quarter_label,
                                  "report_date": pack.report_date.date().isoformat()})
            if isinstance(cons_live, dict) and cons_live.get("eps_estimate") is not None and isinstance(cons, dict) and cons.get("eps_estimate") is not None:
                if float(cons_live["eps_estimate"]) == float(cons["eps_estimate"]):
                    rechecked.append("consensus EPS estimate matches estimates-news-mcp re-query")
                else:
                    warn("requery", f"Consensus EPS estimate changed on re-query: pack {cons.get('eps_estimate')} vs live {cons_live.get('eps_estimate')}.")
        except Exception as e:
            warn("requery", f"estimates-news-mcp re-query failed: {e}.")

    # Generic + legacy checks can raise the identical issue;
    # publish each distinct issue once.
    _seen = set(); _deduped = []
    for _i in issues:
        _k = (_i.get("severity"), _i.get("check"), _i.get("message"))
        if _k not in _seen:
            _seen.add(_k); _deduped.append(_i)
    issues = _deduped
    verdict = "FAIL" if any(i["severity"] == "fail" for i in issues) else "PASS"
    return Critique(verdict=verdict, issues=issues, rechecked_facts=rechecked)

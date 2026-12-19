"""Async Critic — the Worker twin of mesh/critic.py.

critique_async mirrors critique check for check (existence,
arithmetic, basis, beat/miss, omissions, overclaims, staleness,
NOT_REPORTED_YET gate), except the step-7 independent re-query
awaits its MCP calls. The pure helpers are imported, not
copied (_pct from critic; _pair/parse_period from analyst, the
same inside-function import the sync version uses).

The sync critique stays untouched for Docker and the eval
harness. This module is imported only by the Cloudflare Critic
Worker proof and by tests.
"""
import asyncio

from .critic import (_pct, beat_miss_recompute_issues,
                     future_and_lag_issues, growth_recompute_issues,
                     minimum_evidence_issues,
                     omission_disclosed as _omission_disclosed)
from .schemas import Analysis, Critique, EvidencePack


async def critique_async(pack: EvidencePack, analysis: Analysis, mcp_call=None) -> Critique:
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
    import re as _re
    from mesh.analyst import _pair, parse_period

    def find_claim(prefix: str):
        return next((c for c in analysis.claims if c.text.startswith(prefix)), None)

    def omission_disclosed(label: str) -> bool:
        return _omission_disclosed(analysis, label)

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
        # Pack order mirrors the Analyst's _by_metric (duplicate
        # periods resolve identically on both sides).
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
        # Mirror of the sync Critic's common-period margin rule
        # (see critic.py): no fallback to an unmatched period.
        # Parity with the Analyst (mirror of critic.py): date-keyed
        # dicts in pack order, last duplicate wins, common periods
        # by parsed date, not period string.
        rev_by_date = {parse_period(f.period): f for f in pack.facts
                       if f.metric == "total_revenue" and parse_period(f.period) is not None}
        opinc_by_date = {parse_period(f.period): f for f in pack.facts
                         if f.metric == "operating_income" and parse_period(f.period) is not None}
        common = sorted(set(rev_by_date) & set(opinc_by_date))
        c = find_claim("Operating margin")
        if not common:
            if c is not None:
                fail("margin", "Operating margin claim exists but revenue and operating income share no filed period — the margin cannot be recomputed.")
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

    # Per-claim staleness (mirror of critic.py): evidence more
    # than a year before quarter_end fails the claim.
    #
    # DEPLOY LESSON (Nov 2, 2026): two Workers Builds builds from
    # dbd6ac1 both reported Success/Ready/Production yet served
    # the PRE-fix code at the endpoint (proven by direct probes:
    # the bad MSFT pack still PASSED, and a no-common-period
    # pack still FAILED omission). Dashboard status is not
    # proof — always verify a Critic change by POSTing a
    # discriminating pack to the live endpoint.
    from datetime import timedelta
    if pack.quarter_end:
        # 400 days (mirror of critic.py): Saturday fiscal ends sit
        # before the normalised quarter_end.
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
            if "estimate_range" not in b:
                fail("beat_miss", f"EPS beat/miss uses estimate {b['estimate']} that is not in pack.consensus.")

    # Price reaction recomputation
    pr = pack.price_reaction or {}
    closes = pr.get("closes") if isinstance(pr, dict) else None
    price_entries = [b for b in analysis.beat_miss if b.get("metric") == "price_reaction"]
    if closes and price_entries:
        # Parity with sync critic/analyst: sort closes (input may
        # be unsorted), base = last close on/before report_date,
        # reaction = first close after it (weekend/holiday safe).
        # The old exact-date index silently skipped recomputation
        # when the report date had no close row.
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

    # Round 21:20 shared checks (mirror of critic.py).
    issues.extend(growth_recompute_issues(pack, analysis))
    issues.extend(beat_miss_recompute_issues(pack, analysis))
    issues.extend(future_and_lag_issues(pack, analysis))
    issues.extend(minimum_evidence_issues(pack, analysis))

    # 7. Independent re-query (best effort, recorded honestly).
    # The three calls are independent, so they run concurrently
    # and are processed in the old order — rechecked[] and the
    # warn notes keep their old sequence even though the calls
    # overlap. return_exceptions=True keeps one failure from
    # cancelling the other two.
    if mcp_call is not None:
        cf, lf, cons_live = await asyncio.gather(
            mcp_call("filings", "get_company_facts", {"ticker": pack.ticker}),
            mcp_call("filings", "get_latest_earnings_filing", {"ticker": pack.ticker}),
            mcp_call("estimates_news", "get_consensus_estimates",
                     {"ticker": pack.ticker, "quarter": pack.quarter_label,
                      "report_date": pack.report_date.date().isoformat()}),
            return_exceptions=True)
        try:
            if isinstance(cf, Exception):
                raise cf
            if isinstance(cf, dict) and cf.get("company_name") == pack.company_name:
                rechecked.append("company_name matches filings-mcp")
            else:
                warn("requery", f"filings-mcp company_name {cf.get('company_name') if isinstance(cf, dict) else cf} differs from pack {pack.company_name}.")
        except Exception as e:
            warn("requery", f"filings-mcp re-query failed: {e} — live verification not completed for company facts.")
        try:
            if isinstance(lf, Exception):
                raise lf
            if isinstance(lf, dict) and lf.get("filingDate") == pack.report_date.date().isoformat():
                rechecked.append("latest filing date matches filings-mcp")
            elif isinstance(lf, dict) and lf.get("filingDate"):
                warn("requery", f"filings-mcp latest filing date {lf.get('filingDate')} differs from pack report_date {pack.report_date.date()} — a newer filing may exist.")
        except Exception as e:
            warn("requery", f"filings-mcp latest-filing re-query failed: {e}.")
        try:
            if isinstance(cons_live, Exception):
                raise cons_live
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

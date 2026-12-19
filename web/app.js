// Frontend for the Earnings Ledger earnings briefing.
// The Orchestrator's SSE stream carries one event per pipeline
// step, and each event carries that agent's output — so this page
// renders each agent's card the moment its agent finishes, instead
// of showing one spinner until the whole briefing is done. No
// numbers are computed here; everything rendered comes from the
// stream events or the final Briefing JSON.
//
// If the Workers were created under different project names, change
// this one URL — nothing else needs to change.
const ORCHESTRATOR_URL = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";

// Live log lines, kept as the detailed record under the cards.
// If the stream itself fails before any event arrives (old edge
// cache, blocked stream, anything that keeps the first byte from
// coming back), fall back to the plain POST — the briefing is the
// same either way. If the stream dies AFTER events arrived, do
// not fall back: the run is already going server-side, and a
// second POST would start a duplicate run for the same ticker.
const LOG_TEXT = {
  scout_started: (d) => `Scout: fetching filings for ${d.ticker}`,
  scout_done: (d) => `Scout: ${d.status}, ${d.facts} facts`,
  analyst_done: (d) => `Analyst: ${d.claims} claims`,
  critic_attempt: (d) => `Critic: attempt ${d.attempt} — ${d.verdict}`,
  writer_done: (d) => `Writer: story via ${humanizeModel(d.story_model) || "—"}`,
  writer_step: (d) => `Writer: ${writerStepLabel(d.step || d.phase)}${d.state ? ` — ${d.state}` : ""}${d.duration_ms ? ` (${secs(d.duration_ms)})` : ""}`,
  briefing_update: () => "Briefing update received",
};

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function show(el, on) { if (el) el.hidden = !on; }
// Shared timeout for non-stream fetches: a hung section fetch must
// route into its existing failure-note path, not spin forever.
// Never used for the SSE stream or the briefing POST (long-running);
// an explicit caller signal (search abort) always wins.
function elFetchTimeout(url, opts, ms) {
  const o = { ...(opts || {}) };
  if (!o.signal) {
    try { if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) o.signal = AbortSignal.timeout(ms || 12000); } catch {}
  }
  return fetch(url, o);
}
// Shared CSV cell quoting + download (chart/compare/claims exports).
function csvCell(v) {
  let t = String(v ?? "");
  // Formula-injection guard: a leading = + - @ (or tab/CR before
  // one) would execute as a spreadsheet formula on open.
  if (/^[\t\r ]*[=+\-@]/.test(t) && !/^[+-]?\d+(\.\d+)?%?$/.test(t.trim())) t = "'" + t;
  return `"${t.replace(/"/g, '""')}"`;
}
function downloadCsv(filename, rows) {
  const blob = new Blob(["\ufeff" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
// Upstream URLs (news publishers especially) are third-party data:
// only http(s) may become a clickable href, never javascript:/data:.
function safeHttpUrl(u) {
  try { const x = new URL(String(u || "")); return (x.protocol === "http:" || x.protocol === "https:") ? x.href : ""; }
  catch { return ""; }
}

// Hotfix (Nov 4, 2026): the frontend ships in pieces — app.js can
// carry section renderers whose HTML sections land in a later
// upload (the held batches). A missing section must hide, never
// throw: every direct innerHTML/textContent write in render() and
// its section renderers goes through these two helpers, which
// no-op on a missing element. Before this, one missing section
// (b-takeaways) threw on every render and broke the whole site,
// and the throw was misreported as a lost connection.
function setHTML(el, html) { if (el) el.innerHTML = html; }
function setText(el, text) { if (el) el.textContent = text; }

// ---- Focus mode (2026-12-18 redesign) ----
// Running a briefing makes the workspace the page: launcher
// blocks hide, a sticky command bar shows ticker + pipeline
// stepper + elapsed, and the viewport moves to the top in the
// same tick as the click. State mirrors existing conductor /
// agent-card state; nothing here owns run state.
function reducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
// B11: reveal-on-scroll + KPI count-up, both gated on reduced
// motion. Classes are hooks for CSS (.reveal -> .is-revealed);
// without CSS they are harmless and content is never hidden by JS.
let revealObserver = null;
function observeReveal(root) {
  try {
    const scope = root && root.querySelectorAll ? root : document;
    const els = [...scope.querySelectorAll(".card, .chart-card, section[id], .disc-card")]
      .filter((el) => !el.dataset.revealWired);
    els.forEach((el) => { el.dataset.revealWired = "1"; el.classList.add("reveal");
      // Tall sections can never reach a % threshold: reveal now.
      if (el.getBoundingClientRect().height > window.innerHeight * 2) el.classList.add("is-revealed", "revealed");
      el.addEventListener("focusin", () => el.classList.add("is-revealed", "revealed")); });
    setTimeout(() => els.forEach((el) => el.classList.add("is-revealed", "revealed")), 1500);
    if (reducedMotion() || typeof IntersectionObserver === "undefined") {
      els.forEach((el) => el.classList.add("is-revealed", "revealed"));
      return;
    }
    if (!revealObserver) {
      revealObserver = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (en.isIntersecting) {
            en.target.classList.add("is-revealed", "revealed");
            revealObserver.unobserve(en.target);
          }
        });
      }, { threshold: 0, rootMargin: "0px 0px -4% 0px" });
    }
    els.forEach((el) => revealObserver.observe(el));
  } catch { /* reveal never breaks rendering */ }
}
function countUpEl(el) {
  if (!el || reducedMotion()) return;
  const text = el.textContent || "";
  if (el.dataset.countedFor === text) return;
  const m = text.match(/-?\d[\d,]*(?:\.\d+)?/);
  if (!m) return;
  const target = Number(m[0].replace(/,/g, ""));
  if (!Number.isFinite(target) || target === 0) return;
  el.dataset.countedFor = text;
  const decimals = (m[0].split(".")[1] || "").length;
  const prefix = text.slice(0, m.index), suffix = text.slice(m.index + m[0].length);
  const start = performance.now(), dur = 600;
  const tick = (now) => {
    if (el.textContent !== text && el.dataset.countedFor !== text) return;
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    const val = target * eased;
    el.textContent = prefix + val.toLocaleString("en-US",
      { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) + suffix;
    if (t < 1) requestAnimationFrame(tick);
    else el.textContent = text;
  };
  requestAnimationFrame(tick);
}
function countUpKpis(scope) {
  try {
    const root = scope && scope.querySelectorAll ? scope : document;
    // Verified figures render final value immediately (trust);
    // count-up is decorative hero-preview only.
    root.querySelectorAll(".hero-preview .story-num, .hero-preview .key-stat-value")
      .forEach(countUpEl);
  } catch {}
}
// C11: online/offline banner (created once, guarded).
function paintOnlineBanner() {
  try {
    let banner = $("offline-banner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "offline-banner";
      banner.className = "offline-banner";
      banner.setAttribute("role", "status");
      banner.textContent = "You are offline — a broken run resumes once when the connection returns; other actions need a connection.";
      document.body.prepend(banner);
    }
    banner.hidden = navigator.onLine !== false;
    document.body.classList.toggle("is-offline", navigator.onLine === false);
  } catch {}
}
try {
  window.addEventListener("online", () => { paintOnlineBanner(); try { if (window.__elOnlineResume) window.__elOnlineResume(); } catch {} });
  window.addEventListener("offline", paintOnlineBanner);
} catch {}
// Sample preview state: while true, async section fetches from a
// prior live briefing must not land in the illustrative sample.
// Cleared by render() and getBriefing() (a live briefing takes over).
let sampleActive = false;
// Failure state: body.run-failed lets CSS hide the charts rail
// and baton rail when a run failed with no saved briefing to
// restore. Set only in that case; cleared on run start and on
// any successful render (including a cache restore).
let lastFailureReport = null;
function setRunFailed(on) { document.body.classList.toggle("run-failed", !!on); }
function clearErrorExtras() {
  const issues = $("error-issues");
  if (issues) { issues.innerHTML = ""; issues.hidden = true; }
  show($("error-actions"), false);
  setText($("error-copy-status"), "");
}
// Error actions (run anyway / company page / copy report) plus
// the plain-language issue list, shared by Critic-fail and
// generic errors. The report carries ticker, issues, message
// and the run reference when one exists — nothing else.
function renderErrorExtras(ticker, issues, message) {
  const list = (issues || []).map(issueText).filter(Boolean);
  lastFailureReport = { ticker: String(ticker || ""), issues: list,
    message: String(message || ""), runRef: (typeof lastRunId !== "undefined" && lastRunId) || "" };
  const host = $("error-issues");
  if (host) {
    if (list.length) {
      const top = list.slice(0, 5);
      host.innerHTML = `<p class="error-issues-title">Why the Critic withheld it:</p>`
        + issueListHtml(top)
        + (list.length > top.length ? `<p class="meta">And ${list.length - top.length} more issue${list.length - top.length === 1 ? "" : "s"} on the Critic card.</p>` : "");
      host.hidden = false;
    } else { host.innerHTML = ""; host.hidden = true; }
  }
  const link = $("error-company-link");
  if (link) {
    const t = String(ticker || "").toUpperCase();
    if (/^[A-Z.\-]{1,12}$/.test(t)) {
      link.href = `companies/${encodeURIComponent(t)}.html`;
      link.textContent = `Open ${t} company page`;
      link.hidden = false;
    } else link.hidden = true;
  }
  setText($("error-copy-status"), "");
  show($("error-actions"), true);
}
// Jump chips + &section= deep link. A chip shows only while its
// target section is visible (charts rail counts visible once it
// holds facts or claims). Clicking writes &section=<target id>
// via replaceState — no history entry, so Back still exits
// focus mode. A deep-linked section is scrolled to after render;
// async sections (ownership, filings) consume it when they land.
let pendingSection = "";
try {
  const secParam = new URLSearchParams(location.search).get("section") || "";
  if (/^[a-z0-9-]{1,40}$/.test(secParam)) pendingSection = secParam;
} catch {}
function jumpTargetVisible(target) {
  if (!target) return false;
  if (target.id === "charts-rail") {
    return target.classList.contains("has-facts") || target.classList.contains("has-claims");
  }
  return !target.hidden;
}
function refreshJumpChips() {
  document.querySelectorAll("[data-jump-target]").forEach((chip) => {
    chip.hidden = !jumpTargetVisible($(chip.dataset.jumpTarget)) || viewHidesId(chip.dataset.jumpTarget);
  });
}
function scrollToSection(id) {
  const target = $(id);
  if (!target || !jumpTargetVisible(target)) return false;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
  target.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  return true;
}
function applyPendingSection() {
  if (!pendingSection) return false;
  const known = [...document.querySelectorAll("[data-jump-target]")]
    .some((chip) => chip.dataset.jumpTarget === pendingSection);
  if (!known) { pendingSection = ""; return false; }
  if (!scrollToSection(pendingSection)) return false;
  pendingSection = "";
  return true;
}
// Search live-region split: result containers are no longer live
// regions (screen readers read the whole chip list on every
// keystroke); a visually-hidden announcer carries just the count.
function announceSearchText(boxId, text) {
  const el = $(`${boxId}-announcer`);
  if (el) el.textContent = text;
}
function announceSearch(boxId, count, query) {
  const q = String(query || "").trim();
  announceSearchText(boxId, count > 0
    ? `${count} match${count === 1 ? "" : "es"}${q ? ` for ${q}` : ""}`
    : `No matches${q ? ` for ${q}` : ""}`);
}
let retryCooldownTimer = null;
function clearRetryCooldown() {
  if (retryCooldownTimer) { clearInterval(retryCooldownTimer); retryCooldownTimer = null; }
  const retry = $("error-retry");
  if (retry) {
    retry.disabled = false;
    if (/^Try again in \d+s$/.test(retry.textContent || "")) { try { setRetryLabel(); } catch {} }
  }
}
// Hide + clear the per-briefing chrome that render()'s async
// section renderers own, so a new run / failure / sample never
// shows the previous company's ownership or dividend/yield/
// cash-return cards under a new heading.
function clearBriefingChrome() {
  ["ownership", "own-insiders-card", "own-funds-card", "own-politicians-card",
   "chart-dividend-card", "chart-yield-card", "chart-cashreturn-card",
  ].forEach((id) => show($(id), false));
  ["own-insiders", "own-funds", "own-politicians", "b-dividends",
   "b-dividend-yield", "b-dividend-next", "b-yield-value", "b-yield-inputs",
   "b-yield-note", "b-cashreturn-footer",
  ].forEach((id) => setHTML($(id), ""));
}
// Async section failure notes: distinguish "failed to load"
// from "loaded, nothing to show" for the fire-and-forget
// section renderers. A note above Sources lists only genuine
// failures once every section has settled; Retry re-calls
// just the failed renderers for the current ticker.
const SECTION_LABELS = { filings: "Recent filings", news: "News", trend: "Quarter trend",
  dividends: "Dividends", yield: "Shareholder yield", "past-reactions": "Past reactions",
  cashreturn: "Cash returned", ownership: "Ownership", history: "Long history" };
let sectionTicker = "";
let sectionPending = new Set();
let sectionFailed = new Set();
function sectionNoteEl() {
  let note = $("section-fail-note");
  if (!note) {
    const anchor = $("sec-sources");
    if (!anchor || !anchor.parentNode) return null;
    note = document.createElement("div");
    note.id = "section-fail-note";
    note.className = "section-fail-note";
    note.setAttribute("role", "status");
    note.hidden = true;
    anchor.parentNode.insertBefore(note, anchor);
  }
  return note;
}
function refreshSectionNote() {
  const note = sectionNoteEl();
  if (!note) return;
  if (sectionPending.size || !sectionFailed.size || sampleActive) { note.hidden = true; return; }
  const names = [...sectionFailed].map((k) => SECTION_LABELS[k] || k).join(", ");
  note.innerHTML = `<span>Couldn't load: ${esc(names)}. Verified briefing unaffected.</span>`
    + `<button type="button" class="btn-secondary" id="section-fail-retry">Retry</button>`;
  note.hidden = false;
  const btn = $("section-fail-retry");
  if (btn) btn.addEventListener("click", () => {
    const t = sectionTicker;
    if (!t || sampleActive || !lastBriefing || lastBriefing.ticker !== t) return;
    const keys = [...sectionFailed];
    sectionFailed.clear();
    keys.forEach((k) => sectionPending.add(k));
    refreshSectionNote();
    const fns = { filings: renderFilings, news: renderNews, trend: renderTrendTable,
      dividends: renderDividends, yield: renderShareholderYield,
      "past-reactions": renderPastReactions, cashreturn: renderCashReturn,
      ownership: renderOwnership, history: renderHistory };
    keys.forEach((k) => { try { fns[k](t); } catch { markSectionFailed(k, t); } });
  });
}
function beginSectionTracking(ticker) {
  sectionTicker = String(ticker || "").toUpperCase();
  sectionPending = new Set(Object.keys(SECTION_LABELS));
  sectionFailed = new Set();
  refreshSectionNote();
}
function clearSectionTracking() {
  sectionTicker = "";
  sectionPending = new Set();
  sectionFailed = new Set();
  const note = $("section-fail-note");
  if (note) note.hidden = true;
}
function markSectionOk(key, ticker) {
  if (sampleActive || String(ticker || "").toUpperCase() !== sectionTicker) return;
  sectionPending.delete(key);
  sectionFailed.delete(key);
  refreshSectionNote();
}
function markSectionFailed(key, ticker) {
  if (sampleActive || String(ticker || "").toUpperCase() !== sectionTicker) return;
  sectionPending.delete(key);
  sectionFailed.add(key);
  refreshSectionNote();
}
let focusHistoryPushed = false;
let suppressFocusPush = false;
function enterFocusMode(title, status) {
  const wasFocus = document.body.classList.contains("focus-mode");
  document.body.classList.add("focus-mode");
  const bar = $("focus-bar");
  if (bar) bar.hidden = false;
  if (title) { setText($("focus-title"), title); const ft = $("focus-title"); if (ft) ft.title = title; }
  if (status !== undefined) setText($("focus-status"), status);
  // One history entry per focus session: Back exits to the
  // launcher. Deep-link landings suppress the push (the entry
  // already exists); a later distinct run from a deep link
  // pushes once. getBriefing's replaceState then names the
  // ticker on this entry without adding another.
  if (!focusHistoryPushed && !suppressFocusPush) {
    try { history.pushState({ focus: true }, "", location.href); focusHistoryPushed = true; } catch {}
  }
  window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
  // No focus move on run start: aria-live focus-status announces
  // the transition; focus goes to the verdict on completion.
}
function exitFocusMode(fromPopstate) {
  if (typeof running !== "undefined" && running) {
    setText($("focus-status"), `${currentTicker || "A briefing"} is still running — staying in focus mode until it finishes or you cancel the run.`);
    return;
  }
  if (focusHistoryPushed && !fromPopstate) { history.back(); return; }
  focusHistoryPushed = false;
  try { elStopAudio(); } catch {}
  setRunFailed(false);
  pendingSection = "";
  document.body.classList.remove("focus-mode");
  const bar = $("focus-bar");
  if (bar) bar.hidden = true;
  show($("workspace-empty-state"), true);
  try {
    const url = new URL(location.href);
    url.searchParams.delete("ticker");
    url.searchParams.delete("quarter");
    url.searchParams.delete("sample");
    url.searchParams.delete("compare");
    url.searchParams.delete("compare2");
    url.searchParams.delete("compareQuarter");
    url.searchParams.delete("section");
    history.replaceState(null, "", url);
  } catch { /* best-effort */ }
  window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
  const search = $("company-search");
  if (search) search.focus({ preventScroll: true });
}
window.addEventListener("popstate", (e) => {
  if (typeof running !== "undefined" && running && document.body.classList.contains("focus-mode")) {
    try { history.pushState({ focus: true }, "", location.href); focusHistoryPushed = true; } catch {}
    setText($("focus-status"), `${currentTicker || "A briefing"} is still running — staying in focus mode until it finishes or you cancel the run.`);
    return;
  }
  const inFocus = document.body.classList.contains("focus-mode");
  if (inFocus && !(e.state && e.state.focus)) exitFocusMode(true);
  else if (!inFocus && e.state && e.state.focus) {
    suppressFocusPush = true;
    enterFocusMode();
    suppressFocusPush = false;
    focusHistoryPushed = true;
  }
});
function syncFocusSteps() {
  document.querySelectorAll("[data-focus-step]").forEach((li) => {
    const c = card(li.dataset.focusStep);
    const state = c ? c.dataset.state : "";
    li.classList.toggle("is-working", state === "working" || state === "revising");
    li.classList.toggle("is-done", state === "done");
    li.classList.toggle("is-failed", state === "failed" || state === "gate");
    if (state === "working" || state === "revising") li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
}
function collapseRunDetails(open) {
  const d = $("run-details");
  if (d) d.open = !!open;
}

function prettyMetric(m) {
  return String(m || "").replace(/_/g, " ").replace(/\b\w+/g, (w) => {
    const up = w.toUpperCase();
    return up === "GAAP" || up === "EPS" ? up : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  });
}

function round1(v) {
  return Number.isFinite(v) ? String(Math.round(v * 10) / 10) : "—";
}

function secs(ms) {
  if (!Number.isFinite(ms)) return "";
  return `${(ms / 1000).toFixed(1)}s`;
}

// ---- Pivot tables (Scout) and claim blocks (Analyst) ----
// Quarters become columns, one table per metric: a Revenue
// table, an EPS table, and so on — the long one-row-per-fact
// list is unreadable once a ticker has eight quarters of
// history. Nothing is computed here: every value shown is a
// streamed fact, rounded to one decimal exactly as before.
// Derived fiscal-Q4 rows (fiscal-year total minus 9-month
// year-to-date) carry a † and a footnote; the growth math
// stays with the Analyst, so the Scout table never shows a
// second, possibly disagreeing, growth figure.
function quarterLabel(period) {
  const m = /^(\d{4})-(\d{2})/.exec(String(period || ""));
  if (!m) return String(period || "");
  return `Q${Math.floor((Number(m[2]) - 1) / 3) + 1} ${m[1]}`;
}

function pivotFacts(facts) {
  const order = ["total_revenue", "operating_income", "net_income", "ebitda", "gaap_eps"];
  const groups = new Map();
  for (const f of facts || []) {
    const metric = f.metric || "unknown";
    if (!groups.has(metric)) groups.set(metric, { metric, unit: f.unit || "", byPeriod: new Map() });
    const g = groups.get(metric);
    const period = f.period || "";
    if (!g.byPeriod.has(period)) {
      g.byPeriod.set(period, {
        value: f.value, unit: f.unit || "",
        derived: String(f.id || "").endsWith("_derived"),
      });
    }
  }
  const list = [...groups.values()].map((g) => {
    const periods = [...g.byPeriod.keys()].sort();
    return { metric: g.metric, unit: g.unit, periods, cells: periods.map((p) => g.byPeriod.get(p)) };
  });
  list.sort((a, b) => {
    const ia = order.indexOf(a.metric), ib = order.indexOf(b.metric);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || (a.metric < b.metric ? -1 : 1);
  });
  return list;
}

function metricClass(metric) {
  return metric === "total_revenue" ? "metric-revenue"
    : metric === "operating_income" ? "metric-opinc"
    : /eps/i.test(metric || "") ? "metric-eps" : "metric-other";
}

function pivotTablesHtml(facts) {
  const tables = pivotFacts(facts);
  if (!tables.length) return `<p class="agent-waiting">No facts returned.</p>`;
  const anyDerived = tables.some((t) => t.cells.some((c) => c.derived));
  const html = tables.map((t) => {
    const latest = t.periods.length - 1;
    const head = t.periods.map((p, i) =>
      `<th scope="col" class="num${i === latest ? " latest-col" : ""}">${esc(quarterLabel(p))}</th>`).join("");
    const row = t.cells.map((c, i) => {
      const val = Number.isFinite(c.value) ? round1(c.value) : "—";
      const derived = c.derived
        ? '<sup title="Derived: fiscal-year total minus 9-month year-to-date">†</sup>' : "";
      const title = `${quarterLabel(t.periods[i])} · ${Number.isFinite(c.value) ? c.value : "—"} ${esc(c.unit)}${c.derived ? " · derived" : ""}`;
      return `<td class="num${i === latest ? " latest-col" : ""}" title="${esc(title)}">${val}${derived}</td>`;
    }).join("");
    return `<details class="metric-table ${metricClass(t.metric)}" open>`
      + `<summary class="metric-head"><span class="metric-dot"></span><strong>${esc(prettyMetric(t.metric))}</strong>`
      + `<span class="metric-unit">${esc(t.unit)}</span></summary>`
      + `<div class="table-wrap"><table><caption class="visually-hidden">${esc(prettyMetric(t.metric))} by quarter (${esc(t.unit)})</caption><thead><tr><th scope="col" class="metric-col-head">Value</th>${head}</tr></thead>`
      + `<tbody><tr><td class="metric-row-label">Value</td>${row}</tr></tbody></table></div></details>`;
  }).join("");
  const foot = anyDerived
    ? `<p class="metric-footnote">† Derived: fiscal-year total minus 9-month year-to-date. `
      + `Hover any value for its exact figure. Click a metric heading to collapse its table.</p>`
    : `<p class="metric-footnote">Hover any value for its exact figure. `
      + `Click a metric heading to collapse its table.</p>`;
  return html + foot;
}

function claimKind(text) {
  const t = String(text || "");
  if (/margin/i.test(t)) return "claim-margin";
  if (/eps|consensus|beat|miss/i.test(t)) return "claim-eps";
  if (/growth|yoy|qoq|year over year|quarter over quarter/i.test(t)) return "claim-growth";
  if (/price|reaction|share/i.test(t)) return "claim-price";
  return "claim-other";
}

function signedPct(v, pct) {
  if (!pct) return round1(v);
  const r = Math.round(v * 10) / 10;
  if (r === 0) return "0.0%"; // suppress -0 / +0
  return `${r > 0 ? "+" : ""}${r.toFixed(1)}%`;
}
function claimBlocksHtml(claims) {
  return (claims || []).map((c) => {
    const text = c.text || "";
    const pct = /%|percent|growth|margin|beat|miss|reaction/i.test(text) ? "%" : "";
    const value = Number.isFinite(c.value) ? signedPct(c.value, pct) : "—";
    return `<div class="claim ${claimKind(text)}"><div class="claim-top"><span class="claim-text">${esc(text)}</span>`
      + `<span class="claim-value">${value}</span></div>`
      + (c.derivation ? `<div class="claim-derivation">${esc(c.derivation)}</div>` : "") + `</div>`;
  }).join("");
}

// ---- Analyst table (replaces claim cards) ----
// Claims arrive as {text, value, derivation}. The table parses
// metric / period / detail OUT of the claim text for display only
// — it never recomputes a percentage. The value pill is the
// Analyst's own c.value, rounded exactly as the old cards did.
// Click a row to expand its derivation; filter + sort only
// reorder/filter the Analyst's claims, they never change one.
const analystTableData = {};
const analystTableState = {};

// Display-only cleanup for Analyst derivations: the backend prints
// raw binary floats, so a derivation can read 4.809999999999999
// where the fact is 4.81. Numbers with 7+ decimal places at or
// above 0.01 are float noise — round them to 4 decimals (trailing
// zeros stripped). Smaller values and ordinary figures (92.279,
// dates) pass through untouched. This never changes a claim
// value, only how a formula string reads.
function roundLongFloats(s) {
  return String(s).replace(/-?\d+\.\d{7,}/g, (m) => {
    const n = parseFloat(m);
    return Math.abs(n) >= 0.01 ? String(Number(n.toFixed(4))) : m;
  });
}

function parseClaim(c) {
  const text = String(c.text || "");
  const kindFull = claimKind(text);
  const kind = kindFull.replace(/^claim-/, "");
  const pct = /%|percent|growth|margin|beat|miss|reaction/i.test(text) ? "%" : "";
  const value = Number.isFinite(c.value) ? signedPct(c.value, pct) : "—";
  const valueNum = Number.isFinite(c.value) ? c.value : null;
  // Result number: the first % figure in the text, e.g. +14.0%.
  const resMatch = text.match(/([+-]?\d+(?:\.\d+)?%)/);
  const after = resMatch ? text.slice(text.indexOf(resMatch[0]) + resMatch[0].length) : "";
  const detailMatch = after.match(/^\s*\((.*)\)\s*$/s);
  const detail = detailMatch ? detailMatch[1] : "";
  let head = resMatch ? text.slice(0, text.indexOf(resMatch[0])).replace(/:\s*$/, "").trim() : text;
  let metric = head, period = "—";
  const paren = head.match(/^(.*?)\s*\((.*)\)\s*$/s);
  if (paren) {
    metric = paren[1].trim();
    const inside = paren[2].trim();
    // Only a date / date-range counts as a period. A long source
    // note (e.g. the EPS-vs-consensus basis note) is not a period.
    period = /\d{4}-\d{2}-\d{2}/.test(inside) ? inside : "—";
    // Basis note (GAAP vs adjusted) is part of the metric identity:
    // compare/pins must never collide across bases.
    if (period === "—" && /gaap|adjusted|non-gaap/i.test(inside))
      metric = `${metric} (${/non-gaap/i.test(inside) ? "non-GAAP" : /adjusted/i.test(inside) ? "adjusted" : "GAAP"})`;
  }
  const rounded = valueNum === null ? 0 : Math.round(valueNum * 10) / 10;
  const arrow = valueNum === null || rounded === 0 ? "" : rounded < 0 ? " ▼" : " ▲";
  return { metric, period, detail, kind, kindFull, value, valueNum, arrow,
    derivation: roundLongFloats(String(c.derivation || "").replace(/, from facts.*$/, "")) };
}

// B6: pinned claims (localStorage el:pins, cap 50, snapshot kept
// so a pin survives the briefing leaving the page).
function readPins() {
  try { const v = JSON.parse(localStorage.getItem("el:pins") || "[]"); return Array.isArray(v) ? v.filter((x) => x && x.id) : []; }
  catch { return []; }
}
function writePins(list) { try { localStorage.setItem("el:pins", JSON.stringify(list.slice(0, 50))); } catch {} }
function pinId(ctx, parsed) {
  return `${(ctx && ctx.ticker) || ""}|${(ctx && ctx.quarter) || ""}|${parsed.metric}|${parsed.period}`;
}
function analystTableHtml(key, claims) {
  const st = analystTableState[key] || (analystTableState[key] = { filter: "all", sort: "original" });
  if (st.q === undefined) st.q = "";
  if (st.derivOnly === undefined) st.derivOnly = false;
  const parsed = (claims || []).map((c, i) => ({ ...parseClaim(c), _i: i }));
  claimSlugsFor(parsed).forEach((slug, i) => { parsed[i]._slug = slug; });
  if (!parsed.length) return `<p class="agent-waiting">No claims returned.</p>`;
  // B18: source-trace coverage via the same matcher as the popover.
  const facts = (typeof analystTableFacts !== "undefined" && analystTableFacts[key]) || [];
  const tracedIdx = new Set(parsed.filter((p) => matchClaimSources(claims[p._i], facts).lines.length > 0).map((p) => p._i));
  const derivCount = parsed.length - tracedIdx.size;
  const q = String(st.q || "").trim().toLowerCase();
  const filtered = parsed.filter((p) =>
    (st.filter === "all" || p.kind === st.filter)
    && (!st.derivOnly || !tracedIdx.has(p._i))
    && (!q || `${p.metric} ${p.period} ${p.detail} ${p.value} ${p.kind}`.toLowerCase().includes(q)));
  const sorted = [...filtered];
  if (st.sort === "abs") sorted.sort((a, b) => Math.abs(b.valueNum || 0) - Math.abs(a.valueNum || 0));
  else if (st.sort === "metric") sorted.sort((a, b) => a.metric.localeCompare(b.metric));
  else sorted.sort((a, b) => a._i - b._i);
  const filters = [["all", "All"], ["growth", "Growth"], ["margin", "Margin"], ["eps", "EPS / consensus"], ["price", "Price"], ["other", "Other"]];
  const kindColor = { growth: cc("blue"), margin: cc("violet"), eps: cc("amber"), price: cc("accent"), other: cc("grey") };
  const ctx = (typeof analystTableContext !== "undefined" && analystTableContext[key]) || {};
  const pins = readPins();
  const pinnedIds = new Set(pins.map((x) => x.id));
  const tickerPins = ctx.ticker ? pins.filter((x) => x.ticker === ctx.ticker) : [];
  const tray = tickerPins.length
    ? `<div class="pin-tray"><p class="pin-tray-head">Pinned claims (${tickerPins.length}) `
      + `<button type="button" class="btn-secondary pin-copy">Copy pinned as Markdown</button></p><ul>`
      + tickerPins.map((x) => `<li><strong>${esc(x.metric)}</strong> ${esc(x.value)} <span class="meta">${esc(x.quarter || "")} · ${esc(x.period || "")}</span></li>`).join("")
      + `</ul></div>` : "";
  const coverage = `<button type="button" class="source-coverage" aria-pressed="${st.derivOnly}" `
    + `title="Show only derivation-only claims">${tracedIdx.size} of ${parsed.length} claims trace to a named SEC fact · ${derivCount} derivation-only</button>`;
  const glossUsed = new Set();
  const maxAbsClaim = Math.max(1, ...parsed.map((p) => Math.abs(p.valueNum || 0)));
  const rows = sorted.map((p) => {
    const copyLabel = `Copy claim: ${p.metric} ${p.value}`.slice(0, 80);
    const openLabel = `Show formula and source for ${p.metric} ${p.value}`.slice(0, 120);
    const isPinned = pinnedIds.has(pinId(ctx, p));
    return `<tr data-idx="${p._i}" data-claim-slug="${esc(p._slug)}" title="Click to see its formula and source">`
      + `<td class="metric-cell"><span class="kind-dot" aria-hidden="true" style="background:${kindColor[p.kind] || cc("grey")}"></span>`
      + `<button type="button" class="claim-open" data-open-idx="${p._i}" aria-haspopup="dialog" aria-expanded="false" aria-controls="claim-popover" aria-label="${esc(openLabel)}">${esc(p.metric)}</button></td>`
      + `<td class="period-cell">${esc(p.period)}</td>`
      + `<td class="result-cell"><span class="result-pill kind-${p.kind}${(p.valueNum || 0) < 0 ? " negative" : ""}" style="--mag:${Math.min(100, Math.round(Math.abs(p.valueNum || 0) / maxAbsClaim * 100))}%">${esc(p.value)}${p.arrow}</span></td>`
      + `<td class="detail-cell">${glossifyHtml(esc(p.detail), glossUsed)}</td>`
      + `<td class="copy-cell"><button type="button" class="claim-pin" data-pin-idx="${p._i}" aria-pressed="${isPinned}" aria-label="${isPinned ? "Unpin" : "Pin"} claim: ${esc(p.metric)}">${isPinned ? "Pinned" : "Pin"}</button>`
      + `<button type="button" class="claim-copy" data-copy-idx="${p._i}" aria-label="${esc(copyLabel)}">Copy</button></td></tr>`;
  }).join("");
  const kindLabel = (filters.find(([f]) => f === st.filter) || ["", st.filter])[1];
  // B8: zero-centred dot plot of the % claims (all of them, not
  // just the filtered rows). Non-% / valueless claims are counted
  // as excluded in the caption, never silently dropped.
  const pctClaims = parsed.filter((p) => p.valueNum !== null && String(p.value).endsWith("%")
    && (p.kind === "growth" || /beat|miss|consensus/i.test(p.metric)));
  const excludedClaims = parsed.length - pctClaims.length;
  const dotMax = Math.max(5, Math.ceil(Math.max(0, ...pctClaims.map((p) => Math.abs(p.valueNum)))));
  const dotPlot = pctClaims.length ? `<div class="claim-dotplot" role="group" aria-label="Claim values dot plot">`
    + `<div class="claim-dotplot-track"><span class="claim-dotplot-zero" aria-hidden="true"></span>`
    + pctClaims.map((p, i) => {
        const left = Math.min(98, Math.max(2, 50 + (p.valueNum / dotMax) * 48));
        const top = 12 + (i % 3) * 17;
        return `<button type="button" class="claim-dot kind-${p.kind}" data-dot-idx="${p._i}" data-claim-slug="${esc(p._slug)}" `
          + `style="left:${left.toFixed(1)}%;top:${top}px;background:${kindColor[p.kind] || cc("grey")}" `
          + `aria-label="Show claim: ${esc(p.metric)} ${esc(p.value)}" title="${esc(p.metric)} ${esc(p.value)}"></button>`;
      }).join("")
    + `</div><div class="claim-dotplot-scale" aria-hidden="true"><span>-${dotMax}%</span><span>0</span><span>+${dotMax}%</span></div>`
    + `<p class="claim-dotplot-caption">${pctClaims.length} % claim${pctClaims.length === 1 ? "" : "s"} plotted, one dot each`
    + (excludedClaims ? ` · ${excludedClaims} excluded (not a % claim or no value)` : "")
    + ` · growth and EPS beat/miss claims only · colour = claim kind · click a dot for its formula and source`
    + (typeof sampleActive !== "undefined" && sampleActive ? " · sample preview: illustrative figures" : "")
    + `.</p></div>` : "";
  const emptyRow = sorted.length ? "" : `<tr class="claim-empty-row"><td colspan="5">`
    + (q ? `No claims match “${esc(st.q.trim())}” in this briefing`
      : st.derivOnly ? `No derivation-only claims in this briefing`
      : `No ${esc(kindLabel.toLowerCase())} claims in this briefing`) + `</td></tr>`;
  return tray + coverage
    + `<div class="analyst-controls" data-controls="${key}">`
    + filters.map(([f, label]) => {
        const count = f === "all" ? parsed.length : parsed.filter((p) => p.kind === f).length;
        return `<button type="button" class="analyst-filter${st.filter === f ? " is-on" : ""}" data-filter="${f}" aria-pressed="${st.filter === f}"${count === 0 && f !== "all" ? " disabled" : ""}>${label} (${count})</button>`;
      }).join("")
    + `<input type="search" class="claim-text-filter" placeholder="Filter claims…" aria-label="Filter claims by text" value="${esc(st.q)}">`
    + `<span class="claim-filter-count" aria-live="polite">${sorted.length} of ${parsed.length} claims</span>`
    + `<select class="analyst-sort" aria-label="Sort claims">`
    + `<option value="original"${st.sort === "original" ? " selected" : ""}>Original order</option>`
    + `<option value="abs"${st.sort === "abs" ? " selected" : ""}>Largest absolute value first</option>`
    + `<option value="metric"${st.sort === "metric" ? " selected" : ""}>Metric A–Z</option></select></div>`
    + dotPlot
    + `<div class="analyst-table-wrap"><table class="analyst-table"><caption class="visually-hidden">Analyst claims with period, result and detail</caption><thead><tr>`
    + `<th scope="col">Metric</th><th scope="col">Period</th><th scope="col" class="num">Result</th><th scope="col">Detail</th><th scope="col"><span class="visually-hidden">Copy claim</span></th></tr></thead>`
    + `<tbody>${rows}${emptyRow}</tbody></table></div>`
    + `<p class="analyst-note">Select a metric (or click a row) to see its formula and source. Filters and sorting only reorder the Analyst&rsquo;s claims.</p>`;
}

// ---- Phase 1: claim popover, glossary, copy-claim, find (Features 1, 2, 3, 6, 8) ----
// The shared popover is one element appended to #briefing (which is
// position: relative). Claim rows and glossary buttons both open it;
// Esc and the close button close it (Feature 5 layering).
// Pure helpers are wrapped in [PHASE1-PURE] markers so the node
// harness can extract and test them without a DOM.

// [PHASE1-PURE:GLOSSARY]
const GLOSSARY = {
  "YoY": "Compared with the same quarter a year earlier: the Analyst pairs periods 12 months apart by month (fiscal quarter ends can differ by a few days).",
  "QoQ": "Compared with the previous quarter: the Analyst pairs periods 3 months apart by month (fiscal quarter ends can differ by a few days).",
  "Margin": "Operating income divided by revenue, for the same period only.",
  "FCF": "Free cash flow: operating cash flow minus capital expenditure, for the same period.",
  "EBITDA": "Operating income plus depreciation and amortization, as derived from the filing (there is no GAAP EBITDA tag).",
  "Beat/miss": "Reported EPS compared with the consensus forecast. The consensus basis is not always stated by the source, so the briefing names the reported basis and flags when it is not a clean like-for-like comparison.",
  "Buybacks": "Cash the company paid to repurchase its own common stock, as reported in the filing's cash-flow statement.",
  "Guidance": "An outlook statement from the company itself. It is shown as reported commentary, not as a Critic-verified claim.",
  "non-GAAP": "A company-defined profit measure that excludes some costs GAAP includes (often stock pay). It can flatter results, so the briefing names the basis and never mixes it with GAAP.",
  "GAAP": "Generally accepted accounting principles: the standard U.S. accounting rules filings must follow, including stock-based pay as a cost.",
  "EPS": "Earnings per share: net income divided by the share count. Diluted EPS counts shares that could be issued, so it is the more conservative figure.",
  "bps": "Basis points: hundredths of a percentage point. A margin up 100 bps rose by 1 percentage point (for example 30% to 31%).",
  "CAGR": "Compound annual growth rate: the steady yearly rate that would take a figure from its starting value to its ending value over the period shown.",
  "consensus": "The average analyst forecast for a figure such as EPS, collected before the report. A beat or miss is reported results versus this forecast, on the same basis.",
  "10-Q": "The quarterly report a U.S. public company files with the SEC, with unaudited financial statements for the quarter.",
  "10-K": "The annual report a U.S. public company files with the SEC, with audited full-year financial statements.",
  "withheld": "A claim the Critic rejected, so it was not published. The briefing discloses how many were withheld and why; the rest published as a verified subset.",
  "provisional": "Shown during a run before the Critic has passed it. Provisional figures can still be withheld or corrected.",
  "basis": "Which profit definition a figure uses — GAAP, non-GAAP, or adjusted. Figures on different bases are not like-for-like and are never mixed in one comparison.",
  "derivation": "The arithmetic behind a claim, naming the filing facts it was computed from, so you can recompute it yourself.",
};
// [/PHASE1-PURE]

// [PHASE1-PURE:parseFactSource]
function parseFactSource(excerpt) {
  // Excerpt shapes (from the Scout's fact sources): "SEC EDGAR
  // XBRL, tag Revenues; form 10-Q." and the derived form
  // "…tag Revenues; derived Q4: FY … minus 9-month YTD …;
  // form 10-K (derived Q4)." — tag is the first "tag …" up to
  // ";", form is the first "form …" up to "." or ";".
  const s = String(excerpt || "");
  const tag = (s.match(/tag ([^;]+)/) || [])[1];
  const form = (s.match(/form ([^.;]+)/) || [])[1];
  return { tag: tag ? tag.trim() : "", form: form ? form.trim() : "" };
}
// [/PHASE1-PURE]

// [PHASE1-PURE:factSourceLine]
function factSourceLine(fact) {
  // "publisher · form · tag · period" — a line only when tag,
  // form and period are all present; otherwise the claim falls
  // back to "see Sources section below" and never guesses.
  if (!fact || !fact.period) return null;
  const { tag, form } = parseFactSource(fact.source && fact.source.excerpt);
  if (!tag || !form) return null;
  const publisher = (fact.source && fact.source.publisher) || "SEC EDGAR";
  return `${publisher} · ${form} · ${tag} · ${fact.period}`;
}
// [/PHASE1-PURE]

// [PHASE1-PURE:matchClaimSources]
function matchClaimSources(claim, facts) {
  // 1) Exact fact-id match: the Analyst embeds fact ids in the
  // RAW derivation ("…, from facts <id> and <id>."). A YoY claim
  // names exactly its two facts, so this is unambiguous.
  // 2) Fallback: facts whose period appears in the derivation.
  // Only usable when every such fact shares one metric; two
  // different metrics for the same period is ambiguous, and the
  // popover then shows the fallback line instead of guessing.
  // The market-reaction claim matches nothing (no price_reaction
  // fact exists) — the fallback line is its correct outcome.
  const derivation = String((claim && claim.derivation) || "");
  const list = Array.isArray(facts) ? facts : [];
  const byId = list.filter((f) => f && f.id && derivation.includes(f.id));
  if (byId.length) return { lines: byId.map(factSourceLine).filter(Boolean), ambiguous: false };
  const byPeriod = list.filter((f) => f && f.period && derivation.includes(f.period));
  const metrics = [...new Set(byPeriod.map((f) => f.metric))];
  if (byPeriod.length && metrics.length === 1) {
    return { lines: byPeriod.map(factSourceLine).filter(Boolean), ambiguous: false };
  }
  return { lines: [], ambiguous: byPeriod.length > 0 };
}
// [/PHASE1-PURE]

// [PHASE1-PURE:claimCopyText]
function claimCopyText(claim, parsed, sourceLines, ticker, quarter) {
  // Exact clipboard format (Feature 6 spec): the claim as the
  // table shows it (metric + display value), the display
  // derivation, one Source line (matched facts joined with "; ",
  // or the fallback), and the provenance line. Numbers are copied
  // exactly as displayed — never re-rounded here.
  const source = sourceLines.length ? sourceLines.join("; ") : "see Sources section";
  return `${parsed.metric} — ${parsed.value}\nFormula: ${parsed.derivation}\nSource: ${source}\nFrom earningsbrief.pages.dev — ${ticker} ${quarter}`;
}
// [/PHASE1-PURE]

// [PHASE1-PURE:glossifyHtml]
function glossifyHtml(escapedText, used) {
  // Wrap the FIRST occurrence of each glossary term (per render,
  // tracked in `used`) in a keyboard-activatable <button>.
  // Case-insensitive, word-boundary match on the already-escaped
  // text; the matched text keeps its original case. Terms never
  // contain one another, so wrapping one cannot create a false
  // match for a later term.
  let out = String(escapedText || "");
  for (const term of Object.keys(GLOSSARY)) {
    if (used.has(term)) continue;
    const re = new RegExp(`(?<![A-Za-z])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z])`, "i");
    const m = out.match(re);
    if (!m) continue;
    used.add(term);
    out = out.slice(0, m.index)
      + `<button type="button" class="gloss" data-gloss-term="${term}" aria-haspopup="dialog" aria-expanded="false" aria-controls="claim-popover">${m[0]}</button>`
      + out.slice(m.index + m[0].length);
  }
  return out;
}
// [/PHASE1-PURE]

// [PHASE1-PURE:levenshtein]
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
// [/PHASE1-PURE]

// [PHASE1-PURE:didYouMean]
function didYouMean(query, directory) {
  // Feature 8: Levenshtein over the local directory only (ticker,
  // name, each name token). A candidate's score is its minimum
  // distance; sort by (distance, name A-Z). Show the top 3 only
  // when the BEST passes the gate (distance ≤ 3, or distance /
  // longer length ≤ 0.4); otherwise no suggestions at all.
  const q = String(query || "").trim().toLowerCase();
  if (!q || !Array.isArray(directory)) return [];
  const scored = [];
  for (const c of directory) {
    if (!c || !c.ticker) continue;
    const name = String(c.name || "").toLowerCase();
    const candidates = [c.ticker.toLowerCase(), name, ...name.split(/\s+/).filter(Boolean)];
    let bestD = Infinity, bestLen = 0;
    for (const s of candidates) {
      const d = levenshtein(q, s);
      if (d < bestD) { bestD = d; bestLen = Math.max(q.length, s.length); }
    }
    scored.push({ ticker: c.ticker, name: c.name || c.ticker, distance: bestD, longest: bestLen });
  }
  scored.sort((a, b) => (a.distance - b.distance) || String(a.name).localeCompare(String(b.name)));
  const best = scored[0];
  if (!best) return [];
  if (!(best.distance <= 3 || best.distance / best.longest <= 0.4)) return [];
  return scored.filter((s) => s.distance <= 3 || s.distance / s.longest <= 0.4).slice(0, 3);
}
// [/PHASE1-PURE]

// [PHASE1-PURE:countFindMatches]
function countFindMatches(query, claims, facts, storyText) {
  // Feature 3: deterministic, client-side only. Counts
  // case-insensitive substring occurrences across exactly three
  // corpora — claim rows (text + value + display derivation,
  // i.e. the fact-ids suffix stripped), Scout facts (metric +
  // period + value + publisher + excerpt), and the story text.
  // KPIs, diagram, fine print, ownership and comparison are
  // NEVER searched: separate provenance, not "this briefing".
  const q = String(query || "").toLowerCase();
  if (!q) return 0;
  const countIn = (s) => {
    const t = String(s == null ? "" : s).toLowerCase();
    return t.includes(q) ? t.split(q).length - 1 : 0;
  };
  let n = 0;
  for (const c of (claims || [])) {
    n += countIn(c.text);
    n += countIn(c.value);
    n += countIn(String(c.derivation || "").replace(/, from facts.*$/, ""));
  }
  for (const f of (facts || [])) {
    n += countIn(f.metric) + countIn(f.period) + countIn(f.value)
      + countIn(f.source && f.source.publisher) + countIn(f.source && f.source.excerpt);
  }
  n += countIn(storyText);
  return n;
}
// [/PHASE1-PURE]

let popoverEl = null;
let popoverOpener = null;
function ensurePopover() {
  if (popoverEl) return popoverEl;
  const article = $("briefing");
  popoverEl = document.createElement("div");
  popoverEl.id = "claim-popover";
  popoverEl.className = "claim-popover";
  popoverEl.setAttribute("role", "dialog");
  popoverEl.setAttribute("aria-modal", "false");
  popoverEl.setAttribute("tabindex", "-1");
  popoverEl.hidden = true;
  popoverEl.innerHTML = `<button type="button" class="popover-close" aria-label="Close">×</button><div class="popover-body"></div>`;
  popoverEl.querySelector(".popover-close").addEventListener("click", (e) => { e.stopPropagation(); closePopover(); });
  if (article) article.appendChild(popoverEl);
  return popoverEl;
}
function openPopover(anchorEl, html) {
  const pop = ensurePopover();
  const body = pop.querySelector(".popover-body");
  if (body) body.innerHTML = html;
  const heading = pop.querySelector("h4");
  pop.setAttribute("aria-label", heading ? heading.textContent : "Details");
  // Remember the opener so Esc/close can return focus to it, and
  // keep aria-expanded truthful on every claim/glossary opener.
  popoverOpener = anchorEl && anchorEl.focus ? anchorEl : null;
  document.querySelectorAll('[aria-controls="claim-popover"]').forEach((b) =>
    b.setAttribute("aria-expanded", String(b === anchorEl)));
  pop.hidden = false;
  const article = $("briefing");
  // Host: the briefing article when it is shown; during a run it is
  // still hidden, so fall back to the anchor's card — a popover
  // inside a hidden article would be invisible and unfocusable.
  let host = article && !article.hidden ? article : null;
  if (!host && anchorEl) host = anchorEl.closest(".card, article, section") || document.body;
  if (!host) host = document.body;
  if (window.matchMedia("(max-width: 560px)").matches) {
    const wrap = anchorEl ? anchorEl.closest(".analyst-table-wrap") : null;
    if (wrap) wrap.after(pop);
    else if (anchorEl) anchorEl.after(pop);
    else host.appendChild(pop);
    pop.style.top = "";
    pop.style.left = "";
  } else if (anchorEl) {
    host.appendChild(pop);
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    const a = anchorEl.getBoundingClientRect();
    const b = host.getBoundingClientRect();
    const top = Math.max(0, a.bottom - b.top + 8);
    const left = Math.max(0, Math.min(a.left - b.left, Math.max(0, b.width - pop.offsetWidth - 8)));
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;
  }
  pop.focus({ preventScroll: true });
}
function closePopover(returnFocus = true) {
  if (!popoverEl || popoverEl.hidden) return;
  popoverEl.hidden = true;
  document.querySelectorAll('[aria-controls="claim-popover"]').forEach((b) =>
    b.setAttribute("aria-expanded", "false"));
  const opener = popoverOpener;
  popoverOpener = null;
  // Click-outside passes false: focus belongs to whatever was
  // clicked, not back on the opener. Esc/close/toggle return it.
  if (returnFocus && opener && document.contains(opener)) opener.focus({ preventScroll: true });
}
function popoverOpen() { return !!popoverEl && !popoverEl.hidden; }

function openClaimPopover(anchorEl, claim, facts, ctx) {
  // The popover is a trace, not a second verification: it shows
  // the display derivation (stripped + rounded, exactly as the
  // table shows it) and the deterministically matched source
  // lines — never a guessed source.
  const parsed = parseClaim(claim);
  const { lines } = matchClaimSources(claim, facts);
  const source = lines.length ? lines.map((l) => esc(l)).join("<br>") : "See Sources section below.";
  const slug = (ctx && ctx.slug) || claimSlugBase(parsed);
  const ticker = String((ctx && ctx.ticker) || (lastBriefing && lastBriefing.ticker) || currentTicker || "").toUpperCase();
  const quarter = (ctx && ctx.quarter) || (lastBriefing && lastBriefing.quarter_label) || currentQuarterLabel || currentQuarter || "";
  const linkHtml = sampleActive
    ? `<p class="meta">Sample preview — illustrative figures, so no claim link is offered.</p>`
    : (ticker ? `<button type="button" class="btn-secondary claim-copy-link">Copy link to this claim</button>`
      + `<span class="claim-copy-link-status visually-hidden" role="status" aria-live="polite"></span>` : "");
  openPopover(anchorEl,
    `<h4>${esc(parsed.metric)}</h4>`
    + `<p class="popover-value">${esc(parsed.value)}${parsed.arrow}</p>`
    + `<p class="popover-label">Formula</p><p class="popover-formula"><code>${esc(parsed.derivation || "No derivation supplied by the Analyst.")}</code></p>`
    + `<p class="popover-label">Source</p><p class="popover-source">${source}</p>`
    + elFactChainHtml(claim, facts) + elRecomputeHtml(claim, facts)
    + linkHtml);
  const linkBtn = popoverEl && popoverEl.querySelector(".claim-copy-link");
  if (linkBtn && ticker) linkBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const url = new URL(location.origin + location.pathname);
    url.searchParams.set("ticker", ticker);
    if (quarter) url.searchParams.set("quarter", quarter);
    url.searchParams.set("claim", slug);
    let ok = false;
    try { await navigator.clipboard.writeText(url.href); ok = true; }
    catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = url.href; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        ok = document.execCommand("copy"); ta.remove();
      } catch { ok = false; }
    }
    if (ok) {
      try {
        const cur = new URL(location.href);
        cur.searchParams.set("claim", slug);
        history.replaceState(null, "", cur);
      } catch {}
    }
    linkBtn.textContent = ok ? "Claim link copied" : "Copy failed";
    const st = popoverEl.querySelector(".claim-copy-link-status");
    if (st) st.textContent = ok ? "Link to this claim copied." : "Copy failed — copy the address bar URL instead.";
    setTimeout(() => { linkBtn.textContent = "Copy link to this claim"; }, 2500);
  });
}

async function copyClaim(claim, facts, ctx) {
  const parsed = parseClaim(claim);
  const { lines } = matchClaimSources(claim, facts);
  const ticker = (ctx && ctx.ticker) || (lastBriefing ? lastBriefing.ticker : "");
  const quarter = (ctx && ctx.quarter) || (lastBriefing ? lastBriefing.quarter_label : "");
  const text = claimCopyText(claim, parsed, lines, ticker, quarter);
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch { return false; }
  }
}

function wireGlossButtons(container) {
  // Glossary buttons open the same shared popover as claim rows
  // (definition only, no numbers). Buttons are re-created on
  // every table render, so wiring happens per render.
  if (!container) return;
  container.querySelectorAll(".gloss").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const term = btn.dataset.glossTerm;
      const def = GLOSSARY[term];
      if (!def) return;
      if (popoverOpen() && popoverOpener === btn) { closePopover(); return; }
      openPopover(btn, `<h4>${esc(term)}</h4><p class="popover-def">${esc(def)}</p>`);
    });
  });
}

// ---- Feature 3: "Find in this briefing" ----
// The count is data-level (countFindMatches, pure). Navigation
// steps through DOM targets in order: claim rows (table order),
// story <mark>s (document order), then the Sources section when
// a fact matched. Clearing unwraps every <mark> exactly (each
// mark is replaced by its own text) so the story text is restored
// byte-identical. The find searches THIS briefing's rendered
// facts (renderFacts, snapshotted in render()) — not the
// module-level lastScoutFacts, which a comparison run overwrites
// with the second company's facts.
let findHits = [];
let findIdx = -1;
let findMatchCount = 0;
function updateFindUi() {
  const prev = $("briefing-find-prev");
  const next = $("briefing-find-next");
  if (prev) prev.disabled = !findHits.length;
  if (next) next.disabled = !findHits.length;
  const countEl = $("briefing-find-count");
  const input = $("briefing-find-input");
  if (!countEl) return;
  if (!input || !input.value.trim()) { countEl.textContent = ""; return; }
  if (!findMatchCount) { countEl.textContent = "No matches in claims, story or sources"; return; }
  countEl.textContent = `${findMatchCount} match${findMatchCount === 1 ? "" : "es"} in claims, story & sources`
    + (findHits.length ? ` · ${findIdx + 1} of ${findHits.length}` : "");
}
function clearFindMarks() {
  document.querySelectorAll("#b-story mark.find-mark").forEach((m) => {
    m.replaceWith(document.createTextNode(m.textContent));
  });
  document.querySelectorAll(".find-hit").forEach((el) => el.classList.remove("find-hit"));
}
function resetFind() {
  clearFindMarks();
  findHits = [];
  findIdx = -1;
  findMatchCount = 0;
  const input = $("briefing-find-input");
  if (input) {
    input.value = "";
    input.placeholder = "Find in claims, story & sources…";
    input.setAttribute("aria-label", "Find in claims, story and sources");
  }
  updateFindUi();
}
function wrapStoryMatches(el, ql) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.textContent;
    const lower = text.toLowerCase();
    let pos = 0, idx;
    const frag = document.createDocumentFragment();
    let found = false;
    while ((idx = lower.indexOf(ql, pos)) !== -1) {
      found = true;
      if (idx > pos) frag.appendChild(document.createTextNode(text.slice(pos, idx)));
      const mark = document.createElement("mark");
      mark.className = "find-mark";
      mark.textContent = text.slice(idx, idx + ql.length);
      frag.appendChild(mark);
      pos = idx + ql.length;
    }
    if (found) {
      if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
      node.replaceWith(frag);
    }
  }
}
function highlightFindHit() {
  document.querySelectorAll(".find-hit").forEach((el) => el.classList.remove("find-hit"));
  const el = findHits[findIdx];
  if (!el) return;
  el.classList.add("find-hit");
  el.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
}
function runFind() {
  const input = $("briefing-find-input");
  const q = input ? input.value.trim() : "";
  clearFindMarks();
  findHits = [];
  findIdx = -1;
  findMatchCount = 0;
  if (!q) { updateFindUi(); return; }
  const storyEl = $("b-story");
  const storyText = storyEl ? storyEl.textContent : "";
  const n = countFindMatches(q, lastAnalystClaims, renderFacts, storyText);
  findMatchCount = n;
  if (!n) { updateFindUi(); return; }
  const ql = q.toLowerCase();
  const table = $("b-table");
  if (table) {
    table.querySelectorAll("tbody tr[data-idx]").forEach((row) => {
      const idx = Number(row.dataset.idx);
      const c = lastAnalystClaims[idx];
      if (!c) return;
      const hay = `${c.text} ${c.value} ${String(c.derivation || "").replace(/, from facts.*$/, "")}`.toLowerCase();
      if (hay.includes(ql)) findHits.push(row);
    });
  }
  if (storyEl && storyText.toLowerCase().includes(ql)) {
    wrapStoryMatches(storyEl, ql);
    storyEl.querySelectorAll("mark.find-mark").forEach((m) => findHits.push(m));
  }
  const factHit = (renderFacts || []).some((f) =>
    [f.metric, f.period, f.value, f.source && f.source.publisher, f.source && f.source.excerpt]
      .some((v) => String(v == null ? "" : v).toLowerCase().includes(ql)));
  if (factHit) {
    const sec = $("b-sources");
    if (sec) findHits.push(sec.closest("section") || sec);
  }
  if (findHits.length) { findIdx = 0; highlightFindHit(); }
  updateFindUi();
}
function stepFind(dir) {
  if (!findHits.length) return;
  findIdx = (findIdx + dir + findHits.length) % findHits.length;
  highlightFindHit();
  updateFindUi();
}

const analystTableFacts = {};
const analystTableContext = {};
function renderAnalyst(key, claims, el, noteHtml, facts, ctx) {
  analystTableData[key] = claims || [];
  // The popover matches a row's claim against the facts that
  // produced IT — stored per table, so a comparison run (which
  // overwrites the module-level lastScoutFacts with the second
  // company's facts) can never make the base table cite the
  // wrong filing. Filter/sort re-renders reuse the stored facts.
  analystTableFacts[key] = facts || analystTableFacts[key] || lastScoutFacts || [];
  if (ctx) analystTableContext[key] = ctx;
  if (!el) return;
  // Re-rendering replaces the rows; an open popover anchored to a
  // row in this table would point at a detached opener.
  if (popoverOpen() && popoverOpener && el.contains(popoverOpener)) closePopover(false);
  el.innerHTML = (noteHtml || "") + analystTableHtml(key, analystTableData[key]);
  const controls = el.querySelector(`[data-controls="${key}"]`);
  if (controls) {
    controls.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        analystTableState[key].filter = btn.dataset.filter;
        renderAnalyst(key, analystTableData[key], el, noteHtml, analystTableFacts[key], analystTableContext[key]);
        const again = el.querySelector(`[data-filter="${btn.dataset.filter}"]`);
        if (again) again.focus({ preventScroll: true });
      });
    });
    const sel = controls.querySelector(".analyst-sort");
    if (sel) sel.addEventListener("change", () => {
      analystTableState[key].sort = sel.value;
      renderAnalyst(key, analystTableData[key], el, noteHtml, analystTableFacts[key], analystTableContext[key]);
      const again = el.querySelector(".analyst-sort");
      if (again) again.focus({ preventScroll: true });
    });
  }
  const textFilter = el.querySelector(".claim-text-filter");
  if (textFilter) {
    textFilter.addEventListener("input", () => {
      analystTableState[key].q = textFilter.value;
      renderAnalyst(key, analystTableData[key], el, noteHtml, analystTableFacts[key], analystTableContext[key]);
      const again = el.querySelector(".claim-text-filter");
      if (again) { again.focus({ preventScroll: true }); try { again.setSelectionRange(again.value.length, again.value.length); } catch {} }
    });
    textFilter.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !textFilter.value) return;
      e.stopPropagation();
      analystTableState[key].q = "";
      renderAnalyst(key, analystTableData[key], el, noteHtml, analystTableFacts[key], analystTableContext[key]);
      const again = el.querySelector(".claim-text-filter");
      if (again) again.focus({ preventScroll: true });
    });
  }
  const coverageBtn = el.querySelector(".source-coverage");
  if (coverageBtn) coverageBtn.addEventListener("click", () => {
    analystTableState[key].derivOnly = !analystTableState[key].derivOnly;
    renderAnalyst(key, analystTableData[key], el, noteHtml, analystTableFacts[key], analystTableContext[key]);
    const again = el.querySelector(".source-coverage");
    if (again) again.focus({ preventScroll: true });
  });
  el.querySelectorAll(".claim-pin").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.pinIdx);
      const claim = (analystTableData[key] || [])[idx];
      if (!claim) return;
      const ctx = analystTableContext[key] || {};
      const parsed = parseClaim(claim);
      const id = pinId(ctx, parsed);
      let pins = readPins();
      if (pins.some((x) => x.id === id)) pins = pins.filter((x) => x.id !== id);
      else pins = [{ id, ticker: ctx.ticker || "", quarter: ctx.quarter || "", metric: parsed.metric,
        period: parsed.period, value: parsed.value, detail: parsed.detail,
        derivation: parsed.derivation, text: claim.text || "" }, ...pins].slice(0, 50);
        if (pins.length >= 50) { const st = $("briefing-copy-status");
          if (st) st.textContent = "Pin limit 50 reached — your oldest pin was removed to make room."; }
      writePins(pins);
      renderAnalyst(key, analystTableData[key], el, noteHtml, analystTableFacts[key], analystTableContext[key]);
      const again = el.querySelector(`[data-pin-idx="${idx}"]`);
      if (again) again.focus({ preventScroll: true });
    });
  });
  const pinCopy = el.querySelector(".pin-copy");
  if (pinCopy) pinCopy.addEventListener("click", async (e) => {
    e.stopPropagation();
    const ctx = analystTableContext[key] || {};
    const pins = readPins().filter((x) => !ctx.ticker || x.ticker === ctx.ticker);
    const md = `## Pinned claims${ctx.ticker ? ` — ${ctx.ticker}` : ""}\n`
      + pins.map((x) => `- **${x.metric}** — ${x.value} (${x.quarter || ""} · ${x.period || ""})${x.detail ? ` ${x.detail}` : ""}`
        + (x.derivation ? `\n  Derivation: ${x.derivation}` : "")).join("\n") + "\n";
    let ok = false;
    try { await navigator.clipboard.writeText(md); ok = true; } catch {}
    const orig = pinCopy.textContent;
    pinCopy.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => { pinCopy.textContent = orig; }, 2000);
  });
  wireGlossButtons(el);
  el.querySelectorAll("tbody tr[data-idx]").forEach((row) => {
    row.addEventListener("click", (e) => {
      // Inner buttons (metric, glossary, copy) handle themselves.
      if (e.target.closest("button")) return;
      e.stopPropagation();
      const idx = Number(row.dataset.idx);
      const claim = (analystTableData[key] || [])[idx];
      if (!claim) return;
      const opener = row.querySelector(".claim-open") || row;
      if (popoverOpen() && popoverOpener === opener) { closePopover(); return; }
      openClaimPopover(opener, claim, analystTableFacts[key], { ...(analystTableContext[key] || {}), slug: row.dataset.claimSlug });
    });
  });
  el.querySelectorAll(".claim-open").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.openIdx);
      const claim = (analystTableData[key] || [])[idx];
      if (!claim) return;
      if (popoverOpen() && popoverOpener === btn) { closePopover(); return; }
      const rowEl = btn.closest("tr[data-claim-slug]");
      openClaimPopover(btn, claim, analystTableFacts[key], { ...(analystTableContext[key] || {}), slug: rowEl ? rowEl.dataset.claimSlug : undefined });
    });
  });
  el.querySelectorAll(".claim-dot").forEach((dot) => {
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = Number(dot.dataset.dotIdx);
      const claim = (analystTableData[key] || [])[idx];
      if (!claim) return;
      const row = el.querySelector(`tbody tr[data-idx="${idx}"]`);
      const opener = (row && row.querySelector(".claim-open")) || dot;
      if (popoverOpen() && popoverOpener === opener) { closePopover(); return; }
      if (row) {
        row.classList.add("claim-deep-highlight");
        setTimeout(() => row.classList.remove("claim-deep-highlight"), 3000);
        row.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
      }
      openClaimPopover(opener, claim, analystTableFacts[key],
        { ...(analystTableContext[key] || {}), slug: dot.dataset.claimSlug });
    });
  });
  el.querySelectorAll(".claim-copy").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.copyIdx);
      const claim = (analystTableData[key] || [])[idx];
      if (!claim) return;
      const ok = await copyClaim(claim, analystTableFacts[key], analystTableContext[key]);
      const orig = btn.textContent;
      btn.textContent = ok ? "Copied" : "Copy failed";
      setTimeout(() => { btn.textContent = orig; }, 2000);
    });
  });
}

// ---- Charts + glance + handover loop (right/left rails) ----
// All chart data comes from streamed Scout facts / Analyst claims
// stored below. Nothing is invented here: a chart with no source
// data stays empty with its placeholder text.
// Theme-aware chart colours (Batch 16): canvas cannot resolve CSS
// variables, so dark variants are picked in JS from data-theme.
function themeColor(light, dark) {
  return document.documentElement.dataset.theme === "dark" ? dark : light;
}
// Single chart palette (Quartr-like restraint): one teal accent,
// greys/ink for context series, red only for negatives. Every
// chart colour goes through cc() so light/dark pairs stay in
// one place — no per-chart rainbow hexes.
const CHART = {
  accent: ["#0f766e", "#2dd4bf"],
  accentSoft: ["#99d5cf", "#1f7668"],
  grey: ["#a1a1aa", "#71717a"],
  ink: ["#27272a", "#e4e4e7"],
  neg: ["#b91c1c", "#f87171"],
  rest: ["#e4e4e7", "#3f3f46"],
  // Categorical series palette (light, dark) for multi-series
  // charts; negatives always take neg, never a category colour.
  blue: ["#2563eb", "#60a5fa"],
  violet: ["#7c3aed", "#a78bfa"],
  amber: ["#d97706", "#fbbf24"],
  pink: ["#db2777", "#f472b6"],
  green: ["#059669", "#34d399"],
};
function cc(name) {
  const pair = CHART[name] || CHART.grey;
  return themeColor(pair[0], pair[1]);
}
let lastScoutFacts = [];
let lastAnalystClaims = [];
let renderFacts = [];
const chartInstances = {};
// Chart data registry: exact labels/datasets handed to makeChart,
// so Table/CSV show the plotted values, never a recomputation.
const chartDataRegistry = {};
function chartHasData(id) {
  const d = chartDataRegistry[id];
  return !!(d && d.labels.length && d.datasets.some((ds) => (ds.data || []).some((v) => v != null && Number.isFinite(Number(v)))));
}
function refreshChartTools(id) {
  const tools = document.querySelector(`.chart-tools[data-chart-tools="${id}"]`);
  const table = document.querySelector(`.chart-data-table[data-chart-table="${id}"]`);
  const on = chartHasData(id) && !sampleActive;
  if (tools) tools.hidden = !on;
  if (table && !on) table.hidden = true;
}
function populateChartTable(id, tableWrap) {
  const d = chartDataRegistry[id];
  if (!d || !tableWrap) return false;
  const fmtV = (v) => (v == null || !Number.isFinite(Number(v)) ? "—" : String(Math.round(Number(v) * 1000) / 1000));
  const captionId = `chart-${id}-table-caption`;
  tableWrap.innerHTML = `<table class="analyst-table" aria-labelledby="${captionId}"><caption id="${captionId}">Data table for the ${esc(id)} chart</caption><thead><tr><th scope="col">Label</th>`
    + d.datasets.map((ds) => `<th scope="col">${esc(ds.label || "Series")}</th>`).join("")
    + `</tr></thead><tbody>`
    + d.labels.map((l, i) => `<tr><th scope="row">${esc(l)}</th>`
      + d.datasets.map((ds) => `<td>${esc(fmtV(ds.data ? ds.data[i] : null))}</td>`).join("") + `</tr>`).join("")
    + `</tbody></table>`;
  return true;
}
function ensureChartTools(id) {
  try {
    const canvas = $(`chart-${id}`);
    if (!canvas) return;
    const card = canvas.closest(".chart-card, .card, section");
    if (!card) return;
    if (!card.querySelector(`.chart-tools[data-chart-tools="${id}"]`)) {
      const tools = document.createElement("div");
      tools.className = "chart-tools";
      tools.dataset.chartTools = id;
      const chartName = ({trend:"quarter trend",growth:"year-over-year growth",eps:"EPS versus consensus",margin:"operating margin",vs:"total return versus fundamentals",long:"long series","growth-race":"revenue growth race",cashreturn:"cash returned to shareholders",dividend:"dividends",yield:"shareholder yield"})[id] || id;
      tools.innerHTML = `<button type="button" class="btn-secondary chart-table-btn" aria-expanded="false" aria-controls="chart-${id}-data-table" aria-label="Toggle data table for ${esc(chartName)} chart">Table</button>`
        + `<button type="button" class="btn-secondary chart-csv-btn" aria-label="Download CSV for ${esc(chartName)} chart">CSV</button>`
        + `<button type="button" class="btn-secondary chart-png-btn" aria-label="Download PNG for ${esc(chartName)} chart">PNG</button>`;
      const head = card.querySelector("h3, h4");
      if (head && head.parentNode) head.parentNode.insertBefore(tools, head.nextSibling);
      else card.prepend(tools);
      const tableWrap = document.createElement("div");
      tableWrap.className = "chart-data-table table-wrap";
      tableWrap.id = `chart-${id}-data-table`;
      tableWrap.dataset.chartTable = id;
      tableWrap.hidden = true;
      const wrap = canvas.closest(".chart-wrap") || canvas;
      wrap.parentNode.insertBefore(tableWrap, wrap.nextSibling);
      const fmtV = (v) => (v == null || !Number.isFinite(Number(v)) ? "—" : String(Math.round(Number(v) * 1000) / 1000));
      tools.querySelector(".chart-table-btn").addEventListener("click", (e) => {
        if (sampleActive || !chartHasData(id)) return;
        if (tableWrap.hidden) {
          if (!populateChartTable(id, tableWrap)) return;
          tableWrap.hidden = false;
          e.currentTarget.setAttribute("aria-expanded", "true");
        } else {
          tableWrap.hidden = true;
          e.currentTarget.setAttribute("aria-expanded", "false");
        }
      });
      tools.querySelector(".chart-csv-btn").addEventListener("click", () => {
        if (sampleActive || !chartHasData(id)) return;
        const d = chartDataRegistry[id];
        const rows = [["Label", ...d.datasets.map((ds) => ds.label || "Series")],
          ...d.labels.map((l, i) => [l, ...d.datasets.map((ds) => {
            const v = ds.data ? ds.data[i] : null;
            return v == null || !Number.isFinite(Number(v)) ? "" : Math.round(Number(v) * 1000) / 1000;
          })])];
        const who = id === "growth-race" && typeof lastComparison !== "undefined" && lastComparison
          ? lastComparison.briefings.map((b) => b.ticker).join("-vs-")
          : ((typeof lastBriefing !== "undefined" && lastBriefing && lastBriefing.ticker) || currentTicker || "chart");
        downloadCsv(`${who}-${id}.csv`, rows);
      });
      tools.querySelector(".chart-png-btn").addEventListener("click", () => {
        if (sampleActive || !chartHasData(id)) return;
        const src = $(`chart-${id}`);
        if (!src) return;
        try {
          const out = document.createElement("canvas");
          out.width = src.width; out.height = src.height;
          const g = out.getContext("2d");
          const bg = getComputedStyle(document.body).backgroundColor;
          g.fillStyle = bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent"
            ? bg : (document.documentElement.dataset.theme === "dark" ? "#18181b" : "#ffffff");
          g.fillRect(0, 0, out.width, out.height);
          g.drawImage(src, 0, 0);
          const who = id === "growth-race" && typeof lastComparison !== "undefined" && lastComparison
            ? lastComparison.briefings.map((b) => b.ticker).join("-vs-")
            : ((typeof lastBriefing !== "undefined" && lastBriefing && lastBriefing.ticker) || currentTicker || "chart");
          out.toBlob((blob) => {
            if (!blob) return;
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = `${who}-${id}.png`;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          }, "image/png");
        } catch { /* PNG export never breaks the chart */ }
      });
    }
    refreshChartTools(id);
  } catch { /* chart tools never break the chart */ }
}
function destroyChart(id) {
  try { delete pendingChartCalls[id]; } catch {}
  if (chartInstances[id]) { try { chartInstances[id].destroy(); } catch (e) {} delete chartInstances[id]; }
  delete chartDataRegistry[id];
  try { refreshChartTools(id); } catch {}
}
function setChartEmpty(id, showEmpty) {
  const el = $(`chart-${id}-empty`);
  if (el) el.hidden = !showEmpty;
}
function ensureChartCanvas(id) {
  const existing = $(`chart-${id}`);
  if (existing && existing.tagName === "CANVAS") return existing;
  const slot = document.querySelector(`.chart-slot[data-chart-canvas="chart-${id}"]`);
  if (!slot) return null;
  const c = document.createElement("canvas");
  c.id = `chart-${id}`;
  c.setAttribute("role", "img");
  c.setAttribute("aria-label", ({trend:"Quarter trend chart",growth:"Year-over-year growth chart",eps:"EPS versus consensus chart",margin:"Operating margin chart",vs:"Total return versus fundamentals chart",long:"Long series chart","growth-race":"Revenue growth race chart",cashreturn:"Cash returned to shareholders chart"})[id] || "Earnings chart");
  c.height = Number(slot.dataset.height || 190);
  slot.innerHTML = "";
  slot.appendChild(c);
  return c;
}
// C4: Chart.js load failure — one script re-inject retry (same
// CDN host as index.html, no new host), pending charts redraw
// on load; until then the data table/CSV still work.
let chartRetryTried = false;
const pendingChartCalls = {};
function retryChartScript() {
  if (chartRetryTried || typeof Chart !== "undefined") return;
  chartRetryTried = true;
  try {
    const sc = document.createElement("script");
    sc.src = "https://cdn.jsdelivr.net/npm/chart.js@4.5.1/dist/chart.umd.min.js";
    sc.onload = () => {
      document.querySelectorAll(".chart-load-error").forEach((n) => n.remove());
      Object.entries(pendingChartCalls).forEach(([pid, call]) => {
        delete pendingChartCalls[pid];
        try { makeChart(pid, call.type, call.labels, call.datasets, call.opts); } catch {}
      });
    };
    document.head.appendChild(sc);
  } catch { /* table fallback stays */ }
}
function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  if (!m) return `rgba(15,118,110,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}
// B8/B9/B5 plugins: doughnut centre value, crosshair hairline
// with date chip, last-point dot + value label on lines.
const chartPlugins = [
  {
    id: "elDoughnutCentre",
    afterDraw(chart) {
      if (chart.config.type !== "doughnut") return;
      const ds = chart.data.datasets[0];
      const v = ds && ds.data && ds.data[0];
      if (v == null || !Number.isFinite(Number(v))) return;
      const { ctx, chartArea } = chart;
      const cx = (chartArea.left + chartArea.right) / 2;
      const cy = (chartArea.top + chartArea.bottom) / 2;
      ctx.save();
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillStyle = themeColor("#18181b", "#fafafa");
      ctx.font = "600 20px Inter, system-ui, sans-serif";
      ctx.fillText(`${Math.round(Number(v) * 10) / 10}%`, cx, cy - 8);
      ctx.font = "11px Inter, system-ui, sans-serif";
      ctx.fillStyle = themeColor("#595961", "#a8a8b3");
      ctx.fillText(String((chart.data.labels || [])[0] || ""), cx, cy + 12);
      ctx.restore();
    },
  },
  {
    id: "elCrosshair",
    afterDatasetsDraw(chart) {
      if (chart.config.type === "doughnut") return;
      const active = chart.getActiveElements ? chart.getActiveElements() : [];
      if (!active.length) return;
      const idx = active[0].index;
      const xScale = chart.scales.x;
      if (!xScale) return;
      const x = xScale.getPixelForValue(idx);
      const { ctx, chartArea } = chart;
      ctx.save();
      ctx.strokeStyle = themeColor("rgba(24,24,27,0.35)", "rgba(250,250,250,0.4)");
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, chartArea.top); ctx.lineTo(x, chartArea.bottom); ctx.stroke();
      const label = String((chart.data.labels || [])[idx] ?? "");
      if (label) {
        ctx.font = "600 11px Inter, system-ui, sans-serif";
        const w = ctx.measureText(label).width + 12;
        const bx = Math.min(Math.max(x - w / 2, chartArea.left), chartArea.right - w);
        ctx.fillStyle = themeColor("#18181b", "#fafafa");
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, chartArea.top + 2, w, 18, 6); else ctx.rect(bx, chartArea.top + 2, w, 18);
        ctx.fill();
        ctx.fillStyle = themeColor("#fafafa", "#18181b");
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(label, bx + w / 2, chartArea.top + 11);
      }
      ctx.restore();
    },
  },
  {
    id: "elLastPoint",
    afterDatasetsDraw(chart) {
      if (chart.config.type !== "line") return;
      const { ctx, chartArea } = chart;
      chart.data.datasets.forEach((ds, di) => {
        const meta = chart.getDatasetMeta(di);
        if (!meta || meta.hidden) return;
        let li = -1;
        (ds.data || []).forEach((v, i) => { if (v != null && Number.isFinite(Number(v))) li = i; });
        if (li < 0 || !meta.data[li]) return;
        const pt = meta.data[li];
        const color = typeof ds.borderColor === "string" ? ds.borderColor : cc("accent");
        ctx.save();
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2); ctx.fill();
        ctx.font = "600 11px Inter, system-ui, sans-serif";
        ctx.textAlign = pt.x > chartArea.right - 44 ? "right" : "left";
        ctx.textBaseline = "middle";
        const val = Math.round(Number(ds.data[li]) * 10) / 10;
        ctx.fillText(String(val), pt.x + (ctx.textAlign === "right" ? -8 : 8), pt.y - 10);
        ctx.restore();
      });
    },
  },
];
function makeChart(id, type, labels, datasets, opts) {
  const canvas = ensureChartCanvas(id);
  if (!canvas) return null;
  // Register data first (C4): table/CSV work even if Chart.js
  // never loads.
  chartDataRegistry[id] = {
    labels: [...(labels || [])],
    datasets: (datasets || []).map((ds) => ({ label: ds.label || "Series", data: [...(ds.data || [])] })),
  };
  if (chartInstances[id]) { try { chartInstances[id].destroy(); } catch (e) {} delete chartInstances[id]; }
  // C15: short trend summary, not every value; table follows.
  try {
    if (!canvas.dataset.chartLabel) canvas.dataset.chartLabel = canvas.getAttribute("aria-label") || "Chart";
    const summaries = (datasets || []).map((ds) => {
      const pts = (ds.data || []).map((v, i) => ({ v, l: (labels || [])[i] }))
        .filter((pt) => pt.v != null && Number.isFinite(Number(pt.v)));
      if (!pts.length) return "";
      const first = pts[0], last = pts[pts.length - 1];
      const dir = Number(last.v) > Number(first.v) ? "rising" : Number(last.v) < Number(first.v) ? "falling" : "flat";
      return pts.length === 1
        ? `${ds.label || "Series"} ${Math.round(Number(first.v) * 10) / 10}`
        : `${ds.label || "Series"} ${dir} from ${Math.round(Number(first.v) * 10) / 10} (${first.l}) to ${Math.round(Number(last.v) * 10) / 10} (${last.l})`;
    }).filter(Boolean);
    canvas.setAttribute("aria-label",
      `${canvas.dataset.chartLabel}. ${summaries.join(". ")}${summaries.length ? ". " : ""}Data table follows.`);
  } catch {}
  ensureChartTools(id);
  if (typeof Chart === "undefined") {
    pendingChartCalls[id] = { type, labels, datasets, opts };
    // Visible fallback note + populated table.
    try {
      const card = canvas.closest(".chart-card, .card, section");
      const wrap = canvas.closest(".chart-wrap") || canvas;
      let note = card && card.querySelector(`.chart-load-error[data-chart-error="${id}"]`);
      if (!note && card) {
        note = document.createElement("p");
        note.className = "chart-load-error chart-empty";
        note.dataset.chartError = id;
        note.setAttribute("role", "status");
        wrap.parentNode.insertBefore(note, wrap.nextSibling);
      }
      if (note) note.textContent = "Loading charts… data table below works either way.";
      const tableWrap = document.querySelector(`.chart-data-table[data-chart-table="${id}"]`);
      if (tableWrap && populateChartTable(id, tableWrap)) tableWrap.hidden = false;
    } catch {}
    retryChartScript();
    return null;
  }
  try {
    const card = canvas.closest(".chart-card, .card, section");
    const note = card && card.querySelector(`.chart-load-error[data-chart-error="${id}"]`);
    if (note) note.remove();
  } catch {}
  if (Chart.defaults) {
    Chart.defaults.font = { ...(Chart.defaults.font || {}), family: "Inter, system-ui, sans-serif" };
  }
  const font = { family: "Inter, system-ui, sans-serif", size: 11 };
  const grid = themeColor("rgba(24,24,27,0.07)", "rgba(250,250,250,0.08)");
  const tick = themeColor("#595961", "#a8a8b3");
  const base = {
    responsive: true, maintainAspectRatio: false,
    animation: reducedMotion() ? false : undefined,
    interaction: { mode: "index", intersect: false },
    elements: { point: { hoverRadius: 3 }, bar: { maxBarThickness: 44 } },
    plugins: {
      legend: { labels: { font, color: tick, usePointStyle: true, pointStyle: "circle", boxWidth: 6, boxHeight: 6 } },
      tooltip: {
        backgroundColor: themeColor("#18181b", "#fafafa"),
        titleColor: themeColor("#fafafa", "#18181b"),
        bodyColor: themeColor("#fafafa", "#18181b"),
        titleFont: { ...font, size: 12, weight: "600" }, bodyFont: { ...font, size: 12 },
        padding: 10, cornerRadius: 8, displayColors: true, usePointStyle: true,
      },
    },
    scales: type === "doughnut" ? {} : {
      y: { ticks: { font, color: tick }, grid: { color: grid, lineWidth: 1 }, border: { display: false } },
      x: { ticks: { font, color: tick }, grid: { display: false }, border: { display: false } },
    },
  };
  const o = opts || {};
  const options = { ...base, ...o,
    plugins: { ...base.plugins, ...(o.plugins || {}),
      legend: { ...base.plugins.legend, ...((o.plugins || {}).legend || {}) },
      tooltip: { ...base.plugins.tooltip, ...((o.plugins || {}).tooltip || {}) } },
    scales: type === "doughnut" ? (o.scales || {}) : {
      x: { ...base.scales.x, ...((o.scales || {}).x || {}),
        ticks: { ...base.scales.x.ticks, ...(((o.scales || {}).x || {}).ticks || {}) },
        grid: { ...base.scales.x.grid, ...(((o.scales || {}).x || {}).grid || {}) } },
      y: { ...base.scales.y, ...((o.scales || {}).y || {}),
        ticks: { ...base.scales.y.ticks, ...(((o.scales || {}).y || {}).ticks || {}) },
        grid: { ...base.scales.y.grid, ...(((o.scales || {}).y || {}).grid || {}) } },
    } };
  const themed = (datasets || []).map((ds) => {
    const out = { maxBarThickness: 44, pointHoverRadius: 3, ...ds };
    if (type === "line") {
      // B5: gradient fill, 2.5px stroke, last-point emphasis
      // (dot + label drawn by elLastPoint plugin).
      out.borderWidth = ds.borderWidth || 2.5;
      out.tension = ds.tension != null ? ds.tension : 0.3;
      out.fill = ds.fill != null ? ds.fill : true;
      const lastIdx = (ds.data || []).reduce((acc, v, i) =>
        (v != null && Number.isFinite(Number(v)) ? i : acc), -1);
      out.pointRadius = (ctx) => (ctx.dataIndex === lastIdx ? 4 : 0);
      out.pointHoverRadius = 5;
      if (!ds.backgroundColor || ds.backgroundColor === "transparent") {
        const stroke = typeof ds.borderColor === "string" ? ds.borderColor : cc("accent");
        out.backgroundColor = (ctx) => {
          const area = ctx.chart && ctx.chart.chartArea;
          if (!area) return hexToRgba(stroke, 0.14);
          const g = ctx.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
          g.addColorStop(0, hexToRgba(stroke, 0.22));
          g.addColorStop(1, hexToRgba(stroke, 0));
          return g;
        };
      }
    }
    return out;
  });
  const chart = new Chart(canvas, { type, data: { labels, datasets: themed }, options, plugins: chartPlugins });
  chartInstances[id] = chart;
  ensureChartTools(id);
  return chart;
}
// Trend chart metric (Batch 15): the switcher choice persists across
// briefings — it is a viewing preference, not per-briefing state.
// A briefing without the chosen series shows that metric's empty
// note rather than silently falling back to revenue.
let trendMetric = "total_revenue";
// Long-chart range (quarters; 0 = All) slices the cached history
// payload client-side — no refetch, no recomputation.
let longRangeQuarters = 0;
let longHistoryPayload = null;
let longHistoryLabel = "";

function updateTrendChart() {
  const tables = pivotFacts(lastScoutFacts);
  const table = tables.find((t) => t.metric === trendMetric);
  const label = (typeof HISTORY_LABELS !== "undefined" && HISTORY_LABELS[trendMetric])
    || { total_revenue: "Revenue", operating_income: "Operating income",
    net_income: "Net income", ebitda: "EBITDA" }[trendMetric] || "Revenue";
  try {
    let cap = $("trend-metric-caption");
    if (!cap) { const cardEl = $("chart-trend-card"); if (cardEl) { cap = document.createElement("p"); cap.id = "trend-metric-caption"; cap.className = "meta"; cardEl.appendChild(cap); } }
    if (cap) cap.textContent = `Source: Scout filing facts for ${label.toLowerCase()} in this briefing; the long-history and vs-return charts below use the Orchestrator /history series for the same metric. Missing quarters are gaps, never estimates.`;
  } catch {}
  if (!table || !table.periods.length) {
    destroyChart("trend"); setChartEmpty("trend", true);
    const note = $("chart-trend-empty");
    if (note) note.textContent = `No ${label.toLowerCase()} series in this briefing's facts.`;
    setChartsVisible();
    return;
  }
  const labels = table.periods.map(quarterLabel);
  const data = table.cells.map((c) => Number.isFinite(c.value) ? c.value : null);
  setChartEmpty("trend", false);
  makeChart("trend", "bar", labels, [{ label: `${label} (${table.unit || ""})`.trim(), data,
    backgroundColor: data.map((v, i) => (v != null && v < 0) ? cc("neg") : i === labels.length - 1 ? cc("accent") : cc("accentSoft")),
    borderRadius: 6 }]);
  setChartsVisible();
}
function updateGrowthChart() {
  const rows = (lastAnalystClaims || []).map(parseClaim)
    .filter((p) => /yoy/i.test(p.metric) && p.kind !== "other" && p.valueNum !== null);
  if (!rows.length) {
    destroyChart("growth"); setChartEmpty("growth", true);
    const note = $("chart-growth-empty");
    if (note) note.textContent = "No YoY claims in this briefing.";
    return;
  }
  setChartEmpty("growth", false);
  const colors = { growth: cc("blue"), margin: cc("violet"), eps: cc("amber"), price: cc("accent"), other: cc("grey") };
  // Batch 61: the old label strip ate the spaces around "YoY"
  // ("Revenue YoY growth" -> "Revenuegrowth") and the long labels
  // rotated diagonally. Labels are now the bare metric ("Revenue",
  // "Operating income", "GAAP EPS") and never rotate.
  makeChart("growth", "bar", rows.map((r) => r.metric.replace(/\s*YoY\s*/i, " ").replace(/\s*growth\s*/i, "").replace(/\s+/g, " ").trim()),
    [{ label: "YoY %", data: rows.map((r) => r.valueNum),
      backgroundColor: rows.map((r) => (r.valueNum !== null && r.valueNum < 0) ? cc("neg") : (colors[r.kind] || cc("grey"))), borderRadius: 6 }],
    { scales: { x: { ticks: { maxRotation: 0 } } } });
}
function updateEpsAndMarginCharts() {
  const parsed = (lastAnalystClaims || []).map(parseClaim);
  const epsClaim = parsed.find((p) => /consensus/i.test(p.metric));
  // Signed values: a loss quarter reports negative EPS (-$0.42 vs
  // -$0.10); the old unsigned match dropped the sign or the chart.
  const epsMatch = epsClaim ? epsClaim.detail.match(/(-?\$?[\d.]+)\s*vs\s*(-?\$?[\d.]+)/) : null;
  if (epsMatch) {
    setChartEmpty("eps", false);
    makeChart("eps", "bar", ["Reported", "Forecast"],
      [{ label: "EPS ($)", data: [Number(epsMatch[1].replace("$", "")), Number(epsMatch[2].replace("$", ""))],
        backgroundColor: [cc("accent"), cc("grey")], borderRadius: 6 }]);
  } else { destroyChart("eps"); setChartEmpty("eps", true); }
  const margin = parsed.find((p) => p.kind === "margin");
  if (margin && margin.valueNum !== null && margin.valueNum >= 0 && margin.valueNum <= 100) {
    setChartEmpty("margin", false);
    makeChart("margin", "doughnut", ["Operating margin", "Rest"],
      [{ data: [margin.valueNum, Math.max(0, 100 - margin.valueNum)],
        backgroundColor: [cc("accent"), cc("rest")], borderWidth: 0 }], { cutout: "72%" });
  } else {
    // Outside 0-100% a doughnut would draw a negative or
    // overflowing arc; show the signed figure as text instead.
    destroyChart("margin"); setChartEmpty("margin", true);
    const note = $("chart-margin-empty");
    if (note) note.textContent = margin && margin.valueNum !== null
      ? `Operating margin was ${margin.value} — outside 0\u2013100%, so no doughnut is shown.`
      : "Operating margin appears here once the Analyst reports it.";
  }
}
let keyStatsData = [];
function renderKeyStats() {
  const glance = $("glance-card");
  let host = $("key-stats");
  if (!host) {
    if (!glance || !glance.parentNode) return;
    host = document.createElement("div");
    host.id = "key-stats";
    host.className = "key-stats";
    glance.parentNode.insertBefore(host, glance.nextSibling);
  }
  if (sampleActive || !(lastScoutFacts || []).length) { host.hidden = true; host.innerHTML = ""; keyStatsData = []; return; }
  const byMetric = {};
  for (const f of lastScoutFacts) {
    if (!f || !f.metric || !f.period || !Number.isFinite(Number(f.value))) continue;
    (byMetric[f.metric] = byMetric[f.metric] || {})[f.period] = { value: Number(f.value), unit: f.unit || "" };
  }
  const ratio = (label, numMetric, denMetric) => {
    const num = byMetric[numMetric] || {}, den = byMetric[denMetric] || {};
    const periods = Object.keys(num).filter((p) => den[p] && den[p].unit === num[p].unit && den[p].value !== 0).sort();
    if (!periods.length) return null;
    const period = periods[periods.length - 1];
    const value = (num[period].value / den[period].value) * 100;
    if (!Number.isFinite(value)) return null;
    return { label, value, period, formula: `${prettyMetric(numMetric)} ÷ ${prettyMetric(denMetric)} (${period})`,
      inputs: `${prettyMetric(numMetric)} ${num[period].value} ${num[period].unit} ÷ ${prettyMetric(denMetric)} ${den[period].value} ${den[period].unit}`.trim() };
  };
  const fcfMetric = byMetric.free_cash_flow ? "free_cash_flow" : (byMetric.fcf ? "fcf" : "free_cash_flow");
  // B2: operating margin already lives in the glance card.
  keyStatsData = [
    ratio("Net margin", "net_income", "total_revenue"),
    ratio("EBITDA margin", "ebitda", "total_revenue"),
    ratio("FCF margin", fcfMetric, "total_revenue"),
    ratio("FCF / net income", fcfMetric, "net_income"),
    ratio("Buybacks / revenue", "buybacks", "total_revenue"),
  ].filter(Boolean);
  if (keyStatsData.length < 2) { host.hidden = true; host.innerHTML = ""; return; }
  host.hidden = false;
  host.innerHTML = keyStatsData.map((k, i) =>
    `<button type="button" class="key-stat" data-key-stat="${i}" title="${esc(k.formula)}">`
    + `<span class="key-stat-label">${esc(k.label)}</span>`
    + `<span class="key-stat-value">${esc(signedPct(k.value, "%"))}</span>`
    + `<span class="key-stat-period">${esc(quarterLabel(k.period))}</span></button>`).join("");
  countUpKpis(host);
  host.querySelectorAll("[data-key-stat]").forEach((btn) => btn.addEventListener("click", () => {
    const k = keyStatsData[Number(btn.dataset.keyStat)];
    if (!k) return;
    openPopover(btn, `<h4>${esc(k.label)}</h4><p class="popover-value">${esc(signedPct(k.value, "%"))}</p>`
      + `<p class="popover-label">Formula</p><p class="popover-formula"><code>${esc(k.formula)}</code></p>`
      + `<p class="popover-label">Inputs (same period, same unit)</p><p class="popover-source">${esc(k.inputs)}</p>`);
  }));
}
// Revenue funnel: Scout filing facts only, latest period where
// revenue and at least two other lines share period + unit.
// Bars are scaled to the largest line shown; missing lines are
// omitted, never estimated. Hidden in the sample (illustrative
// figures must not pose as filing facts).
function renderRevenueFunnel() {
  const sec = $("sec-funnel");
  if (!sec) return;
  const hide = () => { show(sec, false); setHTML($("b-funnel"), ""); refreshJumpChips(); };
  if (sampleActive || !(lastScoutFacts || []).length) { hide(); return; }
  const byMetric = {};
  for (const f of lastScoutFacts) {
    if (!f || !f.metric || !f.period || !Number.isFinite(Number(f.value))) continue;
    (byMetric[f.metric] = byMetric[f.metric] || {})[f.period] = { value: Number(f.value), unit: f.unit || "" };
  }
  const fcfMetric = byMetric.free_cash_flow ? "free_cash_flow" : "fcf";
  const defs = [["Revenue", "total_revenue", "blue"], ["EBITDA", "ebitda", "violet"],
    ["Operating income", "operating_income", "amber"], ["Net income", "net_income", "pink"],
    ["Free cash flow", fcfMetric, "green"]];
  const rev = byMetric.total_revenue || {};
  let chosen = null;
  for (const period of Object.keys(rev).sort().reverse()) {
    const rows = defs.map(([label, metric, color]) => {
      const cell = (byMetric[metric] || {})[period];
      return cell && cell.unit === rev[period].unit
        ? { label, color, value: cell.value, unit: cell.unit } : null;
    }).filter(Boolean);
    if (rows.length >= 3 && rows[0].label === "Revenue") { chosen = { period, rows }; break; }
  }
  if (!chosen) { hide(); return; }
  const maxAbs = Math.max(...chosen.rows.map((r) => Math.abs(r.value)), 0);
  if (!maxAbs) { hide(); return; }
  const revenue = chosen.rows[0].value;
  const fmtVal = (r) => r.unit === "USD_B" ? fmtMoney(r.value * 1e9)
    : r.unit === "USD" ? fmtMoney(r.value)
    : `${round1(r.value)} ${r.unit || ""}`.trim();
  setHTML($("b-funnel"), chosen.rows.map((r) => {
    const width = Math.max(1.5, Math.abs(r.value) / maxAbs * 100);
    const share = revenue !== 0 ? ` · ${signedPct(r.value / revenue * 100, "%")} of revenue` : "";
    return `<div class="funnel-row"><span class="funnel-label">${esc(r.label)}</span>`
      + `<span class="funnel-track"><span class="funnel-bar${r.value < 0 ? " is-negative" : ""}" style="width:${width.toFixed(1)}%;background:${r.value < 0 ? cc("neg") : cc(r.color)}"></span></span>`
      + `<span class="funnel-value">${esc(fmtVal(r))}${esc(share)}</span></div>`;
  }).join(""));
  setText($("b-funnel-note"),
    `Scout filing facts for ${quarterLabel(chosen.period)}, same period and unit. `
    + `Bars scale to the largest line shown. Not a waterfall: EBITDA and free cash flow `
    + `overlap the other lines, so the bars do not sum. Lines not reported for this period are omitted, never estimated.`);
  show(sec, true);
  refreshJumpChips();
}
function updateGlance(quarterLabelText) {
  const tables = pivotFacts(lastScoutFacts);
  const rev = tables.find((t) => t.metric === "total_revenue");
  const latest = rev && rev.periods.length ? rev.periods[rev.periods.length - 1] : null;
  const latestCell = latest ? rev.cells[rev.periods.indexOf(latest)] : null;
  if ($("glance-quarter")) $("glance-quarter").textContent = quarterLabelText || (latest ? quarterLabel(latest) : "—");
  if ($("glance-revenue")) $("glance-revenue").textContent = latestCell && Number.isFinite(latestCell.value)
    // Batch 61: never show a raw unit ("0.3 USD_B"). Money in
    // USD_B renders through fmtMoney ($300M); shares stay in
    // billions; anything else keeps its value + unit.
    ? (latestCell.unit === "USD_B" ? fmtMoney(latestCell.value * 1e9)
      : latestCell.unit === "shares_B" ? `${round1(latestCell.value)}B shares`
      : `${round1(latestCell.value)} ${latestCell.unit || ""}`.trim()) : "—";
  const parsed = (lastAnalystClaims || []).map(parseClaim);
  const margin = parsed.find((p) => p.kind === "margin");
  if ($("glance-margin")) $("glance-margin").textContent = margin ? margin.value : "—";
  try { renderKeyStats(); } catch {}
  try { renderRevenueFunnel(); } catch {}
  const epsClaim = parsed.find((p) => /consensus/i.test(p.metric));
  if ($("glance-eps")) $("glance-eps").textContent = epsClaim ? `${epsClaim.value} (${epsClaim.detail})` : "—";
  countUpKpis($("glance-card"));
}
function updateAllCharts(quarterLabelText) {
  updateTrendChart(); updateGrowthChart(); updateEpsAndMarginCharts(); updateGlance(quarterLabelText);
  setChartsVisible();
}
function clearCharts() {
  ["trend", "growth", "eps", "margin", "vs", "long", "cashreturn", "growth-race"]
    .forEach((id) => { destroyChart(id); setChartEmpty(id, true); });
  show($("chart-long-read"), false);
  show($("growth-race-card"), false);
  lastScoutFacts = []; lastAnalystClaims = [];
  ["glance-quarter", "glance-revenue", "glance-margin", "glance-eps"].forEach((id) => { const el = $(id); if (el) el.textContent = "—"; });
  const ks = $("key-stats"); if (ks) { ks.hidden = true; ks.innerHTML = ""; }
  show($("sec-funnel"), false); setHTML($("b-funnel"), "");
  show($("chart-long-range"), false);
  longHistoryPayload = null;
  setChartsVisible();
}

// Progressive chart reveal: the rail holds one quiet note until
// data exists, then shows exactly the cards its data supports.
function setChartsVisible() {
  const rail = $("charts-rail");
  if (!rail) return;
  rail.classList.toggle("has-facts", (lastScoutFacts || []).length > 0);
  rail.classList.toggle("has-claims", (lastAnalystClaims || []).length > 0);
  refreshJumpChips();
}

const LOOP_ORDER = ["scout", "analyst", "critic", "writer", "conductor"];
const LOOP_LABEL = { scout: "Scout", analyst: "Analyst", critic: "Critic", writer: "Writer", conductor: "Conductor" };
const RAIL_CONNS = [
  ["scout", "analyst", "rail-conn-scout-analyst"],
  ["analyst", "critic", "rail-conn-analyst-critic"],
  ["critic", "writer", "rail-conn-critic-writer"],
];
// The rail is a straight line, not a loop: exactly one step is
// active, earlier steps are done, and a segment fills only when
// that handover really happened. "conductor" means the whole
// line is done (briefing assembled or pipeline stopped).
// Batch 72: the rail states, exactly one per step. `opts.failed`
// marks a step red (the run died there); `opts.paused` freezes a
// step (the stream broke mid-run — it is not running, so it must
// not pulse). Every call re-derives all four steps, so a stale
// failed/paused mark can never survive into a new run.
function setLoop(agent, statusText, opts = {}) {
  const activeIdx = agent ? LOOP_ORDER.indexOf(agent) : -1;
  const failed = opts.failed || null;
  const paused = opts.paused || null;
  document.querySelectorAll(".baton-step").forEach((step) => {
    const a = step.dataset.agent;
    const idx = LOOP_ORDER.indexOf(a);
    const isFailed = a === failed;
    const isPaused = a === paused;
    const isDone = !isFailed && !isPaused && activeIdx >= 0 && idx < activeIdx;
    const isActive = !isFailed && !isPaused && a === agent;
    step.classList.toggle("is-active", isActive);
    step.classList.toggle("is-done", isDone);
    step.classList.toggle("is-failed", isFailed);
    step.classList.toggle("is-paused", isPaused);
    const node = step.querySelector(".baton-node");
    if (node) node.textContent = isFailed ? "✕" : isDone ? "✓" : (node.dataset.letter || "");
  });
  RAIL_CONNS.forEach(([from, , id]) => {
    const el = $(id);
    if (el) el.classList.toggle("is-filled", activeIdx >= 0 && LOOP_ORDER.indexOf(from) < activeIdx);
  });
  const status = $("loop-status");
  if (status) status.textContent = statusText || (agent ? `${LOOP_LABEL[agent]} has the baton.` : "No run yet. Pick a company to start the pipeline.");
}

// Batch 72: the rail must never show a step as running or done
// after the run died. Mark the first unfinished leg red; earlier
// legs keep their done state, later legs stay waiting. When every
// leg is already done, the failure is past the rail — show the
// line complete instead of blaming a step.
function markRunFailed() {
  const failed = AGENT_ORDER.find((a) => { const el = card(a); return !el || el.dataset.state !== "done"; });
  if (!failed) { setLoop("conductor", "Run stopped after every step finished."); return; }
  setLoop(failed, `${LOOP_LABEL[failed]} failed — run stopped.`, { failed });
}

// One handover line sits between two ledger rows and is filled
// only when that handover really happened — never in advance.
function setHandoverLine(key, text) {
  const el = $(`handover-${key}`);
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
}

function tookText(durationMs) {
  return durationMs ? ` · took ${secs(durationMs)}` : "";
}
function addHandover(text) {
  const feed = $("handover-feed");
  if (!feed) return;
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const li = document.createElement("li");
  const t = document.createElement("time");
  t.textContent = time;
  li.append(t, document.createTextNode(` ${text}`));
  feed.prepend(li);
  while (feed.children.length > 8) feed.removeChild(feed.lastChild);
}
// ---- Structured story renderer ----
// The Writer's story mixes LLM prose with deterministic blocks
// ("What drove the quarter: a; b; c", the earnings-call block,
// "What to watch: ...") and a trailing "The verified record in
// full:" dump that duplicates the claims table. Rendering that
// as wall-of-text paragraphs buried the structure. storyBlocks
// parses it once; storyHtml renders it, cleanStoryText exports
// the same cleaned record as plain/markdown text. Nothing is
// reworded: blocks are split, never rewritten.
const STORY_BLOCKS = [
  { re: /^What drove the quarter\s*:\s*/i, title: "What drove the quarter", key: "drivers" },
  { re: /^On the earnings call, management highlighted\s*:\s*/i, title: "On the earnings call", key: "call" },
  { re: /^What to watch\s*:\s*/i, title: "What to watch", key: "watch" },
];
function storyNorm(t) {
  return String(t || "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}
// A3/A18: withheld-claims disclosure. The backend may disclose
// flagged claims in the story/verdict or as withheld_count; the
// disclosure is surfaced once as badge + banner (render), never
// repeated inside the story text itself.
function withheldInfo(b) {
  if (!b || typeof b !== "object") return null;
  const withheldList = Array.isArray(b.withheld) ? b.withheld
    : Array.isArray(b.withheld_claims) ? b.withheld_claims : [];
  const direct = [b.withheld_count, b.withheldCount,
    b.critic && b.critic.withheld_count, b.critic && b.critic.withheldCount]
    .find((v) => Number.isFinite(Number(v)) && Number(v) > 0);
  const texts = [b.disclosure, b.critic_disclosure, b.withheld_disclosure,
    b.verdict, b.story].filter((t) => typeof t === "string");
  let count = direct != null ? Number(direct) : null;
  let disclosed = count != null;
  for (const t of texts) {
    const m = t.match(/(\d+)\s+(?:flagged\s+)?claims?\s+(?:were\s+|was\s+)?withheld/i)
      || t.match(/withheld\s+(\d+)\s+(?:flagged\s+)?claims?/i);
    if (m) { count = Number(m[1]); disclosed = true; break; }
    if (/flagged claims? (?:were )?withheld|claims? withheld|verified subset/i.test(t)) disclosed = true;
  }
  if (withheldList.length) { disclosed = true; if (count == null) count = withheldList.length; }
  return disclosed ? { count, items: withheldList } : null;
}
function stripWithheldDisclosure(text) {
  return String(text || "").split(/\n\n+/).map((para) => {
    // Drop whole disclosure paragraphs; strip disclosure
    // sentences embedded in otherwise-real prose.
    const sentences = para.split(/(?<=[.!?])\s+/);
    const kept = sentences.filter((sent) =>
      !/flagged claims? (?:were )?withheld|claims? (?:were )?withheld|verified subset|withheld (?:by|after) the Critic|Critic (?:flagged|withheld)|withheld_count\s*[:=]|Withheld after Critic review/i.test(sent));
    return kept.join(" ").trim();
  }).filter(Boolean).join("\n\n");
}
function storyBlocks(text, b) {
  text = stripWithheldDisclosure(text);
  const paras = String(text || "").split(/\n\n+/).map((x) => x.trim()).filter(Boolean);
  const blocks = [];
  paras.forEach((para, i) => {
    if (/^The verified record in full\s*:/i.test(para)) return;
    if (i === 0 && b && b.verdict && storyNorm(para) === storyNorm(b.verdict)) return;
    const lines = para.split(/\n/).map((x) => x.trim()).filter(Boolean);
    const listLines = lines.filter((l) => /^[-*•]\s+/.test(l));
    if (listLines.length && (listLines.length === lines.length || lines.length - listLines.length <= 2)) {
      // "- item" list under a heading line (or bare list).
      const nonList = lines.filter((l) => !/^[-*•]\s+/.test(l));
      const headingLine = nonList.length ? nonList[0].replace(/^#{1,6}\s+/, "").replace(/:\s*$/, "").trim() : "";
      const head = STORY_BLOCKS.find((h) => h.re.test(headingLine + ":") || h.title.toLowerCase() === headingLine.toLowerCase());
      const prose = nonList.slice(headingLine ? 1 : 0);
      if (prose.length) blocks.push({ type: "para", text: prose.join(" ") });
      blocks.push({ type: "list", key: head ? head.key : "list",
        title: head ? head.title : (headingLine || "Highlights"),
        items: listLines.map((l) => l.replace(/^[-*•]\s+/, "").trim()).filter(Boolean) });
      return;
    }
    const head = STORY_BLOCKS.find((h) => h.re.test(para));
    if (head) {
      const rest = para.replace(head.re, "").trim();
      const items = rest.split(/;\s+(?=[A-Z])/).map((x) => x.trim().replace(/;$/, "")).filter(Boolean);
      if (items.length) { blocks.push({ type: "list", key: head.key, title: head.title, items }); return; }
    }
    blocks.push({ type: "para", text: para });
  });
  return blocks;
}
function storyInlineHtml(text) {
  const cleaned = String(text || "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "");
  return esc(cleaned)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\*\*/g, "");
}
function storyHtml(text, b) {
  const blocks = storyBlocks(text, b);
  if (!blocks.length) {
    return `<p class="story-empty">No story was returned for this briefing — the verified claims are the record.</p>`;
  }
  return blocks.map((block, bi) => {
    if (block.type === "list") {
      const caption = block.key === "call"
        ? `<p class="story-caption">Management commentary — not verified results</p>` : "";
      return `<h4 class="story-head">${esc(block.title)}</h4>${caption}`
        + `<ul class="story-list">${block.items.map((it) => `<li>${storyInlineHtml(it)}</li>`).join("")}</ul>`;
    }
    const headingOnly = block.text.trim().match(/^#{1,6}\s+(.+)$/);
    if (headingOnly && !block.text.includes("\n")) {
      return `<h4 class="story-head">${storyInlineHtml(headingOnly[1].trim())}</h4>`;
    }
    const lead = block.text.match(/^\*\*([^*]{2,80})\*\*:?\s*([\s\S]*)$/);
    const lede = bi === 0 ? " story-lede" : "";
    if (lead && (/:$/.test(lead[1].trim()) || !lead[2].trim())) {
      const rest = lead[2].trim();
      const head = `<h4 class="story-head">${storyInlineHtml(lead[1].trim().replace(/:$/, ""))}</h4>`;
      if (!rest) return head;
      return head + `<p class="story-para${lede}">${storyInlineHtml(rest)}</p>`;
    }
    if (lead) {
      return `<p class="story-para${lede}"><strong class="story-lead-in">${storyInlineHtml(lead[1].trim())}</strong> ${storyInlineHtml(lead[2].trim())}</p>`;
    }
    return `<p class="story-para${lede}">${storyInlineHtml(block.text)}</p>`;
  }).join("");
}
// The same cleaned story as text (markdown export / sample):
// verified-record dump and verdict repeat removed, semicolon
// blocks as headed bullet lists, call attribution kept.
function cleanStoryText(text, b) {
  return storyBlocks(stripWithheldDisclosure(text), b).map((block) => {
    if (block.type === "list") {
      const caption = block.key === "call" ? "\nManagement commentary — not verified results." : "";
      return `### ${block.title}${caption}\n` + block.items.map((it) => `- ${it}`).join("\n");
    }
    return block.text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/^#{1,6}\s+/gm, "");
  }).join("\n\n");
}
// Humanize a raw model id ("@cf/meta/llama-3.1-8b-instruct",
// "llama-3.3-70b-versatile") for the byline; the raw id stays
// available as the element title where it is rendered.
function humanizeModel(model) {
  let raw = String(model || "").trim();
  if (!raw) return "";
  // Strip parentheticals (failure notes ride there: "(LLM failed: 429)").
  raw = raw.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  if (/deterministic/i.test(raw)) return "Deterministic summary (no AI model)";
  // Strip raw failure strings trailing a model id.
  raw = raw.replace(/[:\-–—]\s*(failed|failure|error|unavailable|timeout|timed out|exception|no module|fallback).*$/i, "").trim();
  if (/^(failed|failure|error|unavailable|timeout|exception|no module|fallback)\b/i.test(raw)) {
    return "Deterministic summary (no AI model)";
  }
  if (!raw) return "Deterministic summary (no AI model)";
  const last = raw.split("/").pop().trim();
  return last.replace(/[-_]+/g, " ").split(" ").filter(Boolean).map((w) => {
    if (/^(gpt|llm|ai|api)$/i.test(w)) return w.toUpperCase();
    if (/^\d+(\.\d+)?b$/i.test(w)) return w.toUpperCase();
    if (/^\d/.test(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(" ");
}
// Pull-stats tiles above the story: the takeaways selection
// (biggest YoY move, margin, EPS vs consensus) resolved back to
// b.table rows ONLY — never KPIs, never invented. Absent values
// are omitted, not dashed.
function renderStoryStats(b) {
  const el = $("b-story-stats");
  if (!el) return 0;
  // B2: story pull-stats duplicated the takeaways verbatim.
  el.innerHTML = ""; show(el, false); return 0;
  const wanted = new Set(takeawaysFor(b));
  const tiles = [];
  const seenMetrics = new Set();
  for (const row of (b.table || [])) {
    const claimText = String(row.claim ?? row.text ?? "");
    if (!wanted.has(claimText)) continue;
    const parsed = parseClaim({ text: claimText, value: row.value });
    if (parsed.valueNum === null || parsed.value === "—") continue;
    if (seenMetrics.has(parsed.metric)) continue;
    seenMetrics.add(parsed.metric);
    tiles.push({ metric: parsed.metric, value: parsed.value + (parsed.arrow || "") });
    if (tiles.length >= 4) break;
  }
  // Direct children of #b-story-stats (its grid), each a dl tile.
  el.innerHTML = tiles.map((t) =>
    `<dl class="story-stat"><dt><small>${esc(t.metric)}</small></dt>`
    + `<dd><strong class="story-num">${esc(t.value)}</strong></dd></dl>`).join("");
  show(el, tiles.length > 0);
  return tiles.length;
}

// ---- Agent cards ----

const AGENT_ORDER = ["scout", "analyst", "critic", "writer"];
// Real Critic attempts from THIS run's stream, for the
// verification log. A cache restore has no stream, so it must
// hide the log rather than show a previous run's attempts.
let criticAttempts = [];
let criticLogTicker = "";
let hideCriticLogOnRender = false;
function renderCriticLog(b) {
  const sec = $("sec-critic-log");
  const body = $("b-critic-log-body");
  if (!sec || !body) return;
  if (hideCriticLogOnRender || !criticAttempts.length || criticLogTicker !== b.ticker) {
    hideCriticLogOnRender = false;
    criticAttempts = [];
    body.innerHTML = "";
    show(sec, false);
    return;
  }
  body.innerHTML = criticAttempts.map((a) => {
    const issues = a.issues.length
      ? `${a.issues.length} issue${a.issues.length === 1 ? "" : "s"}${issueListHtml(a.issues)}`
      : "No issues";
    return `<tr><td>Attempt ${esc(String(a.attempt ?? "—"))}</td><td>${issues}</td>`
      + `<td><span class="critic-pass-pill">${esc(a.verdict || "—")}</span></td></tr>`;
  }).join("");
  const pill = $("critic-log-status");
  if (pill) pill.textContent = criticAttempts[criticAttempts.length - 1].verdict || "—";
  show(sec, true);
}
let runStartedAt = 0;
let elapsedTimer = null;
let analystRuns = 0;
// A17: snapshot of the original Analyst set, so a terminal
// Critic FAIL can restore it (refused-stamped) and subset copy
// only appears while a repair re-check is actually running.
let originalClaimCount = 0;
let originalAnalystClaims = [];
let subsetRepairActive = false;
let workingAgent = null;

function card(agent) { return $(`card-${agent}`); }

function setStatus(agent, state, timeText) {
  const el = card(agent);
  if (!el) return;
  el.dataset.state = state;
  const pill = el.querySelector("[data-status]");
  if (pill) pill.textContent = state === "done" ? "Done"
    : state === "working" ? "Working"
    : state === "failed" ? "Failed"
    : state === "revising" ? "Re-checking"
    : state === "queued" ? "Queued"
    : state === "gate" ? "Stopped by check"
    : state === "skipped" ? "Skipped"
    : state === "paused" ? "Paused"
    : "Waiting";
  const t = el.querySelector("[data-time]");
  if (t) t.textContent = timeText || "";
  syncFocusSteps();
}

function setBody(agent, html) {
  const el = card(agent);
  const body = el && el.querySelector("[data-body]");
  if (body) body.innerHTML = html;
}

// A10: provisional labelling — Analyst claims/charts show before
// the Critic passes; stamp them until PASS/render, refuse-stamp
// on terminal FAIL (claims stay visible).
function setProvisionalBanners(text) {
  const analystEl = card("analyst") && card("analyst").querySelector("[data-body]");
  const rail = $("charts-rail");
  [analystEl, rail].forEach((host) => {
    if (!host) return;
    let banner = host.querySelector(":scope > .provisional-banner");
    if (!text) { if (banner) banner.remove(); return; }
    if (!banner) {
      banner = document.createElement("p");
      banner.className = "provisional-banner";
      banner.setAttribute("role", "status");
      host.prepend(banner);
    }
    banner.textContent = text;
  });
}
function resetCards() {
  AGENT_ORDER.forEach((a) => {
    setStatus(a, "queued", "");
    const waiting = {
      scout: "Queued — runs first.",
      analyst: "Queued — runs after Scout.",
      critic: "Queued — runs after Analyst.",
      writer: "Queued — runs after Critic passes.",
    }[a];
    setBody(a, `<p class="agent-waiting">${waiting}</p>`);
  });
  analystRuns = 0;
  originalClaimCount = 0;
  originalAnalystClaims = [];
  subsetRepairActive = false;
  workingAgent = null;
  setProvisionalBanners(null);
  partialBriefingActive = false;
  try { resetWriterSteps(); } catch {}
  criticAttempts = [];
  criticLogTicker = "";
  const feed = $("handover-feed");
  if (feed) feed.innerHTML = "";
  document.querySelectorAll(".handover-line").forEach((el) => { el.hidden = true; el.textContent = ""; });
  setConductorState("idle");
  const retry = $("error-retry");
  if (retry) retry.hidden = true;
  setLoop(null, "Starting the pipeline.");
  try { const rail = $("charts-rail"); if (rail) rail.classList.remove("is-dimmed"); document.body.classList.remove("run-stopped"); } catch {}
  clearCharts();
}

// Batch 72: the conductor strip is the one live status line.
// `state` drives the dot and the strip's left border: running
// (amber, pulsing), done (green), alert (red dot, amber border —
// the established "stopped, not a crash" accent), idle (muted).
// Omitting state leaves the current state alone, so call sites
// that only carry text keep working.
function setConductorState(state) {
  const strip = $("conductor-strip");
  const dot = $("conductor-dot");
  if (strip) {
    strip.classList.toggle("is-running", state === "running");
    strip.classList.toggle("is-done", state === "done");
    strip.classList.toggle("is-alert", state === "alert");
  }
  if (dot) {
    dot.classList.toggle("is-running", state === "running");
    dot.classList.toggle("is-done", state === "done");
    dot.classList.toggle("is-alert", state === "alert");
  }
}

function setConductor(text, detail, state) {
  $("conductor-status").textContent = text;
  setText($("focus-status"), detail ? `${text} — ${detail}` : text);
  if (detail !== undefined) $("conductor-detail").textContent = detail;
  if (state) setConductorState(state);
}

function startElapsed() {
  stopElapsed();
  runStartedAt = Date.now();
  $("conductor-time").textContent = "0.0s";
  setText($("focus-time"), "0.0s");
  elapsedTimer = setInterval(() => {
    const t = `${((Date.now() - runStartedAt) / 1000).toFixed(1)}s`;
    $("conductor-time").textContent = t;
    setText($("focus-time"), t);
  }, 500);
}

function stopElapsed(finalText) {
  if (elapsedTimer) clearInterval(elapsedTimer);
  elapsedTimer = null;
  if (finalText !== undefined) { $("conductor-time").textContent = finalText; setText($("focus-time"), finalText); }
}

function issueText(issue) {
  if (typeof issue === "string") return issue;
  if (issue && typeof issue === "object") {
    return issue.issue || issue.message || issue.detail || JSON.stringify(issue);
  }
  return String(issue ?? "");
}
// A19: plain-language Critic issue: one readable sentence with
// rounded numbers and a Blocked/Note severity; the raw check
// text stays available in a collapsed details block.
function humanizeIssue(issue) {
  const raw = issueText(issue);
  const sevRaw = String((issue && typeof issue === "object" && (issue.severity || issue.level)) || "");
  const severity = /warn|note|minor|info|rounding/i.test(sevRaw)
    || (/rounding|minor|note:/i.test(raw) && !/mismatch|does not|failed|invalid|missing|unsupported/i.test(raw))
    ? "Note" : "Blocked";
  let plain = raw
    .replace(/^\s*(FAIL|ERROR|BLOCKED|WARNING|NOTE)\s*[:\-]\s*/i, "")
    .replace(/\b([a-z]+)_([a-z_]+)\b/g, (m, a, b2) => `${a} ${b2.replace(/_/g, " ")}`)
    .replace(/-?\d+\.\d{3,}/g, (m) => String(Math.round(Number(m) * 100) / 100))
    .replace(/\s+/g, " ").trim();
  plain = plain.charAt(0).toUpperCase() + plain.slice(1);
  if (plain && !/[.!?]$/.test(plain)) plain += ".";
  return { severity, plain: plain || raw, raw };
}
function issueListHtml(issues) {
  return `<ul class="list issue-list">${(issues || []).map((i) => {
    const h = humanizeIssue(i);
    const rawBlock = h.raw && h.raw !== h.plain
      ? `<details class="issue-raw"><summary>Raw check</summary><code>${esc(h.raw)}</code></details>` : "";
    return `<li><span class="issue-severity issue-${h.severity.toLowerCase()}">${h.severity}</span> ${esc(h.plain)}${rawBlock}</li>`;
  }).join("")}</ul>`;
}

// Batch 72: one place that turns a stream event into the plain-words
// status line. Pure (no DOM) so the harness can assert it directly;
// onStreamEvent and runStream call it instead of duplicating text.
// The status always names what is happening RIGHT NOW, from the
// event actually received — never a guessed stage. `rail.agent` is
// the step the rail highlights; `rail.failed` / `rail.paused` mark
// it red / frozen instead. `ctx` carries run context the event
// alone does not have (elapsed seconds, the working agent).
const WRITER_STEP_LABELS = { story: "Story", kpi: "Company KPIs", fineprint: "Fine print", fine_print: "Fine print" };
const WRITER_STEP_BUDGETS = { story: 45, kpi: 40, fineprint: 30 };
function writerStepKey(step) {
  const k = String(step || "").toLowerCase().replace(/[\s-]+/g, "_");
  return k === "fine_print" ? "fineprint" : k;
}
function writerStepLabel(step) {
  const k = writerStepKey(step);
  return WRITER_STEP_LABELS[k] || (String(step || "working").replace(/_/g, " ").slice(0, 60) || "working");
}
// Writer checklist state (story/kpi/fineprint rows in writer card).
var writerSteps = {};
var partialBriefingActive = false;
function resetWriterSteps() { writerSteps = {}; paintWriterChecklist(); }
function paintWriterChecklist() {
  try {
    const body = card("writer") && card("writer").querySelector("[data-body]");
    if (!body) return;
    let host = body.querySelector(".writer-checklist");
    const keys = ["story", "kpi", "fineprint"];
    if (!keys.some((k) => writerSteps[k])) { if (host) host.remove(); return; }
    if (!host) { host = document.createElement("div"); host.className = "writer-checklist"; body.appendChild(host); }
    host.innerHTML = keys.map((k) => {
      const st = writerSteps[k] || { state: "queued" };
      const budget = WRITER_STEP_BUDGETS[k];
      const elapsed = st.startedAt && st.state === "working"
        ? Math.max(0, Math.round((Date.now() - st.startedAt) / 1000)) : null;
      const bits = [`budget ~${budget}s`];
      if (elapsed != null) bits.push(`${elapsed}s elapsed`);
      if (st.duration_ms) bits.push(`took ${secs(st.duration_ms)}`);
      if (st.note) bits.push(st.note);
      return `<div class="writer-step-row" data-state="${esc(st.state)}" data-step="${k}"><span>${esc(WRITER_STEP_LABELS[k])}</span><span>${esc(st.state)}</span><span class="meta">${esc(bits.join(" · "))}</span></div>`;
    }).join("");
  } catch {}
}
function noteWriterStep(ev) {
  const k = writerStepKey(ev && (ev.step || ev.phase));
  if (!WRITER_STEP_LABELS[k]) return;
  const raw = String((ev && (ev.state || ev.status)) || "working").toLowerCase();
  const state = /fail|error/.test(raw) ? "failed"
    : /timeout|timed/.test(raw) ? "timeout"
    : /skip/.test(raw) ? "skipped"
    : /done|complete|pass|ok/.test(raw) ? "done" : "working";
  const prev = writerSteps[k] || {};
  writerSteps[k] = { ...prev, state,
    startedAt: state === "working" && !prev.startedAt ? Date.now() : prev.startedAt,
    duration_ms: ev.duration_ms || prev.duration_ms || null,
    note: ev.note || ev.detail_note || prev.note || "" };
  // A later step starting implies earlier unfinished steps ended:
  // mark them done only if they were working (never invent fail).
  const order = ["story", "kpi", "fineprint"];
  order.slice(0, order.indexOf(k)).forEach((earlier) => {
    if (writerSteps[earlier] && writerSteps[earlier].state === "working")
      writerSteps[earlier] = { ...writerSteps[earlier], state: "done" };
  });
  paintWriterChecklist();
}
function runStatusForEvent(name, ev = {}, ctx = {}) {
  const issues = ev.issue_list || [];
  switch (name) {
    case "run_started":
      // No new information beyond "the server accepted the run":
      // the text set on click stays; only the dot starts pulsing.
      return { status: null, detail: null, state: "running", rail: null };
    case "scout_started":
      return { status: "Fetching the earnings filing from SEC EDGAR…", detail: "Step 1 of 4 · Next: Analyst · Whole run usually 1–5 min", state: "running", rail: { agent: "scout" } };
    case "scout_done": {
      const facts = ev.fact_list || [];
      return { status: "Checking the numbers…", detail: `Step 2 of 4 · ${facts.length} facts from the filing · Next: Critic`, state: "running", rail: { agent: "analyst" } };
    }
    case "analyst_done": {
      const claims = ev.claim_list || [];
      return { status: "Re-checking every claim…", detail: `Step 3 of 4 · ${claims.length} claims to verify · Next: Writer`, state: "running", rail: { agent: "critic" } };
    }
    case "critic_attempt":
      if (ev.verdict === "PASS") {
        return { status: "Writing the story…", detail: "Step 4 of 4 · Next: briefing", state: "running", rail: { agent: "writer" } };
      }
      if (Number(ev.attempt) >= 2) {
        return { status: "Critic flagged claims on the final check", detail: `Critic found ${issues.length} issue${issues.length === 1 ? "" : "s"} · Attempt ${ev.attempt} · No briefing will be published from this set`, state: "running", rail: { agent: "critic" } };
      }
      return { status: "Critic flagged claims — re-checking the verified subset…", detail: `Critic found ${issues.length} issue${issues.length === 1 ? "" : "s"} · Attempt ${ev.attempt} · Flagged claims withheld; re-checking the verified subset`, state: "running", rail: { agent: "analyst" } };
    case "writer_step": {
      const label = writerStepLabel(ev.step || ev.phase);
      const state = String(ev.state || ev.status || "working");
      return { status: "Writing the story…", detail: `Step 4 of 4 · ${label} ${state}${ev.duration_ms ? ` (${secs(ev.duration_ms)})` : ""}`, state: "running", rail: { agent: "writer" } };
    }
    case "briefing_update":
      return { status: "Verified claims published — story & KPIs still writing", detail: "Partial briefing: verified subset is on screen; final assembly still running", state: "running", rail: { agent: "writer" } };
    case "writer_done":
      return { status: "Assembling the briefing…", detail: "Step 4 of 4 · Almost done", state: "running", rail: { agent: "conductor" } };
    case "briefing":
      return { status: "Done — briefing ready", detail: `Ready in ${ctx.total || "?"}s · 4 of 4 steps`, state: "done", rail: { agent: "conductor" } };
    case "error":
      if (ev.verdict === "FAIL") {
        return { status: "Stopped by check — Critic refused to publish", detail: "The gate worked, not a crash · No briefing published", state: "alert", rail: { agent: "critic", failed: "critic" } };
      }
      if (ev.status === "UPSTREAM_ERROR" || /UPSTREAM_ERROR/.test(ev.error || "")) {
        return { status: "Stopped — the SEC rate-limited the request", detail: "The company's data is fine · Try again in a minute", state: "alert", rail: null };
      }
      return { status: "Pipeline stopped with an error", detail: "The server reported this run failed", state: "alert", rail: null };
    case "connection_lost":
      return { status: "Connection lost — live stream stopped", detail: "Run frozen at its last checkpoint · Resume continues from there", state: "alert", rail: ctx.workingAgent ? { agent: ctx.workingAgent, paused: ctx.workingAgent } : { agent: "conductor" } };
    case "stream_ended":
      return { status: "Connection lost — live stream ended early", detail: "Run frozen at its last checkpoint · Resume continues from there", state: "alert", rail: ctx.workingAgent ? { agent: ctx.workingAgent, paused: ctx.workingAgent } : { agent: "conductor" } };
    default:
      return { status: null, detail: null, state: null, rail: null };
  }
}

function onStreamEvent(ev, ticker) {
  const name = ev.event;
  // Batch 31: the run's id, carried by the first event. The
  // retry button after a break resumes this run instead of
  // restarting it; a fresh run's run_started overwrites it.
  if (name === "run_started") {
    lastRunId = ev.run_id || "";
    try {
      sessionStorage.setItem("el:run", JSON.stringify({
        ticker: ticker || currentTicker, quarter: currentQuarter,
        runId: lastRunId, startedAt: Date.now(),
      }));
    } catch {}
    // Batch 72: the server accepted the run — the dot starts
    // pulsing now. The text set on click stays (it already says
    // Starting / Resuming).
    setConductorState("running");
    return;
  }
  if (name === "scout_started") {
    const s = runStatusForEvent("scout_started", ev);
    setConductor(s.status, s.detail, s.state);
    setStatus("scout", "working", "");
    workingAgent = "scout";
    setBody("scout", '<p class="agent-working">Working — fetching the earnings filing from SEC EDGAR…</p>');
    setLoop(s.rail.agent, "Scout has the baton — fetching filings.");
    addHandover("Conductor → Scout: fetch filings");
    return;
  }
  if (name === "scout_done") {
    const facts = ev.fact_list || [];
    lastScoutFacts = facts;
    currentQuarterLabel = ev.quarter_label || "";
    updateTrendChart();
    const publishers = [...new Set(facts.map((f) => (f.source && f.source.publisher) || "").filter(Boolean))];
    setBody("scout",
      `<p class="agent-filing">${esc(ev.company_name || ticker)} — ${esc(ev.quarter_label || "")} — `
      + `${esc(ev.status || "")} · Transcript: ${esc(ev.transcript_status || "unknown")}</p>`
      + pivotTablesHtml(facts)
      + (publishers.length ? `<p class="metric-footnote">Sources: ${esc(publishers.join(", "))}.</p>` : ""));
    setStatus("scout", "done", ev.duration_ms ? `took ${secs(ev.duration_ms)}` : "");
    const s = runStatusForEvent("scout_done", ev);
    setConductor(s.status, s.detail, s.state);
    setStatus("analyst", "working", "");
    workingAgent = "analyst";
    setBody("analyst", '<p class="agent-working">Working — checking the numbers against the filing…</p>');
    setLoop(s.rail.agent, `Scout handed over ${facts.length} facts.`);
    setHandoverLine("scout-analyst", `Scout → Analyst · ${facts.length} facts${tookText(ev.duration_ms)}`);
    addHandover(`Scout → Analyst: ${facts.length} facts`);
    return;
  }
  if (name === "analyst_done") {
    analystRuns += 1;
    const claims = ev.claim_list || [];
    lastAnalystClaims = claims;
    if (analystRuns === 1) {
      originalClaimCount = claims.length;
      originalAnalystClaims = claims;
    }
    const note = analystRuns > 1 && subsetRepairActive
      ? `<p class="agent-note">Verified subset after the Critic flagged claims — ${Math.max(0, originalClaimCount - claims.length)} of ${originalClaimCount} original claims withheld.</p>` : "";
    const analystEl = card("analyst") && card("analyst").querySelector("[data-body]");
    renderAnalyst("analyst", claims, analystEl, note, lastScoutFacts, { ticker: currentTicker, quarter: currentQuarterLabel });
    updateAllCharts();
    setProvisionalBanners("Provisional — Critic has not passed these yet");
    setStatus("analyst", "done", ev.duration_ms ? `took ${secs(ev.duration_ms)}` : "");
    const s = runStatusForEvent("analyst_done", ev);
    setConductor(s.status, s.detail, s.state);
    setStatus("critic", "working", "");
    workingAgent = "critic";
    setBody("critic", '<p class="agent-working">Working — re-checking every claim…</p>');
    setLoop(s.rail.agent, `Analyst handed over ${claims.length} claims.`);
    setHandoverLine("analyst-critic", `Analyst → Critic · ${claims.length} claims${tookText(ev.duration_ms)}`);
    addHandover(`Analyst → Critic: ${claims.length} claims`);
    return;
  }
  if (name === "critic_attempt") {
    const issues = ev.issue_list || [];
    criticAttempts.push({ attempt: ev.attempt, verdict: ev.verdict,
      issues: issues.map(issueText), duration_ms: ev.duration_ms });
    criticLogTicker = ticker || currentTicker;
    const s = runStatusForEvent("critic_attempt", ev);
    if (ev.verdict === "PASS") {
      subsetRepairActive = false;
      const body = issues.length
        ? issueListHtml(issues)
        : `<p class="agent-pass">No issues — every claim re-checked and approved.</p>`;
      setBody("critic", body);
      setProvisionalBanners(null);
      setStatus("critic", "done", ev.duration_ms ? `took ${secs(ev.duration_ms)}` : "");
      setConductor(s.status, s.detail, s.state);
      setStatus("writer", "working", "");
      workingAgent = "writer";
      setBody("writer", '<p class="agent-working">Working — writing the story…</p>');
      try { paintWriterChecklist(); } catch {}
      setLoop(s.rail.agent, "Critic passed — Writer has the baton.");
      setHandoverLine("critic-writer", `Critic → Writer · PASS${tookText(ev.duration_ms)}`);
      addHandover("Critic → Writer: PASS");
    } else {
      subsetRepairActive = Number(ev.attempt) < 2;
      setBody("critic",
        `<p class="agent-fail">Attempt ${ev.attempt} — FAIL. Critic flagged claims${subsetRepairActive ? "; flagged claims are withheld while the verified subset is re-checked" : " on the final check — this set will not be published"}.</p>`
        + issueListHtml(issues));
      setStatus("critic", "revising", "");
      if (subsetRepairActive) {
        setStatus("analyst", "working", "");
        workingAgent = "analyst";
        setBody("analyst", '<p class="agent-working">Working — withholding flagged claims and re-checking the verified subset…</p>');
      } else {
        workingAgent = "critic";
      }
      // Batch 72: the conductor previously kept saying "Critic —
      // re-checking" while flagged claims were withheld. The
      // status line now follows the re-check step.
      setConductor(s.status, s.detail, s.state);
      setLoop(s.rail.agent, subsetRepairActive
        ? "Critic flagged claims — withholding them and re-checking the verified subset."
        : "Critic flagged claims on the final check — nothing will be published.");
      setHandoverLine("analyst-critic", subsetRepairActive
        ? `Critic → Analyst · FAIL, flagged claims withheld (attempt ${ev.attempt})`
        : `Critic → Conductor · final FAIL (attempt ${ev.attempt})`);
      addHandover(subsetRepairActive
        ? "Critic → Analyst: FAIL, flagged claims withheld"
        : "Critic → Conductor: final FAIL");
    }
    return;
  }
  if (name === "writer_step") {
    // Tolerant: older backends never emit this. It only moves the
    // conductor detail and resets the stall watchdog.
    noteRunActivity();
    try { noteWriterStep(ev); } catch {}
    const s = runStatusForEvent("writer_step", ev);
    setConductor(s.status, s.detail, s.state);
    const writerCard = card("writer");
    if (!writerCard || writerCard.dataset.state !== "done") setStatus("writer", "working", "");
    workingAgent = "writer";
    setLoop(s.rail.agent, s.detail);
    return;
  }
  if (name === "briefing_update") {
    noteRunActivity();
    const update = (ev && (ev.briefing || (ev.update && ev.update.briefing))) || null;
    if (update && update.ticker
        && String(update.ticker).toUpperCase() === String(ticker || currentTicker || "").toUpperCase()) {
      // Idempotent render guard: the same update re-sent (replay /
      // resume) must not re-render and steal scroll/focus.
      let fingerprint = "";
      try {
        fingerprint = [update.ticker, update.quarter_label || "", update.trace_id || "",
          String(update.story || "").length, (update.table || []).length,
          (update.kpis || []).length, (update.fine_print || []).length,
          String(update.verdict || "")].join("|");
      } catch {}
      if (fingerprint && fingerprint !== lastBriefingUpdateKey) {
        lastBriefingUpdateKey = fingerprint;
        partialBriefingActive = true;
        try { render(update); } catch { /* final briefing event still renders */ }
        try { if (window.__elPartialRender) window.__elPartialRender(update); } catch {}
        collapseRunDetails(true);
      }
    }
    const s = runStatusForEvent("briefing_update", ev);
    setConductor(s.status, s.detail, s.state);
    return;
  }
  if (name === "writer_done") {
    const blocks = storyBlocks(ev.story || "");
    const firstPara = blocks.find((x) => x.type === "para");
    const preview = firstPara
      ? `<div class="story"><p class="story-para">${storyInlineHtml(firstPara.text)}</p></div>`
        + `<p class="meta">Full story below once the briefing is rendered.</p>`
      : `<p class="meta">No story text returned — see the verdict and verified claims below once the briefing is rendered.</p>`;
    setBody("writer",
      `<p class="agent-note">Story preview</p>` + preview
      + `<p class="meta" title="${esc(ev.story_model || "")}">Story written via: ${esc(humanizeModel(ev.story_model) || "—")}${/failed|failure|fallback|unavailable|timeout/i.test(String(ev.story_model || "")) ? " — AI summary failed checks; deterministic summary shown" : ""}</p>`);
    try { paintWriterChecklist(); } catch {}
    setStatus("writer", "done", ev.duration_ms ? `took ${secs(ev.duration_ms)}` : "");
    const s = runStatusForEvent("writer_done", ev);
    setConductor(s.status, s.detail, s.state);
    workingAgent = null;
    setLoop(s.rail.agent, "Writer handed the story back to the Conductor.");
    setHandoverLine("writer-conductor", `Writer → Conductor · story ready${tookText(ev.duration_ms)}`);
    addHandover("Writer → Conductor: story ready");
  }
}

// ---- Live log ----

let logLines = [];
let running = false;

function addLog(text) {
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  logLines.push(`${time} ${text}`);
  const li = document.createElement("li");
  const t = document.createElement("time");
  t.textContent = time;
  li.append(t, document.createTextNode(` ${text}`));
  $("log-list").append(li);
  $("log-now").textContent = `Now: ${text}`;
}

// Terminal Critic refusal (attempt 2 FAIL): the Critic takes
// the gate state (amber — a check stopped the run, not a crash),
// the Writer is marked skipped (it never ran), the Analyst keeps
// its done state (it did the work; its claims were refused), and
// the banner says plainly that nothing was published.
// Plain-language error copy. The main text never carries raw
// codes, URLs, or upstream messages; the raw text goes only in
// a collapsed Technical details block (setErrorTechnicalDetails).
function humanizeError(ticker, message, status) {
  const raw = String(message || "");
  const name = ticker || "this company";
  if (status === "UPSTREAM_ERROR" || /UPSTREAM_ERROR|\b429\b|rate.?limit/i.test(raw)) {
    return { kind: "upstream", raw,
      text: `Could not build a briefing for ${name} right now. The SEC data service is rate-limiting requests \u2014 the company's data is fine, the request just needs a short wait. Try again shortly.` };
  }
  if (/NOT_REPORTED_YET/.test(raw)) {
    return { kind: "not_reported", raw,
      text: `No briefing for ${name} yet: the company has not reported the quarter requested. Try the latest reported quarter, or check back after it reports.` };
  }
  if (/Critic|\bFAIL\b/.test(raw)) {
    return { kind: "critic", raw,
      text: `No briefing was published for ${name}: the Critic found problems in the numbers and refused to approve them. That refusal is the gate working, not a crash. Try another company, or try this one again later.` };
  }
  if (/Failed to fetch|network|Live log (stopped|ended)|connection/i.test(raw)) {
    return { kind: "network", raw,
      text: `The connection dropped while building the ${name} briefing, so it did not finish. Check your connection and run it again \u2014 a resumed run continues from the last finished step.` };
  }
  return { kind: "generic", raw,
    text: `Could not build a briefing for ${name}. Something went wrong on our side \u2014 try again in a minute, or try another company.` };
}
function setErrorTechnicalDetails(raw) {
  const err = $("error");
  if (!err) return;
  let details = $("error-technical");
  if (!raw) { if (details) details.remove(); return; }
  if (!details) {
    details = document.createElement("details");
    details.id = "error-technical";
    details.innerHTML = "<summary>Technical details</summary><pre></pre>";
    err.appendChild(details);
  }
  const pre = details.querySelector("pre");
  if (pre) pre.textContent = raw;
}
// Compare-note errors: plain text plus collapsed raw details,
// appended as DOM (innerHTML would split the <p> around <details>
// and orphan it outside the note's hidden state).
function setCompareNote(note, text, raw) {
  if (!note) return;
  note.textContent = text;
  if (raw && raw !== text) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Technical details";
    const pre = document.createElement("pre");
    pre.textContent = raw;
    details.append(summary, pre);
    note.appendChild(details);
  }
  show(note, true);
}
// Upstream rate limits need a wait, not hammering: disable the
// retry for 20s with a visible countdown, then re-enable it.
function startRetryCooldown(seconds = 20) {
  const retry = $("error-retry");
  if (!retry) return;
  if (retryCooldownTimer) clearInterval(retryCooldownTimer);
  let left = seconds;
  retry.disabled = true;
  retry.textContent = `Try again in ${left}s`;
  retryCooldownTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(retryCooldownTimer);
      retryCooldownTimer = null;
      retry.disabled = false;
      setRetryLabel();
    } else {
      retry.textContent = `Try again in ${left}s`;
    }
  }, 1000);
}

function showCriticFail(ticker, issues) {
  // Snapshot before any restore/clearCharts overwrites them.
  const factCount = (lastScoutFacts || []).length;
  const claimCount = originalClaimCount || (lastAnalystClaims || []).length;
  subsetRepairActive = false;
  clearStoredRun();
  setBody("critic",
    `<p class="agent-fail">Final attempt — FAIL. No briefing published.</p>`
    + (issues.length
      ? issueListHtml(issues)
      : ""));
  setStatus("critic", "gate", "");
  setStatus("analyst", "done", "");
  // A17: restore the original Analyst set under a refused stamp
  // (the subset/repair copy must not survive a terminal FAIL).
  if (originalAnalystClaims.length) {
    const analystEl = card("analyst") && card("analyst").querySelector("[data-body]");
    renderAnalyst("analyst", originalAnalystClaims, analystEl,
      `<p class="agent-note refused-stamp">Refused by Critic — not published. Original Analyst set: ${claimCount} claim${claimCount === 1 ? "" : "s"}.</p>`,
      lastScoutFacts, { ticker: currentTicker, quarter: currentQuarterLabel });
    lastAnalystClaims = originalAnalystClaims;
  }
  setProvisionalBanners("Refused by Critic — not published");
  setStatus("writer", "skipped", "");
  workingAgent = null;
  // Batch 72: the Critic step goes red on the rail (it was left
  // pulsing as "active" after the run died) and the status line
  // carries the refusal in plain words.
  const s = runStatusForEvent("error", { verdict: "FAIL" });
  setConductor(s.status, s.detail, s.state);
  markRunFailed();
  setHandoverLine("critic-writer", "Critic → Writer · blocked — gate refused to publish");
  addHandover("Critic → Conductor: FAIL, briefing stopped");
  $("error-msg").textContent = `Scout found ${factCount} filing fact${factCount === 1 ? "" : "s"}; `
    + `Analyst computed ${claimCount} claim${claimCount === 1 ? "" : "s"}; `
    + `Critic withheld the set${issues.length ? " for the reasons below" : ""}. `
    + `Nothing published for ${ticker} — that refusal is the gate working, not a crash. `
    + `Try another company, or run this one again anyway.`;
  renderErrorExtras(ticker, issues, $("error-msg").textContent);
  clearRetryCooldown();
  closePopover(false);
  setErrorTechnicalDetails("");
  const retry = $("error-retry");
  if (retry) retry.hidden = true; // a verdict would just reproduce itself
  show($("error"), true);
  // Same restore rule as showBriefingError: keep the last good
  // saved briefing under the error; with none, clear charts and
  // chrome so no unlabelled partial/refused numbers stay up.
  let restored = false;
  try {
    const cached = readBriefingCache(ticker, currentQuarter, { expire: false });
    if (cached && cached.briefing) {
      hideCriticLogOnRender = true;
      lastScoutFacts = cached.facts || [];
      render(cached.briefing);
      showCacheBanner(ticker, cached, currentQuarter);
      restored = true;
    }
  } catch { /* restore is best-effort; the refusal already shows */ }
  if (!restored) { clearCharts(); clearBriefingChrome(); hideCacheBanner(); }
  setRunFailed(!restored);
  document.title = `${ticker} briefing failed | Earnings Ledger`;
  revealError();
}

function revealError() {
  const err = $("error");
  if (!err) return;
  setText($("focus-status"), "Briefing failed — see the error below");
  err.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
  err.focus({ preventScroll: true });
}
function showBriefingError(ticker, message, opts = {}) {
  clearStoredRun();
  const human = humanizeError(ticker, message, opts.status);
  const isUpstream = human.kind === "upstream";
  clearRetryCooldown();
  closePopover(false);
  $("error-msg").textContent = human.text;
  renderErrorExtras(ticker, [], human.text);
  setErrorTechnicalDetails(human.raw && human.raw !== human.text ? human.raw : "");
  // Retry only when re-running could change the outcome: a broken
  // connection or an upstream rate limit, not a server verdict (FAIL / NOT_REPORTED_YET
  // would just reproduce itself).
  const retry = $("error-retry");
  if (retry) {
    retry.hidden = !(opts.retry || isUpstream);
    retry.setAttribute("aria-label", `Run ${ticker} briefing again`);
    setRetryLabel(); // visible text follows lastRunId: Resume run vs Run again
  }
  show($("error"), true);
  // Batch 61: a failed run must not leave a blank page when a
  // saved briefing exists — restore it under the error, with its
  // banner, so the user keeps the last good copy (Nov 12, 2026:
  // a failed MSFT refresh left the page empty because the cache
  // had already been deleted; the cache now survives a failure).
  let restored = false;
  try {
    const cached = readBriefingCache(ticker, currentQuarter, { expire: false });
    if (cached && cached.briefing) {
      hideCriticLogOnRender = true;
      lastScoutFacts = cached.facts || [];
      render(cached.briefing);
      showCacheBanner(ticker, cached, currentQuarter);
      restored = true;
    }
  } catch { /* restore is best-effort; the error itself already shows */ }
  if (!restored) {
    // No saved copy: clear charts/chrome and any stale cache
    // banner so no unlabelled partial numbers stay on screen.
    clearCharts();
    clearBriefingChrome();
    hideCacheBanner();
  }
  setRunFailed(!restored);
  document.title = `${ticker} briefing failed | Earnings Ledger`;
  if (isUpstream && retry && !retry.hidden) startRetryCooldown(20);
  revealError();
}

// Returns true when the stream spoke (briefing rendered or an
// error event shown) and false when it failed before any event,
// which is the only case that falls back to POST. onError, when
// given (Feature 17 same-quarter compare), receives the server
// verdict instead of the standalone error UI, so the comparison
// can show that side's error.
// Run cancellation + stall watchdog. One AbortController per
// live run, passed to the stream and POST fetches. The reason
// distinguishes a user cancel from the 6-minute hard stop, so
// the message never blames the connection for either.
let runAbort = null;
let runAbortReason = null; // "user" | "timeout" | null
let watchdogTimer = null;
let lastRunActivityAt = 0;
let stallNoted = false;
let lastBriefingUpdateKey = "";
let priorConductor = null;
function wireRunCancel() {
  const btn = $("run-cancel");
  if (!btn || btn.dataset.wired) return;
  btn.dataset.wired = "1";
  btn.addEventListener("click", () => {
    if (runAbort && !runAbort.signal.aborted) {
      runAbortReason = "user";
      runAbort.abort();
    }
  });
}
function setRunCancelVisible(on) {
  wireRunCancel();
  const btn = $("run-cancel");
  if (btn) { btn.hidden = !on; btn.disabled = !on; }
}
function startWatchdog() {
  stopWatchdog();
  lastRunActivityAt = Date.now();
  stallNoted = false;
  watchdogTimer = setInterval(() => {
    if (!running || !runAbort || runAbort.signal.aborted) return;
    const now = Date.now();
    if (runStartedAt && now - runStartedAt > 6 * 60 * 1000) {
      runAbortReason = "timeout";
      runAbort.abort();
      return;
    }
    if (!stallNoted && now - lastRunActivityAt > 45 * 1000) {
      stallNoted = true;
      const statusEl = $("conductor-status"), detailEl = $("conductor-detail");
      priorConductor = { status: statusEl ? statusEl.textContent : "", detail: detailEl ? detailEl.textContent : "" };
      setConductor(`${priorConductor.status ? priorConductor.status + " · " : ""}Still working — no update for 45 seconds`,
        `${priorConductor.detail ? priorConductor.detail + " · " : ""}The pipeline can be quiet between steps · Cancel run is available if you do not want to wait`, "running");
    }
  }, 5000);
}
function stopWatchdog() {
  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = null;
}
function noteRunActivity() {
  lastRunActivityAt = Date.now();
  if (stallNoted && priorConductor) {
    setConductor(priorConductor.status, priorConductor.detail, "running");
  }
  stallNoted = false;
  priorConductor = null;
}
function isRunAborted(e) {
  return !!runAbortReason || (e && e.name === "AbortError");
}
// Distinct end state for cancel/timeout: never the connection-
// lost copy, never a resume offer for a run the user stopped.
function showRunAborted(ticker, onError) {
  clearStoredRun();
  stopElapsed();
  const timeout = runAbortReason === "timeout";
  const text = timeout
    ? `Stopped the ${ticker} run after 6 minutes with no finished briefing. Nothing was published — try again, or try another company.`
    : `You cancelled the ${ticker} run. Nothing was published — run it again whenever you are ready.`;
  setConductor(timeout ? "Stopped — run took over 6 minutes" : "Run cancelled",
    "No briefing was published", "alert");
  try {
    setProvisionalBanners(timeout
      ? "Provisional — run timed out; nothing here was published"
      : "Provisional — run cancelled; nothing here was published");
    const rail = $("charts-rail"); if (rail) { rail.classList.add("is-dimmed"); rail.setAttribute("aria-label", "Charts from the stopped run — provisional, not published"); }
    document.body.classList.add("run-stopped");
  } catch {}
  if (workingAgent) setStatus(workingAgent, "paused", "");
  workingAgent = null;
  if (onError) { onError(text); return; }
  showBriefingError(ticker, text, { retry: true });
  // showBriefingError humanizes; restore the exact cancel copy.
  $("error-msg").textContent = text;
  if (lastFailureReport) lastFailureReport.message = text;
  setErrorTechnicalDetails("");
  document.title = `${ticker} briefing ${timeout ? "stopped" : "cancelled"} | Earnings Ledger`;
}

async function runStream(ticker, quarter = "", onBriefing = null, resumeRunId = "", onError = null) {
  const q = quarter ? `&quarter=${encodeURIComponent(quarter)}` : "";
  const r = resumeRunId ? `&resume_run_id=${encodeURIComponent(resumeRunId)}` : "";
  let resp;
  try {
    resp = await fetch(`${ORCHESTRATOR_URL}/tasks/stream?ticker=${encodeURIComponent(ticker)}${q}${r}`,
      runAbort ? { signal: runAbort.signal } : undefined);
  } catch (e) {
    if (isRunAborted(e)) { showRunAborted(ticker, onError); return true; }
    return false;
  }
  if (!resp.ok || !resp.body) return false;
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawEvent = false;
  let sawBytes = false;
  const cancelReader = async () => { try { await reader.cancel(); } catch {} };
  // Returns a terminal result object, or null to keep reading.
  const handleBlock = async (block) => {
    const dataLines = [];
    for (const line of String(block).split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith(":")) noteRunActivity(); // heartbeat comment
    }
    if (!dataLines.length) return null;
    let ev;
    try { ev = JSON.parse(dataLines.join("\n")); }
    catch { noteRunActivity(); return null; } // malformed frame: skip, never kill the run
    if (!ev || typeof ev !== "object") return null;
    sawEvent = true;
    noteRunActivity();
    if (ev.event === "briefing") {
      partialBriefingActive = false;
      try { render(ev.briefing); } catch (e) { const err = new Error("Could not display the briefing: " + (e && e.message ? e.message : String(e))); err.isDisplayError = true; throw err; }
      saveBriefingCache(ev.briefing, quarter);
      renderRecentBriefings();
      if (onBriefing) onBriefing(ev.briefing);
      const total = ((Date.now() - runStartedAt) / 1000).toFixed(1);
      stopElapsed(`Done in ${total}s`);
      setCheckedLine(total);
      const st = runStatusForEvent("briefing", ev, { total });
      setConductor(st.status, st.detail, st.state);
      setLoop(st.rail.agent, `Briefing complete in ${total}s.`);
      setHandoverLine("writer-conductor", `Writer → Conductor · briefing complete in ${total}s`);
      addHandover("Conductor: briefing complete");
      await cancelReader();
      return { value: true };
    }
    if (ev.event === "error") {
      stopElapsed();
      if (ev.code === "unknown_run" && resumeRunId) {
        lastRunId = "";
        await cancelReader();
        return { value: await runStream(ticker, quarter, onBriefing, "", onError) };
      }
      await cancelReader();
      if (onError) {
        const msg = ev.verdict === "FAIL"
          ? `Critic check failed — no briefing was published for this quarter${ev.issues && ev.issues.length ? ` (${ev.issues.length} issue${ev.issues.length === 1 ? "" : "s"})` : ""}.`
          : (ev.error || "Stream failed");
        onError(msg);
        return { value: true };
      }
      if (ev.verdict === "FAIL") {
        showCriticFail(ticker, ev.issues || []);
      } else {
        AGENT_ORDER.forEach((a) => {
          const el = card(a);
          if (el && el.dataset.state !== "done") setStatus(a, "failed", "");
        });
        const st = runStatusForEvent("error", ev, { workingAgent });
        setConductor(st.status, st.detail, st.state);
        markRunFailed();
        workingAgent = null;
        showBriefingError(ticker, ev.error || "Stream failed", { status: ev.status });
      }
      return { value: true };
    }
    onStreamEvent(ev, ticker);
    const text = LOG_TEXT[ev.event];
    if (text) addLog(text(ev));
    return null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) { sawBytes = true; noteRunActivity(); }
      buffer += decoder.decode(value, { stream: true });
      let m;
      while ((m = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const block = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        const term = await handleBlock(block);
        if (term) return term.value;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const term = await handleBlock(buffer);
      buffer = "";
      if (term) return term.value;
    }
  } catch (e) {
    if (isRunAborted(e)) { showRunAborted(ticker, onError); return true; }
    // A display failure is not a lost connection: render() threw
    // while drawing a briefing that fully arrived (hotfix Nov 4,
    // 2026 — the missing-section throw). Show the real error and
    // do not offer a resume, which would only reproduce it.
    if (e && e.isDisplayError) {
      stopElapsed();
      // Batch 72: the briefing arrived but could not be drawn —
      // say so on the status line instead of leaving the last
      // running step pulsing. The rail stays frozen at its last
      // real state; no resume is offered, it would reproduce it.
      setConductor("Could not display the briefing", e.message, "alert");
      if (onError) { onError(e.message); return true; }
      showBriefingError(ticker, e.message, { retry: false });
      return true;
    }
    // Stream broke mid-run: this is a lost connection, NOT a job
    // failure. Batch 31: the run itself is dead (the server
    // cancels its pipeline task on disconnect), but its
    // checkpoint survives — the ledger stays frozen and the
    // button resumes from the last finished stage instead of
    // restarting. No duplicate POST and no automatic retry: the
    // resume is the user's explicit choice.
    if (sawEvent || sawBytes) {
      stopElapsed();
      // Frozen, not failed: the working step pauses (its dot stops
      // pulsing, because only [data-state="working"] animates).
      if (workingAgent) setStatus(workingAgent, "paused", "");
      // Batch 72: the rail freezes with it — the working step
      // shows paused, not running — and the status line says the
      // run is frozen, not dead.
      const s = runStatusForEvent("connection_lost", {}, { workingAgent });
      setConductor(s.status, s.detail, s.state);
      if (s.rail.paused) setLoop(s.rail.agent, "Run frozen — resume continues from the last finished step.", { paused: s.rail.paused });
      else setLoop(s.rail.agent, "Run frozen — resume continues from the last finished step.");
      setRetryLabel();
      showBriefingError(ticker, `Live log stopped mid-run: ${e.message}`, { retry: true });
      return true;
    }
    return false;
  }
  // Stream ended without a briefing or an error event: if it
  // spoke at all (even heartbeat bytes only — a run is going
  // server-side), that is the outcome; otherwise fall back.
  if (sawEvent || sawBytes) {
    stopElapsed();
    if (workingAgent) setStatus(workingAgent, "paused", "");
    const s = runStatusForEvent("stream_ended", {}, { workingAgent });
    setConductor(s.status, s.detail, s.state);
    if (s.rail.paused) setLoop(s.rail.agent, "Run frozen — resume continues from the last finished step.", { paused: s.rail.paused });
    else setLoop(s.rail.agent, "Run frozen — resume continues from the last finished step.");
    setRetryLabel();
    showBriefingError(ticker, "Live log ended before the briefing arrived", { retry: true });
    return true;
  }
  return false;
}

async function runPost(ticker, quarter = "", onBriefing = null) {
  const payload = { ticker };
  if (quarter) payload.quarter = quarter;
  const resp = await fetch(`${ORCHESTRATOR_URL}/tasks/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    ...(runAbort ? { signal: runAbort.signal } : {}),
  });
  const body = await resp.json();
  if (!resp.ok || body.state !== "completed") {
    throw new Error(body.error || body.result || `Request failed (HTTP ${resp.status})`);
  }
  partialBriefingActive = false;
  render(body.result);
  const total = ((Date.now() - runStartedAt) / 1000).toFixed(1);
  setCheckedLine(total);
  // Batch 72: the POST path previously left the status line on
  // "final briefing only" with a running dot after the briefing
  // arrived. Say it is done — but do not touch the rail: no
  // step-by-step view happened here, so no step may claim Done.
  const s = runStatusForEvent("briefing", {}, { total });
  setConductor(s.status, s.detail, s.state);
  saveBriefingCache(body.result, quarter);
  renderRecentBriefings();
  if (onBriefing) onBriefing(body.result);
}

// The ticker box is gone (Nov 2, 2026): the company search is
// the only search. The briefing's ticker lives here, set by the
// suggestion click that starts the run.
let currentTicker = "";
let currentQuarter = "";
let currentQuarterLabel = "";

// Batch 31: the in-flight (or just-broken) stream's run id,
// set by its run_started event. The retry button after a break
// resumes this run; a fresh run clears it first, so a later
// break never resumes a stale run.
let lastRunId = "";
function setRetryLabel() {
  const retry = $("error-retry");
  if (retry) retry.textContent = lastRunId ? "Resume run" : "Run again";
}

// Repeat-briefing cache: a completed briefing (plus the Scout
// facts its charts need) is saved per ticker in localStorage.
// A repeat run renders it instantly with a banner naming the
// saved time and quarter — never silently stale — and Refresh
// deletes the entry and re-runs the live pipeline.
const CACHE_SCHEMA = 2;
function canonicalQuarterKey(quarter) {
  const q = String(quarter || "").trim().replace(/\s+/g, " ");
  const m = /^Q([1-4])\s+(\d{4})$/i.exec(q);
  if (m) return `Q${m[1]} ${m[2]}`;
  const e = /^quarter ended\s+(\d{4}-\d{2}-\d{2})$/i.exec(q);
  if (e) return `quarter ended ${e[1]}`;
  return q || "LATEST";
}
function cacheKey(ticker, quarter) { return `ame_briefing_${String(ticker || "").trim().toUpperCase()}_${canonicalQuarterKey(quarter)}`; }
function legacyCacheKey(ticker) { return `ame_briefing_${ticker}`; }
let lastCacheExpiredTicker = "";
const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_LATEST_MAX_AGE_MS = 6 * 60 * 60 * 1000; // a new quarter can land any day
function cacheEntryExpired(savedAt, quarter) {
  const t = Number(savedAt);
  const maxAge = quarter ? CACHE_MAX_AGE_MS : CACHE_LATEST_MAX_AGE_MS;
  return !Number.isFinite(t) || t > Date.now() + 5 * 60 * 1000 || Date.now() - t > maxAge;
}
function readBriefingCache(ticker, quarter, opts = {}) {
  try {
    // One-time migration: entries saved before quarters existed
    // live under the legacy key; a latest-quarter read falls back
    // to them, and the next save writes the new key.
    let key = cacheKey(ticker, quarter);
    let raw = localStorage.getItem(key);
    if (!raw && !quarter) { key = legacyCacheKey(ticker); raw = localStorage.getItem(key); }
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (!entry || !entry.briefing || !entry.savedAt) return null;
    if (entry.schema != null && entry.schema !== CACHE_SCHEMA) {
      try { localStorage.removeItem(key); } catch {}
      return null;
    }
    // >30d (or future-dated = corrupt) entries expire on read —
    // except on the failed-refresh restore path (opts.expire
    // === false), where the saved copy is the only good one.
    if (opts.expire !== false && cacheEntryExpired(entry.savedAt, quarter)) {
      try { localStorage.removeItem(key); } catch { /* best-effort */ }
      lastCacheExpiredTicker = String(ticker || "").toUpperCase();
      return null;
    }
    // A mismatched entry under this key (corrupt write, ticker
    // rename) must never render as this company: drop it.
    if (quarter && /^Q[1-4] \d{4}$/.test(quarter) && /^Q[1-4] \d{4}$/.test(entry.briefing.quarter_label || "")
        && entry.briefing.quarter_label !== quarter) {
      try { localStorage.removeItem(key); } catch { /* best-effort */ }
      return null;
    }
    if (String(entry.briefing.ticker || "").toUpperCase() !== String(ticker || "").toUpperCase()) {
      try { localStorage.removeItem(key); } catch { /* best-effort */ }
      return null;
    }
    return entry;
  } catch { return null; }
}
function saveBriefingCache(briefing, quarter) {
  if (!briefing || partialBriefingActive || briefing.partial) return; // never cache a partial
  // Batch 58: a new save must refresh a visible banner for the
  // same ticker+quarter — the Nov 5 UI pass caught the banner
  // still showing the old saved time (6:12:44 AM) after a fresh
  // run saved. A hidden banner stays hidden; a banner for a
  // different ticker or quarter is untouched.
  const savedAt = Date.now();
  try {
    const payload = JSON.stringify({
      schema: CACHE_SCHEMA, briefing, facts: lastScoutFacts || [], savedAt,
    });
    try {
      localStorage.setItem(cacheKey(briefing.ticker, quarter), payload);
    } catch (quotaErr) {
      // Quota: evict oldest saved briefings one at a time, retrying.
      const olds = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith("ame_briefing_") || k === cacheKey(briefing.ticker, quarter)) continue;
        let saved = 0;
        try { saved = Number(JSON.parse(localStorage.getItem(k)).savedAt) || 0; } catch {}
        olds.push({ k, saved });
      }
      olds.sort((a, b) => a.saved - b.saved);
      let stored = false;
      for (const o of olds) {
        try { localStorage.removeItem(o.k); } catch {}
        try { localStorage.setItem(cacheKey(briefing.ticker, quarter), payload); stored = true; break; } catch {}
      }
      if (!stored) throw quotaErr;
    }
    // Sibling quarters survive a save (comparing quarters needs
    // them cached); instead cap the whole store at the newest
    // 12 briefings so localStorage cannot grow without bound.
    // The cleanup lives in the SAME try: if the save itself
    // throws (a full store), the old copies must survive.
    const entries = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("ame_briefing_")) continue;
      let saved = 0;
      try { saved = Number(JSON.parse(localStorage.getItem(k)).savedAt) || 0; } catch { saved = 0; }
      entries.push({ k, saved });
    }
    entries.sort((a, b) => b.saved - a.saved);
    entries.slice(12).forEach((e) => localStorage.removeItem(e.k));
  } catch { /* cache is best-effort; a full store never breaks a run */ }
  try {
    const b = $("cache-banner");
    if (b && !b.hidden && b.dataset && b.dataset.ticker === briefing.ticker
        && (b.dataset.quarter || "") === (quarter || "")) {
      showCacheBanner(briefing.ticker, { briefing, savedAt }, quarter);
    }
  } catch { /* banner refresh is best-effort, like the cache */ }
}
function hideCacheBanner() {
  const b = $("cache-banner");
  if (b) show(b, false);
}
function relativeAge(savedAt) {
  const mins = Math.max(0, Math.round((Date.now() - savedAt) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
function showCacheBanner(ticker, cached, quarter) {
  let banner = $("cache-banner");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "cache-banner";
    banner.className = "cache-banner";
    $("briefing").parentNode.insertBefore(banner, $("briefing"));
  }
  const when = new Date(cached.savedAt).toLocaleString();
  const label = cached.briefing.quarter_label || "";
  // Batch 58: stamp the banner with its ticker+quarter so a
  // later save can tell whether it is the banner to refresh.
  banner.dataset.ticker = ticker;
  banner.dataset.quarter = quarter || "";
  banner.setAttribute("role", "status");
  const stale = Date.now() - cached.savedAt > 7 * 24 * 60 * 60 * 1000;
  banner.classList.toggle("cache-stale", stale);
  const maxAge = quarter ? CACHE_MAX_AGE_MS : CACHE_LATEST_MAX_AGE_MS;
  const expiresInMs = Math.max(0, cached.savedAt + maxAge - Date.now());
  const expiresIn = expiresInMs >= 86400000 ? `${Math.round(expiresInMs / 86400000)} day(s)`
    : expiresInMs >= 3600000 ? `${Math.round(expiresInMs / 3600000)} hour(s)`
    : `${Math.max(1, Math.round(expiresInMs / 60000))} minute(s)`;
  const qEnd = cached.briefing.quarter_end || "";
  banner.innerHTML = `Showing a saved ${esc(ticker)} briefing from ${esc(relativeAge(cached.savedAt))} (${esc(when)}) for ${esc(label)}${qEnd ? ` (quarter ended ${esc(qEnd)})` : ""}. Saved copy expires in ${esc(expiresIn)}. `
    + (stale ? `<strong>This saved copy is over a week old — figures may be out of date.</strong> ` : "")
    + `<button type="button" class="btn-secondary" id="cache-refresh">Refresh for latest data</button>`;
  banner.querySelector("#cache-refresh").addEventListener("click", () => {
    // Batch 61: refresh must NOT delete the saved briefing first.
    // The old handler cleared every key for the ticker, then ran
    // live — so a failed refresh (SEC 429, Nov 12, 2026) destroyed
    // the only good copy. Now the run is forced live (skipping the
    // cache read) and the stale keys are cleared only by a
    // SUCCESSFUL save (saveBriefingCache). A failed refresh leaves
    // the saved copy intact, and showBriefingError restores it.
    hideCacheBanner();
    getBriefing(ticker, quarter, null, "", null, true);
    const ft = $("focus-title");
    if (ft) ft.focus({ preventScroll: true });
  });
  show(banner, true);
}

function setQuarterButtonsDisabled(disabled) {
  document.querySelectorAll("#quarter-picker button").forEach((b) => { b.disabled = disabled; });
}

async function getBriefing(ticker, quarter = "", onDone = null, resumeRunId = "", onError = null, force = false) {
  ticker = String(ticker || "").trim().toUpperCase();
  quarter = String(quarter || "").trim();
  if (!/^Q[1-4] \d{4}$/.test(quarter) && !/^quarter ended \d{4}-\d{2}-\d{2}$/.test(quarter)) quarter = "";
  if (!ticker) return;
  if (running) {
    // Never drop the action silently: say what is running and
    // that the new pick was not started (aria-live announces it).
    setText($("focus-status"), `${currentTicker || "A briefing"} is still running — wait for it to finish, then run ${ticker}.`);
    return;
  }
  sampleActive = false;
  try { elStopAudio(); } catch {}
  setRunFailed(false);
  clearErrorExtras();
  closePopover(false);
  clearRetryCooldown();
  const _ae = document.activeElement;
  const _fromChip = !_ae || _ae === document.body
    || (_ae.closest && _ae.closest(".chip, .quick-ticker-btn, .cal-entry, .wk-tile, .vol-row"));
  enterFocusMode(`${ticker} briefing`, "Starting — Scout is first");
  if (_fromChip) {
    const ft = $("focus-title");
    if (ft) { if (!ft.hasAttribute("tabindex")) ft.setAttribute("tabindex", "-1"); ft.focus({ preventScroll: true }); }
  }
  document.title = `${ticker} briefing running\u2026 | Earnings Ledger`;
  collapseRunDetails(true);
  // A fresh run clears any broken run's id (a resume keeps it,
  // so a second break resumes the same run again).
  if (!resumeRunId) lastRunId = "";
  // A new run replaces any comparison view; a compare run
  // rebuilds it through onDone after its briefing renders.
  show($("comparison"), false);
  show($("workspace-empty-state"), false);
  const oldBanner = $("sample-preview-banner"); if (oldBanner) oldBanner.remove();
  // Shareable link: the URL always names the briefing being run,
  // plus its quarter when it is not the latest.
  try {
    const url = new URL(location.href);
    url.searchParams.set("ticker", ticker);
    if (quarter) url.searchParams.set("quarter", quarter);
    else url.searchParams.delete("quarter");
    // A fresh run is not a sample or a comparison; compare flows
    // re-set their params in onDone once the pair is on screen.
    ["sample", "compare", "compare2", "compareQuarter"].forEach((k) => url.searchParams.delete(k));
    history.replaceState(null, "", url);
  } catch { /* URL sharing is best-effort */ }
  currentTicker = ticker;
  currentQuarter = quarter;
  // Repeat run: serve the saved briefing instantly, with its banner.
  // No pipeline, no agent cards, no log — the banner is the whole story.
  // A forced run (Refresh button) skips the cache and goes live.
  const cached = readBriefingCache(ticker, quarter);
  if (cached && !force) {
    hideCriticLogOnRender = true;
    lastScoutFacts = cached.facts || [];
    try { render(cached.briefing); } catch (e) { const msg = "Could not display the saved briefing: " + (e && e.message ? e.message : String(e)); if (onError) { onError(msg); return; } showBriefingError(ticker, msg); return; }
    show($("agents"), false);
    show($("log"), false);
    show($("error"), false);
    if (onDone) onDone(cached.briefing);
    else showCacheBanner(ticker, cached, quarter);
    consumePendingAutoCompare(ticker);
    consumePendingThirdCompare();
    return;
  }
  hideCacheBanner();
  clearBriefingChrome();
  runAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
  runAbortReason = null;
  running = true;
  setRunCancelVisible(true);
  startWatchdog();
  $("company-go").disabled = true;
  $("compare-search").disabled = true;
  // Focus-bar controls too: picking another ticker mid-run used
  // to clear the input and silently do nothing, and "New search"
  // hid the workspace while the run finished invisibly behind
  // the launcher. Disable both for the run; placeholder says why.
  const fs = $("focus-search");
  if (fs) { fs.disabled = true; fs.placeholder = "Run in progress — search unlocks when it finishes"; }
  const fb = $("focus-new-search");
  if (fb) fb.disabled = true;
  setQuarterButtonsDisabled(true);
  show($("briefing"), false);
  show($("error"), false);
  show($("agents"), true);
  show($("log"), true);
  resetCards();
  logLines = [];
  $("log-list").innerHTML = "";
  $("log-now").textContent = "Now: starting…";
  // Optimistic plan, rendered in the same tick as the click: the
  // full 4-step plan is visible before the first stream event
  // arrives, with an honest time range instead of a point estimate.
  // A resume replays the stored events into the same rail, so its
  // plan line says resuming, not starting.
  if (resumeRunId) {
    setConductor("Resuming run — replaying completed steps", "Finished stages replay instantly · Only the remaining stages run live", "running");
  } else if (lastCacheExpiredTicker === ticker) {
    lastCacheExpiredTicker = "";
    setConductor("Starting — Scout is first", "Saved copy was over 30 days old and expired — running live · Step 1 of 4 · Whole run usually 1–5 min", "running");
  } else {
    setConductor("Starting — Scout is first", "Step 1 of 4 · Next: Analyst · Whole run usually 1–5 min", "running");
  }
  startElapsed();
  try {
    let streamed;
    try {
      streamed = await runStream(ticker, quarter, onDone, resumeRunId, onError);
    } catch (e) {
      if (isRunAborted(e)) { showRunAborted(ticker, onError); streamed = true; }
      else streamed = false;
    }
    if (!streamed) {
      setConductor("Fetching the final briefing…", "Live stream did not speak — no step-by-step view for this run", "running");
      AGENT_ORDER.forEach((a) => {
        setStatus(a, "waiting", "");
        setBody(a, `<p class="agent-waiting">No step-by-step view — the live stream did not speak, so only the final briefing will appear.</p>`);
      });
      try {
        await runPost(ticker, quarter, onDone);
        stopElapsed();
      } catch (e) {
        stopElapsed();
        if (isRunAborted(e)) showRunAborted(ticker, onError);
        else if (onError) onError(e.message);
        else {
          // Batch 61: same leg rule as the stream error path —
          // no leg stays Waiting after a failed run.
          AGENT_ORDER.forEach((a) => {
            const el = card(a);
            if (el && el.dataset.state !== "done") setStatus(a, "failed", "");
          });
          workingAgent = null;
          // Batch 72: the status line and the rail say the run
          // failed, in the same plain words as the stream path.
          const s = runStatusForEvent("error", { error: e.message });
          setConductor(s.status, s.detail, s.state);
          markRunFailed();
          showBriefingError(ticker, e.message);
        }
      }
    }
  } finally {
    stopWatchdog();
    setRunCancelVisible(false);
    runAbort = null;
    runAbortReason = null;
    stopElapsed($("conductor-time").textContent || undefined);
    $("company-go").disabled = false;
    $("compare-search").disabled = false;
    const fs = $("focus-search");
    if (fs) { fs.disabled = false; fs.placeholder = "Run another ticker\u2026  ( / )"; }
    const fb = $("focus-new-search");
    if (fb) fb.disabled = false;
    setQuarterButtonsDisabled(false);
    running = false;
    // The base run just finished (stream or post path); the
    // running flag is down, so the compare run may start now.
    consumePendingAutoCompare(currentTicker);
    consumePendingThirdCompare();
  }
}

$("log-download").addEventListener("click", () => {
  if (!logLines.length) return;
  const blob = new Blob([logLines.join("\n") + "\n"], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `briefing-${currentTicker || "BRIEFING"}-log.txt`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
});

// "Resume run" / "Run again" after a lost connection (Batch 31).
// With a run id held, the click resumes that run from its last
// checkpoint; without one (the break hit before run_started),
// it is an explicit fresh run. Only ever shown for connection
// losses, never for a server verdict (FAIL / NOT_REPORTED_YET
// would just repeat).
// Failure actions: run again anyway (fresh run, never a resume
// of the refused set), company page link (href set per failure),
// and a copyable failure report.
const errorRunAnywayBtn = $("error-run-anyway");
if (errorRunAnywayBtn) errorRunAnywayBtn.addEventListener("click", () => {
  const t = currentTicker || (lastFailureReport && lastFailureReport.ticker) || "";
  if (running || !t) return;
  show($("error"), false);
  getBriefing(t, currentQuarter, null, "", null, true);
});
const errorCopyBtn = $("error-copy-report");
if (errorCopyBtn) errorCopyBtn.addEventListener("click", async () => {
  const status = $("error-copy-status");
  if (!lastFailureReport) { setText(status, "No failure report to copy."); return; }
  const r = lastFailureReport;
  const text = [`Earnings Ledger briefing failure — ${r.ticker || "unknown ticker"}`,
    r.message,
    ...(r.issues.length ? ["Critic issues:", ...r.issues.map((i) => `- ${i}`)] : []),
    ...(r.runRef ? [`Run reference: ${r.runRef}`] : []),
    `Page: ${location.href}`].filter(Boolean).join("\n");
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; }
  catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch { ok = false; }
  }
  setText(status, ok ? "Failure report copied." : "Copy failed in this browser.");
});
$("error-retry").addEventListener("click", () => {
  if (running || !currentTicker) return;
  show($("error"), false);
  // Batch 61: the retry is a live re-run, never a cache serve —
  // a failed refresh's retry must go live again, not return the
  // saved copy the refresh just failed to replace.
  getBriefing(currentTicker, currentQuarter, null, lastRunId, null, true);
});

let lastBriefing = null;
// Shareable comparison links (Batch 14): ?ticker=BASE&compare=SECOND
// runs the base briefing on load, then the compare flow once the
// base finishes. pendingAutoCompare is consumed exactly once, in
// the cache branch or in getBriefing's finally, and only when the
// briefing that just finished is the base — a failed base run
// never triggers a compare against a stale briefing.
let pendingAutoCompare = null;
let lastComparisonLink = "";
// Feature 18: a shared 3-way link's third company, run once the
// 2-way comparison is on screen (see startCompare's onDone).
let pendingThirdCompare = null;

// Consume a pending auto-compare after the base run finishes.
// finishedTicker is the ticker whose run just ended (cache or
// stream); the guard ties it to the base the link named.
function consumePendingAutoCompare(finishedTicker) {
  if (!pendingAutoCompare) return;
  const { second, base, compareQuarter } = pendingAutoCompare;
  pendingAutoCompare = null;
  if (lastBriefing && lastBriefing.ticker === base && finishedTicker === base) {
    if (compareQuarter) startSameQuarterCompare(compareQuarter);
    else {
      // Deep-link 3-way chain: hand the third to startCompare
      // explicitly, so a manual compare can clear a stale one.
      const third = typeof pendingThirdCompare === "string" ? pendingThirdCompare : null;
      pendingThirdCompare = null;
      startCompare(second, { third });
    }
  } else {
    pendingThirdCompare = null; // base failed: no chain to run
  }
}

// Deferred third company: startCompare's onDone fires while the
// second run still holds `running` (live path), so it only
// records {third, base, second} here; getBriefing consumes it
// after running=false (finally, or the cache branch).
function consumePendingThirdCompare() {
  if (!pendingThirdCompare || typeof pendingThirdCompare !== "object" || running) return;
  const { third, base, second } = pendingThirdCompare;
  pendingThirdCompare = null;
  const cur = lastComparison;
  if (cur && cur.briefings.length === 2
      && cur.briefings[0].ticker === base && cur.briefings[1].ticker === second) {
    startCompare3(third);
  }
}

// Markdown export of the finished briefing: the same record the
// article shows (verdict, claims with derivations, drivers,
// story as written, sources, trace), plus the footer disclaimer
// the page itself carries. Claim lines use the claim text, which
// already carries the rounded figure — never the raw float.
function briefingMarkdown(b) {
  const stripFacts = (d) => roundLongFloats(String(d || "").replace(/, from facts.*$/, ""));
  const lines = [];
  lines.push(`# ${b.ticker} — ${b.quarter_label} earnings briefing`, "");
  lines.push(`**Verdict:** ${b.verdict}`, "");
  const withheldMd = withheldInfo(b);
  if (withheldMd) lines.push(withheldMd.count != null
    ? `Critic approved with ${withheldMd.count} flagged claim${withheldMd.count === 1 ? "" : "s"} withheld — only the verified subset is shown.`
    : "Critic approved with flagged claims withheld — only the verified subset is shown.", "");
  lines.push("## Verified claims");
  (b.table || []).forEach((row) => {
    lines.push(`- ${row.claim}`);
    const d = stripFacts(row.derivation);
    if (d) lines.push(`  Derivation: ${d}`);
  });
  lines.push("");
  if ((b.drivers || []).length) {
    lines.push("## What drove the quarter");
    b.drivers.forEach((d) => lines.push(`- ${d}`));
    lines.push("");
  }
  if ((b.kpis || []).length) {
    lines.push("## Company metrics");
    b.kpis.forEach((k) => {
      const v = String(k.value ?? "");
      const shown = (k.unit && /^[\d.,+-]+$/.test(v)) ? v + (k.unit === "%" ? "%" : " " + k.unit) : v;
      lines.push(`- ${k.name || ""} — ${shown}${k.period ? ` (${k.period})` : ""}${k.kind === "outlook" ? " (Outlook)" : ""}`);
    });
    lines.push("From the company's earnings release (exhibit 99.1). Release-extracted, not Critic-verified." + (b.kpi_source_url ? ` Source: ${b.kpi_source_url}` : ""), "");
  }
  if ((b.fine_print || []).length) {
    lines.push("## Fine print — what's new in the filings");
    b.fine_print.forEach((it) => {
      lines.push(`- “${it.quote}” — ${it.why_it_matters} (${it.section})${it.source_url ? ` Source: ${it.source_url}` : ""}`);
    });
    lines.push("LLM-surfaced from this quarter's and last quarter's 10-Q filings and the earnings release. Not Critic-verified; quotes and numbers are verbatim from the filings.", "");
  }
  if (b.diagram && (b.diagram.edges || []).length) {
    lines.push("## How it makes money");
    const names = {};
    (b.diagram.nodes || []).forEach((n) => { names[n.id] = n.label; });
    b.diagram.edges.forEach((e) => {
      lines.push(`- ${names[e.from] || e.from} —${e.kind}→ ${names[e.to] || e.to}${e.label ? ` (${e.label})` : ""}`);
    });
    lines.push("Simplified model — illustrative, from the company's earnings release.", "");
  }
  if (b.market_reaction) {
    lines.push("## Market reaction", b.market_reaction, "");
  }
  const cleanedStory = b.story ? cleanStoryText(b.story, b) : "";
  if (cleanedStory) {
    lines.push("## Story", cleanedStory, "");
  }
  const isNote = (w) => /No module named|failed:/.test(w);
  const isTokenLine = (w) => /^\s*(withheld_count\s*[:=]|Withheld after Critic review)/i.test(String(w || ""));
  const watch = (b.guidance_and_watch || []).filter((w) => !isNote(w) && !isTokenLine(w));
  const notes = (b.guidance_and_watch || []).filter((w) => isNote(w) && !isTokenLine(w));
  if (watch.length) {
    lines.push("## Guidance and what to watch");
    watch.forEach((w) => lines.push(`- ${w}`));
    lines.push("");
  }
  if (notes.length) {
    lines.push("## Data notes");
    notes.forEach((w) => lines.push(`- ${w}`));
    lines.push("");
  }
  lines.push("---", `Story written via: ${humanizeModel(b.story_model) || "—"}`);
  (b.sources || []).forEach((s) => {
    lines.push(`Source: ${s.publisher || "Source"}${s.url ? ` (${s.url})` : ""}`);
  });
  lines.push(`Trace: ${b.trace_id || "—"}`);
  lines.push(`Exported ${new Date().toLocaleString()} from earningsbrief.pages.dev.`);
  lines.push("Educational demo, not investment advice. No buy, sell, or hold recommendation.");
  return lines.join("\n") + "\n";
}

$("briefing-download").addEventListener("click", () => {
  if (!lastBriefing) return;
  const b = lastBriefing;
  const quarter = String(b.quarter_label || "").replace(/[^A-Za-z0-9]+/g, "-");
  const blob = new Blob([briefingMarkdown(b)], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `Earnings-Ledger-${b.ticker}-${quarter}.md`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
});

// Quarter picker: the three calendar quarters before the briefing's
// own quarter, derived from its label (never guessed — an
// unparseable label hides the picker). When the briefing is for
// an older quarter, a Latest button leads back. Clicking a button
// runs that quarter through the same pipeline; the cache keeps
// quarters separate, so an older briefing never overwrites the
// latest one.
function prevQuarters(label, count) {
  const m = /^Q([1-4]) (\d{4})$/.exec(label || "");
  if (!m) return [];
  let q = Number(m[1]);
  let y = Number(m[2]);
  const out = [];
  for (let i = 0; i < count; i++) {
    q -= 1;
    if (q === 0) { q = 4; y -= 1; }
    out.push(`Q${q} ${y}`);
  }
  return out;
}

// Batch 20 — fiscal quarters: a fiscal label ("quarter ended
// 2026-07-26") has no computable predecessors — fiscal calendars
// are irregular (52/53-week years, Sunday/Saturday ends) — so its
// previous quarters come from the briefing's own Scout facts:
// real period ends, newest first, excluding the current quarter.
// The buttons show the short label ("Jul 2026") but carry the
// full fiscal label, which the backend now accepts.
// Only periods carrying a core-metric fact count as quarter ends:
// the fact list also holds cover-page as-of dates (shares
// outstanding as of 2026-08-21, 2026-05-15, ...), which are not
// quarters — they used to crowd real quarters (Jan 2026) out of
// the top-3 window and invent bogus options ("May 2026").
// (Batch 37, Nov 5, 2026.)
const PICKER_CORE_METRICS = new Set(["total_revenue", "operating_income", "net_income", "gaap_eps"]);
function prevFiscalQuarters(label, facts, count) {
  const m = /^quarter ended (\d{4}-\d{2}-\d{2})$/.exec(label || "");
  if (!m) return [];
  const current = m[1];
  const ends = [...new Set((facts || []).filter((f) => PICKER_CORE_METRICS.has(f.metric)).map((f) => f.period).filter((p) =>
    /^\d{4}-\d{2}-\d{2}$/.test(p || "")))].filter((p) => p < current).sort().reverse();
  return ends.slice(0, count).map((p) => `quarter ended ${p}`);
}

function renderQuarterPicker(label) {
  const wrap = $("quarter-picker");
  const btns = $("quarter-buttons");
  renderFiscalNote();
  if (!wrap || !btns) return;
  let prev = prevQuarters(label, 3);
  let fiscal = false;
  if (!prev.length) {
    prev = prevFiscalQuarters(label, lastScoutFacts, 3);
    fiscal = prev.length > 0;
  }
  if (!prev.length) { show(wrap, false); return; }
  let html = prev.map((l) =>
    `<button type="button" class="btn-secondary quarter-btn" data-q="${esc(l)}">${esc(fiscal ? shortQuarterLabel(l) : l)}</button>`).join("");
  if (currentQuarter) {
    html += `<button type="button" class="btn-secondary quarter-btn" data-q="">Latest quarter</button>`;
  }
  html = `<span class="tag tag-gray" aria-current="true">Viewing: ${esc(label || "latest quarter")}</span> ` + html;
  btns.innerHTML = html;
  btns.querySelectorAll(".quarter-btn").forEach((btn) => {
    btn.addEventListener("click", () => getBriefing(currentTicker, btn.dataset.q));
  });
  show(wrap, true);
}

// Feature 22: fiscal calendar note — which months this company's
// quarters end in, from the briefing's own Scout facts only (no
// new fetch). Months come from the last 8 distinct fact periods;
// fewer than 4 periods hides the note (too little evidence for a
// pattern). Irregular periods render as observed — the note never
// states a future quarter-end date and never "corrects" a 52/53
// week calendar.
const FISCAL_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fiscalNoteMonths(facts) {
  const periods = [...new Set((facts || []).map((f) => f.period).filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p || "")))].sort().reverse().slice(0, 8);
  if (periods.length < 4) return null;
  const months = [...new Set(periods.map((p) => Number(p.slice(5, 7))))].sort((a, b) => a - b);
  return months.map((m) => FISCAL_MONTH_NAMES[m - 1]);
}
function renderFiscalNote() {
  const note = $("fiscal-note");
  if (!note) return;
  const months = fiscalNoteMonths(lastScoutFacts);
  if (!months) { note.hidden = true; return; }
  setText(note, `Quarter ends in the latest facts fall in: ${months.join(", ")}.`);
  note.hidden = false;
}

// Peer comparison (Batch 8): pure helpers over briefing claim
// lists. Values shown are the backend's own claim values
// (parseClaim's rounded display value) — the frontend computes
// no numbers, it only aligns two briefings' claims by metric.
function claimParsedMap(claims) {
  const map = new Map();
  (claims || []).forEach((c) => {
    // Briefing table rows carry `claim`, not `text` (the Analysis
    // claim shape parseClaim was written for). Without this
    // fallback every row parses to a blank metric and the
    // comparison collapses to a single nameless row.
    const p = parseClaim({ ...c, text: c.text ?? c.claim ?? "" });
    if (!map.has(p.metric)) map.set(p.metric, p);
  });
  return map;
}
function claimValueMap(claims) {
  const map = new Map();
  for (const [metric, p] of claimParsedMap(claims)) {
    // Value plus its direction arrow: parseClaim's value drops the
    // "+" (the Analyst table shows direction via the arrow), but a
    // standalone comparison table needs the direction in the cell.
    map.set(metric, p.value + (p.arrow || ""));
  }
  return map;
}
// Delta for a 2-way row: only when both sides parsed to a number
// in the same unit (both % or both bare) and the same claim kind.
// Anything else is "—", never a cross-unit subtraction.
function compareDelta(parsed) {
  if (!parsed || parsed.length !== 2) return "—";
  const [a, b] = parsed;
  if (!a || !b || a.valueNum === null || b.valueNum === null) return "—";
  const unit = (x) => (String(x.value).endsWith("%") ? "%" : "");
  if (unit(a) !== unit(b) || a.kind !== b.kind) return "—";
  const d = Math.round((b.valueNum - a.valueNum) * 10) / 10;
  const signed = `${d > 0 ? "+" : ""}${d.toFixed(1)}`;
  return unit(a) === "%" ? `${signed} pp` : signed;
}

// Feature 18: the aligner is N-way — rows carry a values array,
// one per briefing, so the same code renders 2-way and 3-way
// comparisons. A metric missing from a briefing shows "—".
function alignClaims(...claimLists) {
  const maps = claimLists.map((c) => claimParsedMap(c));
  return [...new Set(maps.flatMap((m) => [...m.keys()]))].map((metric) => ({
    metric,
    values: maps.map((m) => (m.has(metric) ? m.get(metric).value + (m.get(metric).arrow || "") : "—")),
    parsed: maps.map((m) => (m.has(metric) ? m.get(metric) : null)),
  }));
}

function headlineValue(claims, test) {
  const map = claimValueMap(claims);
  for (const [metric, value] of map) {
    if (test(metric)) return value;
  }
  return "—";
}
function headlineParsed(claims, test) {
  for (const [metric, p] of claimParsedMap(claims)) {
    if (test(metric)) return p;
  }
  return null;
}

function compareTableHtml(tickers, rows) {
  const twoWay = tickers.length === 2;
  const head = `<tr><th scope="col">Metric</th>${tickers.map((t) => `<th scope="col" class="num">${esc(t)}</th>`).join("")}`
    + (twoWay ? `<th scope="col" class="num">Δ ${esc(tickers[1])} − ${esc(tickers[0])}</th>` : "") + `</tr>`;
  const body = rows.map((r) => {
    const nums = (r.parsed || []).map((p) => (p && Number.isFinite(p.valueNum) ? p.valueNum : null));
    const maxAbs = Math.max(0, ...nums.filter((n) => n !== null).map(Math.abs));
    const bar = (n) => (n === null || !maxAbs ? "" :
      `<span class="cmp-bar" aria-hidden="true"><span class="cmp-bar-fill${n < 0 ? " neg" : ""}" style="width:${Math.max(3, Math.round(Math.abs(n) / maxAbs * 100))}%"></span></span>`);
    return `<tr><td>${esc(r.metric)}</td>${r.values.map((v, i) => `<td class="num">${esc(v)}${bar(nums[i])}</td>`).join("")}`
    + (twoWay ? `<td class="num compare-delta">${esc(compareDelta(r.parsed))}</td>` : "") + `</tr>`; }).join("");
  return `<table class="compare-table"><caption class="visually-hidden">Comparison of verified claims across companies</caption><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

// The current comparison, for the third-company flow and the
// Remove button: the briefings on screen (2 or 3) plus whether
// the pair is a same-ticker compare.
let lastComparison = null;

function renderComparison(base, second, opts = {}) {
  renderComparisonN([base, second], opts);
}

// Feature 18: the N-way renderer — 2-way and 3-way share it.
// The 3-way title is the three tickers, nothing more (no overall
// verdict, no ranking, no "best" column). The quarters line names
// every quarter and warns when they differ.
function renderComparisonN(briefings, opts = {}) {
  const sec = $("comparison");
  if (!sec || !briefings || briefings.length < 2) return;
  const tickers = briefings.map((b) => b.ticker);
  lastComparison = { briefings, sameTicker: !!opts.sameTicker };
  // Feature 7: the tab names the pair (or trio) it shows.
  const title = opts.sameTicker
    ? `${briefings[0].ticker}: ${shortQuarterLabel(briefings[0].quarter_label)} vs ${shortQuarterLabel(briefings[1].quarter_label)}`
    : (briefings.length === 3 ? tickers.join(" vs ") : `Head to head: ${tickers[0]} vs ${tickers[1]}`);
  document.title = `${title} | Earnings Ledger`;
  const quarters = briefings.map((b) => b.quarter_label);
  const allSameQuarter = quarters.every((q) => q === quarters[0]);
  $("comparison-title").textContent = title;
  $("comparison-quarters").textContent = allSameQuarter
    ? (briefings.length === 3
      ? `All three briefings are for ${quarters[0]}. Figures are each briefing's verified claims.`
      : `Both briefings are for ${quarters[0]}. Figures are each briefing's verified claims.`)
    : `Warning: quarters differ (${quarters.join(" vs ")}) — figures are not like-for-like.`;
  $("comparison-verdicts").innerHTML = briefings.map((b, i) =>
    `<div class="compare-verdict"><div class="compare-verdict-head">${logoImg(b.ticker, "logo-img logo-verdict")}<span class="badge badge-primary">${esc(b.ticker)}</span>`
    + (briefings.length === 3 && i === 2
      ? `<button type="button" class="btn-secondary" id="comparison-remove-third">Remove</button>` : "")
    + `</div><p class="body-text">${esc(b.verdict)}</p></div>`).join("");
  const removeBtn = $("comparison-remove-third");
  if (removeBtn) removeBtn.addEventListener("click", () => removeThirdComparison());
  const headlineDefs = [
    ["Revenue YoY growth", (m) => m === "Revenue YoY growth"],
    ["Operating margin", (m) => m === "Operating margin"],
    ["EPS vs consensus", (m) => m.includes("vs consensus")],
  ];
  const headlineRows = headlineDefs.map(([metric, test]) => ({
    metric,
    values: briefings.map((b) => headlineValue(b.table, test)),
    parsed: briefings.map((b) => headlineParsed(b.table, test)),
  }));
  $("comparison-headline").innerHTML = compareTableHtml(tickers, headlineRows);
  $("comparison-table").innerHTML = compareTableHtml(
    tickers, alignClaims(...briefings.map((b) => b.table)));
  const ub = $("comparison-units");
  if (ub) { ub.innerHTML = ""; show(ub, false); }
  show(sec, true);
  show($("comparison-share"), true);
  show($("compare-third-box"), briefings.length === 2 && !opts.sameTicker);
  if (briefings.length === 2 && !opts.sameTicker) saveRecentCompare(tickers[0], tickers[1]);
  wireComparisonSwap();
  renderUnitEconomics(tickers);
  // The growth race compares companies' revenue paths — it has
  // nothing to draw when both sides are the same company.
  if (opts.sameTicker) {
    show($("growth-race-card"), false);
    destroyChart("growth-race");
  } else {
    renderGrowthRace(tickers);
  }
}

// Recent comparisons (local only) + swap. Chips render only if
// a container exists in the page; saving is unconditional and
// harmless without one.
function readRecentCompares() {
  try {
    const v = JSON.parse(localStorage.getItem("el:recent-compares") || "[]");
    return Array.isArray(v) ? v.filter((x) => x && /^[A-Z.\-]{1,12}$/.test(x.a || "") && /^[A-Z.\-]{1,12}$/.test(x.b || "")) : [];
  } catch { return []; }
}
let suppressRecentCompareSave = false;
function saveRecentCompare(a, b) {
  if (suppressRecentCompareSave || !a || !b || a === b) return;
  const list = readRecentCompares().filter((x) => !(x.a === a && x.b === b));
  list.unshift({ a, b, at: Date.now() });
  try { localStorage.setItem("el:recent-compares", JSON.stringify(list.slice(0, 6))); } catch {}
  renderRecentCompares();
}
function renderRecentCompares() {
  const box = $("recent-compare-chips") || $("recent-compares") || $("comparison-recent");
  if (!box) return;
  const list = readRecentCompares();
  box.innerHTML = list.map((x) =>
    `<button type="button" class="chip" data-compare-a="${esc(x.a)}" data-compare-b="${esc(x.b)}">${esc(x.a)} vs ${esc(x.b)}</button>`).join("");
  show(box, list.length > 0);
  box.querySelectorAll("[data-compare-a]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (running) return;
      const { compareA: a, compareB: b } = btn.dataset;
      if (lastBriefing && lastBriefing.ticker === a) startCompare(b);
      else getBriefing(a, "", () => startCompare(b));
    });
  });
}
function swapComparison() {
  const cur = lastComparison;
  if (!cur || cur.briefings.length !== 2 || cur.sameTicker) return;
  const [second, base] = cur.briefings;
  suppressRecentCompareSave = true;
  try { renderComparisonN([second, base]); } finally { suppressRecentCompareSave = false; }
  lastComparisonLink = `${location.origin}${location.pathname}?ticker=${second.ticker}&compare=${base.ticker}`;
  try {
    const url = new URL(location.href);
    url.searchParams.set("ticker", second.ticker);
    url.searchParams.set("compare", base.ticker);
    url.searchParams.delete("compare2");
    url.searchParams.delete("quarter");
    history.replaceState(null, "", url);
  } catch { /* URL sharing is best-effort */ }
}
function wireComparisonSwap() {
  const btn = $("comparison-swap") || $("compare-swap");
  if (!btn) return;
  const canSwap = !!(lastComparison && lastComparison.briefings.length === 2 && !lastComparison.sameTicker);
  show(btn, canSwap);
  btn.onclick = canSwap ? swapComparison : null;
  // Compare CSV beside Swap: aligned claims, Delta only for a
  // 2-way same-unit row (compareDelta guards units/kind).
  let csv = $("comparison-csv");
  if (!csv) {
    csv = document.createElement("button");
    csv.type = "button";
    csv.id = "comparison-csv";
    csv.className = "btn-secondary";
    csv.textContent = "Download comparison (.csv)";
    btn.parentNode.insertBefore(csv, btn.nextSibling);
    csv.addEventListener("click", () => {
      if (sampleActive || !lastComparison || lastComparison.briefings.length < 2) return;
      const bs = lastComparison.briefings;
      const rows = alignClaims(...bs.map((b) => b.table));
      const two = bs.length === 2;
      const out = [["Metric", "Period", ...bs.map((b) => b.ticker), ...(two ? ["Delta"] : [])],
        ...rows.map((r) => {
          const per = (r.parsed.find((x) => x && x.period && x.period !== "—") || {}).period || "";
          return [r.metric, per, ...r.values, ...(two ? [compareDelta(r.parsed)] : [])];
        })];
      downloadCsv(`${bs.map((b) => b.ticker).join("-vs-")}-comparison.csv`, out);
    });
  }
  show(csv, !!(lastComparison && lastComparison.briefings.length >= 2) && !sampleActive);
}

// Feature 18: dropping the third company returns to the 2-way
// view and updates the share link.
function removeThirdComparison() {
  const cur = lastComparison;
  if (!cur || cur.briefings.length !== 3) return;
  const [base, second] = cur.briefings;
  const baseQuarter = currentQuarter;
  renderComparisonN([base, second], { sameTicker: cur.sameTicker });
  lastComparisonLink = `${location.origin}${location.pathname}?ticker=${base.ticker}&compare=${second.ticker}`
    + (baseQuarter ? `&quarter=${encodeURIComponent(baseQuarter)}` : "");
  try {
    const url = new URL(location.href);
    url.searchParams.set("ticker", base.ticker);
    url.searchParams.set("compare", second.ticker);
    url.searchParams.delete("compare2");
    if (baseQuarter) url.searchParams.set("quarter", baseQuarter);
    else url.searchParams.delete("quarter");
    history.replaceState(null, "", url);
  } catch { /* URL sharing is best-effort */ }
}

// Feature 19: growth race chart — revenue trajectories rebased
// to a common start. Common window = the intersection of the
// companies' quarter periods (positive values only); each series
// is indexed to 100 at the first common quarter (the Worker's
// rebase gives % change from first, so indexed = value_pct +
// 100 — same math, no new rebasing). Total growth and CAGR reuse
// the history module's formulas over the common window. Fewer
// than 4 common quarters hides the chart. Series are never
// shifted, stretched, or forward-filled.
function growthRaceData(seriesByTicker) {
  const tickers = Object.keys(seriesByTicker || {});
  if (tickers.length < 2) return null;
  const byEnd = {};
  for (const t of tickers) {
    const m = new Map();
    for (const p of (seriesByTicker[t] || [])) {
      if (p && p.period_end && typeof p.value === "number" && Number.isFinite(p.value) && p.value > 0) m.set(p.period_end, p.value);
    }
    byEnd[t] = m;
  }
  const common = [...byEnd[tickers[0]].keys()].filter((e) => tickers.every((t) => byEnd[t].has(e))).sort();
  if (common.length < 4) return null;
  const first = common[0], last = common[common.length - 1];
  const days = (new Date(last) - new Date(first)) / 86400000;
  const lines = tickers.map((t) => {
    const firstV = byEnd[t].get(first), lastV = byEnd[t].get(last);
    const data = common.map((e) => byEnd[t].get(e) / firstV * 100);
    const totalGrowth = (lastV / firstV - 1) * 100;
    const cagr = days > 0 ? (Math.pow(lastV / firstV, 365.25 / days) - 1) * 100 : null;
    return { ticker: t, data, totalGrowth, cagr };
  });
  return { labels: common.map((e) => quarterLabel(e)), lines };
}

let lastGrowthRacePair = null;
async function renderGrowthRace(tickers) {
  const card = $("growth-race-card");
  if (!card || !tickers || tickers.length < 2) return;
  const pair = tickers.join("|");
  lastGrowthRacePair = pair;
  show(card, false);
  destroyChart("growth-race");
  const fetchHist = async (t) => {
    try {
      const r = await elFetchTimeout(`${ORCHESTRATOR_URL}/history?ticker=${encodeURIComponent(t)}&metric=total_revenue`);
      return r.ok ? r.json() : null;
    } catch { return null; }
  };
  const payloads = await Promise.all(tickers.map(fetchHist));
  if (sampleActive || lastGrowthRacePair !== pair) return; // superseded
  if (payloads.some((p) => !p)) return;
  const seriesByTicker = {};
  tickers.forEach((t, i) => { seriesByTicker[t] = payloads[i].series || []; });
  const built = growthRaceData(seriesByTicker);
  const empty = $("chart-growth-race-empty");
  if (!built) {
    if (empty) empty.hidden = false;
    show(card, true);
    return;
  }
  if (empty) empty.hidden = true;
  const colors = ["accent", "ink", "grey"];
  const datasets = built.lines.map((line, i) => {
    const growth = line.totalGrowth != null
      ? `${line.totalGrowth >= 0 ? "+" : ""}${line.totalGrowth.toFixed(1)}%` : "—";
    const cagr = line.cagr != null ? `CAGR ${line.cagr.toFixed(1)}%` : "CAGR —";
    return { label: `${line.ticker} (${growth}, ${cagr})`, data: line.data,
      borderColor: cc(colors[i % colors.length]),
      backgroundColor: "transparent", tension: 0.2, pointRadius: 0 };
  });
  makeChart("growth-race", "line", built.labels, datasets);
  show(card, true);
}

function startCompare(secondTicker, opts = {}) {
  const base = lastBriefing;
  if (!base) return;
  const second = String(secondTicker || "").trim().toUpperCase();
  const note = $("compare-note");
  if (!second) return;
  // Feature 17: picking the base ticker itself switches the box
  // to same-company mode — quarter buttons instead of a refusal.
  if (second === base.ticker) {
    renderSameTickerQuarters();
    return;
  }
  // A manual compare clears any stale deep-link third; the
  // chain arrives explicitly via opts.third from
  // consumePendingAutoCompare.
  pendingThirdCompare = null;
  const chainThird = opts.third || null;
  const baseFacts = lastScoutFacts;
  if (note) show(note, false);
  const box = $("compare-results");
  if (box) show(box, false);
  // Latest vs latest, NOT the base's quarter: calendar quarter
  // labels only fit December year-end companies. Forcing the
  // base's label onto a January year-end company (Nvidia's
  // quarters end Jan/Apr/Jul/Oct) invents a quarter it never
  // reported and fails NOT_REPORTED_YET. The comparison names
  // both quarters and warns when they differ.
  const baseQuarter = currentQuarter;
  getBriefing(second, "", (b) => {
    renderComparison(base, b);
    // The shareable comparison link: after the second run rewrote
    // the URL to its own ticker, restore the pair the page shows.
    lastComparisonLink = `${location.origin}${location.pathname}?ticker=${base.ticker}&compare=${second}`
      + (baseQuarter ? `&quarter=${encodeURIComponent(baseQuarter)}` : "");
    try {
      const url = new URL(location.href);
      url.searchParams.set("ticker", base.ticker);
      url.searchParams.set("compare", second);
      url.searchParams.delete("compareQuarter");
      url.searchParams.delete("compare2");
      if (baseQuarter) url.searchParams.set("quarter", baseQuarter);
      else url.searchParams.delete("quarter");
      history.replaceState(null, "", url);
    } catch { /* URL sharing is best-effort */ }
    // Feature 18: a shared 3-way link chains the third company
    // once the 2-way comparison is on screen. Defer it:
    // onDone fires while a live second run still holds
    // `running`, so starting the third here would be dropped
    // as "still running". getBriefing consumes the deferred
    // third after running=false (finally / cache branch).
    if (chainThird) pendingThirdCompare = { third: chainThird, base: base.ticker, second };
  }, "", (msg) => {
    // The second briefing failed: restore the base briefing
    // (with its own facts) and name the failed company in a
    // plain-language note; no partial comparison stays up.
    pendingThirdCompare = null;
    currentTicker = base.ticker;
    currentQuarter = baseQuarter;
    lastScoutFacts = baseFacts;
    show($("comparison"), false);
    hideCacheBanner();
    render(base);
    const human = humanizeError(second, msg);
    setCompareNote(note, `Could not compare with ${second}. ${human.text}`, human.raw);
  });
}

// Feature 17: same-company quarter compare. The compare box
// switches mode when the search picks the base ticker: it shows
// the base company's quarter buttons (the same prevQuarters /
// prevFiscalQuarters functions as the quarter picker, driven by
// the base briefing's facts) with the prompt "Compare with an
// earlier quarter". Picking a quarter runs that quarter's
// briefing through the existing cache + pipeline path.
function renderSameTickerQuarters() {
  const base = lastBriefing;
  const box = $("compare-results");
  const note = $("compare-note");
  if (!base || !box) return;
  const search = $("compare-search");
  if (search) search.value = "";
  if (note) { note.textContent = `Compare ${base.ticker} with an earlier quarter`; show(note, true); }
  let prev = prevQuarters(base.quarter_label, 3);
  let fiscal = false;
  if (!prev.length) {
    prev = prevFiscalQuarters(base.quarter_label, lastScoutFacts, 3);
    fiscal = prev.length > 0;
  }
  if (!prev.length) {
    box.innerHTML = `<p class="search-empty">No earlier quarters in this briefing's facts to compare with.</p>`;
    announceSearchText("compare-results", "No earlier quarters to compare with.");
    show(box, true);
    return;
  }
  announceSearchText("compare-results", `${prev.length} earlier quarter${prev.length === 1 ? "" : "s"} to compare with.`);
  box.innerHTML = prev.map((l) =>
    `<button type="button" class="btn-secondary quarter-btn" data-q="${esc(l)}">${esc(fiscal ? shortQuarterLabel(l) : l)}</button>`).join("");
  box.querySelectorAll(".quarter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      show(box, false);
      startSameQuarterCompare(btn.dataset.q);
    });
  });
  show(box, true);
}

function startSameQuarterCompare(label) {
  const base = lastBriefing;
  const note = $("compare-note");
  if (!base || !label) return;
  // Comparing a quarter with itself is refused inline, like
  // self-compare today.
  if (label === base.quarter_label) {
    if (note) {
      note.textContent = "That's the quarter already shown — pick an earlier one.";
      show(note, true);
    }
    return;
  }
  if (note) show(note, false);
  const baseQuarter = currentQuarter;
  getBriefing(base.ticker, label, (b) => {
    renderComparison(base, b, { sameTicker: true });
    lastComparisonLink = `${location.origin}${location.pathname}?ticker=${base.ticker}&compare=${base.ticker}&compareQuarter=${encodeURIComponent(label)}`
      + (baseQuarter ? `&quarter=${encodeURIComponent(baseQuarter)}` : "");
    try {
      const url = new URL(location.href);
      url.searchParams.set("ticker", base.ticker);
      url.searchParams.set("compare", base.ticker);
      url.searchParams.set("compareQuarter", label);
      if (baseQuarter) url.searchParams.set("quarter", baseQuarter);
      else url.searchParams.delete("quarter");
      history.replaceState(null, "", url);
    } catch { /* URL sharing is best-effort */ }
  }, "", (msg) => {
    currentTicker = base.ticker;
    currentQuarter = baseQuarter;
    renderComparisonError(base, label, msg);
  });
}

// Feature 17 error side: the earlier quarter's briefing failed
// or was NOT_REPORTED_YET. The comparison still renders with
// the base side's figures and the failure named on the second
// side — it never falls back to the latest quarter.
function renderComparisonError(base, quarterLabel, message) {
  const sec = $("comparison");
  if (!sec || !base) return;
  document.title = `${base.ticker}: ${shortQuarterLabel(base.quarter_label)} vs ${shortQuarterLabel(quarterLabel)} | Earnings Ledger`;
  $("comparison-title").textContent = `${base.ticker}: ${shortQuarterLabel(base.quarter_label)} vs ${shortQuarterLabel(quarterLabel)}`;
  $("comparison-quarters").textContent = `Warning: quarters differ (${base.quarter_label} vs ${quarterLabel}) — the earlier quarter's briefing failed, so only the base side has figures. No latest-quarter briefing was substituted.`;
  $("comparison-verdicts").innerHTML =
    `<div class="compare-verdict"><div class="compare-verdict-head">${logoImg(base.ticker, "logo-img logo-verdict")}<span class="badge badge-primary">${esc(base.ticker)}</span></div><p class="body-text">${esc(base.verdict)}</p></div>`
    + `<div class="compare-verdict"><div class="compare-verdict-head"><span class="badge badge-primary">${esc(base.ticker)}</span></div><p class="body-text">${esc(humanizeError(base.ticker, message || "").text)}</p>`
    + (message ? `<details><summary>Technical details</summary><pre>${esc(message)}</pre></details>` : "") + `</div>`;
  $("comparison-headline").innerHTML = "";
  $("comparison-table").innerHTML = "";
  const ub = $("comparison-units");
  if (ub) { ub.innerHTML = ""; show(ub, false); }
  show($("growth-race-card"), false);
  destroyChart("growth-race");
  // No share link for a failed pair, and no third-company box:
  // the attempted pair is not a comparison anyone can open.
  lastComparisonLink = "";
  show($("comparison-share"), false);
  show($("compare-third-box"), false);
  show(sec, true);
}

function renderCompareResults(matches, query = "") {
  const box = $("compare-results");
  announceSearch("compare-results", matches.length, query);
  if (!matches.length) {
    box.innerHTML = `<p class="search-empty">No company matched — try a different spelling, or a ticker like NVDA.</p>`;
  } else {
    box.innerHTML = matches.map((m) =>
      `<button type="button" class="chip search-match" data-ticker="${esc(m.ticker)}">`
      + `${logoImg(m.ticker, "logo-img logo-chip")}${esc(m.name)} (${esc(m.ticker)})</button>`).join("");
    box.querySelectorAll(".search-match").forEach((btn) => {
      btn.addEventListener("click", () => {
        show(box, false);
        $("compare-search").value = "";
        startCompare(btn.dataset.ticker);
      });
    });
  }
  show(box, true);
}

// Feature 18: the third company. Runs sequentially after the
// 2-way comparison (base, then second, then third — no parallel
// pipeline runs). A failed third briefing falls back to the
// completed 2-way comparison with a note naming the failed
// ticker; it never shows a partial third column.
function startCompare3(thirdTicker) {
  const cur = lastComparison;
  const note = $("compare-note");
  if (!cur || cur.briefings.length !== 2) return;
  const [base, second] = cur.briefings;
  const third = String(thirdTicker || "").trim().toUpperCase();
  if (!third) return;
  if (third === base.ticker || third === second.ticker) {
    if (note) {
      note.textContent = "That's a company already in this comparison — pick a different one.";
      show(note, true);
    }
    return;
  }
  if (note) show(note, false);
  const box3 = $("compare-results-3");
  if (box3) show(box3, false);
  const baseQuarter = currentQuarter;
  getBriefing(third, "", (b) => {
    renderComparisonN([base, second, b]);
    lastComparisonLink = `${location.origin}${location.pathname}?ticker=${base.ticker}&compare=${second.ticker}&compare2=${third}`
      + (baseQuarter ? `&quarter=${encodeURIComponent(baseQuarter)}` : "");
    try {
      const url = new URL(location.href);
      url.searchParams.set("ticker", base.ticker);
      url.searchParams.set("compare", second.ticker);
      url.searchParams.set("compare2", third);
      if (baseQuarter) url.searchParams.set("quarter", baseQuarter);
      else url.searchParams.delete("quarter");
      history.replaceState(null, "", url);
    } catch { /* URL sharing is best-effort */ }
  }, "", (msg) => {
    currentTicker = second.ticker;
    currentQuarter = baseQuarter;
    renderComparisonN([base, second]);
    const human = humanizeError(third, msg);
    setCompareNote(note, `${third} could not be compared — showing the two-company comparison. ${human.text}`, human.raw);
  });
}

function renderCompareResults3(matches, query = "") {
  const box = $("compare-results-3");
  if (!box) return;
  announceSearch("compare-results-3", matches.length, query);
  if (!matches.length) {
    box.innerHTML = `<p class="search-empty">No company matched — try a different spelling, or a ticker like NVDA.</p>`;
  } else {
    box.innerHTML = matches.map((m) =>
      `<button type="button" class="chip search-match" data-ticker="${esc(m.ticker)}">`
      + `${logoImg(m.ticker, "logo-img logo-chip")}${esc(m.name)} (${esc(m.ticker)})</button>`).join("");
    box.querySelectorAll(".search-match").forEach((btn) => {
      btn.addEventListener("click", () => {
        show(box, false);
        const search3 = $("compare-search-3");
        if (search3) search3.value = "";
        startCompare3(btn.dataset.ticker);
      });
    });
  }
  show(box, true);
}

// EPS beat/miss badge (Batch 19): the same consensus claim and
// the same "reported vs forecast" parse as the EPS chart, so the
// badge can never disagree with the chart. Hidden when no
// consensus claim exists; the title carries the two numbers.
// The badge reads the claims of the briefing being rendered,
// passed in explicitly — never module state. (A cached NVDA
// briefing showed MSFT's EPS figures live on Nov 5, 2026: the
// badge had read lastAnalystClaims, which a previous view had
// left behind. Deriving from the briefing kills that whole class
// of staleness.) Hiding also clears the text and tooltip, so a
// stale "Reported … vs consensus …" can never resurface.
function renderBeatMissBadge(claims) {
  const el = $("b-beatmiss");
  if (!el) return;
  const parsed = (claims || []).map(parseClaim);
  const eps = parsed.find((p) => /consensus/i.test(p.metric));
  const m = eps && eps.detail ? eps.detail.match(/(-?\$?[\d.]+)\s*vs\s*(-?\$?[\d.]+)/) : null;
  if (!m) { el.textContent = ""; el.title = ""; show(el, false); return; }
  const reported = Number(m[1].replace("$", "")), forecast = Number(m[2].replace("$", ""));
  let text, cls;
  if (reported > forecast) { text = "▲ EPS beat"; cls = "badge-beat"; }
  else if (reported < forecast) { text = "▼ EPS miss"; cls = "badge-miss"; }
  else { text = "EPS met"; cls = "badge-outline"; }
  el.textContent = text;
  el.className = `badge ${cls}`;
  el.title = `Reported ${m[1]} vs consensus ${m[2]}`;
  show(el, true);
}

// Checked-in line (Batch 19): shown only by a run's completion
// site, with that run's total seconds. render() hides it, so a
// cached briefing never claims a fresh check.
function setCheckedLine(totalSeconds) {
  const el = $("b-checked");
  if (!el) return;
  el.textContent = `Checked in ${totalSeconds}s by Scout, Analyst, Critic, Writer.`;
  show(el, true);
}

// Takeaways (Batch 29): a pure selection from the briefing's own
// verified claims and drivers — the biggest YoY growth move, the
// operating margin, EPS vs consensus, and the top driver, in that
// order, skipping whatever is absent. Claim texts are reused
// verbatim (they are already complete sentences with their
// periods and values); nothing is reworded, so no new number can
// enter through this box. YoY only for the growth pick: QoQ is
// the same metric measured twice and would double-count it.
function takeawaysFor(b) {
  const rows = (b.table || []).map((r) => ({
    text: String(r.claim ?? r.text ?? ""), value: r.value,
  }));
  const out = [];
  const push = (t) => { if (t && !out.includes(t)) out.push(t); };
  const yoy = rows.filter((r) => /YoY growth/.test(r.text) && Number.isFinite(r.value)
    && /revenue|operating income|net income|cloud|\bEPS\b/i.test(r.text));
  if (yoy.length) {
    yoy.sort((a, b2) => Math.abs(b2.value) - Math.abs(a.value));
    push(yoy[0].text);
  }
  const margin = rows.find((r) => /^Operating margin/.test(r.text));
  if (margin) push(margin.text);
  const eps = rows.find((r) => /^EPS vs consensus/.test(r.text));
  if (eps) push(eps.text);
  const drivers = b.drivers || [];
  if (drivers.length) push(String(drivers[0]));
  return out.slice(0, 4);
}

// Company metrics (Batch 22): release-extracted KPIs, rendered
// from the briefing object. The unit appends only to a bare
// numeric value ("48" + "shops"); a value that already carries
// its unit ("5.4%", "$549.8 million") is shown as-is, so the
// line never reads "5.4% %". The section note always states the
// provenance: release-extracted, never Critic-verified.
function renderKpis(kpis, sourceUrl) {
  const items = Array.isArray(kpis) ? kpis : [];
  show($("sec-kpis"), items.length > 0);
  setHTML($("b-kpis"), items.map((k) => {
    const v = String(k.value ?? "");
    let shown = v;
    if (k.unit && /^[\d.,+-]+$/.test(v)) shown = v + (k.unit === "%" ? "%" : " " + k.unit);
    const label = `${esc(k.name || "")} — ${esc(shown)}${k.period ? " (" + esc(k.period) + ")" : ""}${k.kind === "outlook" ? " (Outlook)" : ""}`;
    return `<li>${label}</li>`;
  }).join(""));
  const note = $("b-kpis-note");
  if (note) {
    note.innerHTML = safeHttpUrl(sourceUrl)
      ? `From the company's earnings release (<a href="${esc(safeHttpUrl(sourceUrl))}" target="_blank" rel="noopener">exhibit 99.1</a>). Release-extracted, not Critic-verified.`
      : "From the company's earnings release (exhibit 99.1). Release-extracted, not Critic-verified.";
  }
}

// Fine print (Batch 30): LLM-surfaced new/changed filing
// passages. The section renders only when the briefing carries
// items; each item links its own source filing.
function renderFinePrint(items) {
  const sec = $("sec-fineprint");
  if (!sec) return;
  show(sec, !!(items && items.length));
  setHTML($("b-fineprint"), (items || []).map((it) => {
    const src = safeHttpUrl(it.source_url) ? ` <a href="${esc(safeHttpUrl(it.source_url))}" target="_blank" rel="noopener">Source</a>` : "";
    return `<li>“${esc(it.quote)}” — ${esc(it.why_it_matters)} <span class="meta">(${esc(it.section)})${src}</span></li>`;
  }).join(""));
}

// Business-model diagram (Batch 23): a deterministic SVG from a
// validated spec — no AI images, no generated prose. Layout is
// fixed by role: payers and partners share the left column
// (supply side, partners below payers), the company sits center,
// users sit right. Money edges are solid green, value edges
// dashed zinc; return edges (right-to-left, e.g. attention
// flowing back) bow underneath, same-column edges bow left so
// they never cross a node label. Colors come from CSS variables
// so the diagram follows light/dark mode with no re-render.
// The spec's icon field is ignored: the role fixes the glyph.
function diagramSvg(spec) {
  if (!spec || !Array.isArray(spec.nodes) || !spec.nodes.length) return "";
  const COL = { payer: 110, partner: 110, company: 300, user: 490 };
  const ICONS = {
    payer: '<circle r="7"/><path d="M0 -7 V7"/>',
    user: '<circle cy="-4" r="3.5"/><path d="M-7 7 A7 5 0 0 1 7 7"/>',
    company: '<path d="M-7 8 V-8 H7 V8 M-7 0 H7"/>',
    partner: '<circle cx="-3.5" r="4.5"/><circle cx="3.5" r="4.5"/>',
  };
  const byCol = {};
  spec.nodes.forEach((n) => { (byCol[n.role] = byCol[n.role] || []).push(n); });
  // Partners stack below payers in the shared left column.
  const left = [...(byCol.payer || []), ...(byCol.partner || [])];
  const cols = { left, center: byCol.company || [], right: byCol.user || [] };
  const maxN = Math.max(left.length, cols.center.length, cols.right.length, 1);
  const H = 100 * maxN + 30;
  const pos = {};
  const place = (list, x) => list.forEach((n, i) => { pos[n.id] = { x, y: 60 + i * 100 }; });
  place(left, COL.payer);
  place(cols.center, COL.company);
  place(cols.right, COL.user);
  const nodeSvg = spec.nodes.map((n) => {
    const p = pos[n.id];
    if (!p) return "";
    return `<g transform="translate(${p.x},${p.y})"><circle r="17" fill="var(--card)" stroke="var(--border)" stroke-width="1.5"/><g fill="none" stroke="var(--foreground)" stroke-width="1.8" stroke-linecap="round">${ICONS[n.role] || ""}</g><text y="34" text-anchor="middle" font-size="12.5" fill="var(--foreground)">${esc(n.label)}</text></g>`;
  }).join("");
  const edgeSvg = (spec.edges || []).map((e) => {
    const a = pos[e.from], b = pos[e.to];
    if (!a || !b) return "";
    const money = e.kind === "money";
    const color = money ? "var(--green)" : "var(--muted-foreground)";
    const marker = money ? "url(#arr-money)" : "url(#arr-value)";
    const dash = money ? "" : ' stroke-dasharray="6 5"';
    let d, lx, ly;
    if (a.x === b.x) {
      // Same column: bow left, clear of the labels below nodes.
      d = `M ${a.x - 17} ${a.y} Q ${a.x - 70} ${(a.y + b.y) / 2} ${b.x - 17} ${b.y}`;
      lx = a.x - 52; ly = (a.y + b.y) / 2;
    } else {
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const sx = a.x + (dx / len) * 24, sy = a.y + (dy / len) * 24;
      const ex = b.x - (dx / len) * 24, ey = b.y - (dy / len) * 24;
      const bow = dx > 0 ? -26 : 64;
      const cx = (sx + ex) / 2, cy = (sy + ey) / 2 + bow;
      d = `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`;
      lx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
      ly = 0.25 * sy + 0.5 * cy + 0.25 * ey;
    }
    const label = e.label ? `<text x="${lx}" y="${ly}" text-anchor="middle" font-size="11" fill="var(--muted-foreground)" paint-order="stroke" stroke="var(--card)" stroke-width="4" stroke-linejoin="round">${esc(e.label)}</text>` : "";
    return `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" marker-end="${marker}"${dash}/>${label}`;
  }).join("");
  return `<svg viewBox="0 0 600 ${H}" width="100%" role="img" aria-label="Simplified business model diagram"><defs><marker id="arr-money" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto-start-reverse"><path d="M0 0 L7 3 L0 6 Z" style="fill:var(--green)"/></marker><marker id="arr-value" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto-start-reverse"><path d="M0 0 L7 3 L0 6 Z" style="fill:var(--muted-foreground)"/></marker></defs>${edgeSvg}${nodeSvg}</svg>`;
}

// Who's trading it (Batch 24): company-level activity, fetched
// after the briefing renders — never through the Critic, never
// interpreted. Nasdaq (no CORS headers) comes Worker-side via
// the Orchestrator's /ownership route; Veridion (CORS *) comes
// straight from the browser, so it counts against the visitor's
// own IP on the free 60/hour tier. Each card hides on failure.
// Results memoize per ticker per page load: ownership is
// company-level, so a quarter change or cache restore reuses it.
const VERIDION_URL = "https://www.veridionmarkets.com/api/v1/disclosures";
const ownershipCache = {};

function veridionRows(data, ticker) {
  const rows = [];
  for (const r of (data && data.data) || []) {
    if (!r || !r.member || !r.asset) continue;
    if (String(r.asset.ticker || "").toUpperCase() !== ticker) continue;
    const amount = r.amount || {};
    const range = amount.verbatim_text
      || ((amount.range_low != null && amount.range_high != null)
        ? `$${Number(amount.range_low).toLocaleString()} - $${Number(amount.range_high).toLocaleString()}` : "");
    if (!range) continue;
    // The API also returns a midpoint. It is never read here, so
    // it cannot leak into a card: ranges only, as disclosed.
    rows.push({
      name: r.member.full_name || "", party: r.member.party || "",
      chamber: r.member.chamber || "", state: r.member.state || "",
      type: (r.transaction && r.transaction.type) || "",
      date: (r.transaction && r.transaction.date) || "",
      filed: (r.filing && r.filing.filed_date) || "",
      range,
    });
  }
  return rows;
}

function insiderCardHtml(ins) {
  if (!ins) return "";
  const parts = [];
  if (ins.buys12 || ins.sells12) {
    parts.push(`<p class="body-text">Open market buys: ${esc(ins.buys3 || "—")} in 3 months, ${esc(ins.buys12 || "—")} in 12 months. Sells: ${esc(ins.sells3 || "—")} in 3 months, ${esc(ins.sells12 || "—")} in 12 months.</p>`);
  }
  if (ins.net3 || ins.net12) {
    parts.push(`<p class="body-text">Net share activity: ${esc(ins.net3 || "—")} in 3 months, ${esc(ins.net12 || "—")} in 12 months.</p>`);
  }
  if ((ins.recent || []).length) {
    parts.push("<ul class=\"list\">" + ins.recent.map((t) => `<li data-own-type="${esc(t.type || "")}" data-own-relation="${esc(t.relation || "")}">${esc(t.insider)} (${esc(t.relation)}) — ${esc(t.type)}, ${esc(t.shares)} shares @ ${esc(t.price)} on ${esc(t.date)}, holds ${esc(t.held)}</li>`).join("") + "</ul>");
    if (ins.total_records) parts.push(`<p class="meta">${esc(String(ins.total_records))} insider transactions in the Nasdaq table.</p>`);
  }
  return parts.join("");
}

function fundsCardHtml(f) {
  if (!f) return "";
  const parts = [];
  if (f.ownership_pct) {
    // Batch 61: Nasdaq's SharesOutstandingPCT can exceed 100%
    // (DUOL showed 103.67%) — shares lent out are counted twice.
    // Keep the reported figure, but say so when it is impossible
    // as a plain percentage, instead of presenting it unflagged.
    const pctNum = parseFloat(String(f.ownership_pct).replace(/%$/, ""));
    const flag = (Number.isFinite(pctNum) && pctNum > 100)
      ? " (above 100% — Nasdaq counts lent shares twice, so this is not a share of the company)"
      : "";
    parts.push(`<p class="body-text">Institutional ownership: ${esc(f.ownership_pct)} of ${esc(f.shares_outstanding || "—")} million shares outstanding.${esc(flag)}</p>`);
  }
  const pos = [...(f.positions || []), ...(f.new_sold_out || [])];
  if (pos.length) {
    parts.push("<ul class=\"list\">" + pos.map((p) => `<li data-own-position="${esc(p.label || "")}">${esc(p.label)} — ${esc(p.holders)} holders, ${esc(p.shares)} shares</li>`).join("") + "</ul>");
  }
  if ((f.top || []).length) {
    // Batch 61: the parenthetical was change_pct — the holder's
    // CHANGE in shares — shown bare after the share count, where
    // it read as an ownership percentage ("2,332,543 shares
    // (2019.569%)"). Label it as the change it is.
    parts.push("<p class=\"body-text\">Largest holders as listed:</p><ul class=\"list\">" + f.top.map((h) => {
      const chg = String(h.change_pct ?? "").replace(/%$/, "");
      const chgText = chg === "" || chg === "—" ? "" : `, ${chg.startsWith("-") ? "" : "+"}${chg}% change in shares`;
      const chgNum = parseFloat(chg);
      const chgDir = chg === "" || chg === "—" || !Number.isFinite(chgNum) ? "unknown" : chgNum > 0 ? "up" : chgNum < 0 ? "down" : "flat";
      return `<li data-own-change="${chgDir}">${esc(h.owner)} — ${esc(h.shares)} shares${esc(chgText)} as of ${esc(h.date)}</li>`;
    }).join("") + "</ul>");
  }
  return parts.join("");
}

function politiciansCardHtml(rows) {
  if (!rows || !rows.length) return "";
  const items = rows.slice(0, 10).map((r) => {
    // Join only the parts present, keeping the "house TX" shape:
    // an executive-branch row has no party, so "(, executive)"
    // must never render.
    const bits = [];
    if (r.party) bits.push(r.party);
    if (r.chamber) bits.push(r.state ? `${r.chamber} ${r.state}` : r.chamber);
    else if (r.state) bits.push(r.state);
    const who = `${r.name} (${bits.join(", ")})`;
    const type = r.type ? r.type.charAt(0).toUpperCase() + r.type.slice(1) : "";
    return `<li data-own-party="${esc(r.party || "")}" data-own-chamber="${esc(r.chamber || "")}" data-own-type="${esc(type)}">${esc(who)} — ${esc(type)} ${esc(r.range)}${r.date ? `, traded ${esc(r.date)}` : ""}${r.filed ? `, filed ${esc(r.filed)}` : ""}</li>`;
  }).join("");
  const more = rows.length > 10 ? `<p class="meta">Showing the 10 most recent of ${rows.length} returned.</p>` : "";
  return `<ul class="list">${items}</ul>${more}`;
}

function setOwnershipHead(cardId, label, countText) {
  const cardEl = $(cardId);
  const head = cardEl && cardEl.querySelector("h4");
  if (head) head.textContent = countText ? `${label} · ${countText}` : label;
}
async function renderOwnership(ticker) {
  const sec = $("ownership");
  if (!sec || !ticker) return;
  setOwnershipHead("own-insiders-card", "Insiders", "");
  setOwnershipHead("own-funds-card", "Funds", "");
  setOwnershipHead("own-politicians-card", "Politicians", "");
  // Clear stale content before the async fetch: without this,
  // the previous briefing's cards stay visible until this
  // ticker's data arrives, and the section can end up headed
  // with the wrong company (Nov 5, 2026: NVDA's briefing showed
  // "Who's trading MSFT"). The title names the new ticker now;
  // the section hides until apply() shows it with fresh data.
  setText($("ownership-title"), `Who's trading ${ticker}`);
  show(sec, false);
  const apply = (data) => {
    if (sampleActive || ticker !== currentTicker) return; // sample, or a newer briefing superseded this fetch
    setText($("ownership-title"), `Who's trading ${ticker}`);
    const ins = insiderCardHtml(data.insiders);
    const fun = fundsCardHtml(data.funds);
    const pol = politiciansCardHtml(data.politicians);
    show($("own-insiders-card"), !!ins);
    setHTML($("own-insiders"), ins);
    const insCount = data.insiders
      ? (data.insiders.total_records || (data.insiders.recent || []).length || 0) : 0;
    setOwnershipHead("own-insiders-card", "Insiders",
      insCount ? `${insCount} transaction${Number(insCount) === 1 ? "" : "s"}` : "");
    show($("own-funds-card"), !!fun);
    setHTML($("own-funds"), fun);
    const fundCount = data.funds && (data.funds.top || []).length;
    setOwnershipHead("own-funds-card", "Funds",
      fundCount ? `${fundCount} largest holder${fundCount === 1 ? "" : "s"}` : "");
    show($("own-politicians-card"), !!pol);
    setHTML($("own-politicians"), pol);
    const polCount = (data.politicians || []).length;
    setOwnershipHead("own-politicians-card", "Politicians",
      polCount ? `${polCount} disclosure${polCount === 1 ? "" : "s"}` : "");
    show(sec, !!(ins || fun || pol));
    try { enhanceOwnershipFilters(); } catch {}
    refreshJumpChips();
    applyPendingSection();
  };
  if (ownershipCache[ticker]) { apply(ownershipCache[ticker]); markSectionOk("ownership", ticker); return; }
  try {
    const [nas, ver] = await Promise.allSettled([
      elFetchTimeout(`${ORCHESTRATOR_URL}/ownership?ticker=${encodeURIComponent(ticker)}`).then((r) => (r.ok ? r.json() : null)),
      elFetchTimeout(`${VERIDION_URL}?ticker=${encodeURIComponent(ticker)}&limit=25`, { headers: { Accept: "application/json" } }).then((r) => (r.ok ? r.json() : null)),
    ]);
    const data = {
      insiders: nas.status === "fulfilled" && nas.value ? nas.value.insiders : null,
      funds: nas.status === "fulfilled" && nas.value ? nas.value.funds : null,
      politicians: ver.status === "fulfilled" && ver.value ? veridionRows(ver.value, ticker) : [],
    };
    // Never cache an all-null failure: a transient outage would
    // hide ownership for this ticker all session.
    if (data.insiders || data.funds || (data.politicians && data.politicians.length)) {
      ownershipCache[ticker] = data;
      markSectionOk("ownership", ticker);
    } else if ((nas.status === "fulfilled" && nas.value) || (ver.status === "fulfilled" && ver.value)) {
      markSectionOk("ownership", ticker); // loaded, genuinely empty
    } else {
      markSectionFailed("ownership", ticker);
    }
    apply(data);
  } catch { show(sec, false); markSectionFailed("ownership", ticker); }
}

// Fiscal.ai-style visuals (Batch 26): long-history charts from
// the Orchestrator's /history route — computed server-side, never
// LLM-written. The vs-chart and long bars follow the trend
// switcher's metric; results memoize per ticker+metric.
const HISTORY_LABELS = { total_revenue: "Revenue", operating_income: "Operating income",
  net_income: "Net income", ebitda: "EBITDA", operating_cash_flow: "Operating cash flow",
  free_cash_flow: "Free cash flow", buybacks: "Buybacks", shares_outstanding: "Shares outstanding" };
const historyCache = {};

function fmtPct(v) {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
}
function fmtMoney(v) {
  if (v == null || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1e12) return `$${(v / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  return `$${Math.round(v).toLocaleString()}`;
}
function cagrFromPct(totalPct, firstDate, lastDate) {
  if (totalPct == null || !firstDate || !lastDate) return null;
  const days = (new Date(lastDate) - new Date(firstDate)) / 86400000;
  if (!(days > 0)) return null;
  return (Math.pow(1 + totalPct / 100, 365.25 / days) - 1) * 100;
}
function isoShort(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-\d{2}$/);
  if (!m) return String(iso || "");
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1]} ${m[1]}`;
}
function vsChartData(payload, metricLabel) {
  const tr = payload && payload.total_return;
  if (!tr) return null;
  const points = (tr.points || []).filter((p) => p && Number.isFinite(p.value_pct));
  const metricPoints = (tr.metric_points || []).filter((p) => p && Number.isFinite(p.value_pct));
  // The two series are plotted against one label axis, so they
  // must line up point for point (same periods, same length).
  if (points.length < 2 || points.length !== metricPoints.length) return null;
  if (points.some((p, i) => p.period_end !== metricPoints[i].period_end)) return null;
  tr.points = points;
  tr.metric_points = metricPoints;
  const ends = tr.points.map((p) => p.period_end);
  const labels = ends.map((e) => {
    const p = (payload.series || []).find((s) => s.period_end === e);
    return (p && p.label) || isoShort(e);
  });
  const metricTotal = tr.metric_points[tr.metric_points.length - 1].value_pct;
  const metricCagr = cagrFromPct(metricTotal, ends[0], ends[ends.length - 1]);
  return { labels,
    datasets: [
      { label: `Total return ${fmtPct(tr.total_change_pct)} (CAGR ${fmtPct(tr.cagr_pct)})`,
        data: tr.points.map((p) => p.value_pct) },
      { label: `${metricLabel} ${fmtPct(metricTotal)} (CAGR ${fmtPct(metricCagr)})`,
        data: tr.metric_points.map((p) => p.value_pct) },
    ] };
}
function longChartData(payload) {
  const series = ((payload && payload.series) || [])
    .filter((p) => p && Number.isFinite(p.value));
  if (series.length < 2) return null;
  return { labels: series.map((p) => p.label || isoShort(p.period_end)),
    data: series.map((p) => p.value) };
}
function readLineText(rl) {
  if (!rl) return "";
  const parts = [`Peak ${fmtMoney(rl.peak_value)} in ${isoShort(rl.peak_end)}`];
  if (rl.current_vs_peak_pct != null) parts.push(`now ${fmtPct(rl.current_vs_peak_pct)} vs peak`);
  parts.push(`longest rise ${rl.longest_rise_quarters} quarters, longest decline ${rl.longest_decline_quarters} quarters`);
  if (rl.biggest_jump) {
    parts.push(`biggest quarterly move ${fmtPct(rl.biggest_jump.pct)} (${isoShort(rl.biggest_jump.from_end)} → ${isoShort(rl.biggest_jump.to_end)})`);
  }
  return parts.join("; ") + ".";
}

// Draws the long chart from the cached payload, sliced to the
// selected range (1Y/3Y/5Y/All = last 4/12/20/all quarters).
// Slicing only — values are the payload's own. The read line
// describes the full series and says so when a range is sliced.
function paintLongRange(totalQuarters) {
  const wrap = $("chart-long-range");
  if (!wrap) return;
  wrap.hidden = !(totalQuarters > 4);
  wrap.querySelectorAll("[data-long-range]").forEach((btn) => {
    const n = Number(btn.dataset.longRange);
    btn.disabled = n > 0 && n >= totalQuarters;
    const on = n === longRangeQuarters;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-pressed", String(on));
  });
}
function drawLongChart() {
  const payload = longHistoryPayload;
  const label = longHistoryLabel || "Revenue";
  const lng = payload ? longChartData(payload) : null;
  if (!lng) {
    destroyChart("long"); setChartEmpty("long", true);
    show($("chart-long-read"), false);
    paintLongRange(0);
    return;
  }
  const total = lng.labels.length;
  const n = longRangeQuarters > 0 ? Math.min(longRangeQuarters, total) : total;
  const labels = lng.labels.slice(-n);
  const data = lng.data.slice(-n);
  setChartEmpty("long", false);
  makeChart("long", "bar", labels, [{ label, data,
    backgroundColor: data.map((v, i) => (v != null && v < 0) ? cc("neg")
      : i === labels.length - 1 ? cc("accent") : cc("accentSoft")),
    borderRadius: 6 }]);
  paintLongRange(total);
  const rl = $("chart-long-read");
  if (rl) {
    let text = readLineText(payload.read_line);
    if (text && n < total) text += ` Showing the last ${n} of ${total} quarters; the read above covers the full series.`;
    rl.textContent = text;
    show(rl, !!text);
  }
}
async function renderHistory(ticker) {
  if (!ticker || sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return;
  const metric = trendMetric;
  // Clear the previous company's vs/long charts up front; the
  // fetch below redraws them (synchronously on a cache hit).
  destroyChart("vs"); destroyChart("long");
  setChartEmpty("vs", true); setChartEmpty("long", true);
  show($("chart-long-read"), false);
  const key = `${ticker}:${metric}`;
  const label = HISTORY_LABELS[metric] || "Revenue";
  const vsTitle = $("chart-vs-metric");
  if (vsTitle) vsTitle.textContent = label.toLowerCase();
  const longTitle = $("chart-long-metric");
  if (longTitle) longTitle.textContent = label.toLowerCase();
  const apply = (payload) => {
    if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker || trendMetric !== metric) return; // stale
    const vs = vsChartData(payload, label);
    if (vs) {
      setChartEmpty("vs", false);
      makeChart("vs", "line", vs.labels, [
        { label: vs.datasets[0].label, data: vs.datasets[0].data,
          borderColor: cc("blue"), backgroundColor: "transparent", tension: 0.2, pointRadius: 0 },
        { label: vs.datasets[1].label, data: vs.datasets[1].data,
          borderColor: cc("violet"), backgroundColor: "transparent", tension: 0.2, pointRadius: 0 },
      ]);
    } else { destroyChart("vs"); setChartEmpty("vs", true); }
    longHistoryPayload = payload;
    longHistoryLabel = label;
    drawLongChart();
    setChartsVisible();
  };
  if (historyCache[key]) { apply(historyCache[key]); markSectionOk("history", ticker); return; }
  try {
    const resp = await elFetchTimeout(`${ORCHESTRATOR_URL}/history?ticker=${encodeURIComponent(ticker)}&metric=${encodeURIComponent(metric)}`);
    if (!resp.ok) throw new Error(`history ${resp.status}`);
    const payload = await resp.json();
    historyCache[key] = payload;
    apply(payload);
    markSectionOk("history", ticker);
  } catch {
    markSectionFailed("history", ticker);
    // Only clear if this ticker+metric is still what's on
    // screen; a newer render may already have drawn its charts.
    if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker || trendMetric !== metric) return;
    destroyChart("vs"); destroyChart("long");
    setChartEmpty("vs", true); setChartEmpty("long", true);
    show($("chart-long-read"), false);
  }
}

// [PHASE2-PURE:trendTableRows]
// Aligns three history series by period_end (newest first, max 8
// rows): revenue, EPS, operating margin (operating income / revenue
// for the same period only), QoQ revenue change vs the previous
// quarter. A missing quarter is null ("—" on render), never
// interpolated or carried forward. QoQ needs the prior quarter in
// the revenue series to be consecutive (70–110 days earlier); a
// gap yields null.
function trendTableRows(revSeries, epsSeries, opincSeries) {
  const byEnd = (series) => {
    const m = new Map();
    (series || []).forEach((p) => {
      if (p && p.period_end && typeof p.value === "number" && Number.isFinite(p.value)) m.set(p.period_end, p.value);
    });
    return m;
  };
  const rev = byEnd(revSeries), eps = byEnd(epsSeries), op = byEnd(opincSeries);
  const ends = [...new Set([...rev.keys(), ...eps.keys(), ...op.keys()])].sort().reverse().slice(0, 8);
  const revSorted = [...rev.keys()].sort();
  return ends.map((end) => {
    const r = rev.get(end), e = eps.get(end), o = op.get(end);
    let qoq = null;
    if (r !== undefined) {
      const i = revSorted.indexOf(end);
      if (i > 0) {
        const prevEnd = revSorted[i - 1];
        const gapDays = (new Date(end) - new Date(prevEnd)) / 86400000;
        const prev = rev.get(prevEnd);
        if (prev !== undefined && prev !== 0 && gapDays >= 70 && gapDays <= 110) {
          qoq = (r - prev) / Math.abs(prev) * 100;
        }
      }
    }
    let yoy = null;
    if (r !== undefined) {
      let best = null;
      for (const cand of revSorted) {
        const gap = (new Date(end) - new Date(cand)) / 86400000;
        if (gap >= 330 && gap <= 400 && (!best || Math.abs(gap - 365) < Math.abs(best.gap - 365))) {
          best = { cand, gap };
        }
      }
      if (best) {
        const prev = rev.get(best.cand);
        if (prev !== undefined && prev !== 0) yoy = (r - prev) / Math.abs(prev) * 100;
      }
    }
    return { period_end: end,
             revenue: r === undefined ? null : r,
             eps: e === undefined ? null : e,
             margin: (r !== undefined && o !== undefined && r !== 0) ? (o / r) * 100 : null,
             qoq, yoy };
  });
}
// [/PHASE2-PURE]

function quarterShortLabel(iso) {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(String(iso || ""));
  if (!m) return iso || "";
  return `${SHORT_MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

// Feature 12: recent filings card — fire-and-forget like
// ownership; renders when its fetch returns, stays hidden if the
// fetch fails or returns nothing usable.
async function renderFilings(ticker) {
  const sec = $("sec-filings");
  if (!sec || !ticker || !lastBriefing || lastBriefing.ticker !== ticker) return;
  show(sec, false);
  try {
    const resp = await elFetchTimeout(`${ORCHESTRATOR_URL}/filings?ticker=${encodeURIComponent(ticker)}`);
    if (!resp.ok) { markSectionFailed("filings", ticker); return; }
    const data = await resp.json();
    if (!data || data.error || !data.filings) { markSectionFailed("filings", ticker); return; }
    if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return; // stale
    const all = [...(data.filings["10-K"] || []), ...(data.filings["10-Q"] || []), ...(data.filings["8-K"] || [])]
      .sort((a, b) => String(b.filingDate || "").localeCompare(String(a.filingDate || "")));
    if (!all.length) { setHTML($("b-filings"), `<li class="meta">Checked just now — no 10-K/10-Q/8-K filings returned for ${esc(ticker)} in the current window. Empty, not failed.</li>`);
      show(sec, true); refreshJumpChips(); markSectionOk("filings", ticker); return; }
    setHTML($("b-filings"), all.map((f) => {
      const lag = f.reportDate && f.filingDate
        ? Math.round((new Date(`${f.filingDate}T00:00:00`) - new Date(`${f.reportDate}T00:00:00`)) / 86400000) : null;
      const lagTxt = lag !== null && lag >= 0 && lag <= 400 ? ` · filed ${lag}d after period end` : "";
      return `<li data-form="${esc(f.form)}"><strong>${esc(f.form)}</strong> · report ${esc(f.reportDate || "—")} · filed ${esc(f.filingDate || "—")}${lagTxt} · ${safeHttpUrl(f.url) ? `<a href="${esc(safeHttpUrl(f.url))}" target="_blank" rel="noopener">Open filing</a>` : "Open filing"}</li>`;
    }).join(""));
    const ff = $("filing-filters");
    if (ff) {
      const forms = [...new Set(all.map((f) => f.form).filter(Boolean))];
      ff.innerHTML = ["All", ...forms].map((fm) =>
        `<button type="button" class="analyst-filter${fm === "All" ? " is-on" : ""}" data-form-filter="${esc(fm)}" aria-pressed="${fm === "All"}">${esc(fm)} (${fm === "All" ? all.length : all.filter((f) => f.form === fm).length})</button>`).join("");
      ff.querySelectorAll("[data-form-filter]").forEach((btn) => btn.addEventListener("click", () => {
        ff.querySelectorAll("[data-form-filter]").forEach((b) => { b.classList.toggle("is-on", b === btn); b.setAttribute("aria-pressed", String(b === btn)); });
        document.querySelectorAll("#b-filings li").forEach((li) => { li.hidden = btn.dataset.formFilter !== "All" && li.dataset.form !== btn.dataset.formFilter; });
      }));
    }
    show(sec, true);
    refreshJumpChips();
    applyPendingSection();
    markSectionOk("filings", ticker);
  } catch { markSectionFailed("filings", ticker); }
}

// Feature 24: news around earnings — headlines ±7 days around
// the briefing's report date, linked and dated, no summary.
// The route derives the report date itself (the Briefing
// schema does not carry it). An empty list hides the card.
// Headlines are the publishers' words — never cited as
// briefing sources, and no number is ever pulled from one.
async function renderNews(ticker) {
  const sec = $("sec-news");
  if (!sec || !ticker || !lastBriefing || lastBriefing.ticker !== ticker) return;
  show(sec, false);
  try {
    const resp = await elFetchTimeout(`${ORCHESTRATOR_URL}/news?ticker=${encodeURIComponent(ticker)}`);
    if (!resp.ok) { markSectionFailed("news", ticker); return; }
    const data = await resp.json();
    if (!data || data.error) { markSectionFailed("news", ticker); return; }
    if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return; // stale
    const rows = data.news || [];
    if (!rows.length) { setHTML($("b-news"), `<li class="meta">Checked just now — no headlines returned around ${esc(ticker)} earnings. Empty, not failed.</li>`);
      show(sec, true); markSectionOk("news", ticker); return; }
    setHTML($("b-news"), rows.map((n) =>
      `<li>${safeHttpUrl(n.url) ? `<a href="${esc(safeHttpUrl(n.url))}" target="_blank" rel="noopener">${esc(n.title)}</a>` : esc(n.title)} — ${esc(n.publisher || "—")} · ${esc(n.published || "—")}</li>`).join(""));
    show(sec, true);
    markSectionOk("news", ticker);
  } catch { markSectionFailed("news", ticker); }
}

// Feature 13: quarter trend table — three history series in
// parallel, aligned by period end. The whole card hides if any
// fetch fails; a metric missing for a quarter shows "—".
async function renderTrendTable(ticker) {
  const sec = $("sec-trend-table");
  if (!sec || !ticker || !lastBriefing || lastBriefing.ticker !== ticker) return;
  show(sec, false);
  const fetchHist = async (m) => {
    try {
      const r = await elFetchTimeout(`${ORCHESTRATOR_URL}/history?ticker=${encodeURIComponent(ticker)}&metric=${encodeURIComponent(m)}`);
      return r.ok ? r.json() : null;
    } catch { return null; }
  };
  const [rev, eps, op] = await Promise.all([
    fetchHist("total_revenue"), fetchHist("gaap_eps"), fetchHist("operating_income"),
  ]);
  if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return; // stale
  if (!rev || !eps || !op || rev.error || eps.error || op.error) { markSectionFailed("trend", ticker); return; }
  const rows = trendTableRows(rev.series, eps.series, op.series);
  if (!rows.length) { markSectionOk("trend", ticker); return; }
  const fmtEps = (v) => (v == null ? "—" : `$${v.toFixed(2)}`);
  const fmtMargin = (v) => (v == null ? "—" : `${v.toFixed(1)}%`);
  setHTML($("b-trend-table"),
    `<thead><tr><th scope="col">Quarter</th><th scope="col">Revenue</th><th scope="col">EPS</th><th scope="col">Operating margin</th><th scope="col">QoQ revenue</th><th scope="col">YoY revenue</th></tr></thead><tbody>` +
    rows.map((r) =>
      `<tr><td>Q ended ${esc(quarterShortLabel(r.period_end))}</td><td>${esc(fmtMoney(r.revenue))}</td><td>${esc(fmtEps(r.eps))}</td><td>${esc(fmtMargin(r.margin))}</td><td>${esc(fmtPct(r.qoq))}</td><td>${esc(fmtPct(r.yoy))}</td></tr>`).join("") +
    `</tbody>`);
  let trendCsvBtn = sec.querySelector(".trend-csv-btn");
  if (!trendCsvBtn) {
    trendCsvBtn = document.createElement("button");
    trendCsvBtn.type = "button";
    trendCsvBtn.className = "btn-secondary trend-csv-btn";
    trendCsvBtn.textContent = "CSV";
    sec.appendChild(trendCsvBtn);
  }
  trendCsvBtn.onclick = () => downloadCsv(`${ticker}-quarter-trend.csv`,
    [["Quarter ended", "Revenue", "EPS", "Operating margin %", "QoQ revenue %", "YoY revenue %"],
     ...rows.map((r) => [r.period_end, r.revenue ?? "", r.eps ?? "",
       r.margin == null ? "" : Math.round(r.margin * 10) / 10,
       r.qoq == null ? "" : Math.round(r.qoq * 10) / 10,
       r.yoy == null ? "" : Math.round(r.yoy * 10) / 10])]);
  show(sec, true);
  markSectionOk("trend", ticker);
}

// Feature 14: dividend card — last 4 Cash dividends + trailing
// yield, from the Orchestrator's /dividends route. Hides when the
// company pays none, when the fetch fails, or when the ticker
// changes mid-flight. The yield line hides when the close is
// missing; the next declared ex-date never enters the sum.
async function renderDividends(ticker) {
  const sec = $("chart-dividend-card");
  if (!sec || !ticker || !lastBriefing || lastBriefing.ticker !== ticker) return;
  show(sec, false);
  try {
    const resp = await elFetchTimeout(`${ORCHESTRATOR_URL}/dividends?ticker=${encodeURIComponent(ticker)}`);
    if (!resp.ok) { markSectionFailed("dividends", ticker); return; }
    const data = await resp.json();
    if (!data || data.error) { markSectionFailed("dividends", ticker); return; }
    if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return; // stale
    const rows = data.rows || [];
    if (!rows.length) { markSectionOk("dividends", ticker); return; }
    const fmtAmt = (v) => (Number.isFinite(Number(v)) ? `$${Number(v).toFixed(2)}` : "—");
    setHTML($("b-dividends"),
      `<thead><tr><th scope="col">Ex-date</th><th scope="col">Amount</th><th scope="col">Pay date</th></tr></thead><tbody>` +
      rows.map((r) =>
        `<tr><td>${esc(r.ex_date || "—")}</td><td>${fmtAmt(r.amount)}</td><td>${esc(r.pay_date || "—")}</td></tr>`).join("") +
      `</tbody>`);
    const y = $("b-dividend-yield");
    if (data.trailing_yield != null && Number.isFinite(Number(data.trailing_yield))) {
      const close = Number.isFinite(Number(data.last_close)) ? ` ÷ last close ${fmtAmt(data.last_close)}` : "";
      setText(y, `Trailing yield: ${Number(data.trailing_yield).toFixed(1)}% (sum of last 4 dividends${close})`);
      y.hidden = false;
    } else { y.hidden = true; }
    const n = $("b-dividend-next");
    if (data.next_ex_date) {
      setText(n, `Next ex-date (declared): ${esc(data.next_ex_date.ex_date || "—")} — ${fmtAmt(data.next_ex_date.amount)}`);
      n.hidden = false;
    } else { n.hidden = true; }
    show(sec, true);
    markSectionOk("dividends", ticker);
  } catch { markSectionFailed("dividends", ticker); }
}

// Feature 15: shareholder yield card — (trailing buybacks +
// trailing dividends) / market cap, all three inputs shown so
// the ratio can be rechecked by hand. A null payload (any input
// missing) hides the card, like the dividend card hides on
// empty rows.
async function renderShareholderYield(ticker) {
  const sec = $("chart-yield-card");
  if (!sec || !ticker || !lastBriefing || lastBriefing.ticker !== ticker) return;
  show(sec, false);
  try {
    const resp = await elFetchTimeout(`${ORCHESTRATOR_URL}/shareholder-yield?ticker=${encodeURIComponent(ticker)}`);
    if (!resp.ok) { markSectionFailed("yield", ticker); return; }
    const data = await resp.json();
    if (!data || data.error) { markSectionFailed("yield", ticker); return; }
    if (data.shareholder_yield == null) { markSectionOk("yield", ticker); return; } // loaded, input missing = empty
    if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return; // stale
    setText($("b-yield-value"), `Shareholder yield: ${Number(data.shareholder_yield).toFixed(1)}%`);
    setText($("b-yield-inputs"),
      `Buybacks (trailing 4 quarters): ${fmtMoney(data.buybacks_trailing_usd)} · Dividends (trailing 4 quarters): ${fmtMoney(data.dividends_trailing_usd)} · Market cap: ${fmtMoney(data.market_cap_usd)}`);
    const n = $("b-yield-note");
    if (data.approximation_note) { setText(n, data.approximation_note); n.hidden = false; }
    else { n.hidden = true; }
    show(sec, true);
    markSectionOk("yield", ticker);
  } catch { markSectionFailed("yield", ticker); }
}

// Feature 20: past earnings reactions table — the close around
// each of the last four earnings reports. A quarter with no
// close after the report date yet shows "—" for Close after
// and Change %. Fewer than 2 rows hides the card; omitted
// quarters are named in the footer.
async function renderPastReactions(ticker) {
  const sec = $("sec-past-reactions");
  if (!sec || !ticker || !lastBriefing || lastBriefing.ticker !== ticker) return;
  show(sec, false);
  try {
    const resp = await elFetchTimeout(`${ORCHESTRATOR_URL}/past-reactions?ticker=${encodeURIComponent(ticker)}`);
    if (!resp.ok) { markSectionFailed("past-reactions", ticker); return; }
    const data = await resp.json();
    if (!data || data.error) { markSectionFailed("past-reactions", ticker); return; }
    if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return; // stale
    const rows = data.rows || [];
    if (rows.length < 2) { markSectionOk("past-reactions", ticker); return; }
    const fmtClose = (v) => (v == null ? "—" : `$${Number(v).toFixed(2)}`);
    const fmtChg = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${Number(v).toFixed(1)}%`);
    setHTML($("b-past-reactions"),
      `<thead><tr><th scope="col">Quarter ended</th><th scope="col">Report date</th><th scope="col">Close before</th><th scope="col">Close after</th><th scope="col">Change %</th></tr></thead><tbody>` +
      rows.map((r) =>
        `<tr><td>${esc(r.quarter_end || "—")}</td><td>${esc(r.report_date || "—")}</td><td>${fmtClose(r.close_before)}</td><td>${fmtClose(r.close_after)}</td><td>${fmtChg(r.change_pct)}</td></tr>`).join("") +
      `</tbody>`);
    const statsEl = $("b-past-reactions-stats");
    if (statsEl) {
      const chg = rows.map((r) => Number(r.change_pct)).filter(Number.isFinite);
      if (chg.length >= 2) {
        const pos = chg.filter((v) => v > 0).length;
        const meanAbs = chg.reduce((s, v) => s + Math.abs(v), 0) / chg.length;
        setText(statsEl, `From the ${chg.length} reactions shown: ${pos} of ${chg.length} positive (${Math.round(100 * pos / chg.length)}%), average move ${meanAbs.toFixed(1)}%, range ${Math.min(...chg).toFixed(1)}% to +${Math.max(...chg).toFixed(1)}%. Past reactions do not predict the next one.`);
        statsEl.hidden = false;
      } else statsEl.hidden = true;
    }
    const f = $("b-past-reactions-footer");
    const omitted = data.omitted ? ` ${data.omitted} quarter${data.omitted === 1 ? "" : "s"} omitted (no earnings 8-K identified).` : "";
    setText(f, `Regular-session closes from Nasdaq (free, unadjusted — a split or large dividend between the two days can distort the move). Daily closes cannot show the after-hours move.${omitted}`);
    f.hidden = false;
    show(sec, true);
    markSectionOk("past-reactions", ticker);
  } catch { markSectionFailed("past-reactions", ticker); }
}

// Feature 16: cash-return chart data — buybacks + dividends per
// quarter. Quarters are the buyback series' quarters (up to 12,
// newest last); a dividend belongs to the quarter whose window
// (previous buyback period_end, this period_end] its ex-date
// falls in. The dividends segment uses the nearest shares-series
// period <= the quarter end; with no such period the segment is
// omitted and the quarter is flagged. A quarter with neither
// segment is omitted from the chart (never drawn as zero). Fewer
// than 2 quarters with any data hides the card.
function cashReturnQuarters(buybacksSeries, sharesSeries, dividendRows) {
  const bb = (buybacksSeries || []).filter((p) => p && Number.isFinite(Number(p.value)) && /^\d{4}-\d{2}-\d{2}$/.test(p.period_end || ""))
    .sort((a, b) => String(a.period_end).localeCompare(String(b.period_end)));
  if (!bb.length) return null;
  const shares = (sharesSeries || []).filter((p) => p && Number.isFinite(Number(p.value)) && /^\d{4}-\d{2}-\d{2}$/.test(p.period_end || ""))
    .sort((a, b) => String(a.period_end).localeCompare(String(b.period_end)));
  const divs = (dividendRows || []).filter((r) => r && Number.isFinite(Number(r.amount)) && /^\d{4}-\d{2}-\d{2}$/.test(r.ex_date || ""))
    .sort((a, b) => String(a.ex_date).localeCompare(String(b.ex_date)));
  const built = bb.map((q, i) => {
    const end = q.period_end;
    const prev = i > 0 ? bb[i - 1].period_end : null;
    const start = prev || new Date(new Date(end + "T00:00:00Z").getTime() - 100 * 86400000).toISOString().slice(0, 10);
    const perShare = divs.filter((d) => d.ex_date > start && d.ex_date <= end)
      .reduce((s, d) => s + Number(d.amount), 0);
    let sharesForQ = null;
    for (const s of shares) { if (s.period_end <= end) sharesForQ = Number(s.value); else break; }
    const dividendsUsd = perShare > 0 && sharesForQ != null ? perShare * sharesForQ : null;
    const dividendsOmitted = perShare > 0 && sharesForQ == null;
    return { period_end: end, buybacks_usd: Number(q.value), dividends_usd: dividendsUsd, dividends_omitted: dividendsOmitted };
  });
  const window = built.slice(-12);
  let omitted = 0;
  const quarters = window.filter((q) => {
    if (!q.buybacks_usd && q.dividends_usd == null) { omitted++; return false; }
    return true;
  });
  if (quarters.length < 2) return null;
  return { quarters, omitted };
}

async function renderCashReturn(ticker) {
  const sec = $("chart-cashreturn-card");
  if (!sec || !ticker || !lastBriefing || lastBriefing.ticker !== ticker) return;
  show(sec, false);
  destroyChart("cashreturn");
  const fetchHist = async (m) => {
    try {
      const r = await elFetchTimeout(`${ORCHESTRATOR_URL}/history?ticker=${encodeURIComponent(ticker)}&metric=${encodeURIComponent(m)}`);
      return r.ok ? r.json() : null;
    } catch { return null; }
  };
  const fetchDivs = async () => {
    try {
      const r = await elFetchTimeout(`${ORCHESTRATOR_URL}/dividends?ticker=${encodeURIComponent(ticker)}`);
      return r.ok ? r.json() : null;
    } catch { return null; }
  };
  const [bb, sh, dv] = await Promise.all([fetchHist("buybacks"), fetchHist("shares_outstanding"), fetchDivs()]);
  if (sampleActive || !lastBriefing || lastBriefing.ticker !== ticker) return; // stale
  if (!bb || !sh || !dv || bb.error || sh.error || dv.error) { markSectionFailed("cashreturn", ticker); return; }
  const built = cashReturnQuarters(bb.series, sh.series, dv.rows);
  if (!built) { markSectionOk("cashreturn", ticker); return; }
  const labels = built.quarters.map((q) => quarterLabel(q.period_end));
  const bbData = built.quarters.map((q) => q.buybacks_usd / 1e9);
  const dvData = built.quarters.map((q) => q.dividends_usd == null ? null : q.dividends_usd / 1e9);
  setChartEmpty("cashreturn", false);
  makeChart("cashreturn", "bar", labels, [
    { label: "Buybacks ($B)", data: bbData,
      backgroundColor: bbData.map((v) => (v != null && v < 0) ? cc("neg") : cc("blue")) },
    { label: "Dividends ($B)", data: dvData,
      backgroundColor: dvData.map((v) => (v != null && v < 0) ? cc("neg") : cc("amber")) },
  ], {
    scales: { x: { stacked: true }, y: { stacked: true, ticks: { callback: (v) => `$${v}B` } } },
    plugins: { tooltip: { callbacks: { label: (ctx) => {
      const q = built.quarters[ctx.dataIndex];
      const seg = ctx.datasetIndex === 0
        ? `Buybacks: ${fmtMoney(q.buybacks_usd)}`
        : `Dividends: ${q.dividends_usd == null ? "—" : fmtMoney(q.dividends_usd)}`;
      const total = q.buybacks_usd + (q.dividends_usd || 0);
      const flag = q.dividends_omitted && ctx.datasetIndex === 0
        ? " (dividends segment omitted — no share count for this quarter)" : "";
      return `${seg} · Total: ${fmtMoney(total)}${flag}`;
    } } } },
  });
  const foot = $("b-cashreturn-footer");
  const parts = ["Dividends per quarter = per-share dividends in the quarter × the nearest reported share count at or before the quarter end — an approximation."];
  if (built.omitted) parts.push(`${built.omitted} quarter${built.omitted === 1 ? "" : "s"} with no buybacks or dividends are not shown.`);
  setText(foot, parts.join(" "));
  foot.hidden = false;
  show(sec, true);
  markSectionOk("cashreturn", ticker);
}

// Feature 18: the units block is N-way — one line per company,
// "—" for a company missing an input, and the block still
// renders when at least two companies have values (for the 2-way
// case that is the same as before: both must have values).
async function renderUnitEconomics(tickers) {
  const box = $("comparison-units");
  if (!box) return;
  const fetchHist = async (t, m) => {
    try {
      const r = await elFetchTimeout(`${ORCHESTRATOR_URL}/history?ticker=${encodeURIComponent(t)}&metric=${encodeURIComponent(m)}`);
      return r.ok ? r.json() : null;
    } catch { return null; }
  };
  const pairKey = tickers.join("|");
  const payloads = await Promise.all(tickers.flatMap((t) => [fetchHist(t, "total_revenue"), fetchHist(t, "headcount")]));
  // Stale guard: only draw for the comparison still on screen.
  if (sampleActive || !lastComparison
      || lastComparison.briefings.map((b) => b.ticker).join("|") !== pairKey) return;
  const perEmployee = (rev, hc) => {
    const r = rev && rev.series && rev.series.length ? rev.series[rev.series.length - 1] : null;
    const h = hc && hc.series && hc.series.length ? hc.series[hc.series.length - 1] : null;
    if (!r || !h || !h.value) return null;
    return { value: r.value / h.value, revLabel: r.label, revValue: r.value,
      hcLabel: h.label, hcValue: h.value };
  };
  const values = tickers.map((t, i) => perEmployee(payloads[i * 2], payloads[i * 2 + 1]));
  const have = values.filter((v) => v != null).length;
  if (have < 2) { show(box, false); box.innerHTML = ""; return; }
  const lines = tickers.map((t, i) => {
    const v = values[i];
    if (!v) return `${esc(t)}: —`;
    return `${esc(t)}: ${fmtMoney(v.value)} revenue per employee — ${fmtMoney(v.revValue)} revenue (${esc(v.revLabel)}) ÷ ${esc(Number(v.hcValue).toLocaleString())} employees (${esc(v.hcLabel)}).`;
  });
  box.innerHTML = `<h4>Per unit</h4><p class="body-text">${lines.join("<br>")}</p>`
    + `<p class="meta">Revenue is the latest quarterly XBRL figure; headcount is the latest DEI-tagged 10-K figure. The block shows when at least two companies have both inputs; a company missing one shows "—".</p>`;
  show(box, true);
}

// B7: private per-briefing notes (this browser only).
function renderNoteCard(b) {
  if (sampleActive || !b || !b.ticker) return;
  const anchor = $("sec-watch");
  let cardEl = document.querySelector(".note-card");
  if (!cardEl) {
    if (!anchor || !anchor.parentNode) return;
    cardEl = document.createElement("section");
    cardEl.className = "card note-card";
    anchor.parentNode.insertBefore(cardEl, anchor.nextSibling);
  } else if (anchor && cardEl.previousElementSibling !== anchor) {
    anchor.parentNode.insertBefore(cardEl, anchor.nextSibling);
  }
  const key = `el:note:${b.ticker}:${b.quarter_label || ""}`;
  let saved = "";
  try { saved = localStorage.getItem(key) || ""; } catch {}
  cardEl.hidden = false;
  cardEl.innerHTML = `<h3>Private notes</h3>`
    + `<p class="meta">Saved in this browser only — never sent anywhere.</p>`
    + `<textarea class="note-textarea" rows="4" aria-label="Private notes for ${esc(b.ticker)} ${esc(b.quarter_label || "")}" placeholder="Your notes on this briefing…"></textarea>`
    + `<p class="meta"><span class="note-count"></span> `
    + `<button type="button" class="btn-secondary note-clear">Clear notes</button></p>`;
  const ta = cardEl.querySelector(".note-textarea");
  const count = cardEl.querySelector(".note-count");
  ta.value = saved;
  const paintCount = () => { count.textContent = `${ta.value.length} characters`; };
  paintCount();
  let timer = null;
  ta.addEventListener("input", () => {
    paintCount();
    clearTimeout(timer);
    timer = setTimeout(() => { try { localStorage.setItem(key, ta.value); } catch {} }, 300);
  });
  cardEl.querySelector(".note-clear").addEventListener("click", () => {
    if (!window.confirm("Clear your private notes for this briefing?")) return;
    ta.value = "";
    paintCount();
    try { localStorage.removeItem(key); } catch {}
    ta.focus({ preventScroll: true });
  });
}
function render(b) {
  sampleActive = false;
  setRunFailed(false);
  setProvisionalBanners(null);
  closePopover(false);
  lastBriefing = b;
  // Undo sample-preview state: drop its banner and Critic log,
  // restore the approved badge and compare box (sample hides
  // both; nothing else re-shows them).
  const sampleBanner = $("sample-preview-banner");
  if (sampleBanner) sampleBanner.remove();
  renderCriticLog(b);
  const criticBadge = $("b-critic-badge");
  const withheld = withheldInfo(b);
  if (criticBadge) criticBadge.textContent = withheld
    ? (withheld.count != null ? `Critic approved · ${withheld.count} withheld` : "Critic approved · claims withheld")
    : "Critic approved";
  // A18: banner under the verdict (created once, guarded).
  try {
    let wBanner = $("b-withheld-banner");
    if (!wBanner) {
      const verdictEl = $("b-verdict");
      if (verdictEl && verdictEl.parentNode) {
        wBanner = document.createElement("p");
        wBanner.id = "b-withheld-banner";
        wBanner.className = "withheld-banner";
        wBanner.setAttribute("role", "status");
        verdictEl.parentNode.insertBefore(wBanner, verdictEl.nextSibling);
      }
    }
    if (wBanner) {
      wBanner.hidden = !withheld;
      wBanner.textContent = withheld
        ? (withheld.count != null
          ? `Critic approved this briefing with ${withheld.count} flagged claim${withheld.count === 1 ? "" : "s"} withheld — only the verified subset is shown.`
          : "Critic approved this briefing with flagged claims withheld — only the verified subset is shown.")
        : "";
    }
  } catch {}
  show($("compare-box"), true);
  // Round 19:06: sample hides the actions row (its Download/Copy
  // would act on the previous live briefing) and the Compare
  // jump chip; a live render restores both.
  show($("briefing-actions"), true);
  show($("briefing-jump"), true);
  refreshJumpChips();
  renderFacts = lastScoutFacts;
  renderQuarterPicker(b.quarter_label);
  // Feature 7: the tab names the company and quarter it shows.
  document.title = `${b.ticker} ${b.quarter_label} — Critic-approved briefing · Earnings Ledger`;
  setText($("b-ticker"), b.ticker);
  setHTML($("b-logo"), logoImg(b.ticker, "logo-img logo-header"));
  setText($("b-quarter"), b.quarter_label);
  // Feature 2: the verdict's first glossary term per render gets
  // a dotted underline + button (same shared popover as claims).
  setHTML($("b-verdict"), glossifyHtml(esc(String(b.verdict || "").trim() || "No verdict was returned — see the verified claims below."), new Set()));
  wireGlossButtons($("b-verdict"));
  // Feature 3: the find box rides with the article; a new render
  // resets its state (a stale query would count the old briefing).
  show($("briefing-find"), true);
  resetFind();
  try { renderFindQueries(); } catch {}
  // Takeaways (Batch 29): derived only from this briefing's own
  // verified claims and drivers — no new model call, no new cost.
  // Unlike the checked line, these need no fresh run: a cache
  // restore recomputes the same bullets from the stored briefing.
  const takeaways = takeawaysFor(b);
  show($("sec-takeaways"), takeaways.length > 0);
  setHTML($("b-takeaways"), takeaways.map((t) => `<li>${esc(t)}</li>`).join(""));
  // Claim values are percentages; the raw float (8.868501529051978)
  // is an internal artifact, so round to the one decimal the claim
  // text itself uses. The RAW derivation is kept here (with its
  // "from facts …" suffix): parseClaim strips that suffix for
  // display, and the popover matches sources against it — so the
  // display never shows internal fact IDs, but the trace survives.
  // Same claim blocks as the Analyst card, so the record matches
  // what the card showed.
  const briefingClaims = (b.table || []).map((row) => ({
    text: row.claim, value: row.value,
    derivation: String(row.derivation || ""),
  }));
  lastAnalystClaims = briefingClaims;
  renderAnalyst("briefing", briefingClaims, $("b-table"), "", lastScoutFacts, { ticker: b.ticker, quarter: b.quarter_label });
  updateAllCharts(b.quarter_label);
  renderBeatMissBadge(briefingClaims);
  // The checked line belongs to a fresh run only: render() also
  // serves cache restores, where no check happened this visit,
  // so it starts hidden here and the run's completion site
  // shows it with that run's time (Batch 19).
  show($("b-checked"), false);
  const drivers = b.drivers || [];
  show($("sec-drivers"), drivers.length > 0);
  setHTML($("b-drivers"), drivers.map((d) => `<li>${esc(d)}</li>`).join(""));
  renderKpis(b.kpis, b.kpi_source_url);
  renderFinePrint(b.fine_print);
  show($("sec-diagram"), !!b.diagram);
  setHTML($("b-diagram"), b.diagram ? diagramSvg(b.diagram) : "");
  if (!partialBriefingActive) clearStoredRun(); // partial keeps resume id
  beginSectionTracking(b.ticker);
  renderOwnership(b.ticker);
  renderHistory(b.ticker);
  renderFilings(b.ticker);
  renderNews(b.ticker);
  renderTrendTable(b.ticker);
  renderDividends(b.ticker);
  renderShareholderYield(b.ticker);
  renderPastReactions(b.ticker);
  renderCashReturn(b.ticker);
  show($("sec-market"), Boolean(b.market_reaction));
  setText($("b-reaction"), b.market_reaction || "");
  setHTML($("b-story"), storyHtml(b.story || "", b));
  const storyStatCount = renderStoryStats(b);
  // Sections the structured story now carries are not repeated
  // below it — but only the ones it actually absorbed: drivers /
  // watch hide when their block is in the story, takeaways when
  // the pull-stats tiles replaced them. An empty story hides
  // nothing.
  const storyKeys = new Set(storyBlocks(b.story || "", b).filter((x) => x.type === "list").map((x) => x.key));
  if (String(b.story || "").trim()) {
    if (storyKeys.has("drivers")) show($("sec-drivers"), false);
    if (storyKeys.has("watch")) show($("sec-watch"), false);
    if (takeaways.length > 0 && storyStatCount >= takeaways.length) show($("sec-takeaways"), false);
  }
  const aiFailed = /failed|failure|fallback|unavailable|timeout/i.test(String(b.story_model || ""));
  setText($("b-model"), humanizeModel(b.story_model)
    + (aiFailed ? " — AI summary failed checks; deterministic summary shown" : ""));
  const modelEl = $("b-model"); if (modelEl) modelEl.title = String(b.story_model || "");
  show($("b-model-line"), Boolean(b.story_model));
  setHTML($("b-sources"), (b.sources || []).length ? (b.sources || []).map((s) => {
    const label = esc(s.publisher || "Source");
    return safeHttpUrl(s.url) ? `<li><a href="${esc(safeHttpUrl(s.url))}" target="_blank" rel="noopener">${label}</a></li>`
                 : `<li>${label}</li>`;
  }).join("") : `<li>No sources were returned for this briefing — run it again for filing links before relying on these figures.</li>`);
  setText($("b-trace"), b.trace_id || ""); show($("b-trace-line"), Boolean(b.trace_id));
  // The Analyst copies pack.missing into risks, so tool notes (the
  // absent price feed, in the cloud build) arrive inside
  // guidance_and_watch. They are honest data notes, not guidance,
  // so show them under their own heading instead of hiding them.
  const isNote = (w) => /No module named|failed:/.test(w);
  const watch = (b.guidance_and_watch || []).filter((w) => !isNote(w));
  const notes = (b.guidance_and_watch || []).filter(isNote);
  show($("sec-watch"), watch.length > 0 && !storyKeys.has("watch"));
  setHTML($("b-watch"), watch.map((w) => `<li>${esc(w)}</li>`).join(""));
  show($("sec-notes"), notes.length > 0);
  setHTML($("b-notes"), notes.map((w) => `<li>${esc(w)}</li>`).join(""));
  // Shareable link: if the run fell back to a different quarter
  // than requested (an unrecognized label falls back to the most
  // recent quarter server-side), the URL must name the briefing
  // actually shown, not the request — otherwise a shared link
  // replays the fallback and still names the wrong quarter
  // (Nov 5, 2026: NVDA's URL said "quarter ended 2025-07-27"
  // while the page showed 2026-07-26).
  if (currentQuarter && b.quarter_label && b.quarter_label !== currentQuarter) {
    try {
      const url = new URL(location.href);
      url.searchParams.set("quarter", b.quarter_label);
      history.replaceState(null, "", url);
      currentQuarter = b.quarter_label;
    } catch { /* URL sharing is best-effort */ }
  }
  try { renderNovel(b); } catch {}
  show($("briefing"), true);
  show($("glance-card"), true);
  const printHeader = $("print-header");
  if (printHeader) printHeader.textContent = `Earnings Ledger — ${b.ticker} · ${b.quarter_label} · generated ${new Date().toLocaleDateString()}`;
  try { renderNoteCard(b); } catch {}
  collapseRunDetails(false);
  setText($("focus-title"), `${b.ticker} — ${b.quarter_label}`);
  const ft = $("focus-title"); if (ft) ft.title = `${b.ticker} — ${b.quarter_label}`;
  setText($("focus-status"), "Briefing ready — Critic approved");
  refreshJumpChips();
  const jumpedToSection = applyPendingSection();
  // Only async sections (ownership/filings) may still land after
  // render; anything else unresolved now will never resolve for
  // this briefing, so it must not jump a later one.
  if (!jumpedToSection && pendingSection
      && pendingSection !== "ownership" && pendingSection !== "sec-filings") {
    pendingSection = "";
  }
  observeReveal(document);
  if (!jumpedToSection && document.body.classList.contains("focus-mode")) {
    window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
    const v = $("b-verdict");
    if (v) v.focus({ preventScroll: true });
  }
}



// ---- Company-name search (Cloudflare AI Search) ----
// The namespace public endpoint searches ONLY the "companies"
// instance (allowlisted server-side), rate-limited to 60/min
// and host-locked to this site. Search runs on button/Enter
// only — never per keystroke — and results are cached per
// query for the session, so the free query pool (1,000
// semantic/month) is never burned by typing.
//
// Response shape, confirmed by a live probe Nov 2, 2026
// ("Apple" query): {success, result: {query_kind,
// search_query, chunks: [{text, item: {key: <page URL>},
// score, instance_id, ...}]}}. The ticker comes from the
// chunk's page URL (/companies/<TICKER>) or from "Ticker:
// XXX" in its text; the directory-index chunk matches neither
// and is skipped. Chunks arrive score-ordered; the first
// matches are shown, the user picks. If the shape ever
// changes, this parser is the one place to fix.
const SEARCH_URL = "https://ns-cc6b2129-061a-495e-bfa6-d2a47919f37a.search.ai.cloudflare.com/search";
const LOG_URL = "https://mesh-search-log-proof.tejpreetsingh1988.workers.dev";

// Fire-and-forget: saving a search must never break or slow a search.
// Rows store only the query text, the picked ticker, and a timestamp.
function logSearch(query, ticker) {
  try {
    elFetchTimeout(LOG_URL + "/log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, ticker: ticker || null }),
    }).catch(() => {});
  } catch { /* logging never breaks search */ }
}
const searchCache = new Map();
// Batch 63: the in-flight AI search, abortable — a newer search
// cancels the old one instead of queueing behind a lock.
let searchAbort = null;

function itemText(item) {
  if (!item || typeof item !== "object") return "";
  for (const key of ["content", "text", "snippet", "response_text"]) {
    if (typeof item[key] === "string" && item[key]) return item[key];
  }
  return "";
}

function itemSource(item) {
  if (!item || typeof item !== "object") return "";
  if (item.item && typeof item.item.key === "string" && item.item.key) return item.item.key;
  const meta = item.metadata || {};
  for (const key of ["url", "source", "filename", "key", "name"]) {
    if (typeof item[key] === "string" && item[key]) return item[key];
    if (typeof meta[key] === "string" && meta[key]) return meta[key];
  }
  return "";
}

function matchFromItem(item) {
  const text = itemText(item);
  const source = itemSource(item);
  const urlMatch = source.match(/\/companies\/([A-Z]{1,5})\b/);
  const textMatch = text.match(/Ticker:\s*([A-Z]{1,5})\b/);
  const ticker = (urlMatch && urlMatch[1]) || (textMatch && textMatch[1]);
  if (!ticker) return null;
  const heading = text.match(/#\s*([^#\n(]+?)\s*\(\s*[A-Z]{1,5}\s*\)/);
  const name = heading ? heading[1].trim() : ticker;
  return { ticker, name };
}

// Company logos (Batch 10): Parqet's ticker-keyed logo
// endpoint — no key, no domain mapping, crisp SVG for
// every directory ticker tested (AAPL, DDOG, RBLX, KR,
// SO, NEE, MAR, HLT, CMG, DUK all 200). An unknown
// ticker 404s cleanly, so onerror swaps in a muted
// initials tile instead of a broken image — the page
// never shows a missing-logo icon.
function logoUrl(ticker) {
  return `https://assets.parqet.com/logos/symbol/${encodeURIComponent(ticker)}`;
}

function logoImg(ticker, cls) {
  const t = String(ticker || "").toUpperCase();
  return `<img src="${logoUrl(t)}" alt="" class="${cls}" width="28" height="28" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-logo-ticker="${esc(t)}">`;
}
function logoCheckLoaded(img, ticker) {
  if (!img || !img.complete || img.naturalWidth < 4 || img.naturalHeight < 4) {
    logoFallback(img, ticker);
  }
}
function logoFallback(img, ticker) {
  if (!img || !img.parentNode) return;
  const t = String(ticker || "").toUpperCase();
  const span = document.createElement("span");
  span.className = img.className.replace("logo-img", "logo-initials") + " logo-monogram-neutral";
  span.textContent = t.slice(0, 2) || "?";
  // Neutral monogram (no inline rainbow): colour comes from the
  // .logo-monogram-neutral class so it follows the theme.
  span.setAttribute("aria-hidden", "true");
  img.replaceWith(span);
}

// Delegated logo load/error handling (capture phase: load/error
// do not bubble). Replaces inline onload/onerror attributes; the
// fallback behaviour is unchanged. A DOMContentLoaded sweep covers
// any static logo that finished (or failed) before insertion.
if (typeof document !== "undefined" && !document.__elLogoDelegated) {
  document.__elLogoDelegated = true;
  const logoTarget = (e) => (e.target && e.target.tagName === "IMG" && e.target.dataset && e.target.dataset.logoTicker) ? e.target : null;
  document.addEventListener("load", (e) => { const img = logoTarget(e); if (img) logoCheckLoaded(img, img.dataset.logoTicker); }, true);
  document.addEventListener("error", (e) => { const img = logoTarget(e); if (img) logoFallback(img, img.dataset.logoTicker); }, true);
  const sweepLogos = () => document.querySelectorAll("img[data-logo-ticker]").forEach((img) => {
    if (img.complete && (img.naturalWidth < 4 || img.naturalHeight < 4)) logoFallback(img, img.dataset.logoTicker);
  });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", sweepLogos);
  else sweepLogos();
}

function renderSearchResults(matches, query, fallback = false) {
  const box = $("company-results");
  announceSearch("company-results", matches.length, query);
  if (!matches.length) {
    box.innerHTML = fallback
      ? `<p class="search-empty">No company matched "${esc(query)}" in the index or the directory — try a different spelling, `
        + `or a ticker like GOOGL (each company page carries its ticker).</p>`
      : `<p class="search-empty">No company matched "${esc(query)}" — try a different spelling, `
        + `or a ticker like GOOGL (each company page carries its ticker).</p>`;
    // Feature 8: a mistyped name still lands on the right company.
    // Suggestions come from the local directory only (already
    // loaded by the time a search runs) and are NEVER
    // search-logged — clicking one runs the briefing directly.
    const suggestions = didYouMean(query, directoryCache || []);
    if (suggestions.length) {
      box.innerHTML += `<p class="did-you-mean-label">Did you mean:</p>`
        + suggestions.map((m) =>
          `<button type="button" class="chip search-match did-you-mean-chip" data-ticker="${esc(m.ticker)}">`
          + `${logoImg(m.ticker, "logo-img logo-chip")}${esc(m.name)} (${esc(m.ticker)})</button>`).join("");
      box.querySelectorAll(".did-you-mean-chip").forEach((btn) => {
        btn.addEventListener("click", () => {
          show(box, false);
          getBriefing(btn.dataset.ticker);
        });
      });
    }
  } else {
    const note = fallback
      ? `<p class="search-empty">No indexed matches — showing directory matches instead.</p>` : "";
    box.innerHTML = note + matches.map((m) =>
      `<button type="button" class="chip search-match" data-ticker="${esc(m.ticker)}">`
      + `${logoImg(m.ticker, "logo-img logo-chip")}${esc(m.name)} (${esc(m.ticker)})</button>`).join("");
    box.querySelectorAll(".search-match").forEach((btn) => {
      btn.addEventListener("click", () => {
        show(box, false);
        logSearch(query, btn.dataset.ticker);
        getBriefing(btn.dataset.ticker);
      });
    });
  }
  show(box, true);
}

// Batch 63: ticker search was slow because every Search/Enter went
// to the AI Search LLM round trip first (seconds), while a lock
// froze the instant suggestions for the whole wait — and a ticker
// the local directory already holds never needed the network at
// all. Local first now: a directory match renders immediately and
// skips AI Search; the index is only consulted when the directory
// has nothing, for fuzzy and description-based queries.
const SEARCH_ALIASES = { google: "GOOGL", goog: "GOOGL", alphabet: "GOOGL", facebook: "META", meta: "META",
  berkshire: "BRK.B", "berkshire hathaway": "BRK.B", mcdonalds: "MCD", "mcdonald's": "MCD",
  aws: "AMZN", amazon: "AMZN" };
function normalizeSearchText(v) {
  return String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/['’.,&\-/]/g, " ").replace(/\s+/g, " ").trim();
}
function localMatches(query, dir) {
  const raw = String(query || "").trim();
  const q = normalizeSearchText(raw);
  if (!q) return [];
  const aliasTicker = SEARCH_ALIASES[q] || SEARCH_ALIASES[raw.toLowerCase()] || "";
  const scored = [];
  for (const c of dir || []) {
    const ticker = String(c.ticker || "").toUpperCase();
    const name = normalizeSearchText(c.name);
    const tick = normalizeSearchText(ticker);
    let rank = -1;
    if (aliasTicker && ticker.replace(/[^A-Z0-9]/g, "") === aliasTicker.replace(/[^A-Z0-9]/g, "")) rank = 0;
    else if (tick === q || name === q) rank = 0;
    else if (tick.startsWith(q) || name.startsWith(q) || name.split(" ").some((w) => w.startsWith(q))) rank = 1;
    else if (tick.includes(q) || name.includes(q)) rank = 2;
    if (rank >= 0) scored.push({ c, rank });
  }
  scored.sort((a, b) => a.rank - b.rank || String(a.c.name).localeCompare(String(b.c.name)));
  return scored.slice(0, 5).map((x) => x.c);
}

async function searchCompanies() {
  const query = $("company-search").value.trim();
  const box = $("company-results");
  if (!query) return;
  if (searchCache.has(query)) {
    const hit = searchCache.get(query);
    renderSearchResults(hit.matches, query, hit.fallback);
    return;
  }
  // Local first: instant, no network. A ticker or name the
  // directory holds never waits on the AI round trip.
  const dir = await loadDirectory();
  if (directoryFailed()) {
    showDirectoryFailure(box, () => searchCompanies());
    announceSearchText("company-results", "Company list couldn't load.");
    return;
  }
  const local = localMatches(query, dir);
  if (local.length) {
    searchCache.set(query, { matches: local, fallback: false });
    renderSearchResults(local, query);
    return;
  }
  // No local match: ask the index. A newer search aborts the
  // in-flight one instead of dropping silently behind a lock,
  // and an 8s timeout falls through to the unavailable note
  // rather than hanging on "Searching…" forever.
  if (searchAbort) searchAbort.abort();
  const ctrl = new AbortController();
  searchAbort = ctrl;
  const timer = setTimeout(() => ctrl.abort(), 8000);
  logSearch(query, null);
  box.innerHTML = `<p class="search-empty">Searching…</p>`;
  announceSearchText("company-results", "Searching…");
  show(box, true);
  try {
    const resp = await fetch(SEARCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: query }] }),
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error(`Search failed (HTTP ${resp.status})`);
    const body = await resp.json();
    const result = body.result || {};
    const items = result.chunks || body.data || body.results || body.chunks || [];
    const seen = new Set();
    const matches = [];
    for (const item of items) {
      const m = matchFromItem(item);
      if (m && !seen.has(m.ticker)) {
        seen.add(m.ticker);
        matches.push(m);
        if (matches.length >= 5) break;
      }
    }
    searchCache.set(query, { matches, fallback: false });
    if (!matches.length) {
      // Batch 18: the index found nothing — the local directory
      // was already checked above and is empty for this query,
      // so there is no local fallback to offer; the empty state
      // carries the did-you-mean suggestions instead.
      renderSearchResults([], query, true);
      return;
    }
    renderSearchResults(matches, query);
  } catch (e) {
    // Superseded by a newer search: stay silent, it renders.
    if (ctrl.signal.aborted && searchAbort !== ctrl) return;
    // C11: humanized error, instant matches kept, Retry offered.
    const offline = navigator.onLine === false;
    const timedOut = ctrl.signal.aborted;
    const msg = offline
      ? "You appear to be offline — company search needs a connection."
      : timedOut
        ? "Company search timed out — the index is taking too long."
        : "Company search is unavailable right now.";
    const hadMatches = box.querySelector(".search-match");
    const errorHtml = `<p class="search-empty search-error" role="status">${esc(msg)} `
      + `<button type="button" class="btn-secondary search-retry">Retry</button></p>`;
    if (hadMatches) box.insertAdjacentHTML("beforeend", errorHtml);
    else box.innerHTML = errorHtml;
    const retryBtn = box.querySelector(".search-retry");
    if (retryBtn) retryBtn.addEventListener("click", () => {
      searchCache.delete(query);
      searchCompanies();
    });
    announceSearchText("company-results", msg);
    show(box, true);
  } finally {
    clearTimeout(timer);
    if (searchAbort === ctrl) searchAbort = null;
  }
}

$("company-go").addEventListener("click", searchCompanies);
$("company-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") searchCompanies();
});

// Instant local suggestions: filter the company directory in the
// browser as you type — zero AI Search calls, so the free query
// pool is never burned by typing. Full AI search still runs on
// Search click/Enter. Clicking an instant match logs and runs
// its briefing exactly like an AI-search match.
let directoryCache = null;
// C5 tri-state: idle/loading/ready/failed. A failure is cached
// for 30s (no hammering), then the next call retries; Retry
// buttons force past the cache. Callers distinguish "failed"
// from "loaded, no matches" via directoryState.
let directoryState = "idle";
let directoryFailedAt = 0;
let directoryPromise = null;
async function loadDirectory(force = false) {
  if (directoryCache) return directoryCache;
  if (!force && directoryState === "failed" && Date.now() - directoryFailedAt < 30000) return [];
  if (directoryPromise) return directoryPromise;
  directoryState = "loading";
  directoryPromise = (async () => {
    try {
      const resp = await fetch("companies/companies.json",
        typeof AbortSignal !== "undefined" && AbortSignal.timeout
          ? { signal: AbortSignal.timeout(5000) } : undefined);
      if (!resp.ok) throw new Error(`directory ${resp.status}`);
      const data = await resp.json();
      if (!Array.isArray(data)) throw new Error("directory shape");
      directoryCache = data;
      directoryState = "ready";
    } catch {
      directoryState = "failed";
      directoryFailedAt = Date.now();
      return [];
    } finally { directoryPromise = null; }
    return directoryCache;
  })();
  return directoryPromise;
}
function directoryFailed() { return directoryState === "failed" && !directoryCache; }
function showDirectoryFailure(box, onRetry) {
  if (!box) return;
  box.innerHTML = `<p class="search-empty search-error" role="status">Company list couldn't load — `
    + `<button type="button" class="btn-secondary directory-retry">Retry</button></p>`;
  const btn = box.querySelector(".directory-retry");
  if (btn) btn.addEventListener("click", async () => {
    btn.disabled = true;
    await loadDirectory(true);
    if (onRetry) onRetry();
  });
  show(box, true);
}

// Feature 11, Batch 66: earnings calendar as a month grid —
// who reports, on which day, before the open or after the
// close, with the company logo. Runs on every load for the
// current month; ‹ › move months, Today jumps back. Clicking
// an entry runs that company's latest briefing. A failed day
// is marked unavailable in its cell, never shown as empty;
// days with no directory company show just the date number.
// Non-directory tickers are dropped silently. The timing pill
// comes from Nasdaq's `time` field ("before"/"after"); a row
// without one gets no pill, never a guessed time.
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CAL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const CAL_MAX_VISIBLE = 3;
let calMonth = null; // "YYYY-MM"; null = current month
// Sequence guard: rapid ‹ › clicks race their fetches; only the
// newest request may paint. Focus restore: nav buttons are
// re-created per render, so remember which one had focus and
// put it back on its replacement.
let calSeq = 0;
function calCaptureFocus(box) {
  const el = document.activeElement;
  if (!el || !box.contains(el)) return null;
  if (el.dataset && el.dataset.shift !== undefined) {
    return `.cal-nav-btn[data-shift="${el.dataset.shift}"], .wk-nav-btn[data-shift="${el.dataset.shift}"]`;
  }
  if (el.dataset && el.dataset.view) return `.cal-view-btn[data-view="${el.dataset.view}"]`;
  if (el.classList.contains("cal-today-btn")) return ".cal-today-btn";
  if (el.classList.contains("wk-today-btn")) return ".wk-today-btn";
  if (el.classList.contains("cal-retry-btn")) return ".cal-retry-btn";
  if (el.dataset && el.dataset.calFilter) return `[data-cal-filter="${el.dataset.calFilter}"]`;
  if (el.classList.contains("cal-ics-btn")) return ".cal-ics-btn";
  return null;
}
function calRestoreFocus(box, selector) {
  if (!selector) return;
  const el = box.querySelector(selector);
  if (el) el.focus({ preventScroll: true });
}
function calMonthParts(monthIso) {
  const d = new Date(`${monthIso || calTodayIso().slice(0, 7)}-01T00:00:00`);
  return { y: d.getFullYear(), m: d.getMonth() };
}
function calShift(monthIso, delta) {
  const { y, m } = calMonthParts(monthIso);
  const d = new Date(y, m + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function calTimePill(time) {
  if (time === "before") return `<span class="cal-pill cal-pill-before" title="BMO — reports before market open (Eastern Time)">BMO · before open ET</span>`;
  if (time === "after") return `<span class="cal-pill cal-pill-after" title="AMC — reports after market close (Eastern Time)">AMC · after close ET</span>`;
  return "";
}
function calTimeLabel(time) {
  return time === "before" ? "BMO ET" : time === "after" ? "AMC ET" : "";
}
function calFullDate(dateIso) {
  if (!dateIso) return "";
  const d = new Date(`${dateIso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(dateIso);
  return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
}
function calEntryHtml(r, names, dateIso) {
  const t = String(r.ticker || "").toUpperCase();
  const name = esc(names[t] || r.name || t);
  const date = dateIso || r.date || "";
  const isToday = date && date === calTodayIso();
  return `<button type="button" class="cal-entry" data-ticker="${esc(t)}"${isToday ? ' aria-current="date"' : ""} aria-label="Run briefing for ${name} (${esc(t)})${date ? `, reporting ${esc(calFullDate(date))}${isToday ? " (today)" : ""}` : ""}${r.time === "before" ? ", reports before market open (BMO, Eastern Time)" : r.time === "after" ? ", reports after market close (AMC, Eastern Time)" : ""}${isWatched(t) ? ", on your watchlist" : ""}" title="${name} — click to run the briefing">${logoImg(t, "logo-img logo-cal")}<span class="cal-ticker">${esc(t)}</span>${calTimePill(r.time)}</button>`;
}
function setCalendarBadge(state, label) {
  const badge = $("calendar-status-badge");
  if (!badge) return;
  badge.classList.remove("tag-green", "tag-amber", "tag-gray", "tag-red", "tag-outage");
  if (state === "live") badge.classList.add("tag-green");
  else if (state === "outage") badge.classList.add("tag-outage");
  else if (state === "loading") badge.classList.add("tag-gray");
  else badge.classList.add("tag-amber");
  badge.textContent = label;
}
function isWeekendDate(d) {
  const dow = d.getDay();
  return dow === 0 || dow === 6;
}
function calDayCell(day, tickers, names, todayIso) {
  const d = new Date(`${day.date}T00:00:00`);
  const num = d.getDate();
  const isToday = day.date === todayIso;
  const weekend = isWeekendDate(d);
  const todayAttrs = isToday ? ' aria-current="date"' : "";
  const todaySr = isToday ? '<span class="visually-hidden">(today)</span>' : "";
  if (day.error) {
    if (weekend) return `<div class="cal-cell${isToday ? " cal-today" : ""}"${todayAttrs}><span class="cal-num">${num}${todaySr}</span><span class="cal-closed">Closed</span></div>`;
    return `<div class="cal-cell${isToday ? " cal-today" : ""}"${todayAttrs}><span class="cal-num">${num}${todaySr}</span><span class="cal-err">Unavailable</span></div>`;
  }
  const mine = (day.rows || []).filter((r) => tickers.has(String(r.ticker || "").toUpperCase()));
  const visible = mine.slice(0, CAL_MAX_VISIBLE);
  const extra = mine.length - visible.length;
  return `<div class="cal-cell${isToday ? " cal-today" : ""}"${todayAttrs}><span class="cal-num">${num}${todaySr}</span>` +
    visible.map((r) => calEntryHtml(r, names, day.date)).join("") +
    (extra > 0 ? `<button type="button" class="cal-more" data-date="${esc(day.date)}" aria-expanded="false" aria-label="Show ${extra} more companies reporting on ${esc(calFullDate(day.date))}${isToday ? " (today)" : ""}">+${extra} more</button>` : "") +
    `</div>`;
}
function calGridHtml(monthIso, days, tickers, names, todayIso) {
  const { y, m } = calMonthParts(monthIso);
  const firstWeekday = new Date(y, m, 1).getDay();
  const blanks = Array.from({ length: firstWeekday }, () => `<div class="cal-cell cal-blank"></div>`).join("");
  const cells = days.map((day) => calDayCell(day, tickers, names, todayIso)).join("");
  return `<div class="cal-nav"><button type="button" class="cal-nav-btn" data-shift="-1" aria-label="Previous month">‹</button><span class="cal-title">${CAL_MONTHS[m]} ${y}</span><button type="button" class="cal-nav-btn" data-shift="1" aria-label="Next month">›</button><button type="button" class="cal-today-btn">Today</button>${calViewToggleHtml()}</div>` +
    `<div class="cal-weekdays">${WEEKDAYS.map((w) => `<span>${w}</span>`).join("")}</div>` +
    `<div class="cal-grid">${blanks}${cells}</div>` +
    `<p class="cal-legend"><span><span class="cal-pill cal-pill-before">BMO · before open ET</span> reports before the market opens (Eastern)</span><span><span class="cal-pill cal-pill-after">AMC · after close ET</span> reports after the market closes (Eastern)</span></p>`;
}
// Calendar tools (round 20:19): filter chips, live count, .ics
// export, next-up strip. Filter re-renders from the cached fetch
// (calCache) — navigation still refetches. Timing is never
// invented: .ics events are all-day, TBA stays TBA.
let calFilter = "all";
try {
  const savedCalFilter = localStorage.getItem("el:cal-filter");
  if (["all", "watchlist", "before", "after", "tba"].includes(savedCalFilter)) calFilter = savedCalFilter;
} catch {}
let calCache = null; // {kind, anchor, days, tickers, names, banner}
let calDensity = "comfortable";
try { calDensity = localStorage.getItem("el:cal-density") === "compact" ? "compact" : "comfortable"; } catch {}
function calBusiestHtml() {
  try {
    const days = calFilteredDays().filter((d) => d.date && !d.error && (d.rows || []).length);
    if (!days.length) return "";
    const busiest = days.reduce((a, b) => ((b.rows || []).length > (a.rows || []).length ? b : a), days[0]);
    return `<p class="cal-busiest">Busiest day in view: ${esc(calFullDate(busiest.date))} — ${(busiest.rows || []).length} reporting.</p>`;
  } catch { return ""; }
}
function calRowMatches(r) {
  const t = String(r.ticker || "").toUpperCase();
  if (calFilter === "watchlist") return isWatched(t);
  if (calFilter === "before") return r.time === "before";
  if (calFilter === "after") return r.time === "after";
  if (calFilter === "tba") return r.time !== "before" && r.time !== "after";
  return true;
}
function calDirectoryRows(day) {
  return (day.rows || []).filter((r) => calCache.tickers.has(String(r.ticker || "").toUpperCase()));
}
function calFilteredDays() {
  return (calCache.days || []).map((day) => ({ ...day, rows: calDirectoryRows(day).filter(calRowMatches) }));
}
function calTodayIso() {
  // "Today" for earnings is the US market day (America/New_York),
  // not the visitor's local date — a late-evening Pacific visitor
  // must not see tomorrow's BMO names marked as today, or vice versa.
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const get = (t) => (parts.find((x) => x.type === t) || {}).value;
    if (get("year") && get("month") && get("day")) return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {}
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}
function calNextUp() {
  const todayIso = calTodayIso();
  const seen = new Set();
  const rows = [];
  for (const day of calCache.days || []) {
    if (!day.date || day.date < todayIso || day.error) continue;
    for (const r of calDirectoryRows(day)) {
      const t = String(r.ticker || "").toUpperCase();
      const k = `${t}|${day.date}`;
      if (seen.has(k)) continue;
      seen.add(k);
      rows.push({ ...r, ticker: t, date: day.date });
    }
  }
  rows.sort((a, b) => a.date.localeCompare(b.date)
    || (isWatched(b.ticker) ? 1 : 0) - (isWatched(a.ticker) ? 1 : 0)
    || a.ticker.localeCompare(b.ticker));
  return rows.slice(0, 5);
}
function calRelLabel(dateIso) {
  const days = Math.round((new Date(`${dateIso}T00:00:00`) - new Date(`${calTodayIso()}T00:00:00`)) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Tomorrow";
  return `in ${days}d`;
}
function calToolsHtml(shown, total) {
  const chips = [["all", "All"], ["watchlist", "Watchlist"], ["before", "BMO (before open ET)"], ["after", "AMC (after close ET)"], ["tba", "Time TBA"]]
    .map(([f, label]) => `<button type="button" class="cal-filter-chip${calFilter === f ? " is-on" : ""}" data-cal-filter="${f}" aria-pressed="${calFilter === f}">${label}</button>`).join("");
  const next = calNextUp();
  const strip = next.length
    ? `<div class="cal-next-strip" aria-label="Next reporting"><span class="cal-next-label">Next up</span>`
      + next.map((r) => `<button type="button" class="chip cal-next-chip" data-ticker="${esc(r.ticker)}" aria-label="Run briefing for ${esc(calCache.names[r.ticker] || r.ticker)} (${esc(r.ticker)}), reporting ${esc(calFullDate(r.date))} (${esc(calRelLabel(r.date))})">${isWatched(r.ticker) ? "★ " : ""}${esc(r.ticker)} <span class="tag tag-gray">${esc(calRelLabel(r.date))}</span>${calTimeLabel(r.time) ? ` ${calTimeLabel(r.time)}` : ""}</button>`).join("")
      + `</div>`
    : "";
  return strip
    + `<div class="cal-tools" role="group" aria-label="Calendar filters">${chips}`
    + `<span class="cal-count" role="status" aria-live="polite">${shown} of ${total} reporting in the 169-company directory</span>`
    + `<button type="button" class="btn-secondary cal-ics-btn"${shown ? "" : " disabled"}>Add to calendar (.ics)</button>`
    + `<button type="button" class="btn-secondary cal-ics-watchlist-btn">Watchlist only (.ics)</button>`
    + `<button type="button" class="btn-secondary cal-density-btn" aria-pressed="${calDensity === "compact"}">${calDensity === "compact" ? "Comfortable" : "Compact"} calendar</button></div>`
    + calBusiestHtml();
}
function calIcsEscape(v) {
  return String(v ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}
function icsFold(line) {
  // RFC 5545: fold at 75 octets, continuation lines start with a space.
  const enc = new TextEncoder();
  const out = [];
  let rest = String(line);
  let limit = 75;
  while (enc.encode(rest).length > limit) {
    let cut = Math.min(rest.length, limit);
    while (cut > 1 && enc.encode(rest.slice(0, cut)).length > limit) cut--;
    out.push(rest.slice(0, cut));
    rest = " " + rest.slice(cut);
    limit = 75;
  }
  out.push(rest);
  return out;
}
function downloadCalendarIcs(opts) {
  if (!calCache) return;
  const watchlistOnly = !!(opts && opts.watchlistOnly === true);
  const seen = new Set();
  const events = [];
  for (const day of calFilteredDays()) {
    if (!day.date || day.error) continue;
    for (const r of day.rows || []) {
      const t = String(r.ticker || "").toUpperCase();
      if (watchlistOnly && !isWatched(t)) continue;
      const k = `${t}|${day.date}`;
      if (seen.has(k)) continue;
      seen.add(k);
      events.push({ ...r, ticker: t, date: day.date });
    }
  }
  if (!events.length) return;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Earnings Ledger//Reporting calendar//EN", "CALSCALE:GREGORIAN"];
  for (const r of events) {
    const start = r.date.replace(/-/g, "");
    const endD = new Date(`${r.date}T00:00:00Z`);
    endD.setUTCDate(endD.getUTCDate() + 1);
    const end = endD.toISOString().slice(0, 10).replace(/-/g, "");
    const timing = r.time === "before" ? "before market open" : r.time === "after" ? "after market close" : "time TBA";
    const expected = r.epsEstimate ?? r.eps_forecast ?? r.forecast ?? r.estimate;
    const desc = `${calCache.names[r.ticker] || r.ticker} (${r.ticker}) earnings expected ${r.date}. Timing: ${timing}.`
      + (expected != null && expected !== "" ? ` Expected EPS: ${expected}.` : "")
      + ` Deep link: ${location.origin}${location.pathname}?ticker=${encodeURIComponent(r.ticker)}`;
    lines.push("BEGIN:VEVENT",
      `UID:${r.ticker}-${r.date}@earningsbrief`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${end}`,
      `SUMMARY:${calIcsEscape(`${r.ticker} earnings (expected)`)}`,
      `DESCRIPTION:${calIcsEscape(desc)}`,
      "STATUS:TENTATIVE", "TRANSP:TRANSPARENT", "SEQUENCE:0",
      "BEGIN:VALARM", "ACTION:DISPLAY",
      `DESCRIPTION:${calIcsEscape(`${r.ticker} earnings expected ${r.date}`)}`,
      "TRIGGER:-PT12H", "END:VALARM",
      "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  const folded = lines.flatMap(icsFold);
  const blob = new Blob([folded.join("\r\n") + "\r\n"], { type: "text/calendar" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = watchlistOnly ? "earnings-calendar-watchlist.ics"
    : calFilter && calFilter !== "all" ? `earnings-calendar-${String(calFilter).replace(/[^a-z0-9-]/gi, "")}.ics`
    : "earnings-calendar.ics";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
// B14: reporting-this-week tape from the calendar payload.
// Renders into #week-tape when index provides it; guarded.
function renderWeekTape() {
  const tape = $("week-tape");
  if (!tape || !calCache) return;
  const todayIso = calTodayIso();
  const end = new Date(`${todayIso}T00:00:00`);
  end.setDate(end.getDate() + 7);
  const endIso = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, "0")}-${String(end.getDate()).padStart(2, "0")}`;
  const seen = new Set();
  const rows = [];
  for (const day of calCache.days || []) {
    if (!day.date || day.date < todayIso || day.date >= endIso || day.error) continue;
    for (const r of calDirectoryRows(day)) {
      const t = String(r.ticker || "").toUpperCase();
      const k = `${t}|${day.date}`;
      if (seen.has(k)) continue;
      seen.add(k);
      rows.push({ ...r, ticker: t, date: day.date });
    }
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.ticker.localeCompare(b.ticker));
  if (!rows.length) { tape.innerHTML = ""; tape.hidden = true; return; }
  tape.hidden = false;
  tape.innerHTML = `<span class="week-tape-label">Reporting this week</span>`
    + rows.slice(0, 14).map((r) =>
      `<button type="button" class="chip week-tape-chip" data-ticker="${esc(r.ticker)}" aria-label="Run briefing for ${esc(calCache.names[r.ticker] || r.ticker)} (${esc(r.ticker)}), reporting ${esc(calFullDate(r.date))}">${logoImg(r.ticker, "logo-img logo-chip")}${esc(r.ticker)} <span class="tag tag-gray">${esc(calRelLabel(r.date))}</span>${calTimeLabel(r.time) ? ` ${calTimeLabel(r.time)}` : ""}</button>`).join("");
  tape.querySelectorAll(".week-tape-chip").forEach((btn) =>
    btn.addEventListener("click", () => getBriefing(btn.dataset.ticker)));
}
function paintCalendar(focusSel) {
  const box = $("calendar-grid");
  if (!box || !calCache) return;
  const filtered = calFilteredDays();
  const shown = filtered.reduce((n, d) => n + (d.error ? 0 : (d.rows || []).length), 0);
  const total = (calCache.days || []).reduce((n, d) => n + (d.error ? 0 : calDirectoryRows(d).length), 0);
  const todayIso = calTodayIso();
  const agendaDays = calView === "agenda" ? calFilteredDays().filter((d) => (d.rows || []).length) : [];
  const agendaRange = agendaDays.length
    ? ` · ${calFullDate(agendaDays[0].date)} – ${calFullDate(agendaDays[agendaDays.length - 1].date)}` : "";
  const grid = calView === "agenda"
    ? `<div class="cal-nav"><span class="cal-title">Agenda${esc(agendaRange)} · expected dates via Nasdaq</span><span class="cal-count">${shown} reporting</span>${calViewToggleHtml()}</div>` + calAgendaHtml()
    : calCache.kind === "month"
    ? calGridHtml(calCache.anchor, filtered, calCache.tickers, calCache.names, todayIso)
    : calWeekHtml(calCache.anchor, filtered, calCache.tickers, calCache.names, todayIso);
  const empty = calFilter !== "all" && shown === 0
    ? `<div class="cal-empty" role="status"><p>No companies match this filter in this ${calCache.kind}.`
      + (calFilter === "watchlist" ? " Star a briefing to add it to your watchlist." : "")
      + `</p><button type="button" class="btn-secondary cal-clear-filter">Clear filter</button></div>`
    : "";
  box.innerHTML = (calCache.banner || "") + calToolsHtml(shown, total) + grid + empty;
  box.querySelectorAll(".cal-retry-btn").forEach((retryBtn) =>
    retryBtn.addEventListener("click", async () => { await loadDirectory(true); renderCalendar(); }));
  box.querySelectorAll("[data-cal-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      calFilter = btn.dataset.calFilter;
      try { localStorage.setItem("el:cal-filter", calFilter); } catch {}
      paintCalendar(`[data-cal-filter="${calFilter}"]`);
    });
  });
  const clearBtn = box.querySelector(".cal-clear-filter");
  if (clearBtn) clearBtn.addEventListener("click", () => {
    calFilter = "all";
    try { localStorage.setItem("el:cal-filter", calFilter); } catch {}
    paintCalendar('[data-cal-filter="all"]');
  });
  box.dataset.calDensity = calDensity;
  const icsBtn = box.querySelector(".cal-ics-btn");
  if (icsBtn) icsBtn.addEventListener("click", () => downloadCalendarIcs());
  const icsWatchBtn = box.querySelector(".cal-ics-watchlist-btn");
  if (icsWatchBtn) icsWatchBtn.addEventListener("click", () => downloadCalendarIcs({ watchlistOnly: true }));
  const densityBtn = box.querySelector(".cal-density-btn");
  if (densityBtn) densityBtn.addEventListener("click", () => {
    calDensity = calDensity === "compact" ? "comfortable" : "compact";
    try { localStorage.setItem("el:cal-density", calDensity); } catch {}
    paintCalendar(".cal-density-btn");
  });
  box.querySelectorAll(".cal-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => { calMonth = calShift(calMonth, Number(btn.dataset.shift)); renderCalendarGrid(); });
  });
  const todayBtn = box.querySelector(".cal-today-btn");
  if (todayBtn) todayBtn.addEventListener("click", () => { calMonth = null; renderCalendarGrid(); });
  box.querySelectorAll(".wk-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => { calWeek = calWeekShift(calWeek || calWeekMonday(null), Number(btn.dataset.shift)); renderCalendarWeek(); });
  });
  const wkTodayBtn = box.querySelector(".wk-today-btn");
  if (wkTodayBtn) wkTodayBtn.addEventListener("click", () => { calWeek = null; renderCalendarWeek(); });
  wireCalViewToggle(box);
  wireCalStars(box);
  box.querySelectorAll(".cal-entry, .wk-tile, .cal-next-chip, .cal-agenda-run").forEach((btn) => {
    btn.addEventListener("click", () => getBriefing(btn.dataset.ticker));
  });
  box.querySelectorAll(".cal-more").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cell = btn.closest(".cal-cell");
      const day = filtered.find((dd) => dd.date === btn.dataset.date);
      if (!day || !cell) return;
      cell.querySelectorAll(".cal-entry").forEach((e) => e.remove());
      btn.insertAdjacentHTML("beforebegin", (day.rows || []).map((r) => calEntryHtml(r, calCache.names, day.date)).join(""));
      cell.querySelectorAll(".cal-entry").forEach((b) => b.addEventListener("click", () => getBriefing(b.dataset.ticker)));
      const firstNew = cell.querySelector(".cal-entry");
      btn.remove();
      if (firstNew) firstNew.focus({ preventScroll: true });
    });
  });
  box.setAttribute("aria-busy", "false");
  calRestoreFocus(box, focusSel);
  try { renderWeekTape(); } catch {}
  try { observeReveal(box); } catch {}
  try { renderWatchlist(); } catch {}
}

async function renderCalendarGrid() {
  const box = $("calendar-grid");
  if (!box) return;
  const seq = ++calSeq;
  const focusSel = calCaptureFocus(box);
  box.setAttribute("aria-busy", "true");
  const monthIso = calMonth || calTodayIso().slice(0, 7); // New York market month
  setCalendarBadge("loading", "Loading");
  box.innerHTML = `<div class="cal-skeleton" aria-busy="true"><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span></div>`;
  try {
    const [resp, dir] = await Promise.all([
      elFetchTimeout(`${ORCHESTRATOR_URL}/calendar?month=${monthIso}`),
      loadDirectory(),
    ]);
    if (!resp.ok) throw new Error("calendar fetch failed");
    const data = await resp.json();
    if (seq !== calSeq) return; // superseded by a newer navigation
    const days = data.days || [];
    const weekdays = days.filter((dy) => !isWeekendDate(new Date(`${dy.date}T00:00:00`)));
    const allErr = weekdays.length > 0 && weekdays.every((dy) => dy.error);
    const anyErr = weekdays.some((dy) => dy.error);
    if (allErr) setCalendarBadge("outage", "Unavailable");
    else if (anyErr) setCalendarBadge("degraded", "Partial");
    else setCalendarBadge("live", "Live");
    const tickers = new Set((dir || []).map((c) => String(c.ticker || "").toUpperCase()));
    const names = {};
    for (const c of dir || []) names[String(c.ticker || "").toUpperCase()] = c.name || c.ticker;
    const todayIso = calTodayIso();
    const banner = (directoryFailed() ? `<div class="cal-outage-banner" role="status"><span>Company list couldn't load — calendar entries are hidden until it does.</span><button type="button" class="btn-secondary cal-retry-btn">Retry</button></div>` : "")
      + (allErr ? `<div class="cal-outage-banner" role="status"><span>Upstream Nasdaq earnings feed is temporarily unavailable for this period. Search any ticker above to run a briefing directly.</span><button type="button" class="btn-secondary cal-retry-btn">Retry</button></div>` : "");
    calCache = { kind: "month", anchor: data.month || monthIso, days, tickers, names, banner };
    paintCalendar(focusSel);
  } catch {
    if (seq !== calSeq) return;
    box.setAttribute("aria-busy", "false");
    setCalendarBadge("outage", "Unavailable");
    box.innerHTML = `<div class="cal-outage-banner" role="status"><span>Earnings calendar feed is temporarily unreachable. Search any company above to run a briefing directly.</span><button type="button" class="btn-secondary cal-retry-btn">Retry</button></div>`;
    const retryBtn = box.querySelector(".cal-retry-btn");
    if (retryBtn) retryBtn.addEventListener("click", () => renderCalendar());
    calRestoreFocus(box, focusSel);
  }
}
// Feature 11, Batch 67: the TipRanks-style week view — the
// default. A dark panel with five weekday columns (Mon–Fri);
// each day splits into Before open (☀) and After close (🌙),
// the timing itself is the structure, and every entry is a big
// logo tile with its ticker above it. Rows with no timing land
// in a "Time TBA" foot row, never guessed into a half.
// Saturday/Sunday reporters appear in a weekend strip below
// the grid, only when there are any. Clicking a tile runs the
// briefing. The Batch 66 month grid stays behind the Month
// toggle. "Most anticipated" is TipRanks' framing, not ours —
// the panel shows the directory companies reporting that
// week, with no ranking invented.
let calView = "week"; // "week" | "month"
let calWeek = null; // Monday "YYYY-MM-DD"; null = current week
function calViewToggleHtml() {
  const btn = (v, label) => `<button type="button" class="cal-view-btn${calView === v ? " is-on" : ""}" data-view="${v}" aria-pressed="${calView === v}">${label}</button>`;
  return `<span class="cal-toggle" role="group" aria-label="Calendar view">${btn("week", "Week")}${btn("month", "Month")}${btn("agenda", "Agenda")}</span>`;
}
function calStarHtml(t) {
  const on = isWatched(t);
  return `<button type="button" class="cal-star" data-cal-star="${esc(t)}" aria-pressed="${on}" aria-label="${on ? "Remove" : "Add"} ${esc(t)} ${on ? "from" : "to"} watchlist" title="${on ? "Watching" : "Watch"} ${esc(t)}">${on ? "★" : "☆"}</button>`;
}
function calAgendaHtml() {
  const days = calFilteredDays().filter((d) => (d.rows || []).length);
  if (!days.length) return `<p class="disc-empty">No reporting companies match this filter in the loaded window.</p>`;
  return `<div class="cal-agenda">` + days.map((day) =>
    `<h3 class="cal-agenda-date">${esc(calFullDate(day.date))}${day.date === calTodayIso() ? " · today" : ""}</h3>` +
    day.rows.map((r) => {
      const t = String(r.ticker || "").toUpperCase();
      const name = esc(calCache.names[t] || r.name || t);
      return `<div class="cal-agenda-row">${calStarHtml(t)}<button type="button" class="cal-agenda-run" data-ticker="${esc(t)}" aria-label="Run briefing for ${name} (${esc(t)})">${logoImg(t, "logo-img logo-cal")}<span class="cal-ticker">${esc(t)}</span><span class="cal-agenda-name">${name}</span>${calTimePill(r.time)}</button></div>`;
    }).join("")).join("") + `</div>`;
}
function wireCalStars(box) {
  box.querySelectorAll("[data-cal-star]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    const t = b.dataset.calStar;
    let list = readWatchlist();
    list = list.includes(t) ? list.filter((x) => x !== t) : [...list, t].slice(-50);
    try { localStorage.setItem("el:watchlist", JSON.stringify(list)); } catch {}
    renderWatchlist();
    if (calCache) paintCalendar(`[data-cal-star="${t}"]`); else renderCalendar();
  }));
}
function wireCalViewToggle(box) {
  box.querySelectorAll(".cal-view-btn").forEach((btn) => {
    btn.addEventListener("click", () => { calView = btn.dataset.view; renderCalendar(); });
  });
}
function calWeekMonday(dateIso) {
  const d = new Date(`${dateIso || calTodayIso()}T00:00:00`);
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
  return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;
}
function calWeekShift(weekIso, deltaWeeks) {
  const d = new Date(`${weekIso}T00:00:00`);
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + deltaWeeks * 7);
  return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;
}
function calWeekTitle(mondayIso) {
  const mon = new Date(`${mondayIso}T00:00:00`);
  const fri = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 4);
  const fmt = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${fmt(mon)} – ${fmt(fri)}, ${fri.getFullYear()}`;
}
function calWeekTileHtml(r, names, dateIso) {
  const t = String(r.ticker || "").toUpperCase();
  const name = esc(names[t] || r.name || t);
  const date = dateIso || r.date || "";
  const isToday = date && date === calTodayIso();
  return `<button type="button" class="wk-tile" data-ticker="${esc(t)}"${isToday ? ' aria-current="date"' : ""} aria-label="Run briefing for ${name} (${esc(t)})${date ? `, reporting ${esc(calFullDate(date))}${isToday ? " (today)" : ""}` : ""}${r && r.time === "before" ? ", reports before market open (BMO, Eastern Time)" : r && r.time === "after" ? ", reports after market close (AMC, Eastern Time)" : ""}${isWatched(t) ? ", on your watchlist" : ""}" title="${name} — click to run the briefing"><span class="wk-ticker">${esc(t)}</span><span class="wk-logo">${logoImg(t, "logo-img logo-wk")}</span></button>`;
}
function calWeekDayHtml(day, tickers, names, todayIso) {
  const d = new Date(`${day.date}T00:00:00`);
  const isToday = day.date === todayIso;
  const mine = (day.rows || []).filter((r) => tickers.has(String(r.ticker || "").toUpperCase()));
  const before = mine.filter((r) => r.time === "before");
  const after = mine.filter((r) => r.time === "after");
  const tba = mine.filter((r) => r.time !== "before" && r.time !== "after");
  const head = `${WEEKDAYS[d.getDay()]} ${d.toLocaleDateString("en-US", { month: "numeric", day: "numeric" })}`;
  const todayAttrs = isToday ? ' aria-current="date"' : "";
  const todaySr = isToday ? ' <span class="visually-hidden">(today)</span>' : "";
  if (day.error) return `<div class="wk-day${isToday ? " wk-today" : ""}"${todayAttrs}><div class="wk-day-head">${esc(head)}${todaySr}</div><span class="wk-err">Unavailable</span></div>`;
  return `<div class="wk-day${isToday ? " wk-today" : ""}"${todayAttrs}><div class="wk-day-head">${esc(head)}${todaySr}</div>` +
    `<div class="wk-halves"><div class="wk-half"><span class="wk-half-label" title="BMO — reports before market open (Eastern Time)">☀ BMO ET</span>${before.map((r) => calWeekTileHtml(r, names, day.date)).join("")}</div>` +
    `<div class="wk-half"><span class="wk-half-label" title="AMC — reports after market close (Eastern Time)">🌙 AMC ET</span>${after.map((r) => calWeekTileHtml(r, names, day.date)).join("")}</div></div>` +
    (tba.length ? `<div class="wk-tba"><span class="wk-tba-label">Time TBA</span>${tba.map((r) => calWeekTileHtml(r, names, day.date)).join("")}</div>` : "") +
    `</div>`;
}
function calWeekHtml(mondayIso, days, tickers, names, todayIso) {
  const byDate = {};
  for (const day of days || []) byDate[day.date] = day;
  // Month-boundary safe: build each day as a real Date so a
  // week spanning Jan 30 -> Feb 3 formats Feb dates, not
  // "2026-01-32" (which matched no data and wrong weekdays).
  const monday = new Date(`${mondayIso}T00:00:00`);
  const isoFor = (i) => {
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const cols = [];
  for (let i = 0; i < 5; i++) {
    const iso = isoFor(i);
    cols.push(calWeekDayHtml(byDate[iso] || { date: iso, rows: [] }, tickers, names, todayIso));
  }
  const weekend = [5, 6].map((i) => {
    const iso = isoFor(i);
    return byDate[iso] || { date: iso, rows: [] };
  }).filter((day) => (day.rows || []).some((r) => tickers.has(String(r.ticker || "").toUpperCase())));
  const weekendHtml = weekend.length ? `<div class="wk-weekend">${weekend.map((day) => {
    const d = new Date(`${day.date}T00:00:00`);
    const mine = (day.rows || []).filter((r) => tickers.has(String(r.ticker || "").toUpperCase()));
    return `<span class="wk-weekend-day">${WEEKDAYS[d.getDay()]} ${d.getDate()}</span>` + mine.map((r) => calWeekTileHtml(r, names, day.date)).join("");
  }).join("")}</div>` : "";
  return `<div class="wk-panel"><div class="wk-nav"><button type="button" class="wk-nav-btn" data-shift="-1" aria-label="Previous week">‹</button><span class="wk-title">${mondayIso === calWeekMonday(null) ? `This week · ${calWeekTitle(mondayIso)}` : calWeekTitle(mondayIso)}</span><button type="button" class="wk-nav-btn" data-shift="1" aria-label="Next week">›</button><button type="button" class="wk-today-btn">This week</button>${calViewToggleHtml()}</div>` +
    `<div class="wk-days">${cols.join("")}</div>${weekendHtml}</div>`;
}
async function renderCalendarWeek() {
  const box = $("calendar-grid");
  if (!box) return;
  const seq = ++calSeq;
  const focusSel = calCaptureFocus(box);
  box.setAttribute("aria-busy", "true");
  const mondayIso = calWeek || calWeekMonday(null);
  setCalendarBadge("loading", "Loading");
  box.innerHTML = `<div class="cal-skeleton" aria-busy="true"><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span><span class="skeleton skeleton-cal"></span></div>`;
  try {
    const [resp, dir] = await Promise.all([
      elFetchTimeout(`${ORCHESTRATOR_URL}/calendar?week=${mondayIso}`),
      loadDirectory(),
    ]);
    if (!resp.ok) throw new Error("calendar fetch failed");
    const data = await resp.json();
    if (seq !== calSeq) return; // superseded by a newer navigation
    const days = data.days || [];
    const weekdays = days.filter((dy) => !isWeekendDate(new Date(`${dy.date}T00:00:00`)));
    const allErr = weekdays.length > 0 && weekdays.every((dy) => dy.error);
    const anyErr = weekdays.some((dy) => dy.error);
    if (allErr) setCalendarBadge("outage", "Unavailable");
    else if (anyErr) setCalendarBadge("degraded", "Partial");
    else setCalendarBadge("live", "Live");
    const tickers = new Set((dir || []).map((c) => String(c.ticker || "").toUpperCase()));
    const names = {};
    for (const c of dir || []) names[String(c.ticker || "").toUpperCase()] = c.name || c.ticker;
    const todayIso = calTodayIso();
    const banner = (directoryFailed() ? `<div class="cal-outage-banner" role="status"><span>Company list couldn't load — calendar entries are hidden until it does.</span><button type="button" class="btn-secondary cal-retry-btn">Retry</button></div>` : "")
      + (allErr ? `<div class="cal-outage-banner" role="status"><span>Upstream Nasdaq earnings feed is temporarily unavailable for this week. Search any ticker above to run a briefing directly.</span><button type="button" class="btn-secondary cal-retry-btn">Retry</button></div>` : "");
    calCache = { kind: "week", anchor: data.week || mondayIso, days, tickers, names, banner };
    paintCalendar(focusSel);
  } catch {
    if (seq !== calSeq) return;
    box.setAttribute("aria-busy", "false");
    setCalendarBadge("outage", "Unavailable");
    box.innerHTML = `<div class="cal-outage-banner" role="status"><span>Earnings calendar feed is temporarily unreachable. Search any company above to run a briefing directly.</span><button type="button" class="btn-secondary cal-retry-btn">Retry</button></div>`;
    const retryBtn = box.querySelector(".cal-retry-btn");
    if (retryBtn) retryBtn.addEventListener("click", () => renderCalendar());
    calRestoreFocus(box, focusSel);
  }
}
function renderCalendar() {
  if (calView === "month") renderCalendarGrid();
  else renderCalendarWeek(); // week + agenda share the week fetch
}
// IA split: calendar is below the fold and hidden in focus mode —
// fetch only when it nears view (or immediately on its anchor).
(function lazyCalendarBoot() {
  const card = $("calendar-grid-card");
  const params = new URLSearchParams(location.search);
  if (!card || location.hash === "#calendar-grid-card" || typeof IntersectionObserver === "undefined") { renderCalendar(); return; }
  let done = false;
  const start = () => { if (!done) { done = true; renderCalendar(); } };
  const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); start(); } }, { rootMargin: "600px" });
  io.observe(card);
  // Deep-link briefing: launcher hidden, observer may never fire —
  // load on idle so exit-focus lands on a ready calendar.
  if (params.get("ticker") || params.get("sample")) {
    if (typeof requestIdleCallback === "function") requestIdleCallback(start, { timeout: 8000 });
    else setTimeout(start, 8000);
  }
})();
// Batch 63: debounced, and never blocked by an in-flight AI search
// (the old `if (searching) return` froze suggestions for the whole
// AI round trip). Local filtering only — nothing here touches the
// network after the directory is cached.
let suggestTimer = null;
$("company-search").addEventListener("input", (e) => {
  const q = e.target.value.trim().toLowerCase();
  const box = $("company-results");
  if (q.length < 2) { show(box, false); return; }
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(async () => {
    const dir = await loadDirectory();
    // Guard against out-of-order resolves while the user keeps typing.
    if ($("company-search").value.trim().toLowerCase() !== q) return;
    if (directoryFailed()) { showDirectoryFailure(box, () => $("company-search").dispatchEvent(new Event("input"))); return; }
    const matches = localMatches(q, dir);
    if (!matches.length) {
      box.innerHTML = `<p class="search-empty">No directory match for "${esc(e.target.value.trim())}" yet — press Search to check the full index, or try a ticker like GOOGL.</p>`;
      announceSearch("company-results", 0, e.target.value.trim());
      show(box, true); return;
    }
    renderSearchResults(matches, e.target.value.trim());
  }, 120);
});

// Compare picker: same local directory, instant matches only.
// Deliberately not logged to the search log — a compare pick is
// not a briefing search, and it should not feed "most searched".
$("compare-search").addEventListener("input", async (e) => {
  const q = e.target.value.trim().toLowerCase();
  const box = $("compare-results");
  if (q.length < 2) { show(box, false); return; }
  const dir = await loadDirectory();
  if ($("compare-search").value.trim().toLowerCase() !== q) return;
  if (directoryFailed()) { showDirectoryFailure(box, () => $("compare-search").dispatchEvent(new Event("input"))); return; }
  const matches = localMatches(e.target.value.trim(), dir);
  renderCompareResults(matches, e.target.value.trim());
});

// Feature 18: the third-company picker — the same directory
// matcher as the first picker, with picks going to startCompare3.
const addThirdBtn = $("compare-add-third");
if (addThirdBtn) addThirdBtn.addEventListener("click", () => {
  const picker = $("compare-third-picker");
  if (picker) show(picker, true);
  addThirdBtn.setAttribute("aria-expanded", "true");
  const search3 = $("compare-search-3");
  if (search3) search3.focus();
});
const search3El = $("compare-search-3");
if (search3El) search3El.addEventListener("input", async (e) => {
  const q = e.target.value.trim().toLowerCase();
  const box = $("compare-results-3");
  if (q.length < 2) { show(box, false); return; }
  const dir = await loadDirectory();
  if ($("compare-search-3").value.trim().toLowerCase() !== q) return;
  if (directoryFailed()) { showDirectoryFailure(box, () => $("compare-search-3").dispatchEvent(new Event("input"))); return; }
  const matches = localMatches(e.target.value.trim(), dir);
  renderCompareResults3(matches, e.target.value.trim());
});

// Copy comparison link (Batch 14): the link the compare run
// restored into the URL — the pair the page shows, not the
// second briefing's own ticker. Falls back to a textarea copy
// where the async clipboard API is unavailable.
const shareBtn = $("comparison-share");
if (shareBtn) shareBtn.addEventListener("click", async () => {
  const link = lastComparisonLink || location.href;
  let ok = false;
  try { await navigator.clipboard.writeText(link); ok = true; }
  catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = link; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch { ok = false; }
  }
  if (!ok) {
    const st = $("briefing-copy-status") || $("compare-note");
    if (st) { st.textContent = "Copy failed — copy the address bar URL instead."; show(st, true); }
    return;
  }
  const orig = shareBtn.textContent;
  shareBtn.textContent = "Link copied";
  setTimeout(() => { shareBtn.textContent = orig; }, 2000);
});

// Copy briefing link (Round 19:06, backlog #3): the shareable
// URL existed (?ticker=, plus ?quarter= for older quarters) but
// nothing surfaced it. Built from the briefing on screen, not
// location.href, so compare/sample params never leak into it.
// currentQuarter is "" for the latest quarter and is corrected
// in render() when a run falls back, so it names what is shown.
const copyLinkBtn = $("briefing-copy-link");
if (copyLinkBtn) copyLinkBtn.addEventListener("click", async () => {
  const status = $("briefing-copy-status");
  if (!lastBriefing || $("sample-preview-banner")) {
    if (status) status.textContent = "Run a live briefing to copy its link.";
    return;
  }
  const linkQuarter = lastBriefing.quarter_label || currentQuarter;
  const link = `${location.origin}${location.pathname}?ticker=${encodeURIComponent(lastBriefing.ticker)}`
    + (linkQuarter ? `&quarter=${encodeURIComponent(linkQuarter)}` : "");
  let ok = false;
  try { await navigator.clipboard.writeText(link); ok = true; }
  catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = link; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch { ok = false; }
  }
  const msg = ok ? "Link copied" : "Copy failed";
  if (status) status.textContent = ok ? "Briefing link copied." : "Copy failed — copy the address bar URL instead.";
  const orig = copyLinkBtn.textContent;
  copyLinkBtn.textContent = msg;
  setTimeout(() => { copyLinkBtn.textContent = orig; }, 2000);
});

// Native share (19:18 batch): only where the platform offers it;
// falls back to the copy-link button, which stays visible.
const shareBriefingBtn = $("briefing-share");
const shareProbe = { title: "Earnings Ledger", text: "Critic-verified earnings briefing", url: location.origin + location.pathname };
if (shareBriefingBtn && navigator.share
    && (!navigator.canShare || navigator.canShare(shareProbe))) {
  shareBriefingBtn.hidden = false;
  shareBriefingBtn.addEventListener("click", async () => {
    if (!lastBriefing || $("sample-preview-banner")) return;
    const shareQuarter = lastBriefing.quarter_label || currentQuarter;
    const url = `${location.origin}${location.pathname}?ticker=${encodeURIComponent(lastBriefing.ticker)}`
      + (shareQuarter ? `&quarter=${encodeURIComponent(shareQuarter)}` : "");
    const quarter = lastBriefing.quarter_label || currentQuarter || "latest quarter";
    const verdict = truncateAtWord(lastBriefing.verdict || "", 180);
    const withheldShare = withheldInfo(lastBriefing);
    const text = `${lastBriefing.ticker} ${quarter} — Critic-verified earnings briefing.${verdict ? ` ${verdict}` : ""}${withheldShare ? ` Critic approved with ${withheldShare.count != null ? withheldShare.count + " " : ""}flagged claims withheld — verified subset only.` : ""}`;
    if (navigator.canShare && !navigator.canShare({ title: `${lastBriefing.ticker} ${quarter} — Earnings Ledger`, text, url })) {
      const st = $("briefing-copy-status");
      if (st) st.textContent = "Sharing isn't available for this briefing — use Copy link instead.";
      return;
    }
    try {
      await navigator.share({ title: `${lastBriefing.ticker} ${quarter} — Earnings Ledger`, text, url });
      const st = $("briefing-copy-status");
      if (st) st.textContent = "Briefing shared.";
    } catch (e) {
      if (e && e.name === "AbortError") return; // user cancelled
      const st = $("briefing-copy-status");
      if (st) st.textContent = "Share failed — use Copy link instead.";
    }
  });
}

// Briefing jump chips (Round 19:06): buttons, not anchors — an
// anchor pushes a null-state history entry and the popstate
// handler would exit focus mode on Back. Focus lands on the
// section so keyboard/SR users continue from there.
document.querySelectorAll("[data-jump-target]").forEach((chip) => {
  chip.addEventListener("click", () => {
    const id = chip.dataset.jumpTarget;
    if (!scrollToSection(id)) return;
    pendingSection = "";
    try {
      const url = new URL(location.href);
      url.searchParams.set("section", id);
      history.replaceState(null, "", url);
    } catch { /* URL sharing is best-effort */ }
  });
});

// Trend metric switcher (Batch 15): re-renders only the trend
// chart from the facts already held — no new pipeline call.
document.querySelectorAll("[data-trend-metric]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const m = btn.dataset.trendMetric;
    if (!m || m === trendMetric) return;
    trendMetric = m;
    document.querySelectorAll("[data-trend-metric]").forEach((b) => {
      b.classList.toggle("is-active", b === btn);
      b.setAttribute("aria-pressed", String(b === btn));
    });
    // Mid-run, or when the briefing on screen is not the
    // current ticker's, the switch is a preference only — no
    // redraw against partial/stale facts.
    if (running || sampleActive || !lastBriefing || lastBriefing.ticker !== currentTicker) return;
    if (lastScoutFacts.length) updateTrendChart();
    renderHistory(lastBriefing.ticker);
  });
});

// Long-chart range: re-slices the cached payload, no refetch.
document.querySelectorAll("[data-long-range]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const n = Number(btn.dataset.longRange);
    if (!Number.isFinite(n) || n === longRangeQuarters) return;
    longRangeQuarters = n;
    if (!sampleActive && longHistoryPayload) drawLongChart();
    else paintLongRange(0);
  });
});

// Recent searches strip: what other visitors searched for, from
// the search log. Clicking a chip runs that search again (which
// itself gets logged, like any search). Stays hidden when the
// log is unreachable.
const TICKER_ALIASES = { goog: "GOOGL", google: "GOOGL", alphabet: "GOOGL", facebook: "META", aws: "AMZN" };
function normalizeSearchEntry(entry, dirByTicker) {
  const rawQuery = String((entry && entry.query) || "").trim();
  const rawTicker = String((entry && entry.ticker) || "").trim().toUpperCase();
  if (!rawTicker || !dirByTicker.has(rawTicker)) return null;
  const canonical = dirByTicker.get(rawTicker);
  // Reject mismatched label + ticker pairs (e.g. "WMG" paired with ticker "DE").
  if (rawQuery) {
    const qLower = rawQuery.toLowerCase();
    const cName = String(canonical.name || "").toLowerCase();
    const cTicker = rawTicker.toLowerCase();
    const aliasTarget = TICKER_ALIASES[qLower];
    const queryMatchesTicker = qLower === cTicker || aliasTarget === rawTicker || (qLower.length >= 3 && cTicker.startsWith(qLower));
    const queryMatchesName = cName.includes(qLower) || (qLower.length >= 3 && cName.split(/\W+/).some((w) => w.startsWith(qLower)));
    if (!queryMatchesTicker && !queryMatchesName) return null;
  }
  return { ticker: rawTicker, name: canonical.name || rawTicker, ts: entry.ts || entry.timestamp || entry.savedAt || entry.created_at || null };
}
async function renderRecentSearches() {
  const wrap = $("recent-searches");
  const chips = $("recent-chips");
  if (!wrap || !chips) return;
  try {
    const [resp, dir] = await Promise.all([
      elFetchTimeout(LOG_URL + "/recent?limit=40"),
      loadDirectory(),
    ]);
    if (!resp.ok) { show(wrap, false); return; }
    const body = await resp.json();
    const dirByTicker = new Map((dir || []).map((c) => [String(c.ticker || "").toUpperCase(), c]));
    const seen = new Set();
    const items = [];
    for (const s of (body.searches || [])) {
      const clean = normalizeSearchEntry(s, dirByTicker);
      if (!clean || seen.has(clean.ticker)) continue;
      seen.add(clean.ticker);
      items.push(clean);
      if (items.length >= 8) break;
    }
    if (!items.length) {
      chips.innerHTML = `<p class="disc-empty">No verified recent searches yet.</p>`;
      return;
    }
    chips.innerHTML = items.slice(0, 6).map((s) =>
      `<button type="button" class="chip search-match disc-row" data-ticker="${esc(s.ticker)}">${logoImg(s.ticker, "logo-img logo-chip")}${esc(s.name)} <span class="tag tag-gray">${esc(s.ticker)}</span>${s.ts ? ` <span class="disc-time">${esc(relativeTimeText(typeof s.ts === "number" ? s.ts : Date.parse(s.ts)))}</span>` : ""}</button>`).join("");
    chips.querySelectorAll(".search-match").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (running) return;
        $("company-search").value = btn.dataset.ticker;
        getBriefing(btn.dataset.ticker);
      });
    });
    show(wrap, true);
  } catch { show(wrap, false); }
}
renderRecentSearches();

// Most searched strip: top queries by count from the search log.
// Same chip behavior as recent searches; stays hidden when the
// log is unreachable or empty.
async function renderMostSearched() {
  const wrap = $("most-searched");
  const chips = $("most-chips");
  if (!wrap || !chips) return;
  try {
    const resp = await elFetchTimeout(LOG_URL + "/stats");
    if (!resp.ok) { show(wrap, false); return; }
    const body = await resp.json();
    const top = (body.top || []).filter((t) => t.query && t.count > 0).slice(0, 8);
    if (!top.length) { show(wrap, false); return; }
    // Batch 59: a ranked volume list — rank, query, a bar sized to
    // the top query's count, and the count. The old "×N" chips
    // showed volume as text; the bar shows it at a glance.
    const max = Math.max(...top.map((t) => t.count));
    chips.innerHTML = top.map((t, i) =>
      `<button type="button" class="vol-row disc-row" data-q="${esc(t.query)}" data-rank="${i + 1}" aria-label="Rank ${i + 1}: ${esc(t.query)}, searched ${t.count} times"><span class="vol-rank rank-${i + 1}${i < 3 ? ` medal medal-${["gold", "silver", "bronze"][i]}` : ""}" data-rank="${i + 1}">${i + 1}</span><span class="vol-query">${esc(t.query)}</span><span class="vol-track"><span class="vol-bar" style="width: ${Math.max(6, Math.round((t.count / max) * 100))}%"></span></span><span class="vol-count">${t.count}</span></button>`).join("");
    chips.querySelectorAll(".vol-row").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("company-search").value = btn.dataset.q;
        searchCompanies();
      });
    });
    show(wrap, true);
  } catch { show(wrap, false); }
}
renderMostSearched();

// Recent briefings strip: the briefings already saved in this
// browser's cache, newest first. Clicking one restores it instantly
// through the normal cache path (banner + Refresh included) — it
// never re-runs the pipeline and never writes a search-log row.
// Stored only on this device, in localStorage; Clear wipes the keys.
function listCachedBriefings() {
  const items = [];
  const expiredKeys = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith("ame_briefing_")) continue;
      try {
        const entry = JSON.parse(localStorage.getItem(key));
        if (!entry || !entry.briefing || !entry.savedAt) continue;
        if (cacheEntryExpired(entry.savedAt)) { expiredKeys.push(key); continue; }
        const rest = key.slice("ame_briefing_".length);
        const cut = rest.lastIndexOf("_");
        const ticker = entry.briefing.ticker || (cut > 0 ? rest.slice(0, cut) : rest);
        const q = cut > 0 ? rest.slice(cut + 1) : "";
        items.push({ ticker, quarter: q === "LATEST" ? "" : q, label: entry.briefing.quarter_label || "", savedAt: entry.savedAt, verdict: entry.briefing.verdict || "" });
      } catch { /* skip corrupt entries */ }
    }
  } catch { return []; }
  expiredKeys.forEach((k) => { try { localStorage.removeItem(k); } catch {} });
  items.sort((a, b) => b.savedAt - a.savedAt);
  return dedupeBriefingItems(items);
}
// [PHASE1-PURE:dedupeBriefingItems]
// One chip per (ticker, quarter label): the same briefing can sit under
// several cache keys (legacy ame_briefing_<T>, LATEST, explicit quarter),
// and each key used to render its own identical chip — NVDA · Jul 2026
// showed four times live (Nov 5, 2026). Keep the newest save per label.
function dedupeBriefingItems(items) {
  const seen = new Set();
  return items.filter((it) => {
    const k = `${it.ticker}|${it.label}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
// [/PHASE1-PURE]
// Short chip label for a quarter: "quarter ended 2026-08-30" is
// too long for a chip, so it reads "Aug 2026". Calendar labels
// ("Q3 2026") pass through unchanged. Display only — the briefing
// itself keeps the full label.
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function shortQuarterLabel(label) {
  const m = /^quarter ended (\d{4})-(\d{2})-\d{2}$/.exec(String(label || ""));
  if (!m) return label || "";
  return `${SHORT_MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}
function relativeTimeText(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return "";
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return days === 1 ? "1d ago" : `${days}d ago`;
}
function verdictDotHtml(verdict) {
  const v = String(verdict || "");
  if (!v) return "";
  const cls = /beat|grew|growth|rose|strong|record/i.test(v) && !/miss|declin|fell|weak/i.test(v)
    ? "verdict-dot-positive"
    : /miss|declin|fell|weak|dropped/i.test(v) ? "verdict-dot-negative" : "verdict-dot-neutral";
  return `<span class="verdict-dot ${cls}" aria-hidden="true"></span>`;
}
function renderRecentBriefings() {
  const wrap = $("recent-briefings");
  const chips = $("recent-briefing-chips");
  if (!wrap || !chips) return;
  const items = listCachedBriefings();
  const count = $("recent-briefings-count");
  if (!items.length) {
    // Batch 60: the card always shows — a fresh browser has no
    // cached briefings, and hiding the card left an empty third
    // column in the Discover grid. An empty state instead.
    chips.innerHTML = `<p class="disc-empty">No saved briefings yet — run one and it will appear here.</p>`;
    if (count) count.textContent = "0";
    show(wrap, true);
    return;
  }
  chips.innerHTML = items.slice(0, 6).map((it) =>
    `<button type="button" class="chip disc-row" data-t="${esc(it.ticker)}" data-q="${esc(it.quarter)}" aria-label="Open saved ${esc(it.ticker)} briefing${it.label ? `, ${esc(it.label)}` : ""}">${verdictDotHtml(it.verdict)}${logoImg(it.ticker, "logo-img logo-chip")}${esc(it.ticker)}${it.label ? ` <span class="tag tag-gray disc-quarter">${esc(shortQuarterLabel(it.label))}</span>` : ""}${it.savedAt ? ` <span class="disc-time">${esc(relativeTimeText(it.savedAt))}</span>` : ""}</button>`).join("");
  if (count) count.textContent = String(items.length);
  chips.querySelectorAll(".chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (running) return;
      getBriefing(btn.dataset.t, btn.dataset.q);
    });
  });
  show(wrap, true);
}
$("recent-briefings-clear").addEventListener("click", () => {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("ame_briefing_")) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch { /* cache is best-effort */ }
  renderRecentBriefings();
});
renderRecentBriefings();

// Dark mode (Batch 16): the head script already set data-theme
// before first paint; this syncs the button label, the Chart.js
// defaults, and any charts already drawn. Stored choice wins on
// the next visit; otherwise the OS setting applies (head script).
function currentTheme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}
function applyTheme(theme, persist) {
  document.documentElement.dataset.theme = theme;
  if (persist) { try { localStorage.setItem("ame_theme_v2", theme); } catch {} }
  const toggle = $("theme-toggle");
  if (toggle) { toggle.setAttribute("aria-pressed", String(theme === "dark")); } // label spans live in markup; never overwrite
  const tc = $("theme-color"); if (tc) tc.setAttribute("content", theme === "dark" ? "#0a0a0c" : "#f7f7f5");
  if (typeof Chart !== "undefined") {
    Chart.defaults.color = theme === "dark" ? "#a8a8b3" : "#595961";
    Chart.defaults.borderColor = theme === "dark" ? "#26262a" : "#e6e6e3";
  }
  if (lastScoutFacts.length || lastAnalystClaims.length) updateAllCharts();
  // History / cash-return / race canvases carry baked-in colours
  // too — redraw them from their caches on a theme flip.
  if (!sampleActive && lastBriefing && lastBriefing.ticker) {
    if (chartInstances.vs || chartInstances.long) renderHistory(lastBriefing.ticker);
    if (chartInstances.cashreturn) renderCashReturn(lastBriefing.ticker);
  }
  if (!sampleActive && lastComparison && chartInstances["growth-race"]) {
    renderGrowthRace(lastComparison.briefings.map((b) => b.ticker));
  }
}
const themeToggle = $("theme-toggle");
if (themeToggle) themeToggle.addEventListener("click", () =>
  applyTheme(currentTheme() === "dark" ? "light" : "dark", true));
applyTheme(currentTheme());

// Shareable briefing links: ?ticker=INTC runs that briefing on load,
// with ?quarter=Q2%202026 when the link names an older quarter.
// ?ticker=BASE&compare=SECOND additionally runs the compare flow
// once the base briefing finishes (Batch 14).
// Feature 17: the share link for a same-company compare carries
// &compareQuarter=<label> alongside ?ticker=<T>&compare=<T>.
// parseShareLink is a pure function so the round-trip is
// harness-testable. An invalid compareQuarter is dropped, never
// run as the latest quarter (getBriefing would turn a bad label
// into ""), so a bad link restores the base briefing only.
function parseShareLink(search) {
  const params = new URLSearchParams(search || "");
  // Tickers may carry a dot or dash class suffix (BRK.B, BF-A).
  const tickerRe = /^[A-Za-z][A-Za-z0-9.\-]{0,9}$/;
  // A "quarter ended" date must be a real calendar date and not
  // in the future; anything else falls back to the latest.
  const validQuarter = (q) => {
    const m = /^quarter ended (\d{4})-(\d{2})-(\d{2})$/.exec(q || "");
    if (!m) return /^Q[1-4] \d{4}$/.test(q || "") ? q : "";
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const real = d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
    const today = new Date(); today.setHours(23, 59, 59, 999);
    return real && d <= today ? q : "";
  };
  const param = params.get("ticker");
  if (!param || !tickerRe.test(param.trim())) return null;
  const baseTicker = param.trim().toUpperCase();
  const out = { baseTicker, quarter: validQuarter(params.get("quarter") ? params.get("quarter").trim() : ""), second: null, compareQuarter: null, third: null };
  const cParam = params.get("compare");
  if (cParam && tickerRe.test(cParam.trim())) {
    const second = cParam.trim().toUpperCase();
    if (second !== baseTicker) {
      out.second = second;
      // Feature 18: the third company — only when it differs
      // from both companies already in the comparison.
      const tParam = params.get("compare2");
      if (tParam && tickerRe.test(tParam.trim())) {
        const third = tParam.trim().toUpperCase();
        if (third !== baseTicker && third !== second) out.third = third;
      }
    } else {
      const cq = params.get("compareQuarter");
      if (cq && validQuarter(cq.trim())) {
        out.second = second;
        out.compareQuarter = cq.trim();
      }
    }
  }
  return out;
}
try {
  const parsed = parseShareLink(location.search);
  if (parsed) {
    const { baseTicker, quarter, second, compareQuarter, third } = parsed;
    $("company-search").value = baseTicker;
    if (second && !compareQuarter) {
      pendingAutoCompare = { second, base: baseTicker };
      if (third) pendingThirdCompare = third;
      const cs = $("compare-search");
      if (cs) cs.value = second;
    } else if (second && compareQuarter) {
      pendingAutoCompare = { second, base: baseTicker, compareQuarter };
    }
    // getBriefing validates the quarter itself (calendar "Qn YYYY"
    // and fiscal "quarter ended YYYY-MM-DD" both pass); the load
    // path must not pre-filter to calendar labels only, or a
    // shared fiscal link reloads as the latest quarter instead
    // of restoring its saved briefing (Batch 20 fix).
    suppressFocusPush = true;
    if (!maybeOfferResume(baseTicker, quarter)) getBriefing(baseTicker, quarter);
    suppressFocusPush = false;
  }
} catch { /* a bad share link never breaks the page */ }

// Rail steps + legend: jump to that agent's card. Background last,
// so a CDN failure can never block search or the briefing.
document.querySelectorAll(".loop-leg").forEach((btn) => {
  btn.addEventListener("click", () => {
    collapseRunDetails(true);
    show($("agents"), true);
    const target = $(`card-${btn.dataset.jump}`);
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
    target.focus({ preventScroll: true });
  });
});
// Baton steps are status list items, not controls — the
// .loop-leg buttons above are the keyboard/SR jump path.
// ---- Phase 1 wiring (Features 3, 4, 5) ----
// Find box (Feature 3): input + Prev/Next, wired once; render()
// resets its state per briefing.
const findInput = $("briefing-find-input");
if (findInput) {
  findInput.placeholder = "Find in claims, story & sources…";
  findInput.setAttribute("aria-label", "Find in claims, story and sources");
  findInput.addEventListener("input", runFind);
  findInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (!findHits.length) runFind();
    else stepFind(e.shiftKey ? -1 : 1);
  });
}
updateFindUi();
const findPrev = $("briefing-find-prev");
if (findPrev) findPrev.addEventListener("click", () => stepFind(-1));
const findNext = $("briefing-find-next");
if (findNext) findNext.addEventListener("click", () => stepFind(1));

// Keyboard shortcuts (Feature 5): "/" focuses search (never
// inserts the "/" character, never fires from inside a field);
// Esc closes one layer per press — popover, then search
// results, then compare results.
document.addEventListener("keydown", (e) => {
  const tag = (e.target && e.target.tagName) || "";
  const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable);
  const focusSearchBox = () => {
    const s = document.body.classList.contains("focus-mode") ? $("focus-search") : $("company-search");
    if (s) { s.focus(); s.select(); }
  };
  if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) {
    e.preventDefault(); focusSearchBox(); return;
  }
  if (e.key === "/" && !inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault(); focusSearchBox(); return;
  }
  if (e.key === "Escape") {
    if (popoverOpen()) { closePopover(); return; }
    const fr = $("focus-search-results");
    if (fr && !fr.hidden) { show(fr, false); return; }
    const cr = $("company-results");
    if (cr && !cr.hidden) { show(cr, false); return; }
    const cpr = $("compare-results");
    if (cpr && !cpr.hidden) { show(cpr, false); return; }
    const cpr3 = $("compare-results-3");
    if (cpr3 && !cpr3.hidden) {
      show(cpr3, false);
      const s3 = $("compare-search-3");
      if (s3) s3.focus({ preventScroll: true });
      return;
    }
    if (!inField && document.body.classList.contains("focus-mode")) exitFocusMode();
  }
});
// Click-outside closes the popover (openers stopPropagation, so
// the click that opens it never reaches this listener).
document.addEventListener("click", (e) => {
  if (popoverOpen() && popoverEl && !popoverEl.contains(e.target)) closePopover(false);
});

// Explainer card (Feature 4): first visit only; "Got it" sets
// the dismissal key; the footer link re-shows it (and never
// touches the briefing cache).
const explainerCard = $("explainer-card");
if (explainerCard) {
  try { if (!localStorage.getItem("ame_explainer_dismissed")) show(explainerCard, true); } catch {}
}
const explainerBtn = $("explainer-gotit");
if (explainerBtn) explainerBtn.addEventListener("click", () => {
  try { localStorage.setItem("ame_explainer_dismissed", "1"); } catch {}
  show(explainerCard, false);
});
const explainerAgain = $("explainer-again");
if (explainerAgain) explainerAgain.addEventListener("click", () => {
  try { localStorage.removeItem("ame_explainer_dismissed"); } catch {}
  show(explainerCard, true);
  if (explainerCard) explainerCard.scrollIntoView({ block: "nearest" });
});

// Glossary list (Feature 2): the footer link toggles a full
// list of all eight definitions — the same GLOSSARY text, one
// page section, no new page.
const glossaryList = $("glossary-list");
const glossaryItems = $("glossary-items");
if (glossaryItems) {
  glossaryItems.innerHTML = Object.entries(GLOSSARY).map(([term, def]) => {
    const slug = term.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    return `<div id="glossary-${esc(slug)}" data-glossary-term="${esc(term)}"><dt>${esc(term)}</dt><dd>${esc(def)}</dd></div>`;
  }).join("");
}
const glossaryLink = $("glossary-link");
if (glossaryLink) glossaryLink.addEventListener("click", () => {
  if (typeof running !== "undefined" && running) {
    setText($("focus-status"), `${currentTicker || "A briefing"} is still running — glossary opens when the run finishes.`);
    return;
  }
  const hidden = !glossaryList || glossaryList.hidden;
  show(glossaryList, hidden);
  glossaryLink.setAttribute("aria-expanded", String(hidden));
  if (hidden && glossaryList) { glossaryList.scrollIntoView({ block: "nearest" }); const h = $("glossary-heading"); if (h) h.focus({ preventScroll: true }); }
});



// ---------------------------------------------------------------------------
// Audit Fix Patch: Read-only sample briefing preview (AAPL) & Critic log stub
// ---------------------------------------------------------------------------
const SAMPLE_AAPL_BRIEFING = {
  ticker: "AAPL",
  name: "Apple Inc.",
  quarter: "Sample quarter (illustrative preview — not a real report)",
  verdict: "Sample briefing — illustrative figures only. Nothing here was checked against a filing; run a live briefing for verified numbers.",
  claims: [
    { metric: "Total revenue", value: "$94.9B", change: "+6.1% YoY", formula: "(94.9 - 89.5) / 89.5", source: "Illustrative — not a filing" },
    { metric: "Operating income", value: "$29.6B", change: "+9.6% YoY", formula: "94.9 - 65.3", source: "Illustrative — not a filing" },
    { metric: "Operating margin", value: "31.2%", change: "+100 bps YoY", formula: "29.6 / 94.9", source: "Illustrative — not a filing" },
    { metric: "Diluted EPS (non-GAAP)", value: "$1.64", change: "vs $1.60 est.", formula: "Net income / diluted shares", source: "Illustrative — not a filing" }
  ],
  criticChecks: [
    { check: "Revenue YoY growth", reported: "+6.1%", recomputed: "+6.03%", delta: "0.07 pp (rounding)", status: "SAMPLE" },
    { check: "Operating margin", reported: "31.2%", recomputed: "31.19%", delta: "0.01 pp (rounding)", status: "SAMPLE" },
    { check: "EPS vs consensus beat", reported: "+$0.04", recomputed: "+$0.04", delta: "0.00", status: "SAMPLE" }
  ],
  story: "This static read-only preview shows the layout of an Earnings Ledger briefing without querying the live pipeline or modifying shared search history. The figures are illustrative placeholders — they do not link to any source filing and were not checked by the Critic. Run a live briefing to see real claims, each traced to its filing period and arithmetic check."
};

function openSampleBriefing(requestedTicker) {
  const requested = String(requestedTicker || "").trim().toUpperCase();
  try { elStopAudio(); } catch {}
  document.querySelectorAll(".trust-tier").forEach((el) => el.remove());
  sampleActive = true;
  setRunFailed(false);
  clearErrorExtras();
  clearSectionTracking();
  pendingThirdCompare = null;
  closePopover(false);
  hideCacheBanner();
  clearBriefingChrome();
  // Shareable sample link; getBriefing deletes ?sample= on a
  // live run so the URL never claims sample over live data.
  try {
    const url = new URL(location.href);
    ["ticker", "quarter", "compare", "compare2", "compareQuarter"].forEach((k) => url.searchParams.delete(k));
    url.searchParams.set("sample", "AAPL");
    history.replaceState(null, "", url);
  } catch { /* URL sharing is best-effort */ }
  enterFocusMode("AAPL — sample briefing", "Sample preview — illustrative figures only");
  collapseRunDetails(false);
  show($("workspace-empty-state"), false);
  show($("agents"), false);
  show($("error"), false);
  show($("comparison"), false);
  show($("log"), false);
  // Sample after a real briefing must not mix stale sections:
  // hide everything render() and the async section renderers
  // can show, and clear the chart rail back to its empty state
  // (clearCharts drops the has-facts/has-claims rail classes).
  ["sec-takeaways", "sec-diagram", "sec-drivers", "sec-kpis",
   "sec-fineprint", "sec-market", "sec-past-reactions", "sec-watch",
   "sec-notes", "sec-filings", "sec-news", "sec-trend-table",
   "ownership", "sec-funnel", "chart-dividend-card", "chart-yield-card",
   "chart-cashreturn-card", "quarter-picker", "fiscal-note",
   "briefing-find", "find-saved-queries", "compare-box", "b-beatmiss", "b-checked", "glance-card",
   "briefing-actions", "sec-novel",
  ].forEach((id) => show($(id), false));
  // Jump chips still help in the sample; chips follow target
  // visibility (Compare/Ownership/Filings/Funnel have no sample
  // target, so refreshJumpChips hides them).
  show($("briefing-jump"), true);
  refreshJumpChips();
  clearCharts();
  const noteCard = document.querySelector(".note-card"); if (noteCard) noteCard.hidden = true;
  document.querySelectorAll(".chart-tools, .chart-data-table").forEach((el) => { el.hidden = true; });
  document.title = "AAPL — Sample preview | Earnings Ledger";
  const badge = $("b-critic-badge");
  if (badge) badge.textContent = "Sample — not Critic-verified";
  const criticPill = $("critic-log-status");
  if (criticPill) criticPill.textContent = "SAMPLE";
  const article = $("briefing");
  if (!article) return;
  const oldBanner = $("sample-preview-banner");
  if (oldBanner) oldBanner.remove();
  const banner = document.createElement("div");
  banner.id = "sample-preview-banner";
  banner.className = "sample-preview-banner";
  banner.innerHTML = `<span><strong>Sample preview (read-only):</strong> Illustrative AAPL layout${requested && requested !== "AAPL" ? ` — not ${esc(requested)} data` : ""}. No live API call or shared search log entry was created.</span><button type="button" class="btn-secondary" id="sample-run-live-btn">Run live AAPL briefing</button>`;
  article.prepend(banner);
  const liveBtn = $("sample-run-live-btn");
  if (liveBtn) liveBtn.addEventListener("click", () => getBriefing("AAPL"));

  const bLogo = $("b-logo");
  if (bLogo) bLogo.innerHTML = logoImg("AAPL", "logo-img logo-header");
  if ($("b-ticker")) $("b-ticker").textContent = SAMPLE_AAPL_BRIEFING.ticker;
  if ($("b-quarter")) $("b-quarter").textContent = SAMPLE_AAPL_BRIEFING.quarter;
  if ($("b-verdict")) $("b-verdict").textContent = SAMPLE_AAPL_BRIEFING.verdict;
  if ($("b-table")) {
    $("b-table").innerHTML = `<div class="table-wrap"><table class="analyst-table"><thead><tr><th scope="col">Metric</th><th scope="col">Value</th><th scope="col">Change</th><th scope="col">Formula</th><th scope="col">Source</th></tr></thead><tbody>` +
      SAMPLE_AAPL_BRIEFING.claims.map((c) =>
        `<tr><td><strong>${esc(c.metric)}</strong></td><td>${esc(c.value)}</td><td>${esc(c.change)}</td><td><code>${esc(c.formula)}</code></td><td>${esc(c.source)}</td></tr>`
      ).join("") + `</tbody></table></div>`;
  }
  criticAttempts = []; criticLogTicker = "";
  const criticSec = $("sec-critic-log");
  const criticBody = $("b-critic-log-body");
  if (criticSec && criticBody) {
    criticBody.innerHTML = SAMPLE_AAPL_BRIEFING.criticChecks.map((ck) =>
      `<tr><td>${esc(ck.check)}</td><td>Reported ${esc(ck.reported)} · Recomputed ${esc(ck.recomputed)} · Delta ${esc(ck.delta)}</td><td><span class="critic-pass-pill">${esc(ck.status)}</span></td></tr>`
    ).join("");
    show(criticSec, true);
  }
  if ($("b-story")) $("b-story").innerHTML = storyHtml(SAMPLE_AAPL_BRIEFING.story, { verdict: SAMPLE_AAPL_BRIEFING.verdict });
  const sampleStats = $("b-story-stats"); if (sampleStats) { sampleStats.innerHTML = ""; show(sampleStats, false); }
  if ($("b-model")) { $("b-model").textContent = "Static sample preview"; $("b-model").title = "Static sample preview"; }
  const wBannerSample = $("b-withheld-banner"); if (wBannerSample) wBannerSample.hidden = true;
  if ($("b-sources")) $("b-sources").innerHTML = `<li>Illustrative preview data — run a live briefing for real SEC filing links.</li>`;
  if ($("b-trace")) $("b-trace").textContent = "sample-preview-local";
  show(article, true);
  refreshJumpChips();
  if (applyPendingSection()) return;
  pendingSection = "";
  window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
  const v = $("b-verdict");
  if (v) v.focus({ preventScroll: true });
}

// Focus-bar search: run a second ticker without leaving focus
// mode. Same directory + localMatches + getBriefing path as the
// launcher search; Enter runs exact ticker, else first match.
const focusSearch = $("focus-search");
if (focusSearch) {
  let focusSuggestTimer = null;
  const runFocusPick = (ticker, query) => {
    show($("focus-search-results"), false);
    focusSearch.value = "";
    if (query) logSearch(query, ticker);
    getBriefing(ticker);
  };
  focusSearch.addEventListener("input", (e) => {
    const q = e.target.value.trim();
    const box = $("focus-search-results");
    if (q.length < 2) { show(box, false); return; }
    clearTimeout(focusSuggestTimer);
    focusSuggestTimer = setTimeout(async () => {
      const dir = await loadDirectory();
      if (focusSearch.value.trim() !== q) return;
      if (directoryFailed()) { showDirectoryFailure(box, () => focusSearch.dispatchEvent(new Event("input"))); return; }
      const matches = localMatches(q, dir);
      if (!matches.length) {
        box.innerHTML = `<p class="search-empty">No company matched "${esc(q)}" — try a different spelling, or a ticker like GOOGL.</p>`;
        announceSearch("focus-search-results", 0, q);
        show(box, true); return;
      }
      announceSearch("focus-search-results", matches.length, q);
      box.innerHTML = matches.map((m) =>
        `<button type="button" class="chip search-match" data-ticker="${esc(m.ticker)}">`
        + `${logoImg(m.ticker, "logo-img logo-chip")}${esc(m.name)} (${esc(m.ticker)})</button>`).join("");
      box.querySelectorAll(".search-match").forEach((btn) =>
        btn.addEventListener("click", () => runFocusPick(btn.dataset.ticker, q)));
      show(box, true);
    }, 120);
  });
  focusSearch.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    const q = focusSearch.value.trim();
    if (!q) return;
    const dir = await loadDirectory();
    const exact = (dir || []).find((c) => c.ticker.toUpperCase() === q.toUpperCase());
    const first = exact || localMatches(q, dir)[0];
    if (first) runFocusPick(first.ticker, q);
    else if (/^[A-Za-z.]{1,10}$/.test(q)) runFocusPick(q.toUpperCase(), q);
  });
}
const focusBack = $("focus-new-search");
if (focusBack) focusBack.addEventListener("click", () => exitFocusMode());
const sampleBtn = $("sample-briefing-btn");
if (sampleBtn) sampleBtn.addEventListener("click", openSampleBriefing);
document.querySelectorAll(".quick-ticker-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const t = btn.dataset.ticker;
    if (t) {
      $("company-search").value = t;
      getBriefing(t);
    }
  });
});

// Top nav glossary link auto-expands glossary
const navGlossary = $("nav-glossary-link");
if (navGlossary) navGlossary.addEventListener("click", (e) => {
  if (typeof running !== "undefined" && running) {
    if (e) e.preventDefault();
    setText($("focus-status"), `${currentTicker || "A briefing"} is still running — glossary opens when the run finishes.`);
    return;
  }
  const wasFocus = document.body.classList.contains("focus-mode");
  if (wasFocus) exitFocusMode();
  if (glossaryList) show(glossaryList, true);
  if (glossaryLink) glossaryLink.setAttribute("aria-expanded", "true");
  const h = $("glossary-heading");
  if (h) setTimeout(() => { h.scrollIntoView({ block: "nearest" }); h.focus({ preventScroll: true }); }, wasFocus ? 400 : 0);
});
if (location.hash === "#glossary-list" && glossaryList) {
  show(glossaryList, true);
  if (glossaryLink) glossaryLink.setAttribute("aria-expanded", "true");
}
// Support ?sample=AAPL preview deep link
try {
  const sp = new URLSearchParams(location.search);
  if (sp.get("sample") && !sp.get("ticker")) {
    suppressFocusPush = true;
    openSampleBriefing(sp.get("sample"));
    suppressFocusPush = false;
  }
} catch {}

// ---- Round 19:52 batch: watchlist, claims CSV, Markdown copy, glossary search ----
// Watchlist (competitor pattern: every finance terminal has one).
// Local only — no account, no server copy.
function readWatchlist() {
  try { const v = JSON.parse(localStorage.getItem("el:watchlist") || "[]"); return Array.isArray(v) ? v.filter((t) => /^[A-Z.\-]{1,12}$/.test(t)) : []; }
  catch { return []; }
}
function isWatched(t) { return readWatchlist().includes(String(t || "").toUpperCase()); }
// Next earnings from the calendar data already loaded — never a
// fetch, never a guess. Outside the loaded window (or before it
// loads) the chip says so instead of inventing a date.
function nextEarningsFor(ticker) {
  if (typeof calCache === "undefined" || !calCache || !Array.isArray(calCache.days)) return null;
  const t = String(ticker || "").toUpperCase();
  const todayIso = calTodayIso();
  let best = null;
  for (const day of calCache.days) {
    if (!day || !day.date || day.date < todayIso || day.error) continue;
    for (const r of day.rows || []) {
      if (String(r.ticker || "").toUpperCase() !== t) continue;
      if (!best || day.date < best.date) best = { date: day.date, time: r.time || "" };
    }
  }
  return best;
}
function watchNextText(ticker) {
  const next = nextEarningsFor(ticker);
  if (!next) return "Next earnings not in this window";
  const days = Math.round((new Date(`${next.date}T00:00:00`) - new Date(`${calTodayIso()}T00:00:00`)) / 86400000);
  const rel = days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days}d`;
  const d = new Date(`${next.date}T00:00:00`);
  const when = d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const timing = next.time === "before" ? " before open" : next.time === "after" ? " after close" : "";
  return `Next earnings ${when}${timing} (${rel})`;
}
function renderWatchlist() {
  const card = $("watchlist-card"), chips = $("watchlist-chips"), count = $("watchlist-count");
  const list = readWatchlist();
  if (card) card.hidden = false;
  if (count) count.textContent = String(list.length);
  if (chips && !list.length) {
    chips.innerHTML = `<p class="disc-empty">Star a briefing to pin it here — watchlist stays in this browser.</p>`;
  } else if (chips) {
    const sorted = [...list].sort((a, b) => {
      const na = nextEarningsFor(a), nb = nextEarningsFor(b);
      if (!na && !nb) return a.localeCompare(b);
      if (!na) return 1; if (!nb) return -1;
      return na.date.localeCompare(nb.date);
    });
    chips.innerHTML = sorted.map((t) => {
      const next = watchNextText(t);
      return `<span class="chip watch-chip">`
        + `<button type="button" class="watch-run" data-watch-ticker="${esc(t)}" aria-label="Run briefing for ${esc(t)}. ${esc(next)}">${logoImg(t, "logo-img logo-chip")}<span>${esc(t)}</span><span class="watch-next">${esc(next)}</span></button>`
        + `<button type="button" class="watch-remove" data-watch-remove="${esc(t)}" aria-label="Remove ${esc(t)} from watchlist">×</button></span>`;
    }).join("");
    chips.querySelectorAll("[data-watch-ticker]").forEach((b) =>
      b.addEventListener("click", () => getBriefing(b.dataset.watchTicker)));
    chips.querySelectorAll("[data-watch-remove]").forEach((b, idx) =>
      b.addEventListener("click", () => {
        const t = b.dataset.watchRemove;
        const next = readWatchlist().filter((x) => x !== t);
        try { localStorage.setItem("el:watchlist", JSON.stringify(next)); } catch {}
        renderWatchlist();
        setText($("watchlist-status"), `${t} removed from your watchlist.`);
        const removes = chips.querySelectorAll("[data-watch-remove]");
        const focusEl = removes[Math.min(idx, removes.length - 1)] || $("watchlist-card");
        if (focusEl) focusEl.focus({ preventScroll: true });
      }));
  }
  const btn = $("briefing-watch");
  if (btn && lastBriefing) {
    const on = isWatched(lastBriefing.ticker);
    btn.textContent = on ? "★ Watching" : "☆ Watch";
    btn.setAttribute("aria-pressed", String(on));
    btn.setAttribute("aria-label", on ? `Remove ${lastBriefing.ticker} from watchlist` : `Add ${lastBriefing.ticker} to watchlist`);
  }
}
const watchBtn = $("briefing-watch");
if (watchBtn) watchBtn.addEventListener("click", () => {
  if (!lastBriefing || $("sample-preview-banner")) return;
  const t = String(lastBriefing.ticker || "").toUpperCase();
  let list = readWatchlist();
  const el2Evict = !list.includes(t) && list.length >= 50 ? list[0] : null;
  list = list.includes(t) ? list.filter((x) => x !== t) : [...list, t].slice(-50);
  try { localStorage.setItem("el:watchlist", JSON.stringify(list)); } catch {}
  renderWatchlist();
  const st = $("briefing-copy-status");
  if (el2Evict && st) setTimeout(() => { st.textContent = `Watchlist limit 50 reached — ${el2Evict} was removed to add ${t}.`; }, 0);
  if (st) st.textContent = list.includes(t) ? `${t} added to your watchlist.` : `${t} removed from your watchlist.`;
});
renderWatchlist();
// Keep the star honest when a new briefing renders.
const _renderWatchOrig = render;
render = function (b, ...rest) { _renderWatchOrig(b, ...rest); renderWatchlist(); };

// Claims CSV: the verified table, exportable, derivation included.
const csvBtn = $("briefing-claims-csv");
if (csvBtn) csvBtn.addEventListener("click", () => {
  const st = $("briefing-copy-status");
  if (!lastBriefing || $("sample-preview-banner") || !lastAnalystClaims.length) {
    if (st) st.textContent = "Run a live briefing first — sample figures are never exported.";
    return;
  }
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["ticker", "quarter", "metric", "period", "result", "detail", "derivation"],
    ...lastAnalystClaims.map((c) => { const p = parseClaim(c);
      return [lastBriefing.ticker, lastBriefing.quarter_label || currentQuarter || "", p.metric, p.period, p.value, p.detail, p.derivation]; })];
  const blob = new Blob([rows.map((r) => r.map(cell).join(",")).join("\n")], { type: "text/csv" });
  const aEl = document.createElement("a");
  aEl.href = URL.createObjectURL(blob);
  aEl.download = `${lastBriefing.ticker}-${(lastBriefing.quarter_label || "latest").replace(/\s+/g, "-")}-claims.csv`;
  document.body.appendChild(aEl); aEl.click(); aEl.remove();
  setTimeout(() => URL.revokeObjectURL(aEl.href), 4000);
  if (st) st.textContent = "Claims CSV downloaded.";
});

// Copy as Markdown: verdict + top claims + canonical link, for notes.
const mdBtn = $("briefing-copy-md");
if (mdBtn) mdBtn.addEventListener("click", async () => {
  const st = $("briefing-copy-status");
  if (!lastBriefing || $("sample-preview-banner")) { if (st) st.textContent = "Run a live briefing to copy it."; return; }
  const linkQuarter = lastBriefing.quarter_label || currentQuarter;
  const link = `${location.origin}${location.pathname}?ticker=${encodeURIComponent(lastBriefing.ticker)}`
    + (linkQuarter ? `&quarter=${encodeURIComponent(linkQuarter)}` : "");
  const top = lastAnalystClaims.slice(0, 5).map((c) => { const p = parseClaim(c); return `- ${p.metric}: ${p.value}${p.detail ? ` (${p.detail})` : ""}`; });
  const text = [`## ${lastBriefing.ticker} — ${lastBriefing.quarter_label || "latest quarter"}`, "",
    lastBriefing.verdict || "", "", ...top, "", `Verified briefing: ${link}`,
    "Every figure traces to an SEC filing. Not investment advice."].join("\n");
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch {}
  if (st) st.textContent = ok ? "Briefing copied as Markdown." : "Copy failed in this browser.";
});

renderRecentCompares();
wireComparisonSwap();

// Glossary search: filter the existing definitions, live count.
// C14: empty state + Clear, count debounced so SR users are not
// spammed per keystroke.
const glossSearch = $("glossary-search");
if (glossSearch) {
  let glossCountTimer = null;
  let glossEmpty = $("glossary-empty");
  if (!glossEmpty && glossaryItems && glossaryItems.parentNode) {
    glossEmpty = document.createElement("div");
    glossEmpty.id = "glossary-empty";
    glossEmpty.className = "glossary-empty";
    glossEmpty.hidden = true;
    glossEmpty.innerHTML = `<p>No glossary terms match your search.</p>`
      + `<button type="button" class="btn-secondary glossary-clear-btn">Clear search</button>`;
    glossaryItems.parentNode.insertBefore(glossEmpty, glossaryItems.nextSibling);
  }
  let glossClear = $("glossary-clear");
  if (!glossClear && glossSearch.parentNode) {
    glossClear = document.createElement("button");
    glossClear.type = "button";
    glossClear.id = "glossary-clear";
    glossClear.className = "btn-secondary glossary-clear";
    glossClear.textContent = "Clear";
    glossClear.hidden = true;
    glossSearch.parentNode.insertBefore(glossClear, glossSearch.nextSibling);
  }
  const paintGlossary = () => {
    const q = glossSearch.value.trim().toLowerCase();
    let shown = 0;
    document.querySelectorAll("#glossary-items > div").forEach((d) => {
      const hit = !q || d.textContent.toLowerCase().includes(q);
      d.hidden = !hit; if (hit) shown++;
    });
    if (glossEmpty) glossEmpty.hidden = !(q && shown === 0);
    document.querySelectorAll("#glossary-clear").forEach((b) => { b.hidden = !q; });
    clearTimeout(glossCountTimer);
    glossCountTimer = setTimeout(() => {
      const c = $("glossary-count");
      if (c) c.textContent = q ? `${shown} term${shown === 1 ? "" : "s"} match “${glossSearch.value.trim()}”.` : "";
    }, 200);
  };
  glossSearch.addEventListener("input", paintGlossary);
  document.querySelectorAll("#glossary-clear, .glossary-clear-btn").forEach((b) => b.addEventListener("click", () => {
    glossSearch.value = "";
    paintGlossary();
    glossSearch.focus({ preventScroll: true });
  }));
}

// ---- Round 20:19: resume-after-refresh, combobox keys, saved find queries ----
// Resume: run_started stamps sessionStorage; a reload within
// 30 min offers Resume/Discard — never auto-resumes. Cleared on
// render, error, and cancel (see clearStoredRun call sites).
function clearStoredRun() {
  try { sessionStorage.removeItem("el:run"); } catch {}
  const b = $("resume-banner");
  if (b) b.remove();
}
function readStoredRun() {
  try {
    const v = JSON.parse(sessionStorage.getItem("el:run") || "null");
    if (!v || !v.ticker || !v.runId || !v.startedAt) return null;
    if (Date.now() - v.startedAt > 30 * 60 * 1000 || v.startedAt > Date.now() + 5 * 60 * 1000) {
      clearStoredRun();
      return null;
    }
    return v;
  } catch { return null; }
}
// Returns true when a banner was shown for a matching deep link
// (caller then skips the duplicate auto-run; Discard runs fresh).
function maybeOfferResume(deepTicker, deepQuarter) {
  if (running || sampleActive) return false;
  const stored = readStoredRun();
  if (!stored) return false;
  const matchesDeep = deepTicker
    && String(stored.ticker).toUpperCase() === String(deepTicker).toUpperCase()
    && String(stored.quarter || "") === String(deepQuarter || "");
  if (deepTicker && !matchesDeep) return false; // deep link wins; banner stays for launcher
  const card = $("search-card");
  if (!card || $("resume-banner")) return matchesDeep;
  const banner = document.createElement("div");
  banner.id = "resume-banner";
  banner.className = "resume-banner";
  banner.setAttribute("role", "status");
  banner.innerHTML = `<span>Your ${esc(stored.ticker)} run was interrupted — resume it from its last checkpoint?</span>`
    + `<button type="button" class="btn-primary" id="resume-run-btn">Resume</button>`
    + `<button type="button" class="btn-secondary" id="resume-discard-btn">Discard</button>`;
  card.prepend(banner);
  $("resume-run-btn").addEventListener("click", () => {
    banner.remove();
    getBriefing(stored.ticker, stored.quarter || "", null, stored.runId, null, true);
  });
  $("resume-discard-btn").addEventListener("click", () => {
    clearStoredRun();
    if (matchesDeep) getBriefing(deepTicker, deepQuarter || "");
  });
  return true;
}
try {
  const _sp = new URLSearchParams(location.search);
  if (!_sp.get("ticker") && !_sp.get("sample")) maybeOfferResume(null, "");
} catch {}

// Combobox arrow keys for the four search inputs. Capture-phase
// on document so Enter-on-highlight wins over the inputs' own
// Enter handlers; otherwise existing behavior is untouched.
// Containers are not live regions (the visually-hidden
// announcers carry match counts); highlight is .is-active +
// aria-current, input carries aria-expanded/activedescendant.
function wireComboboxKeys(inputId, boxId) {
  const input = $(inputId);
  const box = $(boxId);
  if (!input || !box) return;
  let idx = -1;
  const items = () => [...box.querySelectorAll(".search-match")].filter((el) => !el.hidden);
  const paint = () => {
    const list = items();
    list.forEach((el, i) => {
      const on = i === idx;
      el.classList.toggle("is-active", on);
      el.setAttribute("role", "option");
      el.tabIndex = -1;
      el.setAttribute("aria-selected", String(on));
      if (!el.id) el.id = `${boxId}-opt-${i}`;
      if (on) {
        el.setAttribute("aria-current", "true");
        input.setAttribute("aria-activedescendant", el.id);
        el.scrollIntoView({ block: "nearest" });
      } else {
        el.removeAttribute("aria-current");
      }
    });
    if (idx < 0) input.removeAttribute("aria-activedescendant");
    input.setAttribute("aria-expanded", String(!box.hidden && list.length > 0));
  };
  const reset = () => { idx = -1; paint(); };
  new MutationObserver(() => { idx = -1; paint(); }).observe(box, { childList: true, attributes: true, attributeFilter: ["hidden"] });
  box.addEventListener("mouseover", (e) => {
    const btn = e.target.closest && e.target.closest(".search-match");
    if (!btn) return;
    const i = items().indexOf(btn);
    if (i >= 0 && i !== idx) { idx = i; paint(); }
  });
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-haspopup", "listbox");
  input.setAttribute("aria-controls", boxId);
  box.setAttribute("role", "listbox");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-autocomplete", "list");
  document.addEventListener("keydown", (e) => {
    if (e.target !== input) return;
    const list = items();
    const open = !box.hidden && list.length > 0;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!open) return;
      e.preventDefault();
      idx = e.key === "ArrowDown"
        ? (idx + 1) % list.length
        : (idx <= 0 ? list.length - 1 : idx - 1);
      paint();
    } else if ((e.key === "Home" || e.key === "End") && open && idx >= 0) {
      e.preventDefault();
      idx = e.key === "Home" ? 0 : list.length - 1;
      paint();
    } else if (e.key === "Enter" && open && idx >= 0 && list[idx]) {
      e.preventDefault();
      e.stopPropagation();
      const btn = list[idx];
      reset();
      btn.click();
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      show(box, false);
      reset();
    }
  }, true);
  input.addEventListener("input", () => { idx = -1; });
}
wireComboboxKeys("company-search", "company-results");
wireComboboxKeys("focus-search", "focus-search-results");
wireComboboxKeys("compare-search", "compare-results");
wireComboboxKeys("compare-search-3", "compare-results-3");

// Saved find queries: Enter in the find box saves the query
// (existing Enter step behavior is preserved — this listener
// runs after it). Chips set + run; × deletes. Max 8, deduped.
function readFindQueries() {
  try {
    const v = JSON.parse(localStorage.getItem("el:find-queries") || "[]");
    return Array.isArray(v) ? v.filter((q) => typeof q === "string" && q.trim()).slice(0, 8) : [];
  } catch { return []; }
}
function renderFindQueries() {
  const host = $("briefing-find");
  if (!host) return;
  let wrap = $("find-saved-queries");
  if (!wrap) {
    wrap = document.createElement("div");
    wrap.id = "find-saved-queries";
    wrap.className = "find-saved-queries";
    host.parentNode.insertBefore(wrap, host.nextSibling);
  }
  const list = readFindQueries();
  wrap.hidden = sampleActive || !list.length || host.hidden;
  if (!list.length) { wrap.innerHTML = ""; return; }
  wrap.innerHTML = `<span class="meta">${list.length} saved</span>` + list.map((q, i) =>
    `<span class="chip find-query-chip"><button type="button" class="find-query-run" data-find-q="${esc(q)}" aria-label="Find ${esc(q)}">${esc(q)}</button>`
    + `<button type="button" class="find-query-del" data-find-del="${i}" aria-label="Delete saved find query ${esc(q)}">×</button></span>`).join("");
  wrap.querySelectorAll("[data-find-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = $("briefing-find-input");
      if (!input) return;
      input.value = btn.dataset.findQ;
      runFind();
    });
  });
  wrap.querySelectorAll("[data-find-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = readFindQueries();
      next.splice(Number(btn.dataset.findDel), 1);
      try { localStorage.setItem("el:find-queries", JSON.stringify(next)); } catch {}
      renderFindQueries();
    });
  });
}
(function wireFindQuerySave() {
  const input = $("briefing-find-input");
  if (!input) return;
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const q = input.value.trim();
    if (!q || sampleActive) return;
    const list = readFindQueries().filter((x) => x.toLowerCase() !== q.toLowerCase());
    list.unshift(q);
    try { localStorage.setItem("el:find-queries", JSON.stringify(list.slice(0, 8))); } catch {}
    renderFindQueries();
  });
})();


// C8: print — open collapsed details, swap charts for their
// data tables with a light palette, restore everything after.
let printState = null;
window.addEventListener("beforeprint", () => {
  try {
    const details = [...document.querySelectorAll("details")].map((d) => ({ d, open: d.open }));
    details.forEach(({ d }) => { d.open = !d.classList.contains("issue-raw")
      && !d.closest("#error, #data-manager") && !/technical details/i.test(d.querySelector("summary")?.textContent || ""); });
    const tables = [...document.querySelectorAll(".chart-data-table")].map((t) => ({ t, hidden: t.hidden }));
    Object.keys(chartDataRegistry).forEach((id) => {
      const tw = document.querySelector(`.chart-data-table[data-chart-table="${id}"]`);
      if (tw && chartHasData(id) && populateChartTable(id, tw)) tw.hidden = false;
    });
    const wasDark = document.documentElement.dataset.theme === "dark";
    printState = { details, tables, wasDark };
    document.body.classList.add("printing");
    if (wasDark) {
      document.documentElement.dataset.theme = "light";
      if (typeof Chart !== "undefined" && Chart.defaults) Chart.defaults.animation = false;
      if (lastScoutFacts.length || lastAnalystClaims.length) updateAllCharts();
    }
  } catch { /* print never breaks the page */ }
});
window.addEventListener("afterprint", () => {
  try {
    document.body.classList.remove("printing");
    if (!printState) return;
    printState.details.forEach(({ d, open }) => { d.open = open; });
    printState.tables.forEach(({ t, hidden }) => { t.hidden = hidden; });
    if (printState.wasDark) {
      document.documentElement.dataset.theme = "dark";
      if (lastScoutFacts.length || lastAnalystClaims.length) updateAllCharts();
      if (typeof Chart !== "undefined" && Chart.defaults) delete Chart.defaults.animation;
    }
    printState = null;
  } catch {}
});

// Density toggle (markup owned by index.html; guard if absent).
(function wireDensityToggle() {
  const btn = $("density-toggle");
  let density = "comfortable";
  try { density = localStorage.getItem("el:density") === "compact" ? "compact" : "comfortable"; } catch {}
  document.documentElement.dataset.density = density;
  if (!btn) return;
  const paint = () => btn.setAttribute("aria-pressed", String(document.documentElement.dataset.density === "compact"));
  paint();
  btn.addEventListener("click", () => {
    const next = document.documentElement.dataset.density === "compact" ? "comfortable" : "compact";
    document.documentElement.dataset.density = next;
    try { localStorage.setItem("el:density", next); } catch {}
    paint();
  });
})();

// B11/C11 initial paint hooks.
try { observeReveal(document); paintOnlineBanner(); } catch {}

// ---- Round 21:48: QoQ claim diff, local-data manager, 5-line share ----
function renderQoqDiff(b) {
  try {
    let sec = $("sec-qoq-diff");
    if (!sec) {
      sec = document.createElement("section");
      sec.className = "card"; sec.id = "sec-qoq-diff"; sec.tabIndex = -1;
      const claims = $("sec-claims");
      if (claims && claims.parentNode) claims.parentNode.insertBefore(sec, claims.nextSibling);
      else return;
    }
    if (!b || sampleActive) { sec.hidden = true; return; }
    // Chronology, not recency: only a strictly earlier quarter
    // may be the diff base (a later quarter saved more recently
    // used to win and invert the diff). Quarter labels parse to a
    // numeric ordinal; unparseable labels never qualify.
    const quarterOrdinal = (label) => {
      const t = String(label || "").trim();
      let m = /^Q([1-4])\s+(\d{4})$/i.exec(t);
      if (m) return Number(m[2]) * 372 + [3, 6, 9, 12][Number(m[1]) - 1] * 31;
      m = /^(?:quarter ended\s+)?(\d{4})-(\d{2})-(\d{2})$/i.exec(t);
      if (m) return Number(m[1]) * 372 + Number(m[2]) * 31 + Number(m[3]);
      return null;
    };
    const currentOrd = quarterOrdinal(b.quarter_label);
    let prior = null;
    let sawOtherQuarter = false;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("ame_briefing_")) continue;
      try {
        const e = JSON.parse(localStorage.getItem(k));
        const br = e && e.briefing;
        if (!br || String(br.ticker).toUpperCase() !== String(b.ticker).toUpperCase()) continue;
        if (!br.quarter_label || !Array.isArray(br.table)) continue;
        if (br.quarter_label !== b.quarter_label) sawOtherQuarter = true;
        const ord = quarterOrdinal(br.quarter_label);
        if (currentOrd === null || ord === null || ord >= currentOrd) continue;
        if (!prior || ord > prior.ord || (ord === prior.ord && e.savedAt > prior.savedAt))
          prior = { briefing: br, savedAt: e.savedAt, ord };
      } catch {}
    }
    if (!prior) {
      sec.hidden = false;
      sec.innerHTML = `<p class="eyebrow">What changed</p><h3>Quarter-over-quarter claim diff</h3>`
        + `<p class="meta">No earlier quarter of ${esc(b.ticker)} is saved in this browser yet.${sawOtherQuarter ? " Saved copies of this or later quarters are not used as the diff base." : ""} Run an earlier quarter from the quarter picker above and this card will diff its verified claims against ${esc(b.quarter_label || "this quarter")} — both sides Critic-verified, nothing interpolated.</p>`;
      return;
    }
    const rows = alignClaims(prior.briefing.table, b.table)
      .filter((r) => r.values[0] !== "—" || r.values[1] !== "—");
    const changed = rows.filter((r) => r.values[0] !== r.values[1]);
    const body = (changed.length ? changed : rows).map((r) =>
      `<tr${r.values[0] !== r.values[1] ? ' class="qoq-changed"' : ""}><td>${esc(r.metric)}</td><td class="num">${esc(r.values[0])}</td><td class="num">${esc(r.values[1])}</td><td class="num compare-delta">${esc(compareDelta(r.parsed))}</td></tr>`).join("");
    sec.hidden = false;
    sec.innerHTML = `<p class="eyebrow">What changed</p><h3>${esc(prior.briefing.quarter_label)} → ${esc(b.quarter_label || "")}</h3>`
      + `<p class="meta">Verified claims only, from your saved copy of ${esc(prior.briefing.quarter_label)} (${new Date(prior.savedAt).toLocaleDateString()}) vs this briefing. ${changed.length} of ${rows.length} metrics changed; missing metric = —.</p>`
      + `<div class="table-wrap"><table class="compare-table"><thead><tr><th scope="col">Metric</th><th scope="col" class="num">${esc(prior.briefing.quarter_label)}</th><th scope="col" class="num">${esc(b.quarter_label || "Current")}</th><th scope="col" class="num">Δ</th></tr></thead><tbody>${body}</tbody></table></div>`;
  } catch {}
}
const _renderQoqOrig = render;
render = function (b, ...rest) { _renderQoqOrig(b, ...rest); renderQoqDiff(b); };

(function wireDataManager() {
  const host = $("data-manager");
  if (!host) return;
  const families = [
    ["Saved briefings", (k) => k.startsWith("ame_briefing_")],
    ["Watchlist", (k) => k === "el:watchlist"],
    ["Pinned claims", (k) => k === "el:pins"],
    ["Notes", (k) => k.startsWith("el:note:")],
    ["Recent compares & searches", (k) => ["el:recent-compares", "el:find-queries"].includes(k)],
    ["Preferences", (k) => ["el:cal-filter", "el:density", "ame_theme_v2", "ame_explainer_dismissed", "el:reader", "el:layout", "el:watchlist-sort"].includes(k)],
    ["Guidance ledger", (k) => k.startsWith("el:guidance:")],
  ];
  const paint = () => {
    host.innerHTML = families.map(([label, match], i) => {
      let n = 0, bytes = 0;
      for (let j = 0; j < localStorage.length; j++) {
        const k = localStorage.key(j);
        if (k && match(k)) { n++; bytes += (localStorage.getItem(k) || "").length; }
      }
      return `<div class="data-row"><span>${esc(label)} · ${n} item${n === 1 ? "" : "s"} · ~${Math.max(1, Math.round(bytes / 1024))} KB</span>`
        + `<button type="button" class="btn-secondary" data-data-clear="${i}" ${n ? "" : "disabled"}>Clear</button></div>`;
    }).join("")
      + `<div class="data-row"><span>Watchlist, pins & notes (JSON)</span><span>`
      + `<button type="button" class="btn-secondary" id="data-export">Export</button> `
      + `<label class="btn-secondary data-import-label">Import<input type="file" id="data-import" accept="application/json" class="visually-hidden"></label></span></div>`
      + `<p class="meta" id="data-manager-status" role="status" aria-live="polite"></p>`;
    host.querySelectorAll("[data-data-clear]").forEach((btn) => btn.addEventListener("click", () => {
      const famIdx = Number(btn.dataset.dataClear);
      const match = families[famIdx][1];
      const keys = [];
      for (let j = 0; j < localStorage.length; j++) { const k = localStorage.key(j); if (k && match(k)) keys.push(k); }
      keys.forEach((k) => { try { localStorage.removeItem(k); } catch {} });
      paint(); renderWatchlist();
      let note = "";
      if (famIdx === 5) {
        // Preference reset applies now, not on next reload: dark
        // theme (the default), comfortable density, calendar
        // filter All, explainer eligible to show again.
        try {
          applyTheme("dark", false);
          document.documentElement.dataset.density = "comfortable";
          const dt = $("density-toggle");
          if (dt) dt.setAttribute("aria-pressed", "false");
          calFilter = "all";
          if (calCache) paintCalendar();
          const ex = $("explainer-card");
          if (ex) show(ex, true);
          note = " Preferences reset and applied now: dark theme, comfortable density, calendar filter All.";
        } catch { note = " Reload the page to apply the preference reset."; }
      }
      if (famIdx === 2 && lastBriefing && !sampleActive) {
        try {
          renderAnalyst("briefing", lastAnalystClaims, $("b-table"), "",
            analystTableFacts.briefing || lastScoutFacts,
            analystTableContext.briefing || { ticker: lastBriefing.ticker, quarter: lastBriefing.quarter_label });
        } catch {}
      }
      if (famIdx === 3) {
        const ta = document.querySelector(".note-textarea");
        if (ta) ta.value = "";
      }
      const st = $("data-manager-status");
      if (st) st.textContent = `Cleared ${keys.length} item(s).${note}`;
      // Focus restore: paint() recreated the buttons; put focus
      // back on the same Clear button, or the nearest enabled
      // control when it is now disabled (nothing left to clear).
      const again = host.querySelector(`[data-data-clear="${famIdx}"]`);
      const target = (again && !again.disabled) ? again
        : host.querySelector("[data-data-clear]:not([disabled])") || $("data-export");
      if (target) target.focus({ preventScroll: true });
    }));
    const exp = $("data-export");
    if (exp) exp.addEventListener("click", () => {
      const out = { watchlist: readWatchlist(), pins: readPins(), notes: {} };
      for (let j = 0; j < localStorage.length; j++) {
        const k = localStorage.key(j);
        if (k && k.startsWith("el:note:")) out.notes[k.slice(8)] = localStorage.getItem(k);
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }));
      a.download = "earnings-ledger-my-data.json";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    });
    const imp = $("data-import");
    if (imp) imp.addEventListener("change", async () => {
      const st = $("data-manager-status");
      try {
        const data = JSON.parse(await imp.files[0].text());
        const rawTickers = Array.isArray(data.watchlist) ? data.watchlist : [];
        const tickers = rawTickers
          .filter((t) => /^[A-Z.\-]{1,12}$/.test(String(t).toUpperCase())).map((t) => String(t).toUpperCase());
        const watchSkipped = rawTickers.length - tickers.length;
        const merged = [...new Set([...readWatchlist(), ...tickers])].slice(-50);
        localStorage.setItem("el:watchlist", JSON.stringify(merged));
        // Pins: validate shape, dedupe by id (existing wins), cap
        // the merged list at 50, and report every skip.
        const rawPins = Array.isArray(data.pins) ? data.pins : [];
        const cleanPin = (x) => {
          if (!x || typeof x !== "object") return null;
          const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
          const pin = {
            id: str(x.id, 200), ticker: str(x.ticker, 12).toUpperCase(),
            quarter: str(x.quarter, 60), metric: str(x.metric, 160),
            period: str(x.period, 60), value: str(x.value, 40),
            detail: str(x.detail, 300), derivation: str(x.derivation, 1000),
            text: str(x.text, 1000),
          };
          if (!pin.id || !pin.metric) return null;
          if (pin.ticker && !/^[A-Z.\-]{1,12}$/.test(pin.ticker)) return null;
          return pin;
        };
        const existingPins = readPins();
        const pinIds = new Set(existingPins.map((x) => x.id));
        const acceptedPins = [];
        let pinsSkipped = 0;
        for (const raw of rawPins) {
          const pin = cleanPin(raw);
          if (!pin || pinIds.has(pin.id) || existingPins.length + acceptedPins.length >= 50) {
            pinsSkipped++;
            continue;
          }
          pinIds.add(pin.id);
          acceptedPins.push(pin);
        }
        if (acceptedPins.length) writePins([...acceptedPins, ...existingPins].slice(0, 50));
        let notes = 0, notesSkipped = 0;
        if (data.notes && typeof data.notes === "object")
          for (const [k, v] of Object.entries(data.notes).slice(0, 100)) {
            if (/^[A-Za-z0-9 .\-]{1,40}$/.test(k) && typeof v === "string") { localStorage.setItem(`el:note:${k}`, v.slice(0, 5000)); notes++; }
            else notesSkipped++;
          }
        paint(); renderWatchlist();
        const st2 = $("data-manager-status");
        if (st2) st2.textContent = `Imported: watchlist now ${merged.length}`
          + (watchSkipped ? ` (${watchSkipped} skipped)` : "")
          + `, ${acceptedPins.length} pin(s) added`
          + (pinsSkipped ? ` (${pinsSkipped} skipped: invalid, duplicate, or over the 50-pin cap)` : "")
          + `, ${notes} note(s) merged`
          + (notesSkipped ? ` (${notesSkipped} skipped)` : "")
          + `. Briefing cache is never imported.`;
        const expBtn = $("data-export");
        if (expBtn) expBtn.focus({ preventScroll: true });
      } catch { if (st) st.textContent = "Import failed — not a valid Earnings Ledger data file."; }
    });
  };
  paint();
})();

(function wireFiveLine() {
  const btn = $("briefing-copy-summary");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const st = $("briefing-copy-status");
    if (!lastBriefing || sampleActive) { if (st) st.textContent = "Run a live briefing first — sample figures are never shared."; return; }
    const b = lastBriefing;
    const top = (b.table || []).slice(0, 3).map((c) => `• ${c.text}`);
    const next = nextEarningsFor(b.ticker);
    const lines = [`${b.ticker} ${b.quarter_label || ""} — Critic-verified. ${truncateAtWord(b.verdict || "", 220)}`, ...top,
      next ? `Next earnings expected ${next.date}${next.time === "before" ? " BMO (before open ET)" : next.time === "after" ? " AMC (after close ET)" : ""} (via Nasdaq calendar).` : null,
      `Verified briefing: ${location.origin}${location.pathname}?ticker=${encodeURIComponent(b.ticker)}`].filter(Boolean);
    try { await navigator.clipboard.writeText(lines.join("\n")); if (st) st.textContent = "5-line summary copied."; }
    catch { if (st) st.textContent = "Copy failed — clipboard unavailable."; }
  });
})();


// ---- Round 22:10 (staging-2210): view modes, claim deep links,
// claim dot-plot, reading progress, ownership micro-filters ----
// Everything here is additive: existing element IDs and app.js
// contracts are preserved; new DOM is injected from JS so the
// features work regardless of stylesheet state. Sample figures
// stay labelled illustrative and never get shareable claim links.

function claimSlugBase(parsed) {
  const raw = `${(parsed && parsed.metric) || "claim"} ${(parsed && parsed.period && parsed.period !== "—") ? parsed.period : ""}`;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "");
  return slug || "claim";
}
function claimSlugsFor(parsedList) {
  const seen = new Map();
  return (parsedList || []).map((p) => {
    const base = claimSlugBase(p);
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  });
}
function truncateAtWord(s, max) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, Math.max(0, max - 1));
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;:—-]+$/, "")}…`;
}

// B1: view-mode section groups. Values: all|story|charts|ownership.
const VIEW_GROUPS = {
  story: ["sec-takeaways", "glance-card", "sec-diagram", "sec-story", "sec-claims", "sec-novel",
    "sec-qoq-diff", "sec-funnel", "compare-box", "sec-critic-log", "sec-trend-table",
    "sec-drivers", "sec-kpis", "sec-fineprint", "sec-market", "sec-past-reactions",
    "sec-watch", "sec-sources", "sec-notes", "section-fail-note"],
  charts: ["charts-rail", "comparison"],
  ownership: ["ownership", "sec-filings", "sec-news"],
};
function viewHidesId(id) {
  try {
    const v = document.body ? document.body.dataset.view : "";
    if (!v || v === "all") return false;
    return Object.entries(VIEW_GROUPS).some(([g, ids]) => g !== v && ids.includes(id));
  } catch { return false; } // VIEW_GROUPS not yet initialized during first paint
}
let briefingView = "all";
try {
  const v = new URLSearchParams(location.search).get("view") || "";
  if (["all", "story", "charts", "ownership"].includes(v)) briefingView = v;
} catch {}
let viewForcedForRun = false;

function injectViewModeCss() {
  if ($("view-mode-css")) return;
  const hide = (view, groups) => groups.flatMap((g) => VIEW_GROUPS[g])
    .map((id) => `body[data-view="${view}"] #${id}`).join(",\n");
  const style = document.createElement("style");
  style.id = "view-mode-css";
  style.textContent = `
${hide("story", ["charts", "ownership"])},
${hide("charts", ["story", "ownership"])},
${hide("ownership", ["story", "charts"])},
body[data-view="story"] .note-card,
body[data-view="charts"] .note-card,
body[data-view="ownership"] .note-card { display: none !important; }
body[data-view="story"] .note-card { display: block !important; }
.view-mode { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 10px 0; }
.view-mode-label { font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--muted-foreground, #71717a); margin-right: 2px; }
.view-mode-btn { font: inherit; font-size: 13px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--border, #3f3f46); background: var(--card, transparent); color: var(--foreground, inherit); cursor: pointer; }
.view-mode-btn.is-active { background: var(--primary, #2dd4bf); color: var(--primary-foreground, #04211c); border-color: var(--primary, #2dd4bf); font-weight: 700; }
.view-mode-btn:focus-visible, .claim-dot:focus-visible, .own-filter-chip:focus-visible { outline: 2px solid var(--primary, #2dd4bf); outline-offset: 2px; }
.briefing-jump .chip.is-active { background: var(--primary, #2dd4bf); color: var(--primary-foreground, #04211c); border-color: var(--primary, #2dd4bf); font-weight: 700; }
#reading-progress { position: fixed; top: 0; left: 0; right: 0; height: 3px; z-index: 999; pointer-events: none; background: transparent; }
#reading-progress-bar { height: 100%; width: 100%; transform-origin: 0 50%; transform: scaleX(0); background: var(--primary, #2dd4bf); }
.claim-dotplot { margin: 10px 0 4px; }
.claim-dotplot-track { position: relative; height: 58px; border: 1px solid var(--border, #3f3f46); border-radius: 10px; background: var(--muted, rgba(127,127,127,.08)); }
.claim-dotplot-zero { position: absolute; top: 0; bottom: 0; left: 50%; width: 1px; background: var(--muted-foreground, #71717a); opacity: .7; }
.claim-dot { position: absolute; width: 13px; height: 13px; margin: -6px 0 0 -6px; border-radius: 50%; border: 2px solid var(--card, #111); padding: 0; cursor: pointer; }
.claim-dot:hover { transform: scale(1.25); }
.claim-dotplot-scale { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted-foreground, #71717a); margin-top: 3px; }
.claim-dotplot-caption { font-size: 12px; color: var(--muted-foreground, #71717a); margin: 4px 0 0; }
tr.claim-deep-highlight td { background: rgba(45, 212, 191, .22) !important; transition: background .4s; }
#claim-deep-note { border: 1px solid var(--border, #3f3f46); border-radius: 10px; padding: 10px 12px; font-size: 13px; }
.claim-copy-link { margin-top: 10px; }
.own-filter-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 8px 0; }
.own-filter-label { font-size: 12px; font-weight: 700; color: var(--muted-foreground, #71717a); }
.own-filter-chip { font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border, #3f3f46); background: var(--card, transparent); color: var(--foreground, inherit); cursor: pointer; }
.own-filter-chip.is-active { background: var(--primary, #2dd4bf); color: var(--primary-foreground, #04211c); font-weight: 700; }
.own-balance { display: flex; height: 10px; border-radius: 999px; overflow: hidden; margin: 8px 0 2px; border: 1px solid var(--border, #3f3f46); }
.own-balance-seg { height: 100%; min-width: 2px; }
.own-balance-caption { font-size: 12px; color: var(--muted-foreground, #71717a); margin: 2px 0 6px; }
li.own-filtered-out { display: none !important; }
@media print {
  #briefing-view-mode, #reading-progress { display: none !important; }
  ${Object.values(VIEW_GROUPS).flat().map((id) => `body[data-view] #${id}`).join(",\n")},
  body[data-view] .note-card { display: revert !important; }
}`;
  document.head.appendChild(style);
}

function resizeVisibleCharts() {
  const go = () => Object.values(chartInstances || {}).forEach((c) => {
    try { if (c && c.canvas && c.canvas.offsetParent !== null) c.resize(); } catch {}
  });
  requestAnimationFrame(go);
  setTimeout(go, 80);
}
function paintViewControl() {
  document.querySelectorAll("[data-view-mode]").forEach((btn) => {
    const on = btn.dataset.viewMode === briefingView;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-pressed", String(on));
  });
  const ctl = $("briefing-view-mode");
  const jump = $("briefing-jump");
  if (ctl) ctl.hidden = !jump || jump.hidden || viewForcedForRun;
}
function setBriefingView(view, opts = {}) {
  if (!["all", "story", "charts", "ownership"].includes(view)) view = "all";
  briefingView = view;
  document.body.dataset.view = viewForcedForRun ? "all" : view;
  if (opts.persist) {
    try {
      const url = new URL(location.href);
      url.searchParams.set("view", view);
      history.replaceState(null, "", url);
    } catch {}
  }
  paintViewControl();
  try { refreshJumpChips(); } catch {}
  resizeVisibleCharts();
}
function ensureViewControl() {
  injectViewModeCss();
  let ctl = $("briefing-view-mode");
  if (!ctl) {
    const jump = $("briefing-jump");
    if (!jump || !jump.parentNode) return null;
    ctl = document.createElement("div");
    ctl.id = "briefing-view-mode";
    ctl.className = "view-mode";
    ctl.setAttribute("role", "group");
    ctl.setAttribute("aria-label", "Briefing view");
    ctl.innerHTML = `<span class="view-mode-label" aria-hidden="true">View</span>`
      + [["all", "All"], ["story", "Story & claims"], ["charts", "Charts"], ["ownership", "Ownership & filings"]]
        .map(([v, label]) => `<button type="button" class="view-mode-btn" data-view-mode="${v}" aria-pressed="false">${label}</button>`).join("");
    jump.parentNode.insertBefore(ctl, jump.nextSibling);
    ctl.querySelectorAll("[data-view-mode]").forEach((btn) =>
      btn.addEventListener("click", () => setBriefingView(btn.dataset.viewMode, { persist: true })));
  }
  paintViewControl();
  return ctl;
}

// B18: reading progress + active jump chip.
function ensureReadingProgress() {
  if ($("reading-progress")) return;
  const wrap = document.createElement("div");
  wrap.id = "reading-progress";
  wrap.setAttribute("aria-hidden", "true");
  wrap.innerHTML = `<div id="reading-progress-bar"></div>`;
  document.body.appendChild(wrap);
  let ticking = false;
  const paint = () => {
    ticking = false;
    const bar = $("reading-progress-bar");
    const briefing = $("briefing");
    const on = document.body.classList.contains("focus-mode") && briefing && !briefing.hidden;
    wrap.style.display = on ? "" : "none";
    if (!on || !bar) return;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const p = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    bar.style.transform = `scaleX(${p})`;
  };
  window.addEventListener("scroll", () => {
    if (!ticking) { ticking = true; requestAnimationFrame(paint); }
  }, { passive: true });
  window.addEventListener("resize", paint, { passive: true });
  paint();
}
let jumpObserver = null;
function observeJumpSections() {
  if (!("IntersectionObserver" in window)) return;
  if (jumpObserver) jumpObserver.disconnect();
  jumpObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      document.querySelectorAll("[data-jump-target]").forEach((chip) => {
        const on = chip.dataset.jumpTarget === e.target.id;
        chip.classList.toggle("is-active", on);
        if (on) chip.setAttribute("aria-current", "true");
        else chip.removeAttribute("aria-current");
      });
    }
  }, { rootMargin: "-15% 0px -70% 0px", threshold: 0 });
  document.querySelectorAll("[data-jump-target]").forEach((chip) => {
    const t = $(chip.dataset.jumpTarget);
    if (t) jumpObserver.observe(t);
  });
}

// B2: resolve ?claim=<slug> after a briefing render (once per
// ticker|quarter|slug, so briefing_update re-renders never re-jump).
let claimDeepResolvedKey = "";
function resolveClaimDeepLink(b) {
  try {
    const slug = new URLSearchParams(location.search).get("claim") || "";
    const oldNote = $("claim-deep-note");
    if (!slug || !/^[a-z0-9-]{1,90}$/.test(slug) || sampleActive || !b) {
      if (oldNote) oldNote.remove();
      return;
    }
    const key = `${b.ticker}|${b.quarter_label || ""}|${slug}`;
    if (claimDeepResolvedKey === key) return;
    claimDeepResolvedKey = key;
    const tableHost = $("b-table");
    if (!tableHost) return;
    const findRow = () => [...tableHost.querySelectorAll("tbody tr[data-claim-slug]")]
      .find((r) => r.dataset.claimSlug === slug) || null;
    let row = findRow();
    if (!row) {
      // The claim may exist but be filtered out of the table:
      // reset the briefing table filter once and look again.
      const parsed = (lastAnalystClaims || []).map((c) => parseClaim(c));
      const idx = claimSlugsFor(parsed).indexOf(slug);
      if (idx >= 0) {
        const st = analystTableState.briefing || (analystTableState.briefing = {});
        st.filter = "all"; st.q = ""; st.derivOnly = false;
        renderAnalyst("briefing", lastAnalystClaims, tableHost, "",
          analystTableFacts.briefing || lastScoutFacts,
          analystTableContext.briefing || { ticker: b.ticker, quarter: b.quarter_label });
        row = findRow();
      }
    }
    if (oldNote) oldNote.remove();
    if (!row) {
      const note = document.createElement("p");
      note.id = "claim-deep-note";
      note.setAttribute("role", "status");
      note.textContent = `That claim link (“${slug}”) isn't in this briefing's verified claims — it may belong to another quarter, or the claim set changed. Showing the full briefing instead.`;
      tableHost.parentNode.insertBefore(note, tableHost);
      return;
    }
    if (briefingView === "charts" || briefingView === "ownership")
      setBriefingView("story", { persist: true });
    row.classList.add("claim-deep-highlight");
    setTimeout(() => row.classList.remove("claim-deep-highlight"), 3000);
    row.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    const idx = Number(row.dataset.idx);
    const claim = (analystTableData.briefing || lastAnalystClaims || [])[idx];
    const opener = row.querySelector(".claim-open") || row;
    if (claim) openClaimPopover(opener, claim, analystTableFacts.briefing || lastScoutFacts,
      { ticker: b.ticker, quarter: b.quarter_label, slug });
  } catch {}
}

// B6: ownership micro-filters + count-only balance bars. Filtering
// only hides rows already rendered; counts are row counts, never
// amounts, and no dimension with fewer than 2 values is offered.
function enhanceOwnershipFilters() {
  const cards = [
    ["own-insiders", [["ownType", "Type"], ["ownRelation", "Relation"]]],
    ["own-funds", [["ownChange", "Largest holders · change"], ["ownPosition", "Position"]]],
    ["own-politicians", [["ownParty", "Party"], ["ownChamber", "Chamber"], ["ownType", "Type"]]],
  ];
  const segColors = ["var(--primary, #2dd4bf)", "#f59e0b", "#60a5fa", "#a78bfa", "#f87171", "#34d399"];
  for (const [hostId, dims] of cards) {
    const host = $(hostId);
    if (!host) continue;
    host.querySelectorAll(".own-filter-bar, .own-balance, .own-balance-caption").forEach((el) => el.remove());
    const items = [...host.querySelectorAll("li")];
    items.forEach((li) => li.classList.remove("own-filtered-out"));
    if (items.length < 3) continue;
    const usable = [];
    for (const [attr, label] of dims) {
      const counts = new Map();
      for (const li of items) {
        const v = (li.dataset[attr] || "").trim() || "Not stated";
        counts.set(v, (counts.get(v) || 0) + 1);
      }
      if (counts.size >= 2 && counts.size <= 8) usable.push({ attr, label, counts });
    }
    if (!usable.length) continue;
    const frag = document.createDocumentFragment();
    // Balance bar from the first usable dimension (counts only).
    const bal = usable[0];
    const total = [...bal.counts.values()].reduce((a, n) => a + n, 0);
    const bar = document.createElement("div");
    bar.className = "own-balance";
    bar.setAttribute("aria-hidden", "true");
    bar.innerHTML = [...bal.counts.entries()].map(([v, n], i) =>
      `<span class="own-balance-seg" title="${esc(v)}: ${n}" style="width:${(n / total * 100).toFixed(1)}%;background:${segColors[i % segColors.length]}"></span>`).join("");
    const cap = document.createElement("p");
    cap.className = "own-balance-caption";
    cap.textContent = `${bal.label} balance (row counts only): `
      + [...bal.counts.entries()].map(([v, n]) => `${v} ${n}`).join(" · ");
    frag.append(bar, cap);
    for (const dim of usable) {
      const rowEl = document.createElement("div");
      rowEl.className = "own-filter-bar";
      rowEl.dataset.ownFilterFor = hostId;
      rowEl.setAttribute("role", "group");
      rowEl.setAttribute("aria-label", `Filter by ${dim.label}`);
      rowEl.innerHTML = `<span class="own-filter-label">${esc(dim.label)}</span>`
        + `<button type="button" class="own-filter-chip is-active" data-own-attr="${dim.attr}" data-own-value="" aria-pressed="true">All</button>`
        + [...dim.counts.entries()].map(([v, n]) =>
          `<button type="button" class="own-filter-chip" data-own-attr="${dim.attr}" data-own-value="${esc(v)}" aria-pressed="false">${esc(v)} (${n})</button>`).join("");
      frag.appendChild(rowEl);
    }
    host.insertBefore(frag, host.firstChild);
    host.querySelectorAll(".own-filter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const attr = chip.dataset.ownAttr;
        const value = chip.dataset.ownValue;
        // One active filter per card: reset every dimension row.
        host.querySelectorAll(".own-filter-chip").forEach((c) => {
          const on = c === chip || (!value && c.dataset.ownValue === "");
          c.classList.toggle("is-active", on);
          c.setAttribute("aria-pressed", String(on));
        });
        items.forEach((li) => {
          const v = (li.dataset[attr] || "").trim() || "Not stated";
          li.classList.toggle("own-filtered-out", !!value && v !== value);
        });
      });
    });
  }
}

// Init + render/run hooks (wrappers preserve the originals).
try {
  injectViewModeCss();
  ensureViewControl();
  ensureReadingProgress();
  observeJumpSections();
  document.body.dataset.view = briefingView;
  paintViewControl();
  let printView = null;
  window.addEventListener("beforeprint", () => {
    printView = document.body.dataset.view;
    document.body.dataset.view = "all";
  });
  window.addEventListener("afterprint", () => {
    document.body.dataset.view = viewForcedForRun ? "all" : briefingView;
    resizeVisibleCharts();
  });
  // A cached deep-link briefing may have rendered before this
  // module loaded (render wrapper not yet installed): resolve a
  // ?claim= link against it now. Likewise a deep-link run may
  // already be in flight: force All until it settles.
  if (typeof lastBriefing !== "undefined" && lastBriefing && !sampleActive)
    resolveClaimDeepLink(lastBriefing);
  if (typeof running !== "undefined" && running) {
    viewForcedForRun = true;
    document.body.dataset.view = "all";
    paintViewControl();
    const iv = setInterval(() => {
      if (running) return;
      clearInterval(iv);
      viewForcedForRun = false;
      document.body.dataset.view = briefingView;
      paintViewControl();
      resizeVisibleCharts();
    }, 500);
  }
  const jump = $("briefing-jump");
  if (jump && "MutationObserver" in window) {
    new MutationObserver(() => paintViewControl())
      .observe(jump, { attributes: true, attributeFilter: ["hidden"] });
  }
} catch {}

const _render2210 = render;
render = function (b, ...rest) {
  _render2210(b, ...rest);
  try {
    ensureViewControl();
    document.body.dataset.view = viewForcedForRun ? "all" : briefingView;
    paintViewControl();
    observeJumpSections();
    resolveClaimDeepLink(b);
    resizeVisibleCharts();
  } catch {}
};

const _getBriefing2210 = getBriefing;
getBriefing = async function (...args) {
  // Force the All view while a run is in flight; restore the
  // reader's chosen view when it settles.
  viewForcedForRun = true;
  document.body.dataset.view = "all";
  paintViewControl();
  try {
    return await _getBriefing2210(...args);
  } finally {
    viewForcedForRun = false;
    document.body.dataset.view = briefingView;
    paintViewControl();
    try { refreshJumpChips(); } catch {}
    resizeVisibleCharts();
  }
};

// ---- Round 22:35 builder-2: partial/share/tray/visuals/audit layer ----
// Additive only: wraps render/section renderers, preserves all IDs
// and contracts. Sample data stays labelled illustrative and every
// export below is sample-blocked like CSV/share.
var elOnlineResumeUsed = false;
var elSectionMemo = {};
function elTickerHue(ticker) {
  let h = 0;
  for (const ch of String(ticker || "")) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}
function elSetMeta(b) {
  try {
    document.documentElement.style.setProperty("--ticker-hue", String(elTickerHue(b.ticker)));
    const quarter = b.quarter_label || "";
    const url = `${location.origin}${location.pathname}?ticker=${encodeURIComponent(b.ticker)}`
      + (quarter ? `&quarter=${encodeURIComponent(quarter)}` : "");
    const canon = document.querySelector('link[rel="canonical"]');
    if (canon) canon.href = url;
    const title = `${b.ticker} ${quarter} — Critic-approved briefing · Earnings Ledger`;
    const desc = String(b.verdict || "Verified earnings briefing — every figure traces to a filing.").slice(0, 300);
    const set = (sel, val) => { const el = document.querySelector(sel); if (el) el.setAttribute("content", val); };
    set('meta[property="og:title"]', title);
    set('meta[property="og:description"]', desc);
    set('meta[property="og:url"]', url);
    set('meta[name="twitter:title"]', title);
    set('meta[name="twitter:description"]', desc);
    set('meta[name="description"]', desc);
  } catch {}
}
var EL_PARTIAL_DISABLE = ["briefing-download", "briefing-copy-md", "briefing-copy-summary",
  "briefing-copy-link", "briefing-share", "briefing-share-card", "briefing-claims-csv",
  "compare-search", "compare-add-third"];
function elPaintPartial(on) {
  try {
    let banner = $("partial-banner");
    if (on && !banner) {
      banner = document.createElement("p");
      banner.id = "partial-banner";
      banner.className = "partial-banner";
      banner.setAttribute("role", "status");
      const anchor = $("briefing-actions") || $("b-verdict");
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(banner, anchor);
    }
    if (banner) {
      banner.hidden = !on;
      banner.textContent = on
        ? "Verified claims published — story & KPIs still writing. Download, copy, share and compare unlock when the final briefing lands."
        : "";
    }
    EL_PARTIAL_DISABLE.forEach((id) => { const el = $(id); if (el) el.disabled = !!on; });
    if (on) collapseRunDetails(true);
  } catch {}
}
window.__elPartialRender = function () { elPaintPartial(true); };
function elDisclosureChip(hostId, text) {
  const host = $(hostId);
  if (!host) return;
  let chip = host.querySelector(":scope > .disclosure-chip");
  if (!text) { if (chip) chip.remove(); return; }
  if (!chip) { chip = document.createElement("p"); chip.className = "disclosure-chip";
    const head = host.querySelector(":scope > h3, :scope > h2");
    if (head) head.after(chip); else host.prepend(chip); }
  chip.textContent = text;
}
function elPaintDisclosureChips(b) {
  try {
    if (sampleActive || partialBriefingActive) {
      ["sec-kpis", "sec-fineprint", "sec-story"].forEach((id) => elDisclosureChip(id, ""));
      return;
    }
    const kpis = b.kpis || [];
    if (!kpis.length) {
      const dbg = b.kpi_debug || {};
      const bits = [];
      if (dbg.settled_on) bits.push(`settled: ${String(dbg.settled_on).slice(0, 40)}`);
      if (Array.isArray(dbg.errors) && dbg.errors.length) bits.push(`${dbg.errors.length} extraction error(s)`);
      if (dbg.fetched_chars != null) bits.push(`${dbg.fetched_chars} release chars fetched`);
      show($("sec-kpis"), true);
      elDisclosureChip("sec-kpis", `No company KPIs were extracted from the earnings release for this quarter${bits.length ? ` (${bits.join(" · ")})` : ""} — the verified claims above are the record.`);
    } else elDisclosureChip("sec-kpis", "");
    if (!(b.fine_print || []).length) {
      show($("sec-fineprint"), true);
      elDisclosureChip("sec-fineprint", "No fine-print passages were surfaced from this quarter's filings — nothing new or changed was flagged, or the extraction returned empty.");
    } else elDisclosureChip("sec-fineprint", "");
    const aiFailed = /failed|failure|fallback|unavailable|timeout/i.test(String(b.story_model || ""));
    if (!String(b.story || "").trim() || aiFailed) {
      elDisclosureChip("sec-story", aiFailed
        ? "Story fallback: the AI summary failed checks, so a deterministic summary over the verified claims is shown."
        : "No story was returned — the verified claims are the record.");
    } else elDisclosureChip("sec-story", "");
  } catch {}
}
function elPaintWithheldDisclosure(b) {
  try {
    const info = withheldInfo(b);
    let host = document.querySelector(".withheld-disclosure");
    if (!info || sampleActive) { if (host) host.remove(); return; }
    if (!host) {
      host = document.createElement("details");
      host.className = "withheld-disclosure";
      const anchor = $("b-withheld-banner") || $("b-verdict");
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(host, anchor.nextSibling);
      else return;
    }
    const items = (info.items || []).map((w) => {
      if (typeof w === "string") return w;
      const reasons = Array.isArray(w.reasons) ? w.reasons.join("; ") : (w.reason || "");
      return `${w.text || w.claim || "Withheld claim"}${reasons ? ` — ${reasons}` : ""}`;
    }).filter(Boolean);
    const tokenLines = (b.guidance_and_watch || [])
      .filter((w) => /withheld/i.test(String(w || "")))
      .map((w) => String(w).replace(/^\s*withheld_count\s*[:=]\s*\d+\s*(claim\(s\)\/entry\(ies\)\s*)?/i, "").trim())
      .filter(Boolean);
    const lines = items.length ? items : tokenLines;
    host.innerHTML = `<summary>Withheld-claim disclosure${info.count != null ? ` (${info.count})` : ""}</summary>`
      + (lines.length
        ? `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`
        : `<p>Flagged claims were withheld by the Critic; only the verified subset is published. No per-claim reasons were returned.</p>`);
  } catch {}
}
// EPS dumbbell: forecast -> reported, surprise annotated.
function elPaintEpsDumbbell() {
  try {
    const cardEl = $("chart-eps-card");
    if (!cardEl) return;
    let host = cardEl.querySelector(".eps-dumbbell");
    const parsed = (lastAnalystClaims || []).map(parseClaim);
    const epsClaim = parsed.find((p) => /consensus/i.test(p.metric));
    const m = epsClaim ? epsClaim.detail.match(/(-?\$?[\d.]+)\s*vs\s*(-?\$?[\d.]+)/) : null;
    if (sampleActive || !m) { if (host) host.remove(); return; }
    const reported = Number(m[1].replace("$", "")), forecast = Number(m[2].replace("$", ""));
    if (!Number.isFinite(reported) || !Number.isFinite(forecast)) { if (host) host.remove(); return; }
    if (!host) { host = document.createElement("div"); host.className = "eps-dumbbell"; cardEl.appendChild(host); }
    const lo = Math.min(reported, forecast, 0), hi = Math.max(reported, forecast, 0);
    const span = (hi - lo) || 1;
    const x = (v) => 8 + ((v - lo) / span) * 84;
    const surprise = reported - forecast;
    const surprisePct = forecast !== 0 ? ` (${surprise >= 0 ? "+" : ""}${(surprise / Math.abs(forecast) * 100).toFixed(1)}% vs forecast)` : "";
    host.setAttribute("role", "img");
    host.setAttribute("aria-label", `EPS dumbbell: forecast $${forecast.toFixed(2)} to reported $${reported.toFixed(2)}, surprise ${surprise >= 0 ? "+" : "-"}$${Math.abs(surprise).toFixed(2)}${surprisePct}`);
    host.innerHTML = `<svg viewBox="0 0 100 26" width="100%" aria-hidden="true">`
      + `<line x1="${x(forecast)}" y1="13" x2="${x(reported)}" y2="13" stroke="currentColor" stroke-width="1.6"/>`
      + `<circle cx="${x(forecast)}" cy="13" r="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/>`
      + `<circle cx="${x(reported)}" cy="13" r="3.6" fill="currentColor"/></svg>`
      + `<p class="meta">Forecast $${forecast.toFixed(2)} → reported $${reported.toFixed(2)} · surprise ${surprise >= 0 ? "+" : "-"}$${Math.abs(surprise).toFixed(2)}${esc(surprisePct)}</p>`;
  } catch {}
}
const _elUpdateAllCharts = updateAllCharts;
updateAllCharts = function (...args) { _elUpdateAllCharts(...args); elPaintEpsDumbbell(); };
// Reactions lollipop strip above the table.
const _elPastReactions = renderPastReactions;
renderPastReactions = async function (ticker) {
  await _elPastReactions(ticker);
  try {
    const sec = $("sec-past-reactions");
    if (!sec) return;
    let host = sec.querySelector(".reactions-strip");
    const rows = [...sec.querySelectorAll("#b-past-reactions tbody tr")];
    const vals = rows.map((r) => {
      const cells = r.querySelectorAll("td");
      return { label: cells[0] ? cells[0].textContent : "", v: parseFloat(cells[4] ? cells[4].textContent : "") };
    }).filter((x) => Number.isFinite(x.v));
    if (sampleActive || sec.hidden || vals.length < 2) { if (host) host.remove(); return; }
    if (!host) {
      host = document.createElement("div");
      host.className = "reactions-strip";
      const wrap = sec.querySelector(".table-wrap");
      if (wrap) sec.insertBefore(host, wrap); else sec.appendChild(host);
    }
    const max = Math.max(1, ...vals.map((x) => Math.abs(x.v)));
    host.setAttribute("role", "img");
    host.setAttribute("aria-label", `Past earnings reactions: ${vals.map((x) => `${x.label} ${x.v >= 0 ? "+" : ""}${x.v.toFixed(1)}%`).join(", ")}`);
    host.innerHTML = vals.map((x) => {
      const left = 50 + (x.v / max) * 46;
      const stemLeft = Math.min(50, left), stemWidth = Math.abs(left - 50);
      return `<div class="reactions-row"><span class="reactions-label">${esc(x.label)}</span>`
        + `<span class="reactions-track"><span class="reactions-stem" style="left:${stemLeft}%;width:${stemWidth}%"></span>`
        + `<span class="reactions-dot${x.v < 0 ? " is-negative" : ""}" style="left:${left}%"></span></span>`
        + `<span class="reactions-value">${x.v >= 0 ? "+" : ""}${x.v.toFixed(1)}%</span></div>`;
    }).join("") + `<p class="meta">Close-to-close reaction per report; zero at centre. Past reactions do not predict the next one.</p>`;
  } catch {}
};
// Dividend bars + TTM paid/share (derived from the rows shown).
const _elDividends = renderDividends;
renderDividends = async function (ticker) {
  await _elDividends(ticker);
  try {
    const sec = $("chart-dividend-card");
    if (!sec) return;
    let host = sec.querySelector(".dividend-bars");
    const rows = [...sec.querySelectorAll("#b-dividends tbody tr")].map((r) => {
      const c = r.querySelectorAll("td");
      return { date: c[0] ? c[0].textContent.trim() : "", amount: parseFloat(String(c[1] ? c[1].textContent : "").replace(/[^0-9.\-]/g, "")) };
    }).filter((x) => Number.isFinite(x.amount));
    if (sampleActive || sec.hidden || !rows.length) { if (host) host.remove(); return; }
    if (!host) { host = document.createElement("div"); host.className = "dividend-bars"; sec.appendChild(host); }
    const max = Math.max(...rows.map((x) => Math.abs(x.amount)), 0.01);
    const ttm = [...rows].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 4)
      .reduce((sum, x) => sum + x.amount, 0);
    host.innerHTML = rows.map((x) =>
      `<div class="dividend-bar-row"><span>${esc(x.date)}</span><span class="dividend-bar-track"><span class="dividend-bar" style="width:${Math.max(2, Math.abs(x.amount) / max * 100).toFixed(1)}%"></span></span><span>$${x.amount.toFixed(2)}</span></div>`).join("")
      + `<p class="meta">TTM paid per share (derived): $${ttm.toFixed(2)} = sum of the last ${Math.min(4, rows.length)} cash dividends shown. Past dividends only.</p>`;
  } catch {}
};
// Margin history line above the trend table (derived, null gaps).
const _elTrendTable = renderTrendTable;
renderTrendTable = async function (ticker) {
  await _elTrendTable(ticker);
  try {
    const sec = $("sec-trend-table");
    if (!sec) return;
    let host = sec.querySelector(".margin-line");
    const rows = [...sec.querySelectorAll("#b-trend-table tbody tr")].map((r) => {
      const c = r.querySelectorAll("td");
      const raw = c[3] ? c[3].textContent.trim() : "";
      return { label: c[0] ? c[0].textContent.trim() : "", v: raw === "—" || raw === "" ? null : parseFloat(raw) };
    }).reverse(); // table is newest-first; line reads oldest -> newest
    const pts = rows.filter((x) => x.v != null && Number.isFinite(x.v));
    if (sampleActive || sec.hidden || pts.length < 2) { if (host) host.remove(); return; }
    if (!host) {
      host = document.createElement("div");
      host.className = "margin-line";
      const table = $("b-trend-table");
      const wrap = table && table.closest(".table-wrap");
      if (wrap) sec.insertBefore(host, wrap); else sec.appendChild(host);
    }
    const vals = pts.map((x) => x.v);
    const lo = Math.min(...vals), hi = Math.max(...vals), span = (hi - lo) || 1;
    const X = (i) => 4 + (i / Math.max(1, rows.length - 1)) * 92;
    const Y = (v) => 26 - ((v - lo) / span) * 20;
    let segments = "", run = [];
    const flush = () => {
      if (run.length > 1) segments += `<polyline points="${run.join(" ")}" fill="none" stroke="currentColor" stroke-width="1.6"/>`;
      run = [];
    };
    rows.forEach((x, i) => {
      if (x.v == null || !Number.isFinite(x.v)) flush();
      else run.push(`${X(i).toFixed(1)},${Y(x.v).toFixed(1)}`);
    });
    flush();
    const dots = rows.map((x, i) => x.v == null || !Number.isFinite(x.v) ? ""
      : `<circle cx="${X(i).toFixed(1)}" cy="${Y(x.v).toFixed(1)}" r="1.8" fill="currentColor"><title>${esc(x.label)}: ${x.v.toFixed(1)}%</title></circle>`).join("");
    host.setAttribute("role", "img");
    host.setAttribute("aria-label", `Operating margin history: ${pts.map((x) => `${x.label} ${x.v.toFixed(1)}%`).join(", ")}`);
    host.innerHTML = `<svg viewBox="0 0 100 32" width="100%" aria-hidden="true">${segments}${dots}</svg>`
      + `<p class="meta">Operating margin by quarter (derived: operating income ÷ revenue, same period). Missing quarters are gaps, never interpolated.</p>`;
  } catch {}
};
// Ownership derived stats: only when the inputs parse cleanly.
function elPaintOwnershipDerived() {
  try {
    const sec = $("ownership");
    if (!sec || sec.hidden || sampleActive) return;
    let host = sec.querySelector(".ownership-derived-stats");
    const lines = [];
    const lags = [...sec.querySelectorAll("#own-politicians li")].map((li) => {
      const m = li.textContent.match(/traded\s+(\d{4}-\d{2}-\d{2}).*filed\s+(\d{4}-\d{2}-\d{2})/);
      if (!m) return null;
      const days = Math.round((new Date(m[2]) - new Date(m[1])) / 86400000);
      return days >= 0 && days <= 365 ? days : null;
    }).filter((x) => x != null).sort((a, b) => a - b);
    if (lags.length >= 3) {
      const median = lags.length % 2 ? lags[(lags.length - 1) / 2]
        : Math.round((lags[lags.length / 2 - 1] + lags[lags.length / 2]) / 2);
      lines.push(`Median politician disclosure lag: ${median} days (filed date − traded date, median of ${lags.length} clean disclosures shown).`);
    }
    const fundsText = ($("own-funds") || {}).textContent || "";
    const outM = fundsText.match(/of\s+([\d,.]+)\s+million shares outstanding/);
    const holderShares = [...sec.querySelectorAll("#own-funds li")]
      .map((li) => { const m = li.textContent.match(/—\s*([\d,]+)\s+shares/); return m ? Number(m[1].replace(/,/g, "")) : null; })
      .filter((x) => x != null && x > 0);
    if (outM && holderShares.length >= 3) {
      const outstanding = Number(outM[1].replace(/,/g, "")) * 1e6;
      const topSum = holderShares.reduce((a, b) => a + b, 0);
      const pct = outstanding > 0 ? topSum / outstanding * 100 : NaN;
      if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
        lines.push(`Largest-holder concentration: ${pct.toFixed(1)}% (sum of the ${holderShares.length} largest holders' shares shown ÷ shares outstanding).`);
      }
    }
    if (!lines.length) { if (host) host.remove(); return; }
    if (!host) { host = document.createElement("p"); host.className = "meta ownership-derived-stats"; sec.appendChild(host); }
    host.textContent = lines.join(" ") + " Derived from the rows above only; ranges and lent-share double-counting can distort both.";
  } catch {}
}
const _elOwnership = renderOwnership;
renderOwnership = async function (ticker) { await _elOwnership(ticker); elPaintOwnershipDerived(); };
// Memoise async-section loads by ticker|quarter_label (dedupe
// partial->final and repeat renders; failed/hidden sections retry).
function elMemoiseSection(name, sectionId, extraKey) {
  const orig = window[name] || eval(name); // eslint-disable-line no-eval
  const wrapped = function (ticker) {
    const quarter = (lastBriefing && lastBriefing.quarter_label) || "";
    const key = `${name}|${ticker}|${quarter}${extraKey ? "|" + extraKey() : ""}`;
    if (elSectionMemo[key]) return elSectionMemo[key];
    const promise = Promise.resolve(orig(ticker)).then(() => {
      const sec = sectionId ? $(sectionId) : null;
      if (sec && sec.hidden) delete elSectionMemo[key];
    }, () => { delete elSectionMemo[key]; });
    elSectionMemo[key] = promise;
    return promise;
  };
  eval(`${name} = wrapped`); // eslint-disable-line no-eval
}
try {
  elMemoiseSection("renderOwnership", "ownership");
  elMemoiseSection("renderHistory", null, () => trendMetric);
  elMemoiseSection("renderFilings", "sec-filings");
  elMemoiseSection("renderNews", "sec-news");
  elMemoiseSection("renderTrendTable", "sec-trend-table");
  elMemoiseSection("renderDividends", "chart-dividend-card");
  elMemoiseSection("renderShareholderYield", "chart-yield-card");
  elMemoiseSection("renderPastReactions", "sec-past-reactions");
  elMemoiseSection("renderCashReturn", "chart-cashreturn-card");
} catch {}
// Render hook: meta/hue, partial state, chips, withheld disclosure.
const _elRender = render;
render = function (b, ...rest) {
  _elRender(b, ...rest);
  try {
    if (b && !sampleActive) elSetMeta(b);
    elPaintPartial(!!partialBriefingActive);
    if (b) { elPaintDisclosureChips(b); elPaintWithheldDisclosure(b); }
    elPaintEpsDumbbell();
    elPaintTray();
    if (!partialBriefingActive) elOnlineResumeUsed = false;
  } catch {}
};
// ---- Compare tray (persistent, max 3) ----
function elReadTray() {
  try {
    const v = JSON.parse(localStorage.getItem("el:compare-tray") || "[]");
    return Array.isArray(v) ? [...new Set(v.filter((t) => /^[A-Z.\-]{1,12}$/.test(t)))].slice(0, 3) : [];
  } catch { return []; }
}
function elWriteTray(list) {
  try { localStorage.setItem("el:compare-tray", JSON.stringify(list.slice(0, 3))); } catch {}
  elPaintTray();
}
function elTrayAdd(ticker) {
  const t = String(ticker || "").toUpperCase();
  if (!/^[A-Z.\-]{1,12}$/.test(t)) return;
  const list = elReadTray();
  const status = $("compare-tray-status");
  if (list.includes(t)) { if (status) status.textContent = `${t} is already in the compare tray.`; return; }
  if (list.length >= 3) { if (status) status.textContent = "Compare tray is full (3) — remove one first."; elPaintTray(); return; }
  elWriteTray([...list, t]);
}
function elPaintTray() {
  try {
    const host = $("compare-tray");
    if (!host) return;
    const list = elReadTray();
    host.hidden = !list.length;
    if (!list.length) { host.innerHTML = ""; return; }
    host.innerHTML = `<span class="tray-label">Compare tray</span>`
      + list.map((t) => `<span class="tray-item">${esc(t)}<button type="button" data-tray-remove="${esc(t)}" aria-label="Remove ${esc(t)} from compare tray">×</button></span>`).join("")
      + `<span class="tray-actions"><button type="button" class="btn-secondary" id="compare-tray-go">Compare</button>`
      + `<button type="button" class="btn-secondary" id="compare-tray-clear">Clear</button></span>`
      + `<span id="compare-tray-status" class="visually-hidden" role="status" aria-live="polite"></span>`;
  } catch {}
}
document.addEventListener("click", (e) => {
  const add = e.target.closest && e.target.closest("[data-tray-add]");
  if (add) { e.preventDefault(); e.stopPropagation(); elTrayAdd(add.dataset.trayAdd); return; }
  const remove = e.target.closest && e.target.closest("[data-tray-remove]");
  if (remove) { elWriteTray(elReadTray().filter((t) => t !== remove.dataset.trayRemove)); return; }
  if (e.target.id === "compare-tray-clear") { elWriteTray([]); return; }
  if (e.target.id === "compare-tray-go") {
    if (partialBriefingActive) return;
    const list = elReadTray();
    let tickers = list;
    if (list.length === 1 && lastBriefing && lastBriefing.ticker !== list[0] && !sampleActive) {
      tickers = [lastBriefing.ticker, list[0]];
    }
    const status = $("compare-tray-status");
    if (tickers.length < 2) {
      if (status) status.textContent = "Add at least two companies to compare.";
      return;
    }
    const url = new URL(location.origin + location.pathname);
    url.searchParams.set("ticker", tickers[0]);
    url.searchParams.set("compare", tickers[1]);
    if (tickers[2]) url.searchParams.set("compare2", tickers[2]);
    location.assign(url.toString());
  }
});
function elInjectTrayButtons() {
  try {
    document.querySelectorAll(".search-match[data-ticker], .cal-agenda-run[data-ticker], .cal-entry[data-ticker], .wk-tile[data-ticker]")
      .forEach((el) => {
        if (el.dataset.trayWired) return;
        el.dataset.trayWired = "1";
        const t = String(el.dataset.ticker || "").toUpperCase();
        if (!t || !el.parentNode) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-secondary tray-add-btn";
        btn.dataset.trayAdd = t;
        btn.textContent = "+ Compare";
        btn.setAttribute("aria-label", `Add ${t} to compare tray`);
        el.parentNode.insertBefore(btn, el.nextSibling);
      });
    const compareBox = $("compare-box");
    if (compareBox && !$("compare-tray-add-current")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "compare-tray-add-current";
      btn.className = "btn-secondary tray-add-btn";
      btn.textContent = "Add current company to compare tray";
      btn.addEventListener("click", () => { if (lastBriefing && !sampleActive) elTrayAdd(lastBriefing.ticker); });
      compareBox.appendChild(btn);
    }
  } catch {}
}
try {
  let trayTimer = null;
  new MutationObserver(() => {
    clearTimeout(trayTimer);
    trayTimer = setTimeout(elInjectTrayButtons, 120);
  }).observe(document.body, { childList: true, subtree: true });
  elInjectTrayButtons();
  elPaintTray();
} catch {}
// ---- Share-card PNG 1200x630 ----
function elWrapCanvasText(ctx, text, maxWidth, maxLines) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    const trial = line ? `${line} ${w}` : w;
    if (ctx.measureText(trial).width > maxWidth && line) {
      lines.push(line); line = w;
      if (lines.length >= maxLines) break;
    } else line = trial;
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines;
}
const elShareCardBtn = $("briefing-share-card");
if (elShareCardBtn) elShareCardBtn.addEventListener("click", () => {
  const status = $("briefing-copy-status");
  if (!lastBriefing || sampleActive || $("sample-preview-banner") || partialBriefingActive) {
    if (status) status.textContent = "Run a live briefing to make a share card.";
    return;
  }
  try {
    const b = lastBriefing;
    const canvas = document.createElement("canvas");
    canvas.width = 1200; canvas.height = 630;
    const ctx = canvas.getContext("2d");
    const hue = elTickerHue(b.ticker);
    const grad = ctx.createLinearGradient(0, 0, 1200, 630);
    grad.addColorStop(0, `hsl(${hue} 45% 12%)`);
    grad.addColorStop(1, "#0a0a0c");
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 1200, 630);
    ctx.fillStyle = `hsl(${hue} 80% 65%)`; ctx.fillRect(0, 0, 1200, 10);
    ctx.fillStyle = "#f4f4f5";
    ctx.font = "800 84px Inter, system-ui, sans-serif";
    ctx.fillText(`${b.ticker} · ${b.quarter_label || ""}`, 64, 128);
    ctx.font = "600 30px Inter, system-ui, sans-serif";
    ctx.fillStyle = "#a1a1aa";
    ctx.fillText("Earnings Ledger — Critic-approved briefing", 64, 176);
    ctx.fillStyle = "#f4f4f5";
    ctx.font = "500 36px Inter, system-ui, sans-serif";
    elWrapCanvasText(ctx, b.verdict || "", 1072, 3).forEach((line, i) => ctx.fillText(line, 64, 248 + i * 48));
    const glance = [["Revenue", $("glance-revenue")], ["Operating margin", $("glance-margin")], ["EPS vs consensus", $("glance-eps")]]
      .map(([label, el]) => `${label}: ${el ? el.textContent.trim() : "—"}`).join("   ·   ");
    ctx.font = "600 30px Inter, system-ui, sans-serif";
    ctx.fillStyle = `hsl(${hue} 80% 72%)`;
    elWrapCanvasText(ctx, glance, 1072, 2).forEach((line, i) => ctx.fillText(line, 64, 420 + i * 42));
    ctx.fillStyle = "#e4e4e7";
    ctx.font = "500 28px Inter, system-ui, sans-serif";
    (b.table || []).slice(0, 3).forEach((row, i) => {
      const p = parseClaim({ text: row.claim, value: row.value, derivation: row.derivation });
      ctx.fillText(`• ${p.metric}: ${p.value}`.slice(0, 72), 64, 512 + i * 38);
    });
    ctx.font = "400 24px Inter, system-ui, sans-serif";
    ctx.fillStyle = "#a1a1aa";
    ctx.fillText("Educational demo, not investment advice. Figures trace to SEC filings · earningsbrief.pages.dev", 64, 600);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `Earnings-Ledger-${b.ticker}-${String(b.quarter_label || "").replace(/[^A-Za-z0-9]+/g, "-")}-share-card.png`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      if (status) status.textContent = "Share card downloaded.";
    }, "image/png");
  } catch { if (status) status.textContent = "Share card failed in this browser."; }
});
// ---- Shortcuts dialog + g-keys + glossary deep link ----
document.addEventListener("keydown", (e) => {
  const tag = (e.target && e.target.tagName) || "";
  const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable);
  if (inField || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "?") {
    const dlg = $("shortcuts-dialog");
    if (dlg && typeof dlg.showModal === "function" && !dlg.open) { e.preventDefault(); dlg.showModal(); }
    return;
  }
  if (e.key === "g" && !window.__elGKeyAt) { window.__elGKeyAt = Date.now(); return; }
  if (window.__elGKeyAt && Date.now() - window.__elGKeyAt < 900) {
    const k = e.key.toLowerCase();
    window.__elGKeyAt = 0;
    const route = { c: "calendar", g: "glossary", w: "watchlist", m: "methodology" }[k];
    if (route) {
      if (typeof running !== "undefined" && running) setText($("focus-status"), `${currentTicker || "A briefing"} is still running — pages open when the run finishes or you cancel it.`);
      else location.href = route;
    }
    else if (k === "h") {
      if (document.body.classList.contains("focus-mode")) exitFocusMode();
      window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
    }
  } else window.__elGKeyAt = 0;
});
try {
  const glossParam = new URLSearchParams(location.search).get("glossary");
  if (glossParam && glossaryList) {
    const want = glossParam.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const target = document.querySelector(`#glossary-${CSS.escape(want)}`)
      || [...document.querySelectorAll("#glossary-items > div")]
        .find((d) => (d.dataset.glossaryTerm || "").toLowerCase() === glossParam.toLowerCase());
    if (target) {
      show(glossaryList, true);
      if (glossaryLink) glossaryLink.setAttribute("aria-expanded", "true");
      setTimeout(() => { target.scrollIntoView({ block: "center" }); target.setAttribute("tabindex", "-1"); target.focus({ preventScroll: true }); }, 60);
    }
  }
  const items = $("glossary-items");
  if (items) items.addEventListener("click", (e) => {
    const div = e.target.closest && e.target.closest("[data-glossary-term]");
    if (!div) return;
    try {
      const url = new URL(location.href);
      url.searchParams.set("glossary", div.id.replace(/^glossary-/, ""));
      history.replaceState(null, "", url);
    } catch {}
  });
} catch {}
// ---- Offline auto-resume once + writer elapsed ticker ----
window.__elOnlineResume = function () {
  try {
    if (elOnlineResumeUsed || running || !currentTicker) return;
    const err = $("error"), retry = $("error-retry");
    if (!err || err.hidden || !retry || retry.hidden) return;
    elOnlineResumeUsed = true;
    show(err, false);
    getBriefing(currentTicker, currentQuarter, null, lastRunId, null, true);
  } catch {}
};
setInterval(() => {
  try {
    if (Object.values(writerSteps).some((s) => s && s.state === "working")) paintWriterChecklist();
  } catch {}
}, 1000);


// ---- Novel trust layer (Trust Receipt / X-Ray / red flags /
// surprise anatomy / leaderboard / audio / ask / quality checks /
// consensus anti-fake / sign flips / bubble compare) + launcher
// packs (pre-earnings / watchlist board / claim search / layouts).
// Audit-hardened: mutually-exclusive provenance grades, one traced
// predicate (named SEC fact with form+tag+period), null-safe numbers,
// unknown withheld stays unknown, partial/sample never render here.
function elNum(v) { return v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null; }
function elClaims(b) { return (b && b.table || []).map(r => ({ text: String(r.claim ?? r.text ?? ""), value: r.value, derivation: String(r.derivation || "") })); }
function elMatchedFacts(claim, facts) { const d = String(claim.derivation || ""); const list = Array.isArray(facts) ? facts : []; const byId = list.filter(f => f && f.id && d.includes(f.id)); if (byId.length) return byId; const byP = list.filter(f => f && f.period && d.includes(f.period)); const ms = [...new Set(byP.map(f => f.metric))]; return byP.length && ms.length === 1 ? byP : []; }
// Single traced predicate everywhere: a matched fact that carries a
// full source line (publisher · form · XBRL tag · period).
function elTraced(claim, facts) { return elMatchedFacts(claim, facts).some(f => factSourceLine(f)); }
function elIsConsensus(p) { return /consensus|beat|miss/i.test(p.metric || ""); }
function elQuarterOrdinal(q) {
  const s = String(q || "");
  let m = s.match(/Q([1-4])\s*(\d{4})/i); if (m) return Number(m[2]) * 4 + Number(m[1]);
  m = s.match(/(\d{4})-(\d{2})-\d{2}/); if (m) return Number(m[1]) * 4 + Math.ceil(Number(m[2]) / 3);
  return null;
}
function elGuidanceItems(b) {
  const isNote = (w) => /No module named|failed:/.test(String(w || ""));
  const isTokenLine = (w) => /^\s*(withheld_count\s*[:=]|Withheld after Critic review)/i.test(String(w || ""));
  return (b && b.guidance_and_watch || []).map(String).filter(w => !isNote(w) && !isTokenLine(w));
}
function elRecomputeHtml(claim, facts) {
  try {
    const p = parseClaim(claim);
    const fs = elMatchedFacts(claim, facts).filter(f => elNum(f.value) !== null);
    const no = `<p class="meta">Recompute: not possible from matched facts alone — derivation shown above is the audit trail.</p>`;
    if (fs.length < 2 || p.valueNum === null) return no;
    let rec = null, label = "";
    if (/margin/i.test(p.metric)) {
      // Operating margin pairs operating income with revenue from the
      // SAME period; net income only for an explicit net-margin claim.
      const incRe = /net margin/i.test(p.metric) ? /^net income/i : /operating income/i;
      const rev = fs.filter(f => /revenue/i.test(f.metric || ""));
      const inc = fs.filter(f => incRe.test(f.metric || ""));
      const pair = inc.map(i => ({ i, r: rev.find(r => r.period === i.period && elNum(r.value)) })).find(x => x.r);
      if (!pair) return `<p class="meta">Recompute: no same-period ${/net margin/i.test(p.metric) ? "net income" : "operating income"} + revenue fact pair matched, so no browser recomputation is shown.</p>`;
      rec = elNum(pair.i.value) / elNum(pair.r.value) * 100;
      label = `${pair.i.metric} ÷ ${pair.r.metric} (${pair.i.period})`;
    } else {
      // Growth/ratio claims: exactly two facts, same metric, same unit.
      const metrics = [...new Set(fs.map(f => f.metric))], units = [...new Set(fs.map(f => f.unit || ""))];
      if (fs.length !== 2 || metrics.length !== 1 || units.length !== 1)
        return `<p class="meta">Recompute: matched facts are not an exact like-for-like pair (same metric, same unit), so no browser recomputation is shown.</p>`;
      const [a, z] = [...fs].sort((x, y) => String(x.period).localeCompare(String(y.period)));
      if (!elNum(a.value)) return no;
      rec = (elNum(z.value) - elNum(a.value)) / Math.abs(elNum(a.value)) * 100;
      label = `(${z.period} − ${a.period}) ÷ |${a.period}|`;
    }
    const delta = Math.abs(rec - p.valueNum);
    return `<p class="popover-label">Recompute it yourself</p><p class="meta">Claimed ${esc(p.value)} · recomputed in your browser ${rec >= 0 ? "+" : ""}${rec.toFixed(2)}% via ${esc(label)} · Δ ${delta.toFixed(2)}pp ${delta <= 0.15 ? "(rounding) ✓" : "— differs; derivation above governs"}</p>`;
  } catch { return ""; }
}
function elFactChainHtml(claim, facts) {
  const fs = elMatchedFacts(claim, facts);
  if (!fs.length) return `<p class="meta">Provenance: derivation-only — no named SEC fact matched. Treat as weaker evidence.</p>`;
  return `<p class="popover-label">Provenance X-Ray</p><ul class="xray-chain">` + fs.map(f => { const s = parseFactSource(f.source && f.source.excerpt); return `<li><strong>${esc(typeof prettyMetric !== "undefined" && prettyMetric ? prettyMetric(f.metric || "fact") : f.metric || "fact")}</strong> ${esc(String(f.value))} ${esc(f.unit || "")} · ${esc(f.period || "")} ${s.form ? `· ${esc(s.form)}` : ""} ${s.tag ? `· XBRL ${esc(s.tag)}` : ""}</li>`; }).join("") + `</ul>`;
}
let elAudioTimer = null, elAudioGen = 0;
const EL_AUDIO_LABEL = "▶ ~1-minute brief";
function elStopAudio() {
  elAudioGen++;
  try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch {}
  if (elAudioTimer) { clearTimeout(elAudioTimer); elAudioTimer = null; }
  const b = $("briefing-audio"); if (b) { b.textContent = EL_AUDIO_LABEL; b.setAttribute("aria-pressed", "false"); }
}
function elCachedFull() {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("ame_briefing_")) continue;
      try {
        const e = JSON.parse(localStorage.getItem(k));
        if (!e || !e.briefing || !e.briefing.ticker) continue;
        if (typeof cacheEntryExpired === "function" && cacheEntryExpired(e.savedAt, e.briefing.quarter_label)) continue;
        out.push(e);
      } catch {}
    }
  } catch {}
  return out;
}
// Latest saved briefing per ticker (quarter ordinal, then savedAt).
function elLatestPerTicker(entries) {
  const by = new Map();
  [...entries].sort((a, z) => ((elQuarterOrdinal(z.briefing.quarter_label) ?? -1) - (elQuarterOrdinal(a.briefing.quarter_label) ?? -1)) || ((z.savedAt || 0) - (a.savedAt || 0)))
    .forEach(e => { const t = String(e.briefing.ticker).toUpperCase(); if (!by.has(t)) by.set(t, e); });
  return [...by.values()];
}
function elMarginDelta(facts) {
  // Δ operating margin (pp) + revenue growth between the two most
  // recent periods that have BOTH revenue and operating income.
  const map = (re) => { const m = new Map(); (facts || []).forEach(f => { if (re.test(f.metric || "") && f.period && elNum(f.value) !== null) m.set(f.period, elNum(f.value)); }); return m; };
  const rev = map(/revenue/i), inc = map(/operating income/i);
  const periods = [...rev.keys()].filter(p => inc.has(p) && rev.get(p) !== 0).sort().reverse();
  if (periods.length < 2) return null;
  const [now, prev] = periods;
  return { now, prev, marginNow: inc.get(now) / rev.get(now), marginPrev: inc.get(prev) / rev.get(prev),
    dMarginPp: (inc.get(now) / rev.get(now) - inc.get(prev) / rev.get(prev)) * 100,
    revNow: rev.get(now), revGrowth: rev.get(prev) ? (rev.get(now) - rev.get(prev)) / Math.abs(rev.get(prev)) * 100 : null };
}
function renderNovel(b) {
  const host = $("sec-novel"); if (!host || !b) return;
  if (sampleActive) { host.hidden = true; return; }
  // Partial renders never replace a finished Trust Receipt.
  if ((typeof partialBriefingActive !== "undefined" && partialBriefingActive) || b.partial) return;
  const prevAsk = (host.querySelector("#ask-input") || {}).value || "";
  const prevFilter = (host.querySelector("#screen-filter") || {}).value || "all";
  const claims = elClaims(b), parsed = claims.map((c, i) => ({ ...parseClaim(c), _i: i }));
  const facts = Array.isArray(renderFacts) ? renderFacts : [];
  const saved = elCachedFull(); // single parse per render
  const tracedFlags = claims.map(c => elTraced(c, facts));
  const traced = tracedFlags.filter(Boolean).length;
  const withheld = withheldInfo(b);
  const wCount = withheld && withheld.count != null ? withheld.count : null; // null = unknown
  const kpis = Array.isArray(b.kpis) ? b.kpis : [], fine = Array.isArray(b.fine_print) ? b.fine_print : [];
  // Mutually exclusive grades: C consensus first, A traced
  // non-consensus, B the rest. A+B+C = claims.length.
  let gradeA = 0, gradeB = 0, gradeC = 0;
  parsed.forEach((p, i) => { if (elIsConsensus(p)) gradeC++; else if (tracedFlags[i]) gradeA++; else gradeB++; });
  const find = (re) => parsed.find(p => re.test(p.metric));
  const rev = find(/revenue.*(growth|yoy)/i) || parsed.find(p => /revenue/i.test(p.metric) && p.kind === "growth");
  const margin = find(/operating margin/i), eps = find(/eps vs consensus/i) || parsed.find(p => elIsConsensus(p) && /eps/i.test(p.metric));
  const md = elMarginDelta(facts);
  // Leaders: signed maxima with direction, never absolute value.
  const signedLeader = (kind, label) => {
    const pool = parsed.filter(p => p.kind === kind && p.valueNum !== null).sort((x, y) => y.valueNum - x.valueNum);
    return pool[0] ? { label: pool[0].valueNum < 0 ? `${label} (least negative)` : label, p: pool[0] } : null;
  };
  const leaders = [signedLeader("growth", "Largest growth"), signedLeader("eps", "Largest EPS surprise")].filter(Boolean);
  if (md) leaders.push({ label: "Operating margin change", p: { value: `${md.dMarginPp >= 0 ? "+" : ""}${md.dMarginPp.toFixed(2)}pp`, metric: `Δmargin ${md.prev} → ${md.now}`, period: md.now } });
  const cachedGrowth = [];
  saved.forEach(e => { elClaims(e.briefing).forEach(c => { const p = parseClaim(c); if (p.valueNum !== null && p.kind === "growth") cachedGrowth.push({ ticker: e.briefing.ticker, quarter: e.briefing.quarter_label || "", p }); }); });
  cachedGrowth.sort((x, y) => y.p.valueNum - x.p.valueNum);
  const cachedBest = cachedGrowth[0] || null;
  const cachedWorst = cachedGrowth.length && cachedGrowth[cachedGrowth.length - 1].p.valueNum < 0 ? cachedGrowth[cachedGrowth.length - 1] : null;
  // Red flags (questions, not conclusions)
  const flags = [];
  if (rev && eps && rev.valueNum < 0 && eps.valueNum > 0) flags.push(["EPS beat while revenue fell", "What carried EPS if the top line shrank — margin, buybacks, tax, or one-offs?"]);
  if (md && rev && rev.valueNum > 0 && md.dMarginPp < 0) flags.push(["Margin compressed while revenue grew", `Δmargin ${md.dMarginPp.toFixed(2)}pp (${md.prev} → ${md.now}) while revenue grew — is growth being bought with price, mix, or cost?`]);
  else if (!md && rev && margin && rev.valueNum > 0 && margin.valueNum < 0) flags.push(["Operating margin negative while revenue grew", "No matched fact pair to measure Δmargin; the margin level itself is below zero — what is funding the growth?"]);
  if (wCount > 0) flags.push([`${wCount} claim(s) withheld by the Critic`, "What failed checking, and does the verified subset still tell the whole story?"]);
  if (claims.length && gradeB / claims.length > 1 / 3) flags.push(["Over a third of non-consensus claims are derivation-only", "Which figures lack a named SEC fact, and can they be traced in Sources?"]);
  const factLatest = (re) => { const fs = facts.filter(f => re.test(f.metric || "") && elNum(f.value) !== null).sort((a, z) => String(z.period).localeCompare(String(a.period))); return fs[0] ? { v: elNum(fs[0].value), period: fs[0].period || "", unit: fs[0].unit || "" } : null; };
  const fcf = factLatest(/free cash flow/i), ni = factLatest(/^net income/i), ocf = factLatest(/operating cash flow|cash from operations/i), revFact = factLatest(/revenue/i);
  if (fcf && ni && fcf.v < ni.v) flags.push(["Free cash flow below net income", "Where is profit not converting to cash this period?"]);
  if (ocf && ni && ocf.v < ni.v) flags.push(["Operating cash flow below net income", "Are receivables or inventory absorbing the earnings?"]);
  // Earnings-quality checklist (heuristics, inputs shown)
  const fmtN = (x) => x === null || x === undefined ? "?" : Number(x).toLocaleString(undefined, { maximumFractionDigits: 0 });
  const qRow = (mark, label, detail) => `<li><strong aria-hidden="true">${mark}</strong> ${esc(label)}<br><span class="meta">${esc(detail)}</span></li>`;
  const qRows = [];
  qRows.push(ocf && ni ? qRow(ocf.v >= ni.v ? "✓" : "✗", "Cash conversion: operating cash flow ≥ net income", `OCF ${fmtN(ocf.v)} vs NI ${fmtN(ni.v)} (${ocf.period})`) : qRow("?", "Cash conversion: operating cash flow ≥ net income", "OCF or net income fact not in this briefing"));
  qRows.push(fcf && ni ? qRow(fcf.v >= ni.v ? "✓" : "✗", "Free cash flow ≥ net income", `FCF ${fmtN(fcf.v)} vs NI ${fmtN(ni.v)} (${fcf.period})`) : qRow("?", "Free cash flow ≥ net income", "FCF or net income fact not in this briefing"));
  qRows.push(ni && ocf && revFact && revFact.v ? qRow("•", "Accrual gap (NI − OCF) ÷ revenue", `(${fmtN(ni.v)} − ${fmtN(ocf.v)}) ÷ ${fmtN(revFact.v)} = ${((ni.v - ocf.v) / revFact.v * 100).toFixed(2)}% of revenue (${revFact.period}); larger positive = more accrual-driven`) : qRow("?", "Accrual gap (NI − OCF) ÷ revenue", "Needs net income, OCF and revenue facts"));
  qRows.push(md && rev ? qRow((md.dMarginPp >= 0) === (rev.valueNum >= 0) ? "✓" : "✗", "Margin direction matches revenue direction", `Δmargin ${md.dMarginPp >= 0 ? "+" : ""}${md.dMarginPp.toFixed(2)}pp vs revenue growth ${rev.value} (${md.prev} → ${md.now})`) : qRow("?", "Margin direction matches revenue direction", "Needs matched revenue + operating-income fact pair and a revenue growth claim"));
  qRows.push(wCount === null ? qRow("?", "Nothing withheld by the Critic", "Withheld count not disclosed in this briefing") : qRow(wCount === 0 ? "✓" : "✗", "Nothing withheld by the Critic", `${wCount} claim(s) withheld`));
  qRows.push(claims.length ? qRow(traced / claims.length >= 2 / 3 ? "✓" : "✗", "At least two-thirds of claims traced to a named SEC fact", `${traced}/${claims.length} traced (${Math.round(traced / claims.length * 100)}%)`) : qRow("?", "At least two-thirds of claims traced", "No claims in this briefing"));
  // Surprise anatomy
  const anatomy = [];
  if (eps) anatomy.push(["EPS surprise", eps.value, eps.valueNum > 0 ? "Beat — cushion to a miss is " + Math.abs(eps.valueNum).toFixed(1) + " on the surprise scale shown" : eps.valueNum < 0 ? "Miss — needed " + Math.abs(eps.valueNum).toFixed(1) + " more to meet consensus" : "Exactly met consensus"]);
  if (rev) anatomy.push(["Revenue growth", rev.value, rev.valueNum >= 0 ? "Cushion to flat growth: " + Math.abs(rev.valueNum).toFixed(1) + "pp" : "Below flat by " + Math.abs(rev.valueNum).toFixed(1) + "pp"]);
  if (margin) anatomy.push(["Operating margin", margin.value, "Margin level as verified; see claims for period"]);
  let bridge = "";
  if (md) { const dollars = md.dMarginPp / 100 * md.revNow; bridge = `<p class="meta">Margin bridge: margin moved ${md.dMarginPp.toFixed(2)}pp vs ${esc(md.prev)} ≈ ${dollars >= 0 ? "+" : "−"}$${Math.abs(dollars).toLocaleString(undefined, { maximumFractionDigits: 0 })} of operating income on current revenue (counterfactual, labelled — formula: Δmargin × current revenue).</p>`; }
  // Consensus anti-fake card
  const consensusHtml = eps ? `<section class="novel-card"><h4>Consensus, without the fake precision</h4>
      <p><strong>${esc(eps.metric)}: ${esc(eps.value)}</strong> <span class="meta">(${esc(eps.period)})</span></p>
      <p class="meta">This is the only consensus figure in the briefing — it is not an SEC fact and cannot be traced to a filing. Analyst count, estimate revisions, price targets and whisper numbers are <strong>not available</strong> here and are never estimated. Cushion: the surprise would have to move ${Math.abs(eps.valueNum).toFixed(1)} the other way to flip ${eps.valueNum >= 0 ? "beat → miss" : "miss → beat"}.</p></section>` : "";
  // Withheld taxonomy
  const tax = {}; ((withheld && withheld.items) || []).forEach(it => { const reasons = Array.isArray(it.reasons) ? it.reasons : [it.reason || it.text || "unclassified"]; reasons.forEach(r => { const s = String(r).toLowerCase(); const k = /stale|period|date/.test(s) ? "Stale period" : /basis|gaap|adjusted/.test(s) ? "Basis mismatch" : /arith|recompute|mismatch|differ/.test(s) ? "Arithmetic" : /evidence|source|fact|missing/.test(s) ? "Missing evidence" : /consensus/.test(s) ? "Consensus basis" : "Unclassified"; tax[k] = (tax[k] || 0) + 1; }); });
  const taxHtml = Object.keys(tax).length ? `<p class="meta">Withheld reasons: ${Object.entries(tax).map(([k, v]) => `${esc(k)} ×${v}`).join(" · ")}</p>` : "";
  const periods = parsed.filter(p => /\d{4}-\d{2}-\d{2}/.test(p.period)).map(p => ({ p, date: (p.period.match(/\d{4}-\d{2}-\d{2}/g) || []).pop() })).sort((a, z) => a.date.localeCompare(z.date));
  const periodHtml = periods.length ? `<div class="period-map" aria-label="Claim period map">${periods.map(({ p, date }) => `<span class="period-chip" title="${esc(p.metric)}">${esc(date)} · ${esc(p.metric.slice(0, 28))}</span>`).join("")}</div>` : "";
  // Guidance ledger: final renders only, never overwrite a newer
  // quarter with an older one, note/token lines filtered out.
  let guidanceHtml = "";
  try {
    const key = "el:guidance:" + b.ticker;
    const prev = JSON.parse(localStorage.getItem(key) || "null");
    const cur = elGuidanceItems(b);
    const curOrd = elQuarterOrdinal(b.quarter_label), prevOrd = prev ? elQuarterOrdinal(prev.quarter) : null;
    if (prev && prev.quarter !== b.quarter_label && Array.isArray(prev.items) && (prevOrd === null || curOrd === null || prevOrd <= curOrd)) {
      const added = cur.filter(x => !prev.items.includes(x)), dropped = prev.items.filter(x => !cur.includes(x));
      guidanceHtml = `<p class="meta">Guidance ledger vs ${esc(prev.quarter || "prior saved")}: ${added.length} new, ${dropped.length} dropped, ${cur.length - added.length} persisted.${dropped.length ? ` Dropped: ${esc(dropped[0].slice(0, 140))}` : ""}</p>`;
    }
    if (!prev || (prev.quarter !== b.quarter_label && (prevOrd === null || curOrd === null || curOrd >= prevOrd)))
      localStorage.setItem(key, JSON.stringify({ quarter: b.quarter_label, items: cur }));
  } catch {}
  // Sign flips vs prior saved quarter of the same ticker
  let flipHtml = "";
  try {
    const curOrd = elQuarterOrdinal(b.quarter_label);
    const prior = saved.filter(e => String(e.briefing.ticker).toUpperCase() === String(b.ticker).toUpperCase()
      && e.briefing.quarter_label !== b.quarter_label
      && (curOrd === null || elQuarterOrdinal(e.briefing.quarter_label) === null || elQuarterOrdinal(e.briefing.quarter_label) < curOrd))
      .sort((a, z) => ((elQuarterOrdinal(z.briefing.quarter_label) ?? -1) - (elQuarterOrdinal(a.briefing.quarter_label) ?? -1)) || ((z.savedAt || 0) - (a.savedAt || 0)))[0];
    if (!prior) flipHtml = `<p class="meta">No earlier saved quarter of ${esc(b.ticker)} in this browser — run one to compare sign flips.</p>`;
    else {
      const rows = alignClaims(elClaims(prior.briefing), claims);
      const flips = rows.filter(r => r.parsed[0] && r.parsed[1] && r.parsed[0].valueNum !== null && r.parsed[1].valueNum !== null
        && ((r.parsed[0].valueNum > 0 && r.parsed[1].valueNum < 0) || (r.parsed[0].valueNum < 0 && r.parsed[1].valueNum > 0)));
      flipHtml = flips.length
        ? `<ul class="flag-list">${flips.map(r => `<li><strong>${esc(r.metric)}</strong> <span class="meta">${esc(prior.briefing.quarter_label)} ${esc(r.values[0])} → ${esc(b.quarter_label || "now")} ${esc(r.values[1])}</span></li>`).join("")}</ul>`
        : `<p class="meta">No sign flips vs ${esc(prior.briefing.quarter_label)} across ${rows.length} aligned metrics (EPS basis included in metric identity).</p>`;
    }
  } catch { flipHtml = `<p class="meta">Sign-flip comparison unavailable for this briefing.</p>`; }
  // Bubble compare across saved briefings
  let bubbleHtml = "";
  try {
    const pts = [];
    elLatestPerTicker(saved).forEach(e => {
      const ps = elClaims(e.briefing).map(c => parseClaim(c));
      const g = ps.find(p => /revenue/i.test(p.metric) && p.kind === "growth" && p.valueNum !== null);
      const m = ps.find(p => /operating margin/i.test(p.metric) && p.valueNum !== null);
      const rf = (e.facts || []).filter(f => /revenue/i.test(f.metric || "") && elNum(f.value) !== null).sort((a, z) => String(z.period).localeCompare(String(a.period)))[0];
      const ep = ps.find(p => /eps vs consensus/i.test(p.metric));
      if (g && m && rf) pts.push({ t: e.briefing.ticker, q: e.briefing.quarter_label || "", x: g.valueNum, y: m.valueNum, r: Math.abs(elNum(rf.value)), beat: ep ? ep.valueNum : null });
    });
    if (pts.length < 3) bubbleHtml = `<p class="meta">Bubble compare needs ≥3 saved briefings with revenue growth + operating margin + a revenue fact — you have ${pts.length}. Saved on this device only.</p>`;
    else {
      const W = 520, H = 300, pad = 44;
      const xs = pts.map(p => p.x), ys = pts.map(p => p.y), rs = pts.map(p => p.r);
      const x0 = Math.min(0, ...xs), x1 = Math.max(0, ...xs), y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys), rMax = Math.max(...rs) || 1;
      const sx = v => pad + (x1 === x0 ? 0.5 : (v - x0) / (x1 - x0)) * (W - pad * 2);
      const sy = v => H - pad - (y1 === y0 ? 0.5 : (v - y0) / (y1 - y0)) * (H - pad * 2);
      const sr = v => 6 + Math.sqrt(v / rMax) * 20;
      bubbleHtml = `<svg class="bubble-compare" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bubble compare of ${pts.length} saved briefings: revenue growth versus operating margin, bubble size revenue" style="max-width:100%;height:auto">
        <line x1="${sx(0)}" y1="${pad / 2}" x2="${sx(0)}" y2="${H - pad}" stroke="currentColor" opacity=".25"/>
        <line x1="${pad}" y1="${sy(0)}" x2="${W - pad / 2}" y2="${sy(0)}" stroke="currentColor" opacity=".25"/>
        <text x="${W - pad}" y="${H - 10}" text-anchor="end" font-size="11" fill="currentColor">Revenue growth % →</text>
        <text x="8" y="${pad / 2}" font-size="11" fill="currentColor">Operating margin % ↑</text>
        ${pts.map(p => `<circle class="bubble-point" data-bubble-ticker="${esc(p.t)}" tabindex="0" role="button" aria-label="Run briefing for ${esc(p.t)}" cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="${sr(p.r).toFixed(1)}" fill="${p.beat === null ? "#8b8b93" : p.beat >= 0 ? "#2dd4bf" : "#f87171"}" fill-opacity=".55" stroke="currentColor" stroke-opacity=".4"><title>${esc(p.t)} ${esc(p.q)} — growth ${p.x.toFixed(1)}%, margin ${p.y.toFixed(1)}%</title></circle><text x="${sx(p.x).toFixed(1)}" y="${(sy(p.y) - sr(p.r) - 3).toFixed(1)}" text-anchor="middle" font-size="11" fill="currentColor">${esc(p.t)}</text>`).join("")}
      </svg><p class="meta">n=${pts.length} saved briefings (${pts.map(p => `${esc(p.t)} ${esc(p.q)}`).join(" · ")}). Bubble size = revenue level; teal = EPS beat, red = miss, grey = no EPS claim. Click a bubble to run that ticker. Saved on this device only — not the market.</p>`;
    }
  } catch { bubbleHtml = `<p class="meta">Bubble compare unavailable.</p>`; }
  // Screen saved briefings: latest quarter per ticker
  const screenAll = elLatestPerTicker(saved);
  const screenRows = screenAll.slice(0, 12).map(e => {
    const bb = e.briefing, ps = elClaims(bb).map(c => parseClaim(c));
    const e2 = ps.find(p => /eps vs consensus/i.test(p.metric));
    const w = withheldInfo(bb);
    return { ticker: bb.ticker, quarter: bb.quarter_label || "", eps: e2 ? e2.value : "—",
      beat: e2 ? (e2.valueNum > 0 ? "beat" : e2.valueNum < 0 ? "miss" : "met") : "unknown",
      withheld: w && w.count != null ? w.count : null };
  });
  const factOptions = (selIdx) => facts.slice(0, 40).map((f, i) =>
    `<option value="${i}"${i === selIdx ? " selected" : ""}>${esc(`${f.metric || "fact"} · ${f.period || ""} · ${elNum(f.value) === null ? "no value" : fmtN(elNum(f.value))} ${f.unit || ""}`)}</option>`).join("");
  host.innerHTML = `
   <div class="novel-head"><h3>Trust Receipt</h3><span class="tag tag-green">Evidence quality — not investment quality</span></div>
   <p class="meta">No opaque score. Every component below links to the section that proves it.</p>
   <dl class="receipt-grid">
    <div><dt>Claims published</dt><dd>${claims.length}</dd></div>
    <div><dt>Traced to named SEC fact</dt><dd>${traced}/${claims.length}${claims.length ? ` (${Math.round(traced / claims.length * 100)}%)` : ""}</dd></div>
    <div><dt>Withheld by Critic</dt><dd>${withheld ? (wCount !== null ? wCount : "Yes — count not disclosed") : "Not disclosed"}</dd></div>
    <div><dt>Provenance grades (mutually exclusive)</dt><dd>A traced non-consensus ×${gradeA} · B derivation-only ×${gradeB} · C consensus ×${gradeC}</dd></div>
    <div><dt>Unverified, kept separate</dt><dd>${kpis.length} release KPIs · ${fine.length} fine-print items</dd></div>
    <div><dt>Sources</dt><dd>${(b.sources || []).length}</dd></div>
   </dl>${taxHtml}${periodHtml}
   <div class="novel-grid">
    <section class="novel-card"><h4>Earnings-quality checklist</h4>
      <ul class="flag-list">${qRows.join("")}</ul>
      <p class="meta">Deterministic heuristics on verified claims/facts, inputs shown — not advice and not a rating.</p>
    </section>
    <section class="novel-card"><h4>Most surprising verified stats</h4>
      ${leaders.length ? `<ol class="leader-list">${leaders.map(({ label, p }) => `<li><strong>${esc(p.value)}</strong> ${esc(p.metric)} <span class="meta">(${esc(label)} · ${esc(p.period)})</span></li>`).join("")}</ol>` : `<p class="meta">No ranked claims in this briefing.</p>`}
      ${cachedBest ? `<p class="meta">Biggest growth claim in briefings saved in this browser: <strong>${esc(cachedBest.p.value)}</strong> ${esc(cachedBest.ticker)} — ${esc(cachedBest.p.metric)} (${esc(cachedBest.quarter)}).${cachedWorst ? ` Biggest decline: <strong>${esc(cachedWorst.p.value)}</strong> ${esc(cachedWorst.ticker)} — ${esc(cachedWorst.p.metric)} (${esc(cachedWorst.quarter)}).` : ""}</p>` : ""}
    </section>
    <section class="novel-card"><h4>Surprise anatomy</h4>
      ${anatomy.length ? anatomy.map(([k, v, n]) => `<p><strong>${esc(k)}: ${esc(v)}</strong><br><span class="meta">${esc(n)}. Co-occurred figures, not a causal decomposition.</span></p>`).join("") : `<p class="meta">No EPS/revenue/margin claim returned — anatomy not estimated.</p>`}${bridge}
    </section>
    ${consensusHtml}
    <section class="novel-card"><h4>Red-flag prompts</h4>
      ${flags.length ? `<ul class="flag-list">${flags.map(([t, q]) => `<li><strong>${esc(t)}.</strong> <span class="meta">Question to ask: ${esc(q)}</span></li>`).join("")}</ul>` : `<p class="meta">No deterministic rule fired on the verified claims and facts in this briefing. That is not a clean bill of health — only that these checks found no tension.</p>`}
    </section>
    <section class="novel-card"><h4>Sign flips vs prior saved quarter</h4>${flipHtml}</section>
    <section class="novel-card"><h4>Bubble compare (saved briefings)</h4>${bubbleHtml}</section>
    <section class="novel-card"><h4>Ask this briefing</h4>
      <div class="ask-chips">${["What grew fastest?", "Margin?", "What was withheld?", "Biggest risk flag?", "Show sources"].map(q => `<button type="button" class="chip ask-chip">${q}</button>`).join("")}</div>
      <form class="ask-form"><label class="visually-hidden" for="ask-input">Ask this briefing</label><input id="ask-input" type="search" placeholder="Ask — answered only from verified claims…" autocomplete="off"><button type="submit" class="btn-secondary">Ask</button></form>
      <p class="ask-answer" role="status" aria-live="polite"></p>
      <p class="meta">Deterministic lookup, no model — unknown means “not in this briefing”, never a guess.</p>
    </section>
    <section class="novel-card"><h4>Your calculation (not Critic-verified)</h4>
      ${facts.length >= 2 ? `<div class="formula-row"><label>A <select id="formula-a" aria-label="Fact A">${factOptions(0)}</select></label><select id="formula-op" aria-label="Operation"><option value="ratio">A ÷ B ratio</option><option value="diff">A − B difference</option><option value="growth">% change A vs B</option></select><label>B <select id="formula-b" aria-label="Fact B">${factOptions(1)}</select></label><button type="button" class="btn-secondary" id="formula-go">Compute</button></div>${facts.length > 40 ? `<p class="meta">Showing the first 40 facts of ${facts.length}.</p>` : ""}<p class="formula-out meta" role="status" aria-live="polite"></p>` : `<p class="meta">Needs at least two Scout facts in this briefing.</p>`}
    </section>
    <section class="novel-card"><h4>Screen your verified briefings</h4>
      <p class="meta">Only briefings saved in this browser — showing ${screenRows.length} of ${screenAll.length} saved (latest quarter per ticker) — not the market.</p>
      <label>Show <select id="screen-filter"><option value="all">All saved</option><option value="beat">EPS beat</option><option value="miss">EPS miss</option><option value="withheld">Withheld &gt; 0</option></select></label>
      <ul class="screen-list">${screenRows.map(r => `<li data-beat="${esc(r.beat)}" data-withheld="${r.withheld === null ? "" : r.withheld}"><strong>${esc(r.ticker)}</strong> ${esc(r.quarter)} · EPS ${esc(r.eps)} · withheld ${r.withheld === null ? "—" : r.withheld}</li>`).join("") || "<li>No saved briefings yet.</li>"}</ul>
      ${guidanceHtml}
    </section>
   </div>
   <p class="meta">Provenance X-Ray: click any claim or glance figure to see its fact chain and recompute it in your browser.</p>`;
  host.hidden = false;
  // Restore preserved controls
  const askInput = host.querySelector("#ask-input"); if (askInput && prevAsk) askInput.value = prevAsk;
  const sf0 = host.querySelector("#screen-filter");
  const applyScreen = () => { if (!sf0) return; host.querySelectorAll(".screen-list li").forEach(li => { const v = sf0.value; li.hidden = !(v === "all" || li.dataset.beat === v || (v === "withheld" && li.dataset.withheld !== "" && Number(li.dataset.withheld) > 0)); }); };
  if (sf0) { sf0.value = prevFilter; applyScreen(); sf0.addEventListener("change", applyScreen); }
  host.querySelectorAll("[data-bubble-ticker]").forEach(c => {
    const go = () => getBriefing(c.dataset.bubbleTicker);
    c.addEventListener("click", go);
    c.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
  });
  // Ask wiring — withheld/risk/sources route before margin/growth.
  const answer = (q) => {
    const s = String(q || "").toLowerCase(); const out = host.querySelector(".ask-answer"); if (!out) return;
    let txt = "";
    if (/withheld|rejected/.test(s)) txt = withheld ? (wCount !== null ? `The Critic withheld ${wCount} flagged claim(s); only the verified subset published.` : "Flagged claims were withheld, but the count was not disclosed in this briefing.") : "Withheld count not disclosed in this briefing.";
    else if (/risk|flag/.test(s)) txt = flags.length ? `Top prompt: ${flags[0][0]} — ${flags[0][1]}` : "No red-flag rule fired on this briefing's verified data.";
    else if (/source/.test(s)) txt = `${(b.sources || []).length} source(s) listed in Sources below; ${traced} of ${claims.length} claims trace to a named SEC fact.`;
    else if (/revenue growth/.test(s)) txt = rev ? `${rev.metric}: ${rev.value} (${rev.period}).` : "No revenue growth claim in this briefing.";
    else if (/margin/.test(s)) txt = margin ? `${margin.metric}: ${margin.value} (${margin.period}).` : "No margin claim in this briefing.";
    else if (/fastest|grew|growth/.test(s)) { const pool = parsed.filter(p => p.kind === "growth" && p.valueNum !== null).sort((a, z) => z.valueNum - a.valueNum); txt = pool[0] ? `Largest growth claim: ${pool[0].metric} ${pool[0].value} (${pool[0].period}). Derivation is in Verified claims.` : "No growth claim in this briefing."; }
    else {
      const stop = new Set(["what", "show", "this", "the", "tell", "about", "how", "much", "was", "were", "did", "does", "for", "and"]);
      const words = s.split(/\W+/).filter(w => w.length > 2 && !stop.has(w));
      const phrase = words.join(" ");
      let hit = phrase ? parsed.find(p => p.metric.toLowerCase().includes(phrase)) : null;
      if (!hit && words.length) { // longest matching word wins
        const ranked = parsed.map(p => ({ p, len: Math.max(0, ...words.filter(w => p.metric.toLowerCase().includes(w)).map(w => w.length)) })).filter(x => x.len > 0).sort((a, z) => z.len - a.len);
        hit = ranked[0] && ranked[0].p;
      }
      txt = hit ? `${hit.metric}: ${hit.value} (${hit.period}).` : "Not in this briefing — try Find in this briefing, or run another quarter.";
    }
    out.textContent = txt;
  };
  host.querySelectorAll(".ask-chip").forEach(ch => ch.addEventListener("click", () => answer(ch.textContent)));
  const form = host.querySelector(".ask-form"); if (form) form.addEventListener("submit", e => { e.preventDefault(); answer(host.querySelector("#ask-input").value); });
  const fg = host.querySelector("#formula-go");
  if (fg) fg.addEventListener("click", () => {
    const a = facts[Number(host.querySelector("#formula-a").value)], z = facts[Number(host.querySelector("#formula-b").value)],
      op = host.querySelector("#formula-op").value, out = host.querySelector(".formula-out");
    const av = elNum(a && a.value), zv = elNum(z && z.value);
    if (av === null || zv === null) { out.textContent = "Those facts have no numeric value."; return; }
    const v = op === "ratio" ? (zv ? av / zv : NaN) : op === "diff" ? av - zv : (zv ? (av - zv) / Math.abs(zv) * 100 : NaN);
    const sig = Number.isFinite(v) ? String(Number(v.toPrecision(4))) : "undefined (divide by zero)";
    const warn = (a.unit || "") !== (z.unit || "") ? ` ⚠ Unit mismatch: A is ${a.unit || "unitless"}, B is ${z.unit || "unitless"} — interpret with care.` : "";
    out.textContent = `Your calculation — not Critic-verified: A (${a.metric}, ${a.period}) vs B (${z.metric}, ${z.period}) = ${sig}${op === "growth" && Number.isFinite(v) ? "%" : ""}.${warn}`;
  });
  // Glance X-Ray: wire only when a matched claim and a real value exist.
  [["glance-revenue", /revenue/i, "Revenue"], ["glance-margin", /margin/i, "Operating margin"], ["glance-eps", /eps/i, "EPS vs consensus"]].forEach(([id, re, label]) => {
    const el = $(id); if (!el) return;
    const idx = claims.findIndex(c => re.test(parseClaim(c).metric));
    const val = (el.textContent || "").trim();
    if (idx < 0 || !val || val === "—") {
      el.classList.remove("xray-value"); el.removeAttribute("tabindex"); el.removeAttribute("role");
      el.removeAttribute("title"); el.removeAttribute("aria-label"); el.removeAttribute("aria-haspopup");
      el.onclick = null; el.onkeydown = null; return;
    }
    el.classList.add("xray-value"); el.setAttribute("tabindex", "0"); el.setAttribute("role", "button");
    el.setAttribute("aria-haspopup", "dialog");
    el.setAttribute("aria-label", `Provenance for ${label} ${val}`);
    el.title = "Provenance X-Ray — click for formula, facts, recompute";
    const open = () => openClaimPopover(el, claims[idx], facts, { ticker: b.ticker, quarter: b.quarter_label });
    el.onclick = open; el.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } };
  });
  // Trust-tier chips (removable in sample mode)
  [["sec-claims", "Verified"], ["sec-kpis", "Release-extracted · unverified"], ["sec-fineprint", "Release · not Critic-verified"], ["sec-news", "Headlines"], ["sec-diagram", "Illustrative"]].forEach(([id, label]) => {
    const sec = $(id); if (!sec || sec.querySelector(".trust-tier")) return; const h = sec.querySelector("h3"); if (!h) return;
    const chip = document.createElement("span"); chip.className = "tag trust-tier"; chip.dataset.trustTier = id; chip.textContent = label;
    h.appendChild(document.createTextNode(" ")); h.appendChild(chip);
  });
}
// ---- Launcher packs (saved-on-device data only) ----
function elDaysUntil(dateIso) {
  const today = typeof calTodayIso === "function" ? calTodayIso() : new Date().toISOString().slice(0, 10);
  return Math.round((new Date(`${dateIso}T00:00:00`) - new Date(`${today}T00:00:00`)) / 86400000);
}
function renderPreEarnings() {
  const host = $("pre-earnings-pack"); if (!host) return;
  const list = readWatchlist();
  if (!list.length) { host.innerHTML = `<p class="meta">Star tickers to build a pre-earnings pack — watchlist and saved briefings stay in this browser.</p>`; return; }
  const calReady = typeof calCache !== "undefined" && calCache && Array.isArray(calCache.days);
  if (!calReady) { host.innerHTML = `<p class="meta">Earnings calendar loading — next dates unknown yet for ${list.map(esc).join(", ")}. Saved briefings below still apply once dates load.</p>`; return; }
  const latest = new Map(elLatestPerTicker(elCachedFull()).map(e => [String(e.briefing.ticker).toUpperCase(), e]));
  const soon = list.map(t => ({ t, next: nextEarningsFor(t) })).filter(x => x.next && elDaysUntil(x.next.date) >= 0 && elDaysUntil(x.next.date) <= 14)
    .sort((a, z) => a.next.date.localeCompare(z.next.date));
  if (!soon.length) { host.innerHTML = `<p class="meta">No watchlist earnings in the next 14 days in the loaded calendar window.</p>`; return; }
  host.innerHTML = soon.map(({ t, next }) => {
    const e = latest.get(t.toUpperCase());
    const days = elDaysUntil(next.date);
    let body = `<p class="meta">No saved briefing on this device yet.</p>`;
    if (e) {
      const w = withheldInfo(e.briefing);
      const guide = elGuidanceItems(e.briefing).slice(0, 2);
      body = `<p class="meta">${esc(e.briefing.quarter_label || "")} verdict: ${esc(String(e.briefing.verdict || "—").slice(0, 160))}</p>`
        + (guide.length ? `<ul class="flag-list">${guide.map(g => `<li>${esc(g.slice(0, 160))}</li>`).join("")}</ul>` : "")
        + `<p class="meta">Withheld: ${w ? (w.count != null ? w.count : "yes, count not disclosed") : "not disclosed"} · saved ${esc(relativeAge(e.savedAt))} on this device</p>`;
    }
    return `<article class="pre-earnings-card"><h4>${esc(t)} — earnings ${esc(next.date)} (${days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days}d`})</h4>${body}<button type="button" class="btn-secondary" data-pre-run="${esc(t)}">Run fresh briefing</button></article>`;
  }).join("");
  host.querySelectorAll("[data-pre-run]").forEach(btn => btn.addEventListener("click", () => getBriefing(btn.dataset.preRun)));
}
function renderWatchlistBoard() {
  const host = $("watchlist-board"); if (!host) return;
  const list = readWatchlist();
  if (!list.length) { host.innerHTML = `<p class="meta">Your watchlist board fills in once you star a ticker — saved on this device.</p>`; return; }
  let sort = "next"; try { sort = localStorage.getItem("el:watchlist-sort") || "next"; } catch {}
  if (!["next", "withheld", "traced"].includes(sort)) sort = "next";
  const latest = new Map(elLatestPerTicker(elCachedFull()).map(e => [String(e.briefing.ticker).toUpperCase(), e]));
  const rows = list.map(t => {
    const e = latest.get(t.toUpperCase()), next = nextEarningsFor(t);
    let withheld = null, tracedPct = null;
    if (e) {
      const w = withheldInfo(e.briefing); withheld = w && w.count != null ? w.count : null;
      if (Array.isArray(e.facts) && e.facts.length) {
        const cs = elClaims(e.briefing);
        tracedPct = cs.length ? Math.round(cs.filter(c => elTraced(c, e.facts)).length / cs.length * 100) : null;
      }
    }
    return { t, next, e, withheld, tracedPct };
  });
  rows.sort((a, z) => sort === "withheld" ? (z.withheld ?? -1) - (a.withheld ?? -1)
    : sort === "traced" ? (z.tracedPct ?? -1) - (a.tracedPct ?? -1)
    : (!a.next && !z.next ? a.t.localeCompare(z.t) : !a.next ? 1 : !z.next ? -1 : a.next.date.localeCompare(z.next.date)));
  host.innerHTML = `<label>Sort <select id="watchlist-board-sort" aria-label="Sort watchlist board">
      <option value="next"${sort === "next" ? " selected" : ""}>Next earnings</option>
      <option value="withheld"${sort === "withheld" ? " selected" : ""}>Withheld</option>
      <option value="traced"${sort === "traced" ? " selected" : ""}>Traced %</option></select></label>
    <div class="table-wrap"><table class="compare-table"><thead><tr><th scope="col">Ticker</th><th scope="col">Next earnings</th><th scope="col">Verdict</th><th scope="col">Withheld</th><th scope="col">Traced</th><th scope="col">Saved</th></tr></thead>
    <tbody>${rows.map(r => `<tr><td><button type="button" class="watch-run" data-board-ticker="${esc(r.t)}" aria-label="Run briefing for ${esc(r.t)}">${esc(r.t)}</button></td>
      <td>${r.next ? esc(r.next.date) : "—"}</td>
      <td>${r.e ? verdictDotHtml(r.e.briefing.verdict) + esc(String(r.e.briefing.verdict || "—").slice(0, 60)) : "—"}</td>
      <td>${r.withheld === null ? "—" : r.withheld}</td>
      <td>${r.tracedPct === null ? "—" : r.tracedPct + "%"}</td>
      <td>${r.e ? esc(relativeAge(r.e.savedAt)) : "—"}</td></tr>`).join("")}</tbody></table></div>
    <p class="meta">From briefings saved on this device; traced % only where saved facts exist.</p>`;
  const sel = host.querySelector("#watchlist-board-sort");
  if (sel) sel.addEventListener("change", () => { try { localStorage.setItem("el:watchlist-sort", sel.value); } catch {} renderWatchlistBoard(); });
  host.querySelectorAll("[data-board-ticker]").forEach(btn => btn.addEventListener("click", () => getBriefing(btn.dataset.boardTicker)));
}
let elClaimSearchTimer = null;
function wireClaimSearch() {
  const input = $("claim-search-input"), results = $("claim-search-results"), meta = $("claim-search-meta");
  if (!input || !results || input.dataset.elWired) return;
  input.dataset.elWired = "1";
  const run = () => {
    const q = input.value.trim().toLowerCase();
    const entries = elCachedFull();
    let total = 0; const hits = [];
    entries.forEach(e => {
      const cs = elClaims(e.briefing), parsed = cs.map(c => parseClaim(c)), slugs = claimSlugsFor(parsed);
      total += cs.length;
      if (!q) return;
      parsed.forEach((p, i) => {
        const metric = p.metric.toLowerCase(), text = cs[i].text.toLowerCase();
        const rank = metric === q ? 0 : metric.includes(q) ? 1 : text.includes(q) ? 2 : -1;
        if (rank >= 0) hits.push({ rank, e, p, slug: slugs[i] });
      });
    });
    if (meta) meta.textContent = `Searching ${total} verified claims from ${entries.length} saved briefings on this device.`;
    if (!q) { results.innerHTML = ""; return; }
    hits.sort((a, z) => a.rank - z.rank);
    results.innerHTML = hits.slice(0, 20).map(({ e, p, slug }) => {
      const href = `?ticker=${encodeURIComponent(e.briefing.ticker)}&quarter=${encodeURIComponent(e.briefing.quarter_label || "")}&claim=${encodeURIComponent(slug)}`;
      return `<li><a href="${esc(href)}"><strong>${esc(e.briefing.ticker)}</strong> ${esc(e.briefing.quarter_label || "")} — ${esc(p.metric)}: ${esc(p.value)} <span class="meta">(${esc(p.period)})</span></a></li>`;
    }).join("") || `<li class="meta">No saved claim matches “${esc(input.value.trim())}”.</li>`;
  };
  input.addEventListener("input", () => { clearTimeout(elClaimSearchTimer); elClaimSearchTimer = setTimeout(run, 150); });
  run();
}
// Layout templates: view + density + reader composed, no reordering.
const EL_LAYOUTS = {
  exec: { view: "story", density: "comfortable", reader: 1 },
  analyst: { view: "all", density: "compact", reader: 0 },
  trader: { view: "charts", density: "compact", reader: 0 },
};
const EL_READER_LABELS = ["Reader: normal", "Reader: large", "Reader: extra large"];
function elSyncLayoutPressed() {
  let cur = ""; try { cur = localStorage.getItem("el:layout") || ""; } catch {}
  document.querySelectorAll("[data-layout-template]").forEach(btn =>
    btn.setAttribute("aria-pressed", String(btn.dataset.layoutTemplate === cur)));
}
function elApplyLayout(name) {
  const cfg = EL_LAYOUTS[name]; if (!cfg) return;
  try { setBriefingView(cfg.view, { persist: true }); } catch {}
  document.documentElement.dataset.density = cfg.density;
  try { localStorage.setItem("el:density", cfg.density); localStorage.setItem("el:layout", name); localStorage.setItem("el:reader", String(cfg.reader)); } catch {}
  const dt = $("density-toggle"); if (dt) dt.setAttribute("aria-pressed", String(cfg.density === "compact"));
  document.body.dataset.reader = String(cfg.reader);
  const rt = $("reader-toggle"); if (rt) rt.textContent = EL_READER_LABELS[cfg.reader];
  elSyncLayoutPressed();
}
// Speech text: expand symbols/abbreviations for TTS, and protect
// decimals + abbreviations so sentence splitting never breaks
// "31.2%" or "e.g." into fragments.
function elSpeechExpand(text) {
  return String(text || "")
    .replace(/\$\s*([\d,]+(?:\.\d+)?)\s*(B|bn|billion)\b/gi, "$1 billion dollars")
    .replace(/\$\s*([\d,]+(?:\.\d+)?)\s*(M|mm|million)\b/gi, "$1 million dollars")
    .replace(/\$\s*([\d,]+(?:\.\d+)?)\s*(K|thousand)\b/gi, "$1 thousand dollars")
    .replace(/\$\s*([\d,]+(?:\.\d+)?)/g, "$1 dollars")
    .replace(/([\d.]+)\s*%/g, "$1 percent")
    .replace(/\bpp\b/gi, "percentage points")
    .replace(/\bbps\b/gi, "basis points")
    .replace(/\bYoY\b/gi, "year over year")
    .replace(/\bQoQ\b/gi, "quarter over quarter")
    .replace(/\bvs\.?(?=\s|$)/gi, "versus");
}
function elSpeechSentences(text) {
  const DOT = "\u0001";
  const guarded = elSpeechExpand(text)
    .replace(/(\d)\.(\d)/g, `$1${DOT}$2`)
    .replace(/\b(e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr|Inc|Corp|Ltd|U\.S|U\.K|approx|fig|no)\./gi,
      (m) => m.replace(/\./g, DOT))
    .replace(/\b([A-Z])\.(?=\s*[A-Z])/g, `$1${DOT}`);
  const parts = guarded.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) || [guarded];
  return parts.map((x) => x.split(DOT).join(".").trim()).filter(Boolean);
}
document.addEventListener("click", e => {
  const tpl = e.target && e.target.closest && e.target.closest("[data-layout-template]");
  if (tpl) { elApplyLayout(tpl.dataset.layoutTemplate); return; }
  if (e.target && e.target.id === "briefing-audio") {
    const btn = e.target;
    if (btn.getAttribute("aria-pressed") === "true") { elStopAudio(); return; }
    const b = lastBriefing; if (!b || sampleActive || (typeof partialBriefingActive !== "undefined" && partialBriefingActive)) return;
    const text = [`${b.ticker}, ${b.quarter_label || ""}.`, b.verdict, ...takeawaysFor(b),
      withheldInfo(b) ? "Some flagged claims were withheld by the Critic; only the verified subset published." : ""].filter(Boolean).join(" ");
    const gen = ++elAudioGen;
    btn.textContent = "■ Stop ~1-minute brief"; btn.setAttribute("aria-pressed", "true");
    if (window.speechSynthesis) {
      speechSynthesis.cancel();
      const sentences = elSpeechSentences(text);
      const docLang = (document.documentElement && document.documentElement.lang) || "";
      sentences.forEach((sent, i) => {
        const u = new SpeechSynthesisUtterance(sent); u.rate = 1.05;
        if (docLang) u.lang = docLang;
        if (i === sentences.length - 1) { u.onend = () => { if (gen === elAudioGen) elStopAudio(); }; u.onerror = u.onend; }
        speechSynthesis.speak(u);
      });
    } else {
      const words = text.split(/\s+/).length;
      btn.textContent = `~1-minute read: ~${words} words — see Takeaways`;
      elAudioTimer = setTimeout(() => { if (gen === elAudioGen) elStopAudio(); }, 60000);
    }
  }
  if (e.target && e.target.id === "reader-toggle") {
    let cur = 0; try { cur = Number(localStorage.getItem("el:reader") || "0"); } catch {}
    if (![0, 1, 2].includes(cur)) cur = 0;
    const next = (cur + 1) % 3;
    try { localStorage.setItem("el:reader", String(next)); } catch {}
    document.body.dataset.reader = String(next);
    e.target.textContent = EL_READER_LABELS[next];
  }
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape") elStopAudio();
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement && document.activeElement.tagName || "")) return;
  if (e.key !== "j" && e.key !== "k") return;
  if (typeof popoverOpen === "function" && popoverOpen()) return;
  const sec = $("sec-claims");
  const claimsVisible = document.body.classList.contains("focus-mode") && sec && !sec.hidden && sec.offsetParent !== null;
  if (!claimsVisible) return;
  const btns = [...document.querySelectorAll("#b-table .claim-open")]; if (!btns.length) return;
  const idx = btns.indexOf(document.activeElement);
  if (e.key === "k" && idx <= 0) return; // k at top / nowhere: no-op
  const next = e.key === "j" ? Math.min(btns.length - 1, idx + 1) : idx - 1;
  btns[next].focus();
});
// Reader init: validate stored value, sync toggle label.
try {
  let r = Number(localStorage.getItem("el:reader") || "0");
  if (![0, 1, 2].includes(r)) r = 0;
  document.body.dataset.reader = String(r);
  const rt = $("reader-toggle"); if (rt) rt.textContent = EL_READER_LABELS[r];
  const ab = $("briefing-audio"); if (ab && ab.getAttribute("aria-pressed") !== "true") ab.textContent = EL_AUDIO_LABEL;
} catch { document.body.dataset.reader = "0"; }
// Shortcuts dialog lives in index.html; append the j/k line at runtime.
try {
  const dlg = $("shortcuts-dialog");
  if (dlg && !dlg.querySelector("[data-el-jk]")) {
    const li = document.createElement(dlg.querySelector("li") ? "li" : "p");
    li.dataset.elJk = "1";
    li.textContent = "j / k — move between verified claims in a briefing";
    (dlg.querySelector("ul") || dlg).appendChild(li);
  }
} catch {}
// Launcher hooks: refresh packs whenever watchlist or calendar paints.
try {
  const _rw = renderWatchlist;
  renderWatchlist = function (...args) { _rw(...args); try { renderPreEarnings(); renderWatchlistBoard(); wireClaimSearch(); elSyncLayoutPressed(); } catch {} };
  if (typeof paintCalendar === "function") {
    const _pc = paintCalendar;
    paintCalendar = function (...args) { const r = _pc(...args); try { renderPreEarnings(); renderWatchlistBoard(); } catch {} return r; };
  }
  renderPreEarnings(); renderWatchlistBoard(); wireClaimSearch(); elSyncLayoutPressed();
} catch {}


// ---- Round 23:42: signed receipt / omission map / tension map /
// source concentration / evidence heatmap / question pack /
// basis-gap detector / critic strictness / command palette /
// filing timeline / tear sheet / back-to-top / trigger inbox /
// all-pins index. All deterministic, saved-device data labelled,
// sample/partial never render novel cards (renderNovel guards). ----
function el2CanonicalReceipt(b) {
  const claims = elClaims(b).map(c => ({ text: c.text, value: c.value ?? null, derivation: c.derivation }));
  const w = withheldInfo(b);
  const withheld = ((w && w.items) || []).map(it => ({ text: String(it.text || it.claim || ""), reasons: (Array.isArray(it.reasons) ? it.reasons : [it.reason || ""]).map(String) }));
  return { v: 2, ticker: String(b.ticker || "").toUpperCase(), quarter: b.quarter_label || "", claims, withheld, sources: (b.sources || []).map(String) };
}
// Canonical JSON: object keys sorted recursively (arrays keep order),
// so key order in a pasted receipt cannot change its fingerprint.
function el2CanonicalJson(v) {
  if (Array.isArray(v)) return "[" + v.map(x => x === undefined ? "null" : el2CanonicalJson(x)).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ":" + el2CanonicalJson(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
async function el2Fingerprint(obj, legacy) {
  if (!(window.crypto && crypto.subtle && crypto.subtle.digest)) return null;
  // v1 receipts were fingerprinted over plain JSON.stringify; v2+
  // over canonical JSON. Verify dispatches on the receipt version.
  const text = legacy ? JSON.stringify(obj) : el2CanonicalJson(obj);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
}
function el2OmissionHtml(b, parsed, claims) {
  const w = withheldInfo(b);
  const wText = ((w && w.items) || []).map(it =>
    [it.text || it.claim || "", ...(Array.isArray(it.reasons) ? it.reasons : [it.reason || ""])].join(" ")).join(" ").toLowerCase();
  const checks = [["Revenue growth", /revenue.*(growth|yoy|year over year)|growth.*revenue|top.?line.*(growth|yoy)/i],
    ["EPS vs consensus", /eps.*(consensus|estimate|expected|beat|miss)|consensus.*eps|earnings per share.*(consensus|estimate)/i],
    ["Operating margin", /(operating|op\.?|ebit|segment) margin|margin (expansion|compression|change|delta)|Δ\s*margin/i],
    ["Free cash flow", /free cash flow|\bfcf\b/i],
    ["Operating cash flow", /operating cash flow|cash (from|provided by) operations|cash flow from operating|\bocf\b/i],
    ["Buybacks / shareholder return", /buyback|repurchase|shareholder return|capital return/i],
    ["Guidance", /guidance|outlook/i]];
  // Name-match against metric + full claim text + derivation: a check
  // worded differently can still be missed, so absence is never asserted.
  const haystacks = parsed.map((p, i) => `${p.metric} ${p.detail || ""} ${(claims && claims[i] && claims[i].text) || ""} ${p.derivation || ""}`);
  const rows = checks.map(([label, re]) => {
    const present = haystacks.some(h => re.test(h));
    const withheldHit = !present && re.test(wText);
    const state = present ? "✓ found by name-match"
      : withheldHit ? "⦸ not in verified claims — name-match in withheld items (a matching claim failed Critic checking)"
      : "— not found by name-match in verified or withheld claims; it may be worded differently, and silence is not “fine”";
    return `<li><strong>${esc(label)}</strong> <span class="meta">${state}</span></li>`;
  }).join("");
  return `<section class="novel-card"><h4>What wasn't checked — omission map</h4><ul class="flag-list">${rows}</ul>
    <p class="meta">Name-match only: “not found” means no claim matched these names, not that the topic is absent or fine. Present ≠ good either.</p></section>`;
}
function el2Arrow(v) { return v > 0 ? "▲" : v < 0 ? "▼" : "→"; }
function el2MoneyFromText(text) {
  const m = String(text || "").match(/\$\s*([\d,]+(?:\.\d+)?)\s*(B|bn|billion|M|mm|million|K|thousand)?\b/i);
  if (!m) return null;
  const scale = /^(b|bn|billion)$/i.test(m[2] || "") ? 1e9 : /^(m|mm|million)$/i.test(m[2] || "") ? 1e6
    : /^(k|thousand)$/i.test(m[2] || "") ? 1e3 : 1;
  const v = Number(m[1].replace(/,/g, "")) * scale;
  return Number.isFinite(v) ? v : null;
}
function el2FactPair(facts, reA, reB) {
  // Latest period carrying BOTH facts, same unit where units are stated.
  const collect = (re) => { const m = new Map();
    (facts || []).forEach(f => { if (f && re.test(f.metric || "") && f.period && elNum(f.value) !== null)
      m.set(String(f.period), { v: elNum(f.value), unit: String(f.unit || "").toUpperCase() }); });
    return m; };
  const a = collect(reA), z = collect(reB);
  const periods = [...a.keys()].filter(per => z.has(per)).sort().reverse();
  for (const per of periods) {
    const av = a.get(per), zv = z.get(per);
    if (av.unit && zv.unit && av.unit !== zv.unit) continue;
    return { period: per, a: av.v, z: zv.v };
  }
  return null;
}
function el2TensionHtml(parsed, facts, claims) {
  // Like-with-like only: growth vs Δmargin (never margin level),
  // EPS surprise sign vs FCF growth sign, buybacks vs FCF as a ratio.
  const find = (re) => parsed.find(p => re.test(p.metric) && p.valueNum !== null);
  const rows = [];
  const rev = find(/revenue.*(growth|yoy|year over year)/i);
  const md = typeof elMarginDelta === "function" ? elMarginDelta(facts) : null;
  if (rev && md && rev.valueNum !== 0 && md.dMarginPp !== 0 && (rev.valueNum > 0) !== (md.dMarginPp > 0))
    rows.push(["Top line vs profitability",
      `${el2Arrow(rev.valueNum)} ${rev.metric}: ${rev.value}`,
      `${el2Arrow(md.dMarginPp)} Δoperating margin: ${md.dMarginPp >= 0 ? "+" : ""}${md.dMarginPp.toFixed(2)}pp (${md.prev} → ${md.now})`]);
  const eps = find(/eps.*(consensus|estimate)|consensus.*eps/i);
  let fcfGrowth = find(/(free cash flow|\bfcf\b).*(growth|yoy|year over year)/i);
  let fcfGrowthLabel = fcfGrowth ? `${fcfGrowth.metric}: ${fcfGrowth.value}` : "";
  let fcfGrowthNum = fcfGrowth ? fcfGrowth.valueNum : null;
  if (fcfGrowthNum === null) {
    const fcfFacts = (facts || []).filter(f => f && /free cash flow/i.test(f.metric || "") && f.period && elNum(f.value) !== null)
      .sort((x, y) => String(x.period).localeCompare(String(y.period)));
    const last = fcfFacts[fcfFacts.length - 1], prev = fcfFacts[fcfFacts.length - 2];
    if (last && prev && String(last.period) !== String(prev.period) && elNum(prev.value) !== 0
        && String(last.unit || "").toUpperCase() === String(prev.unit || "").toUpperCase()) {
      fcfGrowthNum = (elNum(last.value) - elNum(prev.value)) / Math.abs(elNum(prev.value)) * 100;
      fcfGrowthLabel = `Free cash flow growth: ${fcfGrowthNum >= 0 ? "+" : ""}${fcfGrowthNum.toFixed(1)}% (${prev.period} → ${last.period}, from Scout facts)`;
    }
  }
  if (eps && fcfGrowthNum !== null && eps.valueNum !== 0 && fcfGrowthNum !== 0 && (eps.valueNum > 0) !== (fcfGrowthNum > 0))
    rows.push(["EPS surprise vs cash generation",
      `${el2Arrow(eps.valueNum)} ${eps.metric}: ${eps.value}`,
      `${el2Arrow(fcfGrowthNum)} ${fcfGrowthLabel}`]);
  const pair = el2FactPair(facts, /buyback|repurchase/i, /free cash flow/i);
  let bb = pair ? pair.a : null, fcf = pair ? pair.z : null, bbPeriod = pair ? pair.period : "";
  if (bb === null || fcf === null) {
    const bbClaim = parsed.findIndex(p => /buyback|repurchase/i.test(p.metric));
    const fcfClaim = parsed.findIndex(p => /free cash flow|\bfcf\b/i.test(p.metric) && !/(growth|yoy)/i.test(p.metric));
    if (bbClaim >= 0 && fcfClaim >= 0 && claims) {
      bb = el2MoneyFromText(`${parsed[bbClaim].detail} ${(claims[bbClaim] || {}).text || ""}`);
      fcf = el2MoneyFromText(`${parsed[fcfClaim].detail} ${(claims[fcfClaim] || {}).text || ""}`);
      bbPeriod = parsed[bbClaim].period !== "—" ? parsed[bbClaim].period : "";
    }
  }
  if (bb !== null && fcf !== null && fcf > 0 && bb / fcf > 1)
    rows.push(["Buybacks vs free cash flow",
      `▲ Buybacks: ${typeof fmtMoney === "function" ? fmtMoney(bb) : bb}${bbPeriod ? ` (${bbPeriod})` : ""}`,
      `▼ Free cash flow: ${typeof fmtMoney === "function" ? fmtMoney(fcf) : fcf} — buybacks are ${Math.round(bb / fcf * 100)}% of FCF`]);
  if (!rows.length) return `<section class="novel-card"><h4>Tension map</h4><p class="meta">No like-with-like tensions found among the checks that could run (revenue growth vs Δmargin, EPS surprise vs FCF growth, buybacks vs FCF ratio). Checks without matching inputs are skipped, not passed.</p></section>`;
  return `<section class="novel-card"><h4>Tension map — numbers arguing with each other</h4>${rows.map(([label, a, z]) =>
    `<div class="tension-row"><strong>${esc(label)}</strong><div class="tension-sides"><span>${esc(a)}</span><span>${esc(z)}</span></div>
     <p class="meta">Both verified; the tension is the question, not a conclusion.</p></div>`).join("")}</section>`;
}
function el2ConcentrationHtml(claims, facts) {
  const forms = {};
  let traced = 0;
  claims.forEach(c => { const fs = elMatchedFacts(c, facts).filter(f => factSourceLine(f)); if (!fs.length) return; traced++;
    const form = String(fs[0].form || fs[0].source_form || (factSourceLine(fs[0]).match(/10-[KQ]|8-K/) || ["SEC fact"])[0]);
    forms[form] = (forms[form] || 0) + 1; });
  if (traced < 5) return `<section class="novel-card"><h4>Source concentration</h4><p class="meta">Too few traced claims (${traced}) to measure — at least 5 needed.</p></section>`;
  const entries = Object.entries(forms).sort((a, z) => z[1] - a[1]);
  const top = entries[0];
  return `<section class="novel-card"><h4>Source concentration</h4>
    <p><strong>${Math.round(top[1] / traced * 100)}%</strong> of traced claims (${top[1]}/${traced}) trace to ${esc(top[0])}${entries.length === 1 ? " — a single-filing briefing" : ""}.</p>
    <div class="conc-bar" role="img" aria-label="Traced claims by form: ${esc(entries.map(([k, v]) => `${k} ${v}`).join(", "))}">${entries.map(([k, v], i) =>
      `<span style="flex:${v}" class="conc-seg conc-${i % 4}" title="${esc(k)} ×${v}"></span>`).join("")}</div>
    <p class="meta">${entries.map(([k, v]) => `${esc(k)} ×${v}`).join(" · ")}. Concentration is context, not a fault — one 10-Q can legitimately carry a quarter.</p></section>`;
}
function el2HeatmapHtml(facts) {
  const usable = (facts || []).filter(f => f && f.metric && f.period);
  if (usable.length < 4) return `<section class="novel-card"><h4>Evidence coverage</h4><p class="meta">Not enough Scout facts in this briefing to map coverage (${usable.length}).</p></section>`;
  const periods = [...new Set(usable.map(f => String(f.period)))].sort().slice(-6);
  const byMetric = new Map();
  usable.forEach(f => { if (!byMetric.has(f.metric)) byMetric.set(f.metric, new Map()); byMetric.get(f.metric).set(String(f.period), f); });
  const metrics = [...byMetric.entries()].sort((a, z) => z[1].size - a[1].size).slice(0, 10);
  const head = periods.map(p => `<th scope="col">${esc(p.slice(0, 10))}</th>`).join("");
  const body = metrics.map(([m, mp]) => `<tr><th scope="row">${esc(String(m).slice(0, 34))}</th>${periods.map(p => {
    const f = mp.get(p); const traced = f && factSourceLine(f);
    const glyph = f ? (traced ? "●" : "◐") : "○";
    const state = f ? (traced ? "traced SEC fact" : "fact, no full source line") : "gap — no fact, checks needing it could not run";
    return `<td class="heat ${f ? (traced ? "heat-traced" : "heat-fact") : "heat-gap"}" role="img" aria-label="${esc(m)} ${esc(p)}: ${state}" title="${esc(m)} ${esc(p)}: ${state}">${glyph}</td>`; }).join("")}</tr>`).join("");
  return `<section class="novel-card novel-wide"><h4>Evidence coverage heatmap</h4>
    <div class="table-wrap"><table class="heat-table"><thead><tr><th scope="col">Metric</th>${head}</tr></thead><tbody>${body}</tbody></table></div>
    <p class="meta">Legend: <span aria-hidden="true">●</span> traced SEC fact · <span aria-hidden="true">◐</span> fact without full source line · <span aria-hidden="true">○</span> gap (no fact). Gaps explain “?” rows in the quality checklist. Top ${metrics.length} metrics by coverage, last ${periods.length} periods.</p></section>`;
}
function el2BasisUnit(p, claim) {
  // Unit class + value normalised to a common scale, or null.
  // $B/$M/$K convert to dollars; % and pp stay distinct classes.
  const text = `${p.metric} ${p.detail || ""} ${(claim && claim.text) || ""}`;
  if (p.valueNum === null) return null;
  if (/\bpp\b|percentage points/i.test(text)) return { unit: "pp", v: p.valueNum };
  if (/\bbps\b|basis points/i.test(text)) return { unit: "bps", v: p.valueNum };
  if (String(p.value).endsWith("%") || /%|percent/i.test(text)) return { unit: "pct", v: p.valueNum };
  const money = el2MoneyFromText(text);
  if (money !== null) return { unit: "usd", v: money };
  const scaleWord = text.match(/\(\s*\$?\s*(B|bn|billion|M|mm|million|K|thousand)\s*\)/i);
  if (scaleWord) {
    const scale = /^(b|bn|billion)$/i.test(scaleWord[1]) ? 1e9 : /^(m|mm|million)$/i.test(scaleWord[1]) ? 1e6 : 1e3;
    return { unit: "usd", v: p.valueNum * scale };
  }
  if (/\$/.test(text)) return { unit: "usd", v: p.valueNum };
  return { unit: "bare", v: p.valueNum };
}
function el2BasisGapHtml(parsed, claims) {
  const groups = new Map();
  parsed.forEach((p, i) => { const stem = p.metric.toLowerCase().replace(/\(.*?\)/g, "").replace(/\b(gaap|adjusted|non-gaap|reported)\b/g, "").replace(/\s+/g, " ").trim();
    if (!groups.has(stem)) groups.set(stem, []); groups.get(stem).push({ p, claim: claims && claims[i] }); });
  const rows = [...groups.values()].filter(g => g.length > 1 && new Set(g.map(({ p }) => p.value)).size > 1).slice(0, 5);
  if (!rows.length) return `<section class="novel-card"><h4>Basis gaps &amp; duplicates</h4><p class="meta">No metric appears with two different values in this briefing.</p></section>`;
  return `<section class="novel-card"><h4>Basis gaps &amp; duplicates</h4><ul class="flag-list">${rows.map(g => {
    const units = g.map(({ p, claim }) => el2BasisUnit(p, claim));
    const kinds = new Set(g.map(({ p }) => p.kind));
    const unitClasses = new Set(units.filter(Boolean).map(u => u.unit));
    let gap = "";
    // Spread only like-with-like: every value parsed, one unit class
    // (after $B/$M conversion), one claim kind. Otherwise list only.
    if (units.every(Boolean) && unitClasses.size === 1 && kinds.size === 1) {
      const vals = units.map(u => u.v), spread = Math.max(...vals) - Math.min(...vals);
      const unit = [...unitClasses][0];
      const shown = unit === "usd" && typeof fmtMoney === "function" ? fmtMoney(spread)
        : unit === "pct" ? `${spread.toFixed(2)}pp` : `${spread.toFixed(2)}${unit === "pp" ? "pp" : unit === "bps" ? "bps" : ""}`;
      gap = spread === 0
        ? ` <span class="meta">(same value after unit conversion — no gap)</span>`
        : ` <span class="meta">(spread ${shown} on a common scale — check GAAP vs adjusted basis before comparing)</span>`;
    } else {
      gap = ` <span class="meta">(values listed only — units/kinds differ (${[...unitClasses].join(", ") || "unparsed"}${kinds.size > 1 ? "; kinds " + [...kinds].join(", ") : ""}), so no spread is computed)</span>`;
    }
    return `<li>${g.map(({ p }) => `<strong>${esc(p.metric)}: ${esc(p.value)}</strong>`).join(" vs ")}${gap}</li>`; }).join("")}</ul></section>`;
}
function el2StrictnessHtml() {
  try {
    const saved = elCachedFull();
    if (saved.length < 2) return "";
    let withW = 0, strictest = null;
    saved.forEach(e => { const w = withheldInfo(e.briefing); const n = w && w.count != null ? w.count : null;
      if (n > 0) { withW++; if (!strictest || n > strictest.n) strictest = { t: e.briefing.ticker, q: e.briefing.quarter_label || "", n }; } });
    return `<section class="novel-card"><h4>Critic strictness (your saved briefings)</h4>
      <p class="meta">The Critic withheld claims in ${withW} of ${saved.length} briefings saved in this browser${strictest ? `; strictest: ${esc(strictest.t)} ${esc(strictest.q)} (${strictest.n} withheld)` : ""}. Device-local history, not a market statistic.</p></section>`;
  } catch { return ""; }
}
function el2Questions(b, parsed, facts) {
  const qs = [];
  const w = withheldInfo(b);
  ((w && w.items) || []).slice(0, 3).forEach(it => qs.push(`A claim was withheld by verification (“${String(it.text || it.claim || "").slice(0, 110)}”) — what is the correct figure and its filing source?`));
  const find = (re) => parsed.find(p => re.test(p.metric) && p.valueNum !== null);
  const rev = find(/revenue.*(growth|yoy|year over year)/i), eps = find(/eps.*(consensus|estimate)|consensus.*eps/i);
  const md = typeof elMarginDelta === "function" ? elMarginDelta(facts) : null;
  if (rev && md && rev.valueNum !== 0 && md.dMarginPp !== 0 && (rev.valueNum > 0) !== (md.dMarginPp > 0))
    qs.push(`Revenue growth is ${rev.value} while operating margin moved ${md.dMarginPp >= 0 ? "+" : ""}${md.dMarginPp.toFixed(2)}pp (${md.prev} → ${md.now}) — what explains the divergence, and is it price, mix, or cost?`);
  if (eps) qs.push(`EPS vs consensus printed ${eps.value} (${eps.period}) — how much was operating performance versus buybacks, tax, or one-offs?`);
  elGuidanceItems(b).slice(0, 2).forEach(g => qs.push(`On guidance (“${g.slice(0, 120)}”) — what assumptions would make you raise or cut it next quarter?`));
  const growth = parsed.filter(p => p.kind === "growth" && p.valueNum !== null).sort((a, z) => Math.abs(z.valueNum) - Math.abs(a.valueNum))[0];
  if (growth) qs.push(`${growth.metric} moved ${growth.value} (${growth.period}) — how much is repeatable versus one-off?`);
  if (!qs.length) qs.push("Which verified figure in this briefing is most likely to reverse next quarter, and why?");
  return qs.slice(0, 8);
}
function el2InjectNovel(b) {
  const host = $("sec-novel"); if (!host || host.hidden || sampleActive || b.partial) return;
  const grid = host.querySelector(".novel-grid"); if (!grid || grid.querySelector("[data-el2]")) return;
  const claims = elClaims(b), parsed = claims.map(c => parseClaim(c));
  const facts = Array.isArray(renderFacts) ? renderFacts : [];
  const questions = el2Questions(b, parsed, facts);
  const wrap = document.createElement("div");
  wrap.dataset.el2 = "1"; wrap.className = "novel-el2";
  wrap.innerHTML = `
   <section class="novel-card"><h4>Trust Receipt (fingerprint, not a signature)</h4>
     <p class="meta">SHA-256 fingerprint of this briefing's claims, withheld items and sources. A matching fingerprint only shows a copy is internally consistent with its own fingerprint — it does not prove Earnings Ledger published it, and not that the numbers are correct. Compare against the fingerprint shown here for the displayed briefing.</p>
     <p><code class="receipt-fp" role="status">computing…</code></p>
     <div class="el2-row"><button type="button" class="btn-secondary" data-el2-copy disabled aria-disabled="true">Copy receipt JSON</button></div>
     <label class="meta" for="receipt-verify-input">Verify a receipt you received</label>
     <textarea id="receipt-verify-input" rows="3" placeholder="Paste receipt JSON…"></textarea>
     <div class="el2-row"><button type="button" class="btn-secondary" data-el2-verify>Verify</button>
     <span class="meta" data-el2-verify-out role="status" aria-live="polite"></span></div></section>
   ${el2OmissionHtml(b, parsed, claims)}${el2TensionHtml(parsed, facts, claims)}${el2ConcentrationHtml(claims, facts)}
   ${el2HeatmapHtml(facts)}${el2BasisGapHtml(parsed, claims)}${el2StrictnessHtml()}
   <section class="novel-card"><h4>Earnings-call question pack</h4>
     <ol class="flag-list">${questions.map(q => `<li>${esc(q)}</li>`).join("")}</ol>
     <p class="meta">Generated deterministically from verified claims, withheld items and guidance above — every question cites its trigger.</p>
     <div class="el2-row"><button type="button" class="btn-secondary" data-el2-qcopy>Copy questions</button>
     <button type="button" class="btn-secondary" data-el2-qdl>Download .md</button>
     <span class="meta" data-el2-qout role="status" aria-live="polite"></span></div></section>`;
  grid.appendChild(wrap);
  const receipt = el2CanonicalReceipt(b);
  const fpEl = wrap.querySelector(".receipt-fp");
  const copyBtn = wrap.querySelector("[data-el2-copy]");
  el2Fingerprint(receipt).then(fp => { receipt.fingerprint = fp;
    fpEl.textContent = fp ? fp.slice(0, 16) + "…" : "Unavailable in this browser context — not faked.";
    fpEl.title = fp || "";
    // Copy stays disabled until a real fingerprint exists — never
    // hand out a receipt carrying fingerprint:null.
    if (fp && copyBtn) { copyBtn.disabled = false; copyBtn.removeAttribute("aria-disabled"); }
    else if (copyBtn) copyBtn.title = "Fingerprint unavailable in this browser context";
  }).catch(() => { fpEl.textContent = "Unavailable — not faked."; });
  copyBtn.addEventListener("click", async (e) => {
    if (!receipt.fingerprint) { e.target.textContent = "Fingerprint not ready yet"; return; }
    try { await navigator.clipboard.writeText(JSON.stringify(receipt, null, 2)); e.target.textContent = "Copied ✓"; }
    catch { e.target.textContent = "Copy failed — select manually"; } });
  wrap.querySelector("[data-el2-verify]").addEventListener("click", async () => {
    const out = wrap.querySelector("[data-el2-verify-out]");
    try { const pasted = JSON.parse(wrap.querySelector("#receipt-verify-input").value);
      if (!pasted || typeof pasted !== "object" || Array.isArray(pasted)) { out.textContent = "That is not a receipt object."; return; }
      const claimed = pasted.fingerprint; delete pasted.fingerprint;
      if (!claimed) { out.textContent = "No fingerprint in pasted receipt — nothing to check against."; return; }
      const version = Number(pasted.v) || 1;
      if (version !== 1 && version !== 2) { out.textContent = `Unsupported receipt version v${version} — this page verifies v1 and v2.`; return; }
      const fp = await el2Fingerprint(pasted, version === 1);
      if (!fp) { out.textContent = "Fingerprinting unavailable in this browser context — cannot verify."; return; }
      const pastedId = `${String(pasted.ticker || "?").toUpperCase()} ${pasted.quarter || "(no quarter)"}`;
      const shownId = `${receipt.ticker} ${receipt.quarter || "(no quarter)"}`;
      const idMatch = String(pasted.ticker || "").toUpperCase() === receipt.ticker
        && String(pasted.quarter || "") === String(receipt.quarter || "");
      const vsShown = receipt.fingerprint
        ? (claimed === receipt.fingerprint
            ? ` It also matches the fingerprint of the briefing currently displayed (${shownId}).`
            : ` It differs from the briefing currently displayed (${shownId}); pasted receipt says ${pastedId} — ticker/quarter ${idMatch ? "match" : "mismatch"}.`)
        : ` Displayed briefing is ${shownId}; its fingerprint is not ready, so no comparison against it yet. Pasted receipt says ${pastedId} — ticker/quarter ${idMatch ? "match" : "mismatch"}.`;
      out.textContent = (fp === claimed
        ? "✓ Internally consistent — pasted contents match their own fingerprint. That does not prove Earnings Ledger published it; anyone can fingerprint any JSON."
        : "✗ Mismatch — pasted contents differ from their own fingerprint, so the copy was altered or corrupted after fingerprinting.") + vsShown;
    } catch { out.textContent = "That is not valid receipt JSON."; } });
  const qmd = `# ${b.ticker} ${b.quarter_label || ""} — earnings-call questions\n\n` + questions.map((q, i) => `${i + 1}. ${q}`).join("\n") + "\n";
  wrap.querySelector("[data-el2-qcopy]").addEventListener("click", async () => {
    const out = wrap.querySelector("[data-el2-qout]");
    try { await navigator.clipboard.writeText(qmd); out.textContent = "Copied ✓"; } catch { out.textContent = "Copy failed."; } });
  wrap.querySelector("[data-el2-qdl]").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([qmd], { type: "text/markdown" }));
    a.download = `${String(b.ticker || "briefing").toLowerCase()}-questions.md`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000); });
}
try { const _rn = renderNovel; renderNovel = function (b) { _rn(b); try { el2InjectNovel(b); } catch {} }; } catch {}

// Filing timeline: chronology bars above the flat list, from the
// same fetched rows (form/report/filed already rendered as text).
try { const _rf = renderFilings; renderFilings = async function (t) { await _rf(t); try {
  const sec = $("sec-filings"), list = $("b-filings");
  if (!sec || sec.hidden || !list || sec.querySelector(".filing-timeline")) return;
  const rows = [...list.querySelectorAll("li")].map(li => {
    const m = li.textContent.match(/^(\S+)\s+·\s+report\s+(\d{4}-\d{2}-\d{2}|—)\s+·\s+filed\s+(\d{4}-\d{2}-\d{2}|—)/);
    return m ? { form: m[1], report: m[2], filed: m[3] } : null; }).filter(Boolean).slice(0, 8);
  if (rows.length < 2) return;
  const tl = document.createElement("div"); tl.className = "filing-timeline";
  tl.setAttribute("aria-label", "Filing timeline, most recent first");
  tl.innerHTML = rows.map(r => { const lag = r.report !== "—" && r.filed !== "—"
      ? Math.round((new Date(r.filed) - new Date(r.report)) / 86400000) : null;
    const pct = lag !== null && lag >= 0 ? Math.min(100, lag / 90 * 100) : 0;
    return `<div class="ft-row"><span class="ft-form">${esc(r.form)}</span>
      <span class="ft-bar" role="img" aria-label="${esc(r.form)} filed ${lag === null ? "lag unknown" : lag + " days after period end"}"><span style="width:${pct}%"></span></span>
      <span class="meta">${esc(r.report)} → ${esc(r.filed)}${lag !== null && lag >= 0 ? ` · ${lag}d` : ""}</span></div>`; }).join("")
    + `<p class="meta">Bar = days from period end to filing, capped at 90. Reporting speed, not quality.</p>`;
  list.parentNode.insertBefore(tl, list);
} catch {} }; } catch {}

// Command palette (Cmd/Ctrl-K): directory, watchlist, saved,
// sections and actions. "/" keeps plain search focus.
(function el2Palette() {
  let dlg = null, invoker = null, items = [], idx = 0, seq = 0;
  function build() {
    dlg = document.createElement("dialog"); dlg.id = "command-palette"; dlg.className = "command-palette";
    dlg.innerHTML = `<label class="visually-hidden" for="palette-input">Command palette</label>
      <input id="palette-input" type="search" placeholder="Run a ticker, jump to a section, or pick an action…" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="palette-list" aria-autocomplete="list">
      <ul id="palette-list" role="listbox" aria-label="Commands"></ul>
      <p class="meta">↑↓ move · Enter run · Esc close. Directory + this device's watchlist/saved briefings only.</p>`;
    document.body.appendChild(dlg);
    const input = dlg.querySelector("#palette-input");
    input.addEventListener("input", () => refresh(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault();
        idx = items.length ? (idx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length : 0; paint(); }
      else if (e.key === "Enter" && items[idx]) { e.preventDefault(); const it = items[idx]; close(); it.run(); }
    });
    dlg.addEventListener("close", () => {
      seq++; // invalidate any in-flight refresh
      const input2 = dlg.querySelector("#palette-input");
      if (input2) { input2.setAttribute("aria-expanded", "false"); input2.removeAttribute("aria-activedescendant"); }
      if (invoker) invoker.focus({ preventScroll: true });
    });
  }
  function paint() { const ul = dlg.querySelector("#palette-list");
    const input = dlg.querySelector("#palette-input");
    ul.innerHTML = items.map((it, i) => `<li role="option" id="palette-opt-${i}" aria-selected="${i === idx}" class="${i === idx ? "is-active" : ""}">${esc(it.label)} <span class="meta">${esc(it.hint || "")}</span></li>`).join("")
      || `<li class="meta">No matches.</li>`;
    const openNow = !!(dlg && dlg.open);
    input.setAttribute("aria-expanded", String(openNow && items.length > 0));
    if (openNow && items.length) input.setAttribute("aria-activedescendant", `palette-opt-${idx}`);
    else input.removeAttribute("aria-activedescendant");
    ul.querySelectorAll("li[role=option]").forEach((li, i) => li.addEventListener("click", () => { const it = items[i]; close(); it.run(); })); }
  async function refresh(q) {
    const mySeq = ++seq;
    const query = String(q || "").trim(); const ql = query.toLowerCase(); const qu = query.toUpperCase();
    // Briefing-bound actions only when a real, finished briefing is
    // displayed — never in sample or partial state.
    const hasBriefing = typeof lastBriefing !== "undefined" && !!lastBriefing
      && !(typeof sampleActive !== "undefined" && sampleActive)
      && !(typeof partialBriefingActive !== "undefined" && partialBriefingActive)
      && !lastBriefing.partial;
    const actionDefs = [
      ["Jump: Trust Receipt", () => scrollToSection("sec-novel"), true],
      ["Jump: Story", () => scrollToSection("sec-story"), true],
      ["Jump: Verified claims", () => scrollToSection("sec-claims"), true],
      ["Jump: Compare", () => scrollToSection("compare-box"), false],
      ["Jump: Sources", () => scrollToSection("sec-sources"), true],
      ["Go: Reporting calendar page", () => { location.href = "calendar"; }, false],
      ["Go: Compare page", () => { location.href = "compare"; }, false],
      ["Go: Watchlist page", () => { location.href = "watchlist"; }, false],
      ["Go: Glossary page", () => { location.href = "glossary"; }, false],
      ["Go: Methodology page", () => { location.href = "methodology"; }, false],
      ["Copy 5-line summary", () => { const b = $("briefing-copy-summary"); if (b) b.click(); }, true],
      ["Print tear sheet (1 page)", () => el2TearSheet(), true],
      ["Toggle theme", () => { const b = $("theme-toggle"); if (b) b.click(); }, false],
      ["Keyboard shortcuts", () => { const d = $("shortcuts-dialog"); if (d && d.showModal) d.showModal(); }, false],
    ];
    const out = [];
    actionDefs.filter(([label, , needsBriefing]) => (!needsBriefing || hasBriefing) && (!query || label.toLowerCase().includes(ql)))
      .forEach(([label, run]) => out.push({ label, hint: "action", run, exact: false }));
    // Ticker entries deduped across watchlist + directory; exact
    // ticker matches rank first, then watchlist, then directory.
    const seenTickers = new Set();
    const tickerItems = [];
    readWatchlist().filter(t => !query || t.includes(qu)).forEach(t => {
      const T = String(t).toUpperCase();
      if (seenTickers.has(T)) return; seenTickers.add(T);
      tickerItems.push({ label: `Run ${T}`, hint: "watchlist", run: () => getBriefing(T), exact: T === qu, src: 0 });
    });
    if (query.length >= 1) { try { const dir = await loadDirectory();
      if (mySeq !== seq) return; // stale: a newer keystroke owns the list
      localMatches(query, dir).forEach(c => {
        const T = String(c.ticker || "").toUpperCase();
        if (!T || seenTickers.has(T)) return; seenTickers.add(T);
        tickerItems.push({ label: `Run ${T} — ${c.name}`, hint: "directory", run: () => getBriefing(T), exact: T === qu, src: 1 });
      }); } catch {} }
    if (mySeq !== seq) return;
    tickerItems.sort((a, z) => (Number(z.exact) - Number(a.exact)) || (a.src - z.src));
    // Exact ticker match leads the whole list; other tickers follow actions.
    const exact = tickerItems.filter(it => it.exact), rest = tickerItems.filter(it => !it.exact);
    items = [...exact, ...out, ...rest].slice(0, 12); idx = 0; paint();
  }
  function close() { if (dlg && dlg.open) dlg.close(); }
  function open() { if (!dlg) build(); invoker = document.activeElement;
    if (!dlg.open) dlg.showModal(); const input = dlg.querySelector("#palette-input");
    input.value = ""; refresh(""); input.focus(); }
  document.addEventListener("keydown", (e) => {
    if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); open(); }
  }, true);
})();

// Tear sheet: one-page print (verdict/glance/story/claims/receipt).
function el2TearSheet() {
  document.body.classList.add("tear-sheet");
  const done = () => { document.body.classList.remove("tear-sheet"); window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => window.print(), 30);
}
try { const actions = $("briefing-actions");
  if (actions && !$("briefing-tear-sheet")) { const b = document.createElement("button");
    b.id = "briefing-tear-sheet"; b.type = "button"; b.className = "btn-secondary action-export";
    b.textContent = "Tear sheet (1 page)"; b.addEventListener("click", el2TearSheet); actions.appendChild(b); }
  const sc = $("shortcuts-dialog");
  if (sc && !sc.querySelector("[data-el2-palette]")) { const li = document.createElement("li");
    li.dataset.el2Palette = "1"; li.textContent = "Cmd/Ctrl + K — command palette (run, jump, act)";
    const ul = sc.querySelector("ul"); if (ul) ul.appendChild(li); }
} catch {}

// Back-to-sections floating button in focus mode.
(function el2BackTop() {
  const b = document.createElement("button"); b.id = "back-to-sections"; b.type = "button";
  b.className = "btn-secondary back-to-sections"; b.textContent = "↑ Sections"; b.hidden = true;
  b.setAttribute("aria-label", "Back to briefing sections");
  document.body.appendChild(b);
  b.addEventListener("click", () => { const j = $("briefing-jump");
    if (j) { j.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth" });
      const first = j.querySelector("button:not([hidden])"); if (first) first.focus({ preventScroll: true }); } });
  let ticking = false;
  window.addEventListener("scroll", () => { if (ticking) return; ticking = true;
    requestAnimationFrame(() => { ticking = false;
      b.hidden = !(document.body.classList.contains("focus-mode") && window.scrollY > window.innerHeight * 1.6); }); }, { passive: true });
})();

// Launcher: trigger inbox + all-pins index (device-local, honest).
function el2LauncherCards() {
  try {
    const anchor = $("watchlist-card"); if (!anchor || !anchor.parentNode) return;
    let host = $("el2-launcher");
    if (!host) { host = document.createElement("section"); host.id = "el2-launcher";
      host.className = "card launcher-block"; anchor.parentNode.insertBefore(host, anchor.nextSibling); }
    const now = new Date();
    const triggers = [];
    const calReady = typeof calCache !== "undefined" && calCache && Array.isArray(calCache.days)
      && calCache.days.length > 0 && calCache.days.some(d => d && !d.error);
    const latest = new Map(elLatestPerTicker(elCachedFull()).map(e => [String(e.briefing.ticker).toUpperCase(), e]));
    readWatchlist().forEach(t => {
      const next = typeof nextEarningsFor === "function" ? nextEarningsFor(t) : null;
      if (next && elDaysUntil(next.date) >= 0 && elDaysUntil(next.date) <= 3)
        triggers.push(`${t} reports in ${elDaysUntil(next.date)}d (${next.date}, expected via calendar).`);
      const e = latest.get(t);
      if (e) { const w = withheldInfo(e.briefing);
        if (w && w.count > 0) triggers.push(`${t} latest saved briefing had ${w.count} claim(s) withheld by the Critic.`);
        const age = e.savedAt ? Math.floor((Date.now() - e.savedAt) / 86400000) : null;
        if (next && age !== null && age > 7 && elDaysUntil(next.date) >= 0 && elDaysUntil(next.date) <= 14)
          triggers.push(`${t} saved briefing is ${age}d old and earnings are near — re-run before relying on it.`); }
    });
    const pins = readPins();
    host.innerHTML = `<div class="card-head"><h2>Trigger inbox</h2><span class="tag tag-gray">checked on this device ${esc(now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</span></div>
      ${triggers.length ? `<ul class="flag-list">${triggers.map(t => `<li>${esc(t)}</li>`).join("")}</ul>`
        : calReady ? `<p class="meta">No local triggers fired: no watchlist earnings within 3 days in the loaded calendar, no withheld claims or stale pre-earnings briefings among saved data. Checked when this page loads — no background monitoring, no push.</p>`
        : `<p class="meta">No saved-data triggers fired, but the calendar is not loaded yet — earnings triggers unchecked. This is not an all-clear; it re-checks when the calendar loads. No background monitoring, no push.</p>`}
      ${triggers.length && !calReady ? `<p class="meta">Calendar not loaded yet — earnings triggers unchecked (saved-data triggers above still apply).</p>` : ""}
      <h3>Pinned claims (all tickers)</h3>
      ${pins.length ? `<ul class="flag-list">${pins.slice(0, 12).map(p => {
        const slug = typeof claimSlugBase === "function" ? claimSlugBase({ metric: p.metric, period: p.period }) : "";
        const href = p.ticker && slug ? `?ticker=${encodeURIComponent(p.ticker)}&claim=${encodeURIComponent(slug)}` : "";
        const label = `<strong>${esc(p.ticker || "")}</strong> ${esc(p.metric || "")} — ${esc(p.value || "")}`;
        return `<li>${href ? `<a href="${esc(href)}">${label}</a>` : label} <span class="meta">${esc(p.quarter || "")} · ${esc(p.period || "")}</span></li>`; }).join("")}</ul>
        ${pins.length > 12 ? `<p class="meta">Showing 12 of ${pins.length} pins (cap 50).</p>` : ""}`
        : `<p class="meta">No pins yet — pin any verified claim in a briefing and it collects here across tickers.</p>`}`;
  } catch {}
}
try { const _rw2 = renderWatchlist; renderWatchlist = function (...a) { _rw2(...a); el2LauncherCards(); }; el2LauncherCards(); } catch {}
// Re-check trigger inbox once the calendar actually paints, so the
// "calendar not loaded yet" state clears itself.
try { if (typeof paintCalendar === "function") { const _pc2 = paintCalendar;
  paintCalendar = function (...a) { const r = _pc2(...a); try { el2LauncherCards(); } catch {} return r; }; } } catch {}

// ---- Round 23:58 (Builder F2): macro context strip (BLS CPI +
// unemployment, Treasury avg interest) / real (inflation-adjusted)
// revenue growth / rounding-interval X-Ray / period-alignment audit
// / claim freshness clock / FX context (Frankfurter) / regulatory
// radar (Federal Register) / unused-evidence meter / keyboard
// triage (p/c/x). External figures are context only: each is
// labelled with its source and as-of period, cached in
// localStorage, and hidden on failure — none is Critic-verified and
// none enters a claim. Sample/partial briefings never render here
// (renderNovel guards; render/sample wrappers hide the containers).
let el3Gen = 0;
let el3PeriodMap = null; // claim idx -> "quarter"|"ttm"|"ytd"|"unstated"
let el3BadgeObserver = null;

function el3HideAll() {
  ["sec-el3", "el3-freshness", "el3-period-strip"].forEach((id) => { const el = $(id); if (el) el.hidden = true; });
}
function el3Alive(gen, ticker) {
  return gen === el3Gen && !sampleActive
    && !(typeof partialBriefingActive !== "undefined" && partialBriefingActive)
    && lastBriefing && String(lastBriefing.ticker || "").toUpperCase() === ticker;
}
function el3CacheGet(key, ttlMs) {
  try {
    const e = JSON.parse(localStorage.getItem(key) || "null");
    if (e && e.at && Date.now() - e.at < ttlMs) return e.data;
  } catch {}
  return null;
}
function el3CacheSet(key, data) {
  try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), data })); } catch {}
}
async function el3FetchJson(url, opts) {
  const o = Object.assign({}, opts || {});
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) o.signal = AbortSignal.timeout(8000);
  const resp = await fetch(url, o);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}
const el3FmtPct = (v, d = 1) => `${v >= 0 ? "+" : ""}${v.toFixed(d)}%`;
const el3MonthLabel = (y, m) => `${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][m - 1] || m} ${y}`;

// ---- 1+2. Macro strip + real growth (one BLS query, cached 12h;
// BLS keyless limit is 25 queries/day/IP, so the cache is the
// rate limiter — failures are negative-cached 2h to avoid retries
// burning the quota). ----
async function el3MacroData() {
  const hit = el3CacheGet("el3:macro:v2", 12 * 3600e3);
  if (hit) return hit.error ? null : hit;
  const now = new Date();
  const blsBody = JSON.stringify({
    seriesid: ["CUUR0000SA0", "LNS14000000"],
    startyear: String(now.getFullYear() - 2), endyear: String(now.getFullYear()),
  });
  const [bls, treas] = await Promise.allSettled([
    el3FetchJson("https://api.bls.gov/publicAPI/v2/timeseries/data/", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: blsBody,
    }),
    el3FetchJson("https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates"
      + "?sort=-record_date&page%5Bsize%5D=25&fields=record_date,security_desc,avg_interest_rate_amt"),
  ]);
  const out = {};
  if (bls.status === "fulfilled" && bls.value && bls.value.status === "REQUEST_SUCCEEDED") {
    const series = {};
    ((bls.value.Results || {}).series || []).forEach((s) => {
      series[s.seriesID] = (s.data || [])
        .filter((d) => /^M(0[1-9]|1[0-2])$/.test(d.period || "") && Number.isFinite(Number(d.value)))
        .map((d) => ({ y: Number(d.year), m: Number(d.period.slice(1)), v: Number(d.value) }))
        .sort((a, z) => (z.y - a.y) || (z.m - a.m));
    });
    const cpi = series.CUUR0000SA0 || [];
    // Latest CPI month that also has a year-ago reading (a missing
    // month must not silently become a 13-month "YoY").
    for (const cur of cpi) {
      const prior = cpi.find((d) => d.y === cur.y - 1 && d.m === cur.m);
      if (prior && prior.v) {
        out.cpi = { value: cur.v, y: cur.y, m: cur.m, yoy: (cur.v / prior.v - 1) * 100 };
        break;
      }
    }
    out.cpiSeries = cpi.slice(0, 36); // monthly, newest first — period-matched deflator
    const un = (series.LNS14000000 || [])[0];
    if (un) out.unemp = { value: un.v, y: un.y, m: un.m };
  }
  if (treas.status === "fulfilled" && treas.value && Array.isArray(treas.value.data) && treas.value.data.length) {
    const latestDate = treas.value.data[0].record_date;
    const rows = treas.value.data.filter((r) => r.record_date === latestDate);
    const total = rows.find((r) => /total interest-bearing debt/i.test(r.security_desc || "")) || rows[0];
    if (total && Number.isFinite(Number(total.avg_interest_rate_amt))) {
      out.treasury = { rate: Number(total.avg_interest_rate_amt), desc: total.security_desc, date: latestDate };
      const pick = (re) => { const r = rows.find((x) => re.test(x.security_desc || "")); return r && Number.isFinite(Number(r.avg_interest_rate_amt)) ? Number(r.avg_interest_rate_amt) : null; };
      const bills = pick(/treasury bills/i), bonds = pick(/treasury bonds/i), notes = pick(/treasury notes/i);
      if (bills !== null && bonds !== null) out.treasury.spread = { bills, bonds, notes, pp: bonds - bills };
    }
  }
  if (!out.cpi && !out.unemp && !out.treasury) {
    try { localStorage.setItem("el3:macro:v2", JSON.stringify({ at: Date.now() - 10 * 3600e3, data: { error: true } })); } catch {}
    return null;
  }
  el3CacheSet("el3:macro:v2", out);
  return out;
}
function el3RenderMacro(macro, gen, ticker, revClaim, briefing) {
  if (!el3Alive(gen, ticker)) return;
  const strip = $("el3-macro");
  const realCard = $("el3-card-real");
  if (macro && strip) {
    const chips = [];
    if (macro.cpi) chips.push(`<span class="el3-chip"><strong>CPI ${el3FmtPct(macro.cpi.yoy)} YoY</strong> <span class="meta">index ${macro.cpi.value.toFixed(1)}, ${el3MonthLabel(macro.cpi.y, macro.cpi.m)} · BLS CUUR0000SA0</span></span>`);
    if (macro.unemp) chips.push(`<span class="el3-chip"><strong>Unemployment ${macro.unemp.value.toFixed(1)}%</strong> <span class="meta">${el3MonthLabel(macro.unemp.y, macro.unemp.m)} · BLS LNS14000000</span></span>`);
    if (macro.treasury) chips.push(`<span class="el3-chip"><strong>US Treasury avg interest ${macro.treasury.rate.toFixed(2)}%</strong> <span class="meta">${esc(macro.treasury.desc)}, ${esc(macro.treasury.date)} · Treasury FiscalData</span></span>`);
    if (macro.treasury && macro.treasury.spread) chips.push(`<span class="el3-chip"><strong>Treasury curve spread ${el3FmtPct(macro.treasury.spread.pp, 2).replace("+", "")}pp</strong> <span class="meta">bonds ${macro.treasury.spread.bonds.toFixed(2)}% minus bills ${macro.treasury.spread.bills.toFixed(2)}%, ${esc(macro.treasury.date)} · sovereign average rates, not this company's cost of debt</span></span>`);
    if (chips.length) {
      strip.innerHTML = `<p class="el3-strip-head">Macro context <span class="meta">— external context, not Critic-verified, cached up to 12h</span></p><div class="el3-chips">${chips.join("")}</div>`;
      strip.hidden = false;
    }
  }
  if (realCard) {
    if (!revClaim) {
      realCard.innerHTML = `<h4>Real (inflation-adjusted) growth</h4><p class="meta">No verified revenue-growth claim in this briefing, so no real-growth figure is derived.</p>`;
    } else if (macro && macro.cpi) {
      const nom = revClaim.valueNum;
      // Period-matched deflator: CPI YoY at the briefing quarter-end
      // month when BLS has published it; latest only as labelled fallback.
      let cpi = macro.cpi.yoy, cpiLabel = `latest BLS reading (${el3MonthLabel(macro.cpi.y, macro.cpi.m)})`, matched = false;
      const qm = String((briefing && (briefing.quarter_label || briefing.period_end || briefing.quarter_end)) || "").match(/(\d{4})-(\d{2})-\d{2}/);
      if (qm && Array.isArray(macro.cpiSeries)) {
        const qy = Number(qm[1]), qmo = Number(qm[2]);
        const cur = macro.cpiSeries.find((d) => d.y === qy && d.m === qmo);
        const prior = macro.cpiSeries.find((d) => d.y === qy - 1 && d.m === qmo);
        if (cur && prior && prior.v) { cpi = (cur.v / prior.v - 1) * 100; matched = true; cpiLabel = `CPI YoY at quarter-end month ${el3MonthLabel(qy, qmo)}`; }
      }
      const real = ((1 + nom / 100) / (1 + cpi / 100) - 1) * 100;
      realCard.innerHTML = `<h4>Real (inflation-adjusted) growth</h4>
        <p><strong>Nominal ${esc(revClaim.value)} → ≈${el3FmtPct(real)} real</strong></p>
        <p class="meta">Derived here, not Critic-verified: (1 + ${nom.toFixed(1)}%) ÷ (1 + ${cpi.toFixed(1)}% CPI YoY) − 1, using ${cpiLabel} (BLS CUUR0000SA0)${matched ? " — deflator matched to this quarter" : " — quarter-end CPI not yet published, so this is purchasing-power context, not a restated result"}.</p>`;
    } else {
      realCard.innerHTML = `<h4>Real (inflation-adjusted) growth</h4><p class="meta">CPI context unavailable right now (BLS fetch failed or is rate-limited), so the verified nominal ${esc(revClaim.value)} is shown without a derived real figure rather than guessing one.</p>`;
    }
  }
}

// ---- 3. Rounding-interval X-Ray: growth claims with two parseable
// inputs (matched facts, or an "(a − b) / b" derivation). The
// interval assumes each input was rounded to its last shown digit;
// if that interval crosses zero, the sign itself is rounding-fragile.
function el3HalfUlp(v) {
  const s = String(v).trim();
  if (/^-?\d+\.\d+$/.test(s)) return 0.5 * Math.pow(10, -s.split(".")[1].length);
  if (/^-?\d+$/.test(s)) {
    const tz = (s.replace(/^-/, "").match(/0+$/) || [""])[0].length;
    return tz >= 2 ? 0.5 * Math.pow(10, tz) : 0.5;
  }
  return null;
}
function el3RoundingInputs(claim, facts) {
  const fs = elMatchedFacts(claim, facts).filter((f) => elNum(f.value) !== null);
  const metrics = [...new Set(fs.map((f) => f.metric))], units = [...new Set(fs.map((f) => f.unit || ""))];
  if (fs.length === 2 && metrics.length === 1 && units.length === 1) {
    const [a, z] = [...fs].sort((x, y) => String(x.period).localeCompare(String(y.period)));
    return { prev: a.value, cur: z.value, src: "matched facts" };
  }
  const d = String(claim.derivation || "").replace(/,/g, "");
  const m = d.match(/\(?\s*(-?\d+(?:\.\d+)?)\s*[-−]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*\/\s*\|?\s*(-?\d+(?:\.\d+)?)/);
  if (m) {
    const cur = Number(m[1]), prev = Number(m[2]), den = Number(m[3]);
    if (prev && Math.abs(Math.abs(den) - Math.abs(prev)) / Math.abs(prev) < 0.01)
      return { prev: m[2], cur: m[1], src: "derivation" };
  }
  return null;
}
function el3RoundingHtml(claims, parsed, facts) {
  const rows = [];
  let growthTotal = 0;
  parsed.forEach((p, i) => {
    if (p.kind !== "growth" || p.valueNum === null) return;
    growthTotal++;
    const inp = el3RoundingInputs(claims[i], facts);
    if (!inp) return;
    const prev = Number(inp.prev), cur = Number(inp.cur);
    const hp = el3HalfUlp(inp.prev), hc = el3HalfUlp(inp.cur);
    if (!(prev > 0) || !(cur > 0) || hp === null || hc === null || prev - hp <= 0) return;
    const lo = ((cur - hc) / (prev + hp) - 1) * 100;
    const hi = ((cur + hc) / (prev - hp) - 1) * 100;
    const flips = lo < 0 && hi > 0;
    rows.push({ p, lo, hi, flips, src: inp.src });
  });
  if (!growthTotal)
    return `<h4>Rounding-interval X-Ray</h4><p class="meta">No growth claims in this briefing to stress-test.</p>`;
  if (!rows.length)
    return `<h4>Rounding-interval X-Ray</h4><p class="meta">Not computable here: none of the ${growthTotal} growth claim(s) has two parseable like-for-like inputs (matched fact pair or "(a − b) / b" derivation), so no interval is invented.</p>`;
  const shown = rows.slice(0, 6);
  return `<h4>Rounding-interval X-Ray</h4>
    <ul class="flag-list">${shown.map((r) => `<li><strong>${esc(r.p.metric)} ${esc(r.p.value)}</strong>
      <span class="meta">true growth consistent with the rounded inputs (${esc(r.src)}): ${el3FmtPct(r.lo, 2)} to ${el3FmtPct(r.hi, 2)}${r.flips ? " — ⚠ crosses zero: the sign itself could flip within rounding" : ""}</span></li>`).join("")}</ul>
    <p class="meta">Assumes each input was rounded to its last shown digit (±half a unit). ${rows.length} of ${growthTotal} growth claim(s) computable${rows.length > shown.length ? `, first ${shown.length} shown` : ""}; the rest lack parseable inputs and are not estimated. The Critic-verified value governs — this only measures rounding fragility.</p>`;
}

// ---- 4. Period-alignment audit ----
function el3ClassifyPeriod(p, claim) {
  const s = `${p.metric} ${p.detail} ${claim && claim.text || ""}`.toLowerCase();
  if (/\bttm\b|trailing (twelve|12)|last twelve months|twelve months ended/.test(s)) return "ttm";
  if (/\bytd\b|year[- ]to[- ]date|nine months|six months|9m\b|6m\b/.test(s)) return "ytd";
  if (/quarter|three months|\bq[1-4]\b/.test(s) || /\d{4}-\d{2}-\d{2}/.test(p.period || "")) return "quarter";
  return "unstated";
}
function el3BadgePeriods() {
  const table = $("b-table");
  if (!table || !el3PeriodMap || sampleActive) return;
  table.querySelectorAll("tbody tr[data-idx]").forEach((row) => {
    const cls = el3PeriodMap[Number(row.dataset.idx)];
    if (!cls || cls === "quarter") return;
    const cell = row.querySelector(".period-cell");
    if (!cell || cell.querySelector(".el3-period-badge")) return;
    const badge = document.createElement("span");
    badge.className = "el3-period-badge";
    badge.textContent = cls === "ttm" ? "TTM" : cls === "ytd" ? "YTD" : "period unstated";
    badge.title = "Period-alignment audit: this claim is not a single-quarter figure — do not compare it directly with quarter claims.";
    cell.appendChild(document.createTextNode(" "));
    cell.appendChild(badge);
  });
}
function el3PeriodStrip(parsed, claims) {
  const strip = $("el3-period-strip");
  if (!strip) return;
  const counts = { quarter: 0, ttm: 0, ytd: 0, unstated: 0 };
  el3PeriodMap = {};
  parsed.forEach((p, i) => { const c = el3ClassifyPeriod(p, claims[i]); el3PeriodMap[i] = c; counts[c]++; });
  if (!parsed.length) { strip.hidden = true; return; }
  strip.innerHTML = `<strong>Period alignment:</strong> ${parsed.length} claim${parsed.length === 1 ? "" : "s"}: `
    + `${counts.quarter} this quarter · ${counts.ttm} TTM · ${counts.ytd} YTD · ${counts.unstated} unstated`
    + (counts.ttm + counts.ytd + counts.unstated
      ? ` <span class="meta">— non-quarter claims are badged in the table; mixing periods is the easiest way to misread a briefing.</span>`
      : ` <span class="meta">— every claim is a single-quarter figure.</span>`);
  strip.hidden = false;
  el3BadgePeriods();
  // Analyst filter/sort re-renders the table without us; re-badge.
  const table = $("b-table");
  if (table && typeof MutationObserver !== "undefined" && !el3BadgeObserver) {
    let pending = false;
    el3BadgeObserver = new MutationObserver(() => {
      if (pending) return; pending = true;
      setTimeout(() => { pending = false; try { el3BadgePeriods(); } catch {} }, 0);
    });
    el3BadgeObserver.observe(table, { childList: true, subtree: true });
  }
}

// ---- 5. Claim freshness clock ----
function el3Freshness(b, parsed, facts, gen, ticker, attempt) {
  const el = $("el3-freshness");
  if (!el) return;
  const iso = (s) => { const m = String(s || "").match(/\d{4}-\d{2}-\d{2}/); return m ? m[0] : null; };
  let qEnd = iso(b.quarter_label) || iso(b.period_end) || iso(b.quarter_end) || iso(b.report_date);
  if (!qEnd) {
    const dates = parsed.map((p) => (String(p.period).match(/\d{4}-\d{2}-\d{2}/g) || []).pop()).filter(Boolean).sort();
    qEnd = dates[dates.length - 1] || null;
  }
  if (!qEnd && facts.length) {
    const dates = facts.map((f) => iso(f.period)).filter(Boolean).sort();
    qEnd = dates[dates.length - 1] || null;
  }
  let filed = iso(b.filed_date) || iso(b.filing_date) || iso(b.filed);
  if (!filed) {
    for (const f of facts) {
      const m = String((f.source && f.source.excerpt) || "").match(/filed[:\s]+(\d{4}-\d{2}-\d{2})/i);
      if (m) { filed = m[1]; break; }
    }
  }
  if (!filed) { // filings list loads async; read its rendered rows
    const items = document.querySelectorAll("#b-filings li");
    for (const li of items) {
      const m = li.textContent.match(/report\s+(\d{4}-\d{2}-\d{2})\s+·\s+filed\s+(\d{4}-\d{2}-\d{2})/);
      if (m && (!qEnd || m[1] === qEnd)) { filed = m[2]; if (!qEnd) qEnd = m[1]; break; }
    }
  }
  if (!qEnd && !filed) {
    el.textContent = "Freshness: quarter-end and filing dates were not returned with this briefing, so no age is estimated.";
    el.hidden = false;
    return;
  }
  const days = (from, to) => Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000);
  const today = new Date().toISOString().slice(0, 10);
  const parts = [];
  if (qEnd) parts.push(`quarter ended ${qEnd} (${days(qEnd, today)} days ago)`);
  if (qEnd && filed) parts.push(`filed ${filed}, ${days(qEnd, filed)} days after period end`);
  else if (filed) parts.push(`filed ${filed}`);
  else parts.push("filing date not in this briefing");
  el.textContent = `Freshness: ${parts.join(" · ")}.`;
  el.hidden = false;
  if (!filed && !attempt) setTimeout(() => { if (el3Alive(gen, ticker)) el3Freshness(b, parsed, facts, gen, ticker, 1); }, 3500);
}

// ---- 6. FX context (Frankfurter / ECB reference rates) ----
async function el3FxData() {
  const hit = el3CacheGet("el3:fx:v2", 12 * 3600e3);
  if (hit) return hit.error ? null : hit;
  const syms = "EUR,GBP,JPY,CNY,CAD";
  const past = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  try {
    const [latest, ago] = await Promise.all([
      el3FetchJson(`https://api.frankfurter.dev/v1/latest?base=USD&symbols=${syms}`),
      el3FetchJson(`https://api.frankfurter.dev/v1/${past}?base=USD&symbols=${syms}`),
    ]);
    if (!latest.rates || !ago.rates) throw new Error("fx shape");
    const out = { latest, ago };
    el3CacheSet("el3:fx:v2", out);
    return out;
  } catch {
    try { localStorage.setItem("el3:fx:v2", JSON.stringify({ at: Date.now() - 11 * 3600e3, data: { error: true } })); } catch {}
    return null;
  }
}
function el3RenderFx(fx, gen, ticker) {
  if (!el3Alive(gen, ticker) || !fx) return; // hide on failure
  const card = $("el3-card-fx");
  if (!card) return;
  const rows = ["CAD", "EUR", "GBP", "JPY", "CNY"].filter((c) => fx.latest.rates[c] && fx.ago.rates[c]).map((c) => {
    const now = fx.latest.rates[c], then = fx.ago.rates[c];
    const chg = (now / then - 1) * 100;
    return `<li><strong>${c} ${now.toFixed(c === "JPY" ? 1 : 4)}</strong> <span class="meta">per $1 · ${el3FmtPct(chg)} vs ${esc(fx.ago.date)} (${then.toFixed(c === "JPY" ? 1 : 4)})</span></li>`;
  }).join("");
  if (!rows) return;
  card.innerHTML = `<h4>FX translation context</h4><ul class="flag-list">${rows}</ul>
    <p class="meta">ECB reference rates via Frankfurter, ${esc(fx.latest.date)} vs ~90 days earlier (${esc(fx.ago.date)}), cached up to 12h. A rise means more foreign currency per dollar (USD stronger) — translation context for international revenue, not a company disclosure and not Critic-verified.</p>
    <p><label class="label" for="el3-fx-amount">Convert USD amount (derived, external rate)</label>
    <input id="el3-fx-amount" class="search-input" type="number" min="0" step="any" value="100" inputmode="decimal">
    <span id="el3-fx-out" role="status" aria-live="polite"></span></p>`;
  card.hidden = false;
  const amt = $("el3-fx-amount"), outEl = $("el3-fx-out");
  const paintFx = () => { const v = Number(amt && amt.value); if (!outEl) return;
    outEl.textContent = Number.isFinite(v) && v >= 0
      ? " = " + ["CAD", "EUR", "GBP"].filter((c) => fx.latest.rates[c]).map((c) => `${c} ${(v * fx.latest.rates[c]).toLocaleString("en-CA", { maximumFractionDigits: 2 })}`).join(" · ") + ` at ${fx.latest.date} ECB reference rates — arithmetic only, never part of a verified claim.`
      : ""; };
  if (amt) { amt.addEventListener("input", paintFx); paintFx(); }
}

// ---- 7. Regulatory radar (Federal Register keyword search) ----
async function el3RegData(ticker, companyName) {
  const key = `el3:reg2:${ticker}`;
  const hit = el3CacheGet(key, 6 * 3600e3);
  if (hit) return hit.error ? null : hit;
  const term = String(companyName || ticker).replace(/\b(inc|corp|corporation|co|company|ltd|llc|plc|holdings|group)\.?$/i, "").trim() || ticker;
  const params = new URLSearchParams({
    "conditions[term]": term, per_page: "5", order: "newest",
  });
  ["title", "publication_date", "html_url", "type", "agencies", "comments_close_on"].forEach((f) => params.append("fields[]", f));
  try {
    const data = await el3FetchJson(`https://www.federalregister.gov/api/v1/documents.json?${params}`);
    const docs = (data.results || []).map((d) => ({
      title: d.title || "Untitled", date: d.publication_date || "", url: d.html_url || "",
      agency: (d.agencies && d.agencies[0] && d.agencies[0].name) || "", commentsClose: d.comments_close_on || "",
    }));
    if (!docs.length) throw new Error("empty");
    const out = { term, docs };
    el3CacheSet(key, out);
    return out;
  } catch {
    try { localStorage.setItem(key, JSON.stringify({ at: Date.now() - 5 * 3600e3, data: { error: true } })); } catch {}
    return null;
  }
}
function el3RenderReg(reg, gen, ticker) {
  const card = $("el3-card-reg");
  if (!el3Alive(gen, ticker)) return;
  if (!reg) { if (card) card.hidden = true; return; } // hide on failure/empty
  if (!card) return;
  card.innerHTML = `<h4>Regulatory radar</h4>
    <ul class="flag-list">${[...reg.docs].sort((a, z) => String(a.commentsClose || "9999").localeCompare(String(z.commentsClose || "9999"))).map((d) => { const days = d.commentsClose ? Math.ceil((new Date(`${d.commentsClose}T00:00:00Z`) - Date.now()) / 86400000) : null; const chip = days !== null && days >= 0 ? ` <span class="tag tag-amber">Open for comment — closes in ${days}d (${esc(d.commentsClose)})</span>` : ""; return `<li>${safeHttpUrl(d.url)
      ? `<a href="${esc(safeHttpUrl(d.url))}" target="_blank" rel="noopener">${esc(d.title)}</a>`
      : esc(d.title)} <span class="meta">${esc(d.date)}${d.agency ? ` · ${esc(d.agency)}` : ""}</span>${chip}</li>`; }).join("")}</ul>
    <p class="meta">Latest Federal Register documents matching the keyword “${esc(reg.term)}” (cached up to 6h). Keyword matches may be unrelated to this company — read before inferring anything. Not Critic-verified.</p>`;
  card.hidden = false;
}

// ---- 8. Unused-evidence meter ----
function el3UnusedHtml(claims, facts) {
  if (!facts.length)
    return `<h4>Unused-evidence meter</h4><p class="meta">Scout facts are not accessible for this briefing (cache restore or partial data), so evidence usage is not estimated.</p>`;
  const cited = new Set();
  claims.forEach((c) => elMatchedFacts(c, facts).forEach((f) => cited.add(f)));
  const unused = facts.filter((f) => !cited.has(f));
  const pct = Math.round(cited.size / facts.length * 100);
  const byMetric = {};
  unused.forEach((f) => { const k = typeof prettyMetric !== "undefined" ? prettyMetric(f.metric || "fact") : (f.metric || "fact"); byMetric[k] = (byMetric[k] || 0) + 1; });
  const names = Object.entries(byMetric).sort((a, z) => z[1] - a[1]);
  return `<h4>Unused-evidence meter</h4>
    <p><strong>${cited.size} of ${facts.length} Scout facts (${pct}%)</strong> are cited by a published claim.</p>
    <div class="el3-meter" role="img" aria-label="${pct}% of Scout facts cited by published claims"><span style="width:${pct}%"></span></div>
    ${unused.length ? `<details class="el3-unused"><summary>${unused.length} fact(s) no published claim cites — metric names</summary>
      <ul class="flag-list">${names.slice(0, 20).map(([m, n]) => `<li>${esc(m)} <span class="meta">×${n}</span></li>`).join("")}</ul>
      ${names.length > 20 ? `<p class="meta">…and ${names.length - 20} more metric(s).</p>` : ""}</details>` : ""}
    <p class="meta">Deterministic match (fact IDs in derivations, else single-metric period match). “Not cited by a claim” does not mean unused — facts also feed charts and KPIs — and a period-matched citation is weaker than an ID match.</p>`;
}

// ---- Inject (mirrors el2InjectNovel's hook + guards) ----
function el3Inject(b) {
  const host = $("sec-el3");
  if (!host || !b || sampleActive || b.partial
      || (typeof partialBriefingActive !== "undefined" && partialBriefingActive)) { el3HideAll(); return; }
  const gen = ++el3Gen;
  const ticker = String(b.ticker || "").toUpperCase();
  const claims = elClaims(b), parsed = claims.map((c) => parseClaim(c));
  const facts = Array.isArray(renderFacts) ? renderFacts : [];
  const revClaim = parsed.find((p) => /revenue.*(growth|yoy)/i.test(p.metric) && p.valueNum !== null)
    || parsed.find((p) => /revenue/i.test(p.metric) && p.kind === "growth" && p.valueNum !== null) || null;
  host.innerHTML = `<h3>Context &amp; checks</h3>
    <div id="el3-macro" class="el3-macro" hidden></div>
    <div class="novel-grid">
      <section class="novel-card" id="el3-card-real"><h4>Real (inflation-adjusted) growth</h4><p class="meta">Loading CPI context…</p></section>
      <section class="novel-card" id="el3-card-rounding">${el3RoundingHtml(claims, parsed, facts)}</section>
      <section class="novel-card" id="el3-card-unused">${el3UnusedHtml(claims, facts)}</section>
      <section class="novel-card" id="el3-card-fx" hidden></section>
      <section class="novel-card" id="el3-card-reg" hidden></section>
      <section class="novel-card" id="el3-card-finra"><h4>Short-sale volume (FINRA)</h4>
        <p class="meta">Daily short-sale <em>flow</em> from FINRA Reg SHO — not short interest, and it includes market-maker hedging. Fetched only if you press the button (one public file, ~whole market).</p>
        <button type="button" class="btn-secondary" id="el3-finra-btn">Check ${esc(ticker)} short-sale volume</button>
        <div id="el3-finra-out" role="status" aria-live="polite"></div></section>
    </div>
    <p class="meta">External context above is labelled with source and as-of date and is never Critic-verified; verified claims remain the only filing-traced figures.</p>
    <details class="el3-ledger"><summary>Context provenance — every external number on this page</summary>
    <ul class="flag-list">
      <li>Macro strip + real growth — BLS CUUR0000SA0 / LNS14000000 + Treasury FiscalData avg_interest_rates; cached ≤12h on this device.</li>
      <li>FX + converter — ECB reference rates via Frankfurter; cached ≤12h.</li>
      <li>Regulatory radar — Federal Register keyword search; cached ≤6h; keyword matches may be unrelated.</li>
      <li>Short-sale volume — FINRA Reg SHO daily file, fetched only on button press; flow, not short interest.</li>
    </ul><p class="meta">External entries are excluded from the Trust Receipt grades. Source health: <a href="methodology#source-health">Methodology</a>.</p></details>`;
  host.hidden = false;
  try { el3PeriodStrip(parsed, claims); } catch {}
  try { el3Freshness(b, parsed, facts, gen, ticker, 0); } catch {}
  el3MacroData().then((macro) => el3RenderMacro(macro, gen, ticker, revClaim, b)).catch(() => el3RenderMacro(null, gen, ticker, revClaim, b));
  el3FxData().then((fx) => el3RenderFx(fx, gen, ticker)).catch(() => {});
  // Regulatory radar is lazy: fetch only when its card nears view.
  const regCard = $("el3-card-reg");
  let regStarted = false;
  const startReg = async () => {
    if (regStarted || !el3Alive(gen, ticker)) return;
    regStarted = true;
    let name = b.company_name || b.company || "";
    if (!name && typeof loadDirectory === "function") {
      try {
        const dir = await loadDirectory();
        const hit = (dir || []).find((c) => String(c.ticker || "").toUpperCase() === ticker);
        if (hit) name = hit.name || "";
      } catch {}
    }
    el3RegData(ticker, name).then((reg) => el3RenderReg(reg, gen, ticker)).catch(() => {});
  };
  if (regCard && typeof IntersectionObserver !== "undefined") {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { io.disconnect(); startReg(); }
    }, { rootMargin: "200px" });
    io.observe(regCard);
    // Hidden cards never intersect; reveal a placeholder shell so the
    // observer can fire, then hide again if the fetch comes back empty.
    regCard.innerHTML = `<h4>Regulatory radar</h4><p class="meta">Checking the Federal Register…</p>`;
    regCard.hidden = false;
    setTimeout(() => { if (!regStarted) { io.disconnect(); startReg(); } }, 6000);
  } else startReg();
  const finraBtn = $("el3-finra-btn");
  if (finraBtn) finraBtn.addEventListener("click", async () => {
    const out = $("el3-finra-out"); if (!out) return;
    finraBtn.disabled = true; out.innerHTML = `<p class="meta">Fetching latest FINRA Reg SHO file…</p>`;
    for (let back = 1; back <= 5; back++) {
      const iso = new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
      const file = iso.replace(/-/g, "");
      try {
        const resp = await fetch(`https://cdn.finra.org/equity/regsho/daily/CNMSshvol${file}.txt`);
        if (!resp.ok) continue;
        const txt = await resp.text();
        let row = null;
        for (const line of txt.split(/\r?\n/)) { const p = line.split("|"); if (p[1] === ticker) { row = { short: Number(p[2]), total: Number(p[4]) }; break; } }
        if (!el3Alive(gen, ticker)) return;
        out.innerHTML = row && row.total > 0
          ? `<p><strong>${esc(ticker)} ${(row.short / row.total * 100).toFixed(1)}% short volume</strong> <span class="meta">${row.short.toLocaleString("en-CA")} short of ${row.total.toLocaleString("en-CA")} shares, ${iso} · FINRA Reg SHO CNMSshvol${file}.txt. Flow, not short interest — includes market-maker hedging; not Critic-verified.</span></p>`
          : `<p class="meta">${esc(ticker)} was not in the ${iso} FINRA file — shown as absent, never 0%.</p>`;
        finraBtn.disabled = false; return;
      } catch {}
    }
    if (el3Alive(gen, ticker)) out.innerHTML = `<p class="meta">FINRA file unreachable right now — nothing estimated.</p>`;
    finraBtn.disabled = false;
  });
}
try { const _rn3 = renderNovel; renderNovel = function (b) { _rn3(b); try { el3Inject(b); } catch {} }; } catch {}
try { const _r3 = render; render = function (b) { el3HideAll(); return _r3(b); }; } catch {}
try {
  const _os3 = openSampleBriefing;
  openSampleBriefing = function (...a) { const r = _os3(...a); el3HideAll(); return r; };
} catch {}

// ---- 9. Keyboard triage: p pin / c copy / x X-Ray on the
// j/k-focused claim. Capture phase so a pending "g" sequence
// (g then c = calendar) is never stolen; guards mirror j/k. ----
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const key = String(e.key || "").toLowerCase();
  if (key !== "p" && key !== "c" && key !== "x") return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement && document.activeElement.tagName || "")) return;
  if (document.activeElement && document.activeElement.isContentEditable) return;
  if (typeof popoverOpen === "function" && popoverOpen()) return;
  const dlg = $("shortcuts-dialog");
  if (dlg && dlg.open) return;
  if (sampleActive || (typeof partialBriefingActive !== "undefined" && partialBriefingActive)) return;
  if (window.__elGKeyAt && Date.now() - window.__elGKeyAt < 900) return; // g-sequence owns this key
  const btn = document.activeElement;
  if (!btn || !btn.classList || !btn.classList.contains("claim-open")) return;
  const row = btn.closest("#b-table tbody tr[data-idx]");
  if (!row) return;
  const sec = $("sec-claims");
  if (!document.body.classList.contains("focus-mode") || !sec || sec.hidden || sec.offsetParent === null) return;
  e.preventDefault(); e.stopPropagation();
  const idx = row.dataset.idx;
  const status = $("briefing-copy-status");
  if (key === "x") { btn.click(); return; }
  if (key === "c") {
    const copyBtn = row.querySelector(".claim-copy");
    if (copyBtn) { copyBtn.click(); if (status) status.textContent = "Claim and derivation copied."; }
    return;
  }
  const pinBtn = row.querySelector(".claim-pin");
  if (pinBtn) {
    const wasPinned = pinBtn.getAttribute("aria-pressed") === "true";
    pinBtn.click(); // reuses the table's pin handler + storage
    const again = document.querySelector(`#b-table .claim-open[data-open-idx="${idx}"]`);
    if (again) again.focus({ preventScroll: true });
    if (status) status.textContent = wasPinned ? "Claim unpinned." : "Claim pinned.";
  }
}, true);

// ---- IA split round: CSP-ready bindings + mid-run nav guard ----
(function el4Bindings() {
  const form = $("search-form");
  if (form) form.addEventListener("submit", (e) => e.preventDefault());
  const printBtn = $("action-print");
  if (printBtn) printBtn.addEventListener("click", () => window.print());
  document.querySelectorAll(".top-nav a[href]").forEach((a) => {
    a.addEventListener("click", (e) => {
      if (typeof running !== "undefined" && running) {
        e.preventDefault();
        setText($("focus-status"), `${currentTicker || "A briefing"} is still running — navigation opens when the run finishes or you cancel it.`);
      }
    });
  });
})();

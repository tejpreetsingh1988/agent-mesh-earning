// Saved-briefing library + launcher packs, extracted verbatim from
// app.js: recent-briefings strip (lines 6898-7007) and launcher
// packs — pre-earnings pack, watchlist board, cross-briefing claim
// search, reader layouts, speech helpers (lines 9441-9665).
// Loaded with defer BEFORE app.js; immediate boots deferred to
// DOMContentLoaded (see elBoot). The watchlist core (readWatchlist/
// isWatched/renderWatchlist + its render monkey-patch, app.js
// ~7451) stays in app.js: patch ordering vs the other render
// wrappers is load-bearing. Runtime deps are resolved at call time.
// Boots that ran immediately mid-app.js now wait for DOMContentLoaded:
// this file loads (defer) BEFORE app.js, whose top-level consts ($, esc)
// and function declarations the boot code uses. Deferred scripts all run
// before DOMContentLoaded, so by then every definition exists; the only
// delta is the boot fires at DOMContentLoaded instead of during the
// defer phase (milliseconds, same paint).
function elBoot(fn) {
  if (document.readyState === "complete") fn();
  else document.addEventListener("DOMContentLoaded", fn, { once: true });
}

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
elBoot(function libraryRecentBoot() {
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
});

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
elBoot(function libraryLauncherBoot() {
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
});

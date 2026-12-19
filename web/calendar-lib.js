// Earnings calendar (month grid + week/agenda), extracted verbatim
// from app.js lines 5996-6602. Loaded with defer BEFORE app.js:
// function declarations + top-level lets become globals app.js
// reads at runtime (calCache/calFilter/paintCalendar); the one
// immediate boot is deferred to DOMContentLoaded (see elBoot).
// Runtime deps from app.js: $, esc, ORCHESTRATOR_URL, elFetchTimeout,
// loadDirectory/directoryFailed, logoImg, observeReveal, show,
// getBriefing, readWatchlist/isWatched/renderWatchlist.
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
    + `<span class="cal-count" role="status" aria-live="polite">${shown} of ${total} reporting in the 168-company directory</span>`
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
elBoot(function lazyCalendarBoot() {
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
});

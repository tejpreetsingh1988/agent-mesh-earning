// Externalized verbatim from companies/index.html inline script (CSP: script-src
// without 'unsafe-inline'). Loaded with defer; original ran at
// end of body after the elements it wires.
const COMPANIES = [{"ticker": "AAPL", "name": "Apple Inc."}, {"ticker": "MSFT", "name": "Microsoft Corporation"}, {"ticker": "NVDA", "name": "NVIDIA Corporation"}, {"ticker": "GOOGL", "name": "Alphabet Inc."}, {"ticker": "AMZN", "name": "Amazon.com, Inc."}, {"ticker": "META", "name": "Meta Platforms, Inc."}, {"ticker": "AVGO", "name": "Broadcom Inc."}, {"ticker": "TSLA", "name": "Tesla, Inc."}, {"ticker": "JPM", "name": "JPMorgan Chase & Co."}, {"ticker": "V", "name": "Visa Inc."}, {"ticker": "MA", "name": "Mastercard Incorporated"}, {"ticker": "NFLX", "name": "Netflix, Inc."}, {"ticker": "AMD", "name": "Advanced Micro Devices, Inc."}, {"ticker": "INTC", "name": "Intel Corporation"}, {"ticker": "CRM", "name": "Salesforce, Inc."}, {"ticker": "COST", "name": "Costco Wholesale Corporation"}, {"ticker": "LLY", "name": "Eli Lilly and Company"}, {"ticker": "WMT", "name": "Walmart Inc."}, {"ticker": "JNJ", "name": "Johnson & Johnson"}, {"ticker": "UNH", "name": "UnitedHealth Group Incorporated"}, {"ticker": "HD", "name": "The Home Depot, Inc."}, {"ticker": "PG", "name": "The Procter & Gamble Company"}, {"ticker": "BAC", "name": "Bank of America Corporation"}, {"ticker": "XOM", "name": "Exxon Mobil Corporation"}, {"ticker": "CVX", "name": "Chevron Corporation"}, {"ticker": "ABBV", "name": "AbbVie Inc."}, {"ticker": "KO", "name": "The Coca-Cola Company"}, {"ticker": "PEP", "name": "PepsiCo, Inc."}, {"ticker": "MRK", "name": "Merck & Co., Inc."}, {"ticker": "TMO", "name": "Thermo Fisher Scientific Inc."}, {"ticker": "CSCO", "name": "Cisco Systems, Inc."}, {"ticker": "ACN", "name": "Accenture plc"}, {"ticker": "ADBE", "name": "Adobe Inc."}, {"ticker": "QCOM", "name": "QUALCOMM Incorporated"}, {"ticker": "TXN", "name": "Texas Instruments Incorporated"}, {"ticker": "HON", "name": "Honeywell International Inc."}, {"ticker": "AMGN", "name": "Amgen Inc."}, {"ticker": "ISRG", "name": "Intuitive Surgical, Inc."}, {"ticker": "MDLZ", "name": "Mondelez International, Inc."}, {"ticker": "AMAT", "name": "Applied Materials, Inc."}, {"ticker": "PANW", "name": "Palo Alto Networks, Inc."}, {"ticker": "LRCX", "name": "Lam Research Corporation"}, {"ticker": "MU", "name": "Micron Technology, Inc."}, {"ticker": "KLAC", "name": "KLA Corporation"}, {"ticker": "SNPS", "name": "Synopsys, Inc."}, {"ticker": "CDNS", "name": "Cadence Design Systems, Inc."}, {"ticker": "MELI", "name": "MercadoLibre, Inc."}, {"ticker": "HOOD", "name": "Robinhood Markets, Inc."}, {"ticker": "PLTR", "name": "Palantir Technologies Inc."}, {"ticker": "COIN", "name": "Coinbase Global, Inc."}, {"ticker": "UBER", "name": "Uber Technologies, Inc."}, {"ticker": "ABNB", "name": "Airbnb, Inc."}, {"ticker": "SPOT", "name": "Spotify Technology S.A."}, {"ticker": "GS", "name": "The Goldman Sachs Group, Inc."}, {"ticker": "MS", "name": "Morgan Stanley"}, {"ticker": "WFC", "name": "Wells Fargo & Company"}, {"ticker": "DIS", "name": "The Walt Disney Company"}, {"ticker": "NKE", "name": "NIKE, Inc."}, {"ticker": "MCD", "name": "McDonald's Corporation"}, {"ticker": "SBUX", "name": "Starbucks Corporation"}, {"ticker": "CAT", "name": "Caterpillar Inc."}, {"ticker": "ORCL", "name": "Oracle Corporation"}, {"ticker": "NOW", "name": "ServiceNow, Inc."}, {"ticker": "INTU", "name": "Intuit Inc."}, {"ticker": "GE", "name": "GE Aerospace"}, {"ticker": "BA", "name": "The Boeing Company"}, {"ticker": "RTX", "name": "RTX Corporation"}, {"ticker": "LMT", "name": "Lockheed Martin Corporation"}, {"ticker": "GD", "name": "General Dynamics Corporation"}, {"ticker": "NOC", "name": "Northrop Grumman Corporation"}, {"ticker": "DE", "name": "Deere & Company"}, {"ticker": "LOW", "name": "Lowe's Companies, Inc."}, {"ticker": "TGT", "name": "Target Corporation"}, {"ticker": "F", "name": "Ford Motor Company"}, {"ticker": "GM", "name": "General Motors Company"}, {"ticker": "AXP", "name": "American Express Company"}, {"ticker": "SCHW", "name": "The Charles Schwab Corporation"}, {"ticker": "BLK", "name": "BlackRock, Inc."}, {"ticker": "SPGI", "name": "S&P Global Inc."}, {"ticker": "MCO", "name": "Moody's Corporation"}, {"ticker": "CME", "name": "CME Group Inc."}, {"ticker": "ICE", "name": "Intercontinental Exchange, Inc."}, {"ticker": "COF", "name": "Capital One Financial Corporation"}, {"ticker": "USB", "name": "U.S. Bancorp"}, {"ticker": "PNC", "name": "The PNC Financial Services Group, Inc."}, {"ticker": "BK", "name": "The Bank of New York Mellon Corporation"}, {"ticker": "SYK", "name": "Stryker Corporation"}, {"ticker": "ZTS", "name": "Zoetis Inc."}, {"ticker": "GILD", "name": "Gilead Sciences, Inc."}, {"ticker": "REGN", "name": "Regeneron Pharmaceuticals, Inc."}, {"ticker": "VRTX", "name": "Vertex Pharmaceuticals Incorporated"}, {"ticker": "PFE", "name": "Pfizer Inc."}, {"ticker": "BMY", "name": "Bristol Myers Squibb Company"}, {"ticker": "ABT", "name": "Abbott Laboratories"}, {"ticker": "DHR", "name": "Danaher Corporation"}, {"ticker": "UNP", "name": "Union Pacific Corporation"}, {"ticker": "DASH", "name": "DoorDash, Inc."}, {"ticker": "CRWD", "name": "CrowdStrike Holdings, Inc."}, {"ticker": "SNOW", "name": "Snowflake Inc."}, {"ticker": "NET", "name": "Cloudflare, Inc."}, {"ticker": "DDOG", "name": "Datadog, Inc."}, {"ticker": "RBLX", "name": "Roblox Corporation"}, {"ticker": "MAR", "name": "Marriott International, Inc."}, {"ticker": "HLT", "name": "Hilton Worldwide Holdings Inc."}, {"ticker": "CMG", "name": "Chipotle Mexican Grill, Inc."}, {"ticker": "KR", "name": "The Kroger Co."}, {"ticker": "NEE", "name": "NextEra Energy, Inc."}, {"ticker": "SO", "name": "The Southern Company"}, {"ticker": "DUK", "name": "Duke Energy Corporation"}, {"ticker": "APP", "name": "AppLovin Corporation"}, {"ticker": "BROS", "name": "Dutch Bros Inc."}, {"ticker": "RDDT", "name": "Reddit, Inc."}, {"ticker": "SOFI", "name": "SoFi Technologies, Inc."}, {"ticker": "DKNG", "name": "DraftKings Inc."}, {"ticker": "AFRM", "name": "Affirm Holdings, Inc."}, {"ticker": "CVNA", "name": "Carvana Co."}, {"ticker": "DUOL", "name": "Duolingo, Inc."}, {"ticker": "TOST", "name": "Toast, Inc."}, {"ticker": "XYZ", "name": "Block, Inc."}, {"ticker": "PYPL", "name": "PayPal Holdings, Inc."}, {"ticker": "WING", "name": "Wingstop Inc."}, {"ticker": "SHAK", "name": "Shake Shack Inc."}, {"ticker": "CAVA", "name": "CAVA Group, Inc."}, {"ticker": "SG", "name": "Sweetgreen, Inc."}, {"ticker": "ELF", "name": "e.l.f. Beauty, Inc."}, {"ticker": "CROX", "name": "Crocs, Inc."}, {"ticker": "DECK", "name": "Deckers Outdoor Corporation"}, {"ticker": "AXON", "name": "Axon Enterprise, Inc."}, {"ticker": "APH", "name": "Amphenol Corporation"}, {"ticker": "HIMS", "name": "Hims & Hers Health, Inc."}, {"ticker": "UPST", "name": "Upstart Holdings, Inc."}, {"ticker": "U", "name": "Unity Software Inc."}, {"ticker": "FICO", "name": "Fair Isaac Corporation"}, {"ticker": "MSCI", "name": "MSCI Inc."}, {"ticker": "FTNT", "name": "Fortinet, Inc."}, {"ticker": "ROKU", "name": "Roku, Inc."}, {"ticker": "LYFT", "name": "Lyft, Inc."}, {"ticker": "RIVN", "name": "Rivian Automotive, Inc."}, {"ticker": "DOCU", "name": "DocuSign, Inc."}, {"ticker": "ZM", "name": "Zoom Communications, Inc."}, {"ticker": "DAL", "name": "Delta Air Lines, Inc."}, {"ticker": "UAL", "name": "United Airlines Holdings, Inc."}, {"ticker": "LUV", "name": "Southwest Airlines Co."}, {"ticker": "H", "name": "Hyatt Hotels Corporation"}, {"ticker": "KDP", "name": "Keurig Dr Pepper Inc."}, {"ticker": "HSY", "name": "The Hershey Company"}, {"ticker": "CL", "name": "Colgate-Palmolive Company"}, {"ticker": "KMB", "name": "Kimberly-Clark Corporation"}, {"ticker": "SYY", "name": "Sysco Corporation"}, {"ticker": "VEEV", "name": "Veeva Systems Inc."}, {"ticker": "HUBS", "name": "HubSpot, Inc."}, {"ticker": "TYL", "name": "Tyler Technologies, Inc."}, {"ticker": "CEG", "name": "Constellation Energy Corporation"}, {"ticker": "VST", "name": "Vistra Corporation"}, {"ticker": "AAL", "name": "American Airlines Group Inc."}, {"ticker": "GIS", "name": "General Mills, Inc."}, {"ticker": "APO", "name": "Apollo Global Management, Inc."}, {"ticker": "BX", "name": "Blackstone Inc."}, {"ticker": "KKR", "name": "KKR & Co. Inc."}, {"ticker": "ARES", "name": "Ares Management Corporation"}, {"ticker": "SIRI", "name": "Sirius XM Holdings Inc."}, {"ticker": "LCID", "name": "Lucid Group, Inc."}, {"ticker": "SNAP", "name": "Snap Inc."}, {"ticker": "SEZL", "name": "Sezzle Inc."}, {"ticker": "CRDO", "name": "Credo Technology Group Holding Ltd"}, {"ticker": "IREN", "name": "IREN Ltd"}, {"ticker": "MO", "name": "Altria Group, Inc."}, {"ticker": "CRWV", "name": "CoreWeave, Inc."}, {"ticker": "NBIS", "name": "Nebius Group N.V."}];
function esc(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
let sortMode = "mcap";
let watchOnly = false;
let _marksCache = null;
window.addEventListener("storage", () => { _marksCache = null; });
function localMarks() {
  if (_marksCache) return _marksCache;
  const watched = new Set(), saved = new Set();
  try { const v = JSON.parse(localStorage.getItem("el:watchlist") || "[]"); if (Array.isArray(v)) v.forEach((t) => { if (typeof t === "string") watched.add(t); }); } catch {}
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith("ame_briefing_")) saved.add(k.slice("ame_briefing_".length).split("_")[0]); } } catch {}
  _marksCache = { watched, saved };
  return _marksCache;
}
let letterFilter = "";
const _params = new URLSearchParams(location.search);
if (_params.get("sort") === "alpha" || _params.get("sort") === "mcap") sortMode = _params.get("sort");
if (/^[A-Z]$/.test(_params.get("letter") || "")) letterFilter = _params.get("letter");
if (_params.get("watch") === "1") watchOnly = true;
const listEl = document.getElementById("dir-list");
const countEl = document.getElementById("dir-count");
const emptyEl = document.getElementById("dir-empty");
const filterEl = document.getElementById("dir-filter");
if (_params.get("q")) filterEl.value = _params.get("q");
function syncSortBtns() {
  document.querySelectorAll(".dir-sort-btn").forEach((b) => { const on = b.dataset.sort === sortMode; b.classList.toggle("is-active", on); b.setAttribute("aria-pressed", String(on)); });
}
let _pushNext = false;
function syncUrl() {
  const p = new URLSearchParams();
  const q = (filterEl.value || "").trim();
  if (q) p.set("q", q);
  if (sortMode !== "mcap") p.set("sort", sortMode);
  if (letterFilter) p.set("letter", letterFilter);
  if (watchOnly) p.set("watch", "1");
  const qs = p.toString();
  try { (_pushNext ? history.pushState : history.replaceState).call(history, null, "", location.pathname + (qs ? "?" + qs : "")); } catch {}
  _pushNext = false;
}
window.addEventListener("popstate", () => {
  const p = new URLSearchParams(location.search);
  sortMode = (p.get("sort") === "alpha" || p.get("sort") === "mcap") ? p.get("sort") : "mcap";
  letterFilter = /^[A-Z]$/.test(p.get("letter") || "") ? p.get("letter") : "";
  watchOnly = p.get("watch") === "1";
  filterEl.value = p.get("q") || "";
  syncSortBtns(); syncLetterBtns(); syncWatchBtn(); render();
});
syncSortBtns();

function render() {
  const q = (filterEl.value || "").trim().toLowerCase();
  const marks = localMarks();
  let rows = COMPANIES.filter((c) => (!q || c.name.toLowerCase().includes(q) || c.ticker.toLowerCase().includes(q)) && (!letterFilter || c.name.toUpperCase().startsWith(letterFilter)) && (!watchOnly || marks.watched.has(c.ticker)));
  if (sortMode === "alpha") rows = rows.slice().sort((a, b) => a.name.localeCompare(b.name));
  countEl.textContent = rows.length + (rows.length === 1 ? " company" : " companies");
  emptyEl.hidden = rows.length > 0;
  if (!rows.length) {
    const parts = [];
    if (q) parts.push('search \u201c' + (filterEl.value || "").trim() + '\u201d');
    if (letterFilter) parts.push("names starting with " + letterFilter);
    if (watchOnly) parts.push("watchlist only");
    const t = document.getElementById("dir-empty-text");
    if (t) t.textContent = "No companies match " + (parts.length ? parts.join(" + ") : "the current filters") + ". Try a different name or ticker, or clear the filters.";
  }
  document.getElementById("dir-clear").hidden = !(q || letterFilter || watchOnly);
  syncUrl();
  listEl.innerHTML = rows.map((c) =>
    `<li><a class="dir-card${marks.saved.has(c.ticker) ? " is-saved" : ""}${marks.watched.has(c.ticker) ? " is-watched" : ""}" style="--mono-h:${[...c.ticker].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7)}" href="${encodeURIComponent(c.ticker)}">` +
    `<span class="logo-initials logo-dir" aria-hidden="true">${esc(c.ticker.slice(0, 2))}</span>` +
    `<span class="dir-card-meta"><span class="dir-card-ticker">${esc(c.ticker)}</span><span class="dir-card-name" title="${esc(c.name)} (${esc(c.ticker)})">${esc(c.name)}</span>` +
    ((marks.watched.has(c.ticker) || marks.saved.has(c.ticker)) ? `<span class="dir-badges">${marks.watched.has(c.ticker) ? '<span class="tag tag-amber" title="On your watchlist">★ Watchlist</span>' : ""}${marks.saved.has(c.ticker) ? '<span class="tag tag-green" title="You have a saved briefing for this company">Saved</span>' : ""}</span>` : "") +
    `</span>` +
    `</a></li>`
  ).join("");
}
let _filterTimer = null;
filterEl.addEventListener("input", () => { clearTimeout(_filterTimer); _filterTimer = setTimeout(render, 80); });
function clearAllFilters() { filterEl.value = ""; letterFilter = ""; watchOnly = false; syncWatchBtn(); syncLetterBtns(); render(); filterEl.focus(); }
document.getElementById("dir-clear").addEventListener("click", clearAllFilters);
const _emptyClear = document.getElementById("dir-empty-clear");
if (_emptyClear) _emptyClear.addEventListener("click", clearAllFilters);
function syncWatchBtn() { const b = document.getElementById("dir-watch-only"); b.classList.toggle("is-active", watchOnly); b.setAttribute("aria-pressed", String(watchOnly)); }
document.getElementById("dir-watch-only").addEventListener("click", () => { watchOnly = !watchOnly; _pushNext = true; syncWatchBtn(); render(); });
document.querySelectorAll(".dir-sort-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    sortMode = btn.dataset.sort;
    document.querySelectorAll(".dir-sort-btn").forEach((b) => { b.classList.toggle("is-active", b === btn); b.setAttribute("aria-pressed", String(b === btn)); });
    _pushNext = true;
    render();
  });
});


function syncLetterBtns() {
  document.querySelectorAll(".dir-letter-btn").forEach((b) => {
    const on = (b.dataset.letter || "") === letterFilter;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-pressed", String(on));
  });
}
document.querySelectorAll(".dir-letter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    const letter = btn.dataset.letter || "";
    letterFilter = (letter && letterFilter === letter) ? "" : letter;
    if (letterFilter) { sortMode = "alpha"; syncSortBtns(); }
    syncLetterBtns();
    _pushNext = true;
    render();
    btn.focus({ preventScroll: true });
  });
});
syncLetterBtns();
syncWatchBtn();
render();

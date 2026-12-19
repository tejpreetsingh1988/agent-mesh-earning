// Shared company-page script, externalized from the 169 identical
// inline copies (only the baked ticker differed; now read from the
// URL path, same derivation as the 404 helper). The inline
// onsubmit="return false" is replaced by a submit listener below.
(function () {
  var T = decodeURIComponent((location.pathname.split("/").filter(Boolean).pop() || "")).toUpperCase().replace(/\.HTML$/, "");
  function readWatch() {
    try { var v = JSON.parse(localStorage.getItem("el:watchlist") || "[]"); return Array.isArray(v) ? v.filter(function (t) { return /^[A-Z.\-]{1,12}$/.test(t); }) : []; }
    catch (e) { return []; }
  }
  var watchBtn = document.getElementById("company-watch");
  function syncWatch() {
    if (!watchBtn) return;
    var on = readWatch().indexOf(T) !== -1;
    watchBtn.textContent = on ? "★ Watching" : "☆ Watch";
    watchBtn.setAttribute("aria-pressed", String(on));
    watchBtn.setAttribute("aria-label", on ? "Remove " + T + " from watchlist" : "Add " + T + " to watchlist");
  }
  if (watchBtn) watchBtn.addEventListener("click", function () {
    var list = readWatch();
    list = list.indexOf(T) !== -1 ? list.filter(function (x) { return x !== T; }) : list.concat([T]).slice(-50);
    try { localStorage.setItem("el:watchlist", JSON.stringify(list)); } catch (e) {}
    syncWatch();
  var cmpForm = cmpInput && cmpInput.closest ? cmpInput.closest("form") : null;
  if (cmpForm) cmpForm.addEventListener("submit", function (e) { e.preventDefault(); });
  });
  syncWatch();
  var cmpBtn = document.getElementById("company-compare-btn");
  var cmpInput = document.getElementById("company-compare-input");
  var cmpStatus = document.getElementById("company-compare-status");
  var EL_TICKERS = ["AAL", "AAPL", "ABBV", "ABNB", "ABT", "ACN", "ADBE", "AFRM", "AMAT", "AMD", "AMGN", "AMZN", "APH", "APO", "APP", "ARES", "AVGO", "AXON", "AXP", "BA", "BAC", "BK", "BLK", "BMY", "BROS", "BX", "CAT", "CAVA", "CDNS", "CEG", "CL", "CME", "CMG", "COF", "COIN", "COST", "CRDO", "CRM", "CROX", "CRWD", "CRWV", "CSCO", "CVNA", "CVX", "DAL", "DASH", "DDOG", "DE", "DECK", "DHR", "DIS", "DKNG", "DOCU", "DUK", "DUOL", "ELF", "F", "FICO", "FTNT", "GD", "GE", "GILD", "GIS", "GM", "GOOGL", "GS", "H", "HD", "HIMS", "HLT", "HON", "HOOD", "HSY", "HUBS", "ICE", "INTC", "INTU", "IREN", "ISRG", "JNJ", "JPM", "KDP", "KKR", "KLAC", "KMB", "KO", "KR", "LCID", "LLY", "LMT", "LOW", "LRCX", "LUV", "LYFT", "MA", "MAR", "MCD", "MCO", "MDLZ", "MELI", "META", "MO", "MRK", "MS", "MSCI", "MSFT", "MU", "NBIS", "NEE", "NET", "NFLX", "NKE", "NOC", "NOW", "NVDA", "ORCL", "PANW", "PEP", "PFE", "PG", "PLTR", "PNC", "PYPL", "QCOM", "RBLX", "RDDT", "REGN", "RIVN", "ROKU", "RTX", "SBUX", "SCHW", "SEZL", "SG", "SHAK", "SIRI", "SNAP", "SNOW", "SNPS", "SO", "SOFI", "SPGI", "SPOT", "SYK", "SYY", "TGT", "TMO", "TOST", "TSLA", "TXN", "TYL", "U", "UAL", "UBER", "UNH", "UNP", "UPST", "USB", "V", "VEEV", "VRTX", "VST", "WFC", "WING", "WMT", "XOM", "XYZ", "ZM", "ZTS"];
  try { var dl = document.createElement('datalist'); dl.id = 'el-ticker-list'; dl.innerHTML = EL_TICKERS.map(function(x){return '<option value="'+x+'">';}).join(''); document.body.appendChild(dl); cmpInput.setAttribute('list','el-ticker-list'); } catch(e) {}
  function goCompare() {
    var v = (cmpInput.value || "").trim().toUpperCase();
    if (!/^[A-Z.\-]{1,12}$/.test(v)) { cmpStatus.textContent = "Enter a valid ticker (letters, dot or hyphen, up to 12 characters)."; cmpInput.setAttribute("aria-invalid", "true"); cmpInput.focus(); return; }
    if (v === T) { cmpStatus.textContent = "That is " + T + " itself — pick a different ticker to compare."; cmpInput.setAttribute("aria-invalid", "true"); cmpInput.focus(); return; }
    if (EL_TICKERS.indexOf(v) < 0) { cmpStatus.textContent = v + " isn't in the 169-company directory — try MSFT, AAPL or NVDA."; cmpInput.setAttribute("aria-invalid", "true"); cmpInput.focus(); return; }
    cmpInput.removeAttribute("aria-invalid");
    location.href = "../?ticker=" + encodeURIComponent(T) + "&compare=" + encodeURIComponent(v);
  }
  if (cmpBtn) cmpBtn.addEventListener("click", goCompare);
  if (cmpInput) cmpInput.addEventListener("input", function () { cmpInput.removeAttribute("aria-invalid"); });
  if (cmpInput) cmpInput.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); goCompare(); } });
  try {
    var prefix = "ame_briefing_" + T + "_", best = null;
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (!k || (k !== "ame_briefing_" + T && k.indexOf(prefix) !== 0)) continue;
      var entry = null;
      try { entry = JSON.parse(localStorage.getItem(k)); } catch (e2) {}
      var savedAt = entry && Number(entry.savedAt);
      if (!entry || !entry.briefing || !isFinite(savedAt)) continue;
      if (String(entry.briefing.ticker || "").toUpperCase() !== T) continue;
      if (!best || savedAt > best.savedAt) best = { entry: entry, savedAt: savedAt, key: k };
    }
    if (best) {
      var el = document.getElementById("company-saved");
      if (el) {
        var b = best.entry.briefing;
        var quarter = (typeof b.quarter_label === "string" && b.quarter_label) ? b.quarter_label
          : (best.key.indexOf(prefix) === 0 && best.key.slice(prefix.length) !== "LATEST"
              ? best.key.slice(prefix.length) : "latest quarter");
        var mins = Math.max(0, Math.round((Date.now() - best.savedAt) / 60000));
        var age = mins < 1 ? "just now" : mins < 60 ? mins + " min ago"
          : mins < 1440 ? Math.round(mins / 60) + " hr ago" : Math.round(mins / 1440) + " days ago";
        var peer = T === "MSFT" ? "AAPL" : "MSFT";
        el.textContent = "";
        var head = document.createElement("div"); head.className = "saved-briefing-head";
        var strong = document.createElement("strong");
        strong.textContent = "Saved briefing \u00b7 " + quarter;
        var meta = document.createElement("span"); meta.className = "saved-briefing-meta";
        meta.textContent = "saved " + age + " on this device";
        head.appendChild(strong); head.appendChild(meta); el.appendChild(head);
        if (typeof b.verdict === "string" && b.verdict.trim()) {
          var v = document.createElement("p"); v.className = "saved-briefing-verdict";
          var vt = b.verdict.trim();
          v.textContent = vt.length > 220 ? vt.slice(0, 217) + "\u2026" : vt;
          el.appendChild(v);
        }
        var actions = document.createElement("div"); actions.className = "saved-briefing-actions";
        var open = document.createElement("a");
        open.className = "btn-primary"; open.href = "../?ticker=" + encodeURIComponent(T);
        open.textContent = "Open saved " + T + " briefing";
        var cmp = document.createElement("a");
        cmp.className = "btn-secondary";
        cmp.href = "../?ticker=" + encodeURIComponent(T) + "&compare=" + encodeURIComponent(peer);
        cmp.textContent = "Compare with " + peer;
        actions.appendChild(open); actions.appendChild(cmp); el.appendChild(actions);
        el.hidden = false;
      }
    }
  } catch (e) {}
})();

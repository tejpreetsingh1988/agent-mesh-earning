// ---- Identity card + external context panels (el5) ----
// Join keys come from companies/enrichment.json (offline-generated,
// committed next to companies.json; schema per ticker: {ticker, name,
// cik, sic, sicDescription, exchange, isin, lei, wikidataQid,
// wikipediaTitle, githubOrg, fdaFirmNames[], sectorKeywords[],
// sources, asOf}). The file is lazy-loaded once; a missing file,
// missing ticker, or missing field hides that piece silently — nothing
// is guessed by name search at runtime.
// External panels (GLEIF / Wikipedia+pageviews / GitHub / openFDA /
// SEC submissions) are context only: source + as-of labelled, cached
// in localStorage, IntersectionObserver-gated, hidden on any failure,
// and never presented as Critic-verified or as company disclosure.
// Sample/partial briefings never render here (same guards as el3).
(function () {
  "use strict";
  var gen = 0;
  var enrichmentPromise = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function safeUrl(u) {
    try { var x = new URL(String(u || "")); return (x.protocol === "https:" || x.protocol === "http:") ? x.href : ""; }
    catch (e) { return ""; }
  }
  function alive(g, ticker) {
    return g === gen
      && !(typeof sampleActive !== "undefined" && sampleActive)
      && !(typeof partialBriefingActive !== "undefined" && partialBriefingActive)
      && typeof lastBriefing !== "undefined" && lastBriefing
      && String(lastBriefing.ticker || "").toUpperCase() === ticker;
  }
  function cacheGet(key, ttlMs) {
    try {
      var e = JSON.parse(localStorage.getItem(key) || "null");
      if (e && e.at && Date.now() - e.at < ttlMs) return e.data;
    } catch (err) {}
    return null;
  }
  function cacheSet(key, data) {
    try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), data: data })); } catch (err) {}
  }
  function fetchJson(url, ms) {
    var o = { headers: { "Accept": "application/json" } };
    try { if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) o.signal = AbortSignal.timeout(ms || 8000); } catch (err) {}
    return fetch(url, o).then(function (r) {
      if (!r.ok) { var e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
      return r.json();
    });
  }
  function cachedJson(key, ttlMs, url, ms) {
    var hit = cacheGet(key, ttlMs);
    if (hit) return Promise.resolve(hit);
    return fetchJson(url, ms).then(function (data) { cacheSet(key, data); return data; });
  }
  function isoDay(d) { return d.toISOString().slice(0, 10); }
  function fmtDay(iso) {
    var d = new Date(String(iso || "") + "T00:00:00Z");
    return isNaN(d) ? String(iso || "") : d.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
  }

  // Enrichment container tolerance: array of records, {companies:[...]},
  // {tickers:{...}}, or a bare {TICKER: {...}} map.
  function loadEnrichment() {
    if (!enrichmentPromise) {
      enrichmentPromise = fetchJson("companies/enrichment.json", 8000).then(function (data) {
        var map = {};
        var rows = Array.isArray(data) ? data
          : Array.isArray(data && data.companies) ? data.companies
          : (data && data.tickers && typeof data.tickers === "object") ? Object.values(data.tickers)
          : (data && typeof data === "object") ? Object.entries(data)
              .filter(function (kv) { return kv[1] && typeof kv[1] === "object"; })
              .map(function (kv) { return Object.assign({ ticker: kv[0] }, kv[1]); })
          : [];
        rows.forEach(function (r) {
          if (r && r.ticker) map[String(r.ticker).toUpperCase()] = r;
        });
        return map;
      }).catch(function () { return null; }); // missing file: hide silently
    }
    return enrichmentPromise;
  }

  function periodEnd(b) {
    // Prefer the latest fact period_end the briefing actually used;
    // fall back to the calendar quarter end of the quarter label.
    try {
      var facts = (typeof renderFacts !== "undefined" && Array.isArray(renderFacts)) ? renderFacts : [];
      var ends = facts.map(function (f) { return f && f.period_end; })
        .filter(function (p) { return /^\d{4}-\d{2}-\d{2}$/.test(p || ""); }).sort();
      if (ends.length) return { iso: ends[ends.length - 1], basis: "latest fact period end in this briefing" };
    } catch (err) {}
    var m = /^Q([1-4])\s+(\d{4})$/.exec(String((b && b.quarter_label) || ""));
    if (m) {
      var ends2 = ["03-31", "06-30", "09-30", "12-31"];
      return { iso: m[2] + "-" + ends2[Number(m[1]) - 1], basis: "calendar end of " + b.quarter_label + " (fiscal calendars differ)" };
    }
    return null;
  }

  function identityHtml(rec, ticker) {
    var rows = [];
    function row(label, valueHtml) { if (valueHtml) rows.push("<div><dt>" + esc(label) + "</dt><dd>" + valueHtml + "</dd></div>"); }
    row("Legal name", esc(rec.name || ""));
    row("Ticker", esc(ticker));
    row("Exchange", esc(rec.exchange || ""));
    if (rec.sic || rec.sicDescription) {
      row("Industry (SIC)", esc([rec.sicDescription, rec.sic ? "(" + rec.sic + ")" : ""].filter(Boolean).join(" ")));
    }
    if (/^\d+$/.test(String(rec.cik || ""))) {
      var cik10 = String(rec.cik).padStart(10, "0");
      row("CIK", '<a href="https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&amp;CIK=' + cik10
        + '&amp;type=&amp;dateb=&amp;owner=include&amp;count=10" target="_blank" rel="noopener">' + esc(String(rec.cik)) + "</a>");
    }
    if (/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(String(rec.isin || ""))) row("ISIN", esc(rec.isin));
    if (/^[A-Z0-9]{20}$/.test(String(rec.lei || ""))) {
      row("LEI", '<a href="https://search.gleif.org/#/record/' + esc(rec.lei) + '" target="_blank" rel="noopener">' + esc(rec.lei) + "</a>");
    }
    var kw = Array.isArray(rec.sectorKeywords) ? rec.sectorKeywords.filter(Boolean).slice(0, 8) : [];
    var meta = ["Source: companies/enrichment.json (offline join-key file)"
      + (rec.asOf ? ", as of " + rec.asOf : "")
      + (rec.sources ? " · " + (Array.isArray(rec.sources) ? rec.sources.join(", ") : rec.sources) : "")
      + ". Identity context only — not Critic-verified."];
    return '<section class="novel-card el5-identity"><h4>Company identity</h4>'
      + '<dl class="el5-dl">' + rows.join("") + "</dl>"
      + (kw.length ? '<p class="el5-kw">' + kw.map(function (k) { return '<span class="el3-chip">' + esc(k) + "</span>"; }).join(" ") + "</p>" : "")
      + '<p class="meta">' + esc(meta[0]) + "</p></section>";
  }

  // Each panel: {id, title, run(el) -> Promise<html|null>}; null hides.
  function panelShell(id, title) {
    return '<section class="novel-card el5-panel" id="' + id + '" hidden><h4>' + esc(title)
      + '</h4><p class="meta">Loading…</p></section>';
  }
  function gate(el, g, ticker, run) {
    if (!el) return;
    var started = false;
    function start() {
      if (started || !alive(g, ticker)) return;
      started = true;
      el.hidden = false;
      run().then(function (html) {
        if (!alive(g, ticker)) return;
        if (!html) { el.hidden = true; el.innerHTML = ""; return; }
        el.innerHTML = html;
      }).catch(function () { el.hidden = true; el.innerHTML = ""; });
    }
    if (typeof IntersectionObserver !== "undefined") {
      var io = new IntersectionObserver(function (es) {
        if (es.some(function (e) { return e.isIntersecting; })) { io.disconnect(); start(); }
      }, { rootMargin: "200px" });
      io.observe(el);
      // Hidden shells never intersect: reveal so the observer can fire
      // (same pattern as the el3 regulatory radar), hide again on empty.
      el.hidden = false;
      setTimeout(function () { if (!started) { io.disconnect(); start(); } }, 6000);
    } else start();
  }

  function gleifPanel(rec) {
    var lei = /^[A-Z0-9]{20}$/.test(String(rec.lei || "")) ? rec.lei : "";
    var isin = /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(String(rec.isin || "")) ? rec.isin : "";
    if (!lei && !isin) return null;
    var filter = lei ? "filter%5Blei%5D=" + encodeURIComponent(lei)
                     : "filter%5Bisin%5D=" + encodeURIComponent(isin);
    return function () {
      return cachedJson("el5:gleif:" + (lei || isin), 24 * 3600e3,
        "https://api.gleif.org/api/v1/lei-records?" + filter).then(function (data) {
        var r = data && data.data && data.data[0] && data.data[0].attributes;
        if (!r || !r.entity) return null;
        var ent = r.entity, reg = r.registration || {};
        var rows = [];
        function row(l, v) { if (v) rows.push("<div><dt>" + esc(l) + "</dt><dd>" + esc(v) + "</dd></div>"); }
        row("Legal name", ent.legalName && ent.legalName.name);
        row("Jurisdiction", ent.jurisdiction);
        row("Entity status", ent.status);
        row("LEI", r.lei);
        row("Registration status", reg.status);
        row("First registered", reg.initialRegistrationDate ? fmtDay(String(reg.initialRegistrationDate).slice(0, 10)) : "");
        row("Last updated", reg.lastUpdateDate ? fmtDay(String(reg.lastUpdateDate).slice(0, 10)) : "");
        var link = safeUrl("https://search.gleif.org/#/record/" + (r.lei || ""));
        return "<h4>Legal-entity passport (GLEIF)</h4>"
          + '<dl class="el5-dl">' + rows.join("") + "</dl>"
          + '<p class="meta">Source: GLEIF LEI records API (api.gleif.org), fetched '
          + fmtDay(isoDay(new Date())) + ", cached ≤24h on this device. "
          + (link ? '<a href="' + esc(link) + '" target="_blank" rel="noopener">GLEIF record</a>. ' : "")
          + "Not Critic-verified.</p>";
      });
    };
  }

  function wikiPanel(rec) {
    var title = String(rec.wikipediaTitle || "").trim();
    if (!title) return null;
    var slug = title.replace(/ /g, "_");
    return function () {
      var summary = cachedJson("el5:wiki:" + slug, 12 * 3600e3,
        "https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(slug));
      // Pageviews lag ~1-2 days: 60-day window ending 2 days ago,
      // last 30d vs prior 30d.
      var end = new Date(Date.now() - 2 * 86400e3);
      var start = new Date(end.getTime() - 59 * 86400e3);
      function pvDay(d) { return isoDay(d).replace(/-/g, "") + "00"; }
      var views = cachedJson("el5:pv:" + slug + ":" + isoDay(end), 12 * 3600e3,
        "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/all-agents/"
        + encodeURIComponent(slug) + "/daily/" + pvDay(start) + "/" + pvDay(end))
        .catch(function () { return null; });
      return Promise.all([summary, views]).then(function (pair) {
        var s = pair[0], v = pair[1];
        if (!s || !s.extract) return null;
        var pageUrl = safeUrl(s.content_urls && s.content_urls.desktop && s.content_urls.desktop.page)
          || "https://en.wikipedia.org/wiki/" + encodeURIComponent(slug);
        var attention = "";
        var items = v && Array.isArray(v.items) ? v.items : [];
        if (items.length >= 40) {
          var prior = items.slice(0, items.length - 30).reduce(function (a, i) { return a + (i.views || 0); }, 0);
          var recent = items.slice(-30).reduce(function (a, i) { return a + (i.views || 0); }, 0);
          if (prior > 0) {
            var pct = Math.round((recent - prior) / prior * 100);
            attention = "<p><strong>Reader attention " + (pct >= 0 ? "+" : "") + pct + "%</strong> "
              + '<span class="meta">' + recent.toLocaleString("en-CA") + " pageviews in the 30 days to "
              + fmtDay(isoDay(end)) + " vs " + prior.toLocaleString("en-CA") + " in the prior 30 days "
              + "(Wikimedia pageviews, all access/agents). Attention is not sentiment or disclosure.</span></p>";
          }
        }
        return "<h4>Wikipedia summary &amp; attention</h4>"
          + (s.description ? '<p class="meta">' + esc(s.description) + "</p>" : "")
          + "<p>" + esc(s.extract) + "</p>" + attention
          + '<p class="meta">Source: <a href="' + esc(pageUrl) + '" target="_blank" rel="noopener">Wikipedia — '
          + esc(s.title || title) + "</a>"
          + (s.timestamp ? ", page updated " + fmtDay(String(s.timestamp).slice(0, 10)) : "")
          + ". Text under CC BY-SA 4.0; cached ≤12h. Not Critic-verified.</p>";
      });
    };
  }

  function githubPanel(rec) {
    var org = String(rec.githubOrg || "").trim();
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(org)) return null;
    return function () {
      return cachedJson("el5:gh:" + org.toLowerCase(), 6 * 3600e3,
        "https://api.github.com/orgs/" + encodeURIComponent(org)).then(function (d) {
        if (!d || typeof d.public_repos !== "number") return null;
        var link = safeUrl(d.html_url) || "https://github.com/" + encodeURIComponent(org);
        return "<h4>Open-source pulse (GitHub)</h4>"
          + "<p><strong>" + d.public_repos.toLocaleString("en-CA") + " public repos</strong>"
          + (typeof d.followers === "number" ? " · " + d.followers.toLocaleString("en-CA") + " followers" : "")
          + (d.created_at ? ' <span class="meta">org since ' + fmtDay(String(d.created_at).slice(0, 10)) + "</span>" : "")
          + "</p>"
          + '<p class="meta">Source: GitHub API (api.github.com/orgs/' + esc(org) + "), fetched "
          + fmtDay(isoDay(new Date())) + ', cached ≤6h. <a href="' + esc(link)
          + '" target="_blank" rel="noopener">github.com/' + esc(org) + "</a>. "
          + "Repo/follower counts say nothing about revenue or disclosure quality. Not Critic-verified.</p>";
      });
    };
  }

  function fdaPanel(rec) {
    var firms = Array.isArray(rec.fdaFirmNames) ? rec.fdaFirmNames.filter(Boolean).slice(0, 3) : [];
    if (!firms.length) return null;
    return function () {
      var to = new Date(), from = new Date(Date.now() - 730 * 86400e3);
      function fdaDay(d) { return isoDay(d).replace(/-/g, ""); }
      var range = "[" + fdaDay(from) + " TO " + fdaDay(to) + "]";
      var endpoints = ["drug", "device", "food"];
      var jobs = [];
      firms.forEach(function (firm) {
        endpoints.forEach(function (ep) {
          var q = 'recalling_firm:"' + String(firm).replace(/"/g, "") + '" AND report_date:' + range;
          var url = "https://api.fda.gov/" + ep + "/enforcement.json?search="
            + encodeURIComponent(q) + "&sort=report_date:desc&limit=5";
          jobs.push(cachedJson("el5:fda:" + ep + ":" + firm + ":" + fdaDay(to), 24 * 3600e3, url)
            .then(function (d) { return { firm: firm, ep: ep, data: d }; })
            .catch(function (e) {
              // openFDA returns 404 when nothing matches: that is a
              // real zero for this query, not a failure.
              if (e && e.status === 404) return { firm: firm, ep: ep, data: null };
              return { firm: firm, ep: ep, data: undefined };
            }));
        });
      });
      return Promise.all(jobs).then(function (results) {
        if (results.every(function (r) { return r.data === undefined; })) return null; // all failed: hide
        var total = 0, rows = [], updated = "";
        results.forEach(function (r) {
          if (!r.data) return;
          total += (r.data.meta && r.data.meta.results && r.data.meta.results.total) || 0;
          if (r.data.meta && r.data.meta.last_updated) updated = r.data.meta.last_updated;
          (r.data.results || []).forEach(function (x) { rows.push({ ep: r.ep, x: x }); });
        });
        rows.sort(function (a, b) { return String(b.x.report_date || "").localeCompare(String(a.x.report_date || "")); });
        var rangeText = fmtDay(isoDay(from)) + " – " + fmtDay(isoDay(to));
        var head = total === 0
          ? "<p><strong>No recalls found in openFDA</strong> for " + esc(firms.join(", "))
            + " in drug/device/food enforcement reports dated " + rangeText + ".</p>"
            + '<p class="meta">That is absence from this dataset under these firm names — not proof no recall occurred.</p>'
          : "<p><strong>" + total.toLocaleString("en-CA") + " enforcement report"
            + (total === 1 ? "" : "s") + "</strong> for " + esc(firms.join(", "))
            + " dated " + rangeText + " (drug/device/food).</p>"
            + '<ul class="flag-list">' + rows.slice(0, 3).map(function (r) {
                var x = r.x;
                var date = /^\d{8}$/.test(x.report_date || "")
                  ? fmtDay(x.report_date.slice(0, 4) + "-" + x.report_date.slice(4, 6) + "-" + x.report_date.slice(6, 8)) : "";
                return "<li>" + esc(x.recalling_firm || "") + " — " + esc(String(x.product_description || "").slice(0, 140))
                  + ' <span class="meta">' + esc([x.classification, x.status, date, r.ep].filter(Boolean).join(" · ")) + "</span></li>";
              }).join("") + "</ul>";
        return "<h4>Recall check (openFDA)</h4>" + head
          + '<p class="meta">Source: openFDA enforcement API (api.fda.gov)'
          + (updated ? ", dataset updated " + esc(updated) : "")
          + ", cached ≤24h. FDA disclaimer: do not rely on openFDA to make decisions "
          + "regarding medical care; assume all results are unvalidated. Not Critic-verified.</p>";
      });
    };
  }

  function secPanel(rec, b) {
    if (!/^\d+$/.test(String(rec.cik || ""))) return null;
    var cik10 = String(rec.cik).padStart(10, "0");
    var cikInt = String(Number(rec.cik));
    var pe = periodEnd(b);
    return function () {
      return cachedJson("el5:sec:" + cik10, 3600e3,
        "https://data.sec.gov/submissions/CIK" + cik10 + ".json").then(function (d) {
        var recent = d && d.filings && d.filings.recent;
        if (!recent || !Array.isArray(recent.form) || !recent.form.length) return null;
        var items = recent.form.slice(0, 8).map(function (form, i) {
          var date = recent.filingDate[i] || "";
          var acc = String(recent.accessionNumber[i] || "");
          var doc = recent.primaryDocument && recent.primaryDocument[i];
          var href = acc
            ? "https://www.sec.gov/Archives/edgar/data/" + cikInt + "/" + acc.replace(/-/g, "") + "/"
              + (doc ? encodeURIComponent(doc) : acc + "-index.html")
            : "";
          var since = pe && date > pe.iso;
          return "<li>" + (href ? '<a href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(form) + "</a>" : esc(form))
            + ' <span class="meta">' + esc(fmtDay(date))
            + (recent.reportDate && recent.reportDate[i] ? " · period " + esc(fmtDay(recent.reportDate[i])) : "")
            + (acc ? " · " + esc(acc) : "") + "</span>"
            + (since ? ' <span class="el3-period-badge">since briefing period</span>' : "")
            + "</li>";
        });
        return "<h4>SEC filing radar</h4>"
          + '<ul class="flag-list">' + items.join("") + "</ul>"
          + '<p class="meta">Latest filings from the SEC EDGAR submissions API (data.sec.gov), fetched '
          + fmtDay(isoDay(new Date())) + ", cached ≤1h."
          + (pe ? " “Since briefing period” = filed after " + fmtDay(pe.iso) + " (" + esc(pe.basis) + ")." : "")
          + " Filing existence is context; contents are not summarised or Critic-verified here.</p>";
      });
    };
  }

  function ledgerEntries(rec) {
    var out = ["Company identity — companies/enrichment.json join-key file"
      + (rec.asOf ? " (as of " + rec.asOf + ")" : "") + "; not Critic-verified."];
    if (rec.lei || rec.isin) out.push("Legal-entity passport — GLEIF LEI records API; cached ≤24h.");
    if (rec.wikipediaTitle) out.push("Wikipedia summary + pageviews attention — Wikimedia APIs, CC BY-SA; cached ≤12h.");
    if (rec.githubOrg) out.push("Open-source pulse — GitHub API org record; cached ≤6h.");
    if (Array.isArray(rec.fdaFirmNames) && rec.fdaFirmNames.length) {
      out.push("Recall check — openFDA drug/device/food enforcement (2-year window, FDA disclaimer applies); cached ≤24h.");
    }
    if (rec.cik) out.push("SEC filing radar — EDGAR submissions API (data.sec.gov); cached ≤1h; hidden if unreachable.");
    return out;
  }

  function hide() {
    gen++;
    var host = $("sec-identity");
    if (host) { host.hidden = true; host.innerHTML = ""; }
  }

  function inject(b) {
    var host = $("sec-identity");
    if (!host || !b || (typeof sampleActive !== "undefined" && sampleActive) || b.partial
        || (typeof partialBriefingActive !== "undefined" && partialBriefingActive)) { hide(); return; }
    var g = ++gen;
    var ticker = String(b.ticker || "").toUpperCase();
    host.hidden = true;
    host.innerHTML = "";
    loadEnrichment().then(function (map) {
      if (!alive(g, ticker)) return;
      var rec = map && map[ticker];
      if (!rec) { host.hidden = true; return; } // no join keys: hide silently
      var panels = [
        ["el5-panel-gleif", "Legal-entity passport (GLEIF)", gleifPanel(rec)],
        ["el5-panel-wiki", "Wikipedia summary & attention", wikiPanel(rec)],
        ["el5-panel-github", "Open-source pulse (GitHub)", githubPanel(rec)],
        ["el5-panel-fda", "Recall check (openFDA)", fdaPanel(rec)],
        ["el5-panel-sec", "SEC filing radar", secPanel(rec, b)],
      ].filter(function (p) { return p[2]; });
      host.innerHTML = "<h3>Identity &amp; external context</h3>"
        + '<div class="novel-grid">' + identityHtml(rec, ticker)
        + panels.map(function (p) { return panelShell(p[0], p[1]); }).join("") + "</div>"
        + '<p class="meta">External context is labelled with source and as-of date and is '
        + "never Critic-verified; verified claims remain the only filing-traced figures.</p>";
      host.hidden = false;
      try { if (typeof refreshJumpChips === "function") refreshJumpChips(); } catch (err) {}
      panels.forEach(function (p) { gate($(p[0]), g, ticker, p[2]); });
      // Append to the el3 context-provenance ledger when it exists.
      try {
        var ul = document.querySelector(".el3-ledger ul");
        if (ul) {
          ledgerEntries(rec).forEach(function (text) {
            var li = document.createElement("li");
            li.textContent = text;
            ul.appendChild(li);
          });
        }
      } catch (err) {}
    }).catch(function () { if (alive(g, ticker)) host.hidden = true; });
  }

  try {
    var _rn = renderNovel;
    renderNovel = function (b) { _rn(b); try { inject(b); } catch (err) {} };
  } catch (err) {}
  try {
    var _r = render;
    render = function (b) { hide(); return _r(b); };
  } catch (err) {}
  try {
    var _os = openSampleBriefing;
    openSampleBriefing = function () { var r = _os.apply(null, arguments); hide(); return r; };
  } catch (err) {}
})();

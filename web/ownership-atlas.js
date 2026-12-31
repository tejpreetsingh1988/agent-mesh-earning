// Ownership & Control Atlas — 13D/13G and proxy filings decoded.
//
// Payload strings are untrusted filing metadata: never assigned
// through innerHTML, always textContent / DOM nodes, and source
// links accepted only as http/https URLs. Counts, categories and
// flags come from the backend exactly as computed there; this UI
// adds no score, verdict, holder name, or stake claim. Filtering
// and search are client-side over the returned filings.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;

  var els = {};
  ["form", "ticker", "submit", "status-card", "status-heading",
   "status-tag", "status", "loading", "status-actions", "retry",
   "results", "company-eyebrow", "results-heading", "generated",
   "briefing-link", "insider-link", "material-link", "csv",
   "copy-summary", "copy-status", "print", "window-line",
   "foreign-note", "kpi-grid", "balance-card", "balance",
   "insider-note", "flags-list", "categories-card", "cat-grid",
   "proxy-card", "proxy-grid", "controls", "filter-group",
   "search", "result-count", "timeline", "timeline-empty",
   "forms-card", "forms-tbody", "forms-empty", "limitations",
   "source-line"
  ].forEach(function (name) {
    els[name.replace(/-([a-z])/g, function (_, c) {
      return c.toUpperCase();
    })] = document.getElementById("oa-" + name);
  });

  var state = { ticker: "MSFT", data: null, requestId: 0,
                abortController: null, filter: "all", query: "" };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    return node;
  }
  function clear(node) { if (node) node.replaceChildren(); }
  function isNum(v) {
    return v !== null && v !== undefined && v !== "" &&
      Number.isFinite(Number(v));
  }
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul",
    "Aug", "Sep", "Oct", "Nov", "Dec"];
  function formatDate(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
    if (!m) return String(value || "—");
    return (MONTHS[Number(m[2]) - 1] || m[2]) + " " +
      Number(m[3]) + ", " + m[1];
  }
  function formatDateTime(value) {
    var d = new Date(value || "");
    if (Number.isNaN(d.getTime())) return "";
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit"
    }).format(d);
  }
  function safeUrl(value) {
    try {
      var url = new URL(String(value || ""));
      return url.protocol === "http:" || url.protocol === "https:"
        ? url.href : "";
    } catch (e) { return ""; }
  }
  function sourceLink(url, label) {
    var safe = safeUrl(url);
    if (!safe) return null;
    var link = el("a", "oa-src-link", label);
    link.href = safe;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }
  function appendSources(parent, row) {
    var doc = sourceLink(row && row.url, "SEC filing");
    var index = sourceLink(row && row.index_url, "Index");
    if (doc) parent.appendChild(doc);
    if (doc && index) parent.appendChild(document.createTextNode(" · "));
    if (index) parent.appendChild(index);
    return Boolean(doc || index);
  }
  function normalizeTicker(v) {
    return String(v || "").trim().toUpperCase();
  }
  function updateUrl(ticker, replace) {
    var url = new URL(window.location.href);
    url.searchParams.set("ticker", ticker);
    if (replace) window.history.replaceState({}, "", url);
    else window.history.pushState({}, "", url);
  }
  function setBusy(busy) {
    els.submit.disabled = busy;
    els.ticker.disabled = busy;
    els.loading.hidden = !busy;
  }
  function showStatus(heading, text, tag, showActions, isError) {
    els.statusCard.hidden = false;
    els.statusHeading.textContent = heading;
    els.status.textContent = text;
    els.statusTag.textContent = tag;
    els.statusTag.className = "tag " + (isError ? "tag-red" : "tag-blue");
    els.statusActions.hidden = !showActions;
  }
  function renderError(message) {
    els.results.hidden = true;
    showStatus("Ownership & Control Atlas could not load", message,
      "Error", true, true);
  }
  function renderUnavailable(data) {
    els.results.hidden = true;
    showStatus("No ownership atlas for " +
      (data.ticker || state.ticker),
      data.error || "No ownership or proxy history in the feed range scanned.",
      "Unavailable", true, false);
  }

  function kpi(value, label, sub) {
    var card = el("div", "oa-kpi" + (value === "—" ? " is-na" : ""));
    card.appendChild(el("strong", "", value));
    card.appendChild(el("span", "oa-kpi-label", label));
    if (sub) card.appendChild(el("span", "oa-kpi-sub", sub));
    return card;
  }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var s = data.summary || {};
    var proxy = data.proxy || {};
    els.kpiGrid.appendChild(kpi(
      String(s.total_ownership_proxy_filings || 0),
      "Ownership & proxy filings",
      (s.filings_trailing_12m || 0) + " in the last 12 months" +
      (s.last_filing_date
        ? " · newest " + formatDate(s.last_filing_date)
        : " · none in window")));
    els.kpiGrid.appendChild(kpi(
      String(s.activist_total || 0), "Activist / intent (13D family)",
      (s.activist_13d_originals || 0) + " originals · " +
      (s.activist_13d_amendments || 0) + " amendments" +
      (isNum(s.amendments_per_13d_original)
        ? " · " + s.amendments_per_13d_original +
          " amendments per original"
        : "")));
    els.kpiGrid.appendChild(kpi(
      String(s.passive_total || 0), "Passive (13G family)",
      (s.passive_13g_originals || 0) + " originals · " +
      (s.passive_13g_amendments || 0) + " amendments" +
      (isNum(s.amendments_per_13g_original)
        ? " · " + s.amendments_per_13g_original +
          " amendments per original"
        : "")));
    els.kpiGrid.appendChild(kpi(
      isNum(proxy.days_since_last_def14a)
        ? proxy.days_since_last_def14a + " days" : "—",
      "Since last definitive proxy",
      proxy.last_def14a_date
        ? "DEF 14A filed " + formatDate(proxy.last_def14a_date)
        : "No DEF 14A in window"));
  }

  function renderBalance(data) {
    clear(els.balance);
    var s = data.summary || {};
    var activist = s.activist_total || 0;
    var passive = s.passive_total || 0;
    if (!activist && !passive) {
      var empty = el("div", "oa-empty");
      empty.appendChild(el("strong", "",
        "No 13D or 13G filings in the window"));
      empty.appendChild(document.createTextNode(
        "No holder crossed the 5% beneficial-ownership " +
        "reporting threshold in the range scanned — or none " +
        "filed in this feed. The timeline below still shows " +
        "the proxy paper trail."));
      els.balance.appendChild(empty);
    } else {
      var wrap = el("div", "oa-balance");
      var track = el("div", "oa-balance-track");
      track.setAttribute("role", "img");
      track.setAttribute("aria-label",
        "Activist 13D-family filings " +
        s.activist_share_of_13d13g_pct + " percent of 13D/13G " +
        "filings; passive 13G-family " +
        s.passive_share_of_13d13g_pct + " percent. Filing-count " +
        "share, not stake share.");
      var a = el("span", "oa-balance-activist");
      a.style.width = s.activist_share_of_13d13g_pct + "%";
      var p = el("span", "oa-balance-passive");
      p.style.width = s.passive_share_of_13d13g_pct + "%";
      track.appendChild(a);
      track.appendChild(p);
      wrap.appendChild(track);
      var legend = el("div", "oa-balance-legend");
      var left = el("span", "");
      left.appendChild(el("b", "",
        "Activist / intent (13D): "));
      left.appendChild(document.createTextNode(
        activist + " filings · " +
        s.activist_share_of_13d13g_pct + "% of 13D/13G filings"));
      var right = el("span", "");
      right.appendChild(el("b", "", "Passive (13G): "));
      right.appendChild(document.createTextNode(
        passive + " filings · " +
        s.passive_share_of_13d13g_pct + "%"));
      legend.appendChild(left);
      legend.appendChild(right);
      wrap.appendChild(legend);
      els.balance.appendChild(wrap);
    }
    var counts = s.insider_form_counts || {};
    clear(els.insiderNote);
    els.insiderNote.appendChild(el("strong", "",
      "Insider filings as context: "));
    els.insiderNote.appendChild(document.createTextNode(
      (s.insider_filing_count || 0) + " Form 3/4/5 filings in " +
      "the window (" + (s.insider_filing_count_trailing_12m || 0) +
      " in the last 12 months; Form 3: " + (counts["3"] || 0) +
      ", Form 4: " + (counts["4"] || 0) + ", Form 5: " +
      (counts["5"] || 0) + ", amendments included in the total). " +
      "Counts only here — who bought or sold lives in "));
    var link = el("a", "", "Insider Radar");
    link.href = "insider-radar?ticker=" +
      encodeURIComponent(data.ticker || state.ticker);
    els.insiderNote.appendChild(link);
    els.insiderNote.appendChild(document.createTextNode("."));
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = data.flags || [];
    if (!flags.length) {
      var empty = el("div", "oa-empty");
      empty.appendChild(el("strong", "", "No flags fired"));
      empty.appendChild(document.createTextNode(
        data.filer_kind === "foreign"
          ? "Proxy-cadence and activist flags are not computed " +
            "for foreign issuers, whose meetings and major-holder " +
            "disclosure follow home-country rules — so none are " +
            "shown rather than invented."
          : "No deterministic threshold was crossed in this " +
            "window. That is an absence of prompts, not a clean " +
            "bill of health — the timeline below is still the " +
            "record to read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var card = el("article", "oa-flag");
      card.appendChild(el("h4", "", flag.title));
      card.appendChild(el("p", "", flag.detail));
      var q = el("p", "oa-flag-question");
      q.appendChild(el("b", "", "Ask: "));
      q.appendChild(document.createTextNode(flag.question || ""));
      card.appendChild(q);
      if (flag.url || flag.index_url) {
        var ev = el("p", "oa-flag-evidence");
        appendSources(ev, flag);
        if (flag.filed_date) {
          ev.appendChild(document.createTextNode(
            " · filed " + formatDate(flag.filed_date)));
        }
        card.appendChild(ev);
      }
      els.flagsList.appendChild(card);
    });
  }

  function categoryLabel(data, id) {
    var found = (data.categories || []).filter(function (c) {
      return c.id === id;
    })[0];
    return found ? found.label : id;
  }

  function renderCategories(data) {
    clear(els.catGrid);
    (data.categories || []).forEach(function (cat) {
      var card = el("button", "oa-cat-card" +
        (state.filter === cat.id ? " is-on" : ""));
      card.type = "button";
      card.setAttribute("aria-pressed",
        state.filter === cat.id ? "true" : "false");
      card.appendChild(el("span", "oa-cat-count", String(cat.count)));
      card.appendChild(el("strong", "", cat.label));
      card.appendChild(el("span", "", cat.description));
      card.appendChild(el("span", "",
        "Forms " + (cat.forms || []).join(", ") + " · " +
        cat.count_trailing_12m + " in last 12 months" +
        (cat.latest_filed_date
          ? " · newest " + formatDate(cat.latest_filed_date) +
            " (" + cat.days_since_latest + " days ago)"
          : " · none in window")));
      card.addEventListener("click", function () {
        setFilter(state.filter === cat.id ? "all" : cat.id);
      });
      els.catGrid.appendChild(card);
    });
  }

  function renderProxy(data) {
    clear(els.proxyGrid);
    var proxy = data.proxy || {};
    function cell(value, label, sub) {
      var node = el("div", "oa-cycle-cell");
      node.appendChild(el("strong", "", value));
      node.appendChild(el("span", "oa-cycle-label", label));
      if (sub) node.appendChild(el("span", "oa-cycle-sub", sub));
      return node;
    }
    els.proxyGrid.appendChild(cell(
      String(proxy.def14a_count || 0), "DEF 14A in window",
      (proxy.def14a_count_trailing_12m || 0) +
      " in the last 12 months"));
    els.proxyGrid.appendChild(cell(
      isNum(proxy.median_gap_days)
        ? proxy.median_gap_days + " days" : "—",
      "Median gap between DEF 14As",
      isNum(proxy.min_gap_days)
        ? "Shortest " + proxy.min_gap_days + " · longest " +
          proxy.max_gap_days + " days over " + proxy.gap_count +
          " gap(s)"
        : "Needs at least two DEF 14As in the window"));
    els.proxyGrid.appendChild(cell(
      String(proxy.defa14a_count || 0),
      "DEFA14A soliciting material",
      "Additional definitive proxy soliciting material"));
    els.proxyGrid.appendChild(cell(
      (proxy.pre14a_count || 0) + " / " + (proxy.def14c_count || 0),
      "PRE 14A / DEF 14C",
      "Preliminary proxy / information statement"));
  }

  function filterChips(data) {
    clear(els.filterGroup);
    els.filterGroup.appendChild(
      el("span", "oa-controls-label", "Category"));
    var s = data.summary || {};
    var chips = [["all", "All filings (" +
      (s.total_ownership_proxy_filings || 0) + ")"]];
    (data.categories || []).forEach(function (cat) {
      chips.push([cat.id, cat.label + " (" + cat.count + ")"]);
    });
    chips.forEach(function (pair) {
      var btn = el("button", "oa-chip-btn" +
        (state.filter === pair[0] ? " is-on" : ""), pair[1]);
      btn.type = "button";
      btn.setAttribute("aria-pressed",
        state.filter === pair[0] ? "true" : "false");
      btn.addEventListener("click", function () {
        setFilter(pair[0]);
      });
      els.filterGroup.appendChild(btn);
    });
  }

  function setFilter(filter) {
    state.filter = filter;
    if (!state.data) return;
    filterChips(state.data);
    renderCategories(state.data);
    renderTimeline(state.data);
  }

  function filingMatches(filing) {
    if (state.filter !== "all" &&
        filing.category !== state.filter) return false;
    var q = state.query.trim().toLowerCase();
    if (!q) return true;
    var hay = [filing.filed_date, filing.report_date, filing.form,
      filing.form_label, filing.accession,
      filing.primary_doc_description, filing.category
    ].join(" ").toLowerCase();
    return q.split(/\s+/).every(function (term) {
      return hay.indexOf(term) !== -1;
    });
  }

  function filingCard(data, filing) {
    var card = el("li", "oa-event");
    var head = el("div", "oa-event-head");
    head.appendChild(el("span", "oa-event-date",
      formatDate(filing.filed_date)));
    head.appendChild(el("span", "oa-event-form", filing.form));
    if (filing.is_amendment) {
      head.appendChild(el("span", "oa-tag is-amendment",
        "Amendment (/A)"));
    }
    head.appendChild(el("span", "oa-tag",
      categoryLabel(data, filing.category)));
    card.appendChild(head);
    var list = el("ul", "oa-event-items");
    var li = el("li", "");
    li.appendChild(el("code", "", filing.form));
    li.appendChild(document.createTextNode(
      " — " + filing.form_label));
    list.appendChild(li);
    card.appendChild(list);
    var meta = el("p", "oa-event-meta");
    if (filing.report_date) {
      meta.appendChild(document.createTextNode(
        "Report date " + formatDate(filing.report_date) + " · "));
    }
    appendSources(meta, filing);
    if (filing.accession) {
      meta.appendChild(el("span", "oa-cell-sub",
        "Accession " + filing.accession));
    }
    card.appendChild(meta);
    return card;
  }

  function renderTimeline(data) {
    clear(els.timeline);
    var filings = (data.filings || []).filter(filingMatches);
    var total = (data.filings || []).length;
    els.resultCount.textContent = "Showing " + filings.length +
      " of " + total + " ownership & proxy filings in the window" +
      (state.query.trim() ? " matching your search" : "") + ".";
    els.timelineEmpty.hidden = filings.length > 0;
    if (!filings.length) {
      els.timelineEmpty.replaceChildren(
        el("strong", "", "No filings match"),
        document.createTextNode(
          "Try a different category or clear the search. An " +
          "empty category means no filing of that kind appears " +
          "in the window scanned — the window line above states " +
          "exactly what was scanned."));
      return;
    }
    var year = null, yearList = null;
    filings.forEach(function (filing) {
      var y = String(filing.filed_date || "").slice(0, 4);
      if (y !== year) {
        year = y;
        els.timeline.appendChild(el("h4", "oa-year-heading", y));
        yearList = el("ul", "oa-event-list");
        els.timeline.appendChild(yearList);
      }
      yearList.appendChild(filingCard(data, filing));
    });
  }

  function renderForms(data) {
    clear(els.formsTbody);
    var forms = data.by_form || [];
    els.formsEmpty.hidden = forms.length > 0;
    forms.forEach(function (row) {
      var tr = el("tr", "");
      var formCell = el("td", "");
      formCell.appendChild(el("span", "oa-item-code", row.form));
      tr.appendChild(formCell);
      tr.appendChild(el("td", "", row.label));
      tr.appendChild(el("td", "oa-num", String(row.count)));
      tr.appendChild(el("td", "oa-num",
        String(row.count_trailing_12m)));
      var latest = el("td", "");
      if (row.latest_filed_date) {
        latest.appendChild(document.createTextNode(
          formatDate(row.latest_filed_date) + " (" +
          row.days_since_latest + " days ago) "));
        appendSources(latest,
          { url: row.latest_url, index_url: row.latest_index_url });
      } else {
        latest.appendChild(el("span", "oa-cell-na",
          "None in window"));
      }
      tr.appendChild(latest);
      els.formsTbody.appendChild(tr);
    });
  }

  function renderResults(data, focus) {
    state.data = data;
    state.filter = "all";
    state.query = "";
    els.search.value = "";
    els.results.hidden = false;
    var ticker = data.ticker || state.ticker;
    els.companyEyebrow.textContent =
      "Ownership & Control Atlas · " + ticker;
    els.resultsHeading.textContent =
      (data.company_name || ticker) + " (" + ticker + ")";
    els.generated.textContent = "Generated " +
      formatDateTime(data.generated_at) +
      (data.cache_hit ? " · cached scan" : "") +
      " · SEC submissions feed metadata only · filing counts, " +
      "holder names not parsed";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.insiderLink.href =
      "insider-radar?ticker=" + encodeURIComponent(ticker);
    els.materialLink.href =
      "material-events?ticker=" + encodeURIComponent(ticker);

    var w = data.window || {};
    els.windowLine.textContent =
      "Window scanned: " + formatDate(w.actual_from) + " to " +
      formatDate(w.requested_to) + " (requested trailing three " +
      "years from " + formatDate(w.requested_from) + ") · " +
      (w.filings_scanned || 0) + " filings scanned, oldest filed " +
      formatDate(w.oldest_filing_scanned) + " · " +
      (w.archive_files_fetched || 0) + " archive block(s) fetched" +
      (w.history_may_be_truncated
        ? " · TRUNCATED: older archive history was not fully " +
          "read, so counts cover the scanned range only."
        : w.actual_from > w.requested_from
          ? " · the SEC feed for this CIK begins " +
            formatDate(w.actual_from) + " with no older archive " +
            "listed, so counts cover that shorter range only."
          : " · full requested window covered by the feed range " +
            "scanned.");

    if (data.filer_kind === "foreign") {
      els.foreignNote.hidden = false;
      els.foreignNote.textContent =
        "Foreign private issuer (6-K/20-F/40-F): U.S. proxy " +
        "statements and 13D/13G filings may be absent because " +
        "home-country rules govern meetings and major-holder " +
        "disclosure. Whatever ownership/proxy filings exist in " +
        "this feed are shown exactly as filed — none are " +
        "invented, and no proxy-cadence flags are computed.";
    } else {
      els.foreignNote.hidden = true;
    }

    renderKpis(data);
    renderBalance(data);
    renderFlags(data);
    renderCategories(data);
    renderProxy(data);
    filterChips(data);
    renderTimeline(data);
    renderForms(data);

    clear(els.limitations);
    (data.limitations || []).forEach(function (text) {
      els.limitations.appendChild(el("li", "", text));
    });
    els.sourceLine.textContent =
      ((data.source || {}).description || "") +
      ((data.source || {}).submissions_url
        ? " Feed: " + data.source.submissions_url : "");
    if (focus) els.resultsHeading.focus();
  }

  function csvCell(value) {
    var text = String(value === null || value === undefined
      ? "" : value);
    return /[",\n]/.test(text)
      ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function downloadCsv() {
    var data = state.data;
    if (!data) return;
    var lines = [["ticker", "form", "form_label", "category",
      "is_amendment", "filed_date", "report_date", "accession",
      "sec_url", "index_url"].join(",")];
    (data.filings || []).forEach(function (filing) {
      lines.push([data.ticker, filing.form, filing.form_label,
        filing.category, filing.is_amendment, filing.filed_date,
        filing.report_date, filing.accession, filing.url,
        filing.index_url].map(csvCell).join(","));
    });
    var blob = new Blob([lines.join("\n")],
      { type: "text/csv;charset=utf-8" });
    var link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "ownership-atlas-" +
      (data.ticker || state.ticker) + ".csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () {
      URL.revokeObjectURL(link.href);
    }, 1000);
  }

  function summaryText() {
    var data = state.data;
    if (!data) return "";
    var s = data.summary || {};
    var w = data.window || {};
    var proxy = data.proxy || {};
    var lines = [
      "Ownership & Control Atlas — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Window scanned: " + w.actual_from + " to " +
        w.requested_to +
        (w.history_may_be_truncated ? " (truncated, disclosed)" : ""),
      "Ownership & proxy filings: " +
        (s.total_ownership_proxy_filings || 0) +
        " · activist 13D family " + (s.activist_total || 0) +
        " · passive 13G family " + (s.passive_total || 0) +
        " (filing-count share, not stake share; holder names " +
        "not parsed)",
      "DEF 14A count " + (proxy.def14a_count || 0) +
        (proxy.last_def14a_date
          ? " · last filed " + proxy.last_def14a_date +
            " (" + proxy.days_since_last_def14a + " days ago)"
          : " · none in window") +
        " · insider Form 3/4/5 count " +
        (s.insider_filing_count || 0) + " (context only)",
      "By category: " + (data.categories || []).map(
        function (c) { return c.label + " " + c.count; }
      ).join(" · "),
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR submissions feed via " +
        "https://earningsbrief.pages.dev/ownership-atlas?ticker=" +
        encodeURIComponent(data.ticker || state.ticker),
      "Educational demo, not investment advice."
    ];
    return lines.join("\n");
  }

  function copySummary() {
    var text = summaryText();
    if (!text) return;
    function done(ok) {
      els.copyStatus.textContent = ok
        ? "Summary copied."
        : "Copy failed — your browser blocked clipboard access.";
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { done(true); }, function () { done(false); });
    } else { done(false); }
  }

  function loadTicker(rawTicker, options) {
    options = options || {};
    var normalized = normalizeTicker(rawTicker);
    if (!TICKER_RE.test(normalized)) {
      renderError("Enter a valid ticker symbol — letters, " +
        "numbers, dots, and hyphens only, up to 10 characters.");
      return;
    }
    state.ticker = normalized;
    els.ticker.value = normalized;
    if (!options.skipUrl) updateUrl(normalized, options.replaceUrl);
    var requestId = ++state.requestId;
    if (state.abortController) state.abortController.abort();
    var controller = typeof AbortController !== "undefined"
      ? new AbortController() : null;
    state.abortController = controller;
    var timedOut = false;
    var timer = window.setTimeout(function () {
      timedOut = true;
      if (controller) controller.abort();
    }, TIMEOUT_MS);
    setBusy(true);
    els.results.hidden = true;
    showStatus("Loading Ownership & Control Atlas for " +
      normalized + "…",
      "Fetching the SEC submissions feed and decoding three " +
      "years of 13D, 13G, and proxy filings. First load can " +
      "take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/ownership-atlas?ticker=" +
        encodeURIComponent(normalized), {
          headers: { "Accept": "application/json" },
          signal: controller ? controller.signal : undefined
        })
      .then(function (response) {
        return response.json().then(function (data) {
          return { ok: response.ok, status: response.status,
                   data: data };
        }, function () {
          return { ok: false, status: response.status, data: null };
        });
      })
      .then(function (result) {
        if (requestId !== state.requestId) return;
        window.clearTimeout(timer);
        setBusy(false);
        var data = result.data;
        if (!data || typeof data !== "object") {
          renderError("The Ownership & Control Atlas service " +
            "returned an unreadable response. Retry shortly.");
          return;
        }
        if (data.status === "ok") {
          els.statusCard.hidden = true;
          renderResults(data, Boolean(options.focusResults));
        } else if (data.status === "unavailable") {
          renderUnavailable(data);
        } else {
          renderError(data.error ||
            "Ownership & Control Atlas could not complete this " +
            "scan. Retry shortly.");
        }
      })
      .catch(function (error) {
        if (requestId !== state.requestId) return;
        window.clearTimeout(timer);
        setBusy(false);
        if (error && error.name === "AbortError" && !timedOut) return;
        renderError(timedOut
          ? "SEC EDGAR took too long to respond. Retry shortly " +
            "— repeat views are cached for an hour."
          : "The Ownership & Control Atlas service could not be " +
            "reached. Check your connection and retry.");
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".oa-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      els.ticker.value = button.getAttribute("data-ticker");
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  els.csv.addEventListener("click", downloadCsv);
  els.copySummary.addEventListener("click", copySummary);
  els.print.addEventListener("click", function () {
    window.print();
  });
  els.search.addEventListener("input", function () {
    state.query = els.search.value;
    if (state.data) renderTimeline(state.data);
  });

  window.addEventListener("popstate", function () {
    var params = new URLSearchParams(window.location.search);
    loadTicker(params.get("ticker") || "MSFT", { skipUrl: true });
  });

  var initialParams = new URLSearchParams(window.location.search);
  var initialTicker = normalizeTicker(
    initialParams.get("ticker") || "MSFT");
  loadTicker(TICKER_RE.test(initialTicker) ? initialTicker : "MSFT",
    { replaceUrl: true });
})();

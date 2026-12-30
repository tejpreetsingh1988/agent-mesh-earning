// Material Events Atlas — three years of 8-Ks, decoded.
//
// Payload strings are untrusted filing metadata: never assigned
// through innerHTML, always textContent / DOM nodes, and source
// links accepted only as http/https URLs. Counts, categories and
// flags come from the backend exactly as computed there; this UI
// adds no score, verdict, or recommendation. Filtering and search
// are client-side over the returned events.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;

  var els = {};
  ["form", "ticker", "submit", "status-card", "status-heading",
   "status-tag", "status", "loading", "status-actions", "retry",
   "results", "company-eyebrow", "results-heading", "generated",
   "briefing-link", "cadence-link", "insider-link", "csv",
   "copy-summary", "copy-status", "print", "non-reliance-alert",
   "window-line", "foreign-note", "kpi-grid", "flags-list",
   "categories-card", "cat-grid", "spotlights-card", "spot-grid",
   "controls", "filter-group", "search", "result-count",
   "timeline", "timeline-empty", "items-card", "items-tbody",
   "items-empty", "limitations", "source-line"
  ].forEach(function (name) {
    els[name.replace(/-([a-z])/g, function (_, c) {
      return c.toUpperCase();
    })] = document.getElementById("me-" + name);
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
    var link = el("a", "me-src-link", label);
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
    showStatus("Material Events Atlas could not load", message,
      "Error", true, true);
  }
  function renderUnavailable(data) {
    els.results.hidden = true;
    showStatus("No material-event atlas for " +
      (data.ticker || state.ticker),
      data.error || "No 8-K or 6-K history in the feed range scanned.",
      "Unavailable", true, false);
  }

  function kpi(value, label, sub) {
    var card = el("div", "me-kpi" + (value === "—" ? " is-na" : ""));
    card.appendChild(el("strong", "", value));
    card.appendChild(el("span", "me-kpi-label", label));
    if (sub) card.appendChild(el("span", "me-kpi-sub", sub));
    return card;
  }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var s = data.summary || {};
    if (data.filer_kind === "foreign") {
      els.kpiGrid.appendChild(kpi(
        String(s.sixk_count_in_window || 0), "6-K reports in window",
        "Uncategorised — 6-Ks carry no item codes in the feed"));
      els.kpiGrid.appendChild(kpi("—", "8-K categories",
        "Not invented for foreign filers"));
      return;
    }
    els.kpiGrid.appendChild(kpi(
      String(s.total_headline_events || 0), "Headline events",
      (s.total_8k_filings || 0) + " 8-K filings in window · " +
      (s.events_trailing_12m || 0) + " in the last 12 months"));
    els.kpiGrid.appendChild(kpi(
      isNum(s.days_since_last_event)
        ? s.days_since_last_event + " days" : "—",
      "Since last headline 8-K",
      s.last_event_date ? "Filed " + formatDate(s.last_event_date)
                        : "None in window"));
    els.kpiGrid.appendChild(kpi(
      String(s.earnings_release_count || 0), "Earnings releases",
      isNum(s.earnings_median_gap_days)
        ? "Item 2.02 · median gap " + s.earnings_median_gap_days +
          " days (" + s.earnings_min_gap_days + "–" +
          s.earnings_max_gap_days + ")"
        : "Item 2.02 filings in window"));
    els.kpiGrid.appendChild(kpi(
      String(s.leadership_change_count || 0), "Leadership filings",
      s.leadership_latest_date
        ? "Item 5.02 · newest " + formatDate(s.leadership_latest_date)
        : "Item 5.02 in window"));
    els.kpiGrid.appendChild(kpi(
      String(s.amendment_count || 0), "8-K amendments",
      "8-K/A filings in window"));
    els.kpiGrid.appendChild(kpi(
      String(s.exhibits_only_count || 0), "Exhibits-only 8-Ks",
      "Item 9.01 alone — counted separately, not headlines" +
      (s.no_item_codes_count
        ? " · plus " + s.no_item_codes_count +
          " with no item codes in the feed" : "")));
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = data.flags || [];
    if (!flags.length) {
      var empty = el("div", "me-empty");
      empty.appendChild(el("strong", "", "No flags fired"));
      empty.appendChild(document.createTextNode(
        data.filer_kind === "foreign"
          ? "Flags are computed from 8-K item codes, which 6-K " +
            "filers do not carry in the feed — so none are shown " +
            "rather than invented."
          : "No deterministic threshold was crossed in this " +
            "window. That is an absence of prompts, not a clean " +
            "bill of health — the timeline below is still the " +
            "record to read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var card = el("article", "me-flag" +
        (flag.id === "non_reliance_402" ? " is-prominent" : ""));
      card.appendChild(el("h4", "", flag.title));
      card.appendChild(el("p", "", flag.detail));
      var q = el("p", "me-flag-question");
      q.appendChild(el("b", "", "Ask: "));
      q.appendChild(document.createTextNode(flag.question || ""));
      card.appendChild(q);
      if (flag.url || flag.index_url) {
        var ev = el("p", "me-flag-evidence");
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
      var card = el("button", "me-cat-card" +
        (state.filter === cat.id ? " is-on" : ""));
      card.type = "button";
      card.setAttribute("aria-pressed",
        state.filter === cat.id ? "true" : "false");
      card.appendChild(el("span", "me-cat-count", String(cat.count)));
      card.appendChild(el("strong", "", cat.label));
      card.appendChild(el("span", "", cat.description));
      card.appendChild(el("span", "",
        "Items " + (cat.item_codes || []).join(", ") + " · " +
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

  var SPOTLIGHTS = [
    ["leadership_change", "Leadership changes (Item 5.02)"],
    ["impairment", "Material impairments (Item 2.06)"],
    ["restructuring", "Restructuring / exit costs (Item 2.05)"],
    ["agreements", "Agreements & deals"],
    ["earnings", "Earnings releases (Item 2.02)"],
    ["guidance_furnished", "Regulation FD / guidance furnished (Item 7.01)"],
    ["cybersecurity", "Cybersecurity incidents (Item 1.05)"],
    ["delisting", "Delisting notices (Item 3.01)"],
    ["auditor_change", "Auditor changes (Item 4.01)"],
    ["non_reliance", "Non-reliance (Item 4.02)"]
  ];

  function renderSpotlights(data) {
    clear(els.spotGrid);
    SPOTLIGHTS.forEach(function (pair) {
      var spot = (data.spotlights || {})[pair[0]] || { count: 0 };
      var card = el("article", "me-spot");
      card.appendChild(el("h4", "", pair[1]));
      var p = el("p", "");
      if (!spot.count) {
        p.textContent = "None in the window scanned.";
      } else {
        p.appendChild(document.createTextNode(
          spot.count + (spot.count === 1 ? " filing" : " filings") +
          " in window · newest filed " +
          formatDate(spot.latest_filed_date) + ". "));
        appendSources(p, { url: spot.latest_url,
                           index_url: spot.latest_index_url });
      }
      card.appendChild(p);
      els.spotGrid.appendChild(card);
    });
  }

  function filterChips(data) {
    clear(els.filterGroup);
    els.filterGroup.appendChild(
      el("span", "me-controls-label", "Category"));
    var s = data.summary || {};
    var chips = [["all", "All headline events (" +
      (s.total_headline_events || 0) + ")"]];
    (data.categories || []).forEach(function (cat) {
      chips.push([cat.id, cat.label + " (" + cat.count + ")"]);
    });
    chips.push(["exhibits", "Exhibits-only / no items (" +
      ((s.exhibits_only_count || 0) +
       (s.no_item_codes_count || 0)) + ")"]);
    chips.forEach(function (pair) {
      var btn = el("button", "me-chip-btn" +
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

  function eventMatches(ev) {
    if (state.filter === "all") {
      if (!ev.is_headline) return false;
    } else if (state.filter === "exhibits") {
      if (ev.is_headline) return false;
    } else if ((ev.categories || []).indexOf(state.filter) === -1) {
      return false;
    }
    var q = state.query.trim().toLowerCase();
    if (!q) return true;
    var hay = [ev.filed_date, ev.report_date, ev.form,
      ev.accession, ev.primary_doc_description,
      (ev.item_codes || []).join(" "),
      (ev.items || []).map(function (i) { return i.label; }).join(" "),
      (ev.categories || []).join(" ")
    ].join(" ").toLowerCase();
    return q.split(/\s+/).every(function (term) {
      return hay.indexOf(term) !== -1;
    });
  }

  function eventCard(data, ev) {
    var card = el("li", "me-event");
    var head = el("div", "me-event-head");
    head.appendChild(el("span", "me-event-date",
      formatDate(ev.filed_date)));
    head.appendChild(el("span", "me-event-form", ev.form));
    if (ev.is_amendment) {
      head.appendChild(el("span", "me-tag is-amendment", "Amendment"));
    }
    (ev.categories || []).forEach(function (id) {
      head.appendChild(el("span", "me-tag",
        categoryLabel(data, id)));
    });
    if (ev.exhibits_only) {
      head.appendChild(el("span", "me-tag", "Exhibits only"));
    }
    if (ev.no_item_codes) {
      head.appendChild(el("span", "me-tag",
        "No item codes in feed"));
    }
    card.appendChild(head);
    if ((ev.items || []).length) {
      var list = el("ul", "me-event-items");
      ev.items.forEach(function (item) {
        var li = el("li", "");
        li.appendChild(el("code", "", "Item " + item.code));
        li.appendChild(document.createTextNode(" — " + item.label));
        list.appendChild(li);
      });
      card.appendChild(list);
    }
    var meta = el("p", "me-event-meta");
    if (ev.report_date) {
      meta.appendChild(document.createTextNode(
        "Report date " + formatDate(ev.report_date) + " · "));
    }
    appendSources(meta, ev);
    if (ev.accession) {
      meta.appendChild(el("span", "me-cell-sub",
        "Accession " + ev.accession));
    }
    card.appendChild(meta);
    return card;
  }

  function foreignCard(row) {
    var card = el("li", "me-event");
    var head = el("div", "me-event-head");
    head.appendChild(el("span", "me-event-date",
      formatDate(row.filed_date)));
    head.appendChild(el("span", "me-event-form", row.form));
    head.appendChild(el("span", "me-tag", "Uncategorised 6-K"));
    card.appendChild(head);
    if (row.primary_doc_description) {
      card.appendChild(el("p", "me-event-meta",
        row.primary_doc_description));
    }
    var meta = el("p", "me-event-meta");
    appendSources(meta, row);
    if (row.accession) {
      meta.appendChild(el("span", "me-cell-sub",
        "Accession " + row.accession));
    }
    card.appendChild(meta);
    return card;
  }

  function renderTimeline(data) {
    clear(els.timeline);
    if (data.filer_kind === "foreign") {
      var rows = data.foreign_events || [];
      var q = state.query.trim().toLowerCase();
      var shown = rows.filter(function (row) {
        if (!q) return true;
        return [row.filed_date, row.accession,
          row.primary_doc_description].join(" ")
          .toLowerCase().indexOf(q) !== -1;
      });
      els.resultCount.textContent = "Showing " + shown.length +
        " of " + rows.length + " 6-K reports in the window " +
        "(uncategorised — 6-Ks carry no item codes).";
      els.timelineEmpty.hidden = shown.length > 0;
      if (!shown.length) {
        els.timelineEmpty.replaceChildren(
          el("strong", "", "No 6-Ks match"),
          document.createTextNode(
            "Clear the search to see every 6-K in the window."));
      }
      var list = el("ul", "me-event-list");
      shown.forEach(function (row) {
        list.appendChild(foreignCard(row));
      });
      els.timeline.appendChild(list);
      return;
    }
    var events = (data.events || []).filter(eventMatches);
    var total = (data.events || []).length;
    els.resultCount.textContent = "Showing " + events.length +
      " of " + total + " 8-K filings in the window" +
      (state.filter === "all"
        ? " (headline events; exhibits-only filings are under " +
          "their own filter)" : "") +
      (state.query.trim() ? " matching your search" : "") + ".";
    els.timelineEmpty.hidden = events.length > 0;
    if (!events.length) {
      els.timelineEmpty.replaceChildren(
        el("strong", "", "No events match"),
        document.createTextNode(
          "Try a different category or clear the search. An " +
          "empty category means no filing of that kind appears " +
          "in the window scanned — the window line above states " +
          "exactly what was scanned."));
      return;
    }
    var year = null, yearList = null;
    events.forEach(function (ev) {
      var y = String(ev.filed_date || "").slice(0, 4);
      if (y !== year) {
        year = y;
        els.timeline.appendChild(
          el("h4", "me-year-heading", y));
        yearList = el("ul", "me-event-list");
        els.timeline.appendChild(yearList);
      }
      yearList.appendChild(eventCard(data, ev));
    });
  }

  function renderItems(data) {
    clear(els.itemsTbody);
    var items = data.by_item || [];
    var headline = (data.summary || {}).total_headline_events || 0;
    els.itemsEmpty.hidden = items.length > 0;
    if (!items.length) {
      els.itemsEmpty.replaceChildren(
        el("strong", "", "No item codes to tabulate"),
        document.createTextNode(data.filer_kind === "foreign"
          ? "6-Ks carry no item codes in the submissions feed."
          : "No headline 8-K items appear in the window scanned."));
      return;
    }
    items.forEach(function (item) {
      var tr = el("tr", "");
      var code = el("td", "");
      code.appendChild(el("span", "me-item-code", item.code));
      tr.appendChild(code);
      tr.appendChild(el("td", "", item.label));
      tr.appendChild(el("td", "", (item.categories || []).map(
        function (id) { return categoryLabel(data, id); }
      ).join(", ")));
      tr.appendChild(el("td", "me-num", String(item.count)));
      var share = headline ? item.count / headline : 0;
      var shareCell = el("td", "");
      var track = el("span", "me-count-bar-track");
      var fill = el("span", "me-count-bar-fill");
      fill.style.width = Math.max(2, Math.round(share * 100)) + "%";
      track.appendChild(fill);
      shareCell.appendChild(track);
      shareCell.appendChild(el("span", "me-cell-sub",
        Math.round(share * 100) + "% of headline events"));
      tr.appendChild(shareCell);
      els.itemsTbody.appendChild(tr);
    });
  }

  function renderResults(data, focus) {
    state.data = data;
    state.filter = "all";
    state.query = "";
    els.search.value = "";
    els.results.hidden = false;
    var ticker = data.ticker || state.ticker;
    els.companyEyebrow.textContent = "Material Events Atlas · " + ticker;
    els.resultsHeading.textContent =
      (data.company_name || ticker) + " (" + ticker + ")";
    els.generated.textContent = "Generated " +
      formatDateTime(data.generated_at) +
      (data.cache_hit ? " · cached scan" : "") +
      " · SEC submissions feed metadata only";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.cadenceLink.href =
      "filing-cadence?ticker=" + encodeURIComponent(ticker);
    els.insiderLink.href =
      "insider-radar?ticker=" + encodeURIComponent(ticker);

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

    var s = data.summary || {};
    if (s.non_reliance_count > 0) {
      clear(els.nonRelianceAlert);
      var alert = el("div", "me-alert");
      alert.appendChild(el("strong", "",
        "Item 4.02 non-reliance in this window"));
      var spot = (data.spotlights || {}).non_reliance || {};
      alert.appendChild(document.createTextNode(
        s.non_reliance_count + " filing(s) state that prior " +
        "financial statements should no longer be relied on; " +
        "newest filed " + formatDate(spot.latest_filed_date) +
        ". Read it before trusting older numbers. "));
      appendSources(alert, { url: spot.latest_url,
                             index_url: spot.latest_index_url });
      els.nonRelianceAlert.appendChild(alert);
      els.nonRelianceAlert.hidden = false;
    } else {
      els.nonRelianceAlert.hidden = true;
    }

    if (data.filer_kind === "foreign") {
      els.foreignNote.hidden = false;
      els.foreignNote.textContent =
        "Foreign private issuer: material events are reported " +
        "on Form 6-K, which carries no item codes in the SEC " +
        "submissions feed. The 6-Ks below are listed " +
        "uncategorised with their feed descriptions — no " +
        "categories are invented for them.";
      els.categoriesCard.hidden = true;
      els.spotlightsCard.hidden = true;
      els.filterGroup.hidden = true;
    } else {
      els.foreignNote.hidden = true;
      els.categoriesCard.hidden = false;
      els.spotlightsCard.hidden = false;
      els.filterGroup.hidden = false;
    }

    renderKpis(data);
    renderFlags(data);
    renderCategories(data);
    renderSpotlights(data);
    filterChips(data);
    renderTimeline(data);
    renderItems(data);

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
    var lines = [["ticker", "form", "filed_date", "report_date",
      "item_codes", "items", "categories", "is_amendment",
      "exhibits_only", "accession", "sec_url", "index_url"]
      .join(",")];
    if (data.filer_kind === "foreign") {
      (data.foreign_events || []).forEach(function (row) {
        lines.push([data.ticker, row.form, row.filed_date,
          row.report_date, "", row.primary_doc_description,
          "uncategorised_6k", "", "", row.accession, row.url,
          row.index_url].map(csvCell).join(","));
      });
    } else {
      (data.events || []).forEach(function (ev) {
        lines.push([data.ticker, ev.form, ev.filed_date,
          ev.report_date, (ev.item_codes || []).join(" "),
          (ev.items || []).map(function (i) {
            return i.code + " " + i.label;
          }).join("; "),
          (ev.categories || []).join(" "), ev.is_amendment,
          ev.exhibits_only, ev.accession, ev.url, ev.index_url]
          .map(csvCell).join(","));
      });
    }
    var blob = new Blob([lines.join("\n")],
      { type: "text/csv;charset=utf-8" });
    var link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "material-events-" +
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
    var lines = [
      "Material Events Atlas — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Window scanned: " + w.actual_from + " to " +
        w.requested_to +
        (w.history_may_be_truncated ? " (truncated, disclosed)" : ""),
    ];
    if (data.filer_kind === "foreign") {
      lines.push("Foreign filer: " +
        (s.sixk_count_in_window || 0) +
        " uncategorised 6-K reports in window.");
    } else {
      lines.push("Headline events: " +
        (s.total_headline_events || 0) + " of " +
        (s.total_8k_filings || 0) + " 8-K filings · earnings " +
        "releases " + (s.earnings_release_count || 0) +
        " · leadership filings " +
        (s.leadership_change_count || 0) +
        " · Item 4.02 count " + (s.non_reliance_count || 0));
      lines.push("By category: " + (data.categories || []).map(
        function (c) { return c.label + " " + c.count; }
      ).join(" · "));
    }
    lines.push("Flags (questions, not verdicts): " +
      ((data.flags || []).length
        ? data.flags.map(function (f) { return f.title; }).join("; ")
        : "none fired"));
    lines.push("Source: SEC EDGAR submissions feed via " +
      "https://earningsbrief.pages.dev/material-events?ticker=" +
      encodeURIComponent(data.ticker || state.ticker));
    lines.push("Educational demo, not investment advice.");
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
    showStatus("Loading Material Events Atlas for " + normalized + "…",
      "Fetching the SEC submissions feed and decoding three " +
      "years of 8-K item codes. First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/material-events?ticker=" +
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
          renderError("The Material Events Atlas service " +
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
            "Material Events Atlas could not complete this " +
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
          : "The Material Events Atlas service could not be " +
            "reached. Check your connection and retry.");
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".me-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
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

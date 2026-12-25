// Filing Diff — deterministic SEC paragraph comparison UI.
//
// Filing text is untrusted document text.  This file therefore never
// assigns filing content through innerHTML: every label, paragraph,
// accession, and highlighted number is inserted with textContent or
// DOM text nodes.  Source links are accepted only when they parse as
// http/https URLs.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var PAGE_SIZE = 30;

  var els = {
    form: document.getElementById("fd-form"),
    ticker: document.getElementById("fd-ticker"),
    submit: document.getElementById("fd-submit"),
    statusCard: document.getElementById("fd-status-card"),
    statusHeading: document.getElementById("fd-status-heading"),
    statusTag: document.getElementById("fd-status-tag"),
    status: document.getElementById("fd-status"),
    loading: document.getElementById("fd-loading"),
    statusActions: document.getElementById("fd-status-actions"),
    retry: document.getElementById("fd-retry"),
    results: document.getElementById("fd-results"),
    companyEyebrow: document.getElementById("fd-company-eyebrow"),
    resultsHeading: document.getElementById("fd-results-heading"),
    generated: document.getElementById("fd-generated"),
    briefingLink: document.getElementById("fd-briefing-link"),
    print: document.getElementById("fd-print"),
    filingGrid: document.getElementById("fd-filing-grid"),
    kpiGrid: document.getElementById("fd-kpi-grid"),
    largest: document.getElementById("fd-largest"),
    sectionCards: document.getElementById("fd-section-cards"),
    limitations: document.getElementById("fd-limitations"),
    tabs: document.getElementById("fd-tabs"),
    search: document.getElementById("fd-search"),
    sort: document.getElementById("fd-sort"),
    resultCount: document.getElementById("fd-result-count"),
    panel: document.getElementById("fd-panel"),
    changeList: document.getElementById("fd-change-list"),
    empty: document.getElementById("fd-empty"),
    showMore: document.getElementById("fd-show-more")
  };

  var state = {
    ticker: "MSFT",
    data: null,
    selectedSection: "overview",
    filter: "all",
    query: "",
    sort: "ranked",
    visible: PAGE_SIZE,
    requestId: 0,
    abortController: null
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

  function number(value) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function formatNumber(value) {
    return new Intl.NumberFormat("en-CA").format(number(value));
  }

  function formatPercent(value) {
    return number(value).toFixed(1) + "%";
  }

  function formatDate(value) {
    if (!value) return "Not stated";
    var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
    if (!match) return String(value);
    var date = new Date(Date.UTC(
      Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric", month: "short", day: "numeric", timeZone: "UTC"
    }).format(date);
  }

  function formatDateTime(value) {
    if (!value) return "";
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit"
    }).format(date);
  }

  function safeHttpUrl(value) {
    try {
      var url = new URL(String(value || ""));
      return url.protocol === "http:" || url.protocol === "https:"
        ? url.href
        : "";
    } catch (error) {
      return "";
    }
  }

  function normalizeTicker(value) {
    return String(value || "").trim().toUpperCase();
  }

  function setBusy(isBusy) {
    els.submit.disabled = isBusy;
    els.submit.textContent = isBusy ? "Comparing filings…" : "Show what changed";
    els.loading.hidden = !isBusy;
    els.statusCard.setAttribute("aria-busy", String(isBusy));
  }

  function showStatus(kind, heading, message, tagText, showActions) {
    els.statusCard.hidden = false;
    els.statusCard.classList.remove("is-error", "is-unavailable");
    if (kind === "error") els.statusCard.classList.add("is-error");
    if (kind === "unavailable") els.statusCard.classList.add("is-unavailable");
    els.statusHeading.textContent = heading;
    els.status.textContent = message;
    els.statusTag.textContent = tagText;
    els.statusActions.hidden = !showActions;
  }

  function updateUrl(ticker, replace) {
    var url = new URL(window.location.href);
    url.searchParams.set("ticker", ticker);
    if (replace) window.history.replaceState({}, "", url);
    else window.history.pushState({}, "", url);
  }

  function filingCard(filing, label, className) {
    var card = el("article", "fd-filing-card " + className);
    var kicker = el("div", "fd-filing-kicker");
    kicker.appendChild(el("span", "", label));
    kicker.appendChild(el("span", "fd-form-badge", filing.form || "SEC filing"));
    card.appendChild(kicker);

    card.appendChild(el(
      "p", "fd-filing-period",
      "Period ended " + formatDate(filing.period_end)));

    var meta = el("dl", "fd-filing-meta");
    [
      ["Filed", formatDate(filing.filed_date), ""],
      ["Accession", filing.accession || "Not stated", "mono"],
      ["Primary document", filing.primary_document || "Not stated", "mono"],
      ["Document size", filing.document_bytes
        ? (number(filing.document_bytes) / (1024 * 1024)).toFixed(1) + " MB"
        : "Not stated", ""]
    ].forEach(function (row) {
      var wrap = el("div");
      wrap.appendChild(el("dt", "", row[0]));
      wrap.appendChild(el("dd", row[2], row[1]));
      meta.appendChild(wrap);
    });
    card.appendChild(meta);

    var sourceUrl = safeHttpUrl(filing.url);
    if (sourceUrl) {
      var link = el("a", "fd-source-link", "Open SEC source document ↗");
      link.href = sourceUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      card.appendChild(link);
      card.appendChild(el("span", "fd-source-url", sourceUrl));
    } else {
      card.appendChild(el("p", "meta", "SEC source link unavailable."));
    }
    return card;
  }

  function renderFilingPair(data) {
    clear(els.filingGrid);
    if (data.current) {
      els.filingGrid.appendChild(filingCard(data.current, "Current filing", "current"));
    }
    if (data.previous) {
      els.filingGrid.appendChild(filingCard(data.previous, "Prior comparable filing", "previous"));
    }
  }

  function renderKpis(summary) {
    clear(els.kpiGrid);
    [
      [summary.changed, "Changed paragraphs", "changed"],
      [summary.added, "Added paragraphs", "added"],
      [summary.removed, "Removed paragraphs", "removed"],
      [formatNumber(summary.word_churn), "Words churned", ""],
      [summary.number_change_paragraphs, "Paragraphs with number changes", ""],
      [summary.sections_compared + " / " +
        (number(summary.sections_compared) + number(summary.sections_missing)),
       "Sections compared", ""]
    ].forEach(function (row) {
      var card = el("div", "fd-kpi " + row[2]);
      card.appendChild(el("strong", "", row[0]));
      card.appendChild(el("span", "", row[1]));
      els.kpiGrid.appendChild(card);
    });
  }

  function sectionTotal(section) {
    return number(section.total_changes);
  }

  function renderSectionCards(data) {
    clear(els.sectionCards);
    var sections = Array.isArray(data.sections) ? data.sections.slice() : [];
    var maxChurn = Math.max.apply(null, sections.map(function (section) {
      return number(section.word_churn);
    }).concat([1]));

    sections.sort(function (a, b) {
      return number(b.word_churn) - number(a.word_churn);
    }).forEach(function (section) {
      var button = el("button", "fd-section-card" +
        (section.status === "compared" ? "" : " is-missing"));
      button.type = "button";
      button.setAttribute(
        "aria-label",
        "Show " + section.label + " changes. " +
        (section.status === "compared"
          ? sectionTotal(section) + " detected changes."
          : "Section not compared."));

      var top = el("div", "fd-section-card-top");
      top.appendChild(el("h4", "", section.label));
      top.appendChild(el("span", "fd-section-item", section.item_label || ""));
      button.appendChild(top);

      var stats = el("div", "fd-section-stats");
      if (section.status === "compared") {
        [
          [section.counts.changed, "changed"],
          [section.counts.added, "added"],
          [section.counts.removed, "removed"],
          [formatNumber(section.word_churn), "words churned"],
          [formatPercent(section.churn_pct), "churn"]
        ].forEach(function (row) {
          var item = el("span");
          item.appendChild(el("b", "", row[0]));
          item.appendChild(document.createTextNode(" " + row[1]));
          stats.appendChild(item);
        });
      } else {
        stats.appendChild(el("span", "", "Not compared — see note"));
      }
      button.appendChild(stats);

      var bar = el("div", "fd-section-bar");
      bar.setAttribute("aria-hidden", "true");
      var fill = el("span");
      fill.style.width = Math.max(
        section.word_churn ? 3 : 0,
        Math.round(100 * number(section.word_churn) / maxChurn)) + "%";
      bar.appendChild(fill);
      button.appendChild(bar);

      if (section.note) {
        button.appendChild(el("p", "fd-section-note", section.note));
      }
      button.addEventListener("click", function () {
        selectSection(section.key, true);
      });
      els.sectionCards.appendChild(button);
    });
  }

  function renderLimitations(data) {
    clear(els.limitations);
    var limitations = Array.isArray(data.limitations) ? data.limitations : [];
    if (!limitations.length) {
      limitations = [
        "Only the primary filing documents are compared; exhibits and material incorporated by reference are not included."
      ];
    }
    limitations.forEach(function (text) {
      els.limitations.appendChild(el("li", "", text));
    });
    if (data.source && data.source.method) {
      els.limitations.appendChild(el("li", "", data.source.method));
    }
    var submissionsUrl = data.source && safeHttpUrl(data.source.submissions_url);
    if (submissionsUrl) {
      var item = el("li");
      item.appendChild(document.createTextNode("Filing pair selected from "));
      var link = el("a", "", "SEC submissions metadata");
      link.href = submissionsUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      item.appendChild(link);
      item.appendChild(document.createTextNode("."));
      els.limitations.appendChild(item);
    }
  }

  function allChanges(data) {
    var changes = [];
    (data.sections || []).forEach(function (section) {
      (section.changes || []).forEach(function (change) {
        changes.push(change);
      });
    });
    return changes;
  }

  function selectedSectionData() {
    if (!state.data || state.selectedSection === "overview") return null;
    return (state.data.sections || []).find(function (section) {
      return section.key === state.selectedSection;
    }) || null;
  }

  function baseChanges() {
    if (!state.data) return [];
    if (state.selectedSection === "overview") return allChanges(state.data);
    var section = selectedSectionData();
    return section && Array.isArray(section.changes) ? section.changes.slice() : [];
  }

  function changeMatches(change) {
    if (state.filter !== "all" && change.type !== state.filter) return false;
    if (!state.query) return true;
    var haystack = [
      change.section_label,
      change.old_text,
      change.new_text,
      (change.numbers_removed || []).join(" "),
      (change.numbers_added || []).join(" ")
    ].join(" ").toLowerCase();
    return state.query.toLowerCase().split(/\s+/).filter(Boolean).every(function (term) {
      return haystack.indexOf(term) !== -1;
    });
  }

  function sortChanges(changes) {
    var sectionOrder = {};
    (state.data.sections || []).forEach(function (section, index) {
      sectionOrder[section.key] = index;
    });
    return changes.slice().sort(function (a, b) {
      if (state.sort === "document") {
        var sectionDelta = number(sectionOrder[a.section_key]) -
          number(sectionOrder[b.section_key]);
        if (sectionDelta) return sectionDelta;
        var aIndex = a.new_index || a.old_index || 0;
        var bIndex = b.new_index || b.old_index || 0;
        if (aIndex !== bIndex) return aIndex - bIndex;
        return number(b.rank_score) - number(a.rank_score);
      }
      return number(b.rank_score) - number(a.rank_score);
    });
  }

  function highlightedText(text, spans) {
    var fragment = document.createDocumentFragment();
    var source = String(text || "");
    var validSpans = (Array.isArray(spans) ? spans : [])
      .filter(function (span) {
        return span && Number.isInteger(span.start) && Number.isInteger(span.end) &&
          span.start >= 0 && span.end > span.start && span.end <= source.length;
      })
      .sort(function (a, b) { return a.start - b.start; });
    var cursor = 0;
    validSpans.forEach(function (span) {
      if (span.start < cursor) return;
      if (span.start > cursor) {
        fragment.appendChild(document.createTextNode(source.slice(cursor, span.start)));
      }
      var mark = el("mark", "fd-number-mark", source.slice(span.start, span.end));
      fragment.appendChild(mark);
      cursor = span.end;
    });
    if (cursor < source.length) {
      fragment.appendChild(document.createTextNode(source.slice(cursor)));
    }
    if (!source) fragment.appendChild(document.createTextNode("—"));
    return fragment;
  }

  function textPane(label, text, spans, className) {
    var pane = el("div", "fd-text-pane " + className);
    pane.appendChild(el("p", "fd-pane-label", label));
    var paragraph = el("p", "fd-pane-text");
    paragraph.appendChild(highlightedText(text, spans));
    pane.appendChild(paragraph);
    return pane;
  }

  function changeCard(change) {
    var card = el("article", "fd-change " + change.type);
    var head = el("div", "fd-change-head");
    head.appendChild(el("span", "fd-change-badge", change.type));
    head.appendChild(el("span", "fd-change-section", change.section_label || "Section"));

    var metaParts = [];
    if (change.old_index) metaParts.push("prior ¶" + change.old_index);
    if (change.new_index) metaParts.push("current ¶" + change.new_index);
    if (change.similarity !== null && change.similarity !== undefined) {
      metaParts.push(Math.round(number(change.similarity) * 100) + "% similar");
    }
    metaParts.push(formatNumber(change.word_churn) + " words churned");
    head.appendChild(el("span", "fd-change-meta", metaParts.join(" · ")));

    var chips = el("div", "fd-number-chips");
    (change.numbers_removed || []).slice(0, 6).forEach(function (value) {
      chips.appendChild(el("span", "fd-number-chip removed", value));
    });
    if ((change.numbers_removed || []).length && (change.numbers_added || []).length) {
      chips.appendChild(el("span", "fd-change-meta", "→"));
    }
    (change.numbers_added || []).slice(0, 6).forEach(function (value) {
      chips.appendChild(el("span", "fd-number-chip added", value));
    });
    if (chips.childNodes.length) head.appendChild(chips);
    card.appendChild(head);

    var body = el("div", "fd-change-body" + (change.type === "changed" ? "" : " single"));
    if (change.type === "changed" || change.type === "removed") {
      body.appendChild(textPane(
        "Prior filing", change.old_text, change.number_spans_old, "previous"));
    }
    if (change.type === "changed" || change.type === "added") {
      body.appendChild(textPane(
        "Current filing", change.new_text, change.number_spans_new, "current"));
    }
    card.appendChild(body);
    return card;
  }

  function updateFilterCounts() {
    var changes = baseChanges();
    document.querySelectorAll(".fd-filter").forEach(function (button) {
      var filter = button.getAttribute("data-filter");
      var count = filter === "all"
        ? changes.length
        : changes.filter(function (change) { return change.type === filter; }).length;
      var label = filter === "all" ? "All" :
        filter.charAt(0).toUpperCase() + filter.slice(1);
      button.textContent = label + " (" + count + ")";
      button.classList.toggle("is-on", state.filter === filter);
      button.setAttribute("aria-pressed", String(state.filter === filter));
    });
  }

  function renderChanges() {
    if (!state.data) return;
    updateFilterCounts();
    var section = selectedSectionData();
    var filtered = sortChanges(baseChanges().filter(changeMatches));
    var shown = filtered.slice(0, state.visible);

    clear(els.changeList);
    shown.forEach(function (change) {
      els.changeList.appendChild(changeCard(change));
    });

    var scope = state.selectedSection === "overview"
      ? "across all compared sections"
      : "in " + (section ? section.label : "this section");
    var returnedNote = "";
    if (section && section.changes_truncated) {
      returnedNote = " The server returned the " + section.returned_changes +
        " highest-ranked of " + section.total_changes + " detected changes in this section.";
    } else if (state.selectedSection === "overview") {
      var total = (state.data.sections || []).reduce(function (sum, item) {
        return sum + sectionTotal(item);
      }, 0);
      var returned = allChanges(state.data).length;
      if (returned < total) {
        returnedNote = " Showing the ranked returned set: " + returned +
          " of " + total + " detected changes.";
      }
    }
    els.resultCount.textContent =
      "Showing " + shown.length + " of " + filtered.length +
      " matching returned changes " + scope + "." + returnedNote;

    if (!filtered.length) {
      clear(els.empty);
      var heading = "No matching changes";
      var message = "Try a different filter or search term.";
      if (section && section.status !== "compared") {
        heading = section.label + " was not compared";
        message = section.note || "This section was not reliably detected in both filings.";
      } else if (section && sectionTotal(section) === 0 && !state.query && state.filter === "all") {
        heading = "No detected changes in " + section.label;
        message = section.note ||
          "The compared paragraphs were unchanged after normalization.";
      } else if (state.query) {
        message = "No returned change contains every search term. Search covers the ranked returned set, not the full filing text.";
      }
      els.empty.appendChild(el("strong", "", heading));
      els.empty.appendChild(document.createTextNode(message));
      els.empty.hidden = false;
    } else {
      els.empty.hidden = true;
    }

    els.showMore.hidden = state.visible >= filtered.length;
    if (!els.showMore.hidden) {
      els.showMore.textContent = "Show more changes (" +
        (filtered.length - shown.length) + " remaining)";
    }
  }

  function renderTabs(data) {
    clear(els.tabs);
    var tabs = [{
      key: "overview",
      label: "Overview",
      count: allChanges(data).length
    }].concat((data.sections || []).map(function (section) {
      return {
        key: section.key,
        label: section.label,
        count: sectionTotal(section),
        missing: section.status !== "compared"
      };
    }));

    tabs.forEach(function (tab, index) {
      var button = el("button", "fd-tab");
      button.type = "button";
      button.id = "fd-tab-" + tab.key;
      button.setAttribute("role", "tab");
      button.setAttribute("aria-controls", "fd-panel");
      button.setAttribute("aria-selected", String(state.selectedSection === tab.key));
      button.tabIndex = state.selectedSection === tab.key ? 0 : -1;
      button.appendChild(document.createTextNode(tab.label + " "));
      button.appendChild(el(
        "span", "fd-tab-count",
        tab.missing ? "(not compared)" : "(" + tab.count + ")"));
      button.addEventListener("click", function () {
        selectSection(tab.key, false);
        var selectedButton = document.getElementById("fd-tab-" + tab.key);
        if (selectedButton) selectedButton.focus();
      });
      button.addEventListener("keydown", function (event) {
        var nextIndex = null;
        if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
        if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
        if (event.key === "Home") nextIndex = 0;
        if (event.key === "End") nextIndex = tabs.length - 1;
        if (nextIndex === null) return;
        event.preventDefault();
        selectSection(tabs[nextIndex].key, false);
        var nextButton = document.getElementById("fd-tab-" + tabs[nextIndex].key);
        if (nextButton) nextButton.focus();
      });
      els.tabs.appendChild(button);
    });
    els.panel.setAttribute("aria-labelledby", "fd-tab-" + state.selectedSection);
  }

  function selectSection(key, scrollToDiff) {
    state.selectedSection = key;
    state.visible = PAGE_SIZE;
    if (state.data) {
      renderTabs(state.data);
      renderChanges();
    }
    if (scrollToDiff) {
      document.getElementById("fd-diff-heading").scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto" : "smooth",
        block: "start"
      });
    }
  }

  function renderResults(data, focusResults) {
    state.data = data;
    state.selectedSection = "overview";
    state.filter = "all";
    state.query = "";
    state.sort = "ranked";
    state.visible = PAGE_SIZE;
    els.search.value = "";
    els.sort.value = "ranked";

    els.statusCard.hidden = true;
    els.results.hidden = false;
    els.companyEyebrow.textContent =
      (data.ticker || state.ticker) + " · " + (data.form || "SEC") + " vs prior " +
      (data.form || "filing");
    els.resultsHeading.textContent =
      "What changed at " + (data.company_name || data.ticker || state.ticker);
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = [
      generated ? "Compared " + generated : "",
      data.cache_hit ? "served from Filing Diff cache" : "fresh SEC comparison",
      "deterministic paragraph diff — no AI summary"
    ].filter(Boolean).join(" · ");
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(data.ticker || state.ticker);

    renderFilingPair(data);
    renderKpis(data.summary || {});
    var largest = data.summary && data.summary.largest_churn_section;
    els.largest.textContent = largest
      ? "Largest churn: " + largest.label + " — " +
        formatNumber(largest.word_churn) + " words churned (" +
        formatPercent(largest.churn_pct) + " of combined compared words). " +
        "Start with the ranked Overview below, then open that section tab for the full returned set."
      : "No word churn was detected in the compared sections.";
    renderSectionCards(data);
    renderLimitations(data);
    renderTabs(data);
    renderChanges();
    if (focusResults) els.resultsHeading.focus({ preventScroll: false });
  }

  function renderUnavailable(data, focusStatus) {
    state.data = null;
    els.results.hidden = true;
    var reason = data.reason || {};
    var company = data.company_name || data.ticker || state.ticker;
    showStatus(
      "unavailable",
      "Filing Diff unavailable for " + company,
      reason.message || "No comparable filing pair is available for this ticker.",
      "Unavailable",
      true
    );
    if (data.current) {
      var sourceUrl = safeHttpUrl(data.current.url);
      if (sourceUrl) {
        els.status.appendChild(document.createTextNode(
          " Latest relevant filing: " + (data.current.form || "SEC filing") +
          ", period ended " + formatDate(data.current.period_end) +
          ", filed " + formatDate(data.current.filed_date) +
          ", accession " + (data.current.accession || "not stated") + ". "));
        var link = el("a", "", "Open SEC source document ↗");
        link.href = sourceUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        els.status.appendChild(link);
      }
    }
    if (focusStatus) els.statusHeading.focus({ preventScroll: false });
  }

  function renderError(message, focusStatus) {
    state.data = null;
    els.results.hidden = true;
    showStatus(
      "error",
      "Could not load " + state.ticker + " Filing Diff",
      message || "The comparison service did not return a usable result. Retry shortly.",
      "Retry",
      true
    );
    if (focusStatus) els.statusHeading.focus({ preventScroll: false });
  }

  async function loadTicker(ticker, options) {
    options = options || {};
    var normalized = normalizeTicker(ticker);
    if (!TICKER_RE.test(normalized)) {
      state.ticker = normalized || state.ticker;
      renderError(
        "Enter a valid ticker symbol using letters, numbers, a dot, or a hyphen (for example MSFT, AAPL, NVDA, or BRK.B).",
        true
      );
      els.ticker.setAttribute("aria-invalid", "true");
      els.ticker.focus();
      return;
    }
    els.ticker.removeAttribute("aria-invalid");
    state.ticker = normalized;
    els.ticker.value = normalized;
    if (options.push) updateUrl(normalized, false);
    if (options.replace) updateUrl(normalized, true);

    var requestId = ++state.requestId;
    if (state.abortController) state.abortController.abort();
    state.abortController = "AbortController" in window
      ? new AbortController() : null;
    var timeoutId = null;
    if (state.abortController) {
      timeoutId = window.setTimeout(function () {
        state.abortController.abort();
      }, 120000);
    }

    setBusy(true);
    els.results.hidden = true;
    showStatus(
      "loading",
      "Loading " + normalized + " Filing Diff…",
      "Finding the latest comparable SEC filing pair, fetching both primary documents, extracting major sections, and ranking paragraph changes. First load usually takes a few seconds, but can take up to about 90 seconds when EDGAR is throttling and the service retries; cached repeats are faster.",
      "Fetching",
      false
    );

    try {
      var response = await fetch(
        API_BASE + "/filing-diff?ticker=" + encodeURIComponent(normalized),
        {
          headers: { "Accept": "application/json" },
          signal: state.abortController ? state.abortController.signal : undefined
        }
      );
      var data = null;
      try {
        data = await response.json();
      } catch (parseError) {
        data = null;
      }
      if (requestId !== state.requestId) return;
      if (!data || typeof data !== "object") {
        renderError(
          "The comparison service returned an unreadable response (HTTP " +
          response.status + "). Retry shortly.",
          Boolean(options.focus)
        );
        return;
      }
      if (data.status === "ok") {
        renderResults(data, Boolean(options.focus));
      } else if (data.status === "unavailable") {
        renderUnavailable(data, Boolean(options.focus));
      } else {
        var reason = data.reason || {};
        renderError(
          reason.message || data.error ||
            "Filing Diff could not complete this comparison. Retry shortly.",
          Boolean(options.focus)
        );
      }
    } catch (error) {
      if (requestId !== state.requestId) return;
      if (error && error.name === "AbortError") {
        renderError(
          "The SEC comparison timed out after two minutes. This can happen when EDGAR is throttling the service; retry shortly.",
          Boolean(options.focus)
        );
      } else {
        renderError(
          "The browser could not reach the Filing Diff service. Check your connection and retry.",
          Boolean(options.focus)
        );
      }
    } finally {
      if (timeoutId) window.clearTimeout(timeoutId);
      if (requestId === state.requestId) setBusy(false);
    }
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { push: true, focus: true });
  });
  els.ticker.addEventListener("input", function () {
    els.ticker.removeAttribute("aria-invalid");
  });
  document.querySelectorAll(".fd-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"), { push: true, focus: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focus: true });
  });
  els.print.addEventListener("click", function () {
    window.print();
  });
  document.querySelectorAll(".fd-filter").forEach(function (button) {
    button.addEventListener("click", function () {
      state.filter = button.getAttribute("data-filter") || "all";
      state.visible = PAGE_SIZE;
      renderChanges();
    });
  });
  els.search.addEventListener("input", function () {
    state.query = els.search.value.trim();
    state.visible = PAGE_SIZE;
    renderChanges();
  });
  els.sort.addEventListener("change", function () {
    state.sort = els.sort.value;
    state.visible = PAGE_SIZE;
    renderChanges();
  });
  els.showMore.addEventListener("click", function () {
    state.visible += PAGE_SIZE;
    renderChanges();
  });
  window.addEventListener("popstate", function () {
    var params = new URLSearchParams(window.location.search);
    loadTicker(params.get("ticker") || "MSFT", { focus: false });
  });

  var initialParams = new URLSearchParams(window.location.search);
  var initialTicker = normalizeTicker(initialParams.get("ticker") || "MSFT");
  if (!TICKER_RE.test(initialTicker)) initialTicker = "MSFT";
  loadTicker(initialTicker, { replace: !initialParams.get("ticker"), focus: false });
})();

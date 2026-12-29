// Disclosure & Filing Cadence Tracker — how promptly does it file?
//
// Payload strings are untrusted filing metadata. This file therefore
// never assigns payload content through innerHTML: every label, form,
// and accession is inserted with textContent or DOM text nodes, and
// SVG is built with createElementNS. Source links are accepted only
// when they parse as http/https URLs. Lags, gaps, counts, and flags
// come from the backend exactly as computed there; this UI formats
// them and adds no score, verdict, or recommendation. Nulls are
// shown as honest absences, never as zeros.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var els = {
    form: document.getElementById("fc-form"),
    ticker: document.getElementById("fc-ticker"),
    submit: document.getElementById("fc-submit"),
    statusCard: document.getElementById("fc-status-card"),
    statusHeading: document.getElementById("fc-status-heading"),
    statusTag: document.getElementById("fc-status-tag"),
    status: document.getElementById("fc-status"),
    loading: document.getElementById("fc-loading"),
    statusActions: document.getElementById("fc-status-actions"),
    retry: document.getElementById("fc-retry"),
    results: document.getElementById("fc-results"),
    companyEyebrow: document.getElementById("fc-company-eyebrow"),
    resultsHeading: document.getElementById("fc-results-heading"),
    generated: document.getElementById("fc-generated"),
    briefingLink: document.getElementById("fc-briefing-link"),
    insiderLink: document.getElementById("fc-insider-link"),
    diffLink: document.getElementById("fc-diff-link"),
    csv: document.getElementById("fc-csv"),
    copySummary: document.getElementById("fc-copy-summary"),
    copyStatus: document.getElementById("fc-copy-status"),
    print: document.getElementById("fc-print"),
    nonRelianceAlert: document.getElementById("fc-non-reliance-alert"),
    windowLine: document.getElementById("fc-window-line"),
    foreignNote: document.getElementById("fc-foreign-note"),
    kpiGrid: document.getElementById("fc-kpi-grid"),
    trendLine: document.getElementById("fc-trend-line"),
    flagsList: document.getElementById("fc-flags-list"),
    chart: document.getElementById("fc-chart"),
    tableSub: document.getElementById("fc-table-sub"),
    tableCount: document.getElementById("fc-table-count"),
    periodicTbody: document.getElementById("fc-periodic-tbody"),
    periodicEmpty: document.getElementById("fc-periodic-empty"),
    earningsCard: document.getElementById("fc-earnings-card"),
    earningsTbody: document.getElementById("fc-earnings-tbody"),
    earningsEmpty: document.getElementById("fc-earnings-empty"),
    itemsCard: document.getElementById("fc-items-card"),
    itemsSub: document.getElementById("fc-items-sub"),
    itemsTbody: document.getElementById("fc-items-tbody"),
    itemsEmpty: document.getElementById("fc-items-empty"),
    amendmentsTitle: document.getElementById("fc-amendments-title"),
    amendmentsList: document.getElementById("fc-amendments-list"),
    amendmentsEmpty: document.getElementById("fc-amendments-empty"),
    lateTitle: document.getElementById("fc-late-title"),
    lateList: document.getElementById("fc-late-list"),
    lateEmpty: document.getElementById("fc-late-empty"),
    watchNote: document.getElementById("fc-watch-note"),
    foreignCard: document.getElementById("fc-foreign-card"),
    sixkTbody: document.getElementById("fc-sixk-tbody"),
    sixkEmpty: document.getElementById("fc-sixk-empty"),
    frequencySub: document.getElementById("fc-frequency-sub"),
    frequencyTbody: document.getElementById("fc-frequency-tbody"),
    frequencyEmpty: document.getElementById("fc-frequency-empty"),
    limitations: document.getElementById("fc-limitations"),
    sourceLine: document.getElementById("fc-source-line")
  };

  var state = {
    ticker: "MSFT",
    data: null,
    requestId: 0,
    abortController: null
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs, text) {
    var node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        node.setAttribute(key, String(attrs[key]));
      });
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

  function isNum(value) {
    return value !== null && value !== undefined && value !== "" &&
      Number.isFinite(Number(value));
  }

  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function formatDate(value) {
    var match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
    if (!match) return String(value || "—");
    var name = MONTH_NAMES[Number(match[2]) - 1] || match[2];
    return name + " " + Number(match[3]) + ", " + match[1];
  }

  function shortDate(value) {
    var match = /^(\d{4})-(\d{2})/.exec(String(value || ""));
    if (!match) return "—";
    var name = MONTH_NAMES[Number(match[2]) - 1] || match[2];
    return name + " ’" + match[1].slice(2);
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

  function formatDays(value, signed) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    var sign = amount < 0 ? "−" : signed && amount > 0 ? "+" : "";
    var abs = Math.abs(amount);
    var text = Number.isInteger(abs) ? String(abs) : abs.toFixed(1);
    return sign + text + (abs === 1 ? " day" : " days");
  }

  function safeHttpUrl(value) {
    try {
      var url = new URL(String(value || ""));
      return url.protocol === "http:" || url.protocol === "https:"
        ? url.href : "";
    } catch (error) {
      return "";
    }
  }

  function sourceLink(url, label) {
    var safe = safeHttpUrl(url);
    if (!safe) return null;
    var link = el("a", "fc-src-link", label);
    link.href = safe;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function sourceCell(row) {
    var td = el("td");
    var doc = sourceLink(row && row.url, "SEC filing");
    var index = sourceLink(row && row.index_url, "Index");
    if (doc) td.appendChild(doc);
    if (doc && index) td.appendChild(document.createTextNode(" · "));
    if (index) td.appendChild(index);
    if (!doc && !index) td.appendChild(el("span", "fc-cell-na", "—"));
    if (row && row.accession) {
      td.appendChild(el("span", "fc-cell-sub", row.accession));
    }
    return td;
  }

  function normalizeTicker(value) {
    return String(value || "").trim().toUpperCase();
  }

  function setBusy(isBusy) {
    els.submit.disabled = isBusy;
    els.submit.textContent = isBusy ? "Tracking…" : "Track Cadence";
    els.loading.hidden = !isBusy;
    els.statusCard.setAttribute("aria-busy", String(isBusy));
  }

  function showStatus(kind, heading, message, tagText, showActions, hideRetry) {
    els.statusCard.hidden = false;
    els.statusCard.classList.remove("is-error", "is-unavailable");
    if (kind === "error") els.statusCard.classList.add("is-error");
    if (kind === "unavailable") els.statusCard.classList.add("is-unavailable");
    els.statusHeading.textContent = heading;
    els.status.textContent = message;
    els.statusTag.textContent = tagText;
    els.statusActions.hidden = !showActions;
    els.retry.hidden = Boolean(hideRetry);
  }

  function updateUrl(ticker, replace) {
    var url = new URL(window.location.href);
    url.searchParams.set("ticker", ticker);
    if (replace) window.history.replaceState({}, "", url);
    else window.history.pushState({}, "", url);
  }

  function kpiCard(value, label, sub, isNa) {
    var card = el("div", "fc-kpi" + (isNa ? " is-na" : ""));
    card.appendChild(el("strong", "", value));
    card.appendChild(el("span", "fc-kpi-label", label));
    if (sub) card.appendChild(el("span", "fc-kpi-sub", sub));
    return card;
  }

  function renderNonRelianceAlert(data) {
    clear(els.nonRelianceAlert);
    var section = data.non_reliance || {};
    var listed = Array.isArray(section.listed) ? section.listed : [];
    if (!section.count_in_recent_feed || !listed.length) {
      els.nonRelianceAlert.hidden = true;
      return;
    }
    var latest = listed[0];
    var box = el("div", "fc-alert");
    box.setAttribute("role", "alert");
    box.appendChild(el("strong", "",
      "Non-reliance notice on file — 8-K Item 4.02"));
    var text = section.count_in_recent_feed +
      " Item 4.02 filing(s) in the recent feed; newest filed " +
      formatDate(latest.filed_date) +
      ". Item 4.02 means previously issued financial statements " +
      "should no longer be relied upon. Read it before trusting " +
      "older numbers: ";
    box.appendChild(document.createTextNode(text));
    var link = sourceLink(latest.url, "open the newest Item 4.02 filing");
    if (link) box.appendChild(link);
    box.appendChild(document.createTextNode("."));
    els.nonRelianceAlert.appendChild(box);
    els.nonRelianceAlert.hidden = false;
  }

  function renderWindowLine(data) {
    var win = data.window || {};
    var summary = data.summary || {};
    var parts = [];
    if (data.filer_kind === "foreign") {
      parts.push("Foreign private issuer view: " +
        (summary.periodic_shown || 0) +
        " annual report(s) (20-F/40-F) and the 6-K rhythm — " +
        "no quarterly lag is claimed.");
    } else {
      parts.push("Last " + (summary.periodic_shown || 0) +
        " periodic reports (10-Q/10-K) from the SEC submissions feed");
      if (isNum(summary.median_lag_days)) {
        parts.push("typical (median) lag " +
          formatDays(summary.median_lag_days));
      }
      if (isNum(summary.median_earnings_gap_days)) {
        parts.push("typical earnings-release gap " +
          formatDays(summary.median_earnings_gap_days) +
          " across " + (summary.earnings_releases_matched || 0) +
          " matched releases");
      }
    }
    parts.push((win.recent_filings_scanned || 0) +
      " filings scanned in the recent feed" +
      (win.oldest_filing_scanned
        ? ", oldest filed " + formatDate(win.oldest_filing_scanned)
        : ""));
    if (win.history_may_be_truncated) {
      parts.push("older history sits in SEC archive files that " +
        "are not fetched, so “in the recent feed” counts may " +
        "understate older history");
    }
    els.windowLine.textContent = parts.join(" · ") + ".";
  }

  function renderForeignNote(data) {
    if (data.filer_kind !== "foreign" || !data.foreign) {
      els.foreignNote.hidden = true;
      els.foreignNote.textContent = "";
      return;
    }
    els.foreignNote.textContent = data.foreign.basis || "";
    els.foreignNote.hidden = false;
  }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var s = data.summary || {};
    var foreign = data.filer_kind === "foreign";
    els.kpiGrid.appendChild(kpiCard(
      isNum(s.median_lag_days) ? formatDays(s.median_lag_days) : "Not available",
      foreign ? "Typical annual-report lag" : "Typical (median) lag",
      foreign
        ? "20-F/40-F period end to filed, across " +
          (s.periodic_shown || 0) + " annual report(s) shown."
        : "Across the " + (s.periodic_shown || 0) +
          " periodic reports shown; 10-Q median " +
          formatDays(s.median_lag_10q_days) + ", 10-K median " +
          formatDays(s.median_lag_10k_days) + ".",
      !isNum(s.median_lag_days)));
    els.kpiGrid.appendChild(kpiCard(
      isNum(s.latest_lag_days) ? formatDays(s.latest_lag_days) : "Not available",
      "Latest report lag",
      isNum(s.min_lag_days) && isNum(s.max_lag_days)
        ? "Range across reports shown: " + formatDays(s.min_lag_days) +
          " to " + formatDays(s.max_lag_days) + "."
        : "No periodic report lag could be measured.",
      !isNum(s.latest_lag_days)));
    if (foreign && data.foreign) {
      els.kpiGrid.appendChild(kpiCard(
        String(data.foreign.sixk_count_trailing_12m || 0),
        "6-Ks trailing 12 months",
        "Median gap between 6-Ks " +
          formatDays(data.foreign.sixk_median_gap_days) +
          "; last 6-K " + formatDays(data.foreign.days_since_last_6k) +
          " ago.",
        false));
    } else {
      els.kpiGrid.appendChild(kpiCard(
        isNum(s.median_earnings_gap_days)
          ? formatDays(s.median_earnings_gap_days) : "Not available",
        "Typical earnings-release gap",
        "Period end to Item 2.02 release, across " +
          (s.earnings_releases_matched || 0) + " matched releases. " +
          "Unmatched releases carry no invented gap.",
        !isNum(s.median_earnings_gap_days)));
    }
    els.kpiGrid.appendChild(kpiCard(
      isNum(s.days_since_last_filing)
        ? formatDays(s.days_since_last_filing) : "Not available",
      "Since last filing of any kind",
      s.last_filing_date
        ? "Newest filing: " + (s.last_filing_form || "filing") +
          " filed " + formatDate(s.last_filing_date) + ". " +
          (s.filings_trailing_12m || 0) +
          " filings trailing 12 months."
        : "No dated filing in the recent feed.",
      !isNum(s.days_since_last_filing)));
  }

  function renderTrendLine(data) {
    var trend = (data.summary || {}).trend || {};
    if (data.filer_kind === "foreign" ||
        trend.direction === "unavailable" || !trend.direction) {
      els.trendLine.hidden = true;
      els.trendLine.textContent = "";
      return;
    }
    var words = {
      faster: "Filing faster than its own earlier history",
      slower: "Filing slower than its own earlier history",
      broadly_stable: "Lag broadly stable against its own earlier history"
    };
    els.trendLine.textContent =
      (words[trend.direction] || trend.direction) +
      ": median lag of the newest " + trend.recent_n +
      " reports is " + formatDays(trend.recent_median_days) +
      " vs " + formatDays(trend.earlier_median_days) +
      " for the next " + trend.earlier_n + " (" +
      formatDays(trend.delta_days, true) +
      "; a move under 3 days is called broadly stable).";
    els.trendLine.hidden = false;
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = Array.isArray(data.flags) ? data.flags : [];
    if (!flags.length) {
      var empty = el("div", "fc-empty");
      empty.appendChild(el("strong", "", "No flag fired. "));
      empty.appendChild(document.createTextNode(
        "None of the fixed thresholds on this page was crossed in " +
        "the metadata shown. That is a statement about these " +
        "thresholds, not a clean bill of health — the report " +
        "table and 8-K mix still deserve a read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var item = el("article",
        "fc-flag" + (flag.severity === "prominent" ? " is-prominent" : ""));
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "fc-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        var q = el("p", "fc-flag-question");
        q.appendChild(el("b", "", "Ask: "));
        q.appendChild(document.createTextNode(flag.question));
        item.appendChild(q);
      }
      els.flagsList.appendChild(item);
    });
  }

  function renderChart(data) {
    clear(els.chart);
    var reports = (Array.isArray(data.periodic_reports)
      ? data.periodic_reports.slice() : []).reverse();
    var withLag = reports.filter(function (r) { return isNum(r.lag_days); });
    if (!withLag.length) {
      els.chart.appendChild(el("p", "fc-chart-note",
        "No periodic-report lag could be measured for this filer, " +
        "so there is no chart — the tables below carry what the " +
        "feed does show."));
      return;
    }
    var width = 760;
    var height = 300;
    var padL = 44;
    var padR = 16;
    var padT = 18;
    var padB = 46;
    var plotW = width - padL - padR;
    var plotH = height - padT - padB;
    var maxLag = Math.max.apply(null, withLag.map(function (r) {
      return Number(r.lag_days);
    }));
    var medianLag = (data.summary || {}).median_lag_days;
    var yMax = Math.max(10, Math.ceil(maxLag * 1.15 / 10) * 10);
    function y(value) {
      return padT + plotH - (Number(value) / yMax) * plotH;
    }
    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      width: width, height: height, role: "presentation",
      "aria-hidden": "true", focusable: "false"
    });
    // Gridlines at quarters of the scale.
    [0, 0.25, 0.5, 0.75, 1].forEach(function (frac) {
      var value = yMax * frac;
      var gy = y(value);
      svg.appendChild(svgEl("line", {
        x1: padL, x2: width - padR, y1: gy, y2: gy,
        "class": frac === 0 ? "fc-svg-zero" : "fc-svg-grid"
      }));
      svg.appendChild(svgEl("text", {
        x: padL - 8, y: gy + 4, "text-anchor": "end",
        "class": "fc-svg-axis-label"
      }, String(Math.round(value))));
    });
    svg.appendChild(svgEl("text", {
      x: padL - 8, y: padT - 6, "text-anchor": "end",
      "class": "fc-svg-axis-label"
    }, "days"));
    var slot = plotW / withLag.length;
    var barW = Math.min(44, slot * 0.62);
    withLag.forEach(function (report, i) {
      var cx = padL + slot * i + slot / 2;
      var lag = Number(report.lag_days);
      var annual = report.form === "10-K" ||
        report.form === "20-F" || report.form === "40-F";
      var bar = svgEl("rect", {
        x: cx - barW / 2, y: y(lag), width: barW,
        height: Math.max(2, y(0) - y(lag)), rx: 4,
        "class": annual ? "fc-bar-lag-annual" : "fc-bar-lag"
      });
      var title = svgEl("title", {},
        report.form + " period end " + report.report_date +
        ", filed " + report.filed_date + ", lag " + lag + " days" +
        (report.earnings_release
          ? "; earnings release " + report.earnings_release.filed_date +
            " (" + report.earnings_release.gap_days + " days)"
          : "; no matched Item 2.02 release"));
      bar.appendChild(title);
      svg.appendChild(bar);
      svg.appendChild(svgEl("text", {
        x: cx, y: y(lag) - 6, "text-anchor": "middle",
        "class": "fc-svg-axis-label"
      }, String(lag)));
      var release = report.earnings_release;
      if (release && isNum(release.gap_days)) {
        var dot = svgEl("circle", {
          cx: cx, cy: y(release.gap_days), r: 5.5,
          "class": "fc-marker-release"
        });
        dot.appendChild(svgEl("title", {},
          "Earnings release filed " + release.filed_date +
          ", " + release.gap_days + " days after period end"));
        svg.appendChild(dot);
      }
      svg.appendChild(svgEl("text", {
        x: cx, y: height - padB + 18, "text-anchor": "middle",
        "class": "fc-svg-quarter-label"
      }, shortDate(report.report_date)));
      svg.appendChild(svgEl("text", {
        x: cx, y: height - padB + 34, "text-anchor": "middle",
        "class": "fc-svg-quarter-label"
      }, report.form));
    });
    if (isNum(medianLag)) {
      svg.appendChild(svgEl("line", {
        x1: padL, x2: width - padR,
        y1: y(medianLag), y2: y(medianLag),
        "class": "fc-svg-refline"
      }));
      svg.appendChild(svgEl("text", {
        x: width - padR, y: y(medianLag) - 6, "text-anchor": "end",
        "class": "fc-svg-axis-label"
      }, "median " + medianLag + "d"));
    }
    els.chart.appendChild(svg);
  }

  function renderPeriodicTable(data) {
    clear(els.periodicTbody);
    var reports = Array.isArray(data.periodic_reports)
      ? data.periodic_reports : [];
    els.periodicEmpty.hidden = reports.length > 0;
    if (!reports.length) {
      els.periodicEmpty.textContent = "";
      els.periodicEmpty.appendChild(el("strong", "",
        "No periodic reports in the recent feed. "));
      els.periodicEmpty.appendChild(document.createTextNode(
        "That absence is shown, not filled in — see the " +
        "frequency table for what this filer does file."));
    }
    els.tableCount.textContent = reports.length
      ? reports.length + " report(s), newest first. Lag is " +
        "calendar days from period end to filed date."
      : "";
    reports.forEach(function (report) {
      var tr = el("tr");
      var nameTd = el("td");
      nameTd.appendChild(el("span", "fc-cell-name", report.form || "—"));
      if (report.form_label && report.form_label !== report.form) {
        nameTd.appendChild(el("span", "fc-cell-sub",
          report.form_label.replace(/\s*\([^)]*\)\s*$/, "")));
      }
      tr.appendChild(nameTd);
      tr.appendChild(el("td", "", formatDate(report.report_date)));
      tr.appendChild(el("td", "", formatDate(report.filed_date)));
      tr.appendChild(el("td", "fc-num", formatDays(report.lag_days)));
      tr.appendChild(el("td", "fc-num",
        isNum(report.lag_vs_median_days)
          ? formatDays(report.lag_vs_median_days, true) : "—"));
      var release = report.earnings_release;
      var releaseTd = el("td");
      if (release) {
        var link = sourceLink(release.url, formatDate(release.filed_date));
        if (link) releaseTd.appendChild(link);
        else releaseTd.appendChild(document.createTextNode(
          formatDate(release.filed_date)));
        releaseTd.appendChild(el("span", "fc-cell-sub",
          formatDays(release.days_before_periodic_filed) +
          " before this report was filed"));
      } else {
        releaseTd.appendChild(el("span", "fc-cell-na",
          data.filer_kind === "foreign"
            ? "— (6-Ks carry no item codes)"
            : "No Item 2.02 match"));
      }
      tr.appendChild(releaseTd);
      tr.appendChild(el("td", "fc-num",
        release ? formatDays(release.gap_days) : "—"));
      tr.appendChild(sourceCell(report));
      els.periodicTbody.appendChild(tr);
    });
  }

  function renderEarningsTable(data) {
    clear(els.earningsTbody);
    var releases = Array.isArray(data.earnings_releases)
      ? data.earnings_releases : [];
    var foreign = data.filer_kind === "foreign";
    els.earningsCard.hidden = foreign;
    if (foreign) return;
    els.earningsEmpty.hidden = releases.length > 0;
    if (!releases.length) {
      els.earningsEmpty.textContent = "";
      els.earningsEmpty.appendChild(el("strong", "",
        "No Item 2.02 earnings releases in the recent feed. "));
      els.earningsEmpty.appendChild(document.createTextNode(
        "This filer may furnish results under Item 7.01/8.01, " +
        "or not announce by 8-K at all — the 8-K item mix below " +
        "shows what it does file."));
    }
    releases.forEach(function (release) {
      var tr = el("tr");
      tr.appendChild(el("td", "", formatDate(release.filed_date)));
      tr.appendChild(el("td", "",
        release.matched_period_end
          ? formatDate(release.matched_period_end) +
            (release.matched_form
              ? " (" + release.matched_form + ")" : "")
          : "Unmatched — no period end claimed"));
      tr.appendChild(el("td", "fc-num", formatDays(release.gap_days)));
      var items = (release.items || []).map(function (item) {
        return item.code;
      }).join(", ");
      tr.appendChild(el("td", "", items || "—"));
      tr.appendChild(sourceCell(release));
      els.earningsTbody.appendChild(tr);
    });
  }

  function renderItemsTable(data) {
    clear(els.itemsTbody);
    var mix = data.eightk_items_12m || {};
    var items = Array.isArray(mix.items) ? mix.items : [];
    var foreign = data.filer_kind === "foreign";
    els.itemsCard.hidden = foreign;
    if (foreign) return;
    if (mix.basis) els.itemsSub.textContent = mix.basis;
    els.itemsEmpty.hidden = items.length > 0;
    if (!items.length) {
      els.itemsEmpty.textContent = "";
      els.itemsEmpty.appendChild(el("strong", "",
        "No 8-Ks trailing 12 months. "));
      els.itemsEmpty.appendChild(document.createTextNode(
        "Either this filer files no current reports, or the " +
        "recent feed does not reach them — the window line " +
        "above names the oldest filing scanned."));
    }
    var total = mix.total_8k_filings || 0;
    var maxCount = items.reduce(function (acc, item) {
      return Math.max(acc, item.count || 0);
    }, 0);
    items.forEach(function (item) {
      var tr = el("tr");
      tr.appendChild(el("td", "fc-item-code", item.code));
      var labelTd = el("td", "", item.label || "");
      if (item.count_in_amendments) {
        labelTd.appendChild(el("span", "fc-cell-sub",
          item.count_in_amendments + " of these in 8-K/A amendments"));
      }
      tr.appendChild(labelTd);
      tr.appendChild(el("td", "fc-num", String(item.count)));
      var shareTd = el("td");
      var track = el("span", "fc-count-bar-track");
      track.setAttribute("aria-hidden", "true");
      var fill = el("span", "fc-count-bar-fill");
      fill.style.width = (maxCount
        ? Math.max(3, (item.count / maxCount) * 100) : 0) + "%";
      track.appendChild(fill);
      shareTd.appendChild(track);
      shareTd.appendChild(el("span", "fc-cell-sub",
        total ? Math.round((item.count / total) * 100) +
          "% of " + total + " 8-K/8-K/A filings" : ""));
      tr.appendChild(shareTd);
      var exampleTd = el("td");
      var link = sourceLink(item.latest_url,
        formatDate(item.latest_filed_date));
      if (link) exampleTd.appendChild(link);
      else exampleTd.appendChild(document.createTextNode(
        formatDate(item.latest_filed_date)));
      exampleTd.appendChild(el("span", "fc-cell-sub",
        "newest example"));
      tr.appendChild(exampleTd);
      els.itemsTbody.appendChild(tr);
    });
  }

  function renderWatchList(listEl, emptyEl, section, emptyTitle, emptyText) {
    clear(listEl);
    var listed = section && Array.isArray(section.listed)
      ? section.listed : [];
    emptyEl.hidden = listed.length > 0;
    if (!listed.length) {
      emptyEl.textContent = "";
      emptyEl.appendChild(el("strong", "", emptyTitle));
      emptyEl.appendChild(document.createTextNode(emptyText));
      return;
    }
    listed.forEach(function (row) {
      var li = el("li");
      li.appendChild(el("b", "",
        (row.form || "Filing") + " · " + formatDate(row.filed_date)));
      var detail = [];
      if (row.report_date) {
        detail.push("period end " + formatDate(row.report_date));
      }
      var itemText = (row.items || []).map(function (item) {
        return "Item " + item.code + " — " + item.label;
      }).join("; ");
      if (itemText) detail.push(itemText);
      if (detail.length) {
        li.appendChild(el("span", "fc-coverage-note",
          detail.join(" · ")));
      }
      var doc = sourceLink(row.url, "SEC filing");
      var index = sourceLink(row.index_url, "Index");
      var links = el("span", "fc-coverage-note");
      if (doc) links.appendChild(doc);
      if (doc && index) links.appendChild(document.createTextNode(" · "));
      if (index) links.appendChild(index);
      if (doc || index) li.appendChild(links);
      listEl.appendChild(li);
    });
  }

  function renderWatch(data) {
    var amendments = data.amendments || {};
    var late = data.late_notices || {};
    var nonReliance = data.non_reliance || {};
    els.amendmentsTitle.textContent = "Amendments — " +
      (amendments.count_trailing_12m || 0) + " trailing 12 months, " +
      (amendments.count_in_recent_feed || 0) + " in the recent feed";
    els.lateTitle.textContent = "Late-filing notices — " +
      (late.count_trailing_12m || 0) + " trailing 12 months, " +
      (late.count_in_recent_feed || 0) + " in the recent feed";
    renderWatchList(els.amendmentsList, els.amendmentsEmpty, amendments,
      "No amendments in the recent feed. ",
      "No 10-Q/A, 10-K/A, or 8-K/A appears in the filings scanned.");
    renderWatchList(els.lateList, els.lateEmpty, late,
      "No late-filing notices in the recent feed. ",
      "No NT 10-Q or NT 10-K appears in the filings scanned.");
    var notes = [];
    if (amendments.listed_capped) {
      notes.push("Amendment list shows the newest 12 only.");
    }
    if (late.listed_capped) {
      notes.push("Late-notice list shows the newest 12 only.");
    }
    notes.push("Item 4.02 non-reliance filings in the recent feed: " +
      (nonReliance.count_in_recent_feed || 0) +
      (nonReliance.count_in_recent_feed
        ? " — flagged prominently above."
        : "."));
    els.watchNote.textContent = notes.join(" ");
  }

  function renderForeign(data) {
    var foreign = data.filer_kind === "foreign" && data.foreign;
    els.foreignCard.hidden = !foreign;
    if (!foreign) return;
    clear(els.sixkTbody);
    var rows = Array.isArray(data.foreign.sixk_latest)
      ? data.foreign.sixk_latest : [];
    els.sixkEmpty.hidden = rows.length > 0;
    if (!rows.length) {
      els.sixkEmpty.textContent = "";
      els.sixkEmpty.appendChild(el("strong", "",
        "No 6-Ks in the recent feed. "));
      els.sixkEmpty.appendChild(document.createTextNode(
        "Annual reports and frequency above are what the feed shows."));
    }
    rows.forEach(function (row) {
      var tr = el("tr");
      tr.appendChild(el("td", "", formatDate(row.filed_date)));
      tr.appendChild(el("td", "",
        row.primary_doc_description || "—"));
      tr.appendChild(sourceCell(row));
      els.sixkTbody.appendChild(tr);
    });
  }

  function renderFrequency(data) {
    clear(els.frequencyTbody);
    var freq = data.frequency_12m || {};
    var groups = (Array.isArray(freq.groups) ? freq.groups : [])
      .filter(function (g) { return g.count > 0; });
    if (freq.basis) {
      els.frequencySub.textContent = freq.basis +
        " Window: " + formatDate(freq.from) + " to " +
        formatDate(freq.to) + " · " + (freq.total || 0) +
        " filings in total.";
    }
    els.frequencyEmpty.hidden = groups.length > 0;
    if (!groups.length) {
      els.frequencyEmpty.textContent = "";
      els.frequencyEmpty.appendChild(el("strong", "",
        "No filings trailing 12 months. "));
      els.frequencyEmpty.appendChild(document.createTextNode(
        "The recent feed holds nothing dated inside the window."));
    }
    groups.forEach(function (group) {
      var tr = el("tr");
      tr.appendChild(el("td", "", group.label));
      tr.appendChild(el("td", "fc-num", String(group.count)));
      var formsText = (group.forms || []).map(function (f) {
        return f.form + " ×" + f.count;
      }).join(", ");
      tr.appendChild(el("td", "fc-freq-forms", formsText || "—"));
      var latestTd = el("td");
      var latest = group.latest || {};
      var link = sourceLink(latest.url,
        (latest.form || "Filing") + " · " +
        formatDate(latest.filed_date));
      if (link) latestTd.appendChild(link);
      else latestTd.appendChild(document.createTextNode("—"));
      tr.appendChild(latestTd);
      els.frequencyTbody.appendChild(tr);
    });
  }

  function renderLimitations(data) {
    clear(els.limitations);
    (data.limitations || []).forEach(function (note) {
      els.limitations.appendChild(el("li", "", note));
    });
    var source = data.source || {};
    clear(els.sourceLine);
    els.sourceLine.appendChild(document.createTextNode(
      "Source: " + (source.description || "SEC EDGAR submissions feed.")));
    var feed = sourceLink(source.submissions_url, "Submissions feed (JSON)");
    if (feed) {
      els.sourceLine.appendChild(document.createTextNode(" "));
      els.sourceLine.appendChild(feed);
      els.sourceLine.appendChild(document.createTextNode("."));
    }
    els.sourceLine.appendChild(document.createTextNode(
      " Method: "));
    var method = el("a", "", "methodology — Filing Cadence");
    method.href = "methodology#filing-cadence";
    els.sourceLine.appendChild(method);
    els.sourceLine.appendChild(document.createTextNode("."));
  }

  function renderResults(data, focusResults) {
    state.data = data;
    els.results.hidden = false;
    var ticker = data.ticker || state.ticker;
    var name = data.company_name || ticker;
    els.companyEyebrow.textContent = "Filing Cadence · " + ticker +
      (data.filer_kind === "foreign" ? " · foreign filer" : "");
    els.resultsHeading.textContent = name + " (" + ticker + ")";
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = generated
      ? "Computed " + generated + " from the SEC EDGAR submissions feed."
      : "Computed from the SEC EDGAR submissions feed.";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.insiderLink.href = "insider-radar?ticker=" +
      encodeURIComponent(ticker);
    els.diffLink.href = "filing-diff?ticker=" +
      encodeURIComponent(ticker);
    renderNonRelianceAlert(data);
    renderWindowLine(data);
    renderForeignNote(data);
    renderKpis(data);
    renderTrendLine(data);
    renderFlags(data);
    renderChart(data);
    renderPeriodicTable(data);
    renderEarningsTable(data);
    renderItemsTable(data);
    renderWatch(data);
    renderForeign(data);
    renderFrequency(data);
    renderLimitations(data);
    if (focusResults) els.resultsHeading.focus();
  }

  function renderUnavailable(data, focusStatus) {
    state.data = data;
    els.results.hidden = true;
    showStatus("unavailable",
      "Filing Cadence unavailable for " +
        (data.ticker || state.ticker),
      data.error || "No periodic filing history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Filing Cadence could not load",
      message, "Error", true, false);
    if (focusStatus) els.statusHeading.focus();
  }

  function csvCell(value) {
    var text = value === null || value === undefined ? "" : String(value);
    if (/^[=+\-@]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function downloadCsv() {
    var data = state.data;
    if (!data) return;
    var lines = [];
    lines.push(["section", "form", "period_end", "filed_date",
      "lag_days", "lag_vs_median_days", "earnings_release_filed",
      "earnings_gap_days", "items", "accession", "url",
      "index_url"].map(csvCell).join(","));
    (data.periodic_reports || []).forEach(function (r) {
      var release = r.earnings_release || {};
      lines.push(["periodic", r.form, r.report_date, r.filed_date,
        r.lag_days, r.lag_vs_median_days, release.filed_date || "",
        release.gap_days === undefined ? "" : release.gap_days,
        "", r.accession, r.url, r.index_url].map(csvCell).join(","));
    });
    (data.earnings_releases || []).forEach(function (r) {
      lines.push(["earnings_release", r.form,
        r.matched_period_end || "", r.filed_date, "", "", "",
        r.gap_days === null || r.gap_days === undefined ? "" : r.gap_days,
        (r.items || []).map(function (i) { return i.code; }).join(" "),
        r.accession, r.url, r.index_url].map(csvCell).join(","));
    });
    [["amendment", data.amendments], ["late_notice", data.late_notices],
     ["non_reliance", data.non_reliance]].forEach(function (pair) {
      var listed = (pair[1] && pair[1].listed) || [];
      listed.forEach(function (r) {
        lines.push([pair[0], r.form, r.report_date, r.filed_date,
          "", "", "", "",
          (r.items || []).map(function (i) { return i.code; }).join(" "),
          r.accession, r.url, r.index_url].map(csvCell).join(","));
      });
    });
    if (data.foreign) {
      (data.foreign.sixk_latest || []).forEach(function (r) {
        lines.push(["sixk", r.form, r.report_date, r.filed_date,
          "", "", "", "", "", r.accession, r.url,
          r.index_url].map(csvCell).join(","));
      });
    }
    var blob = new Blob(["\ufeff" + lines.join("\r\n")],
      { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = (data.ticker || state.ticker) + "-filing-cadence.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function summaryText() {
    var data = state.data;
    if (!data || !data.summary) return "";
    var s = data.summary;
    var trend = s.trend || {};
    var lines = [
      "Filing Cadence — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")" +
        (data.filer_kind === "foreign" ? " [foreign filer view]" : ""),
      "Typical (median) periodic-report lag: " +
        formatDays(s.median_lag_days) + " · latest " +
        formatDays(s.latest_lag_days) + " · trend " +
        (trend.direction || "unavailable") +
        (isNum(trend.delta_days)
          ? " (" + formatDays(trend.delta_days, true) + ")" : ""),
      "Typical earnings-release gap: " +
        formatDays(s.median_earnings_gap_days) + " across " +
        (s.earnings_releases_matched || 0) + " matched releases",
      "Days since last filing: " +
        formatDays(s.days_since_last_filing) + " (" +
        (s.last_filing_form || "—") + " filed " +
        formatDate(s.last_filing_date) + ") · " +
        (s.filings_trailing_12m || 0) + " filings trailing 12 months",
      "Amendments trailing 12m: " +
        (s.amendments_trailing_12m || 0) +
        " · late notices trailing 12m: " +
        (s.late_notices_trailing_12m || 0) +
        " · Item 4.02 in recent feed: " +
        (s.non_reliance_in_recent_feed || 0),
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR submissions feed via " +
        "https://earningsbrief.pages.dev/filing-cadence?ticker=" +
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
    } else {
      done(false);
    }
  }

  function loadTicker(rawTicker, options) {
    options = options || {};
    var normalized = normalizeTicker(rawTicker);
    if (!TICKER_RE.test(normalized)) {
      renderError("Enter a valid ticker symbol — letters, numbers, " +
        "dots, and hyphens only, up to 10 characters.", true);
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
    showStatus("", "Loading Filing Cadence for " + normalized + "…",
      "Fetching the SEC submissions feed and measuring " +
      "periodic-report lag, earnings-release gaps, and filing " +
      "frequency. First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/filing-cadence?ticker=" +
        encodeURIComponent(normalized), {
          headers: { "Accept": "application/json" },
          signal: controller ? controller.signal : undefined
        })
      .then(function (response) {
        return response.json().then(function (data) {
          return { ok: response.ok, status: response.status, data: data };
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
          renderError("The Filing Cadence service returned an " +
            "unreadable response. Retry shortly.", true);
          return;
        }
        if (data.status === "ok") {
          els.statusCard.hidden = true;
          renderResults(data, Boolean(options.focusResults));
        } else if (data.status === "unavailable") {
          renderUnavailable(data, true);
        } else {
          renderError(data.error ||
            "Filing Cadence could not complete this scan. " +
            "Retry shortly.", true);
        }
      })
      .catch(function (error) {
        if (requestId !== state.requestId) return;
        window.clearTimeout(timer);
        setBusy(false);
        if (error && error.name === "AbortError" && !timedOut) return;
        renderError(timedOut
          ? "SEC EDGAR took too long to respond. Retry shortly — " +
            "repeat views are cached for an hour."
          : "The Filing Cadence service could not be reached. " +
            "Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".fc-quick-btn").forEach(function (button) {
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
  els.print.addEventListener("click", function () { window.print(); });

  window.addEventListener("popstate", function () {
    var params = new URLSearchParams(window.location.search);
    loadTicker(params.get("ticker") || "MSFT", { skipUrl: true });
  });

  var initialParams = new URLSearchParams(window.location.search);
  var initialTicker = normalizeTicker(initialParams.get("ticker") || "MSFT");
  loadTicker(TICKER_RE.test(initialTicker) ? initialTicker : "MSFT",
    { replaceUrl: true });
})();

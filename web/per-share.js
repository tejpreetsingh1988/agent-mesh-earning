// Per-Share & Dilution Anatomy — what does one share own?
//
// Payload strings are untrusted filing text. This file therefore never
// assigns payload content through innerHTML: every label, note, tag,
// and accession is inserted with textContent or DOM text nodes, and
// SVG is built with createElementNS. Source links are accepted only
// when they parse as http/https URLs. Derived figures and flags come
// from the backend exactly as computed there; this UI formats them
// and adds no score, verdict, or recommendation. Nulls are shown as
// honest absences, never as zeros.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var METRIC_LABELS = {
    eps_diluted: "Diluted EPS (quarter)",
    eps_basic: "Basic EPS (quarter)",
    shares_diluted: "Weighted-average diluted shares (quarter)",
    shares_basic: "Weighted-average basic shares (quarter)",
    revenue: "Revenue (quarter)",
    operating_cash_flow: "Operating cash flow (quarter)",
    capex: "Capital expenditure (quarter)",
    share_based_compensation: "Stock-based compensation (quarter)",
    dividends_per_share_declared: "Dividends declared per share (quarter)",
    equity: "Shareholders' equity (period end)",
    shares_outstanding: "Shares outstanding (period end)",
    shares_outstanding_cover: "Shares outstanding (DEI cover page)"
  };
  var METRIC_ORDER = Object.keys(METRIC_LABELS);
  var SHARE_METRICS = {
    shares_diluted: true, shares_basic: true,
    shares_outstanding: true, shares_outstanding_cover: true
  };
  var PER_SHARE_METRICS = {
    eps_diluted: true, eps_basic: true,
    dividends_per_share_declared: true
  };

  var els = {
    form: document.getElementById("ps-form"),
    ticker: document.getElementById("ps-ticker"),
    submit: document.getElementById("ps-submit"),
    statusCard: document.getElementById("ps-status-card"),
    statusHeading: document.getElementById("ps-status-heading"),
    statusTag: document.getElementById("ps-status-tag"),
    status: document.getElementById("ps-status"),
    loading: document.getElementById("ps-loading"),
    statusActions: document.getElementById("ps-status-actions"),
    retry: document.getElementById("ps-retry"),
    results: document.getElementById("ps-results"),
    companyEyebrow: document.getElementById("ps-company-eyebrow"),
    resultsHeading: document.getElementById("ps-results-heading"),
    generated: document.getElementById("ps-generated"),
    briefingLink: document.getElementById("ps-briefing-link"),
    marginLink: document.getElementById("ps-margin-link"),
    cashflowLink: document.getElementById("ps-cashflow-link"),
    csv: document.getElementById("ps-csv"),
    copySummary: document.getElementById("ps-copy-summary"),
    copyStatus: document.getElementById("ps-copy-status"),
    print: document.getElementById("ps-print"),
    windowLine: document.getElementById("ps-window-line"),
    kpiGrid: document.getElementById("ps-kpi-grid"),
    priorLine: document.getElementById("ps-prior-line"),
    flagsList: document.getElementById("ps-flags-list"),
    chart: document.getElementById("ps-chart"),
    tableCount: document.getElementById("ps-table-count"),
    quarterTbody: document.getElementById("ps-quarter-tbody"),
    quarterEmpty: document.getElementById("ps-quarter-empty"),
    provToggle: document.getElementById("ps-prov-toggle"),
    coverageAvailable: document.getElementById("ps-coverage-available"),
    coverageAvailableEmpty: document.getElementById("ps-coverage-available-empty"),
    coverageMissing: document.getElementById("ps-coverage-missing"),
    coverageMissingEmpty: document.getElementById("ps-coverage-missing-empty"),
    limitations: document.getElementById("ps-limitations"),
    sourceLine: document.getElementById("ps-source-line")
  };

  var state = {
    ticker: "MSFT",
    data: null,
    order: "newest",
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

  function metricValue(quarter, key) {
    var metric = quarter && quarter.metrics ? quarter.metrics[key] : null;
    return metric && isNum(metric.value) ? Number(metric.value) : null;
  }

  function derivedValue(quarter, key) {
    var derived = quarter && quarter.derived ? quarter.derived : {};
    return isNum(derived[key]) ? Number(derived[key]) : null;
  }

  function formatMoneyCompact(value) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    var abs = Math.abs(amount);
    var sign = amount < 0 ? "−" : "";
    if (abs >= 1000) {
      return sign + new Intl.NumberFormat("en-CA", {
        style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
        notation: "compact", maximumFractionDigits: 2
      }).format(abs);
    }
    return sign + new Intl.NumberFormat("en-CA", {
      style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2, maximumFractionDigits: 2
    }).format(abs);
  }

  function formatMoneyFull(value) {
    if (!isNum(value)) return "Not reported";
    return new Intl.NumberFormat("en-CA", {
      style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 0, maximumFractionDigits: 0
    }).format(Number(value));
  }

  function formatPerShare(value) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    var sign = amount < 0 ? "−" : "";
    return sign + "$" + Math.abs(amount).toFixed(2);
  }

  function formatShares(value) {
    if (!isNum(value)) return "—";
    return new Intl.NumberFormat("en-CA", {
      notation: "compact", maximumFractionDigits: 2
    }).format(Number(value));
  }

  function formatSharesFull(value) {
    if (!isNum(value)) return "Not reported";
    return new Intl.NumberFormat("en-CA", {
      maximumFractionDigits: 0
    }).format(Number(value)) + " shares";
  }

  function formatMetricValue(key, value) {
    if (SHARE_METRICS[key]) return formatSharesFull(value);
    if (PER_SHARE_METRICS[key]) return formatPerShare(value);
    return formatMoneyFull(value);
  }

  function formatPct(value, signed) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    var sign = amount < 0 ? "−" : signed && amount > 0 ? "+" : "";
    return sign + Math.abs(amount).toFixed(1) + "%";
  }

  function formatPp(value) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    var sign = amount < 0 ? "−" : amount > 0 ? "+" : "";
    return sign + Math.abs(amount).toFixed(1) + " pts";
  }

  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function formatPeriodDate(value) {
    var match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
    if (!match) return String(value || "—");
    var name = MONTH_NAMES[Number(match[2]) - 1] || match[2];
    return name + " " + Number(match[3]) + ", " + match[1];
  }

  function shortQuarterLabel(quarter) {
    var match = /^(\d{4})-(\d{2})/.exec(String(quarter.period_end || ""));
    if (match) {
      var name = MONTH_NAMES[Number(match[2]) - 1] || match[2];
      return name + " ’" + match[1].slice(2);
    }
    return String(quarter.label || "—");
  }

  function quarterLabel(quarter) {
    return String(quarter.label || formatPeriodDate(quarter.period_end));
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
        ? url.href : "";
    } catch (error) {
      return "";
    }
  }

  function sourceLink(url, label) {
    var safe = safeHttpUrl(url);
    if (!safe) return null;
    var link = el("a", "ps-src-link", label);
    link.href = safe;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function normalizeTicker(value) {
    return String(value || "").trim().toUpperCase();
  }

  function quartersOldestFirst(data) {
    var quarters = Array.isArray(data.quarters) ? data.quarters.slice() : [];
    return quarters.reverse();
  }

  function missingNote(data, metric) {
    var missing = data.coverage && Array.isArray(data.coverage.missing)
      ? data.coverage.missing : [];
    for (var i = 0; i < missing.length; i++) {
      if (missing[i].metric === metric && missing[i].note) {
        return String(missing[i].note);
      }
    }
    return "";
  }

  function setBusy(isBusy) {
    els.submit.disabled = isBusy;
    els.submit.textContent = isBusy ? "Running Anatomy…" : "Run Anatomy";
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

  function kpiCard(value, label, sub, isNa, title) {
    var card = el("div", "ps-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "ps-kpi-label", label));
    if (sub) card.appendChild(el("span", "ps-kpi-sub", sub));
    return card;
  }

  function naSub(data, metric, fallback) {
    var note = missingNote(data, metric);
    return "Not available. " + (note || fallback) +
      " See “What was found — and what was not” below.";
  }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var cmp = summary.ttm_comparison || {};
    var latest = summary.latest || {};
    var latestDerived = latest.derived || {};

    els.kpiGrid.appendChild(isNum(ttm.eps_diluted)
      ? kpiCard(formatPerShare(ttm.eps_diluted),
          "Diluted EPS (TTM)",
          "Four quarters summed to " +
          formatPeriodDate(latest.as_of) + "; " +
          formatPct(cmp.eps_diluted_growth_pct, true) +
          " against the prior twelve. Q4 EPS is derived — " +
          "see the method section.")
      : kpiCard("Not available", "Diluted EPS (TTM)",
          naSub(data, "eps_diluted",
            "A trailing total needs four aligned quarters."), true));

    els.kpiGrid.appendChild(isNum(ttm.shares_diluted_avg)
      ? kpiCard(formatShares(ttm.shares_diluted_avg),
          "Diluted shares (TTM avg)",
          formatPct(cmp.shares_diluted_avg_change_pct, true) +
          " against the prior twelve months. Negative is " +
          "buyback shrinkage; positive is dilution.",
          false, formatSharesFull(ttm.shares_diluted_avg))
      : kpiCard("Not available", "Diluted shares (TTM avg)",
          naSub(data, "shares_diluted",
            "Weighted-average shares are not tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.dilution_gap_pct)
      ? kpiCard(formatPct(ttm.dilution_gap_pct),
          "Dilution gap (TTM)",
          "Diluted shares above basic shares; " +
          formatPp(cmp.dilution_gap_pp) +
          " against the prior twelve months. Options, RSUs, " +
          "and convertibles live in this gap.")
      : kpiCard("Not available", "Dilution gap (TTM)",
          naSub(data, "shares_basic",
            "Basic weighted shares are not tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.revenue_per_diluted_share)
      ? kpiCard(formatPerShare(ttm.revenue_per_diluted_share),
          "Revenue per share (TTM)",
          formatPct(cmp.revenue_per_share_growth_pct, true) +
          " against the prior twelve, while total revenue " +
          "moved " + formatPct(cmp.revenue_growth_pct, true) + ".")
      : kpiCard("Not available", "Revenue per share (TTM)",
          naSub(data, "revenue",
            "Needs trailing revenue and diluted shares."), true));

    els.kpiGrid.appendChild(isNum(ttm.fcf_per_diluted_share)
      ? kpiCard(formatPerShare(ttm.fcf_per_diluted_share),
          "FCF per share (TTM)",
          "Operating cash flow minus capex, over average " +
          "diluted shares; " +
          formatPct(cmp.fcf_per_share_growth_pct, true) +
          " against the prior twelve.")
      : kpiCard("Not available", "FCF per share (TTM)",
          naSub(data, "capex",
            "No comparable capex is tagged, so FCF is not " +
            "presented as operating cash flow."), true));

    els.kpiGrid.appendChild(isNum(ttm.ocf_per_diluted_share)
      ? kpiCard(formatPerShare(ttm.ocf_per_diluted_share),
          "Operating cash flow / share (TTM)",
          "Against diluted EPS of " +
          formatPerShare(ttm.eps_diluted) +
          " — cash backing for reported profit, per share.")
      : kpiCard("Not available", "Operating cash flow / share (TTM)",
          naSub(data, "operating_cash_flow",
            "Operating cash flow is not tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(latestDerived.book_value_per_share)
      ? kpiCard(formatPerShare(latestDerived.book_value_per_share),
          "Book value per share (latest)",
          String(latestDerived.book_value_basis || ""))
      : kpiCard("Not available", "Book value per share (latest)",
          String(latestDerived.book_value_basis ||
            "Equity and shares outstanding do not align."), true));

    els.kpiGrid.appendChild(isNum(ttm.dividends_per_share_declared)
      ? kpiCard(formatPerShare(ttm.dividends_per_share_declared),
          "Dividends declared / share (TTM)",
          isNum(ttm.dividend_payout_pct_of_eps)
            ? formatPct(ttm.dividend_payout_pct_of_eps) +
              " of trailing diluted EPS."
            : "Payout against EPS needs positive trailing EPS.")
      : kpiCard("Not available", "Dividends declared / share (TTM)",
          naSub(data, "dividends_per_share_declared",
            "No per-share declared dividend is tagged."), true));
  }

  function renderWindowLine(data) {
    var win = data.window || {};
    var parts = [];
    if (isNum(win.quarters_shown)) {
      parts.push(win.quarters_shown + " fiscal quarters");
    }
    if (win.from_period_end && win.to_period_end) {
      parts.push("period ends " + formatPeriodDate(win.from_period_end) +
        " to " + formatPeriodDate(win.to_period_end));
    }
    parts.push("anchored on diluted weighted-share quarters");
    if (data.cache_hit) parts.push("served from the one-hour cache");
    els.windowLine.textContent = parts.join(" · ") + ".";
  }

  function renderPriorLine(data) {
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var prior = summary.prior_ttm || {};
    var bits = [];
    function bitPs(label, now, before) {
      if (isNum(now) && isNum(before)) {
        bits.push(label + " " + formatPerShare(now) +
          " vs " + formatPerShare(before));
      }
    }
    bitPs("diluted EPS", ttm.eps_diluted, prior.eps_diluted);
    bitPs("revenue/share", ttm.revenue_per_diluted_share,
      prior.revenue_per_diluted_share);
    bitPs("FCF/share", ttm.fcf_per_diluted_share,
      prior.fcf_per_diluted_share);
    if (isNum(ttm.shares_diluted_avg) &&
        isNum(prior.shares_diluted_avg)) {
      bits.push("avg diluted shares " +
        formatShares(ttm.shares_diluted_avg) + " vs " +
        formatShares(prior.shares_diluted_avg));
    }
    if (!bits.length) {
      els.priorLine.hidden = true;
      els.priorLine.textContent = "";
      return;
    }
    els.priorLine.textContent =
      "Trailing twelve months against the prior twelve: " +
      bits.join(" · ") + ".";
    els.priorLine.hidden = false;
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = Array.isArray(data.flags) ? data.flags : [];
    if (!flags.length) {
      var empty = el("div", "ps-empty");
      empty.appendChild(el("strong", "", "No flag fired. "));
      empty.appendChild(document.createTextNode(
        "None of the fixed thresholds on this page was crossed in the " +
        "facts shown. That is a statement about these thresholds, not " +
        "a clean bill of health — the chart, quarter table, and " +
        "coverage section still deserve a read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var item = el("article", "ps-flag");
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "ps-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        item.appendChild(el("p", "ps-flag-question", flag.question));
      }
      els.flagsList.appendChild(item);
    });
  }

  function renderChart(data) {
    clear(els.chart);
    var quarters = quartersOldestFirst(data);
    if (!quarters.length) return;
    var lines = [
      { label: "Diluted EPS", color: "var(--ps-ocf)",
        metric: "eps_diluted", derived: null },
      { label: "Revenue / share", color: "var(--ps-fcf)",
        metric: null, derived: "revenue_per_diluted_share" },
      { label: "FCF / share", color: "var(--ps-ni)",
        metric: null, derived: "fcf_per_diluted_share" }
    ];
    function lineValue(q, s) {
      return s.metric ? metricValue(q, s.metric)
        : derivedValue(q, s.derived);
    }
    var width = 960, height = 340;
    var pad = { left: 56, right: 72, top: 18, bottom: 44 };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    var maxVal = 0, minVal = 0, maxShares = 0, minShares = null;
    lines.forEach(function (s) {
      quarters.forEach(function (q) {
        var v = lineValue(q, s);
        if (v !== null) {
          maxVal = Math.max(maxVal, v);
          minVal = Math.min(minVal, v);
        }
      });
    });
    quarters.forEach(function (q) {
      var sh = metricValue(q, "shares_diluted");
      if (sh !== null) {
        maxShares = Math.max(maxShares, sh);
        minShares = minShares === null ? sh : Math.min(minShares, sh);
      }
    });
    if (maxVal === 0 && minVal === 0) { maxVal = 10; minVal = -10; }
    var span = (maxVal - minVal) * 1.15 || 1;
    var top = maxVal + span * 0.07;
    function y(v) { return pad.top + ((top - v) / span) * plotH; }
    // Share bars use a truncated scale (labelled at both ends) so
    // shrinkage/dilution is visible; a zero-based bar chart would
    // hide a 3% count change entirely.
    var shareFloor = minShares === null ? 0 : minShares * 0.92;
    function shareBarH(sh) {
      if (maxShares <= shareFloor) return 0;
      return Math.max(1, ((sh - shareFloor) /
        (maxShares - shareFloor)) * (y(0) - pad.top));
    }
    var groupW = plotW / quarters.length;
    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      role: "presentation", focusable: "false"
    });
    [maxVal, 0, minVal].forEach(function (tick) {
      svg.appendChild(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick),
        stroke: tick === 0 ? "currentColor" : "var(--ps-grid)",
        "stroke-width": tick === 0 ? 1.4 : 1
      }));
      svg.appendChild(svgEl("text", {
        x: pad.left - 8, y: y(tick) + 4, "text-anchor": "end",
        fill: "currentColor", "font-size": 12
      }, formatPerShare(tick)));
    });
    if (maxShares > 0) {
      svg.appendChild(svgEl("text", {
        x: width - pad.right + 8, y: pad.top + 4,
        fill: "currentColor", "font-size": 12
      }, formatShares(maxShares)));
      svg.appendChild(svgEl("text", {
        x: width - pad.right + 8, y: y(0) + 4,
        fill: "currentColor", "font-size": 12
      }, "shares"));
      svg.appendChild(svgEl("text", {
        x: width - pad.right + 8, y: y(0) + 20,
        fill: "currentColor", "font-size": 10
      }, "axis from " + formatShares(shareFloor)));
    }
    quarters.forEach(function (q, i) {
      var cx = pad.left + i * groupW + groupW / 2;
      var sh = metricValue(q, "shares_diluted");
      if (sh !== null && maxShares > 0) {
        var barH = shareBarH(sh);
        var bar = svgEl("rect", {
          x: cx - groupW * 0.3,
          y: y(0) - barH,
          width: groupW * 0.6,
          height: barH,
          fill: "var(--ps-sbc)", opacity: 0.35, rx: 1.5
        });
        bar.appendChild(svgEl("title", {},
          "Diluted shares, " + quarterLabel(q) + ": " +
          formatSharesFull(sh)));
        svg.appendChild(bar);
      }
      if (!(quarters.length > 8 && i % 2 === 1 &&
            i !== quarters.length - 1)) {
        svg.appendChild(svgEl("text", {
          x: cx, y: height - 16, "text-anchor": "middle",
          fill: "currentColor", "font-size": 12
        }, shortQuarterLabel(q)));
      }
    });
    lines.forEach(function (s) {
      var segment = [];
      function flush() {
        if (segment.length > 1) {
          svg.appendChild(svgEl("polyline", {
            points: segment.join(" "),
            fill: "none", stroke: s.color, "stroke-width": 2.5,
            "stroke-linejoin": "round", "stroke-linecap": "round"
          }));
        }
        segment = [];
      }
      quarters.forEach(function (q, i) {
        var v = lineValue(q, s);
        var cx = pad.left + i * groupW + groupW / 2;
        if (v === null) { flush(); return; }
        segment.push(cx.toFixed(1) + "," + y(v).toFixed(1));
        var dot = svgEl("circle", {
          cx: cx, cy: y(v), r: 3.2, fill: s.color
        });
        dot.appendChild(svgEl("title", {},
          s.label + ", " + quarterLabel(q) + ": " +
          formatPerShare(v)));
        svg.appendChild(dot);
      });
      flush();
    });
    els.chart.appendChild(svg);
  }

  function derivedMark(title) {
    var mark = el("span", "ps-derived-mark", " †");
    if (title) mark.title = title;
    return mark;
  }

  function perShareCell(value, naTitle, derivation) {
    var td = el("td", "ps-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ps-na", "—"));
      td.title = naTitle;
      return td;
    }
    td.appendChild(el("span", "", formatPerShare(value)));
    if (derivation) td.appendChild(derivedMark(derivation));
    return td;
  }

  function sharesCell(value, naTitle, derivation) {
    var td = el("td", "ps-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ps-na", "—"));
      td.title = naTitle;
      return td;
    }
    var span = el("span", "", formatShares(value));
    span.title = formatSharesFull(value);
    td.appendChild(span);
    if (derivation) td.appendChild(derivedMark(derivation));
    return td;
  }

  function pctCell(value, naTitle, signed) {
    var td = el("td", "ps-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ps-na", "—"));
      td.title = naTitle;
      return td;
    }
    td.appendChild(el("span", "", formatPct(value, signed)));
    return td;
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "ps-prov-row");
    var td = el("td", "ps-prov-cell");
    td.colSpan = 11;
    var list = el("ul", "ps-prov-list");
    METRIC_ORDER.forEach(function (key) {
      var metric = quarter.metrics ? quarter.metrics[key] : null;
      if (!metric || !isNum(metric.value)) return;
      var item = el("li", "");
      item.appendChild(el("strong", "", METRIC_LABELS[key] + ": "));
      item.appendChild(document.createTextNode(
        formatMetricValue(key, metric.value) +
        (metric.unit ? " (" + metric.unit + ")" : "") +
        (metric.tag ? " · " + metric.tag : "") +
        (metric.form ? " · " + metric.form : "") +
        (metric.filed ? " · filed " + formatPeriodDate(metric.filed) : "") +
        (metric.accession ? " · accession " + metric.accession : "") +
        (metric.derived && metric.derivation
          ? " · derived: " + metric.derivation : "") + " "));
      var link = sourceLink(metric.source_url, "SEC filing");
      if (link) item.appendChild(link);
      list.appendChild(item);
    });
    var derived = quarter.derived || {};
    if (isNum(derived.book_value_per_share) &&
        derived.book_value_basis) {
      var bvItem = el("li", "");
      bvItem.appendChild(el("strong", "",
        "Book value per share: "));
      bvItem.appendChild(document.createTextNode(
        formatPerShare(derived.book_value_per_share) + " · " +
        derived.book_value_basis + " "));
      var used = derived.book_value_shares_used;
      if (used && used.source_url) {
        var usedLink = sourceLink(used.source_url, "SEC filing");
        if (usedLink) bvItem.appendChild(usedLink);
      }
      list.appendChild(bvItem);
    }
    if (!list.children.length) {
      td.appendChild(el("span", "ps-na",
        "No metric facts align to this quarter."));
    } else {
      td.appendChild(list);
    }
    tr.appendChild(td);
    return tr;
  }

  function renderTable() {
    var data = state.data;
    clear(els.quarterTbody);
    if (!data) return;
    var quarters = Array.isArray(data.quarters) ? data.quarters.slice() : [];
    if (state.order === "oldest") quarters.reverse();
    els.quarterEmpty.hidden = quarters.length > 0;
    if (!quarters.length) {
      els.quarterEmpty.textContent =
        "No quarters could be aligned from the SEC facts fetched.";
    }
    els.tableCount.textContent = quarters.length
      ? quarters.length + " quarters, " +
        (state.order === "newest" ? "newest first" : "oldest first") + "."
      : "";
    quarters.forEach(function (quarter) {
      var derived = quarter.derived || {};
      var metrics = quarter.metrics || {};
      var tr = el("tr", "");
      var qCell = el("th", "ps-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "ps-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "ps-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      function metricCell(key, makeCell, naTitle) {
        var metric = metrics[key];
        return makeCell(
          metric && isNum(metric.value) ? metric.value : null,
          naTitle,
          metric && metric.derived ? metric.derivation : null);
      }
      tr.appendChild(metricCell("eps_diluted", perShareCell,
        "Diluted EPS was not reported or derivable for this quarter."));
      tr.appendChild(metricCell("eps_basic", perShareCell,
        "Basic EPS was not reported or derivable for this quarter."));
      tr.appendChild(metricCell("shares_diluted", sharesCell,
        "Diluted weighted shares were not reported or derivable " +
        "for this quarter."));
      tr.appendChild(pctCell(derived.shares_diluted_yoy_pct,
        derived.share_count_basis ||
          "Year-on-year change needs the quarter four back.", true));
      tr.appendChild(pctCell(derived.dilution_gap_pct,
        derived.dilution_gap_basis ||
          "The gap needs basic and diluted weighted shares."));
      tr.appendChild(perShareCell(derived.revenue_per_diluted_share,
        derived.per_share_basis ||
          "Revenue per share needs revenue and diluted shares."));
      tr.appendChild(perShareCell(derived.fcf_per_diluted_share,
        derived.fcf_basis ||
          "FCF per share needs operating cash flow, capex, and shares."));
      tr.appendChild(perShareCell(derived.book_value_per_share,
        derived.book_value_basis ||
          "Book value per share needs aligned equity and shares."));
      tr.appendChild(metricCell("dividends_per_share_declared",
        perShareCell,
        "No dividends declared per share were tagged for this quarter."));
      var srcCell = el("td", "ps-src-cell");
      var toggle = el("button", "ps-chip-btn ps-prov-btn", "Sources");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-label",
        "Show SEC sources for " + quarterLabel(quarter));
      var provRow = provenanceRow(quarter);
      provRow.hidden = true;
      toggle.addEventListener("click", function () {
        var open = provRow.hidden;
        provRow.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        toggle.textContent = open ? "Hide sources" : "Sources";
      });
      srcCell.appendChild(toggle);
      tr.appendChild(srcCell);
      els.quarterTbody.appendChild(tr);
      els.quarterTbody.appendChild(provRow);
    });
  }

  function renderCoverage(data) {
    var coverage = data.coverage || {};
    var available = Array.isArray(coverage.available)
      ? coverage.available : [];
    var missing = Array.isArray(coverage.missing) ? coverage.missing : [];
    clear(els.coverageAvailable);
    clear(els.coverageMissing);
    els.coverageAvailableEmpty.hidden = available.length > 0;
    els.coverageMissingEmpty.hidden = missing.length > 0;
    if (!available.length) {
      els.coverageAvailableEmpty.textContent =
        "No metrics could be aligned to the quarters shown.";
    }
    if (!missing.length) {
      els.coverageMissingEmpty.textContent =
        "Every metric this page looks for was found and aligned.";
    }
    available.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      if (item.tag) {
        li.appendChild(el("span", "ps-coverage-tag", " · " + item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    missing.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      var tags = Array.isArray(item.tags_tried) && item.tags_tried.length
        ? " Tried: " + item.tags_tried.join(", ") + "." : "";
      li.appendChild(el("span", "ps-coverage-note",
        " " + (item.note || "Not found.") + tags));
      els.coverageMissing.appendChild(li);
    });
  }

  function renderLimitations(data) {
    clear(els.limitations);
    (Array.isArray(data.limitations) ? data.limitations : [])
      .forEach(function (text) {
        els.limitations.appendChild(el("li", "", text));
      });
    var source = data.source && data.source.description
      ? String(data.source.description) : "";
    els.sourceLine.textContent = source;
  }

  function renderResults(data, focusResults) {
    state.data = data;
    els.results.hidden = false;
    var ticker = data.ticker || state.ticker;
    var name = data.company_name || ticker;
    els.companyEyebrow.textContent = "Per-Share Anatomy · " + ticker;
    els.resultsHeading.textContent = name + " (" + ticker + ")";
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = generated
      ? "Computed " + generated + " from SEC EDGAR XBRL company facts."
      : "Computed from SEC EDGAR XBRL company facts.";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.marginLink.href = "margin-anatomy?ticker=" +
      encodeURIComponent(ticker);
    els.cashflowLink.href = "cash-flow-anatomy?ticker=" +
      encodeURIComponent(ticker);
    renderWindowLine(data);
    renderKpis(data);
    renderPriorLine(data);
    renderFlags(data);
    renderChart(data);
    renderTable();
    renderCoverage(data);
    renderLimitations(data);
    if (focusResults) els.resultsHeading.focus();
  }

  function renderUnavailable(data, focusStatus) {
    state.data = data;
    els.results.hidden = true;
    showStatus("unavailable",
      "Per-Share Anatomy unavailable for " +
        (data.ticker || state.ticker),
      data.error || "Not enough quarterly XBRL history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Per-Share Anatomy could not load",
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
    if (!data || !Array.isArray(data.quarters)) return;
    var derivedKeys = ["dilution_gap_pct", "dilution_gap_shares",
      "shares_diluted_yoy_pct", "shares_basic_yoy_pct",
      "eps_diluted_yoy_change", "eps_diluted_yoy_pct",
      "revenue_per_diluted_share", "revenue_per_share_yoy_pct",
      "ocf_per_diluted_share", "free_cash_flow",
      "fcf_per_diluted_share", "sbc_per_diluted_share",
      "sbc_pct_of_revenue", "book_value_per_share",
      "dividend_payout_pct_of_eps"];
    var header = ["ticker", "period_end", "label"]
      .concat(METRIC_ORDER).concat(derivedKeys);
    var lines = [header.map(csvCell).join(",")];
    data.quarters.forEach(function (quarter) {
      var row = [data.ticker || state.ticker, quarter.period_end,
        quarter.label || ""];
      METRIC_ORDER.forEach(function (key) {
        var v = metricValue(quarter, key);
        row.push(v === null ? "" : v);
      });
      derivedKeys.forEach(function (key) {
        var v = derivedValue(quarter, key);
        row.push(v === null ? "" : v);
      });
      lines.push(row.map(csvCell).join(","));
    });
    var blob = new Blob(["\ufeff" + lines.join("\r\n")],
      { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = (data.ticker || state.ticker) +
      "-per-share-anatomy.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function summaryText() {
    var data = state.data;
    if (!data || !data.summary) return "";
    var summary = data.summary;
    var ttm = summary.ttm || {};
    var cmp = summary.ttm_comparison || {};
    var lines = [
      "Per-Share Anatomy — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Trailing twelve months to " +
        formatPeriodDate((summary.latest || {}).as_of),
      "Diluted EPS: " + formatPerShare(ttm.eps_diluted) +
        " (" + formatPct(cmp.eps_diluted_growth_pct, true) +
        " vs prior twelve)",
      "Avg diluted shares: " + formatShares(ttm.shares_diluted_avg) +
        " (" + formatPct(cmp.shares_diluted_avg_change_pct, true) +
        ") · Dilution gap: " + formatPct(ttm.dilution_gap_pct),
      "Revenue/share: " +
        formatPerShare(ttm.revenue_per_diluted_share) +
        " · FCF/share: " + formatPerShare(ttm.fcf_per_diluted_share) +
        " · Dividends declared/share: " +
        formatPerShare(ttm.dividends_per_share_declared),
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR XBRL company facts via " +
        "https://earningsbrief.pages.dev/per-share?ticker=" +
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
    showStatus("", "Loading Per-Share Anatomy for " + normalized + "…",
      "Fetching SEC XBRL company facts and aligning twelve quarters " +
      "of EPS, share counts, and per-share flows. " +
      "First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/per-share?ticker=" +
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
          renderError("The Per-Share Anatomy service returned an " +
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
            "Per-Share Anatomy could not complete this scan. " +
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
          : "The Per-Share Anatomy service could not be reached. " +
            "Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".ps-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  document.querySelectorAll(".ps-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      document.querySelectorAll(".ps-order-btn").forEach(function (b) {
        var on = b === button;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-pressed", String(on));
      });
      renderTable();
    });
  });
  els.provToggle.addEventListener("click", function () {
    var expand = els.provToggle.getAttribute("aria-pressed") !== "true";
    els.provToggle.setAttribute("aria-pressed", String(expand));
    els.provToggle.textContent = expand
      ? "Collapse all sources" : "Expand all sources";
    els.quarterTbody.querySelectorAll(".ps-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
    els.quarterTbody.querySelectorAll(".ps-prov-btn")
      .forEach(function (button) {
        button.setAttribute("aria-expanded", String(expand));
        button.textContent = expand ? "Hide sources" : "Sources";
      });
  });
  els.csv.addEventListener("click", downloadCsv);
  els.copySummary.addEventListener("click", copySummary);

  var printRestore = null;
  els.print.addEventListener("click", function () { window.print(); });
  window.addEventListener("beforeprint", function () {
    printRestore = [];
    els.quarterTbody.querySelectorAll(".ps-prov-row")
      .forEach(function (row) {
        printRestore.push(row.hidden);
        row.hidden = false;
      });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    els.quarterTbody.querySelectorAll(".ps-prov-row")
      .forEach(function (row, i) {
        if (i < printRestore.length) row.hidden = printRestore[i];
      });
    printRestore = null;
  });

  window.addEventListener("popstate", function () {
    var params = new URLSearchParams(window.location.search);
    loadTicker(params.get("ticker") || "MSFT", { skipUrl: true });
  });

  var initialParams = new URLSearchParams(window.location.search);
  var initialTicker = normalizeTicker(initialParams.get("ticker") || "MSFT");
  loadTicker(TICKER_RE.test(initialTicker) ? initialTicker : "MSFT",
    { replaceUrl: true });
})();

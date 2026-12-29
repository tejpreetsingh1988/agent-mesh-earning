// Margin & Operating Leverage Anatomy — where does revenue go?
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
    revenue: "Revenue (quarter)",
    cost_of_revenue: "Cost of revenue (quarter)",
    gross_profit: "Gross profit (quarter)",
    research_development: "Research & development (quarter)",
    selling_general_admin: "Selling, general & administrative (quarter)",
    selling_marketing: "Selling & marketing (quarter)",
    general_admin: "General & administrative (quarter)",
    operating_expenses: "Operating expenses (quarter)",
    operating_income: "Operating income (quarter)",
    pretax_income: "Pre-tax income (quarter)",
    income_tax: "Income tax expense (quarter)",
    net_income: "Net income (quarter)"
  };
  var METRIC_ORDER = Object.keys(METRIC_LABELS);

  var els = {
    form: document.getElementById("ma-form"),
    ticker: document.getElementById("ma-ticker"),
    submit: document.getElementById("ma-submit"),
    statusCard: document.getElementById("ma-status-card"),
    statusHeading: document.getElementById("ma-status-heading"),
    statusTag: document.getElementById("ma-status-tag"),
    status: document.getElementById("ma-status"),
    loading: document.getElementById("ma-loading"),
    statusActions: document.getElementById("ma-status-actions"),
    retry: document.getElementById("ma-retry"),
    results: document.getElementById("ma-results"),
    companyEyebrow: document.getElementById("ma-company-eyebrow"),
    resultsHeading: document.getElementById("ma-results-heading"),
    generated: document.getElementById("ma-generated"),
    briefingLink: document.getElementById("ma-briefing-link"),
    cashflowLink: document.getElementById("ma-cashflow-link"),
    qualityLink: document.getElementById("ma-quality-link"),
    csv: document.getElementById("ma-csv"),
    copySummary: document.getElementById("ma-copy-summary"),
    copyStatus: document.getElementById("ma-copy-status"),
    print: document.getElementById("ma-print"),
    windowLine: document.getElementById("ma-window-line"),
    kpiGrid: document.getElementById("ma-kpi-grid"),
    priorLine: document.getElementById("ma-prior-line"),
    flagsList: document.getElementById("ma-flags-list"),
    bridgeList: document.getElementById("ma-bridge-list"),
    bridgeEmpty: document.getElementById("ma-bridge-empty"),
    marginChart: document.getElementById("ma-margin-chart"),
    tableCount: document.getElementById("ma-table-count"),
    quarterTbody: document.getElementById("ma-quarter-tbody"),
    quarterEmpty: document.getElementById("ma-quarter-empty"),
    provToggle: document.getElementById("ma-prov-toggle"),
    coverageAvailable: document.getElementById("ma-coverage-available"),
    coverageAvailableEmpty: document.getElementById("ma-coverage-available-empty"),
    coverageMissing: document.getElementById("ma-coverage-missing"),
    coverageMissingEmpty: document.getElementById("ma-coverage-missing-empty"),
    limitations: document.getElementById("ma-limitations"),
    sourceLine: document.getElementById("ma-source-line")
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
      minimumFractionDigits: abs % 1 ? 2 : 0, maximumFractionDigits: 2
    }).format(abs);
  }

  function formatMoneyFull(value) {
    if (!isNum(value)) return "Not reported";
    return new Intl.NumberFormat("en-CA", {
      style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 0, maximumFractionDigits: 0
    }).format(Number(value));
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
    var link = el("a", "ma-src-link", label);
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
    var card = el("div", "ma-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "ma-kpi-label", label));
    if (sub) card.appendChild(el("span", "ma-kpi-sub", sub));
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

    els.kpiGrid.appendChild(isNum(ttm.revenue)
      ? kpiCard(formatMoneyCompact(ttm.revenue),
          "Revenue (TTM)",
          "Trailing twelve months to " +
          formatPeriodDate(latest.as_of) + ", " +
          formatPct(cmp.revenue_growth_pct, true) +
          " against the prior twelve.",
          false, formatMoneyFull(ttm.revenue))
      : kpiCard("Not available", "Revenue (TTM)",
          naSub(data, "revenue",
            "A trailing total needs four aligned quarters."), true));

    els.kpiGrid.appendChild(isNum(ttm.gross_margin_pct)
      ? kpiCard(formatPct(ttm.gross_margin_pct),
          "Gross margin (TTM)",
          "Gross profit " + formatMoneyCompact(ttm.gross_profit_total) +
          " on revenue; " + formatPp(cmp.gross_margin_pp) +
          " against the prior twelve months.")
      : kpiCard("Not available", "Gross margin (TTM)",
          naSub(data, "gross_profit",
            "No classified gross profit is tagged."), true));

    els.kpiGrid.appendChild(isNum(ttm.operating_margin_pct)
      ? kpiCard(formatPct(ttm.operating_margin_pct),
          "Operating margin (TTM)",
          "Operating income " +
          formatMoneyCompact(ttm.operating_income) + "; " +
          formatPp(cmp.operating_margin_pp) +
          " against the prior twelve months.")
      : kpiCard("Not available", "Operating margin (TTM)",
          naSub(data, "operating_income",
            "Operating income is not tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.net_margin_pct)
      ? kpiCard(formatPct(ttm.net_margin_pct),
          "Net margin (TTM)",
          "Net income " + formatMoneyCompact(ttm.net_income) +
          "; " + formatPp(cmp.net_margin_pp) +
          " against the prior twelve months.")
      : kpiCard("Not available", "Net margin (TTM)",
          naSub(data, "net_income",
            "Net income is not tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(cmp.incremental_operating_margin_pct)
      ? kpiCard(formatPct(cmp.incremental_operating_margin_pct),
          "Incremental operating margin",
          "Change in operating income over the change in " +
          "revenue, trailing twelve months against the prior " +
          "twelve. Above the operating margin, growth drops " +
          "through at a richer rate.")
      : kpiCard("Not available", "Incremental operating margin",
          "Needs trailing and prior-trailing revenue and " +
          "operating income, with revenue actually changing.",
          true));

    els.kpiGrid.appendChild(isNum(cmp.operating_leverage_gap_pp)
      ? kpiCard(formatPp(cmp.operating_leverage_gap_pp),
          "Operating leverage gap",
          "Revenue growth " + formatPct(cmp.revenue_growth_pct, true) +
          " minus opex growth " +
          formatPct(cmp.opex_growth_pct, true) +
          ", trailing twelve months. Positive is leverage.")
      : kpiCard("Not available", "Operating leverage gap",
          naSub(data, "operating_expenses",
            "Operating expenses cannot be built comparably."),
          true));

    els.kpiGrid.appendChild(isNum(ttm.rd_pct_of_revenue) ||
        isNum(ttm.sga_pct_of_revenue)
      ? kpiCard(formatPct(ttm.rd_pct_of_revenue) + " / " +
            formatPct(ttm.sga_pct_of_revenue),
          "R&D / SG&A intensity",
          "Share of trailing revenue. R&D " +
          formatPp(cmp.rd_intensity_pp) + ", SG&A " +
          formatPp(cmp.sga_intensity_pp) +
          " against the prior twelve months.")
      : kpiCard("Not available", "R&D / SG&A intensity",
          naSub(data, "research_development",
            "Neither R&D nor SG&A is tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.effective_tax_rate_pct)
      ? kpiCard(formatPct(ttm.effective_tax_rate_pct),
          "Effective tax rate (TTM)",
          "Income tax " + formatMoneyCompact(ttm.income_tax) +
          " on pre-tax income " +
          formatMoneyCompact(ttm.pretax_income) +
          ". Discrete items can move a single quarter; the " +
          "trailing rate is the steadier read.")
      : kpiCard("Not available", "Effective tax rate (TTM)",
          naSub(data, "income_tax",
            "Pre-tax income is not positive or tax is not " +
            "tagged, so the rate is not shown."), true));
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
    parts.push("anchored on discrete revenue quarters");
    if (data.cache_hit) parts.push("served from the one-hour cache");
    els.windowLine.textContent = parts.join(" · ") + ".";
  }

  function renderPriorLine(data) {
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var prior = summary.prior_ttm || {};
    var bits = [];
    function bit(label, now, before) {
      if (isNum(now) && isNum(before)) {
        bits.push(label + " " + formatMoneyCompact(now) +
          " vs " + formatMoneyCompact(before));
      }
    }
    bit("revenue", ttm.revenue, prior.revenue);
    bit("gross profit", ttm.gross_profit_total, prior.gross_profit_total);
    bit("operating income", ttm.operating_income,
        prior.operating_income);
    bit("net income", ttm.net_income, prior.net_income);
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
      var empty = el("div", "ma-empty");
      empty.appendChild(el("strong", "", "No flag fired. "));
      empty.appendChild(document.createTextNode(
        "None of the fixed thresholds on this page was crossed in the " +
        "facts shown. That is a statement about these thresholds, not " +
        "a clean bill of health — the bridge, quarter table, and " +
        "coverage section still deserve a read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var item = el("article", "ma-flag");
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "ma-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        item.appendChild(el("p", "ma-flag-question", flag.question));
      }
      els.flagsList.appendChild(item);
    });
  }

  function renderBridge(data) {
    var bridge = (data.summary && data.summary.revenue_bridge) || {};
    var parts = Array.isArray(bridge.parts) ? bridge.parts : [];
    clear(els.bridgeList);
    var rows = parts.slice();
    rows.push({
      key: "other_operating_residual",
      label: "Other operating expense (residual)",
      value: bridge.other_operating_residual,
      pct_of_revenue: bridge.other_operating_residual_pct,
      className: "ma-bridge-residual"
    });
    rows.push({
      key: "operating_income",
      label: "Operating income",
      value: bridge.operating_income,
      pct_of_revenue: bridge.operating_margin_pct,
      className: "ma-bridge-op"
    });
    var any = rows.some(function (r) { return isNum(r.value); });
    els.bridgeEmpty.hidden = any;
    if (!any) {
      els.bridgeEmpty.textContent =
        "No trailing-twelve-month revenue bridge could be built " +
        "for this filer. See the coverage section for the tags tried.";
      return;
    }
    rows.forEach(function (row) {
      var node = el("div", "ma-su-row" +
        (row.className ? " " + row.className : ""));
      node.appendChild(el("span", "ma-su-label", row.label));
      var track = el("div", "ma-su-track");
      track.setAttribute("aria-hidden", "true");
      var fill = el("div", "ma-su-fill");
      var pct = isNum(row.pct_of_revenue)
        ? Math.max(0, Math.min(100, Number(row.pct_of_revenue))) : 0;
      fill.style.width = pct + "%";
      track.appendChild(fill);
      node.appendChild(track);
      var value = el("span", "ma-su-value",
        isNum(row.value) ? formatMoneyCompact(row.value)
                         : "Not reported");
      if (isNum(row.value)) value.title = formatMoneyFull(row.value);
      if (isNum(row.pct_of_revenue)) {
        value.appendChild(el("span", "ma-su-pct",
          formatPct(row.pct_of_revenue) + " of revenue"));
      }
      node.appendChild(value);
      els.bridgeList.appendChild(node);
    });
  }

  function renderChart(data) {
    clear(els.marginChart);
    var quarters = quartersOldestFirst(data);
    if (!quarters.length) return;
    var lines = [
      { label: "Gross margin", color: "var(--ma-ocf)",
        key: "gross_margin_pct" },
      { label: "Operating margin", color: "var(--ma-fcf)",
        key: "operating_margin_pct" },
      { label: "Net margin", color: "var(--ma-ni)",
        key: "net_margin_pct" }
    ];
    var width = 960, height = 340;
    var pad = { left: 56, right: 64, top: 18, bottom: 44 };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    var maxPct = 0, minPct = 0, maxRev = 0;
    lines.forEach(function (s) {
      quarters.forEach(function (q) {
        var v = derivedValue(q, s.key);
        if (v !== null) {
          maxPct = Math.max(maxPct, v);
          minPct = Math.min(minPct, v);
        }
      });
    });
    quarters.forEach(function (q) {
      var r = metricValue(q, "revenue");
      if (r !== null) maxRev = Math.max(maxRev, r);
    });
    if (maxPct === 0 && minPct === 0) { maxPct = 10; minPct = -10; }
    var span = (maxPct - minPct) * 1.15 || 1;
    var top = maxPct + span * 0.07;
    function y(v) { return pad.top + ((top - v) / span) * plotH; }
    var groupW = plotW / quarters.length;
    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      role: "presentation", focusable: "false"
    });
    [maxPct, 0, minPct].forEach(function (tick) {
      svg.appendChild(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick),
        stroke: tick === 0 ? "currentColor" : "var(--ma-grid)",
        "stroke-width": tick === 0 ? 1.4 : 1
      }));
      svg.appendChild(svgEl("text", {
        x: pad.left - 8, y: y(tick) + 4, "text-anchor": "end",
        fill: "currentColor", "font-size": 12
      }, formatPct(tick)));
    });
    if (maxRev > 0) {
      svg.appendChild(svgEl("text", {
        x: width - pad.right + 8, y: pad.top + 4,
        fill: "currentColor", "font-size": 12
      }, formatMoneyCompact(maxRev)));
      svg.appendChild(svgEl("text", {
        x: width - pad.right + 8, y: y(0) + 4,
        fill: "currentColor", "font-size": 12
      }, "rev"));
    }
    quarters.forEach(function (q, i) {
      var cx = pad.left + i * groupW + groupW / 2;
      var rev = metricValue(q, "revenue");
      if (rev !== null && maxRev > 0) {
        var barH = Math.max(1, (Math.abs(rev) / maxRev) *
          (y(0) - pad.top));
        var bar = svgEl("rect", {
          x: cx - groupW * 0.3,
          y: rev >= 0 ? y(0) - barH : y(0),
          width: groupW * 0.6,
          height: barH,
          fill: "var(--ma-sbc)", opacity: 0.35, rx: 1.5
        });
        bar.appendChild(svgEl("title", {},
          "Revenue, " + quarterLabel(q) + ": " +
          formatMoneyCompact(rev)));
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
        var v = derivedValue(q, s.key);
        var cx = pad.left + i * groupW + groupW / 2;
        if (v === null) { flush(); return; }
        segment.push(cx.toFixed(1) + "," + y(v).toFixed(1));
        var dot = svgEl("circle", {
          cx: cx, cy: y(v), r: 3.2, fill: s.color
        });
        dot.appendChild(svgEl("title", {},
          s.label + ", " + quarterLabel(q) + ": " + formatPct(v)));
        svg.appendChild(dot);
      });
      flush();
    });
    els.marginChart.appendChild(svg);
  }

  function derivedMark(title) {
    var mark = el("span", "ma-derived-mark", " †");
    if (title) mark.title = title;
    return mark;
  }

  function moneyCell(value, naTitle, derivation) {
    var td = el("td", "ma-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ma-na", "—"));
      td.title = naTitle;
      return td;
    }
    var span = el("span", "", formatMoneyCompact(value));
    span.title = formatMoneyFull(value);
    td.appendChild(span);
    if (derivation) td.appendChild(derivedMark(derivation));
    return td;
  }

  function pctCell(value, naTitle, signed) {
    var td = el("td", "ma-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ma-na", "—"));
      td.title = naTitle;
      return td;
    }
    td.appendChild(el("span", "", formatPct(value, signed)));
    return td;
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "ma-prov-row");
    var td = el("td", "ma-prov-cell");
    td.colSpan = 11;
    var list = el("ul", "ma-prov-list");
    METRIC_ORDER.forEach(function (key) {
      var metric = quarter.metrics ? quarter.metrics[key] : null;
      if (!metric || !isNum(metric.value)) return;
      var item = el("li", "");
      item.appendChild(el("strong", "", METRIC_LABELS[key] + ": "));
      item.appendChild(document.createTextNode(
        formatMoneyFull(metric.value) +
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
    if (!list.children.length) {
      td.appendChild(el("span", "ma-na",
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
      var tr = el("tr", "");
      var qCell = el("th", "ma-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "ma-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "ma-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      var revMetric = quarter.metrics ? quarter.metrics.revenue : null;
      tr.appendChild(moneyCell(
        revMetric && isNum(revMetric.value) ? revMetric.value : null,
        "Revenue was not reported for this quarter in the facts used.",
        revMetric && revMetric.derived ? revMetric.derivation : null));
      tr.appendChild(pctCell(derived.revenue_yoy_pct,
        derived.growth_basis ||
          "Year-on-year growth needs the quarter four back.", true));
      tr.appendChild(pctCell(derived.gross_margin_pct,
        "Gross margin needs gross profit and positive revenue. " +
        "Banks and insurers file no classified gross profit."));
      tr.appendChild(pctCell(derived.operating_margin_pct,
        "Operating margin needs operating income and positive " +
        "revenue."));
      tr.appendChild(pctCell(derived.net_margin_pct,
        "Net margin needs net income and positive revenue."));
      tr.appendChild(pctCell(derived.rd_pct_of_revenue,
        "R&D intensity needs R&D expense and positive revenue."));
      tr.appendChild(pctCell(derived.sga_pct_of_revenue,
        derived.sga_basis || "SG&A cannot be built for this quarter."));
      tr.appendChild(pctCell(derived.opex_ratio_pct,
        derived.opex_basis || "Opex cannot be built for this quarter."));
      tr.appendChild(pctCell(derived.incremental_operating_margin_pct,
        derived.incremental_margin_basis ||
          "Incremental margin needs year-on-year changes.",
        true));
      var srcCell = el("td", "ma-src-cell");
      var toggle = el("button", "ma-chip-btn ma-prov-btn", "Sources");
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
        li.appendChild(el("span", "ma-coverage-tag", " · " + item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    missing.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      var tags = Array.isArray(item.tags_tried) && item.tags_tried.length
        ? " Tried: " + item.tags_tried.join(", ") + "." : "";
      li.appendChild(el("span", "ma-coverage-note",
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
    els.companyEyebrow.textContent = "Margin Anatomy · " + ticker;
    els.resultsHeading.textContent = name + " (" + ticker + ")";
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = generated
      ? "Computed " + generated + " from SEC EDGAR XBRL company facts."
      : "Computed from SEC EDGAR XBRL company facts.";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.cashflowLink.href = "cash-flow-anatomy?ticker=" +
      encodeURIComponent(ticker);
    els.qualityLink.href = "earnings-quality?ticker=" +
      encodeURIComponent(ticker);
    renderWindowLine(data);
    renderKpis(data);
    renderPriorLine(data);
    renderFlags(data);
    renderBridge(data);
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
      "Margin Anatomy unavailable for " +
        (data.ticker || state.ticker),
      data.error || "Not enough quarterly XBRL history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Margin Anatomy could not load",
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
    var derivedKeys = ["gross_margin_pct", "operating_margin_pct",
      "net_margin_pct", "rd_pct_of_revenue", "sga_pct_of_revenue",
      "opex_ratio_pct", "revenue_yoy_pct", "revenue_seq_pct",
      "opex_growth_yoy_pct", "operating_leverage_gap_pp",
      "incremental_operating_margin_pct",
      "effective_tax_rate_pct", "sga_total", "opex_total",
      "gross_profit_total"];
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
      "-margin-anatomy.csv";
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
      "Margin Anatomy — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Trailing twelve months to " +
        formatPeriodDate((summary.latest || {}).as_of),
      "Revenue: " + formatMoneyCompact(ttm.revenue) +
        " (" + formatPct(cmp.revenue_growth_pct, true) +
        " vs prior twelve)",
      "Gross margin " + formatPct(ttm.gross_margin_pct) +
        " · Operating margin " + formatPct(ttm.operating_margin_pct) +
        " · Net margin " + formatPct(ttm.net_margin_pct),
      "Incremental operating margin: " +
        formatPct(cmp.incremental_operating_margin_pct) +
        " · Operating leverage gap: " +
        formatPp(cmp.operating_leverage_gap_pp),
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR XBRL company facts via " +
        "https://earningsbrief.pages.dev/margin-anatomy?ticker=" +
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
    showStatus("", "Loading Margin Anatomy for " + normalized + "…",
      "Fetching SEC XBRL company facts and aligning twelve quarters " +
      "of revenue, margins, and operating costs. " +
      "First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/margin-anatomy?ticker=" +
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
          renderError("The Margin Anatomy service returned an " +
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
            "Margin Anatomy could not complete this scan. " +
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
          : "The Margin Anatomy service could not be reached. " +
            "Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".ma-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  document.querySelectorAll(".ma-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      document.querySelectorAll(".ma-order-btn").forEach(function (b) {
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
    els.quarterTbody.querySelectorAll(".ma-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
    els.quarterTbody.querySelectorAll(".ma-prov-btn")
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
    els.quarterTbody.querySelectorAll(".ma-prov-row")
      .forEach(function (row) {
        printRestore.push(row.hidden);
        row.hidden = false;
      });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    els.quarterTbody.querySelectorAll(".ma-prov-row")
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

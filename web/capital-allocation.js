// Capital Allocation Anatomy — where does the operating cash go?
//
// Payload strings are untrusted filing text. This file therefore never
// assigns payload content through innerHTML: every label, note, tag,
// and accession is inserted with textContent or DOM text nodes, and
// SVG is built with createElementNS. Source links are accepted only
// when they parse as http/https URLs. Derived figures and flags come
// from the backend exactly as computed there; this UI formats them
// and adds no score, verdict, or recommendation. Nulls are shown as
// honest absences, never as zeros. R&D is expensed reinvestment,
// shown beside the cash uses and never inside deployment.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var METRIC_LABELS = {
    operating_cash_flow: "Operating cash flow (quarter)",
    capex: "Capital expenditure (quarter)",
    research_development: "Research & development expense — expensed (quarter)",
    acquisitions: "Acquisitions (quarter)",
    buybacks: "Share buybacks (quarter)",
    dividends_paid: "Dividends paid (quarter)",
    debt_issued: "Long-term debt issued (quarter)",
    debt_repaid: "Long-term debt repaid (quarter)",
    share_based_compensation: "Stock-based compensation (quarter)",
    net_income: "Net income (quarter)",
    revenue: "Revenue (quarter)"
  };
  var METRIC_ORDER = Object.keys(METRIC_LABELS);
  var USES = [
    { key: "capex", label: "Capex", color: "var(--ca-capex)" },
    { key: "acquisitions", label: "Acquisitions", color: "var(--ca-ni)" },
    { key: "buybacks", label: "Buybacks", color: "var(--ca-fcf)" },
    { key: "dividends_paid", label: "Dividends paid", color: "var(--ca-ocf)" }
  ];

  var els = {
    form: document.getElementById("ca-form"),
    ticker: document.getElementById("ca-ticker"),
    submit: document.getElementById("ca-submit"),
    statusCard: document.getElementById("ca-status-card"),
    statusHeading: document.getElementById("ca-status-heading"),
    statusTag: document.getElementById("ca-status-tag"),
    status: document.getElementById("ca-status"),
    loading: document.getElementById("ca-loading"),
    statusActions: document.getElementById("ca-status-actions"),
    retry: document.getElementById("ca-retry"),
    results: document.getElementById("ca-results"),
    companyEyebrow: document.getElementById("ca-company-eyebrow"),
    resultsHeading: document.getElementById("ca-results-heading"),
    generated: document.getElementById("ca-generated"),
    briefingLink: document.getElementById("ca-briefing-link"),
    cashflowLink: document.getElementById("ca-cashflow-link"),
    pershareLink: document.getElementById("ca-pershare-link"),
    csv: document.getElementById("ca-csv"),
    copySummary: document.getElementById("ca-copy-summary"),
    copyStatus: document.getElementById("ca-copy-status"),
    print: document.getElementById("ca-print"),
    windowLine: document.getElementById("ca-window-line"),
    kpiGrid: document.getElementById("ca-kpi-grid"),
    priorLine: document.getElementById("ca-prior-line"),
    mixList: document.getElementById("ca-mix-list"),
    mixEmpty: document.getElementById("ca-mix-empty"),
    flagsList: document.getElementById("ca-flags-list"),
    chart: document.getElementById("ca-chart"),
    tableCount: document.getElementById("ca-table-count"),
    quarterTbody: document.getElementById("ca-quarter-tbody"),
    quarterEmpty: document.getElementById("ca-quarter-empty"),
    provToggle: document.getElementById("ca-prov-toggle"),
    coverageAvailable: document.getElementById("ca-coverage-available"),
    coverageAvailableEmpty: document.getElementById("ca-coverage-available-empty"),
    coverageMissing: document.getElementById("ca-coverage-missing"),
    coverageMissingEmpty: document.getElementById("ca-coverage-missing-empty"),
    limitations: document.getElementById("ca-limitations"),
    sourceLine: document.getElementById("ca-source-line")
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
    var link = el("a", "ca-src-link", label);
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
    var card = el("div", "ca-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "ca-kpi-label", label));
    if (sub) card.appendChild(el("span", "ca-kpi-sub", sub));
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
    var shift = summary.mix_shift || {};
    var latest = summary.latest || {};

    els.kpiGrid.appendChild(isNum(ttm.operating_cash_flow)
      ? kpiCard(formatMoneyCompact(ttm.operating_cash_flow),
          "Operating cash flow (TTM)",
          "Four quarters to " + formatPeriodDate(latest.as_of) +
          "; " + formatPct(shift.ocf_growth_pct, true) +
          " against the prior twelve. Everything below is " +
          "measured against this.",
          false, formatMoneyFull(ttm.operating_cash_flow))
      : kpiCard("Not available", "Operating cash flow (TTM)",
          naSub(data, "operating_cash_flow",
            "A trailing total needs four aligned quarters."), true));

    els.kpiGrid.appendChild(isNum(ttm.cash_deployment)
      ? kpiCard(formatMoneyCompact(ttm.cash_deployment),
          "Cash deployment (TTM)",
          "Capex + acquisitions + buybacks + dividends paid = " +
          formatPct(ttm.deployment_pct_of_ocf) +
          " of operating cash flow (" +
          formatPp(shift.deployment_pct_of_ocf_pp) +
          " vs prior twelve). R&D excluded — expensed.",
          false, formatMoneyFull(ttm.cash_deployment))
      : kpiCard("Not available", "Cash deployment (TTM)",
          "Not available. A tagged cash use is missing for part " +
          "of the trailing year, so no partial total is shown. " +
          "See coverage below.", true));

    els.kpiGrid.appendChild(isNum(ttm.free_cash_flow)
      ? kpiCard(formatMoneyCompact(ttm.free_cash_flow),
          "Free cash flow (TTM)",
          "Operating cash flow minus capex as filed. Capex " +
          "alone is " +
          formatPct((ttm.pct_of_ocf || {}).capex) +
          " of operating cash flow.",
          false, formatMoneyFull(ttm.free_cash_flow))
      : kpiCard("Not available", "Free cash flow (TTM)",
          naSub(data, "capex",
            "No comparable capex is tagged, so FCF is not " +
            "presented as operating cash flow."), true));

    els.kpiGrid.appendChild(isNum(ttm.shareholder_return)
      ? kpiCard(formatMoneyCompact(ttm.shareholder_return),
          "Shareholder return (TTM)",
          "Buybacks + dividends paid: " +
          formatPct(ttm.shareholder_return_pct_fcf) +
          " of free cash flow, " +
          formatPct(ttm.shareholder_return_pct_ocf) +
          " of operating cash flow.",
          false, formatMoneyFull(ttm.shareholder_return))
      : kpiCard("Not available", "Shareholder return (TTM)",
          naSub(data, "buybacks",
            "Buybacks/dividends are not tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.reinvestment_ratio_pct)
      ? kpiCard(formatPct(ttm.reinvestment_ratio_pct),
          "Reinvestment ratio (TTM)",
          "(Capex + R&D + acquisitions) ÷ operating cash flow. " +
          "R&D is expensed reinvestment already inside OCF — " +
          "effort against OCF, not an extra cash use. " +
          formatPp(shift.reinvestment_ratio_pp) +
          " vs prior twelve.")
      : kpiCard("Not available", "Reinvestment ratio (TTM)",
          naSub(data, "research_development",
            "Needs capex and R&D expense tagged for the year."), true));

    els.kpiGrid.appendChild(isNum(ttm.research_development)
      ? kpiCard(formatMoneyCompact(ttm.research_development),
          "R&D expense (TTM, expensed)",
          formatPct((ttm.pct_of_ocf || {}).research_development) +
          " of operating cash flow; " +
          formatPct(ttm.rd_pct_of_revenue) + " of revenue. " +
          "Already reduced OCF through net income.",
          false, formatMoneyFull(ttm.research_development))
      : kpiCard("Not available", "R&D expense (TTM, expensed)",
          naSub(data, "research_development",
            "No R&D expense line is tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.net_debt_flow)
      ? kpiCard(formatMoneyCompact(ttm.net_debt_flow),
          "Net debt flow (TTM)",
          "Long-term debt issued minus repaid. Positive is net " +
          "borrowing — read it beside buybacks of " +
          formatMoneyCompact(ttm.buybacks) + ".",
          false, formatMoneyFull(ttm.net_debt_flow))
      : kpiCard("Not available", "Net debt flow (TTM)",
          naSub(data, "debt_issued",
            "Both debt issued and debt repaid must be reported."), true));

    els.kpiGrid.appendChild(isNum(ttm.acquisitions)
      ? kpiCard(formatMoneyCompact(ttm.acquisitions),
          "Acquisitions (TTM)",
          formatPct((ttm.pct_of_ocf || {}).acquisitions) +
          " of operating cash flow; " +
          formatPct((ttm.mix_shares || {}).acquisitions) +
          " of total deployment. Tag basis in coverage below.",
          false, formatMoneyFull(ttm.acquisitions))
      : kpiCard("Not available", "Acquisitions (TTM)",
          naSub(data, "acquisitions",
            "No acquisition cash line is tagged comparably."), true));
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
    parts.push("anchored on operating-cash-flow quarters");
    if (data.cache_hit) parts.push("served from the one-hour cache");
    els.windowLine.textContent = parts.join(" · ") + ".";
  }

  function renderPriorLine(data) {
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var prior = summary.prior_ttm || {};
    var bits = [];
    function bitMoney(label, now, before) {
      if (isNum(now) && isNum(before)) {
        bits.push(label + " " + formatMoneyCompact(now) +
          " vs " + formatMoneyCompact(before));
      }
    }
    bitMoney("operating cash flow", ttm.operating_cash_flow,
      prior.operating_cash_flow);
    bitMoney("deployment", ttm.cash_deployment, prior.cash_deployment);
    bitMoney("shareholder return", ttm.shareholder_return,
      prior.shareholder_return);
    bitMoney("free cash flow", ttm.free_cash_flow, prior.free_cash_flow);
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

  function renderMix(data) {
    clear(els.mixList);
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var shift = summary.mix_shift || {};
    var mix = ttm.mix_shares || {};
    var pctOcf = ttm.pct_of_ocf || {};
    var rows = USES.filter(function (u) { return isNum(ttm[u.key]); });
    els.mixEmpty.hidden = rows.length > 0;
    if (!rows.length) {
      els.mixEmpty.textContent =
        "No trailing cash-use totals could be built — a tagged " +
        "component is missing for part of the year. The quarter " +
        "table and coverage section show what was found.";
      return;
    }
    rows.forEach(function (use) {
      var row = el("div", "ca-mix-row");
      var label = el("div", "ca-mix-label", use.label);
      label.appendChild(el("small", "",
        formatMoneyCompact(ttm[use.key]) + " trailing"));
      row.appendChild(label);
      var track = el("div", "ca-mix-track");
      var fill = el("div", "ca-mix-fill ca-mix-fill-" + use.key);
      var share = isNum(mix[use.key]) ? Number(mix[use.key]) : 0;
      fill.style.width = Math.max(0, Math.min(100, share)) + "%";
      track.appendChild(fill);
      track.setAttribute("role", "img");
      track.setAttribute("aria-label", use.label + " is " +
        formatPct(mix[use.key]) + " of cash deployment");
      row.appendChild(track);
      var figures = el("div", "ca-mix-figures",
        formatPct(mix[use.key]) + " of deployment");
      figures.appendChild(el("small", "",
        formatPct(pctOcf[use.key]) + " of OCF · mix " +
        formatPp((shift.mix_share_pp || {})[use.key]) +
        " vs prior twelve"));
      row.appendChild(figures);
      els.mixList.appendChild(row);
    });
    if (isNum(ttm.research_development)) {
      var rdRow = el("div", "ca-mix-row ca-mix-rd");
      var rdLabel = el("div", "ca-mix-label", "R&D (expensed)");
      rdLabel.appendChild(el("small", "",
        formatMoneyCompact(ttm.research_development) +
        " trailing — not in deployment"));
      rdRow.appendChild(rdLabel);
      var rdTrack = el("div", "ca-mix-track");
      var rdFill = el("div", "ca-mix-fill ca-mix-fill-rd");
      var rdShare = isNum(pctOcf.research_development)
        ? Number(pctOcf.research_development) : 0;
      rdFill.style.width = Math.max(0, Math.min(100, rdShare)) + "%";
      rdTrack.appendChild(rdFill);
      rdTrack.setAttribute("role", "img");
      rdTrack.setAttribute("aria-label", "R&D expense is " +
        formatPct(pctOcf.research_development) +
        " of operating cash flow, expensed");
      rdRow.appendChild(rdTrack);
      var rdFigures = el("div", "ca-mix-figures",
        formatPct(pctOcf.research_development) + " of OCF");
      rdFigures.appendChild(el("small", "",
        formatPp((shift.pct_of_ocf_pp || {}).research_development) +
        " vs prior twelve · bar scaled to % of OCF"));
      rdRow.appendChild(rdFigures);
      els.mixList.appendChild(rdRow);
    }
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = Array.isArray(data.flags) ? data.flags : [];
    if (!flags.length) {
      var empty = el("div", "ca-empty");
      empty.appendChild(el("strong", "", "No flag fired. "));
      empty.appendChild(document.createTextNode(
        "None of the fixed thresholds on this page was crossed in the " +
        "facts shown. That is a statement about these thresholds, not " +
        "a clean bill of health — the mix, chart, quarter table, and " +
        "coverage section still deserve a read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var item = el("article", "ca-flag");
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "ca-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        item.appendChild(el("p", "ca-flag-question", flag.question));
      }
      els.flagsList.appendChild(item);
    });
  }

  function renderChart(data) {
    clear(els.chart);
    var quarters = quartersOldestFirst(data);
    if (!quarters.length) return;
    var width = 960, height = 340;
    var pad = { left: 64, right: 24, top: 18, bottom: 44 };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    var maxVal = 0, minVal = 0;
    quarters.forEach(function (q) {
      var stack = 0;
      USES.forEach(function (u) {
        var v = metricValue(q, u.key);
        if (v !== null && v > 0) stack += v;
      });
      maxVal = Math.max(maxVal, stack);
      var ocf = metricValue(q, "operating_cash_flow");
      if (ocf !== null) {
        maxVal = Math.max(maxVal, ocf);
        minVal = Math.min(minVal, ocf);
      }
    });
    if (maxVal === 0 && minVal === 0) { maxVal = 10; minVal = -10; }
    var span = (maxVal - minVal) * 1.12 || 1;
    var top = maxVal + span * 0.06;
    function y(v) { return pad.top + ((top - v) / span) * plotH; }
    var groupW = plotW / quarters.length;
    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      role: "presentation", focusable: "false"
    });
    [maxVal, 0, minVal].forEach(function (tick) {
      svg.appendChild(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick),
        stroke: tick === 0 ? "currentColor" : "var(--ca-grid)",
        "stroke-width": tick === 0 ? 1.4 : 1
      }));
      svg.appendChild(svgEl("text", {
        x: pad.left - 8, y: y(tick) + 4, "text-anchor": "end",
        fill: "currentColor", "font-size": 12
      }, formatMoneyCompact(tick)));
    });
    quarters.forEach(function (q, i) {
      var cx = pad.left + i * groupW + groupW / 2;
      var base = 0;
      USES.forEach(function (u) {
        var v = metricValue(q, u.key);
        if (v === null || v <= 0) return;
        var seg = svgEl("rect", {
          x: cx - groupW * 0.32,
          y: y(base + v),
          width: groupW * 0.64,
          height: Math.max(1, y(base) - y(base + v)),
          fill: u.color, opacity: 0.88, rx: 1.5
        });
        seg.appendChild(svgEl("title", {},
          u.label + ", " + quarterLabel(q) + ": " +
          formatMoneyFull(v)));
        svg.appendChild(seg);
        base += v;
      });
      if (!(quarters.length > 8 && i % 2 === 1 &&
            i !== quarters.length - 1)) {
        svg.appendChild(svgEl("text", {
          x: cx, y: height - 16, "text-anchor": "middle",
          fill: "currentColor", "font-size": 12
        }, shortQuarterLabel(q)));
      }
    });
    var segment = [];
    function flush() {
      if (segment.length > 1) {
        svg.appendChild(svgEl("polyline", {
          points: segment.join(" "),
          fill: "none", stroke: "var(--ca-sbc)", "stroke-width": 2.5,
          "stroke-linejoin": "round", "stroke-linecap": "round"
        }));
      }
      segment = [];
    }
    quarters.forEach(function (q, i) {
      var ocf = metricValue(q, "operating_cash_flow");
      var cx = pad.left + i * groupW + groupW / 2;
      if (ocf === null) { flush(); return; }
      segment.push(cx.toFixed(1) + "," + y(ocf).toFixed(1));
      var dot = svgEl("circle", {
        cx: cx, cy: y(ocf), r: 3.2, fill: "var(--ca-sbc)"
      });
      dot.appendChild(svgEl("title", {},
        "Operating cash flow, " + quarterLabel(q) + ": " +
        formatMoneyFull(ocf)));
      svg.appendChild(dot);
    });
    flush();
    els.chart.appendChild(svg);
  }

  function derivedMark(title) {
    var mark = el("span", "ca-derived-mark", " †");
    if (title) mark.title = title;
    return mark;
  }

  function moneyCell(value, naTitle, derivation) {
    var td = el("td", "ca-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ca-na", "—"));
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
    var td = el("td", "ca-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ca-na", "—"));
      td.title = naTitle;
      return td;
    }
    td.appendChild(el("span", "", formatPct(value, signed)));
    return td;
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "ca-prov-row");
    var td = el("td", "ca-prov-cell");
    td.colSpan = 12;
    var list = el("ul", "ca-prov-list");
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
    var derived = quarter.derived || {};
    [["Cash deployment", derived.cash_deployment,
      derived.cash_deployment_basis],
     ["Free cash flow", derived.free_cash_flow,
      derived.free_cash_flow_basis],
     ["Shareholder return", derived.shareholder_return,
      derived.shareholder_return_basis],
     ["Net debt flow", derived.net_debt_flow,
      derived.net_debt_flow_basis]].forEach(function (row) {
      if (!isNum(row[1])) return;
      var item = el("li", "");
      item.appendChild(el("strong", "", row[0] + " (derived): "));
      item.appendChild(document.createTextNode(
        formatMoneyFull(row[1]) +
        (row[2] ? " · " + row[2] : "")));
      list.appendChild(item);
    });
    if (!list.children.length) {
      td.appendChild(el("span", "ca-na",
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
      var qCell = el("th", "ca-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "ca-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "ca-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      function metricCell(key, naTitle) {
        var metric = metrics[key];
        return moneyCell(
          metric && isNum(metric.value) ? metric.value : null,
          naTitle,
          metric && metric.derived ? metric.derivation : null);
      }
      tr.appendChild(metricCell("operating_cash_flow",
        "Operating cash flow was not reported or derivable " +
        "for this quarter."));
      tr.appendChild(metricCell("capex",
        "Capex was not reported or derivable for this quarter."));
      tr.appendChild(metricCell("acquisitions",
        "Acquisitions were not reported or derivable for " +
        "this quarter."));
      tr.appendChild(metricCell("buybacks",
        "Buybacks were not reported or derivable for this quarter."));
      tr.appendChild(metricCell("dividends_paid",
        "Dividends paid were not reported or derivable for " +
        "this quarter."));
      tr.appendChild(moneyCell(derived.cash_deployment,
        derived.cash_deployment_basis ||
          "Deployment needs every tagged cash use for the quarter."));
      tr.appendChild(pctCell(derived.deployment_pct_of_ocf,
        derived.pct_of_ocf_basis ||
          "Needs positive operating cash flow and deployment."));
      tr.appendChild(pctCell(derived.shareholder_return_pct_fcf,
        "Needs positive free cash flow and shareholder return."));
      tr.appendChild(metricCell("research_development",
        "R&D expense was not reported or derivable for this " +
        "quarter."));
      tr.appendChild(moneyCell(derived.net_debt_flow,
        derived.net_debt_flow_basis ||
          "Needs both debt issued and debt repaid."));
      var srcCell = el("td", "ca-src-cell");
      var toggle = el("button", "ca-chip-btn ca-prov-btn", "Sources");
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
        li.appendChild(el("span", "ca-coverage-tag", " · " + item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    missing.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      var tags = Array.isArray(item.tags_tried) && item.tags_tried.length
        ? " Tried: " + item.tags_tried.join(", ") + "." : "";
      li.appendChild(el("span", "ca-coverage-note",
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
    els.companyEyebrow.textContent = "Capital Allocation Anatomy · " + ticker;
    els.resultsHeading.textContent = name + " (" + ticker + ")";
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = generated
      ? "Computed " + generated + " from SEC EDGAR XBRL company facts."
      : "Computed from SEC EDGAR XBRL company facts.";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.cashflowLink.href = "cash-flow-anatomy?ticker=" +
      encodeURIComponent(ticker);
    els.pershareLink.href = "per-share?ticker=" +
      encodeURIComponent(ticker);
    renderWindowLine(data);
    renderKpis(data);
    renderPriorLine(data);
    renderMix(data);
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
      "Capital Allocation Anatomy unavailable for " +
        (data.ticker || state.ticker),
      data.error || "Not enough quarterly XBRL history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Capital Allocation Anatomy could not load",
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
    var derivedKeys = ["free_cash_flow", "cash_deployment",
      "deployment_pct_of_ocf", "reinvestment",
      "reinvestment_ratio_pct", "shareholder_return",
      "shareholder_return_pct_ocf", "shareholder_return_pct_fcf",
      "net_debt_flow", "sbc_pct_of_ocf", "capex_pct_of_revenue",
      "rd_pct_of_revenue"];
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
      "-capital-allocation-anatomy.csv";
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
    var lines = [
      "Capital Allocation Anatomy — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Trailing twelve months to " +
        formatPeriodDate((summary.latest || {}).as_of),
      "Operating cash flow: " +
        formatMoneyCompact(ttm.operating_cash_flow) +
        " · Deployment: " + formatMoneyCompact(ttm.cash_deployment) +
        " (" + formatPct(ttm.deployment_pct_of_ocf) + " of OCF)",
      "Capex " + formatMoneyCompact(ttm.capex) +
        " · Acquisitions " + formatMoneyCompact(ttm.acquisitions) +
        " · Buybacks " + formatMoneyCompact(ttm.buybacks) +
        " · Dividends paid " + formatMoneyCompact(ttm.dividends_paid),
      "R&D (expensed, not in deployment): " +
        formatMoneyCompact(ttm.research_development) +
        " · Reinvestment ratio: " +
        formatPct(ttm.reinvestment_ratio_pct),
      "Shareholder return: " +
        formatMoneyCompact(ttm.shareholder_return) + " (" +
        formatPct(ttm.shareholder_return_pct_fcf) +
        " of FCF) · Net debt flow: " +
        formatMoneyCompact(ttm.net_debt_flow),
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR XBRL company facts via " +
        "https://earningsbrief.pages.dev/capital-allocation?ticker=" +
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
    showStatus("", "Loading Capital Allocation Anatomy for " +
      normalized + "…",
      "Fetching SEC XBRL company facts and aligning twelve quarters " +
      "of operating cash flow and its deployment. " +
      "First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/capital-allocation?ticker=" +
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
          renderError("The Capital Allocation Anatomy service " +
            "returned an unreadable response. Retry shortly.", true);
          return;
        }
        if (data.status === "ok") {
          els.statusCard.hidden = true;
          renderResults(data, Boolean(options.focusResults));
        } else if (data.status === "unavailable") {
          renderUnavailable(data, true);
        } else {
          renderError(data.error ||
            "Capital Allocation Anatomy could not complete this " +
            "scan. Retry shortly.", true);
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
          : "The Capital Allocation Anatomy service could not be " +
            "reached. Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".ca-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  document.querySelectorAll(".ca-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      document.querySelectorAll(".ca-order-btn").forEach(function (b) {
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
    els.quarterTbody.querySelectorAll(".ca-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
    els.quarterTbody.querySelectorAll(".ca-prov-btn")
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
    els.quarterTbody.querySelectorAll(".ca-prov-row")
      .forEach(function (row) {
        printRestore.push(row.hidden);
        row.hidden = false;
      });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    els.quarterTbody.querySelectorAll(".ca-prov-row")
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

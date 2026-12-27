// Balance Sheet X-Ray — can the balance sheet carry the business?
//
// Payload strings are untrusted filing text. This file therefore never
// assigns payload content through innerHTML: every label, note, tag,
// and accession is inserted with textContent or DOM text nodes, and
// SVG is built with createElementNS. Source links are accepted only
// when they parse as http/https URLs. Ratios, flags, and derivations
// come from the backend exactly as computed there; this UI formats
// them and adds no score, verdict, or recommendation. Nulls are shown
// as honest absences, never as zeros.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var METRIC_LABELS = {
    total_assets: "Total assets",
    current_assets: "Current assets",
    cash_and_equivalents: "Cash and equivalents",
    short_term_investments: "Short-term investments",
    receivables: "Receivables (current, net)",
    inventory: "Inventory (net)",
    ppe_net: "Property, plant & equipment (net)",
    goodwill: "Goodwill",
    intangibles: "Intangible assets (net)",
    current_liabilities: "Current liabilities",
    payables: "Accounts payable (current)",
    total_liabilities: "Total liabilities",
    total_debt: "Total debt",
    equity: "Total equity",
    retained_earnings: "Retained earnings / (deficit)",
    revenue: "Revenue (quarter)",
    cost_of_revenue: "Cost of revenue (quarter)",
    operating_income: "Operating income (quarter)",
    interest_expense: "Interest expense (quarter)",
    depreciation_amortization: "Depreciation & amortization (quarter)",
    operating_cash_flow: "Operating cash flow (quarter)"
  };
  var METRIC_ORDER = Object.keys(METRIC_LABELS);

  var els = {
    form: document.getElementById("bs-form"),
    ticker: document.getElementById("bs-ticker"),
    submit: document.getElementById("bs-submit"),
    statusCard: document.getElementById("bs-status-card"),
    statusHeading: document.getElementById("bs-status-heading"),
    statusTag: document.getElementById("bs-status-tag"),
    status: document.getElementById("bs-status"),
    loading: document.getElementById("bs-loading"),
    statusActions: document.getElementById("bs-status-actions"),
    retry: document.getElementById("bs-retry"),
    results: document.getElementById("bs-results"),
    companyEyebrow: document.getElementById("bs-company-eyebrow"),
    resultsHeading: document.getElementById("bs-results-heading"),
    generated: document.getElementById("bs-generated"),
    briefingLink: document.getElementById("bs-briefing-link"),
    qualityLink: document.getElementById("bs-quality-link"),
    csv: document.getElementById("bs-csv"),
    copySummary: document.getElementById("bs-copy-summary"),
    copyStatus: document.getElementById("bs-copy-status"),
    print: document.getElementById("bs-print"),
    windowLine: document.getElementById("bs-window-line"),
    kpiGrid: document.getElementById("bs-kpi-grid"),
    growthLine: document.getElementById("bs-growth-line"),
    flagsList: document.getElementById("bs-flags-list"),
    cycleGrid: document.getElementById("bs-cycle-grid"),
    cycleEmpty: document.getElementById("bs-cycle-empty"),
    mixList: document.getElementById("bs-mix-list"),
    mixEmpty: document.getElementById("bs-mix-empty"),
    linesChart: document.getElementById("bs-lines-chart"),
    tableCount: document.getElementById("bs-table-count"),
    quarterTbody: document.getElementById("bs-quarter-tbody"),
    quarterEmpty: document.getElementById("bs-quarter-empty"),
    provToggle: document.getElementById("bs-prov-toggle"),
    coverageAvailable: document.getElementById("bs-coverage-available"),
    coverageAvailableEmpty: document.getElementById("bs-coverage-available-empty"),
    coverageMissing: document.getElementById("bs-coverage-missing"),
    coverageMissingEmpty: document.getElementById("bs-coverage-missing-empty"),
    limitations: document.getElementById("bs-limitations"),
    sourceLine: document.getElementById("bs-source-line")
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

  function ratioValue(quarter, key) {
    var ratios = quarter && quarter.ratios ? quarter.ratios : {};
    return isNum(ratios[key]) ? Number(ratios[key]) : null;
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

  function formatMultiple(value) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    return (amount < 0 ? "−" : "") + Math.abs(amount).toFixed(2) + "×";
  }

  function formatDays(value) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    return (amount < 0 ? "−" : "") + Math.abs(amount).toFixed(0) + " days";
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
    var link = el("a", "bs-src-link", label);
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
    els.submit.textContent = isBusy ? "Running X-Ray…" : "Run X-Ray";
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
    var card = el("div", "bs-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "bs-kpi-label", label));
    if (sub) card.appendChild(el("span", "bs-kpi-sub", sub));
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
    var latest = summary.latest || {};
    var ratios = summary.ratios || {};
    var cycle = summary.cycle || {};
    var asOf = latest.as_of ? formatPeriodDate(latest.as_of) : "latest period end";

    els.kpiGrid.appendChild(isNum(ratios.current_ratio)
      ? kpiCard(formatMultiple(ratios.current_ratio), "Current ratio",
          "Current assets ÷ current liabilities at " + asOf +
          ". Working capital " + formatMoneyCompact(latest.working_capital) + ".")
      : kpiCard("Not available", "Current ratio",
          naSub(data, "current_assets",
            "No classified balance sheet is reported."), true));

    els.kpiGrid.appendChild(isNum(ratios.quick_ratio)
      ? kpiCard(formatMultiple(ratios.quick_ratio), "Quick ratio",
          "Cash + short-term investments + receivables, over current " +
          "liabilities. Cash ratio " + formatMultiple(ratios.cash_ratio) + ".")
      : kpiCard("Not available", "Quick ratio",
          naSub(data, "receivables",
            "Quick assets cannot be built from the facts filed."), true));

    var netDebt = latest.net_debt;
    els.kpiGrid.appendChild(isNum(netDebt)
      ? kpiCard(
          latest.is_net_cash
            ? formatMoneyCompact(Math.abs(netDebt)) + " net cash"
            : formatMoneyCompact(netDebt) + " net debt",
          "Net debt / net cash",
          "Total debt " + formatMoneyCompact(latest.total_debt) +
          " minus liquid assets " + formatMoneyCompact(latest.liquid_assets) +
          ". " + (latest.liquid_basis || ""),
          false, formatMoneyFull(netDebt))
      : kpiCard("Not available", "Net debt / net cash",
          naSub(data, "total_debt",
            "Debt or liquid assets are not tagged comparably."), true));

    var leverage = isNum(ratios.net_debt_to_ebitda_proxy)
      ? formatMultiple(ratios.net_debt_to_ebitda_proxy)
      : isNum(ratios.net_debt_to_ttm_ocf)
        ? formatMultiple(ratios.net_debt_to_ttm_ocf) : null;
    els.kpiGrid.appendChild(leverage
      ? kpiCard(leverage, "Net debt leverage",
          (isNum(ratios.net_debt_to_ebitda_proxy)
            ? "Net debt ÷ trailing operating income + depreciation & " +
              "amortization (a proxy, not covenant EBITDA). "
            : "") +
          (isNum(ratios.net_debt_to_ttm_ocf)
            ? "Net debt ÷ trailing operating cash flow is " +
              formatMultiple(ratios.net_debt_to_ttm_ocf) + "."
            : ""))
      : kpiCard(latest.is_net_cash ? "Net cash" : "Not available",
          "Net debt leverage",
          latest.is_net_cash
            ? "Liquid assets exceed total debt, so a leverage multiple " +
              "would mislead and is not shown."
            : naSub(data, "operating_income",
                "Trailing earnings or cash flow cannot support a multiple."),
          !latest.is_net_cash));

    els.kpiGrid.appendChild(isNum(ratios.interest_coverage_ttm)
      ? kpiCard(formatMultiple(ratios.interest_coverage_ttm),
          "Interest coverage (trailing)",
          "Trailing operating income ÷ trailing interest expense.")
      : kpiCard("Not available", "Interest coverage (trailing)",
          naSub(data, "interest_expense",
            "Interest expense is not tagged, or trailing operating " +
            "income is not positive."), true));

    els.kpiGrid.appendChild(isNum(ratios.equity_ratio_pct)
      ? kpiCard(formatPct(ratios.equity_ratio_pct), "Equity share of assets",
          "Equity " + formatMoneyCompact(latest.equity) + " of total assets " +
          formatMoneyCompact(latest.total_assets) + " at " + asOf + ". " +
          (isNum(latest.tangible_equity)
            ? "Tangible equity (after goodwill + intangibles) " +
              formatMoneyCompact(latest.tangible_equity) + "."
            : ""))
      : kpiCard("Not available", "Equity share of assets",
          naSub(data, "equity", "Equity is not tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ratios.goodwill_intangibles_pct_assets)
      ? kpiCard(formatPct(ratios.goodwill_intangibles_pct_assets),
          "Goodwill + intangibles",
          "Share of total assets that is acquisition goodwill and " +
          "intangible assets rather than cash, plant, or receivables.")
      : kpiCard("Not available", "Goodwill + intangibles",
          naSub(data, "goodwill",
            "Neither goodwill nor intangibles are tagged."), true));

    els.kpiGrid.appendChild(isNum(cycle.ccc_days)
      ? kpiCard(formatDays(cycle.ccc_days), "Cash conversion cycle",
          "Receivable + inventory − payable days" +
          (isNum(cycle.ccc_days_year_ago)
            ? "; a year earlier it was " +
              formatDays(cycle.ccc_days_year_ago) + "."
            : "."))
      : kpiCard("Not available", "Cash conversion cycle",
          naSub(data, "inventory",
            "One or more cycle legs are not reported."), true));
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
    parts.push("anchored on " +
      (METRIC_LABELS[win.anchor_metric] || "reported facts").toLowerCase());
    if (data.cache_hit) parts.push("served from the one-hour cache");
    els.windowLine.textContent = parts.join(" · ") + ".";
  }

  function renderGrowthLine(data) {
    var growth = (data.summary && data.summary.growth) || {};
    var bits = [];
    function bit(label, value) {
      if (isNum(value)) bits.push(label + " " + formatPct(value, true));
    }
    bit("receivables", growth.receivables_yoy_pct);
    bit("inventory", growth.inventory_yoy_pct);
    bit("payables", growth.payables_yoy_pct);
    bit("total assets", growth.total_assets_yoy_pct);
    bit("total debt", growth.total_debt_yoy_pct);
    bit("equity", growth.equity_yoy_pct);
    var flowBits = [];
    if (isNum(growth.revenue_ttm_yoy_pct)) {
      flowBits.push("trailing revenue " +
        formatPct(growth.revenue_ttm_yoy_pct, true));
    }
    if (isNum(growth.cost_ttm_yoy_pct)) {
      flowBits.push("trailing cost of revenue " +
        formatPct(growth.cost_ttm_yoy_pct, true));
    }
    if (!bits.length && !flowBits.length) {
      els.growthLine.hidden = true;
      els.growthLine.textContent = "";
      return;
    }
    var text = "Year over year at the latest period end: " +
      bits.join(", ") + ".";
    if (flowBits.length) {
      text += " Against " + flowBits.join(" and ") +
        " over the same span — the comparison behind the " +
        "receivables and inventory flags.";
    }
    els.growthLine.textContent = text;
    els.growthLine.hidden = false;
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = Array.isArray(data.flags) ? data.flags : [];
    if (!flags.length) {
      var empty = el("div", "bs-empty");
      empty.appendChild(el("strong", "", "No flag fired. "));
      empty.appendChild(document.createTextNode(
        "None of the fixed thresholds on this page was crossed in the " +
        "facts shown. That is a statement about these thresholds, not " +
        "a clean bill of health — the quarter table and coverage " +
        "section still deserve a read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var item = el("article", "bs-flag");
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "bs-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        item.appendChild(el("p", "bs-flag-question", flag.question));
      }
      els.flagsList.appendChild(item);
    });
  }

  function renderCycle(data) {
    clear(els.cycleGrid);
    var cycle = (data.summary && data.summary.cycle) || {};
    var cells = [
      [cycle.dso_days, "Receivable days",
       "Receivables ÷ trailing revenue × 365. How long customers " +
       "take to pay, on average."],
      [cycle.dio_days, "Inventory days",
       "Inventory ÷ trailing cost of revenue × 365. How long stock " +
       "sits before it sells."],
      [cycle.dpo_days, "Payable days",
       "Payables ÷ trailing cost of revenue × 365. How long the " +
       "company takes to pay suppliers."],
      [cycle.ccc_days, "Cash conversion cycle",
       "Receivable + inventory − payable days" +
       (isNum(cycle.ccc_days_year_ago)
         ? "; " + formatDays(cycle.ccc_days_year_ago) +
           " a year earlier."
         : ".")]
    ];
    var any = cells.some(function (c) { return isNum(c[0]); });
    els.cycleEmpty.hidden = any;
    if (!any) {
      els.cycleEmpty.textContent =
        "The cash conversion cycle cannot be built for this filer: " +
        "receivables, inventory, or payables are not reported " +
        "comparably. See the coverage section for the tags tried.";
      return;
    }
    cells.forEach(function (cell) {
      var node = el("div", "bs-cycle-cell");
      node.appendChild(el("strong", "", formatDays(cell[0])));
      node.appendChild(el("span", "bs-cycle-label", cell[1]));
      node.appendChild(el("span", "bs-cycle-sub", cell[2]));
      els.cycleGrid.appendChild(node);
    });
  }

  function renderMix(data) {
    clear(els.mixList);
    var mix = data.summary && Array.isArray(data.summary.asset_mix)
      ? data.summary.asset_mix : null;
    els.mixEmpty.hidden = Boolean(mix && mix.length);
    if (!mix || !mix.length) {
      els.mixEmpty.textContent =
        "Asset mix is not shown for this filer: at least one named " +
        "component (liquid assets, receivables, inventory, plant, " +
        "or goodwill + intangibles) is not reported for the latest " +
        "period end, so a residual would be a plug, not a fact. " +
        "The quarter table shows what is reported.";
      return;
    }
    mix.forEach(function (part) {
      var row = el("div", "bs-mix-row");
      row.appendChild(el("span", "bs-mix-label", part.label));
      var track = el("div", "bs-mix-track");
      track.setAttribute("aria-hidden", "true");
      var fill = el("div", "bs-mix-fill");
      var pct = isNum(part.pct_assets)
        ? Math.max(0, Math.min(100, Number(part.pct_assets))) : 0;
      fill.style.width = pct + "%";
      track.appendChild(fill);
      row.appendChild(track);
      var value = el("span", "bs-mix-value",
        formatMoneyCompact(part.value) + " · " +
        formatPct(part.pct_assets));
      value.title = formatMoneyFull(part.value);
      row.appendChild(value);
      els.mixList.appendChild(row);
    });
  }

  function lineSegments(points) {
    var segments = [];
    var current = [];
    points.forEach(function (point) {
      if (point.value === null) {
        if (current.length) segments.push(current);
        current = [];
      } else {
        current.push(point);
      }
    });
    if (current.length) segments.push(current);
    return segments;
  }

  function renderLines(data) {
    clear(els.linesChart);
    var quarters = quartersOldestFirst(data);
    if (!quarters.length) return;
    var series = [
      { key: "current_ratio", label: "Current ratio",
        color: "var(--bs-ocf)", scale: 1 },
      { key: "quick_ratio", label: "Quick ratio",
        color: "var(--bs-fcf)", scale: 1 },
      { key: "equity_ratio_pct", label: "Equity % of assets ÷ 10",
        color: "var(--bs-ni)", scale: 0.1 }
    ];
    var width = 960, height = 320;
    var pad = { left: 56, right: 16, top: 18, bottom: 44 };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    var maxValue = 0;
    series.forEach(function (s) {
      quarters.forEach(function (q) {
        var v = ratioValue(q, s.key);
        if (v !== null) maxValue = Math.max(maxValue, v * s.scale);
      });
    });
    if (maxValue <= 0) maxValue = 1;
    maxValue *= 1.15;
    function x(i) {
      return pad.left + (quarters.length === 1
        ? plotW / 2 : (i / (quarters.length - 1)) * plotW);
    }
    function y(v) { return pad.top + plotH - (v / maxValue) * plotH; }
    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      role: "presentation", focusable: "false"
    });
    // 1× reference line: current assets exactly cover current bills.
    if (maxValue > 1) {
      svg.appendChild(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y(1), y2: y(1),
        stroke: "var(--bs-grid)", "stroke-width": 1,
        "stroke-dasharray": "5 5"
      }));
      svg.appendChild(svgEl("text", {
        x: width - pad.right, y: y(1) - 6, "text-anchor": "end",
        fill: "currentColor", "font-size": 12
      }, "1×"));
    }
    [0, maxValue / 2, maxValue].forEach(function (tick) {
      svg.appendChild(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick),
        stroke: "var(--bs-grid)", "stroke-width": 1
      }));
      svg.appendChild(svgEl("text", {
        x: pad.left - 8, y: y(tick) + 4, "text-anchor": "end",
        fill: "currentColor", "font-size": 12
      }, tick.toFixed(1) + "×"));
    });
    quarters.forEach(function (q, i) {
      if (quarters.length > 8 && i % 2 === 1 &&
          i !== quarters.length - 1) return;
      svg.appendChild(svgEl("text", {
        x: x(i), y: height - 16, "text-anchor": "middle",
        fill: "currentColor", "font-size": 12
      }, shortQuarterLabel(q)));
    });
    series.forEach(function (s) {
      var points = quarters.map(function (q, i) {
        var v = ratioValue(q, s.key);
        return { x: x(i), value: v === null ? null : v * s.scale,
                 raw: v, quarter: q };
      });
      lineSegments(points).forEach(function (segment) {
        if (segment.length > 1) {
          svg.appendChild(svgEl("polyline", {
            points: segment.map(function (p) {
              return p.x + "," + y(p.value);
            }).join(" "),
            fill: "none", stroke: s.color, "stroke-width": 2.5,
            "stroke-linejoin": "round", "stroke-linecap": "round"
          }));
        }
      });
      points.forEach(function (p) {
        if (p.value === null) return;
        var dot = svgEl("circle", {
          cx: p.x, cy: y(p.value), r: 3.5, fill: s.color
        });
        var title = svgEl("title", {},
          s.label + ", " + quarterLabel(p.quarter) + ": " +
          (s.key === "equity_ratio_pct"
            ? formatPct(p.raw) : formatMultiple(p.raw)));
        dot.appendChild(title);
        svg.appendChild(dot);
      });
    });
    els.linesChart.appendChild(svg);
  }

  function derivedMark(title) {
    var mark = el("span", "bs-derived-mark", " †");
    if (title) mark.title = title;
    return mark;
  }

  function moneyMetricCell(quarter, key) {
    var td = el("td", "bs-num");
    var metric = quarter.metrics ? quarter.metrics[key] : null;
    if (!metric || !isNum(metric.value)) {
      td.appendChild(el("span", "bs-na", "—"));
      td.title = (METRIC_LABELS[key] || key) +
        " was not reported for this quarter in the facts used.";
      return td;
    }
    var span = el("span", "", formatMoneyCompact(metric.value));
    span.title = formatMoneyFull(metric.value) +
      (metric.tag ? " · " + metric.tag : "");
    td.appendChild(span);
    if (metric.derived) td.appendChild(derivedMark(metric.derivation));
    return td;
  }

  function ratioMoneyCell(value, derivation, naTitle) {
    var td = el("td", "bs-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "bs-na", "—"));
      td.title = naTitle;
      return td;
    }
    var span = el("span", "", formatMoneyCompact(value));
    span.title = formatMoneyFull(value);
    td.appendChild(span);
    td.appendChild(derivedMark(derivation));
    return td;
  }

  function ratioCell(value, formatter, naTitle) {
    var td = el("td", "bs-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "bs-na", "—"));
      td.title = naTitle;
      return td;
    }
    td.appendChild(el("span", "", formatter(value)));
    return td;
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "bs-prov-row");
    var td = el("td", "bs-prov-cell");
    td.colSpan = 12;
    var list = el("ul", "bs-prov-list");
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
      td.appendChild(el("span", "bs-na",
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
      var tr = el("tr", "");
      var qCell = el("th", "bs-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "bs-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "bs-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      tr.appendChild(moneyMetricCell(quarter, "total_assets"));
      tr.appendChild(moneyMetricCell(quarter, "current_assets"));
      tr.appendChild(moneyMetricCell(quarter, "current_liabilities"));
      tr.appendChild(ratioMoneyCell(ratioValue(quarter, "liquid_assets"),
        "Cash + short-term investments as filed (cash only where no " +
        "short-term investments row aligns).",
        "Liquid assets cannot be built for this quarter."));
      tr.appendChild(moneyMetricCell(quarter, "total_debt"));
      tr.appendChild(ratioMoneyCell(ratioValue(quarter, "net_debt"),
        "Total debt − liquid assets. Negative is net cash.",
        "Net debt needs both total debt and liquid assets."));
      tr.appendChild(moneyMetricCell(quarter, "equity"));
      tr.appendChild(ratioCell(ratioValue(quarter, "current_ratio"),
        formatMultiple,
        "Current ratio needs current assets and current liabilities."));
      tr.appendChild(ratioCell(ratioValue(quarter, "quick_ratio"),
        formatMultiple,
        "Quick ratio needs liquid assets, receivables, and current " +
        "liabilities."));
      tr.appendChild(ratioCell(ratioValue(quarter, "equity_ratio_pct"),
        function (v) { return formatPct(v); },
        "Equity share needs equity and total assets."));
      var srcCell = el("td", "bs-src-cell");
      var toggle = el("button", "bs-chip-btn bs-prov-btn", "Sources");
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
        li.appendChild(el("span", "bs-coverage-tag", " · " + item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    missing.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      var tags = Array.isArray(item.tags_tried) && item.tags_tried.length
        ? " Tried: " + item.tags_tried.join(", ") + "." : "";
      li.appendChild(el("span", "bs-coverage-note",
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
    els.companyEyebrow.textContent = "Balance Sheet X-Ray · " + ticker;
    els.resultsHeading.textContent = name + " (" + ticker + ")";
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = generated
      ? "Computed " + generated + " from SEC EDGAR XBRL company facts."
      : "Computed from SEC EDGAR XBRL company facts.";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.qualityLink.href = "earnings-quality?ticker=" +
      encodeURIComponent(ticker);
    renderWindowLine(data);
    renderKpis(data);
    renderGrowthLine(data);
    renderFlags(data);
    renderCycle(data);
    renderMix(data);
    renderLines(data);
    renderTable();
    renderCoverage(data);
    renderLimitations(data);
    if (focusResults) els.resultsHeading.focus();
  }

  function renderUnavailable(data, focusStatus) {
    state.data = data;
    els.results.hidden = true;
    showStatus("unavailable",
      "Balance Sheet X-Ray unavailable for " +
        (data.ticker || state.ticker),
      data.error || "Not enough quarterly XBRL history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Balance Sheet X-Ray could not load",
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
    var header = ["ticker", "period_end", "label"]
      .concat(METRIC_ORDER)
      .concat(["working_capital", "liquid_assets", "net_debt",
        "current_ratio", "quick_ratio", "cash_ratio",
        "equity_ratio_pct", "debt_to_assets_pct",
        "goodwill_intangibles_pct_assets", "tangible_equity"]);
    var lines = [header.map(csvCell).join(",")];
    data.quarters.forEach(function (quarter) {
      var row = [data.ticker || state.ticker, quarter.period_end,
        quarter.label || ""];
      METRIC_ORDER.forEach(function (key) {
        var v = metricValue(quarter, key);
        row.push(v === null ? "" : v);
      });
      ["working_capital", "liquid_assets", "net_debt", "current_ratio",
       "quick_ratio", "cash_ratio", "equity_ratio_pct",
       "debt_to_assets_pct", "goodwill_intangibles_pct_assets",
       "tangible_equity"].forEach(function (key) {
        var v = ratioValue(quarter, key);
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
      "-balance-sheet-xray.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function summaryText() {
    var data = state.data;
    if (!data || !data.summary) return "";
    var summary = data.summary;
    var latest = summary.latest || {};
    var ratios = summary.ratios || {};
    var cycle = summary.cycle || {};
    var lines = [
      "Balance Sheet X-Ray — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Latest period end: " + formatPeriodDate(latest.as_of),
      "Current ratio: " + formatMultiple(ratios.current_ratio) +
        " · Quick ratio: " + formatMultiple(ratios.quick_ratio),
      (latest.is_net_cash ? "Net cash: " : "Net debt: ") +
        (isNum(latest.net_debt)
          ? formatMoneyCompact(Math.abs(latest.net_debt)) : "not available"),
      "Equity share of assets: " + formatPct(ratios.equity_ratio_pct),
      "Cash conversion cycle: " + formatDays(cycle.ccc_days) +
        " (receivable " + formatDays(cycle.dso_days) +
        ", inventory " + formatDays(cycle.dio_days) +
        ", payable " + formatDays(cycle.dpo_days) + ")",
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR XBRL company facts via " +
        "https://earningsbrief.pages.dev/balance-sheet?ticker=" +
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
    showStatus("", "Loading Balance Sheet X-Ray for " + normalized + "…",
      "Fetching SEC XBRL company facts and aligning twelve quarters " +
      "of assets, liabilities, debt, equity, and supporting flows. " +
      "First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/balance-sheet?ticker=" +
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
          renderError("The Balance Sheet X-Ray service returned an " +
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
            "Balance Sheet X-Ray could not complete this scan. " +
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
          : "The Balance Sheet X-Ray service could not be reached. " +
            "Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".bs-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  document.querySelectorAll(".bs-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      document.querySelectorAll(".bs-order-btn").forEach(function (b) {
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
    els.quarterTbody.querySelectorAll(".bs-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
    els.quarterTbody.querySelectorAll(".bs-prov-btn")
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
    els.quarterTbody.querySelectorAll(".bs-prov-row")
      .forEach(function (row) {
        printRestore.push(row.hidden);
        row.hidden = false;
      });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    els.quarterTbody.querySelectorAll(".bs-prov-row")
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

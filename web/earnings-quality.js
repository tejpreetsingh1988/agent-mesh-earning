// Earnings Quality X-Ray — is reported profit turning into cash?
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
  var TIMEOUT_MS = 90000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var METRIC_LABELS = {
    revenue: "Revenue",
    gross_profit: "Gross profit",
    net_income: "Net income",
    operating_cash_flow: "Operating cash flow",
    capex: "Capital expenditures (capex)",
    free_cash_flow: "Free cash flow",
    share_based_compensation: "Share-based compensation",
    buybacks: "Share buybacks",
    dividends_paid: "Dividends paid",
    cash_and_equivalents: "Cash and equivalents",
    short_term_investments: "Short-term investments",
    total_assets: "Total assets",
    total_debt: "Total debt"
  };
  var METRIC_ORDER = [
    "revenue", "gross_profit", "net_income", "operating_cash_flow",
    "capex", "free_cash_flow", "share_based_compensation", "buybacks",
    "dividends_paid", "cash_and_equivalents", "short_term_investments",
    "total_assets", "total_debt"
  ];

  var els = {
    form: document.getElementById("eq-form"),
    ticker: document.getElementById("eq-ticker"),
    submit: document.getElementById("eq-submit"),
    statusCard: document.getElementById("eq-status-card"),
    statusHeading: document.getElementById("eq-status-heading"),
    statusTag: document.getElementById("eq-status-tag"),
    status: document.getElementById("eq-status"),
    loading: document.getElementById("eq-loading"),
    statusActions: document.getElementById("eq-status-actions"),
    retry: document.getElementById("eq-retry"),
    results: document.getElementById("eq-results"),
    companyEyebrow: document.getElementById("eq-company-eyebrow"),
    resultsHeading: document.getElementById("eq-results-heading"),
    generated: document.getElementById("eq-generated"),
    briefingLink: document.getElementById("eq-briefing-link"),
    csv: document.getElementById("eq-csv"),
    copySummary: document.getElementById("eq-copy-summary"),
    copyStatus: document.getElementById("eq-copy-status"),
    print: document.getElementById("eq-print"),
    windowLine: document.getElementById("eq-window-line"),
    kpiGrid: document.getElementById("eq-kpi-grid"),
    growthLine: document.getElementById("eq-growth-line"),
    flagsList: document.getElementById("eq-flags-list"),
    barsChart: document.getElementById("eq-bars-chart"),
    linesChart: document.getElementById("eq-lines-chart"),
    tableCount: document.getElementById("eq-table-count"),
    quarterTbody: document.getElementById("eq-quarter-tbody"),
    quarterEmpty: document.getElementById("eq-quarter-empty"),
    provToggle: document.getElementById("eq-prov-toggle"),
    coverageAvailable: document.getElementById("eq-coverage-available"),
    coverageAvailableEmpty: document.getElementById("eq-coverage-available-empty"),
    coverageMissing: document.getElementById("eq-coverage-missing"),
    coverageMissingEmpty: document.getElementById("eq-coverage-missing-empty"),
    limitations: document.getElementById("eq-limitations"),
    sourceLine: document.getElementById("eq-source-line")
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

  function formatInt(value) {
    return new Intl.NumberFormat("en-CA", { maximumFractionDigits: 0 })
      .format(Number(value));
  }

  // Compact money for display ($1.23B / $456M); full value goes in title.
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

  // Axis money: $B with one decimal, $M below a billion.
  function formatAxisMoney(value) {
    var amount = Number(value);
    var abs = Math.abs(amount);
    var sign = amount < 0 ? "−" : "";
    function trim(n) {
      return (Math.round(n * 10) / 10).toString().replace(/\.0$/, "");
    }
    if (abs >= 1e9) return sign + "$" + trim(abs / 1e9) + "B";
    if (abs >= 1e6) return sign + "$" + trim(abs / 1e6) + "M";
    if (abs >= 1e3) return sign + "$" + trim(abs / 1e3) + "K";
    return sign + "$" + trim(abs);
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

  function formatShareCount(value) {
    if (!isNum(value)) return "—";
    return new Intl.NumberFormat("en-CA", {
      notation: "compact", maximumFractionDigits: 2
    }).format(Number(value));
  }

  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  // Parse yyyy-mm-dd by hand so the printed date never shifts by timezone.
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
        ? url.href
        : "";
    } catch (error) {
      return "";
    }
  }

  function sourceLink(url, label) {
    var safe = safeHttpUrl(url);
    if (!safe) return null;
    var link = el("a", "eq-src-link", label);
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
    var card = el("div", "eq-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "eq-kpi-label", label));
    if (sub) card.appendChild(el("span", "eq-kpi-sub", sub));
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
    var ttm = summary.ttm || null;
    var ratios = summary.ratios || {};
    var balance = summary.balance || null;
    var shares = summary.shares || null;
    var counts = summary.counts || {};
    var ttmNote = ttm
      ? "Trailing twelve months to " +
        formatPeriodDate(ttm.period_ends && ttm.period_ends[0]) + "."
      : "Fewer than four complete quarters were available, so no trailing-twelve-month total is shown.";

    var conv = ratios.cash_conversion_ocf_ttm;
    els.kpiGrid.appendChild(kpiCard(
      isNum(conv) ? formatMultiple(conv) : "Not available",
      "Cash conversion (TTM)",
      isNum(conv)
        ? "Operating cash flow per dollar of net income. " +
          (ttm ? formatMoneyCompact(ttm.operating_cash_flow) + " OCF vs " +
            formatMoneyCompact(ttm.net_income) + " net income. " : "") + ttmNote
        : ttm && isNum(ttm.net_income) && Number(ttm.net_income) <= 0
          ? "Not available. Net income over the trailing twelve months was not positive, so the multiple is undefined — the dollar figures are in the table."
          : naSub(data, "operating_cash_flow",
              "Operating cash flow or net income could not be totalled for four quarters."),
      !isNum(conv),
      isNum(conv) ? "TTM operating cash flow ÷ TTM net income = " +
        Number(conv).toFixed(4) : ""));

    var fcfConv = ratios.fcf_conversion_ttm;
    els.kpiGrid.appendChild(kpiCard(
      isNum(fcfConv) ? formatMultiple(fcfConv) : "Not available",
      "Free-cash-flow conversion (TTM)",
      isNum(fcfConv)
        ? "Free cash flow per dollar of net income, after capex. " +
          (ttm ? formatMoneyCompact(ttm.free_cash_flow) + " FCF" +
            (isNum(ratios.fcf_margin_ttm)
              ? " (" + formatPct(ratios.fcf_margin_ttm) + " of revenue)" : "") +
            ". " : "") + ttmNote
        : naSub(data, "capex",
            "Capex or operating cash flow could not be totalled for four quarters, so free cash flow is not shown."),
      !isNum(fcfConv),
      isNum(fcfConv) ? "TTM free cash flow ÷ TTM net income = " +
        Number(fcfConv).toFixed(4) : ""));

    var sbcPct = ratios.sbc_pct_revenue_ttm;
    els.kpiGrid.appendChild(kpiCard(
      isNum(sbcPct) ? formatPct(sbcPct) : "Not available",
      "Share-based pay % of revenue (TTM)",
      isNum(sbcPct)
        ? (ttm && isNum(ttm.share_based_compensation)
            ? formatMoneyCompact(ttm.share_based_compensation) +
              " of share-based compensation over twelve months. "
            : "") +
          "A non-cash expense in net income that dilutes holders instead — watch the share count below."
        : naSub(data, "share_based_compensation",
            "No share-based compensation fact was found for this filer."),
      !isNum(sbcPct), ""));

    var capexPct = ratios.capex_pct_revenue_ttm;
    els.kpiGrid.appendChild(kpiCard(
      isNum(capexPct) ? formatPct(capexPct) : "Not available",
      "Capex % of revenue (TTM)",
      isNum(capexPct)
        ? (ttm && isNum(ttm.capex)
            ? formatMoneyCompact(ttm.capex) + " of capital expenditures. " : "") +
          (isNum(ratios.capex_pct_ocf_ttm)
            ? "That is " + formatPct(ratios.capex_pct_ocf_ttm) +
              " of operating cash flow."
            : "Share of operating cash flow not available.")
        : naSub(data, "capex",
            "No capital-expenditures fact was found for this filer — common for banks and insurers."),
      !isNum(capexPct), ""));

    var returnPct = ratios.capital_return_pct_fcf_ttm;
    els.kpiGrid.appendChild(kpiCard(
      isNum(returnPct) ? formatPct(returnPct) : "Not available",
      "Capital return % of FCF (TTM)",
      isNum(returnPct)
        ? (ttm && isNum(ttm.capital_return)
            ? formatMoneyCompact(ttm.capital_return) + " returned (" +
              formatMoneyCompact(ttm.buybacks) + " buybacks + " +
              formatMoneyCompact(ttm.dividends_paid) + " dividends). "
            : "") +
          "Above 100% means returns were funded from cash on hand or debt, not current free cash flow."
        : naSub(data, "buybacks",
            "Buybacks, dividends, or free cash flow could not be totalled for four quarters."),
      !isNum(returnPct), ""));

    if (balance && isNum(balance.net_debt)) {
      var netCash = balance.is_net_cash === true || Number(balance.net_debt) < 0;
      els.kpiGrid.appendChild(kpiCard(
        formatMoneyCompact(Math.abs(Number(balance.net_debt))),
        netCash ? "Net cash (latest balance sheet)" : "Net debt (latest balance sheet)",
        "As of " + formatPeriodDate(balance.as_of) + ": " +
          formatMoneyCompact(balance.cash_and_equivalents) + " cash" +
          (isNum(balance.short_term_investments)
            ? " + " + formatMoneyCompact(balance.short_term_investments) +
              " short-term investments" : "") +
          " vs " + formatMoneyCompact(balance.total_debt) + " total debt" +
          (balance.debt_basis ? " (" + balance.debt_basis + ")" : "") + "." +
          (isNum(balance.net_debt_to_ttm_ocf)
            ? " Net debt is " + formatMultiple(balance.net_debt_to_ttm_ocf) +
              " trailing-twelve-month operating cash flow."
            : ""),
        false,
        "Total debt " + formatMoneyFull(balance.total_debt) +
          " − cash " + formatMoneyFull(balance.cash_and_equivalents) +
          (isNum(balance.short_term_investments)
            ? " − short-term investments " +
              formatMoneyFull(balance.short_term_investments) : "")));
    } else {
      els.kpiGrid.appendChild(kpiCard(
        "Not available",
        "Net debt / net cash",
        naSub(data, "total_debt",
          "Cash or total debt was not reported on a basis this page can use."),
        true, ""));
    }

    if (shares && isNum(shares.change_pct)) {
      els.kpiGrid.appendChild(kpiCard(
        formatPct(shares.change_pct, true),
        "Share count change (year over year)",
        formatShareCount(shares.latest) + " shares" +
          (shares.latest_date ? " at " + formatPeriodDate(shares.latest_date) : "") +
          " vs " + formatShareCount(shares.year_ago) +
          (shares.year_ago_date
            ? " at " + formatPeriodDate(shares.year_ago_date) : "") +
          ". Buybacks shrink the count; share-based pay grows it — this is the net.",
        false,
        isNum(shares.latest)
          ? formatInt(shares.latest) + " shares vs " +
            (isNum(shares.year_ago) ? formatInt(shares.year_ago) : "—") +
            " a year earlier"
          : ""));
    } else {
      els.kpiGrid.appendChild(kpiCard(
        "Not available",
        "Share count change (year over year)",
        "Not available. Comparable share-count facts a year apart were not found in the filings used.",
        true, ""));
    }

    var compared = counts.quarters_compared;
    if (isNum(counts.quarters_ocf_below_net_income) && isNum(compared)) {
      els.kpiGrid.appendChild(kpiCard(
        formatInt(counts.quarters_ocf_below_net_income) + " of " +
          formatInt(compared),
        "Quarters OCF ran below net income",
        "Quarters in the window where operating cash flow was less than reported profit" +
          (isNum(counts.quarters_fcf_negative)
            ? "; free cash flow was negative in " +
              formatInt(counts.quarters_fcf_negative) + " of them"
            : "") +
          ". Occasional quarters are timing; a persistent run is the question.",
        false, ""));
    } else {
      els.kpiGrid.appendChild(kpiCard(
        "Not available",
        "Quarters OCF ran below net income",
        naSub(data, "operating_cash_flow",
          "No quarter had both net income and operating cash flow to compare."),
        true, ""));
    }
  }

  function renderWindowLine(data) {
    var win = data.window || {};
    var summary = data.summary || {};
    var ttm = summary.ttm || null;
    var ratios = summary.ratios || {};
    var parts = [];
    if (isNum(win.quarters_shown)) {
      parts.push("Window: " + formatInt(win.quarters_shown) + " of " +
        formatInt(win.quarters_requested || 12) + " quarters" +
        (win.from_period_end && win.to_period_end
          ? ", period ends " + formatPeriodDate(win.from_period_end) +
            " to " + formatPeriodDate(win.to_period_end)
          : "") +
        (win.anchor_metric
          ? ", anchored on " +
            (METRIC_LABELS[win.anchor_metric] || win.anchor_metric).toLowerCase()
          : "") + ".");
    }
    if (ttm) {
      parts.push("Trailing twelve months: revenue " +
        formatMoneyCompact(ttm.revenue) + ", net income " +
        formatMoneyCompact(ttm.net_income) +
        (isNum(ratios.net_margin_ttm)
          ? " (" + formatPct(ratios.net_margin_ttm) + " net margin)" : "") +
        ", operating cash flow " + formatMoneyCompact(ttm.operating_cash_flow) +
        ", free cash flow " + formatMoneyCompact(ttm.free_cash_flow) + ".");
    }
    if (isNum(ratios.accrual_ratio_assets_latest_pct)) {
      parts.push("Latest accrual ratio (accrual gap ÷ total assets): " +
        formatPct(ratios.accrual_ratio_assets_latest_pct) + ".");
    }
    els.windowLine.textContent = parts.join(" ");
  }

  function renderGrowthLine(data) {
    clear(els.growthLine);
    var growth = data.summary && data.summary.prior_ttm_growth;
    if (!growth) {
      els.growthLine.hidden = true;
      return;
    }
    var items = [
      ["revenue", growth.revenue_pct],
      ["net income", growth.net_income_pct],
      ["operating cash flow", growth.operating_cash_flow_pct],
      ["free cash flow", growth.free_cash_flow_pct]
    ].filter(function (item) { return isNum(item[1]); });
    if (!items.length) {
      els.growthLine.hidden = true;
      return;
    }
    els.growthLine.appendChild(el("span", "",
      "Trailing twelve months vs the prior twelve: "));
    items.forEach(function (item, index) {
      if (index) els.growthLine.appendChild(document.createTextNode(" · "));
      els.growthLine.appendChild(document.createTextNode(item[0] + " "));
      els.growthLine.appendChild(el("b", "", formatPct(item[1], true)));
    });
    els.growthLine.appendChild(document.createTextNode(
      ". Growth in profit that outruns growth in cash flow, year after year, is worth a question."));
    els.growthLine.hidden = false;
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = Array.isArray(data.flags) ? data.flags : [];
    if (!flags.length) {
      var empty = el("div", "eq-empty");
      empty.appendChild(el("strong", "", "No flag fired"));
      empty.appendChild(document.createTextNode(
        "No deterministic flag threshold was crossed in this window. " +
        "That is the absence of a prompt, not a clean bill of health: " +
        "the thresholds only catch the patterns they were written for, " +
        "and the quarter table below is still the evidence to read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var card = el("article", "eq-flag");
      card.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.detail) card.appendChild(el("p", "", flag.detail));
      if (flag.question) {
        var question = el("p", "eq-flag-question");
        question.appendChild(el("b", "", "Ask: "));
        question.appendChild(document.createTextNode(String(flag.question)));
        card.appendChild(question);
      }
      els.flagsList.appendChild(card);
    });
  }

  // Round a magnitude up to a 1 / 2 / 2.5 / 5 × 10^n axis bound.
  function niceCeil(value) {
    if (!(value > 0)) return 1;
    var power = Math.pow(10, Math.floor(Math.log10(value)));
    var scaled = value / power;
    var steps = [1, 1.25, 1.6, 2, 2.5, 3.2, 4, 5, 6.4, 8, 10];
    for (var i = 0; i < steps.length; i++) {
      if (scaled <= steps[i]) return steps[i] * power;
    }
    return 10 * power;
  }

  function renderBars(data) {
    clear(els.barsChart);
    var quarters = quartersOldestFirst(data);
    var series = [
      { key: "net_income", label: "Net income", className: "eq-bar-ni" },
      { key: "operating_cash_flow", label: "Operating cash flow", className: "eq-bar-ocf" },
      { key: "free_cash_flow", label: "Free cash flow", className: "eq-bar-fcf" }
    ];
    var maxPos = 0;
    var minNeg = 0;
    var present = 0;
    quarters.forEach(function (quarter) {
      series.forEach(function (item) {
        var value = metricValue(quarter, item.key);
        if (value !== null) {
          present++;
          maxPos = Math.max(maxPos, value);
          minNeg = Math.min(minNeg, value);
        }
      });
    });
    if (!quarters.length || !present) {
      els.barsChart.appendChild(el("p", "eq-card-sub",
        "No net income, operating cash flow, or free cash flow facts were returned for this window, so there is nothing honest to chart. The coverage section below names what was missing."));
      els.barsChart.setAttribute("aria-label",
        "No profit or cash-flow data to chart for this window.");
      return;
    }

    var width = 960, height = 420;
    var margin = { left: 72, right: 16, top: 16, bottom: 46 };
    var plotW = width - margin.left - margin.right;
    var plotH = height - margin.top - margin.bottom;
    // Asymmetric domain: a mostly-positive series does not waste half
    // the chart on an empty negative axis, but the zero line is always
    // in frame so negative quarters read honestly.
    var boundTop = niceCeil(maxPos || 1);
    var boundBottom = minNeg < 0 ? -niceCeil(-minNeg) : 0;
    function y(value) {
      return margin.top + plotH -
        ((value - boundBottom) / (boundTop - boundBottom)) * plotH;
    }

    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      "aria-hidden": "true", focusable: "false"
    });
    var ticks = [boundTop, boundTop / 2, 0];
    if (boundBottom < 0) ticks.push(boundBottom / 2, boundBottom);
    var lastLabelY = -Infinity;
    ticks.forEach(function (value) {
      var yy = y(value);
      svg.appendChild(svgEl("line", {
        x1: margin.left, x2: width - margin.right, y1: yy, y2: yy,
        "class": value === 0 ? "eq-svg-zero" : "eq-svg-grid"
      }));
      // A shallow negative range crams its labels against the zero
      // label; skip labels that would collide (gridline stays).
      if (yy - lastLabelY < 18) return;
      lastLabelY = yy;
      svg.appendChild(svgEl("text", {
        x: margin.left - 8, y: yy + 4, "text-anchor": "end",
        "class": "eq-svg-axis-label"
      }, formatAxisMoney(value)));
    });

    var groupW = plotW / quarters.length;
    var barW = Math.max(4, Math.min(20, groupW / 3 - 4));
    quarters.forEach(function (quarter, index) {
      var groupX = margin.left + index * groupW;
      var barsW = barW * 3 + 6;
      var startX = groupX + (groupW - barsW) / 2;
      series.forEach(function (item, seriesIndex) {
        var value = metricValue(quarter, item.key);
        if (value === null) return;
        var top = y(Math.max(value, 0));
        var bottom = y(Math.min(value, 0));
        var rect = svgEl("rect", {
          x: startX + seriesIndex * (barW + 3),
          y: top,
          width: barW,
          height: Math.max(1.5, bottom - top),
          rx: 2,
          "class": item.className
        });
        rect.appendChild(svgEl("title", {},
          quarterLabel(quarter) + " (" + formatPeriodDate(quarter.period_end) +
          ") — " + item.label + ": " + formatMoneyFull(value)));
        svg.appendChild(rect);
      });
      svg.appendChild(svgEl("text", {
        x: groupX + groupW / 2, y: height - margin.bottom + 20,
        "text-anchor": "middle", "class": "eq-svg-quarter-label"
      }, shortQuarterLabel(quarter)));
    });
    els.barsChart.appendChild(svg);

    var latest = quarters[quarters.length - 1];
    var counts = data.summary && data.summary.counts ? data.summary.counts : {};
    els.barsChart.setAttribute("aria-label",
      "Grouped bars, oldest to newest, " + quarterLabel(quarters[0]) +
      " to " + quarterLabel(latest) +
      ": net income, operating cash flow, and free cash flow per quarter. " +
      "Latest quarter net income " +
      formatMoneyCompact(metricValue(latest, "net_income")) +
      ", operating cash flow " +
      formatMoneyCompact(metricValue(latest, "operating_cash_flow")) +
      ", free cash flow " +
      formatMoneyCompact(metricValue(latest, "free_cash_flow")) + "." +
      (isNum(counts.quarters_ocf_below_net_income) &&
        isNum(counts.quarters_compared)
        ? " Operating cash flow ran below net income in " +
          counts.quarters_ocf_below_net_income + " of " +
          counts.quarters_compared + " compared quarters."
        : "") +
      " Exact values are in the quarter table below.");
  }

  function lineSegments(points) {
    var segments = [];
    var current = [];
    points.forEach(function (point) {
      if (point === null) {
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
    var series = [
      {
        key: "cash_conversion_ocf", label: "Cash conversion",
        lineClass: "eq-line-conv", dotClass: "eq-dot-conv",
        axis: "multiple", format: formatMultiple
      },
      {
        key: "sbc_pct_revenue", label: "SBC % of revenue",
        lineClass: "eq-line-sbc", dotClass: "eq-dot-sbc",
        axis: "pct", format: function (v) { return formatPct(v); }
      },
      {
        key: "capex_pct_revenue", label: "Capex % of revenue",
        lineClass: "eq-line-capex", dotClass: "eq-dot-capex",
        axis: "pct", format: function (v) { return formatPct(v); }
      }
    ];
    var values = {};
    var present = 0;
    series.forEach(function (item) {
      values[item.key] = quarters.map(function (quarter) {
        var value = ratioValue(quarter, item.key);
        if (value !== null) present++;
        return value;
      });
    });
    if (!quarters.length || !present) {
      els.linesChart.appendChild(el("p", "eq-card-sub",
        "No cash-conversion, share-based-compensation, or capex ratios could be computed for this window — the underlying facts are listed as missing below rather than estimated."));
      els.linesChart.setAttribute("aria-label",
        "No conversion or intensity ratios to chart for this window.");
      return;
    }

    var pctMax = 0, pctMin = 0, convMax = 1, convMin = 0;
    series.forEach(function (item) {
      values[item.key].forEach(function (value) {
        if (value === null) return;
        if (item.axis === "pct") {
          pctMax = Math.max(pctMax, value);
          pctMin = Math.min(pctMin, value);
        } else {
          convMax = Math.max(convMax, value);
          convMin = Math.min(convMin, value);
        }
      });
    });
    pctMax = niceCeil(pctMax || 1);
    pctMin = pctMin < 0 ? -niceCeil(-pctMin) : 0;
    convMax = niceCeil(convMax);
    convMin = convMin < 0 ? -niceCeil(-convMin) : 0;

    var width = 960, height = 380;
    var margin = { left: 64, right: 64, top: 16, bottom: 46 };
    var plotW = width - margin.left - margin.right;
    var plotH = height - margin.top - margin.bottom;
    function x(index) {
      return quarters.length === 1
        ? margin.left + plotW / 2
        : margin.left + (index / (quarters.length - 1)) * plotW;
    }
    function yPct(value) {
      return margin.top + plotH -
        ((value - pctMin) / (pctMax - pctMin)) * plotH;
    }
    function yConv(value) {
      return margin.top + plotH -
        ((value - convMin) / (convMax - convMin)) * plotH;
    }

    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      "aria-hidden": "true", focusable: "false"
    });
    [0, 0.25, 0.5, 0.75, 1].forEach(function (fraction) {
      var yy = margin.top + fraction * plotH;
      svg.appendChild(svgEl("line", {
        x1: margin.left, x2: width - margin.right, y1: yy, y2: yy,
        "class": "eq-svg-grid"
      }));
      var pctValue = pctMax - fraction * (pctMax - pctMin);
      svg.appendChild(svgEl("text", {
        x: margin.left - 8, y: yy + 4, "text-anchor": "end",
        "class": "eq-svg-axis-label"
      }, formatPct(pctValue)));
      var convValue = convMax - fraction * (convMax - convMin);
      svg.appendChild(svgEl("text", {
        x: width - margin.right + 8, y: yy + 4, "text-anchor": "start",
        "class": "eq-svg-axis-label"
      }, formatMultiple(convValue)));
    });
    // 1.00x reference: operating cash flow exactly equals net income.
    if (convMin <= 1 && convMax >= 1) {
      var refY = yConv(1);
      svg.appendChild(svgEl("line", {
        x1: margin.left, x2: width - margin.right, y1: refY, y2: refY,
        "class": "eq-svg-refline"
      }));
      svg.appendChild(svgEl("text", {
        x: width - margin.right - 4, y: refY - 6, "text-anchor": "end",
        "class": "eq-svg-axis-label"
      }, "1.00× = OCF equals net income"));
    }
    quarters.forEach(function (quarter, index) {
      svg.appendChild(svgEl("text", {
        x: x(index), y: height - margin.bottom + 20,
        "text-anchor": "middle", "class": "eq-svg-quarter-label"
      }, shortQuarterLabel(quarter)));
    });

    series.forEach(function (item) {
      var yFor = item.axis === "pct" ? yPct : yConv;
      var points = values[item.key].map(function (value, index) {
        return value === null ? null : { x: x(index), y: yFor(value), value: value, index: index };
      });
      lineSegments(points).forEach(function (segment) {
        if (segment.length < 2) return;
        svg.appendChild(svgEl("polyline", {
          points: segment.map(function (point) {
            return point.x.toFixed(1) + "," + point.y.toFixed(1);
          }).join(" "),
          "class": "eq-svg-line " + item.lineClass
        }));
      });
      points.forEach(function (point) {
        if (!point) return;
        var dot = svgEl("circle", {
          cx: point.x, cy: point.y, r: 3.6, "class": item.dotClass
        });
        dot.appendChild(svgEl("title", {},
          quarterLabel(quarters[point.index]) + " (" +
          formatPeriodDate(quarters[point.index].period_end) + ") — " +
          item.label + ": " + item.format(point.value)));
        svg.appendChild(dot);
      });
    });
    els.linesChart.appendChild(svg);

    var latestParts = [];
    var gapParts = [];
    series.forEach(function (item) {
      var seriesValues = values[item.key];
      var gaps = seriesValues.filter(function (v) { return v === null; }).length;
      for (var i = seriesValues.length - 1; i >= 0; i--) {
        if (seriesValues[i] !== null) {
          latestParts.push(item.label.toLowerCase() + " " +
            item.format(seriesValues[i]) + " in " +
            quarterLabel(quarters[i]));
          break;
        }
      }
      if (gaps) {
        gapParts.push(item.label.toLowerCase() + " missing in " + gaps +
          (gaps === 1 ? " quarter" : " quarters"));
      }
    });
    els.linesChart.setAttribute("aria-label",
      "Lines over " + quarters.length + " quarters, oldest to newest: " +
      "cash conversion in multiples (right axis), share-based " +
      "compensation and capex as percents of revenue (left axis). " +
      "Most recent values: " + latestParts.join("; ") + "." +
      (gapParts.length
        ? " Gaps where a ratio is undefined or unreported: " +
          gapParts.join("; ") + "."
        : " No gaps.") +
      " Exact values are in the quarter table below.");
  }

  function derivedMark(title) {
    var mark = el("span", "eq-derived", " †");
    mark.title = title;
    mark.setAttribute("aria-label", "derived value");
    return mark;
  }

  function moneyMetricCell(quarter, key) {
    var metric = quarter.metrics ? quarter.metrics[key] : null;
    var td = el("td", "eq-num");
    if (!metric || !isNum(metric.value)) {
      td.className += " eq-cell-na";
      td.textContent = "—";
      td.title = (METRIC_LABELS[key] || key) +
        " was not reported for this quarter in the facts used.";
      return td;
    }
    td.appendChild(document.createTextNode(formatMoneyCompact(metric.value)));
    td.title = formatMoneyFull(metric.value) +
      (metric.tag ? " · XBRL " + metric.tag : "");
    if (metric.derived) {
      td.appendChild(derivedMark(metric.derivation ||
        "Derived by formula, not reported directly."));
    }
    return td;
  }

  function ratioMoneyCell(value, derivation, naTitle) {
    var td = el("td", "eq-num");
    if (!isNum(value)) {
      td.className += " eq-cell-na";
      td.textContent = "—";
      td.title = naTitle;
      return td;
    }
    td.appendChild(document.createTextNode(formatMoneyCompact(value)));
    td.title = formatMoneyFull(value);
    td.appendChild(derivedMark(derivation));
    return td;
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "eq-prov-row");
    var td = el("td", "eq-prov");
    td.colSpan = 11;
    var details = el("details");
    details.appendChild(el("summary", "",
      "Sources for " + quarterLabel(quarter) +
      " — XBRL tag, form, filed date, accession"));
    var list = el("ul", "eq-prov-list");
    var shown = 0;
    METRIC_ORDER.forEach(function (key) {
      var metric = quarter.metrics ? quarter.metrics[key] : null;
      if (!metric || !isNum(metric.value)) return;
      shown++;
      var item = el("li");
      item.appendChild(el("b", "", (METRIC_LABELS[key] || key) + ": "));
      item.appendChild(document.createTextNode(formatMoneyFull(metric.value)));
      if (metric.derived) {
        item.appendChild(derivedMark(metric.derivation ||
          "Derived by formula, not reported directly."));
        if (metric.derivation) {
          item.appendChild(document.createTextNode(" " + metric.derivation));
        }
      }
      var meta = [];
      if (metric.tag) meta.push("XBRL " + metric.tag);
      if (metric.form) meta.push("Form " + metric.form);
      if (metric.filed) meta.push("filed " + formatPeriodDate(metric.filed));
      if (meta.length) {
        item.appendChild(document.createTextNode(" · "));
        var code = el("code", "", meta.join(" · "));
        item.appendChild(code);
      }
      var link = sourceLink(metric.source_url,
        metric.accession ? "Accession " + metric.accession + " ↗" : "SEC filing ↗");
      if (link) {
        item.appendChild(document.createTextNode(" · "));
        item.appendChild(link);
      } else if (metric.accession) {
        item.appendChild(document.createTextNode(
          " · Accession " + metric.accession));
      }
      list.appendChild(item);
    });
    if (!shown) {
      list.appendChild(el("li", "",
        "No metric facts were returned for this quarter."));
    }
    details.appendChild(list);
    td.appendChild(details);
    tr.appendChild(td);
    return tr;
  }

  function renderTable() {
    var data = state.data;
    clear(els.quarterTbody);
    document.querySelectorAll(".eq-order-btn").forEach(function (button) {
      var on = button.getAttribute("data-order") === state.order;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", String(on));
    });
    els.provToggle.setAttribute("aria-pressed", "false");
    els.provToggle.textContent = "Expand all sources";

    var quarters = data && Array.isArray(data.quarters)
      ? data.quarters.slice() : [];
    if (state.order === "oldest") quarters.reverse();

    els.tableCount.textContent = quarters.length
      ? quarters.length + (quarters.length === 1 ? " quarter" : " quarters") +
        ", " + (state.order === "oldest" ? "oldest first" : "newest first") +
        ". † marks a derived value; hover or expand Sources for its basis."
      : "";

    if (!quarters.length) {
      clear(els.quarterEmpty);
      els.quarterEmpty.appendChild(el("strong", "", "No quarters returned"));
      els.quarterEmpty.appendChild(document.createTextNode(
        "The service returned no quarterly facts for this ticker. " +
        "Nothing is estimated to fill the table — see the coverage " +
        "section for which metrics were missing."));
      els.quarterEmpty.hidden = false;
      return;
    }
    els.quarterEmpty.hidden = true;

    quarters.forEach(function (quarter) {
      var tr = el("tr");
      var quarterTd = el("td");
      quarterTd.appendChild(el("span", "eq-cell-name", quarterLabel(quarter)));
      quarterTd.appendChild(el("span", "eq-cell-sub",
        "Period end " + formatPeriodDate(quarter.period_end)));
      tr.appendChild(quarterTd);

      tr.appendChild(moneyMetricCell(quarter, "revenue"));
      tr.appendChild(moneyMetricCell(quarter, "net_income"));
      tr.appendChild(moneyMetricCell(quarter, "operating_cash_flow"));
      tr.appendChild(moneyMetricCell(quarter, "free_cash_flow"));
      tr.appendChild(moneyMetricCell(quarter, "share_based_compensation"));
      tr.appendChild(moneyMetricCell(quarter, "capex"));
      tr.appendChild(ratioMoneyCell(
        ratioValue(quarter, "capital_return"),
        "Derived: share buybacks + dividends paid for the quarter.",
        "Buybacks and dividends paid were not both reported for this quarter."));

      var convTd = el("td", "eq-num");
      var conv = ratioValue(quarter, "cash_conversion_ocf");
      if (conv === null) {
        convTd.className += " eq-cell-na";
        convTd.textContent = "—";
        var ni = metricValue(quarter, "net_income");
        convTd.title = ni !== null && ni <= 0
          ? "Undefined: net income was not positive this quarter, so operating cash flow ÷ net income has no useful meaning."
          : "Operating cash flow or net income was not reported this quarter.";
      } else {
        convTd.appendChild(document.createTextNode(formatMultiple(conv)));
        convTd.title = "Operating cash flow ÷ net income = " + conv.toFixed(4);
        convTd.appendChild(derivedMark(
          "Derived: operating cash flow ÷ net income (only when net income is positive)."));
      }
      tr.appendChild(convTd);

      tr.appendChild(ratioMoneyCell(
        ratioValue(quarter, "accrual_gap"),
        "Derived: net income − operating cash flow. Positive means profit ran ahead of operating cash.",
        "Net income or operating cash flow was not reported this quarter."));

      var sourceTd = el("td");
      var sourceMetric = quarter.metrics && quarter.metrics.net_income &&
          quarter.metrics.net_income.source_url
        ? quarter.metrics.net_income
        : quarter.metrics && quarter.metrics.revenue
          ? quarter.metrics.revenue
          : null;
      var link = sourceMetric
        ? sourceLink(sourceMetric.source_url, "SEC filing ↗") : null;
      if (link) {
        sourceTd.appendChild(link);
        var sub = [];
        if (sourceMetric.form) sub.push("Form " + sourceMetric.form);
        if (sourceMetric.filed) {
          sub.push("filed " + formatPeriodDate(sourceMetric.filed));
        }
        if (sub.length) {
          sourceTd.appendChild(el("span", "eq-cell-sub", sub.join(" · ")));
        }
      } else {
        sourceTd.className = "eq-cell-na";
        sourceTd.textContent = "—";
        sourceTd.title = "No source link was returned for this quarter.";
      }
      tr.appendChild(sourceTd);
      els.quarterTbody.appendChild(tr);
      els.quarterTbody.appendChild(provenanceRow(quarter));
    });
  }

  function renderCoverage(data) {
    clear(els.coverageAvailable);
    clear(els.coverageMissing);
    var coverage = data.coverage || {};
    var available = Array.isArray(coverage.available) ? coverage.available : [];
    var missing = Array.isArray(coverage.missing) ? coverage.missing : [];

    available.forEach(function (item) {
      var li = el("li");
      li.appendChild(el("b", "",
        item.label || METRIC_LABELS[item.metric] || item.metric || "Metric"));
      if (item.tag) {
        li.appendChild(document.createTextNode("XBRL "));
        li.appendChild(el("code", "", item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    if (!available.length) {
      clear(els.coverageAvailableEmpty);
      els.coverageAvailableEmpty.appendChild(el("strong", "",
        "No metrics available"));
      els.coverageAvailableEmpty.appendChild(document.createTextNode(
        "No matching XBRL facts were found for this filer in the window."));
      els.coverageAvailableEmpty.hidden = false;
    } else {
      els.coverageAvailableEmpty.hidden = true;
    }

    missing.forEach(function (item) {
      var li = el("li");
      li.appendChild(el("b", "",
        item.label || METRIC_LABELS[item.metric] || item.metric || "Metric"));
      var tags = Array.isArray(item.tags_tried) ? item.tags_tried : [];
      if (tags.length) {
        li.appendChild(document.createTextNode("Tags tried: "));
        tags.forEach(function (tag, index) {
          if (index) li.appendChild(document.createTextNode(", "));
          li.appendChild(el("code", "", tag));
        });
        li.appendChild(document.createTextNode(". "));
      }
      if (item.note) li.appendChild(document.createTextNode(String(item.note)));
      els.coverageMissing.appendChild(li);
    });
    if (!missing.length) {
      clear(els.coverageMissingEmpty);
      els.coverageMissingEmpty.appendChild(el("strong", "",
        "Nothing missing"));
      els.coverageMissingEmpty.appendChild(document.createTextNode(
        "Every metric this page looks for was found in the filer’s SEC facts. Individual quarters can still lack a fact; those cells show — in the table."));
      els.coverageMissingEmpty.hidden = false;
    } else {
      els.coverageMissingEmpty.hidden = true;
    }
  }

  function renderLimitations(data) {
    clear(els.limitations);
    var limitations = Array.isArray(data.limitations) ? data.limitations : [];
    limitations.forEach(function (text) {
      els.limitations.appendChild(el("li", "", text));
    });
    var description = data.source && data.source.description
      ? String(data.source.description) : "";
    els.sourceLine.textContent = description
      ? "Source: " + description
      : "Source: SEC XBRL company facts, as returned by the Earnings Ledger service.";
  }

  function renderResults(data, focusResults) {
    state.data = data;
    state.order = "newest";
    els.statusCard.hidden = true;
    els.results.hidden = false;
    els.copyStatus.textContent = "";
    var ticker = data.ticker || state.ticker;
    els.companyEyebrow.textContent = ticker + " · Earnings Quality X-Ray" +
      (data.cik ? " · CIK " + data.cik : "");
    els.resultsHeading.textContent =
      "Earnings quality at " + (data.company_name || ticker);
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = [
      generated ? "Scanned " + generated : "",
      data.cache_hit ? "served from Quality X-Ray cache" : "fresh SEC facts scan",
      "flags are questions, not verdicts — no score, no advice"
    ].filter(Boolean).join(" · ");
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);

    renderWindowLine(data);
    renderKpis(data);
    renderGrowthLine(data);
    renderFlags(data);
    renderBars(data);
    renderLines(data);
    renderTable();
    renderCoverage(data);
    renderLimitations(data);
    if (focusResults) els.resultsHeading.focus({ preventScroll: false });
  }

  function renderUnavailable(data, focusStatus) {
    state.data = null;
    els.results.hidden = true;
    var reason = data.reason || {};
    var company = data.company_name || data.ticker || state.ticker;
    showStatus(
      "unavailable",
      "Quality X-Ray unavailable for " + company,
      reason.message ||
        "Earnings-quality data is not available for this ticker. It may " +
        "not report the needed XBRL facts to the SEC, or the company " +
        "could not be matched in EDGAR.",
      "Unavailable",
      true,
      reason.retryable === false
    );
    if (focusStatus) els.statusHeading.focus({ preventScroll: false });
  }

  function renderError(message, focusStatus) {
    state.data = null;
    els.results.hidden = true;
    showStatus(
      "error",
      "Could not load " + state.ticker + " Quality X-Ray",
      message || "The service did not return a usable result. Retry shortly.",
      "Retry",
      true,
      false
    );
    if (focusStatus) els.statusHeading.focus({ preventScroll: false });
  }

  function csvCell(value) {
    if (value === null || value === undefined) return "";
    var text = String(value);
    return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function downloadCsv() {
    var data = state.data;
    if (!data) return;
    var ratioKeys = [
      "net_margin_pct", "gross_margin_pct", "ocf_margin_pct",
      "fcf_margin_pct", "cash_conversion_ocf", "fcf_conversion",
      "accrual_gap", "accrual_ratio_assets_pct", "sbc_pct_revenue",
      "capex_pct_revenue", "capital_return", "capital_return_pct_fcf"
    ];
    var header = ["ticker", "period_end", "label"]
      .concat(METRIC_ORDER)
      .concat(ratioKeys)
      .concat(["net_income_source_url"]);
    var lines = [header.join(",")];
    var quarters = Array.isArray(data.quarters) ? data.quarters : [];
    quarters.forEach(function (quarter) {
      var row = [data.ticker || state.ticker, quarter.period_end || "",
        quarter.label || ""];
      METRIC_ORDER.forEach(function (key) {
        var value = metricValue(quarter, key);
        row.push(value === null ? "" : value);
      });
      ratioKeys.forEach(function (key) {
        var value = ratioValue(quarter, key);
        row.push(value === null ? "" : value);
      });
      var ni = quarter.metrics ? quarter.metrics.net_income : null;
      row.push(ni && ni.source_url ? ni.source_url : "");
      lines.push(row.map(csvCell).join(","));
    });
    var blob = new Blob([lines.join("\n") + "\n"],
      { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = (data.ticker || state.ticker) + "-earnings-quality.csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    els.copyStatus.textContent =
      "CSV downloaded: " + quarters.length + " quarters, newest first, " +
      "raw USD values and ratios as returned by the service.";
  }

  function summaryText() {
    var data = state.data;
    if (!data) return "";
    var summary = data.summary || {};
    var ratios = summary.ratios || {};
    var balance = summary.balance || null;
    var shares = summary.shares || null;
    var counts = summary.counts || {};
    var win = data.window || {};
    var lines = [
      "Earnings Quality X-Ray — " + (data.company_name || data.ticker) +
        " (" + (data.ticker || state.ticker) + ")",
      "Window: " + (win.quarters_shown || "?") + " quarters, period ends " +
        (win.from_period_end || "?") + " to " + (win.to_period_end || "?") + ".",
      "Cash conversion (TTM OCF ÷ net income): " +
        (isNum(ratios.cash_conversion_ocf_ttm)
          ? formatMultiple(ratios.cash_conversion_ocf_ttm) : "not available"),
      "FCF conversion (TTM): " +
        (isNum(ratios.fcf_conversion_ttm)
          ? formatMultiple(ratios.fcf_conversion_ttm) : "not available"),
      "Share-based pay % of revenue (TTM): " +
        (isNum(ratios.sbc_pct_revenue_ttm)
          ? formatPct(ratios.sbc_pct_revenue_ttm) : "not available"),
      "Capex % of revenue (TTM): " +
        (isNum(ratios.capex_pct_revenue_ttm)
          ? formatPct(ratios.capex_pct_revenue_ttm) : "not available"),
      "Capital return % of FCF (TTM): " +
        (isNum(ratios.capital_return_pct_fcf_ttm)
          ? formatPct(ratios.capital_return_pct_fcf_ttm) : "not available")
    ];
    if (balance && isNum(balance.net_debt)) {
      lines.push((balance.is_net_cash || Number(balance.net_debt) < 0
        ? "Net cash: " : "Net debt: ") +
        formatMoneyCompact(Math.abs(Number(balance.net_debt))) +
        " as of " + (balance.as_of || "latest balance sheet") + ".");
    }
    if (shares && isNum(shares.change_pct)) {
      lines.push("Share count change year over year: " +
        formatPct(shares.change_pct, true) + ".");
    }
    if (isNum(counts.quarters_ocf_below_net_income) &&
        isNum(counts.quarters_compared)) {
      lines.push("Quarters OCF ran below net income: " +
        counts.quarters_ocf_below_net_income + " of " +
        counts.quarters_compared + ".");
    }
    var flags = Array.isArray(data.flags) ? data.flags : [];
    lines.push(flags.length
      ? "Flags (questions, not verdicts): " + flags.map(function (flag) {
          return flag.title || "Flag";
        }).join("; ") + "."
      : "Flags: none fired in this window.");
    lines.push("Source: SEC XBRL company facts via Earnings Ledger. " +
      "No score, no recommendation. " + window.location.href);
    return lines.join("\n");
  }

  function copySummary() {
    var text = summaryText();
    if (!text) return;
    function done(ok) {
      els.copyStatus.textContent = ok
        ? "Summary copied to clipboard."
        : "Copy failed — select the figures on the page instead.";
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { done(true); }, function () { done(false); });
    } else {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta);
        done(ok);
      } catch (error) {
        done(false);
      }
    }
  }

  async function loadTicker(ticker, options) {
    options = options || {};
    var normalized = normalizeTicker(ticker);
    if (!TICKER_RE.test(normalized)) {
      renderError(
        "Enter a valid ticker symbol using letters, numbers, a dot, or a " +
        "hyphen (for example MSFT, NVDA, AAPL, or BRK.B).",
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
    var timedOut = false;
    var timeoutId = null;
    if (state.abortController) {
      timeoutId = window.setTimeout(function () {
        timedOut = true;
        state.abortController.abort();
      }, TIMEOUT_MS);
    }

    setBusy(true);
    els.results.hidden = true;
    showStatus(
      "loading",
      "Loading " + normalized + " Quality X-Ray…",
      "Fetching SEC XBRL company facts and aligning twelve quarters of " +
      "profit, cash flow, share-based compensation, capex, and capital " +
      "return. First load can take a few seconds; cached repeats are faster.",
      "Fetching",
      false,
      false
    );

    try {
      var response = await fetch(
        API_BASE + "/earnings-quality?ticker=" + encodeURIComponent(normalized),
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
          "The service returned an unreadable response (HTTP " +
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
            "The Quality X-Ray could not complete this scan. Retry shortly.",
          Boolean(options.focus)
        );
      }
    } catch (error) {
      if (requestId !== state.requestId) return;
      if (error && error.name === "AbortError" && timedOut) {
        renderError(
          "The scan timed out after 90 seconds. This can happen when " +
          "EDGAR is throttling the service; retry shortly — a repeat " +
          "request is usually served from cache.",
          Boolean(options.focus)
        );
      } else if (error && error.name === "AbortError") {
        return;
      } else {
        renderError(
          "The browser could not reach the Quality X-Ray service. " +
          "Check your connection and retry.",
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
  document.querySelectorAll(".eq-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"), { push: true, focus: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(els.ticker.value || state.ticker, { focus: true });
  });
  els.csv.addEventListener("click", downloadCsv);
  els.copySummary.addEventListener("click", copySummary);
  els.print.addEventListener("click", function () {
    window.print();
  });
  document.querySelectorAll(".eq-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      if (state.data) renderTable();
    });
  });
  els.provToggle.addEventListener("click", function () {
    var expand = els.provToggle.getAttribute("aria-pressed") !== "true";
    document.querySelectorAll(".eq-prov details").forEach(function (details) {
      details.open = expand;
    });
    els.provToggle.setAttribute("aria-pressed", String(expand));
    els.provToggle.textContent = expand
      ? "Collapse all sources" : "Expand all sources";
  });

  var printRestore = null;
  window.addEventListener("beforeprint", function () {
    printRestore = [];
    document.querySelectorAll(".eq-prov details").forEach(function (details) {
      printRestore.push(details.open);
      details.open = true;
    });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    document.querySelectorAll(".eq-prov details").forEach(function (details, index) {
      details.open = Boolean(printRestore[index]);
    });
    printRestore = null;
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

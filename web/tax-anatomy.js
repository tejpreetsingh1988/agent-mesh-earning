// Tax Anatomy — what does the tax line actually say?
//
// Payload strings are untrusted filing text. This file therefore never
// assigns payload content through innerHTML: every label, note, tag,
// and accession is inserted with textContent or DOM text nodes, and
// SVG is built with createElementNS. Source links are accepted only
// when they parse as http/https URLs. Derived figures and flags come
// from the backend exactly as computed there; this UI formats them
// and adds no score, verdict, or recommendation. Nulls are shown as
// honest absences, never as zeros — in particular a missing tax rate
// in a loss quarter is a guard, not a zero rate.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var METRIC_LABELS = {
    pretax_income: "Pre-tax income (quarter)",
    income_tax: "Income tax expense / (benefit) (quarter)",
    current_tax: "Current income tax expense (quarter)",
    deferred_tax: "Deferred income tax expense (quarter)",
    cash_taxes_paid: "Cash taxes paid (quarter)",
    net_income: "Net income (quarter)",
    revenue: "Revenue (quarter)",
    deferred_tax_assets: "Deferred tax assets, net (period end)",
    deferred_tax_liabilities: "Deferred tax liabilities, net (period end)",
    unrecognized_tax_benefits: "Unrecognized tax benefits (period end)",
    valuation_allowance: "Deferred tax asset valuation allowance (period end)",
    income_taxes_payable: "Income taxes payable (period end)"
  };
  var METRIC_ORDER = Object.keys(METRIC_LABELS);
  var MIX_ROWS = [
    { key: "current_tax", label: "Current tax",
      shareKey: "current_tax_share_pct" },
    { key: "deferred_tax", label: "Deferred tax",
      shareKey: "deferred_tax_share_pct" }
  ];

  var els = {
    form: document.getElementById("tx-form"),
    ticker: document.getElementById("tx-ticker"),
    submit: document.getElementById("tx-submit"),
    statusCard: document.getElementById("tx-status-card"),
    statusHeading: document.getElementById("tx-status-heading"),
    statusTag: document.getElementById("tx-status-tag"),
    status: document.getElementById("tx-status"),
    loading: document.getElementById("tx-loading"),
    statusActions: document.getElementById("tx-status-actions"),
    retry: document.getElementById("tx-retry"),
    results: document.getElementById("tx-results"),
    companyEyebrow: document.getElementById("tx-company-eyebrow"),
    resultsHeading: document.getElementById("tx-results-heading"),
    generated: document.getElementById("tx-generated"),
    briefingLink: document.getElementById("tx-briefing-link"),
    marginLink: document.getElementById("tx-margin-link"),
    balanceSheetLink: document.getElementById("tx-balancesheet-link"),
    csv: document.getElementById("tx-csv"),
    copySummary: document.getElementById("tx-copy-summary"),
    copyStatus: document.getElementById("tx-copy-status"),
    print: document.getElementById("tx-print"),
    windowLine: document.getElementById("tx-window-line"),
    kpiGrid: document.getElementById("tx-kpi-grid"),
    priorLine: document.getElementById("tx-prior-line"),
    mixList: document.getElementById("tx-mix-list"),
    mixEmpty: document.getElementById("tx-mix-empty"),
    flagsList: document.getElementById("tx-flags-list"),
    chart: document.getElementById("tx-chart"),
    tableCount: document.getElementById("tx-table-count"),
    quarterTbody: document.getElementById("tx-quarter-tbody"),
    quarterEmpty: document.getElementById("tx-quarter-empty"),
    provToggle: document.getElementById("tx-prov-toggle"),
    coverageAvailable: document.getElementById("tx-coverage-available"),
    coverageAvailableEmpty: document.getElementById("tx-coverage-available-empty"),
    coverageMissing: document.getElementById("tx-coverage-missing"),
    coverageMissingEmpty: document.getElementById("tx-coverage-missing-empty"),
    limitations: document.getElementById("tx-limitations"),
    sourceLine: document.getElementById("tx-source-line")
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
    var link = el("a", "tx-src-link", label);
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
    var card = el("div", "tx-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "tx-kpi-label", label));
    if (sub) card.appendChild(el("span", "tx-kpi-sub", sub));
    return card;
  }

  function naSub(data, metric, fallback) {
    var note = missingNote(data, metric);
    return "Not available. " + (note || fallback) +
      " See “What was found — and what was not” below.";
  }

  function rateNaSub(ttm) {
    if (isNum(ttm.pretax_income) && Number(ttm.pretax_income) <= 0) {
      return "Not shown: trailing pre-tax income is not positive, " +
        "so the rate would flip sign and meaning. The dollar " +
        "figures are in the quarter table.";
    }
    return null;
  }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var cmp = summary.comparison || {};
    var latest = summary.latest || {};

    els.kpiGrid.appendChild(isNum(ttm.pretax_income)
      ? kpiCard(formatMoneyCompact(ttm.pretax_income),
          "Pre-tax income (TTM)",
          "Four quarters to " + formatPeriodDate(latest.as_of) +
          "; " + formatPct(cmp.pretax_growth_pct, true) +
          " against the prior twelve. Every rate below divides " +
          "by this.",
          false, formatMoneyFull(ttm.pretax_income))
      : kpiCard("Not available", "Pre-tax income (TTM)",
          naSub(data, "pretax_income",
            "A trailing total needs four aligned quarters."), true));

    els.kpiGrid.appendChild(isNum(ttm.effective_tax_rate_pct)
      ? kpiCard(formatPct(ttm.effective_tax_rate_pct),
          "Effective tax rate (TTM)",
          "Tax expense " + formatMoneyCompact(ttm.income_tax) +
          " on pre-tax income; " + formatPp(cmp.effective_rate_pp) +
          " vs prior twelve. Negative is a net benefit.")
      : kpiCard("Not available", "Effective tax rate (TTM)",
          rateNaSub(ttm) || naSub(data, "income_tax",
            "Needs tax expense tagged for the year."), true));

    els.kpiGrid.appendChild(isNum(ttm.cash_tax_rate_pct)
      ? kpiCard(formatPct(ttm.cash_tax_rate_pct),
          "Cash tax rate (TTM)",
          "Cash taxes paid " +
          formatMoneyCompact(ttm.cash_taxes_paid) +
          "; gap to the effective rate " +
          formatPp(ttm.cash_vs_expense_gap_pp) + " (" +
          formatMoneyCompact(ttm.cash_vs_expense_gap) +
          "). Settlements and refunds sit in cash paid.")
      : kpiCard("Not available", "Cash tax rate (TTM)",
          rateNaSub(ttm) || naSub(data, "cash_taxes_paid",
            "No cash-taxes-paid fact is tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.income_tax)
      ? kpiCard(formatMoneyCompact(ttm.income_tax),
          "Income tax expense (TTM)",
          "Current " + formatPct(ttm.current_tax_share_pct) +
          " · deferred " + formatPct(ttm.deferred_tax_share_pct) +
          " of the total. Net income " +
          formatMoneyCompact(ttm.net_income) + ".",
          false, formatMoneyFull(ttm.income_tax))
      : kpiCard("Not available", "Income tax expense (TTM)",
          naSub(data, "income_tax",
            "A trailing total needs four aligned quarters."), true));

    els.kpiGrid.appendChild(isNum(ttm.net_deferred_position)
      ? kpiCard(formatMoneyCompact(ttm.net_deferred_position),
          "Net deferred position",
          "Deferred tax assets " +
          formatMoneyCompact(ttm.deferred_tax_assets) +
          " minus liabilities " +
          formatMoneyCompact(ttm.deferred_tax_liabilities) +
          " at " + formatPeriodDate(ttm.instant_as_of) +
          ". Positive is a net asset.",
          false, formatMoneyFull(ttm.net_deferred_position))
      : kpiCard("Not available", "Net deferred position",
          naSub(data, "deferred_tax_assets",
            "Both deferred sides must align to the period end."), true));

    els.kpiGrid.appendChild(isNum(ttm.unrecognized_tax_benefits)
      ? kpiCard(formatMoneyCompact(ttm.unrecognized_tax_benefits),
          "Unrecognized tax benefits",
          formatPct(ttm.utb_pct_of_pretax) +
          " of trailing pre-tax income; " +
          formatMoneyCompact(cmp.utb_change) +
          " vs the balance four quarters earlier. The reserve " +
          "for positions that may not be sustained.",
          false, formatMoneyFull(ttm.unrecognized_tax_benefits))
      : kpiCard("Not available", "Unrecognized tax benefits",
          naSub(data, "unrecognized_tax_benefits",
            "No unrecognized-benefits balance is tagged."), true));

    els.kpiGrid.appendChild(isNum(ttm.valuation_allowance)
      ? kpiCard(formatMoneyCompact(ttm.valuation_allowance),
          "Valuation allowance",
          "About " + formatPct(ttm.valuation_allowance_pct) +
          " of gross deferred tax assets (allowance over net " +
          "asset plus allowance) — the share not expected to " +
          "be realised.",
          false, formatMoneyFull(ttm.valuation_allowance))
      : kpiCard("Not available", "Valuation allowance",
          naSub(data, "valuation_allowance",
            "No valuation allowance is tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.income_taxes_payable)
      ? kpiCard(formatMoneyCompact(ttm.income_taxes_payable),
          "Income taxes payable",
          formatPct(ttm.taxes_payable_pct_of_tax_expense) +
          " of trailing tax expense, at " +
          formatPeriodDate(ttm.instant_as_of) +
          ". Cash still to leave for taxes already expensed.",
          false, formatMoneyFull(ttm.income_taxes_payable))
      : kpiCard("Not available", "Income taxes payable",
          naSub(data, "income_taxes_payable",
            "No taxes-payable balance is tagged comparably."), true));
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
    parts.push("anchored on pre-tax-income quarters");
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
    function bitRate(label, now, before) {
      if (isNum(now) && isNum(before)) {
        bits.push(label + " " + formatPct(now) +
          " vs " + formatPct(before));
      }
    }
    bitMoney("pre-tax income", ttm.pretax_income, prior.pretax_income);
    bitMoney("tax expense", ttm.income_tax, prior.income_tax);
    bitMoney("cash taxes paid", ttm.cash_taxes_paid,
      prior.cash_taxes_paid);
    bitRate("effective rate", ttm.effective_tax_rate_pct,
      prior.effective_tax_rate_pct);
    bitRate("cash rate", ttm.cash_tax_rate_pct,
      prior.cash_tax_rate_pct);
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
    var cmp = summary.comparison || {};
    var rows = MIX_ROWS.filter(function (r) {
      return isNum(ttm[r.key]);
    });
    els.mixEmpty.hidden = rows.length > 0 || isNum(ttm.cash_taxes_paid);
    if (!rows.length && !isNum(ttm.cash_taxes_paid)) {
      els.mixEmpty.textContent =
        "No trailing current/deferred split or cash-taxes total " +
        "could be built — a tagged component is missing for part " +
        "of the year. The quarter table and coverage section show " +
        "what was found.";
      return;
    }
    rows.forEach(function (rowDef) {
      var row = el("div", "tx-mix-row");
      var label = el("div", "tx-mix-label", rowDef.label);
      label.appendChild(el("small", "",
        formatMoneyCompact(ttm[rowDef.key]) + " trailing"));
      row.appendChild(label);
      var track = el("div", "tx-mix-track");
      var fill = el("div", "tx-mix-fill tx-mix-fill-" + rowDef.key);
      var share = isNum(ttm[rowDef.shareKey])
        ? Number(ttm[rowDef.shareKey]) : 0;
      fill.style.width = Math.max(0, Math.min(100, share)) + "%";
      track.appendChild(fill);
      track.setAttribute("role", "img");
      track.setAttribute("aria-label", rowDef.label + " is " +
        formatPct(ttm[rowDef.shareKey]) + " of tax expense");
      row.appendChild(track);
      var figures = el("div", "tx-mix-figures",
        formatPct(ttm[rowDef.shareKey]) + " of tax expense");
      var ppKey = rowDef.key === "current_tax"
        ? "current_share_pp" : "deferred_share_pp";
      figures.appendChild(el("small", "",
        "share " + formatPp(cmp[ppKey]) + " vs prior twelve"));
      row.appendChild(figures);
      els.mixList.appendChild(row);
    });
    if (isNum(ttm.cash_taxes_paid)) {
      var cashRow = el("div", "tx-mix-row tx-mix-rd");
      var cashLabel = el("div", "tx-mix-label", "Cash taxes paid");
      cashLabel.appendChild(el("small", "",
        formatMoneyCompact(ttm.cash_taxes_paid) +
        " trailing — cash record, not expense"));
      cashRow.appendChild(cashLabel);
      var cashTrack = el("div", "tx-mix-track");
      var cashFill = el("div",
        "tx-mix-fill tx-mix-fill-cash_taxes_paid");
      var cashShare = isNum(ttm.cash_tax_rate_pct)
        ? Number(ttm.cash_tax_rate_pct) : 0;
      cashFill.style.width =
        Math.max(0, Math.min(100, cashShare)) + "%";
      cashTrack.appendChild(cashFill);
      cashTrack.setAttribute("role", "img");
      cashTrack.setAttribute("aria-label", "Cash taxes paid are " +
        formatPct(ttm.cash_tax_rate_pct) + " of pre-tax income");
      cashRow.appendChild(cashTrack);
      var cashFigures = el("div", "tx-mix-figures",
        formatPct(ttm.cash_tax_rate_pct) + " of pre-tax income");
      cashFigures.appendChild(el("small", "",
        "gap to effective rate " +
        formatPp(ttm.cash_vs_expense_gap_pp) +
        " · bar scaled to % of pre-tax income"));
      cashRow.appendChild(cashFigures);
      els.mixList.appendChild(cashRow);
    }
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = Array.isArray(data.flags) ? data.flags : [];
    if (!flags.length) {
      var empty = el("div", "tx-empty");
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
      var item = el("article", "tx-flag");
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "tx-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        item.appendChild(el("p", "tx-flag-question", flag.question));
      }
      els.flagsList.appendChild(item);
    });
  }

  function renderChart(data) {
    clear(els.chart);
    var quarters = quartersOldestFirst(data);
    if (!quarters.length) return;
    var width = 960, height = 340;
    var pad = { left: 64, right: 56, top: 18, bottom: 44 };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    var maxVal = 0, minVal = 0, maxRate = 0, minRate = 0;
    quarters.forEach(function (q) {
      var pretax = metricValue(q, "pretax_income");
      if (pretax !== null) {
        maxVal = Math.max(maxVal, pretax);
        minVal = Math.min(minVal, pretax);
      }
      ["effective_tax_rate_pct", "cash_tax_rate_pct"]
        .forEach(function (key) {
          var rate = derivedValue(q, key);
          if (rate !== null) {
            maxRate = Math.max(maxRate, rate);
            minRate = Math.min(minRate, rate);
          }
        });
    });
    if (maxVal === 0 && minVal === 0) { maxVal = 10; minVal = -10; }
    if (maxRate === 0 && minRate === 0) { maxRate = 40; }
    var span = (maxVal - minVal) * 1.12 || 1;
    var top = maxVal + span * 0.06;
    function y(v) { return pad.top + ((top - v) / span) * plotH; }
    var rateSpan = (maxRate - minRate) * 1.2 || 1;
    var rateTop = maxRate + rateSpan * 0.08;
    function yr(v) {
      return pad.top + ((rateTop - v) / rateSpan) * plotH;
    }
    var groupW = plotW / quarters.length;
    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      role: "presentation", focusable: "false"
    });
    [maxVal, 0, minVal].forEach(function (tick) {
      svg.appendChild(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick),
        stroke: tick === 0 ? "currentColor" : "var(--tx-grid)",
        "stroke-width": tick === 0 ? 1.4 : 1
      }));
      svg.appendChild(svgEl("text", {
        x: pad.left - 8, y: y(tick) + 4, "text-anchor": "end",
        fill: "currentColor", "font-size": 12
      }, formatMoneyCompact(tick)));
    });
    [maxRate, 0, minRate].forEach(function (tick) {
      svg.appendChild(svgEl("text", {
        x: width - pad.right + 8, y: yr(tick) + 4,
        "text-anchor": "start",
        fill: "currentColor", "font-size": 12
      }, formatPct(tick)));
    });
    quarters.forEach(function (q, i) {
      var cx = pad.left + i * groupW + groupW / 2;
      var pretax = metricValue(q, "pretax_income");
      if (pretax !== null) {
        var barTop = y(Math.max(pretax, 0));
        var barBottom = y(Math.min(pretax, 0));
        var bar = svgEl("rect", {
          x: cx - groupW * 0.32,
          y: barTop,
          width: groupW * 0.64,
          height: Math.max(1, barBottom - barTop),
          fill: "var(--tx-sbc)", opacity: 0.55, rx: 1.5
        });
        bar.appendChild(svgEl("title", {},
          "Pre-tax income, " + quarterLabel(q) + ": " +
          formatMoneyFull(pretax)));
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
    [
      { key: "effective_tax_rate_pct", label: "Effective rate",
        color: "var(--tx-fcf)" },
      { key: "cash_tax_rate_pct", label: "Cash rate",
        color: "var(--tx-ocf)" }
    ].forEach(function (series) {
      var segment = [];
      function flush() {
        if (segment.length > 1) {
          svg.appendChild(svgEl("polyline", {
            points: segment.join(" "),
            fill: "none", stroke: series.color, "stroke-width": 2.5,
            "stroke-linejoin": "round", "stroke-linecap": "round"
          }));
        }
        segment = [];
      }
      quarters.forEach(function (q, i) {
        var rate = derivedValue(q, series.key);
        var cx = pad.left + i * groupW + groupW / 2;
        if (rate === null) { flush(); return; }
        segment.push(cx.toFixed(1) + "," + yr(rate).toFixed(1));
        var dot = svgEl("circle", {
          cx: cx, cy: yr(rate), r: 3.2, fill: series.color
        });
        dot.appendChild(svgEl("title", {},
          series.label + ", " + quarterLabel(q) + ": " +
          formatPct(rate)));
        svg.appendChild(dot);
      });
      flush();
    });
    els.chart.appendChild(svg);
  }

  function derivedMark(title) {
    var mark = el("span", "tx-derived-mark", " †");
    if (title) mark.title = title;
    return mark;
  }

  function moneyCell(value, naTitle, derivation) {
    var td = el("td", "tx-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "tx-na", "—"));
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
    var td = el("td", "tx-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "tx-na", "—"));
      td.title = naTitle;
      return td;
    }
    td.appendChild(el("span", "", formatPct(value, signed)));
    return td;
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "tx-prov-row");
    var td = el("td", "tx-prov-cell");
    td.colSpan = 11;
    var list = el("ul", "tx-prov-list");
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
    [["Effective tax rate", derived.effective_tax_rate_pct,
      derived.effective_tax_basis, true],
     ["Cash tax rate", derived.cash_tax_rate_pct,
      derived.cash_tax_basis, true],
     ["Cash-vs-expense gap", derived.cash_vs_expense_gap,
      derived.cash_vs_expense_basis, false],
     ["Net deferred position", derived.net_deferred_position,
      derived.net_deferred_basis, false]].forEach(function (row) {
      if (!isNum(row[1])) return;
      var item = el("li", "");
      item.appendChild(el("strong", "", row[0] + " (derived): "));
      item.appendChild(document.createTextNode(
        (row[3] ? formatPct(row[1]) : formatMoneyFull(row[1])) +
        (row[2] ? " · " + row[2] : "")));
      list.appendChild(item);
    });
    if (!list.children.length) {
      td.appendChild(el("span", "tx-na",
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
      var qCell = el("th", "tx-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "tx-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "tx-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      function metricCell(key, naTitle) {
        var metric = metrics[key];
        return moneyCell(
          metric && isNum(metric.value) ? metric.value : null,
          naTitle,
          metric && metric.derived ? metric.derivation : null);
      }
      tr.appendChild(metricCell("pretax_income",
        "Pre-tax income was not reported or derivable " +
        "for this quarter."));
      tr.appendChild(metricCell("income_tax",
        "Income tax expense was not reported or derivable " +
        "for this quarter."));
      tr.appendChild(pctCell(derived.effective_tax_rate_pct,
        derived.effective_tax_basis ||
          "Needs positive pre-tax income and tax expense."));
      tr.appendChild(metricCell("cash_taxes_paid",
        "Cash taxes paid were not reported or derivable " +
        "for this quarter."));
      tr.appendChild(pctCell(derived.cash_tax_rate_pct,
        derived.cash_tax_basis ||
          "Needs positive pre-tax income and cash taxes paid."));
      tr.appendChild(metricCell("current_tax",
        "Current tax expense was not reported or derivable " +
        "for this quarter."));
      tr.appendChild(metricCell("deferred_tax",
        "Deferred tax expense was not reported or derivable " +
        "for this quarter."));
      tr.appendChild(moneyCell(derived.net_deferred_position,
        derived.net_deferred_basis ||
          "Needs both deferred sides at the period end."));
      tr.appendChild(metricCell("unrecognized_tax_benefits",
        "Unrecognized tax benefits were not tagged at " +
        "this period end."));
      var srcCell = el("td", "tx-src-cell");
      var toggle = el("button", "tx-chip-btn tx-prov-btn", "Sources");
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
        li.appendChild(el("span", "tx-coverage-tag", " · " + item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    missing.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      var tags = Array.isArray(item.tags_tried) && item.tags_tried.length
        ? " Tried: " + item.tags_tried.join(", ") + "." : "";
      li.appendChild(el("span", "tx-coverage-note",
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
    els.companyEyebrow.textContent = "Tax Anatomy · " + ticker;
    els.resultsHeading.textContent = name + " (" + ticker + ")";
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = generated
      ? "Computed " + generated + " from SEC EDGAR XBRL company facts."
      : "Computed from SEC EDGAR XBRL company facts.";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.marginLink.href = "margin-anatomy?ticker=" +
      encodeURIComponent(ticker);
    els.balanceSheetLink.href = "balance-sheet?ticker=" +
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
      "Tax Anatomy unavailable for " + (data.ticker || state.ticker),
      data.error || "Not enough quarterly XBRL history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Tax Anatomy could not load",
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
    var derivedKeys = ["effective_tax_rate_pct", "cash_tax_rate_pct",
      "cash_vs_expense_gap", "cash_vs_expense_gap_pp",
      "current_plus_deferred", "current_tax_share_pct",
      "deferred_tax_share_pct", "net_deferred_position",
      "utb_pct_of_pretax", "valuation_allowance_pct",
      "taxes_payable_pct_of_tax_expense", "pretax_margin_pct",
      "net_income_gap"];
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
    link.download = (data.ticker || state.ticker) + "-tax-anatomy.csv";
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
      "Tax Anatomy — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Trailing twelve months to " +
        formatPeriodDate((summary.latest || {}).as_of),
      "Pre-tax income: " + formatMoneyCompact(ttm.pretax_income) +
        " · Tax expense: " + formatMoneyCompact(ttm.income_tax) +
        " · Effective rate: " + formatPct(ttm.effective_tax_rate_pct),
      "Cash taxes paid: " + formatMoneyCompact(ttm.cash_taxes_paid) +
        " · Cash rate: " + formatPct(ttm.cash_tax_rate_pct) +
        " · Gap: " + formatPp(ttm.cash_vs_expense_gap_pp),
      "Current share: " + formatPct(ttm.current_tax_share_pct) +
        " · Deferred share: " + formatPct(ttm.deferred_tax_share_pct),
      "Net deferred position: " +
        formatMoneyCompact(ttm.net_deferred_position) +
        " · Unrecognized tax benefits: " +
        formatMoneyCompact(ttm.unrecognized_tax_benefits) + " (" +
        formatPct(ttm.utb_pct_of_pretax) + " of TTM pre-tax)",
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR XBRL company facts via " +
        "https://earningsbrief.pages.dev/tax-anatomy?ticker=" +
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
    showStatus("", "Loading Tax Anatomy for " + normalized + "…",
      "Fetching SEC XBRL company facts and aligning twelve quarters " +
      "of pre-tax income and tax. First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/tax-anatomy?ticker=" +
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
          renderError("The Tax Anatomy service returned an " +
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
            "Tax Anatomy could not complete this scan. " +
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
          : "The Tax Anatomy service could not be reached. " +
            "Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".tx-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  document.querySelectorAll(".tx-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      document.querySelectorAll(".tx-order-btn").forEach(function (b) {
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
    els.quarterTbody.querySelectorAll(".tx-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
    els.quarterTbody.querySelectorAll(".tx-prov-btn")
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
    els.quarterTbody.querySelectorAll(".tx-prov-row")
      .forEach(function (row) {
        printRestore.push(row.hidden);
        row.hidden = false;
      });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    els.quarterTbody.querySelectorAll(".tx-prov-row")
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

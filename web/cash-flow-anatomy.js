// Cash Flow Anatomy — sources & uses: where did the cash go?
//
// Payload strings are untrusted filing text. This file therefore never
// assigns payload content through innerHTML: every label, note, tag,
// and accession is inserted with textContent or DOM text nodes, and
// SVG is built with createElementNS. Source links are accepted only
// when they parse as http/https URLs. Derived figures, flags, and
// the reconciliation come from the backend exactly as computed
// there; this UI formats them and adds no score, verdict, or
// recommendation. Nulls are shown as honest absences, never as zeros.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var METRIC_LABELS = {
    operating_cash_flow: "Operating cash flow (quarter)",
    investing_cash_flow: "Investing cash flow (quarter)",
    financing_cash_flow: "Financing cash flow (quarter)",
    net_change_in_cash: "Reported net change in cash (quarter)",
    fx_effect_on_cash: "FX effect on cash (quarter)",
    capex: "Capital expenditure (quarter)",
    acquisitions: "Acquisitions, net of cash acquired (quarter)",
    securities_purchases: "Securities / investment purchases (quarter)",
    securities_proceeds: "Securities sale & maturity proceeds (quarter)",
    buybacks: "Share buybacks (quarter)",
    dividends_paid: "Dividends paid (quarter)",
    debt_proceeds: "Debt issuance proceeds (quarter)",
    debt_repayments: "Debt repayments (quarter)",
    stock_issuance_proceeds: "Common-stock issuance proceeds (quarter)",
    share_based_compensation: "Stock-based compensation (quarter)",
    depreciation_amortization: "Depreciation & amortization (quarter)",
    net_income: "Net income (quarter)",
    cash_and_equivalents: "Cash and equivalents (period end)",
    short_term_investments: "Short-term investments (period end)"
  };
  var METRIC_ORDER = Object.keys(METRIC_LABELS);

  var els = {
    form: document.getElementById("cf-form"),
    ticker: document.getElementById("cf-ticker"),
    submit: document.getElementById("cf-submit"),
    statusCard: document.getElementById("cf-status-card"),
    statusHeading: document.getElementById("cf-status-heading"),
    statusTag: document.getElementById("cf-status-tag"),
    status: document.getElementById("cf-status"),
    loading: document.getElementById("cf-loading"),
    statusActions: document.getElementById("cf-status-actions"),
    retry: document.getElementById("cf-retry"),
    results: document.getElementById("cf-results"),
    companyEyebrow: document.getElementById("cf-company-eyebrow"),
    resultsHeading: document.getElementById("cf-results-heading"),
    generated: document.getElementById("cf-generated"),
    briefingLink: document.getElementById("cf-briefing-link"),
    balanceLink: document.getElementById("cf-balance-link"),
    qualityLink: document.getElementById("cf-quality-link"),
    csv: document.getElementById("cf-csv"),
    copySummary: document.getElementById("cf-copy-summary"),
    copyStatus: document.getElementById("cf-copy-status"),
    print: document.getElementById("cf-print"),
    windowLine: document.getElementById("cf-window-line"),
    kpiGrid: document.getElementById("cf-kpi-grid"),
    priorLine: document.getElementById("cf-prior-line"),
    flagsList: document.getElementById("cf-flags-list"),
    sourcesList: document.getElementById("cf-sources-list"),
    usesList: document.getElementById("cf-uses-list"),
    sourcesUsesEmpty: document.getElementById("cf-sources-uses-empty"),
    barsChart: document.getElementById("cf-bars-chart"),
    reconTbody: document.getElementById("cf-recon-tbody"),
    reconEmpty: document.getElementById("cf-recon-empty"),
    tableCount: document.getElementById("cf-table-count"),
    quarterTbody: document.getElementById("cf-quarter-tbody"),
    quarterEmpty: document.getElementById("cf-quarter-empty"),
    provToggle: document.getElementById("cf-prov-toggle"),
    coverageAvailable: document.getElementById("cf-coverage-available"),
    coverageAvailableEmpty: document.getElementById("cf-coverage-available-empty"),
    coverageMissing: document.getElementById("cf-coverage-missing"),
    coverageMissingEmpty: document.getElementById("cf-coverage-missing-empty"),
    limitations: document.getElementById("cf-limitations"),
    sourceLine: document.getElementById("cf-source-line")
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
    var link = el("a", "cf-src-link", label);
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
    var card = el("div", "cf-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "cf-kpi-label", label));
    if (sub) card.appendChild(el("span", "cf-kpi-sub", sub));
    return card;
  }

  function naSub(data, metric, fallback) {
    var note = missingNote(data, metric);
    return "Not available. " + (note || fallback) +
      " See “What was found — and what was not” below.";
  }

  function reconVerdict(recon) {
    if (!recon || recon.status === "unavailable" ||
        !isNum(recon.residual)) {
      return null;
    }
    if (Number(recon.residual) === 0) return "Reconciles exactly";
    return "Residual " + formatMoneyCompact(recon.residual);
  }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var latest = summary.latest || {};
    var alloc = ttm.allocation_pct_of_ocf || {};

    els.kpiGrid.appendChild(isNum(ttm.operating_cash_flow)
      ? kpiCard(formatMoneyCompact(ttm.operating_cash_flow),
          "Operating cash flow (TTM)",
          "Trailing twelve months to " +
          formatPeriodDate(latest.as_of) + ". Net income over the " +
          "same span: " + formatMoneyCompact(ttm.net_income) + ".",
          false, formatMoneyFull(ttm.operating_cash_flow))
      : kpiCard("Not available", "Operating cash flow (TTM)",
          naSub(data, "operating_cash_flow",
            "A trailing total needs four aligned quarters."), true));

    els.kpiGrid.appendChild(isNum(ttm.free_cash_flow)
      ? kpiCard(formatMoneyCompact(ttm.free_cash_flow),
          "Free cash flow (TTM)",
          "Operating cash flow minus capex of " +
          formatMoneyCompact(ttm.capex) + " (" +
          formatPct(alloc.capex) + " of operating cash flow).",
          false, formatMoneyFull(ttm.free_cash_flow))
      : kpiCard("Not available", "Free cash flow (TTM)",
          naSub(data, "capex",
            "Capex is not tagged comparably, so free cash flow " +
            "cannot be built."), true));

    els.kpiGrid.appendChild(isNum(ttm.capital_return)
      ? kpiCard(
          isNum(ttm.capital_return_pct_fcf)
            ? formatPct(ttm.capital_return_pct_fcf) + " of FCF"
            : formatMoneyCompact(ttm.capital_return),
          "Capital return vs free cash flow",
          "Buybacks " + formatMoneyCompact(ttm.buybacks) +
          " plus dividends " + formatMoneyCompact(ttm.dividends_paid) +
          " = " + formatMoneyCompact(ttm.capital_return) +
          " against free cash flow of " +
          formatMoneyCompact(ttm.free_cash_flow) + ".",
          false, formatMoneyFull(ttm.capital_return))
      : kpiCard("Not available", "Capital return vs free cash flow",
          naSub(data, "buybacks",
            "Buybacks and dividends are not tagged comparably."),
          true));

    var recon = ttm.reconciliation || {};
    var verdict = reconVerdict(recon);
    els.kpiGrid.appendChild(verdict
      ? kpiCard(verdict, "Reconciliation (TTM)",
          "Operating + investing + financing" +
          (recon.fx_reported ? " + FX" : " (no FX line reported)") +
          " = " + formatMoneyCompact(recon.computed_change) +
          " against a reported net change of " +
          formatMoneyCompact(recon.reported_change) +
          (isNum(recon.residual_pct_gross)
            ? "; residual is " +
              Number(recon.residual_pct_gross).toFixed(2) +
              "% of gross section flows."
            : "."),
          false, formatMoneyFull(recon.residual))
      : kpiCard("Not available", "Reconciliation (TTM)",
          "One or more cash-flow sections, or the reported net " +
          "change, is not tagged comparably. The reconciliation " +
          "panel below says which, per quarter.", true));

    els.kpiGrid.appendChild(isNum(alloc.capex)
      ? kpiCard(formatPct(alloc.capex), "Capex share of OCF",
          "Acquisitions take " + formatPct(alloc.acquisitions) +
          ", buybacks " + formatPct(alloc.buybacks) +
          ", dividends " + formatPct(alloc.dividends_paid) +
          " of trailing operating cash flow.")
      : kpiCard("Not available", "Capex share of OCF",
          "Allocation shares are shown only when trailing " +
          "operating cash flow is positive and capex is tagged.",
          true));

    els.kpiGrid.appendChild(isNum(ttm.net_debt_issuance)
      ? kpiCard(formatMoneyCompact(ttm.net_debt_issuance),
          "Net debt issuance (TTM)",
          "Debt proceeds " + formatMoneyCompact(ttm.debt_proceeds) +
          " minus repayments " +
          formatMoneyCompact(ttm.debt_repayments) +
          ". Positive is net borrowing.",
          false, formatMoneyFull(ttm.net_debt_issuance))
      : kpiCard("Not available", "Net debt issuance (TTM)",
          naSub(data, "debt_proceeds",
            "Both debt proceeds and repayments must be reported."),
          true));

    els.kpiGrid.appendChild(isNum(ttm.securities_net_flow)
      ? kpiCard(formatMoneyCompact(ttm.securities_net_flow),
          "Securities net flow (TTM)",
          "Proceeds and maturities " +
          formatMoneyCompact(ttm.securities_proceeds) +
          " minus purchases " +
          formatMoneyCompact(ttm.securities_purchases) +
          ". Positive is net liquidation.",
          false, formatMoneyFull(ttm.securities_net_flow))
      : kpiCard("Not available", "Securities net flow (TTM)",
          naSub(data, "securities_purchases",
            "Both securities purchases and proceeds must be " +
            "reported."), true));

    els.kpiGrid.appendChild(isNum(ttm.sbc_pct_of_ocf)
      ? kpiCard(formatPct(ttm.sbc_pct_of_ocf),
          "Stock comp share of OCF",
          "Stock-based compensation of " +
          formatMoneyCompact(ttm.share_based_compensation) +
          " is added back inside operating cash flow; this is its " +
          "size against that total.")
      : kpiCard("Not available", "Stock comp share of OCF",
          naSub(data, "share_based_compensation",
            "Stock-based compensation is not tagged, or trailing " +
            "operating cash flow is not positive."), true));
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
    parts.push("anchored on discrete operating-cash-flow quarters");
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
    bit("operating cash flow", ttm.operating_cash_flow,
        prior.operating_cash_flow);
    bit("free cash flow", ttm.free_cash_flow, prior.free_cash_flow);
    bit("capex", ttm.capex, prior.capex);
    bit("capital return", ttm.capital_return, prior.capital_return);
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
      var empty = el("div", "cf-empty");
      empty.appendChild(el("strong", "", "No flag fired. "));
      empty.appendChild(document.createTextNode(
        "None of the fixed thresholds on this page was crossed in the " +
        "facts shown. That is a statement about these thresholds, not " +
        "a clean bill of health — the reconciliation panel, quarter " +
        "table, and coverage section still deserve a read."));
      els.flagsList.appendChild(empty);
      return;
    }
    flags.forEach(function (flag) {
      var item = el("article", "cf-flag");
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "cf-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        item.appendChild(el("p", "cf-flag-question", flag.question));
      }
      els.flagsList.appendChild(item);
    });
  }

  function renderSourcesUses(data) {
    var su = (data.summary && data.summary.sources_uses) || {};
    var sources = Array.isArray(su.sources) ? su.sources : [];
    var uses = Array.isArray(su.uses) ? su.uses : [];
    clear(els.sourcesList);
    clear(els.usesList);
    var any = sources.concat(uses).some(function (r) {
      return isNum(r.value);
    });
    els.sourcesUsesEmpty.hidden = any;
    if (!any) {
      els.sourcesUsesEmpty.textContent =
        "No trailing-twelve-month sources or uses could be built " +
        "for this filer. See the coverage section for the tags tried.";
      return;
    }
    function renderRows(listEl, rows) {
      rows.forEach(function (row) {
        var node = el("div", "cf-su-row");
        node.appendChild(el("span", "cf-su-label", row.label));
        var track = el("div", "cf-su-track");
        track.setAttribute("aria-hidden", "true");
        var fill = el("div", "cf-su-fill");
        var pct = isNum(row.pct_of_ocf)
          ? Math.max(0, Math.min(100, Number(row.pct_of_ocf))) : 0;
        fill.style.width = pct + "%";
        track.appendChild(fill);
        node.appendChild(track);
        var value = el("span", "cf-su-value",
          isNum(row.value) ? formatMoneyCompact(row.value)
                           : "Not reported");
        if (isNum(row.value)) value.title = formatMoneyFull(row.value);
        if (isNum(row.pct_of_ocf)) {
          value.appendChild(el("span", "cf-su-pct",
            formatPct(row.pct_of_ocf) + " of OCF"));
        }
        node.appendChild(value);
        listEl.appendChild(node);
      });
    }
    renderRows(els.sourcesList, sources);
    renderRows(els.usesList, uses);
  }

  function renderBars(data) {
    clear(els.barsChart);
    var quarters = quartersOldestFirst(data);
    if (!quarters.length) return;
    var series = [
      { label: "Operating cash flow", color: "var(--cf-ocf)",
        value: function (q) { return metricValue(q, "operating_cash_flow"); } },
      { label: "Free cash flow", color: "var(--cf-fcf)",
        value: function (q) { return derivedValue(q, "free_cash_flow"); } },
      { label: "Investing cash flow", color: "var(--cf-sbc)",
        value: function (q) { return metricValue(q, "investing_cash_flow"); } },
      { label: "Financing cash flow", color: "var(--cf-ni)",
        value: function (q) { return metricValue(q, "financing_cash_flow"); } }
    ];
    var width = 960, height = 340;
    var pad = { left: 64, right: 16, top: 18, bottom: 44 };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    var maxValue = 0, minValue = 0;
    series.forEach(function (s) {
      quarters.forEach(function (q) {
        var v = s.value(q);
        if (v !== null) {
          maxValue = Math.max(maxValue, v);
          minValue = Math.min(minValue, v);
        }
      });
    });
    if (maxValue === 0 && minValue === 0) { maxValue = 1; minValue = -1; }
    var span = (maxValue - minValue) * 1.12;
    var top = maxValue + span * 0.06;
    function y(v) { return pad.top + ((top - v) / span) * plotH; }
    var groupW = plotW / quarters.length;
    var barW = Math.max(3, (groupW * 0.78) / series.length);
    var svg = svgEl("svg", {
      viewBox: "0 0 " + width + " " + height,
      role: "presentation", focusable: "false"
    });
    [maxValue, 0, minValue].forEach(function (tick) {
      svg.appendChild(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick),
        stroke: tick === 0 ? "currentColor" : "var(--cf-grid)",
        "stroke-width": tick === 0 ? 1.4 : 1
      }));
      svg.appendChild(svgEl("text", {
        x: pad.left - 8, y: y(tick) + 4, "text-anchor": "end",
        fill: "currentColor", "font-size": 12
      }, formatMoneyCompact(tick)));
    });
    quarters.forEach(function (q, i) {
      var groupX = pad.left + i * groupW +
        (groupW - barW * series.length) / 2;
      series.forEach(function (s, j) {
        var v = s.value(q);
        if (v === null) return;
        var bar = svgEl("rect", {
          x: groupX + j * barW,
          y: Math.min(y(v), y(0)),
          width: Math.max(2, barW - 1.5),
          height: Math.max(1, Math.abs(y(v) - y(0))),
          fill: s.color, rx: 1.5
        });
        bar.appendChild(svgEl("title", {},
          s.label + ", " + quarterLabel(q) + ": " +
          formatMoneyCompact(v)));
        svg.appendChild(bar);
      });
      if (!(quarters.length > 8 && i % 2 === 1 &&
            i !== quarters.length - 1)) {
        svg.appendChild(svgEl("text", {
          x: pad.left + i * groupW + groupW / 2,
          y: height - 16, "text-anchor": "middle",
          fill: "currentColor", "font-size": 12
        }, shortQuarterLabel(q)));
      }
    });
    els.barsChart.appendChild(svg);
  }

  function derivedMark(title) {
    var mark = el("span", "cf-derived-mark", " †");
    if (title) mark.title = title;
    return mark;
  }

  function moneyCell(value, naTitle, derivation) {
    var td = el("td", "cf-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "cf-na", "—"));
      td.title = naTitle;
      return td;
    }
    var span = el("span", "", formatMoneyCompact(value));
    span.title = formatMoneyFull(value);
    td.appendChild(span);
    if (derivation) td.appendChild(derivedMark(derivation));
    return td;
  }

  function moneyMetricCell(quarter, key) {
    var metric = quarter.metrics ? quarter.metrics[key] : null;
    var td = moneyCell(
      metric && isNum(metric.value) ? metric.value : null,
      (METRIC_LABELS[key] || key) +
        " was not reported for this quarter in the facts used.",
      metric && metric.derived ? metric.derivation : null);
    if (metric && isNum(metric.value) && metric.tag) {
      td.firstChild.title = formatMoneyFull(metric.value) +
        " · " + metric.tag;
    }
    return td;
  }

  function renderRecon(data) {
    clear(els.reconTbody);
    var quarters = Array.isArray(data.quarters) ? data.quarters : [];
    els.reconEmpty.hidden = quarters.length > 0;
    if (!quarters.length) {
      els.reconEmpty.textContent =
        "No quarters could be aligned from the SEC facts fetched.";
      return;
    }
    quarters.forEach(function (quarter) {
      var derived = quarter.derived || {};
      var recon = derived.reconciliation || {};
      var tr = el("tr", "");
      var qCell = el("th", "cf-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "cf-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "cf-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      tr.appendChild(moneyCell(recon.computed_change,
        recon.note || "Reconciliation unavailable for this quarter.",
        "Operating + investing + financing + FX" +
        (recon.fx_reported ? " as reported."
                           : " (no FX line reported; treated as zero).")));
      tr.appendChild(moneyCell(recon.reported_change,
        "The reported net change in cash was not tagged for " +
        "this quarter."));
      tr.appendChild(moneyCell(recon.residual,
        recon.note || "Residual unavailable for this quarter.",
        "Reported net change minus computed change."));
      var pctCell = el("td", "cf-num");
      if (isNum(recon.residual_pct_gross)) {
        pctCell.appendChild(el("span", "",
          Number(recon.residual_pct_gross).toFixed(2) + "%"));
      } else {
        pctCell.appendChild(el("span", "cf-na", "—"));
        pctCell.title = "Residual share needs a computed " +
          "reconciliation with non-zero gross flows.";
      }
      tr.appendChild(pctCell);
      tr.appendChild(moneyCell(derived.cash_balance_change,
        derived.cash_balance_basis ||
          "Cash-balance change unavailable for this quarter.",
        derived.cash_balance_basis));
      tr.appendChild(moneyCell(derived.cash_balance_gap_vs_reported,
        "Balance gap needs both the cash-balance change and the " +
        "reported net change.",
        "Cash-balance change minus reported net change; " +
        "restricted-cash basis differences live here."));
      var statusCell = el("td", "");
      var statusText = recon.status === "reconciled"
        ? "Reconciles exactly"
        : recon.status === "residual" ? "Residual disclosed"
        : "Unavailable";
      var status = el("span", "cf-recon-status", statusText);
      if (recon.note) status.title = recon.note;
      statusCell.appendChild(status);
      tr.appendChild(statusCell);
      els.reconTbody.appendChild(tr);
    });
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "cf-prov-row");
    var td = el("td", "cf-prov-cell");
    td.colSpan = 11;
    var list = el("ul", "cf-prov-list");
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
      td.appendChild(el("span", "cf-na",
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
      var qCell = el("th", "cf-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "cf-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "cf-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      tr.appendChild(moneyMetricCell(quarter, "operating_cash_flow"));
      tr.appendChild(moneyMetricCell(quarter, "investing_cash_flow"));
      tr.appendChild(moneyMetricCell(quarter, "financing_cash_flow"));
      tr.appendChild(moneyMetricCell(quarter, "net_change_in_cash"));
      tr.appendChild(moneyMetricCell(quarter, "capex"));
      tr.appendChild(moneyCell(derived.free_cash_flow,
        "Free cash flow needs operating cash flow and capex.",
        derived.free_cash_flow_basis));
      tr.appendChild(moneyMetricCell(quarter, "buybacks"));
      tr.appendChild(moneyMetricCell(quarter, "dividends_paid"));
      tr.appendChild(moneyCell(derived.capital_return,
        "Capital return needs the tagged buyback/dividend " +
        "components for this quarter.",
        derived.capital_return_basis));
      var srcCell = el("td", "cf-src-cell");
      var toggle = el("button", "cf-chip-btn cf-prov-btn", "Sources");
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
        li.appendChild(el("span", "cf-coverage-tag", " · " + item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    missing.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      var tags = Array.isArray(item.tags_tried) && item.tags_tried.length
        ? " Tried: " + item.tags_tried.join(", ") + "." : "";
      li.appendChild(el("span", "cf-coverage-note",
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
    els.companyEyebrow.textContent = "Cash Flow Anatomy · " + ticker;
    els.resultsHeading.textContent = name + " (" + ticker + ")";
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = generated
      ? "Computed " + generated + " from SEC EDGAR XBRL company facts."
      : "Computed from SEC EDGAR XBRL company facts.";
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);
    els.balanceLink.href = "balance-sheet?ticker=" +
      encodeURIComponent(ticker);
    els.qualityLink.href = "earnings-quality?ticker=" +
      encodeURIComponent(ticker);
    renderWindowLine(data);
    renderKpis(data);
    renderPriorLine(data);
    renderFlags(data);
    renderSourcesUses(data);
    renderBars(data);
    renderRecon(data);
    renderTable();
    renderCoverage(data);
    renderLimitations(data);
    if (focusResults) els.resultsHeading.focus();
  }

  function renderUnavailable(data, focusStatus) {
    state.data = data;
    els.results.hidden = true;
    showStatus("unavailable",
      "Cash Flow Anatomy unavailable for " +
        (data.ticker || state.ticker),
      data.error || "Not enough quarterly XBRL history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Cash Flow Anatomy could not load",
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
    var derivedKeys = ["free_cash_flow", "capital_return",
      "capital_return_pct_fcf", "net_debt_issuance",
      "securities_net_flow", "sbc_pct_of_ocf",
      "cash_balance_change", "cash_balance_gap_vs_reported"];
    var header = ["ticker", "period_end", "label"]
      .concat(METRIC_ORDER).concat(derivedKeys)
      .concat(["recon_computed_change", "recon_reported_change",
        "recon_residual", "recon_residual_pct_gross"]);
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
      var recon = (quarter.derived || {}).reconciliation || {};
      ["computed_change", "reported_change", "residual",
       "residual_pct_gross"].forEach(function (key) {
        row.push(isNum(recon[key]) ? recon[key] : "");
      });
      lines.push(row.map(csvCell).join(","));
    });
    var blob = new Blob(["\ufeff" + lines.join("\r\n")],
      { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = (data.ticker || state.ticker) +
      "-cash-flow-anatomy.csv";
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
    var recon = ttm.reconciliation || {};
    var lines = [
      "Cash Flow Anatomy — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Trailing twelve months to " +
        formatPeriodDate((summary.latest || {}).as_of),
      "Operating cash flow: " +
        formatMoneyCompact(ttm.operating_cash_flow) +
        " · Free cash flow: " + formatMoneyCompact(ttm.free_cash_flow),
      "Capital return: " + formatMoneyCompact(ttm.capital_return) +
        " (" + formatPct(ttm.capital_return_pct_fcf) +
        " of free cash flow)",
      "Reconciliation: computed " +
        formatMoneyCompact(recon.computed_change) +
        " vs reported " + formatMoneyCompact(recon.reported_change) +
        "; residual " + formatMoneyCompact(recon.residual),
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR XBRL company facts via " +
        "https://earningsbrief.pages.dev/cash-flow-anatomy?ticker=" +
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
    showStatus("", "Loading Cash Flow Anatomy for " + normalized + "…",
      "Fetching SEC XBRL company facts and aligning twelve quarters " +
      "of operating, investing, and financing cash flow. " +
      "First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/cash-flow-anatomy?ticker=" +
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
          renderError("The Cash Flow Anatomy service returned an " +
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
            "Cash Flow Anatomy could not complete this scan. " +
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
          : "The Cash Flow Anatomy service could not be reached. " +
            "Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".cf-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  document.querySelectorAll(".cf-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      document.querySelectorAll(".cf-order-btn").forEach(function (b) {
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
    els.quarterTbody.querySelectorAll(".cf-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
    els.quarterTbody.querySelectorAll(".cf-prov-btn")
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
    els.quarterTbody.querySelectorAll(".cf-prov-row")
      .forEach(function (row) {
        printRestore.push(row.hidden);
        row.hidden = false;
      });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    els.quarterTbody.querySelectorAll(".cf-prov-row")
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

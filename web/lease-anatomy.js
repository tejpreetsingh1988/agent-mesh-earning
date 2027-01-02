// Lease & Commitments Anatomy — what does it owe for what it does not own?
//
// Payload strings are untrusted filing text. This file therefore never
// assigns payload content through innerHTML: every label, note, tag,
// and accession is inserted with textContent or DOM text nodes, and
// SVG is built with createElementNS. Source links are accepted only
// when they parse as http/https URLs. Derived figures and flags come
// from the backend exactly as computed there; this UI formats them
// and adds no score, verdict, or recommendation. Nulls are shown as
// honest absences, never as zeros — in particular a missing lease class
// is an untagged class, never a zero.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var TIMEOUT_MS = 150000;
  var SVG_NS = "http://www.w3.org/2000/svg";

  var METRIC_LABELS = {
    total_assets: "Total assets (period end)",
    operating_lease_liability_current: "Operating lease liability, current (period end)",
    operating_lease_liability_noncurrent: "Operating lease liability, noncurrent (period end)",
    operating_lease_liability_tagged_total: "Operating lease liability, tagged total (period end)",
    finance_lease_liability_current: "Finance lease liability, current (period end)",
    finance_lease_liability_noncurrent: "Finance lease liability, noncurrent (period end)",
    finance_lease_liability_tagged_total: "Finance lease liability, tagged total (period end)",
    operating_rou_asset: "Operating lease right-of-use asset (period end)",
    finance_rou_asset: "Finance lease right-of-use asset (period end)",
    operating_discount_rate: "Operating lease weighted-average discount rate",
    finance_discount_rate: "Finance lease weighted-average discount rate",
    cash_and_equivalents: "Cash and equivalents (period end)",
    long_term_debt_current: "Long-term debt, current portion (period end)",
    long_term_debt_noncurrent: "Long-term debt, noncurrent (period end)",
    short_term_borrowings: "Short-term borrowings (period end)",
    operating_lease_cost: "Operating lease cost (quarter)",
    finance_lease_amortization: "Finance lease right-of-use amortization (quarter)",
    finance_lease_interest: "Finance lease interest expense (quarter)",
    operating_lease_payments: "Cash paid for operating leases (quarter)",
    finance_lease_principal_payments: "Cash paid for finance lease principal (quarter)",
    rou_obtained_operating: "New operating right-of-use assets obtained (quarter)",
    rou_obtained_finance: "New finance right-of-use assets obtained (quarter)",
    revenue: "Revenue (quarter)",
    operating_cash_flow: "Operating cash flow (quarter)"
  };
  var METRIC_ORDER = Object.keys(METRIC_LABELS);
  var RATE_METRICS = { operating_discount_rate: true,
    finance_discount_rate: true };

  var els = {
    form: document.getElementById("ls-form"),
    ticker: document.getElementById("ls-ticker"),
    submit: document.getElementById("ls-submit"),
    statusCard: document.getElementById("ls-status-card"),
    statusHeading: document.getElementById("ls-status-heading"),
    statusTag: document.getElementById("ls-status-tag"),
    status: document.getElementById("ls-status"),
    loading: document.getElementById("ls-loading"),
    statusActions: document.getElementById("ls-status-actions"),
    retry: document.getElementById("ls-retry"),
    results: document.getElementById("ls-results"),
    companyEyebrow: document.getElementById("ls-company-eyebrow"),
    resultsHeading: document.getElementById("ls-results-heading"),
    generated: document.getElementById("ls-generated"),
    briefingLink: document.getElementById("ls-briefing-link"),
    marginLink: document.getElementById("ls-margin-link"),
    balanceSheetLink: document.getElementById("ls-balancesheet-link"),
    csv: document.getElementById("ls-csv"),
    copySummary: document.getElementById("ls-copy-summary"),
    copyStatus: document.getElementById("ls-copy-status"),
    print: document.getElementById("ls-print"),
    windowLine: document.getElementById("ls-window-line"),
    kpiGrid: document.getElementById("ls-kpi-grid"),
    priorLine: document.getElementById("ls-prior-line"),
    mixList: document.getElementById("ls-mix-list"),
    mixEmpty: document.getElementById("ls-mix-empty"),
    flagsList: document.getElementById("ls-flags-list"),
    chart: document.getElementById("ls-chart"),
    tableCount: document.getElementById("ls-table-count"),
    quarterTbody: document.getElementById("ls-quarter-tbody"),
    quarterEmpty: document.getElementById("ls-quarter-empty"),
    provToggle: document.getElementById("ls-prov-toggle"),
    coverageAvailable: document.getElementById("ls-coverage-available"),
    coverageAvailableEmpty: document.getElementById("ls-coverage-available-empty"),
    coverageMissing: document.getElementById("ls-coverage-missing"),
    coverageMissingEmpty: document.getElementById("ls-coverage-missing-empty"),
    limitations: document.getElementById("ls-limitations"),
    sourceLine: document.getElementById("ls-source-line")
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
    var link = el("a", "ls-src-link", label);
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
    var card = el("div", "ls-kpi" + (isNa ? " is-na" : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "ls-kpi-label", label));
    if (sub) card.appendChild(el("span", "ls-kpi-sub", sub));
    return card;
  }

  function naSub(data, metric, fallback) {
    var note = missingNote(data, metric);
    return "Not available. " + (note || fallback) +
      " See “What was found — and what was not” below.";
  }

  function rateNaSub(ttm) { return null; }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var cmp = summary.comparison || {};
    var latest = summary.latest || {};
    var asOf = formatPeriodDate(ttm.instant_as_of || latest.as_of);

    els.kpiGrid.appendChild(isNum(ttm.tagged_lease_liability)
      ? kpiCard(formatMoneyCompact(ttm.tagged_lease_liability),
          "Tagged lease liability",
          "At " + asOf + "; " +
          formatPct(cmp.tagged_lease_liability_growth_pct, true) +
          " vs four quarters earlier. " +
          formatPct(ttm.lease_liability_pct_assets) +
          " of total assets. Tagged classes only — a missing " +
          "class is not zero.",
          false, formatMoneyFull(ttm.tagged_lease_liability))
      : kpiCard("Not available", "Tagged lease liability",
          naSub(data, "operating_lease_liability_tagged_total",
            "No lease liability class could be resolved at the " +
            "latest period end."), true));

    els.kpiGrid.appendChild(isNum(ttm.operating_lease_liability)
      ? kpiCard(formatMoneyCompact(ttm.operating_lease_liability),
          "Operating lease liability",
          "Single lease-cost line; discount rate " +
          formatPct(ttm.operating_discount_rate_pct) +
          " where tagged. " +
          (ttm.operating_lease_liability_basis || ""),
          false, formatMoneyFull(ttm.operating_lease_liability))
      : kpiCard("Not available", "Operating lease liability",
          naSub(data, "operating_lease_liability_noncurrent",
            "No operating lease liability could be resolved."), true));

    els.kpiGrid.appendChild(isNum(ttm.finance_lease_liability)
      ? kpiCard(formatMoneyCompact(ttm.finance_lease_liability),
          "Finance lease liability",
          formatPct(ttm.finance_share_pct) +
          " of tagged liability; behaves like secured " +
          "borrowing. Discount rate " +
          formatPct(ttm.finance_discount_rate_pct) +
          " where tagged.",
          false, formatMoneyFull(ttm.finance_lease_liability))
      : kpiCard("Not available", "Finance lease liability",
          naSub(data, "finance_lease_liability_noncurrent",
            "No finance lease liability is tagged — the filer " +
            "may have none."), true));

    els.kpiGrid.appendChild(isNum(ttm.current_lease_liability)
      ? kpiCard(formatMoneyCompact(ttm.current_lease_liability),
          "Due within 12 months",
          formatPct(ttm.current_share_pct) +
          " of tagged liability; " +
          formatPct(ttm.current_lease_vs_cash_pct) +
          " of cash and equivalents (" +
          formatMoneyCompact(ttm.cash_and_equivalents) + ").",
          false, formatMoneyFull(ttm.current_lease_liability))
      : kpiCard("Not available", "Due within 12 months",
          "No current portion could be tagged or derived at " +
          "the latest period end. See coverage below.", true));

    els.kpiGrid.appendChild(isNum(ttm.rou_assets_tagged)
      ? kpiCard(formatMoneyCompact(ttm.rou_assets_tagged),
          "Right-of-use assets (tagged)",
          formatPct(ttm.rou_vs_liability_pct) +
          " of tagged liability. Near 100% is typical; well " +
          "below asks about impairments or tagging gaps.",
          false, formatMoneyFull(ttm.rou_assets_tagged))
      : kpiCard("Not available", "Right-of-use assets (tagged)",
          naSub(data, "operating_rou_asset",
            "No right-of-use asset is tagged comparably."), true));

    els.kpiGrid.appendChild(isNum(ttm.lease_cost_known)
      ? kpiCard(formatMoneyCompact(ttm.lease_cost_known),
          "Known lease cost (TTM)",
          formatPct(ttm.lease_cost_pct_revenue) +
          " of trailing revenue; " +
          formatPct(cmp.lease_cost_growth_pct, true) +
          " vs prior twelve. Short-term and variable lease " +
          "cost are not included.",
          false, formatMoneyFull(ttm.lease_cost_known))
      : kpiCard("Not available", "Known lease cost (TTM)",
          naSub(data, "operating_lease_cost",
            "A trailing total needs four aligned quarters of " +
            "tagged lease cost."), true));

    els.kpiGrid.appendChild(isNum(ttm.cash_lease_payments_known)
      ? kpiCard(formatMoneyCompact(ttm.cash_lease_payments_known),
          "Known cash lease payments (TTM)",
          formatPct(ttm.cash_lease_pct_operating_cash_flow) +
          " of trailing operating cash flow. Finance interest " +
          "paid in cash is not in a standard tag, so known " +
          "cash understates where finance leases matter.",
          false, formatMoneyFull(ttm.cash_lease_payments_known))
      : kpiCard("Not available", "Known cash lease payments (TTM)",
          naSub(data, "operating_lease_payments",
            "A trailing total needs four aligned quarters."), true));

    els.kpiGrid.appendChild(isNum(ttm.new_rou_obtained_known)
      ? kpiCard(formatMoneyCompact(ttm.new_rou_obtained_known),
          "New leases signed (TTM)",
          "New right-of-use assets obtained, " +
          formatPct(ttm.new_rou_pct_of_liability) +
          " of tagged liability — whether the lease book is " +
          "expanding or running off.",
          false, formatMoneyFull(ttm.new_rou_obtained_known))
      : kpiCard("Not available", "New leases signed (TTM)",
          naSub(data, "rou_obtained_operating",
            "No new right-of-use additions are tagged " +
            "comparably."), true));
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
    parts.push("anchored on total-assets period ends");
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
    bitMoney("tagged lease liability", ttm.tagged_lease_liability,
      prior.tagged_lease_liability);
    bitRate("liability % of assets", ttm.lease_liability_pct_assets,
      prior.lease_liability_pct_assets);
    bitRate("finance share", ttm.finance_share_pct,
      prior.finance_share_pct);
    bitMoney("known lease cost", ttm.lease_cost_known,
      prior.lease_cost_known);
    bitMoney("known cash lease payments",
      ttm.cash_lease_payments_known,
      prior.cash_lease_payments_known);
    if (!bits.length) {
      els.priorLine.hidden = true;
      els.priorLine.textContent = "";
      return;
    }
    els.priorLine.textContent =
      "Latest period end and trailing twelve months against " +
      "the prior twelve: " + bits.join(" · ") + ".";
    els.priorLine.hidden = false;
  }

  function renderMix(data) {
    clear(els.mixList);
    var summary = data.summary || {};
    var ttm = summary.ttm || {};
    var rows = [
      { key: "operating_lease_liability", label: "Operating leases",
        fill: "operating",
        share: isNum(ttm.operating_lease_liability) &&
          isNum(ttm.tagged_lease_liability) &&
          Number(ttm.tagged_lease_liability) > 0
          ? Number(ttm.operating_lease_liability) /
            Number(ttm.tagged_lease_liability) * 100 : null },
      { key: "finance_lease_liability", label: "Finance leases",
        fill: "finance", share: ttm.finance_share_pct }
    ].filter(function (r) { return isNum(ttm[r.key]); });
    els.mixEmpty.hidden = rows.length > 0;
    if (!rows.length) {
      els.mixEmpty.textContent =
        "No lease liability class could be resolved at the " +
        "latest period end from standard tags. The quarter " +
        "table and coverage section show what was found.";
      return;
    }
    rows.forEach(function (rowDef) {
      var row = el("div", "ls-mix-row");
      var label = el("div", "ls-mix-label", rowDef.label);
      label.appendChild(el("small", "",
        formatMoneyCompact(ttm[rowDef.key]) + " at period end"));
      row.appendChild(label);
      var track = el("div", "ls-mix-track");
      var fill = el("div", "ls-mix-fill ls-mix-fill-" + rowDef.fill);
      var share = isNum(rowDef.share) ? Number(rowDef.share) : 0;
      fill.style.width = Math.max(0, Math.min(100, share)) + "%";
      track.appendChild(fill);
      track.setAttribute("role", "img");
      track.setAttribute("aria-label", rowDef.label + " are " +
        formatPct(rowDef.share) + " of tagged lease liability");
      row.appendChild(track);
      var figures = el("div", "ls-mix-figures",
        formatPct(rowDef.share) + " of tagged liability");
      figures.appendChild(el("small", "",
        rowDef.key === "finance_lease_liability"
          ? "amortization plus interest, like secured borrowing"
          : "single lease-cost line"));
      row.appendChild(figures);
      els.mixList.appendChild(row);
    });
    if (isNum(ttm.current_lease_liability)) {
      var curRow = el("div", "ls-mix-row ls-mix-rd");
      var curLabel = el("div", "ls-mix-label", "Due within 12 months");
      curLabel.appendChild(el("small", "",
        formatMoneyCompact(ttm.current_lease_liability) +
        " — current portion, both classes"));
      curRow.appendChild(curLabel);
      var curTrack = el("div", "ls-mix-track");
      var curFill = el("div", "ls-mix-fill ls-mix-fill-current");
      var curShare = isNum(ttm.current_share_pct)
        ? Number(ttm.current_share_pct) : 0;
      curFill.style.width =
        Math.max(0, Math.min(100, curShare)) + "%";
      curTrack.appendChild(curFill);
      curTrack.setAttribute("role", "img");
      curTrack.setAttribute("aria-label",
        "Current lease liability is " +
        formatPct(ttm.current_share_pct) +
        " of tagged lease liability");
      curRow.appendChild(curTrack);
      var curFigures = el("div", "ls-mix-figures",
        formatPct(ttm.current_share_pct) + " of tagged liability");
      curFigures.appendChild(el("small", "",
        formatPct(ttm.current_lease_vs_cash_pct) +
        " of cash and equivalents"));
      curRow.appendChild(curFigures);
      els.mixList.appendChild(curRow);
    }
  }

  function renderFlags(data) {
    clear(els.flagsList);
    var flags = Array.isArray(data.flags) ? data.flags : [];
    if (!flags.length) {
      var empty = el("div", "ls-empty");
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
      var item = el("article", "ls-flag");
      item.appendChild(el("h4", "", flag.title || "Flag"));
      if (flag.evidence) {
        item.appendChild(el("p", "ls-flag-evidence", flag.evidence));
      }
      if (flag.question) {
        item.appendChild(el("p", "ls-flag-question", flag.question));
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
      var opLiab = derivedValue(q, "operating_lease_liability");
      var finLiab = derivedValue(q, "finance_lease_liability");
      [opLiab, finLiab].forEach(function (v) {
        if (v !== null) {
          maxVal = Math.max(maxVal, v);
          minVal = Math.min(minVal, v);
        }
      });
      ["lease_liability_pct_assets"]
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
      var opLiab = derivedValue(q, "operating_lease_liability");
      if (opLiab !== null) {
        var barTop = y(Math.max(opLiab, 0));
        var barBottom = y(Math.min(opLiab, 0));
        var bar = svgEl("rect", {
          x: cx - groupW * 0.32,
          y: barTop,
          width: groupW * 0.64,
          height: Math.max(1, barBottom - barTop),
          fill: "var(--tx-sbc)", opacity: 0.55, rx: 1.5
        });
        bar.appendChild(svgEl("title", {},
          "Operating lease liability, " + quarterLabel(q) + ": " +
          formatMoneyFull(opLiab)));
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
      { key: "finance_lease_liability", label: "Finance lease liability",
        color: "var(--tx-fcf)", money: true },
      { key: "lease_liability_pct_assets",
        label: "Tagged liability % of assets",
        color: "var(--tx-ocf)", money: false }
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
        segment.push(cx.toFixed(1) + "," +
          (series.money ? y(rate) : yr(rate)).toFixed(1));
        var dot = svgEl("circle", {
          cx: cx, cy: series.money ? y(rate) : yr(rate), r: 3.2,
          fill: series.color
        });
        dot.appendChild(svgEl("title", {},
          series.label + ", " + quarterLabel(q) + ": " +
          (series.money ? formatMoneyFull(rate)
            : formatPct(rate))));
        svg.appendChild(dot);
      });
      flush();
    });
    els.chart.appendChild(svg);
  }

  function derivedMark(title) {
    var mark = el("span", "ls-derived-mark", " †");
    if (title) mark.title = title;
    return mark;
  }

  function moneyCell(value, naTitle, derivation) {
    var td = el("td", "ls-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ls-na", "—"));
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
    var td = el("td", "ls-num");
    if (!isNum(value)) {
      td.appendChild(el("span", "ls-na", "—"));
      td.title = naTitle;
      return td;
    }
    td.appendChild(el("span", "", formatPct(value, signed)));
    return td;
  }

  function provenanceRow(quarter) {
    var tr = el("tr", "ls-prov-row");
    var td = el("td", "ls-prov-cell");
    td.colSpan = 11;
    var list = el("ul", "ls-prov-list");
    METRIC_ORDER.forEach(function (key) {
      var metric = quarter.metrics ? quarter.metrics[key] : null;
      if (!metric || !isNum(metric.value)) return;
      var item = el("li", "");
      item.appendChild(el("strong", "", METRIC_LABELS[key] + ": "));
      item.appendChild(document.createTextNode(
        (RATE_METRICS[key]
          ? formatPct(Number(metric.value) <= 1
              ? Number(metric.value) * 100 : metric.value)
          : formatMoneyFull(metric.value)) +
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
    [["Operating lease liability", derived.operating_lease_liability,
      derived.operating_lease_liability_basis, false],
     ["Finance lease liability", derived.finance_lease_liability,
      derived.finance_lease_liability_basis, false],
     ["Tagged lease liability", derived.tagged_lease_liability,
      derived.tagged_lease_liability_basis, false],
     ["Current share", derived.current_share_pct,
      derived.current_share_basis, true],
     ["Liability % of assets", derived.lease_liability_pct_assets,
      derived.lease_liability_pct_assets_basis, true]].forEach(function (row) {
      if (!isNum(row[1])) return;
      var item = el("li", "");
      item.appendChild(el("strong", "", row[0] + " (derived): "));
      item.appendChild(document.createTextNode(
        (row[3] ? formatPct(row[1]) : formatMoneyFull(row[1])) +
        (row[2] ? " · " + row[2] : "")));
      list.appendChild(item);
    });
    if (!list.children.length) {
      td.appendChild(el("span", "ls-na",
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
      var qCell = el("th", "ls-quarter-cell");
      qCell.scope = "row";
      qCell.appendChild(el("span", "ls-quarter-label",
        quarterLabel(quarter)));
      qCell.appendChild(el("span", "ls-quarter-date",
        formatPeriodDate(quarter.period_end)));
      tr.appendChild(qCell);
      function metricCell(key, naTitle) {
        var metric = metrics[key];
        return moneyCell(
          metric && isNum(metric.value) ? metric.value : null,
          naTitle,
          metric && metric.derived ? metric.derivation : null);
      }
      tr.appendChild(moneyCell(derived.operating_lease_liability,
        derived.operating_lease_liability_basis ||
          "No operating lease liability could be resolved " +
          "for this quarter."));
      tr.appendChild(moneyCell(derived.finance_lease_liability,
        derived.finance_lease_liability_basis ||
          "No finance lease liability is tagged for this " +
          "quarter — the filer may have none."));
      tr.appendChild(moneyCell(derived.tagged_lease_liability,
        derived.tagged_lease_liability_basis ||
          "No lease class could be resolved this quarter."));
      tr.appendChild(pctCell(derived.current_share_pct,
        derived.current_share_basis ||
          "Needs a current portion and a tagged total."));
      tr.appendChild(pctCell(derived.lease_liability_pct_assets,
        derived.lease_liability_pct_assets_basis ||
          "Needs tagged liability and total assets."));
      tr.appendChild(moneyCell(derived.rou_assets_tagged,
        derived.rou_vs_liability_basis ||
          "No right-of-use asset is tagged this quarter."));
      tr.appendChild(moneyCell(derived.lease_cost_known,
        derived.lease_cost_basis ||
          "No lease-cost component is tagged this quarter."));
      tr.appendChild(moneyCell(derived.cash_lease_payments_known,
        derived.cash_lease_payments_basis ||
          "No cash lease payment is tagged this quarter."));
      tr.appendChild(moneyCell(derived.new_rou_obtained_known,
        derived.new_rou_basis ||
          "No new right-of-use additions are tagged this " +
          "quarter."));
      var srcCell = el("td", "ls-src-cell");
      var toggle = el("button", "ls-chip-btn ls-prov-btn", "Sources");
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
        li.appendChild(el("span", "ls-coverage-tag", " · " + item.tag));
      }
      els.coverageAvailable.appendChild(li);
    });
    missing.forEach(function (item) {
      var li = el("li", "");
      li.appendChild(el("strong", "", item.label || item.metric));
      var tags = Array.isArray(item.tags_tried) && item.tags_tried.length
        ? " Tried: " + item.tags_tried.join(", ") + "." : "";
      li.appendChild(el("span", "ls-coverage-note",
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
    els.companyEyebrow.textContent = "Lease Anatomy · " + ticker;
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
      "Lease Anatomy unavailable for " + (data.ticker || state.ticker),
      data.error || "Not enough quarterly XBRL history was found.",
      "Unavailable", true, true);
    if (focusStatus) els.statusHeading.focus();
  }

  function renderError(message, focusStatus) {
    els.results.hidden = true;
    showStatus("error", "Lease Anatomy could not load",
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
    var derivedKeys = ["operating_lease_liability",
      "finance_lease_liability", "tagged_lease_liability",
      "current_lease_liability", "current_share_pct",
      "lease_liability_pct_assets", "finance_share_pct",
      "rou_assets_tagged", "rou_vs_liability_pct", "tagged_debt",
      "lease_share_of_lease_plus_debt_pct",
      "current_lease_vs_cash_pct", "operating_discount_rate_pct",
      "finance_discount_rate_pct", "lease_cost_known",
      "lease_cost_pct_revenue", "cash_lease_payments_known",
      "cash_lease_pct_operating_cash_flow",
      "new_rou_obtained_known", "new_rou_pct_of_liability"];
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
    link.download = (data.ticker || state.ticker) + "-lease-anatomy.csv";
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
      "Lease & Commitments Anatomy — " + (data.company_name || "") +
        " (" + (data.ticker || state.ticker) + ")",
      "Latest period end " +
        formatPeriodDate((summary.latest || {}).as_of) +
        "; trailing twelve months for cost and cash",
      "Tagged lease liability: " +
        formatMoneyCompact(ttm.tagged_lease_liability) +
        " (" + formatPct(ttm.lease_liability_pct_assets) +
        " of assets) · Operating: " +
        formatMoneyCompact(ttm.operating_lease_liability) +
        " · Finance: " +
        formatMoneyCompact(ttm.finance_lease_liability),
      "Due within 12 months: " +
        formatMoneyCompact(ttm.current_lease_liability) +
        " (" + formatPct(ttm.current_share_pct) +
        " of tagged) · Right-of-use assets: " +
        formatMoneyCompact(ttm.rou_assets_tagged),
      "Known lease cost (TTM): " +
        formatMoneyCompact(ttm.lease_cost_known) +
        " · Known cash lease payments (TTM): " +
        formatMoneyCompact(ttm.cash_lease_payments_known) +
        " · New leases signed (TTM): " +
        formatMoneyCompact(ttm.new_rou_obtained_known),
      "Flags (questions, not verdicts): " +
        ((data.flags || []).length
          ? data.flags.map(function (f) { return f.title; }).join("; ")
          : "none fired"),
      "Source: SEC EDGAR XBRL company facts via " +
        "https://earningsbrief.pages.dev/lease-anatomy?ticker=" +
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
    showStatus("", "Loading Lease Anatomy for " + normalized + "…",
      "Fetching SEC XBRL company facts and aligning twelve quarters " +
      "of lease liabilities, assets, cost, and cash. First load can take a few seconds.",
      "Fetching", false, false);
    fetch(API_BASE + "/lease-anatomy?ticker=" +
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
          renderError("The Lease Anatomy service returned an " +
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
            "Lease Anatomy could not complete this scan. " +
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
          : "The Lease Anatomy service could not be reached. " +
            "Check your connection and retry.", true);
      });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    loadTicker(els.ticker.value, { focusResults: true });
  });
  document.querySelectorAll(".ls-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"),
        { focusResults: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focusResults: true });
  });
  document.querySelectorAll(".ls-order-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.order = button.getAttribute("data-order") || "newest";
      document.querySelectorAll(".ls-order-btn").forEach(function (b) {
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
    els.quarterTbody.querySelectorAll(".ls-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
    els.quarterTbody.querySelectorAll(".ls-prov-btn")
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
    els.quarterTbody.querySelectorAll(".ls-prov-row")
      .forEach(function (row) {
        printRestore.push(row.hidden);
        row.hidden = false;
      });
  });
  window.addEventListener("afterprint", function () {
    if (!printRestore) return;
    els.quarterTbody.querySelectorAll(".ls-prov-row")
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

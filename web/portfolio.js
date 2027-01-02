// Portfolio Earnings Command Center — every holding, one board.
//
// Each row is one ticker's Earnings Quality payload (SEC XBRL,
// trailing four quarters). Tickers are fetched sequentially with a
// pause between requests so SEC is never burst; progress is shown
// per ticker and a run can be cancelled, keeping partial rows
// labelled as partial. Payload strings are untrusted filing text:
// everything is inserted with textContent, never innerHTML.
// Medians name their n and exclude missing figures — a dash is an
// honest absence, never a zero. Flag counts are questions from the
// holding's own lab, not a portfolio score.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var MAX_TICKERS = 10;
  var PAUSE_MS = 700;
  var TIMEOUT_MS = 150000;

  var COLUMNS = [
    { key: "ticker", label: "Holding", num: false },
    { key: "revenue", label: "Revenue TTM", num: true, money: true },
    { key: "net_income", label: "Net income TTM", num: true, money: true },
    { key: "operating_cash_flow", label: "OCF TTM", num: true, money: true },
    { key: "free_cash_flow", label: "FCF TTM", num: true, money: true },
    { key: "cash_conversion", label: "Cash conv.", num: true, mult: true },
    { key: "fcf_conversion", label: "FCF conv.", num: true, mult: true },
    { key: "fcf_margin", label: "FCF margin", num: true, pct: true },
    { key: "capital_return_pct_fcf", label: "Return % FCF", num: true, pct: true },
    { key: "net_debt", label: "Net debt / (cash)", num: true, money: true },
    { key: "flag_count", label: "Flags", num: true }
  ];

  var els = {
    form: document.getElementById("pf-form"),
    tickers: document.getElementById("pf-tickers"),
    submit: document.getElementById("pf-submit"),
    watchlist: document.getElementById("pf-watchlist"),
    cancel: document.getElementById("pf-cancel"),
    statusCard: document.getElementById("pf-status-card"),
    statusHeading: document.getElementById("pf-status-heading"),
    statusTag: document.getElementById("pf-status-tag"),
    status: document.getElementById("pf-status"),
    loading: document.getElementById("pf-loading"),
    progress: document.getElementById("pf-progress"),
    results: document.getElementById("pf-results"),
    resultsHeading: document.getElementById("pf-results-heading"),
    generated: document.getElementById("pf-generated"),
    csv: document.getElementById("pf-csv"),
    copySummary: document.getElementById("pf-copy-summary"),
    copyStatus: document.getElementById("pf-copy-status"),
    print: document.getElementById("pf-print"),
    kpiGrid: document.getElementById("pf-kpi-grid"),
    tableHead: document.getElementById("pf-board-head"),
    tableBody: document.getElementById("pf-board-tbody"),
    tableCount: document.getElementById("pf-table-count"),
    boardEmpty: document.getElementById("pf-board-empty"),
    filterAll: document.getElementById("pf-filter-all"),
    filterFlagged: document.getElementById("pf-filter-flagged"),
    provToggle: document.getElementById("pf-prov-toggle"),
    limitations: document.getElementById("pf-limitations")
  };

  var state = {
    rows: [],        // {ticker, status, data, error}
    sortKey: null,
    sortDir: 1,
    flaggedOnly: false,
    runId: 0,
    cancelled: false,
    partial: false
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) { if (node) node.replaceChildren(); }
  function isNum(v) {
    return v !== null && v !== undefined && v !== "" &&
      Number.isFinite(Number(v));
  }
  function num(v) { return isNum(v) ? Number(v) : null; }

  function formatMoney(v) {
    if (!isNum(v)) return "—";
    var a = Number(v), abs = Math.abs(a), sign = a < 0 ? "−" : "";
    if (abs >= 1000) {
      return sign + new Intl.NumberFormat("en-CA", {
        style: "currency", currency: "USD",
        currencyDisplay: "narrowSymbol", notation: "compact",
        maximumFractionDigits: 2 }).format(abs);
    }
    return sign + new Intl.NumberFormat("en-CA", {
      style: "currency", currency: "USD",
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(abs);
  }
  function formatMoneyFull(v) {
    if (!isNum(v)) return "Not reported";
    return new Intl.NumberFormat("en-CA", {
      style: "currency", currency: "USD",
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 0, maximumFractionDigits: 0
    }).format(Number(v));
  }
  function formatPct(v) {
    return isNum(v) ? Number(v).toFixed(1) + "%" : "—";
  }
  function formatMult(v) {
    return isNum(v) ? Number(v).toFixed(2) + "x" : "—";
  }
  var MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug",
    "Sep","Oct","Nov","Dec"];
  function formatDate(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ""));
    if (!m) return String(v || "—");
    return (MONTHS[Number(m[2]) - 1] || m[2]) + " " +
      Number(m[3]) + ", " + m[1];
  }

  function parseTickers(raw) {
    var seen = {}, out = [];
    String(raw || "").toUpperCase().split(/[\s,;]+/).forEach(function (t) {
      t = t.trim();
      if (t && TICKER_RE.test(t) && !seen[t]) {
        seen[t] = true; out.push(t);
      }
    });
    return out.slice(0, MAX_TICKERS);
  }

  function rowValues(row) {
    var d = row.data || {};
    var s = d.summary || {};
    var ttm = s.ttm || {};
    var ratios = s.ratios || {};
    var balance = s.balance || {};
    return {
      ticker: row.ticker,
      revenue: num(ttm.revenue),
      net_income: num(ttm.net_income),
      operating_cash_flow: num(ttm.operating_cash_flow),
      free_cash_flow: num(ttm.free_cash_flow),
      cash_conversion: num(ratios.cash_conversion_ocf_ttm),
      fcf_conversion: num(ratios.fcf_conversion_ttm),
      fcf_margin: num(ratios.fcf_margin_ttm),
      capital_return_pct_fcf: num(ratios.capital_return_pct_fcf_ttm),
      net_debt: num(balance.net_debt),
      flag_count: row.status === "ok"
        ? (Array.isArray(d.flags) ? d.flags.length : 0) : null
    };
  }

  function median(values) {
    var vs = values.filter(isNum).map(Number)
      .sort(function (a, b) { return a - b; });
    if (!vs.length) return { value: null, n: 0 };
    var mid = Math.floor(vs.length / 2);
    return {
      value: vs.length % 2 ? vs[mid] : (vs[mid - 1] + vs[mid]) / 2,
      n: vs.length
    };
  }

  function kpiCard(value, label, sub, isNa) {
    var card = el("div", "pf-kpi" + (isNa ? " is-na" : ""));
    card.appendChild(el("strong", "", value));
    card.appendChild(el("span", "pf-kpi-label", label));
    if (sub) card.appendChild(el("span", "pf-kpi-sub", sub));
    return card;
  }

  function renderKpis() {
    clear(els.kpiGrid);
    var ok = state.rows.filter(function (r) { return r.status === "ok"; });
    var vals = ok.map(rowValues);
    var total = state.rows.length;
    function medCard(key, label, fmt, note) {
      var m = median(vals.map(function (v) { return v[key]; }));
      els.kpiGrid.appendChild(m.value === null
        ? kpiCard("Not available", label,
            "No holding reported this figure (n=0 of " + total +
            " scanned).", true)
        : kpiCard(fmt(m.value), label,
            "Median of n=" + m.n + " of " + total + " holdings" +
            (note ? ". " + note : "."), false));
    }
    els.kpiGrid.appendChild(kpiCard(
      ok.length + " of " + total, "Holdings scanned OK",
      (state.partial ? "Partial run — cancelled before every " +
        "ticker finished. " : "") +
      state.rows.filter(function (r) { return r.status !== "ok"; })
        .map(function (r) {
          return r.ticker + " " + r.status;
        }).join(", ") || "Every ticker returned a board row.",
      ok.length === 0));
    medCard("cash_conversion", "Median cash conversion",
      formatMult, "OCF over net income, trailing");
    medCard("fcf_conversion", "Median FCF conversion",
      formatMult, "FCF over net income, trailing");
    medCard("fcf_margin", "Median FCF margin", formatPct,
      "FCF over revenue, trailing");
    medCard("capital_return_pct_fcf", "Median capital return % FCF",
      formatPct, "Buybacks plus dividends over FCF");
    var flagged = vals.filter(function (v) {
      return v.flag_count > 0;
    }).length;
    var totalFlags = vals.reduce(function (a, v) {
      return a + (v.flag_count || 0);
    }, 0);
    els.kpiGrid.appendChild(kpiCard(
      totalFlags + " flags", "Quality flag questions",
      flagged + " of " + ok.length + " scanned holdings carry " +
      "at least one flag. Counts are prompts, not a ranking.",
      ok.length === 0));
    var netCash = vals.filter(function (v) {
      return v.net_debt !== null && v.net_debt < 0;
    }).length;
    var netDebt = vals.filter(function (v) {
      return v.net_debt !== null && v.net_debt > 0;
    }).length;
    els.kpiGrid.appendChild(kpiCard(
      netCash + " net cash · " + netDebt + " net debt",
      "Balance-sheet posture",
      "Latest aligned balance-sheet quarter per holding; " +
      "holdings without aligned debt/cash are in neither count.",
      netCash + netDebt === 0));
  }

  function sortedRows() {
    var rows = state.rows.slice();
    if (state.flaggedOnly) {
      rows = rows.filter(function (r) {
        var v = rowValues(r);
        return v.flag_count !== null && v.flag_count > 0;
      });
    }
    if (state.sortKey) {
      var key = state.sortKey, dir = state.sortDir;
      rows.sort(function (a, b) {
        var va = rowValues(a)[key], vb = rowValues(b)[key];
        if (key === "ticker") {
          return dir * String(va).localeCompare(String(vb));
        }
        if (va === null && vb === null) return 0;
        if (va === null) return 1;   // missing always last
        if (vb === null) return -1;
        return dir * (va - vb);
      });
    }
    return rows;
  }

  function renderHead() {
    clear(els.tableHead);
    COLUMNS.forEach(function (col) {
      var th = el("th", col.num ? "pf-num" : "");
      th.scope = "col";
      var btn = el("button", "pf-sort-btn",
        col.label + (state.sortKey === col.key
          ? (state.sortDir === 1 ? " ↑" : " ↓") : ""));
      btn.type = "button";
      btn.setAttribute("aria-label", "Sort by " + col.label);
      btn.addEventListener("click", function () {
        if (state.sortKey === col.key) state.sortDir *= -1;
        else { state.sortKey = col.key; state.sortDir = 1; }
        renderBoard();
      });
      th.appendChild(btn);
      els.tableHead.appendChild(th);
    });
    var th = el("th", "", "Open");
    th.scope = "col";
    els.tableHead.appendChild(th);
  }

  function renderBoard() {
    renderHead();
    clear(els.tableBody);
    var rows = sortedRows();
    els.boardEmpty.hidden = rows.length > 0;
    if (!rows.length) {
      els.boardEmpty.textContent = state.flaggedOnly
        ? "No scanned holding carries a quality flag. Switch " +
          "back to All holdings to see the full board."
        : "No holdings scanned yet.";
    }
    els.tableCount.textContent = rows.length
      ? rows.length + " holding" + (rows.length === 1 ? "" : "s") +
        (state.flaggedOnly ? " with at least one flag" : "") +
        (state.partial ? " · partial run" : "") + "."
      : "";
    rows.forEach(function (row) {
      var v = rowValues(row);
      var d = row.data || {};
      var tr = el("tr", "");
      var nameCell = el("th", "pf-quarter-cell");
      nameCell.scope = "row";
      nameCell.appendChild(el("span", "pf-quarter-label",
        row.ticker));
      nameCell.appendChild(el("span", "pf-quarter-date",
        row.status === "ok"
          ? (d.company_name || "") + " · to " +
            formatDate(((d.summary || {}).ttm || {})
              .period_ends && d.summary.ttm.period_ends[0])
          : row.status + (row.error ? " — " + row.error : "")));
      tr.appendChild(nameCell);
      COLUMNS.slice(1).forEach(function (col) {
        var td = el("td", "pf-num");
        var value = v[col.key];
        if (value === null) {
          td.appendChild(el("span", "pf-na", "—"));
          td.title = row.status === "ok"
            ? "Not reported or not derivable for this holding."
            : "Scan " + row.status + " for this holding.";
        } else if (col.key === "flag_count") {
          td.appendChild(el("span", "pf-flag-count",
            String(value)));
        } else {
          var text = col.money ? formatMoney(value)
            : col.pct ? formatPct(value) : formatMult(value);
          var span = el("span", "", text);
          if (col.money) span.title = formatMoneyFull(value);
          td.appendChild(span);
        }
        tr.appendChild(td);
      });
      var links = el("td", "");
      var wrap = el("div", "pf-row-links");
      [["Quality", "earnings-quality?ticker="],
       ["Lease", "lease-anatomy?ticker="],
       ["Briefing", "./?ticker="]].forEach(function (pair) {
        var a = el("a", "", pair[0]);
        a.href = pair[1] + encodeURIComponent(row.ticker);
        wrap.appendChild(a);
      });
      links.appendChild(wrap);
      tr.appendChild(links);
      els.tableBody.appendChild(tr);
      // Flag detail row
      var flags = Array.isArray(d.flags) ? d.flags : [];
      var prov = el("tr", "pf-prov-row");
      var cell = el("td", "pf-prov-cell");
      cell.colSpan = COLUMNS.length + 1;
      if (row.status !== "ok") {
        cell.appendChild(el("span", "pf-na",
          row.ticker + " scan " + row.status +
          (row.error ? ": " + row.error : ".")));
      } else if (!flags.length) {
        cell.appendChild(el("span", "pf-na",
          "No Earnings Quality flag fired for " + row.ticker +
          " on the fixed thresholds. That is about these " +
          "thresholds, not a clean bill of health."));
      } else {
        var list = el("ul", "pf-prov-list");
        flags.forEach(function (f) {
          var item = el("li", "");
          item.appendChild(el("strong", "",
            (f.title || "Flag") + ": "));
          item.appendChild(document.createTextNode(
            (f.evidence || "") +
            (f.question ? " " + f.question : "")));
          list.appendChild(item);
        });
        cell.appendChild(list);
      }
      prov.appendChild(cell);
      prov.hidden = true;
      els.tableBody.appendChild(prov);
    });
  }

  function renderResults(focus) {
    els.results.hidden = false;
    els.generated.textContent =
      "Computed from SEC EDGAR XBRL company facts via each " +
      "holding’s Earnings Quality scan. Trailing windows end on " +
      "each company’s own latest reported quarter.";
    renderKpis();
    renderBoard();
    clear(els.limitations);
    [
      "Each row is one ticker’s Earnings Quality payload; " +
        "figures trace to SEC filings inside that holding’s " +
        "Quality X-Ray. This board adds no new estimate.",
      "Medians cover only holdings that reported the figure " +
        "and name their n. Unavailable or error rows stay on " +
        "the board, labelled, and are excluded from medians.",
      "Flag counts use the fixed Earnings Quality thresholds. " +
        "More flags is a prompt to read, not a worse company; " +
        "there is no portfolio score or ranking.",
      "Net debt uses tagged total debt minus cash and " +
        "short-term investments at the latest aligned " +
        "balance-sheet quarter; lease liabilities are in the " +
        "Lease Anatomy, not in this net-debt figure."
    ].forEach(function (text) {
      els.limitations.appendChild(el("li", "", text));
    });
    if (focus) els.resultsHeading.focus();
  }

  function setBusy(busy) {
    els.submit.disabled = busy;
    els.submit.textContent = busy ? "Scanning…" : "Run board";
    els.cancel.hidden = !busy;
    els.loading.hidden = !busy;
    els.statusCard.setAttribute("aria-busy", String(busy));
  }

  function progressItem(ticker, text, cls) {
    var li = document.getElementById("pf-prog-" + ticker);
    if (!li) {
      li = el("li", "", "");
      li.id = "pf-prog-" + ticker;
      els.progress.appendChild(li);
    }
    li.className = cls || "";
    li.textContent = ticker + " · " + text;
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      window.setTimeout(resolve, ms);
    });
  }

  function fetchTicker(ticker) {
    var controller = typeof AbortController !== "undefined"
      ? new AbortController() : null;
    var timer = window.setTimeout(function () {
      if (controller) controller.abort();
    }, TIMEOUT_MS);
    return fetch(API_BASE + "/earnings-quality?ticker=" +
        encodeURIComponent(ticker), {
          headers: { "Accept": "application/json" },
          signal: controller ? controller.signal : undefined
        })
      .then(function (response) {
        return response.json().then(function (data) {
          return { ok: response.ok, data: data };
        }, function () { return { ok: false, data: null }; });
      })
      .then(function (result) {
        window.clearTimeout(timer);
        var data = result.data;
        if (!data || typeof data !== "object") {
          return { ticker: ticker, status: "error", data: null,
            error: "Unreadable response from the scan service." };
        }
        if (data.status === "ok") {
          return { ticker: ticker, status: "ok", data: data,
            error: "" };
        }
        return { ticker: ticker,
          status: data.status || "error", data: data,
          error: data.error || "" };
      })
      .catch(function () {
        window.clearTimeout(timer);
        return { ticker: ticker, status: "error", data: null,
          error: "Scan service could not be reached or timed out." };
      });
  }

  function runBoard(tickers, focus) {
    var runId = ++state.runId;
    state.cancelled = false;
    state.partial = false;
    state.rows = [];
    clear(els.progress);
    els.results.hidden = true;
    els.statusCard.hidden = false;
    els.statusCard.classList.remove("is-error", "is-unavailable");
    els.statusHeading.textContent =
      "Scanning " + tickers.length + " holding" +
      (tickers.length === 1 ? "" : "s") + "…";
    els.statusTag.textContent = "Fetching";
    els.status.textContent =
      "Tickers run one at a time with a pause between them. " +
      "Cached holdings return quickly.";
    tickers.forEach(function (t) { progressItem(t, "queued"); });
    setBusy(true);
    var chain = Promise.resolve();
    tickers.forEach(function (ticker, i) {
      chain = chain.then(function () {
        if (runId !== state.runId) return null;
        if (state.cancelled) {
          state.partial = true;
          progressItem(ticker, "skipped — run cancelled", "is-bad");
          return null;
        }
        progressItem(ticker, "scanning…");
        els.status.textContent = "Scanning " + ticker + " (" +
          (i + 1) + " of " + tickers.length + ")…";
        return fetchTicker(ticker).then(function (row) {
          if (runId !== state.runId) return null;
          state.rows.push(row);
          progressItem(ticker,
            row.status === "ok"
              ? "done · " + rowValues(row).flag_count + " flags"
              : row.status,
            row.status === "ok" ? "is-ok" : "is-bad");
          renderResults(false);
          return sleep(PAUSE_MS);
        });
      });
    });
    return chain.then(function () {
      if (runId !== state.runId) return;
      setBusy(false);
      var ok = state.rows.filter(function (r) {
        return r.status === "ok";
      }).length;
      els.statusHeading.textContent = state.partial
        ? "Board partial — run cancelled"
        : "Board complete";
      els.statusTag.textContent = state.partial ? "Partial" : "Done";
      els.status.textContent = ok + " of " + tickers.length +
        " holdings scanned OK" +
        (state.partial
          ? "; rows already scanned are kept and labelled partial."
          : ".");
      renderResults(Boolean(focus));
    });
  }

  function updateUrl(tickers, replace) {
    var url = new URL(window.location.href);
    url.searchParams.set("tickers", tickers.join(","));
    if (replace) window.history.replaceState({}, "", url);
    else window.history.pushState({}, "", url);
  }

  function startFromInput(focus, replace) {
    var tickers = parseTickers(els.tickers.value);
    if (!tickers.length) {
      els.statusCard.hidden = false;
      els.statusHeading.textContent = "No valid tickers";
      els.statusTag.textContent = "Error";
      els.status.textContent =
        "Enter at least one ticker symbol — letters, numbers, " +
        "dots, and hyphens, separated by spaces or commas.";
      return;
    }
    els.tickers.value = tickers.join(" ");
    updateUrl(tickers, replace);
    runBoard(tickers, focus);
  }

  function csvCell(value) {
    var text = value === null || value === undefined
      ? "" : String(value);
    if (/^[=+\-@]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function downloadCsv() {
    if (!state.rows.length) return;
    var header = COLUMNS.map(function (c) { return c.key; })
      .concat(["status", "company_name"]);
    var lines = [header.map(csvCell).join(",")];
    state.rows.forEach(function (row) {
      var v = rowValues(row);
      var out = COLUMNS.map(function (c) {
        return v[c.key] === null ? "" : v[c.key];
      });
      out.push(row.status,
        (row.data && row.data.company_name) || "");
      lines.push(out.map(csvCell).join(","));
    });
    var blob = new Blob(["\ufeff" + lines.join("\r\n")],
      { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = "portfolio-board.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function summaryText() {
    if (!state.rows.length) return "";
    var lines = ["Portfolio Earnings Command Center" +
      (state.partial ? " (partial run)" : "")];
    state.rows.forEach(function (row) {
      var v = rowValues(row);
      lines.push(row.ticker + " · " + row.status +
        " · revenue " + formatMoney(v.revenue) +
        " · FCF " + formatMoney(v.free_cash_flow) +
        " · cash conv " + formatMult(v.cash_conversion) +
        " · FCF margin " + formatPct(v.fcf_margin) +
        " · flags " + (v.flag_count === null ? "—" : v.flag_count));
    });
    lines.push("Source: SEC EDGAR XBRL via Earnings Quality, " +
      "https://earningsbrief.pages.dev/portfolio?tickers=" +
      state.rows.map(function (r) { return r.ticker; }).join(","));
    lines.push("Educational demo, not investment advice.");
    return lines.join("\n");
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    startFromInput(true, false);
  });
  els.cancel.addEventListener("click", function () {
    state.cancelled = true;
    els.status.textContent =
      "Cancelling after the current ticker…";
  });
  els.watchlist.addEventListener("click", function () {
    var list = [];
    try {
      var parsed = JSON.parse(
        localStorage.getItem("el:watchlist") || "[]");
      if (Array.isArray(parsed)) list = parsed;
    } catch (e) { list = []; }
    var tickers = parseTickers(list.join(" "));
    if (!tickers.length) {
      els.statusCard.hidden = false;
      els.statusHeading.textContent = "Watchlist is empty";
      els.statusTag.textContent = "Empty";
      els.status.textContent =
        "No watchlist tickers are saved in this browser yet. " +
        "Star a company in a briefing or on the Watchlist page, " +
        "then load it here.";
      return;
    }
    els.tickers.value = tickers.join(" ");
    startFromInput(true, false);
  });
  els.filterAll.addEventListener("click", function () {
    state.flaggedOnly = false;
    els.filterAll.classList.add("is-on");
    els.filterAll.setAttribute("aria-pressed", "true");
    els.filterFlagged.classList.remove("is-on");
    els.filterFlagged.setAttribute("aria-pressed", "false");
    renderBoard();
  });
  els.filterFlagged.addEventListener("click", function () {
    state.flaggedOnly = true;
    els.filterFlagged.classList.add("is-on");
    els.filterFlagged.setAttribute("aria-pressed", "true");
    els.filterAll.classList.remove("is-on");
    els.filterAll.setAttribute("aria-pressed", "false");
    renderBoard();
  });
  els.provToggle.addEventListener("click", function () {
    var expand = els.provToggle.getAttribute("aria-pressed") !== "true";
    els.provToggle.setAttribute("aria-pressed", String(expand));
    els.provToggle.textContent = expand
      ? "Collapse all flags" : "Expand all flags";
    els.tableBody.querySelectorAll(".pf-prov-row")
      .forEach(function (row) { row.hidden = !expand; });
  });
  els.csv.addEventListener("click", downloadCsv);
  els.copySummary.addEventListener("click", function () {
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
    } else { done(false); }
  });
  els.print.addEventListener("click", function () {
    window.print();
  });
  window.addEventListener("popstate", function () {
    var params = new URLSearchParams(window.location.search);
    var tickers = parseTickers(params.get("tickers") || "");
    if (tickers.length) {
      els.tickers.value = tickers.join(" ");
      runBoard(tickers, false);
    }
  });

  var initial = new URLSearchParams(window.location.search);
  var initialTickers = parseTickers(initial.get("tickers") || "");
  if (initialTickers.length) {
    els.tickers.value = initialTickers.join(" ");
    runBoard(initialTickers, false);
  } else {
    startFromInput(false, true);
  }
})();

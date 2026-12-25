// Insider & Filing Radar — SEC Form 4 open-market activity + filing radar.
//
// Payload strings are untrusted filing text. This file therefore never
// assigns payload content through innerHTML: every name, title, label,
// and accession is inserted with textContent or DOM text nodes.
// Source links are accepted only when they parse as http/https URLs.
// Headline totals count only open-market buys (code P) and sells
// (code S) as classified by the backend; this UI adds no verdict.
(function () {
  "use strict";

  var API_BASE = "https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
  var TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var PAGE_SIZE = 25;

  var CATEGORY_LABELS = {
    open_market_buy: "Open-market buy",
    open_market_sell: "Open-market sell",
    grant_award: "Grant / award",
    option_exercise: "Option exercise",
    tax_withholding: "Tax withholding",
    gift: "Gift",
    other: "Other"
  };

  var els = {
    form: document.getElementById("ir-form"),
    ticker: document.getElementById("ir-ticker"),
    submit: document.getElementById("ir-submit"),
    statusCard: document.getElementById("ir-status-card"),
    statusHeading: document.getElementById("ir-status-heading"),
    statusTag: document.getElementById("ir-status-tag"),
    status: document.getElementById("ir-status"),
    loading: document.getElementById("ir-loading"),
    statusActions: document.getElementById("ir-status-actions"),
    retry: document.getElementById("ir-retry"),
    results: document.getElementById("ir-results"),
    companyEyebrow: document.getElementById("ir-company-eyebrow"),
    resultsHeading: document.getElementById("ir-results-heading"),
    generated: document.getElementById("ir-generated"),
    briefingLink: document.getElementById("ir-briefing-link"),
    print: document.getElementById("ir-print"),
    banner: document.getElementById("ir-insider-banner"),
    kpiGrid: document.getElementById("ir-kpi-grid"),
    windowLine: document.getElementById("ir-window-line"),
    monthlyChart: document.getElementById("ir-monthly-chart"),
    monthlyTbody: document.getElementById("ir-monthly-tbody"),
    clusterList: document.getElementById("ir-cluster-list"),
    leaderboardCount: document.getElementById("ir-leaderboard-count"),
    insiderTbody: document.getElementById("ir-insider-tbody"),
    insiderEmpty: document.getElementById("ir-insider-empty"),
    txSearch: document.getElementById("ir-tx-search"),
    txCount: document.getElementById("ir-tx-count"),
    txTbody: document.getElementById("ir-tx-tbody"),
    txEmpty: document.getElementById("ir-tx-empty"),
    txMore: document.getElementById("ir-tx-more"),
    radarFilters: document.getElementById("ir-radar-filters"),
    radarCount: document.getElementById("ir-radar-count"),
    radarList: document.getElementById("ir-radar-list"),
    radarEmpty: document.getElementById("ir-radar-empty"),
    limitations: document.getElementById("ir-limitations"),
    sourceLine: document.getElementById("ir-source-line")
  };

  var state = {
    ticker: "MSFT",
    data: null,
    leaderboardSort: "net",
    txFilter: "all",
    txQuery: "",
    txVisible: PAGE_SIZE,
    radarFilter: "all",
    requestId: 0,
    abortController: null
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

  function num(value) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function isNum(value) {
    return value !== null && value !== undefined && value !== "" &&
      Number.isFinite(Number(value));
  }

  function formatInt(value) {
    return new Intl.NumberFormat("en-CA", { maximumFractionDigits: 0 })
      .format(num(value));
  }

  function formatShares(value) {
    if (!isNum(value)) return "—";
    return new Intl.NumberFormat("en-CA", { maximumFractionDigits: 4 })
      .format(Number(value));
  }

  // Compact money for display ($1.23M / $456K); full value goes in title.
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
    if (!isNum(value)) return "Not stated in the filing";
    return new Intl.NumberFormat("en-CA", {
      style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2, maximumFractionDigits: 2
    }).format(Number(value));
  }

  function formatMoneySigned(value) {
    if (!isNum(value)) return "—";
    var amount = Number(value);
    if (amount === 0) return formatMoneyCompact(0);
    return (amount > 0 ? "+" : "−") + formatMoneyCompact(Math.abs(amount));
  }

  function formatPrice(value) {
    if (!isNum(value)) return "—";
    return new Intl.NumberFormat("en-CA", {
      style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2, maximumFractionDigits: 4
    }).format(Number(value));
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

  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function monthLabel(month) {
    var match = /^(\d{4})-(\d{2})$/.exec(String(month || ""));
    if (!match) return String(month || "—");
    var name = MONTH_NAMES[Number(match[2]) - 1] || match[2];
    return name + " " + match[1];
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
    var link = el("a", "ir-src-link", label);
    link.href = safe;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function roleText(person) {
    var parts = [];
    if (person.officer_title) parts.push(String(person.officer_title));
    var roles = Array.isArray(person.roles) ? person.roles : [];
    roles.forEach(function (role) {
      var text = String(role || "").trim();
      if (text && parts.indexOf(text) === -1) parts.push(text);
    });
    if (!parts.length) {
      if (person.is_director) parts.push("Director");
      if (person.is_officer) parts.push("Officer");
      if (person.is_ten_percent_owner) parts.push("10% owner");
    }
    return parts.join(" · ");
  }

  function normalizeTicker(value) {
    return String(value || "").trim().toUpperCase();
  }

  function setBusy(isBusy) {
    els.submit.disabled = isBusy;
    els.submit.textContent = isBusy ? "Scanning filings…" : "Run radar";
    els.loading.hidden = !isBusy;
    els.statusCard.setAttribute("aria-busy", String(isBusy));
  }

  function showStatus(kind, heading, message, tagText, showActions) {
    els.statusCard.hidden = false;
    els.statusCard.classList.remove("is-error", "is-unavailable");
    if (kind === "error") els.statusCard.classList.add("is-error");
    if (kind === "unavailable") els.statusCard.classList.add("is-unavailable");
    els.statusHeading.textContent = heading;
    els.status.textContent = message;
    els.statusTag.textContent = tagText;
    els.statusActions.hidden = !showActions;
  }

  function updateUrl(ticker, replace) {
    var url = new URL(window.location.href);
    url.searchParams.set("ticker", ticker);
    if (replace) window.history.replaceState({}, "", url);
    else window.history.pushState({}, "", url);
  }

  function kpiCard(value, label, sub, className, title) {
    var card = el("div", "ir-kpi" + (className ? " " + className : ""));
    var strong = el("strong", "", value);
    if (title) strong.title = title;
    card.appendChild(strong);
    card.appendChild(el("span", "ir-kpi-label", label));
    if (sub) card.appendChild(el("span", "ir-kpi-sub", sub));
    return card;
  }

  function sideSub(side) {
    side = side || {};
    return formatInt(side.transactions) + " trades · " +
      formatShares(side.shares) + " shares · " +
      formatInt(side.insiders) + (num(side.insiders) === 1 ? " insider" : " insiders");
  }

  function renderKpis(data) {
    clear(els.kpiGrid);
    var summary = data.summary || {};
    var buys = summary.open_market_buys || {};
    var sells = summary.open_market_sells || {};
    var net = summary.net_open_market_value;
    var ratio = summary.buy_sell_value_ratio;

    els.kpiGrid.appendChild(kpiCard(
      formatMoneyCompact(buys.value),
      "Open-market buys (P)",
      sideSub(buys),
      "is-buy",
      formatMoneyFull(buys.value)));
    els.kpiGrid.appendChild(kpiCard(
      formatMoneyCompact(sells.value),
      "Open-market sells (S)",
      sideSub(sells),
      "is-sell",
      formatMoneyFull(sells.value)));
    els.kpiGrid.appendChild(kpiCard(
      formatMoneySigned(net),
      "Net open-market value",
      "Buys minus sells. A balance of reported trades, not a signal by itself.",
      isNum(net) && Number(net) > 0 ? "is-net-pos"
        : isNum(net) && Number(net) < 0 ? "is-net-neg" : "",
      formatMoneyFull(net)));
    els.kpiGrid.appendChild(kpiCard(
      isNum(ratio) ? Number(ratio).toFixed(2) + "×" : "—",
      "Buy / sell value ratio",
      isNum(ratio)
        ? "Dollars bought in the open market per dollar sold."
        : num(sells.value) === 0
          ? "No open-market sells in the window, so the ratio is undefined."
          : "Ratio unavailable for this window.",
      "",
      isNum(ratio) ? "Buy value ÷ sell value = " + Number(ratio).toFixed(4) : ""));
    els.kpiGrid.appendChild(kpiCard(
      formatInt(summary.distinct_insiders),
      "Distinct insiders",
      summary.latest_transaction_date
        ? "Latest transaction " + summary.latest_transaction_date + "."
        : "No insider transactions in the window.",
      "",
      ""));
    els.kpiGrid.appendChild(kpiCard(
      formatInt(summary.planned_10b5_1_transactions),
      "Planned 10b5-1 trades",
      "Transactions flagged as pre-scheduled Rule 10b5-1 plan trades. " +
        formatInt(summary.other_code_transactions) +
        " other-code transactions (grants, exercises, withholding, gifts) are excluded from the totals above.",
      "",
      ""));
  }

  function renderWindowLine(data) {
    var win = data.window || {};
    var parts = [];
    if (win.from && win.to) {
      parts.push("Window: " + win.from + " to " + win.to +
        (win.days ? " (" + formatInt(win.days) + " days)" : "") + ".");
    }
    if (isNum(win.form4_filings_scanned)) {
      parts.push("Form 4 filings scanned: " + formatInt(win.form4_filings_scanned) +
        "; parsed: " + formatInt(win.form4_filings_parsed) +
        "; parse failures: " + formatInt(win.form4_parse_failures) + ".");
    }
    if (win.parsed_from && win.parsed_to) {
      parts.push("Parsed filings were filed " + win.parsed_from +
        " to " + win.parsed_to + ".");
    }
    if (win.truncated) {
      parts.push("Coverage was capped" +
        (isNum(win.cap) ? " at the newest " + formatInt(win.cap) + " Form 4 filings" : "") +
        (isNum(win.form4_filings_in_window)
          ? " of " + formatInt(win.form4_filings_in_window) + " in the window" : "") +
        ", so older filings in the window are missing — totals cover the parsed set only.");
    }
    els.windowLine.textContent = parts.join(" ");
  }

  function renderMonthly(data) {
    clear(els.monthlyChart);
    clear(els.monthlyTbody);
    var monthly = Array.isArray(data.monthly) ? data.monthly : [];
    var max = 0;
    monthly.forEach(function (row) {
      max = Math.max(max, num(row.buy_value), num(row.sell_value));
    });

    if (!monthly.length) {
      els.monthlyChart.appendChild(el("p", "ir-card-sub",
        "No monthly breakdown was returned for this window."));
      els.monthlyChart.setAttribute("aria-label",
        "No monthly open-market buy or sell data in this window.");
      return;
    }

    var ariaParts = [];
    monthly.forEach(function (row) {
      var label = monthLabel(row.month);
      var buy = num(row.buy_value);
      var sell = num(row.sell_value);
      ariaParts.push(label + ": buys " + formatMoneyCompact(buy) +
        ", sells " + formatMoneyCompact(sell));

      var rowEl = el("div", "ir-month-row");
      rowEl.appendChild(el("span", "ir-month-label", label));

      var track = el("div", "ir-month-track");
      track.setAttribute("aria-hidden", "true");
      if (sell > 0 && max > 0) {
        var sellBar = el("span", "ir-month-bar is-sell");
        sellBar.style.width = Math.max(0.6, 50 * sell / max) + "%";
        sellBar.title = label + " sells: " + formatMoneyFull(sell);
        track.appendChild(sellBar);
      }
      if (buy > 0 && max > 0) {
        var buyBar = el("span", "ir-month-bar is-buy");
        buyBar.style.width = Math.max(0.6, 50 * buy / max) + "%";
        buyBar.title = label + " buys: " + formatMoneyFull(buy);
        track.appendChild(buyBar);
      }
      rowEl.appendChild(track);

      var values = el("span", "ir-month-values");
      var sellB = el("b", "is-sell", formatMoneyCompact(sell));
      sellB.title = "Sells: " + formatMoneyFull(sell);
      var buyB = el("b", "is-buy", formatMoneyCompact(buy));
      buyB.title = "Buys: " + formatMoneyFull(buy);
      values.appendChild(sellB);
      values.appendChild(document.createTextNode(" / "));
      values.appendChild(buyB);
      rowEl.appendChild(values);
      els.monthlyChart.appendChild(rowEl);

      var tr = el("tr");
      tr.appendChild(el("td", "", label + " (" + String(row.month || "") + ")"));
      var buyTd = el("td", "ir-num", formatMoneyCompact(buy));
      buyTd.title = formatMoneyFull(buy);
      tr.appendChild(buyTd);
      tr.appendChild(el("td", "ir-num", formatInt(row.buy_transactions)));
      var sellTd = el("td", "ir-num", formatMoneyCompact(sell));
      sellTd.title = formatMoneyFull(sell);
      tr.appendChild(sellTd);
      tr.appendChild(el("td", "ir-num", formatInt(row.sell_transactions)));
      els.monthlyTbody.appendChild(tr);
    });

    els.monthlyChart.setAttribute("aria-label",
      "Diverging monthly chart of open-market insider value. " +
      ariaParts.join(". ") + ".");
  }

  function renderClusters(data) {
    clear(els.clusterList);
    var clusters = (data.summary && Array.isArray(data.summary.cluster_windows))
      ? data.summary.cluster_windows : [];
    if (!clusters.length) {
      var empty = el("div", "ir-empty");
      empty.appendChild(el("strong", "", "No cluster windows found"));
      empty.appendChild(document.createTextNode(
        "No 30-day window in this period had three or more distinct insiders " +
        "trading the same direction in the open market. Individual trades are " +
        "still listed in the tables below."));
      els.clusterList.appendChild(empty);
      return;
    }
    clusters.forEach(function (cluster) {
      var direction = cluster.direction === "buy" ? "buy" : "sell";
      var card = el("article", "ir-cluster is-" + direction);
      var head = el("div", "ir-cluster-head");
      var names = Array.isArray(cluster.insiders) ? cluster.insiders : [];
      head.appendChild(el("strong", "",
        names.length + " insiders " +
        (direction === "buy" ? "buying" : "selling") + " in the open market"));
      head.appendChild(el("span", "ir-cluster-meta",
        String(cluster.start || "") + " to " + String(cluster.end || "") +
        " · " + formatInt(cluster.transactions) + " trades · " +
        formatMoneyCompact(cluster.value) + " total value"));
      card.appendChild(head);
      var namesP = el("p", "ir-cluster-names");
      namesP.appendChild(document.createTextNode("Insiders: "));
      names.forEach(function (name, index) {
        if (index) namesP.appendChild(document.createTextNode(", "));
        namesP.appendChild(el("b", "", name));
      });
      namesP.appendChild(document.createTextNode(
        ". Check each trade's 10b5-1 flag and role below before reading anything into the overlap."));
      card.appendChild(namesP);
      els.clusterList.appendChild(card);
    });
  }

  function sortedInsiders() {
    var insiders = state.data && Array.isArray(state.data.insiders)
      ? state.data.insiders.slice() : [];
    var sort = state.leaderboardSort;
    insiders.sort(function (a, b) {
      if (sort === "buy") return num(b.buy_value) - num(a.buy_value);
      if (sort === "sell") return num(b.sell_value) - num(a.sell_value);
      if (sort === "last") {
        return String(b.last_date || "").localeCompare(String(a.last_date || ""));
      }
      return Math.abs(num(b.net_value)) - Math.abs(num(a.net_value));
    });
    return insiders;
  }

  function moneyCell(value, className) {
    var td = el("td", "ir-num" + (className ? " " + className : ""),
      formatMoneyCompact(value));
    td.title = formatMoneyFull(value);
    return td;
  }

  function renderLeaderboard() {
    document.querySelectorAll(".ir-sort-btn").forEach(function (button) {
      var on = button.getAttribute("data-sort") === state.leaderboardSort;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", String(on));
    });
    clear(els.insiderTbody);
    var insiders = sortedInsiders();
    var sortNote = {
      net: "absolute net value, largest first",
      buy: "buy value, largest first",
      sell: "sell value, largest first",
      last: "most recent trade first"
    }[state.leaderboardSort];
    els.leaderboardCount.textContent = insiders.length
      ? insiders.length + (insiders.length === 1 ? " insider" : " insiders") +
        " with open-market trades, sorted by " + sortNote + "."
      : "";

    if (!insiders.length) {
      clear(els.insiderEmpty);
      els.insiderEmpty.appendChild(el("strong", "", "No open-market insider trades"));
      els.insiderEmpty.appendChild(document.createTextNode(
        "No insider bought or sold in the open market (codes P and S) in this " +
        "window. Grants, exercises, or withholding may still appear in the " +
        "transaction table below."));
      els.insiderEmpty.hidden = false;
      return;
    }
    els.insiderEmpty.hidden = true;

    insiders.forEach(function (person) {
      var tr = el("tr");
      var nameTd = el("td");
      nameTd.appendChild(el("span", "ir-cell-name", person.name || "Unnamed insider"));
      tr.appendChild(nameTd);
      tr.appendChild(el("td", "", roleText(person) || "—"));
      tr.appendChild(moneyCell(person.buy_value,
        num(person.buy_value) > 0 ? "ir-val-buy" : ""));
      tr.appendChild(moneyCell(person.sell_value,
        num(person.sell_value) > 0 ? "ir-val-sell" : ""));
      var netTd = el("td", "ir-num" +
        (num(person.net_value) > 0 ? " ir-val-buy"
          : num(person.net_value) < 0 ? " ir-val-sell" : ""),
        formatMoneySigned(person.net_value));
      netTd.title = formatMoneyFull(person.net_value) +
        " (buy " + formatShares(person.buy_shares) + " shares, sell " +
        formatShares(person.sell_shares) + " shares)";
      tr.appendChild(netTd);
      tr.appendChild(el("td", "ir-num", formatInt(person.transactions)));
      tr.appendChild(el("td", "ir-cell-date", person.last_date || "—"));
      els.insiderTbody.appendChild(tr);
    });
  }

  function txMatchesFilter(tx) {
    if (state.txFilter === "all") return true;
    if (state.txFilter === "other") {
      return tx.category === "other" || tx.category === "gift";
    }
    return tx.category === state.txFilter;
  }

  function filteredTransactions() {
    var txs = state.data && Array.isArray(state.data.transactions)
      ? state.data.transactions : [];
    var query = state.txQuery.toLowerCase();
    return txs.filter(function (tx) {
      if (!txMatchesFilter(tx)) return false;
      if (!query) return true;
      return String(tx.insider || "").toLowerCase().indexOf(query) !== -1;
    });
  }

  function updateTxFilterCounts() {
    var txs = state.data && Array.isArray(state.data.transactions)
      ? state.data.transactions : [];
    var labels = {
      all: "All",
      open_market_buy: "Open-market buys",
      open_market_sell: "Open-market sells",
      grant_award: "Grants & awards",
      option_exercise: "Exercises",
      tax_withholding: "Tax withholding",
      other: "Other"
    };
    document.querySelectorAll(".ir-tx-filter").forEach(function (button) {
      var filter = button.getAttribute("data-filter");
      var count = txs.filter(function (tx) {
        if (filter === "all") return true;
        if (filter === "other") return tx.category === "other" || tx.category === "gift";
        return tx.category === filter;
      }).length;
      button.textContent = (labels[filter] || filter) + " (" + count + ")";
      var on = state.txFilter === filter;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", String(on));
    });
  }

  function txRow(tx) {
    var tr = el("tr");

    var dateTd = el("td", "ir-cell-date", tx.date || "—");
    if (tx.filed_date && tx.filed_date !== tx.date) {
      dateTd.appendChild(el("span", "ir-cell-sub", "filed " + tx.filed_date));
    }
    tr.appendChild(dateTd);

    var whoTd = el("td");
    whoTd.appendChild(el("span", "ir-cell-name", tx.insider || "Unnamed insider"));
    var role = roleText(tx);
    if (role) whoTd.appendChild(el("span", "ir-cell-sub", role));
    if (tx.security) {
      whoTd.appendChild(el("span", "ir-cell-sub", String(tx.security)));
    }
    if (tx.plan_10b5_1 === true) {
      whoTd.appendChild(el("span", "ir-plan-badge", "10b5-1 planned"));
    }
    tr.appendChild(whoTd);

    var codeTd = el("td");
    var chipClass = tx.category === "open_market_buy" ? "ir-code-chip is-buy"
      : tx.category === "open_market_sell" ? "ir-code-chip is-sell"
      : "ir-code-chip";
    codeTd.appendChild(el("span", chipClass, tx.code || "?"));
    codeTd.appendChild(el("span", "ir-code-label",
      tx.code_label || CATEGORY_LABELS[tx.category] || "Other transaction"));
    tr.appendChild(codeTd);

    var sharesTd = el("td", "ir-num", formatShares(tx.shares));
    if (tx.acquired_disposed) {
      sharesTd.appendChild(el("span", "ir-cell-sub",
        tx.acquired_disposed === "A" ? "acquired"
          : tx.acquired_disposed === "D" ? "disposed"
          : String(tx.acquired_disposed)));
    }
    tr.appendChild(sharesTd);

    tr.appendChild(el("td", "ir-num", formatPrice(tx.price)));

    var valueTd = el("td", "ir-num" +
      (tx.category === "open_market_buy" && isNum(tx.value) ? " ir-val-buy"
        : tx.category === "open_market_sell" && isNum(tx.value) ? " ir-val-sell" : ""),
      isNum(tx.value) ? formatMoneyCompact(tx.value) : "—");
    valueTd.title = isNum(tx.value)
      ? formatMoneyFull(tx.value)
      : "No value stated (price not reported for this transaction)";
    tr.appendChild(valueTd);

    var ownedTd = el("td", "ir-num",
      isNum(tx.shares_owned_after) ? formatShares(tx.shares_owned_after) : "—");
    if (tx.direct_or_indirect) {
      ownedTd.appendChild(el("span", "ir-cell-sub",
        tx.direct_or_indirect === "D" ? "direct"
          : tx.direct_or_indirect === "I" ? "indirect"
          : String(tx.direct_or_indirect)));
    }
    tr.appendChild(ownedTd);

    var srcTd = el("td");
    var links = el("span", "ir-src-links");
    var filing = sourceLink(tx.url, "SEC filing ↗");
    var xml = sourceLink(tx.xml_url, "Form 4 XML ↗");
    if (filing) links.appendChild(filing);
    if (xml) links.appendChild(xml);
    if (!filing && !xml) links.appendChild(el("span", "ir-cell-sub", "Link unavailable"));
    if (tx.accession) {
      links.appendChild(el("span", "ir-cell-sub", String(tx.accession)));
    }
    srcTd.appendChild(links);
    tr.appendChild(srcTd);

    return tr;
  }

  function renderTransactions() {
    updateTxFilterCounts();
    var filtered = filteredTransactions();
    var shown = filtered.slice(0, state.txVisible);
    clear(els.txTbody);
    shown.forEach(function (tx) { els.txTbody.appendChild(txRow(tx)); });

    var total = state.data && Array.isArray(state.data.transactions)
      ? state.data.transactions.length : 0;
    els.txCount.textContent = total
      ? "Showing " + shown.length + " of " + filtered.length +
        " matching transactions (" + total + " reported in the window)."
      : "No Form 4 transactions were returned for this window.";

    if (!filtered.length) {
      clear(els.txEmpty);
      els.txEmpty.appendChild(el("strong", "", "No matching transactions"));
      els.txEmpty.appendChild(document.createTextNode(total
        ? "Try a different category filter or clear the insider search."
        : "No insider transactions were parsed from Form 4 filings in this window. " +
          "The Filing Radar below still covers the company's other material filings."));
      els.txEmpty.hidden = false;
    } else {
      els.txEmpty.hidden = true;
    }

    els.txMore.hidden = state.txVisible >= filtered.length;
    if (!els.txMore.hidden) {
      els.txMore.textContent = "Show more transactions (" +
        (filtered.length - shown.length) + " remaining)";
    }
  }

  function radarCategories() {
    var seen = [];
    var radar = state.data && Array.isArray(state.data.radar) ? state.data.radar : [];
    radar.forEach(function (item) {
      var category = String(item.category || "Other filings");
      if (seen.indexOf(category) === -1) seen.push(category);
    });
    return seen;
  }

  function renderRadarFilters() {
    clear(els.radarFilters);
    var radar = state.data && Array.isArray(state.data.radar) ? state.data.radar : [];
    var categories = ["all"].concat(radarCategories());
    if (categories.indexOf(state.radarFilter) === -1) state.radarFilter = "all";
    categories.forEach(function (category) {
      var count = category === "all" ? radar.length
        : radar.filter(function (item) {
            return String(item.category || "Other filings") === category;
          }).length;
      var button = el("button", "ir-chip-btn",
        (category === "all" ? "All filings" : category) + " (" + count + ")");
      button.type = "button";
      var on = state.radarFilter === category;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", String(on));
      button.addEventListener("click", function () {
        state.radarFilter = category;
        renderRadar();
      });
      els.radarFilters.appendChild(button);
    });
  }

  function renderRadar() {
    renderRadarFilters();
    clear(els.radarList);
    var radar = state.data && Array.isArray(state.data.radar) ? state.data.radar : [];
    var filtered = radar.filter(function (item) {
      return state.radarFilter === "all" ||
        String(item.category || "Other filings") === state.radarFilter;
    });

    els.radarCount.textContent = radar.length
      ? "Showing " + filtered.length + " of " + radar.length +
        " material filings from the SEC submissions feed, newest first."
      : "";

    if (!filtered.length) {
      clear(els.radarEmpty);
      els.radarEmpty.appendChild(el("strong", "",
        radar.length ? "No filings in this category" : "No material filings returned"));
      els.radarEmpty.appendChild(document.createTextNode(radar.length
        ? "Choose “All filings” to see the full radar timeline."
        : "The submissions feed returned no material filings to show for this " +
          "company. That is a coverage gap, not proof that nothing was filed — " +
          "check the SEC submissions source linked in Method & limitations."));
      els.radarEmpty.hidden = false;
      return;
    }
    els.radarEmpty.hidden = true;

    filtered.forEach(function (item) {
      var li = el("li", "ir-radar-item");
      var head = el("div", "ir-radar-head");
      head.appendChild(el("span", "ir-form-badge", item.form || "SEC filing"));
      head.appendChild(el("span", "ir-radar-label",
        item.label || item.category || "SEC filing"));
      var metaParts = [];
      if (item.category && item.category !== item.label) metaParts.push(String(item.category));
      if (item.filed_date) metaParts.push("filed " + item.filed_date);
      if (item.report_date && item.report_date !== item.filed_date) {
        metaParts.push("report period " + item.report_date);
      }
      if (metaParts.length) {
        head.appendChild(el("span", "ir-radar-meta", metaParts.join(" · ")));
      }
      li.appendChild(head);

      var items = Array.isArray(item.items) ? item.items : [];
      if (items.length) {
        var chips = el("div", "ir-radar-items");
        items.forEach(function (entry) {
          var chip = el("span", "ir-item-chip");
          if (entry && entry.code) {
            chip.appendChild(el("b", "", "Item " + entry.code));
            if (entry.label) {
              chip.appendChild(document.createTextNode(" — " + entry.label));
            }
          } else if (entry && entry.label) {
            chip.appendChild(document.createTextNode(String(entry.label)));
          }
          if (chip.childNodes.length) chips.appendChild(chip);
        });
        if (chips.childNodes.length) li.appendChild(chips);
      }

      var linksP = el("p", "ir-radar-links");
      var link = sourceLink(item.url, "Open SEC filing ↗");
      if (link) {
        linksP.appendChild(link);
      } else {
        linksP.appendChild(document.createTextNode("SEC link unavailable. "));
      }
      var detailParts = [];
      if (item.primary_document) detailParts.push(String(item.primary_document));
      if (item.accession) detailParts.push("accession " + item.accession);
      if (detailParts.length) {
        linksP.appendChild(document.createTextNode("  "));
        linksP.appendChild(el("span", "ir-mono", detailParts.join(" · ")));
      }
      li.appendChild(linksP);
      els.radarList.appendChild(li);
    });
  }

  function renderLimitations(data) {
    clear(els.limitations);
    var limitations = Array.isArray(data.limitations) ? data.limitations : [];
    if (!limitations.length) {
      limitations = [
        "Totals cover Form 4 filings parsed from the SEC submissions feed for " +
        "the stated window; late, amended, or paper filings may not be included."
      ];
    }
    limitations.forEach(function (text) {
      els.limitations.appendChild(el("li", "", text));
    });

    clear(els.sourceLine);
    var source = data.source || {};
    var submissionsUrl = safeHttpUrl(source.submissions_url);
    if (source.description) {
      els.sourceLine.appendChild(document.createTextNode(
        String(source.description) + " "));
    }
    if (submissionsUrl) {
      els.sourceLine.appendChild(document.createTextNode("Source feed: "));
      var link = el("a", "", "SEC submissions metadata");
      link.href = submissionsUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      els.sourceLine.appendChild(link);
      els.sourceLine.appendChild(document.createTextNode("."));
    }
  }

  function renderResults(data, focusResults) {
    state.data = data;
    state.leaderboardSort = "net";
    state.txFilter = "all";
    state.txQuery = "";
    state.txVisible = PAGE_SIZE;
    state.radarFilter = "all";
    els.txSearch.value = "";

    els.statusCard.hidden = true;
    els.results.hidden = false;
    var ticker = data.ticker || state.ticker;
    els.companyEyebrow.textContent = ticker + " · Form 4 + filing radar" +
      (data.cik ? " · CIK " + data.cik : "");
    els.resultsHeading.textContent =
      "Insider activity at " + (data.company_name || ticker);
    var generated = formatDateTime(data.generated_at);
    els.generated.textContent = [
      generated ? "Scanned " + generated : "",
      data.cache_hit ? "served from Insider Radar cache" : "fresh SEC scan",
      "open-market codes P and S only in headline totals — no verdict, no advice"
    ].filter(Boolean).join(" · ");
    els.briefingLink.href = "./?ticker=" + encodeURIComponent(ticker);

    if (data.insider_message) {
      clear(els.banner);
      els.banner.appendChild(el("strong", "",
        data.insider_status === "no_form4_in_recent_feed"
          ? "No Form 4 filings in the recent SEC feed"
          : "No insider transactions in this window"));
      els.banner.appendChild(document.createTextNode(String(data.insider_message) +
        " The Filing Radar below still shows the company's other material filings."));
      els.banner.hidden = false;
    } else {
      els.banner.hidden = true;
      clear(els.banner);
    }

    renderKpis(data);
    renderWindowLine(data);
    renderMonthly(data);
    renderClusters(data);
    renderLeaderboard();
    renderTransactions();
    renderRadar();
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
      "Insider Radar unavailable for " + company,
      reason.message ||
        "Insider and filing data is not available for this ticker. " +
        "It may not file Form 4 reports with the SEC, or the company could " +
        "not be matched in EDGAR.",
      "Unavailable",
      true
    );
    var submissionsUrl = data.source && safeHttpUrl(data.source.submissions_url);
    if (submissionsUrl) {
      els.status.appendChild(document.createTextNode(" "));
      var link = el("a", "", "Check the SEC submissions feed ↗");
      link.href = submissionsUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      els.status.appendChild(link);
    }
    if (focusStatus) els.statusHeading.focus({ preventScroll: false });
  }

  function renderError(message, focusStatus) {
    state.data = null;
    els.results.hidden = true;
    showStatus(
      "error",
      "Could not load " + state.ticker + " Insider Radar",
      message || "The radar service did not return a usable result. Retry shortly.",
      "Retry",
      true
    );
    if (focusStatus) els.statusHeading.focus({ preventScroll: false });
  }

  async function loadTicker(ticker, options) {
    options = options || {};
    var normalized = normalizeTicker(ticker);
    if (!TICKER_RE.test(normalized)) {
      state.ticker = normalized || state.ticker;
      renderError(
        "Enter a valid ticker symbol using letters, numbers, a dot, or a hyphen (for example MSFT, NVDA, AAPL, or BRK.B).",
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
    var timeoutId = null;
    if (state.abortController) {
      timeoutId = window.setTimeout(function () {
        state.abortController.abort();
      }, 120000);
    }

    setBusy(true);
    els.results.hidden = true;
    showStatus(
      "loading",
      "Loading " + normalized + " Insider Radar…",
      "Fetching the SEC submissions feed, parsing Form 4 filings from the last " +
      "365 days, and classifying every transaction by code so only open-market " +
      "buys (P) and sells (S) count toward the totals. First load can take a " +
      "few seconds; cached repeats are faster.",
      "Fetching",
      false
    );

    try {
      var response = await fetch(
        API_BASE + "/insider-radar?ticker=" + encodeURIComponent(normalized),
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
          "The radar service returned an unreadable response (HTTP " +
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
            "Insider Radar could not complete this scan. Retry shortly.",
          Boolean(options.focus)
        );
      }
    } catch (error) {
      if (requestId !== state.requestId) return;
      if (error && error.name === "AbortError") {
        renderError(
          "The SEC scan timed out after two minutes. This can happen when EDGAR is throttling the service; retry shortly.",
          Boolean(options.focus)
        );
      } else {
        renderError(
          "The browser could not reach the Insider Radar service. Check your connection and retry.",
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
  document.querySelectorAll(".ir-quick-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      loadTicker(button.getAttribute("data-ticker"), { push: true, focus: true });
    });
  });
  els.retry.addEventListener("click", function () {
    loadTicker(state.ticker, { focus: true });
  });
  els.print.addEventListener("click", function () {
    window.print();
  });
  document.querySelectorAll(".ir-sort-btn").forEach(function (button) {
    button.addEventListener("click", function () {
      state.leaderboardSort = button.getAttribute("data-sort") || "net";
      if (state.data) renderLeaderboard();
    });
  });
  document.querySelectorAll(".ir-tx-filter").forEach(function (button) {
    button.addEventListener("click", function () {
      state.txFilter = button.getAttribute("data-filter") || "all";
      state.txVisible = PAGE_SIZE;
      if (state.data) renderTransactions();
    });
  });
  els.txSearch.addEventListener("input", function () {
    state.txQuery = els.txSearch.value.trim();
    state.txVisible = PAGE_SIZE;
    if (state.data) renderTransactions();
  });
  els.txMore.addEventListener("click", function () {
    state.txVisible += PAGE_SIZE;
    renderTransactions();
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

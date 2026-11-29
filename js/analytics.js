/* Campus Vendors — analytics UI: live wait estimates, recommendation sections, merchant
   insights and the research dashboard. Every number shown comes from the API; when a model
   has too little data the page says so instead of showing placeholder figures. */
(function () {
  const S = window.Store;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const rupee = (n) => "₹" + (Math.round((n || 0) * 100) / 100).toLocaleString("en-IN");
  const fmt = (v, d = 2) => (v == null ? "—" : typeof v === "number" ? (Math.round(v * 10 ** d) / 10 ** d).toLocaleString("en-IN") : esc(v));
  const pct = (v) => (v == null ? "—" : (Math.round(v * 1000) / 10).toFixed(1) + "%");
  const clock = (ts) => new Date(ts).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  const dateLabel = (d) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  const skeleton = (n = 3) => `<div class="skel-wrap">${Array.from({ length: n }, () => '<div class="skel"></div>').join("")}</div>`;
  const errorBox = (msg, retry) => `<div class="alert">${esc(msg)} ${retry ? `<button class="linkbtn" data-retry="${retry}">Try again</button>` : ""}</div>`;

  /* ---------- live waits ---------- */
  const waits = { data: {}, at: 0, inflight: null, listeners: new Set() };
  async function refreshWaits() {
    if (waits.inflight) return waits.inflight;
    waits.inflight = S.api("GET", "/api/analytics/waits").then((d) => {
      if (!d.error && d.waits) { const changed = JSON.stringify(d.waits) !== JSON.stringify(waits.data); waits.data = d.waits; waits.at = Date.now(); if (changed) waits.listeners.forEach((f) => f()); }
    }).finally(() => { waits.inflight = null; });
    return waits.inflight;
  }
  const wait = (id) => waits.data[id] || null;
  const SOURCE = { history_median: "from recent orders", configured_service_time: "shop's usual service time", closed: "closed" };
  function waitBadge(id) {
    const w = wait(id);
    if (!w || w.closed) return "";
    const src = w.source.startsWith("ml_") ? "machine-learning estimate" : SOURCE[w.source] || w.source;
    return `<span class="wait-meta congestion-${w.congestion}" title="Estimate ${esc(src)}${w.limitedHistory ? " · limited history" : ""}">${w.congestion === "high" ? "Very busy" : w.congestion === "medium" ? "Moderate queue" : "Short queue"}${w.limitedHistory ? " · limited history" : ""}</span>`;
  }
  function waitDetail(id) {
    const w = wait(id);
    if (!w || w.closed) return "";
    const src = w.source.startsWith("ml_") ? "a trained model" : w.source === "history_median" ? `the median of ${w.samples} recent orders` : "the shop's configured service time";
    return `<p class="small muted wait-explain">Ready by about <b>${clock(w.readyAt)}</b> if you order now. ${w.effectiveQueue} ahead of you (${w.queue} in the shop queue, ${w.acceptedActive} accepted pre-orders). Estimated from ${src}${w.limitedHistory ? "; <b>limited history</b>, so treat it as rough" : ""}.</p>`;
  }

  /* ---------- tiny SVG charts ---------- */
  const COLORS = ["#16302a", "#e2672b", "#1d8a4e", "#c98700", "#6d7f79"];
  function lineChart(labels, series, { height = 200, yLabel = "" } = {}) {
    const all = series.flatMap((s) => s.values).filter((v) => v != null);
    if (!all.length || labels.length < 2) return `<p class="muted small">Not enough data to draw this chart yet.</p>`;
    const W = 640, H = height, pad = { l: 40, r: 10, t: 10, b: 28 };
    const max = Math.max(1, ...all), x = (i) => pad.l + (i * (W - pad.l - pad.r)) / (labels.length - 1), y = (v) => H - pad.b - (v / max) * (H - pad.t - pad.b);
    const ticks = [0, max / 2, max];
    const path = (vals) => vals.map((v, i) => (v == null ? null : `${x(i).toFixed(1)},${y(v).toFixed(1)}`)).filter(Boolean).join(" ");
    const step = Math.ceil(labels.length / 6);
    return `<figure class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map((s) => s.name).join(" vs "))}">
      ${ticks.map((t) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}" class="grid"/><text x="${pad.l - 6}" y="${y(t) + 4}" text-anchor="end">${fmt(t, 0)}</text>`).join("")}
      ${labels.map((l, i) => (i % step ? "" : `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(l)}</text>`)).join("")}
      ${series.map((s, k) => `<polyline points="${path(s.values)}" fill="none" stroke="${COLORS[k]}" stroke-width="2" ${s.dashed ? 'stroke-dasharray="5 4"' : ""}/>`).join("")}
    </svg><figcaption>${series.map((s, k) => `<span><i style="background:${COLORS[k]}"></i>${esc(s.name)}</span>`).join("")}${yLabel ? `<span class="muted">${esc(yLabel)}</span>` : ""}</figcaption></figure>`;
  }
  function barChart(labels, series, { height = 180, stacked = false } = {}) {
    const totals = labels.map((_, i) => (stacked ? series.reduce((s, x) => s + (x.values[i] || 0), 0) : Math.max(...series.map((x) => x.values[i] || 0))));
    if (!labels.length || Math.max(...totals) <= 0) return `<p class="muted small">No data in this period.</p>`;
    const W = 640, H = height, pad = { l: 40, r: 10, t: 10, b: 28 }, max = Math.max(...totals);
    const bw = (W - pad.l - pad.r) / labels.length, step = Math.ceil(labels.length / 8);
    const y = (v) => (v / max) * (H - pad.t - pad.b);
    const bars = labels.map((l, i) => {
      let acc = 0;
      return series.map((s, k) => {
        const v = s.values[i] || 0, h = y(v);
        const bx = stacked ? pad.l + i * bw + 2 : pad.l + i * bw + 2 + (k * (bw - 4)) / series.length;
        const w = stacked ? bw - 4 : (bw - 4) / series.length;
        const top = H - pad.b - (stacked ? y(acc) : 0) - h;
        acc += v;
        return v ? `<rect x="${bx.toFixed(1)}" y="${top.toFixed(1)}" width="${Math.max(1, w).toFixed(1)}" height="${h.toFixed(1)}" fill="${COLORS[k]}"><title>${esc(l)} · ${esc(s.name)}: ${fmt(v)}</title></rect>` : "";
      }).join("") + (i % step ? "" : `<text x="${pad.l + i * bw + bw / 2}" y="${H - 8}" text-anchor="middle">${esc(l)}</text>`);
    }).join("");
    return `<figure class="chart"><svg viewBox="0 0 ${W} ${H}" role="img"><line x1="${pad.l}" x2="${W - pad.r}" y1="${H - pad.b}" y2="${H - pad.b}" class="grid"/><text x="${pad.l - 6}" y="${pad.t + 8}" text-anchor="end">${fmt(max, 0)}</text>${bars}</svg>
      ${series.length > 1 ? `<figcaption>${series.map((s, k) => `<span><i style="background:${COLORS[k]}"></i>${esc(s.name)}</span>`).join("")}</figcaption>` : ""}</figure>`;
  }

  /* ---------- recommendations ---------- */
  const recUi = { data: null, loading: false, who: null };
  const who = () => (window.Auth && window.Auth.token()) || "";
  async function loadRecs(context) {
    recUi.loading = true; recUi.who = who();
    const d = await S.api("GET", "/api/analytics/recommendations" + (context && context.length ? "?context=" + encodeURIComponent(context.join(",")) : ""));
    recUi.loading = false;
    recUi.data = d.error ? { error: d.error } : d;
    return recUi.data;
  }
  function recCard(r) {
    const c = S.state.cart, q = c.vendorId === r.shopId ? c.items[r.itemId] || 0 : 0;
    return `<article class="rec-card">
      <a href="#/vendor/${esc(r.shopId)}" class="rec-main"><span class="rec-emoji">${r.emoji || "🍽️"}</span><span><b>${esc(r.name)}</b><span class="muted small">${esc(r.shop)} · ${rupee(r.price)}</span></span></a>
      <p class="small rec-why">${esc(r.reason)}</p>
      <button class="btn small" data-rec-add="${esc(r.shopId)}|${esc(r.itemId)}">${q ? `Add another (${q} in cart)` : "Add to cart"}</button>
    </article>`;
  }
  function recsHtml() {
    const d = recUi.data;
    if (!d) return skeleton(2);
    if (d.error) return errorBox("Couldn't load suggestions.", "recs");
    const sections = [["Recommended for you", d.recommendedForYou], ["Order again", d.orderAgain], ["Frequently bought together", d.frequentlyTogether], ["Trending this week", d.trending], ["Popular on campus", d.popularOnCampus]].filter(([, l]) => l && l.length);
    if (!sections.length) return "";
    return `<div class="recs">${sections.map(([t, l]) => `<section class="rec-row"><h2 class="sec">${t}</h2><div class="rec-scroll">${l.map(recCard).join("")}</div></section>`).join("")}
      <p class="muted small">${d.newCustomer ? "Based on what's popular on campus." : d.personalised ? "Based on your past orders and campus popularity." : "Personalisation is off in your account settings."} Suggestions skip closed shops and out-of-stock items.</p></div>`;
  }
  async function renderRecs(el, rerender) {
    if (!el) return;
    if (recUi.who !== null && recUi.who !== who()) recUi.data = null; // signed in or out since the last load
    el.innerHTML = recsHtml();
    if (!recUi.data && !recUi.loading) { await loadRecs(); el.innerHTML = recsHtml(); }
    el.onclick = async (e) => {
      const b = e.target.closest("[data-rec-add]"), r = e.target.closest("[data-retry='recs']");
      if (r) { recUi.data = null; return renderRecs(el, rerender); }
      if (!b) return;
      const [shopId, itemId] = b.dataset.recAdd.split("|");
      const c = S.state.cart;
      if (c.vendorId && c.vendorId !== shopId && !confirmSwitch()) return;
      S.setQty(shopId, itemId, (c.vendorId === shopId ? c.items[itemId] || 0 : 0) + 1);
      el.innerHTML = recsHtml();
      rerender && rerender();
    };
  }
  const confirmSwitch = () => window.confirm ? window.confirm("Your cart has items from another shop. Start a new cart?") : true;

  /* ---------- merchant insights ---------- */
  const insightUi = { from: "", to: "", item: "" };
  async function insightsPage(el, vendor) {
    el.innerHTML = `<a href="#/dashboard/${esc(vendor.id)}" class="back">← Dashboard</a><p class="eyebrow">Shop analytics</p><h1>${vendor.emoji} ${esc(vendor.name)}</h1>${skeleton(4)}`;
    const qs = new URLSearchParams(Object.entries(insightUi).filter(([, v]) => v)).toString();
    const d = await S.api("GET", "/api/vendor/analytics" + (qs ? "?" + qs : ""));
    if (d.error) { el.innerHTML = `<a href="#/dashboard/${esc(vendor.id)}" class="back">← Dashboard</a>${errorBox(d.error, "insights")}`; el.querySelector("[data-retry]").onclick = () => insightsPage(el, vendor); return; }
    const f = d.forecast, q = d.queue, cust = d.customers, sales = d.sales;
    const items = (vendor.menu || []).map((m) => `<option value="${esc(m.id)}" ${insightUi.item === m.id ? "selected" : ""}>${esc(m.name)}</option>`).join("");
    const st = sales.statusCounts;
    const limited = [q.live && q.live.limitedHistory && "queue estimate", f.limitedHistory && "sales forecast", cust.totalCustomers < 30 && "customer analysis", d.trust.exploratory && "trust validation"].filter(Boolean);
    el.innerHTML = `
      <a href="#/dashboard/${esc(vendor.id)}" class="back">← Dashboard</a>
      <div class="dash-head"><div><p class="eyebrow">Shop analytics</p><h1>${vendor.emoji} ${esc(vendor.name)}</h1></div></div>
      ${d.demoSynthetic ? `<div class="alert demo-banner"><b>Demo data:</b> these figures come from synthetic test orders on a local demo server. They are not real Campus Vendors results.</div>` : ""}
      <form class="card filters" id="ifilter">
        <label>From<input type="date" name="from" value="${esc(d.range.from)}"></label>
        <label>To<input type="date" name="to" value="${esc(d.range.to)}"></label>
        <label>Item<select name="item"><option value="">All items</option>${items}</select></label>
        <button class="btn">Apply</button>
      </form>
      ${limited.length ? `<div class="note big">Limited history for: ${limited.join(", ")}. These numbers will become more reliable as more orders are completed.</div>` : ""}

      <section class="card"><h3>Sales & revenue</h3>
        <div class="kpis"><div><b>${rupee(sales.totalRevenue)}</b><span>collected revenue</span></div><div><b>${sales.collectedOrders}</b><span>collected orders</span></div>
          ${["placed", "accepted", "ready", "cancelled", "rejected", "no_show"].map((k) => `<div><b>${st[k] || 0}</b><span>${{ placed: "pending", accepted: "preparing", ready: "ready", cancelled: "cancelled", rejected: "rejected", no_show: "missed pickup" }[k]}</span></div>`).join("")}</div>
        ${barChart(sales.daily.map((x) => dateLabel(x.date)), [{ name: "Revenue (₹)", values: sales.daily.map((x) => x.revenue) }])}
      </section>

      <section class="card"><h3>Queue & waiting time</h3>
        ${q.live && !q.live.closed ? `<div class="kpis"><div><b>~${q.live.minutes} min</b><span>current estimate</span></div><div><b>${q.live.effectiveQueue}</b><span>effective queue</span></div><div><b>${fmt(q.live.perPositionMinutes)}</b><span>min per position</span></div><div><b>${q.eligibleSamples}</b><span>service samples</span></div></div>
          <p class="small muted">Estimate = (max(queue, accepted orders) + 1) × median minutes per position over the last 40 completed orders${q.live.source === "configured_service_time" ? ". No completed orders with timings yet, so your configured service time is used" : ""}.</p>` : `<p class="muted">Shop is closed, so no live estimate is shown.</p>`}
        ${q.evaluation ? `<p class="small">Historical accuracy: mean absolute error <b>${fmt(q.evaluation.baseline.mae)} min</b> over ${q.evaluation.n} orders.</p>` : `<p class="small muted">Accuracy is measured once at least 4 completed orders have ready times.</p>`}
        ${q.points.length > 1 ? lineChart(q.points.map((p) => clock(p.at)), [{ name: "Actual minutes", values: q.points.map((p) => p.actual) }, { name: "Predicted", values: q.points.map((p) => p.baseline), dashed: true }]) : ""}
      </section>

      <section class="card"><h3>Next 7 days: expected sales</h3>
        <p class="small muted">Model: ${esc(f.model)} · ${f.calendarDates} days of history. ${esc(f.note)}</p>
        ${f.items.length ? `<div class="scroll"><table class="tbl"><thead><tr><th>Item</th>${f.days.map((x) => `<th>${dateLabel(x)}</th>`).join("")}<th>7-day total</th><th>Prep tomorrow</th><th></th></tr></thead><tbody>
          ${f.items.map((i) => `<tr><td>${esc(i.name)}${i.onMenu ? "" : ' <span class="muted small">(not on menu)</span>'}</td>${i.daily.map((x) => `<td class="num">${fmt(x.units, 1)}</td>`).join("")}<td class="num"><b>${fmt(i.sevenDayUnits, 1)}</b></td><td class="num">${i.suggestedPrepTomorrow ?? "—"}</td><td class="small warn">${esc(i.warning || "")}${i.censoredDays ? ` ${i.censoredDays} out-of-stock day(s): demand may be higher` : ""}</td></tr>`).join("")}
        </tbody></table></div>` : `<p class="muted">No collected food orders yet, so there's nothing to forecast.</p>`}
        <div class="row2">
          <div><h4>Best sellers (last 28 days)</h4>${f.bestSellers.length && f.bestSellers[0].units ? `<ol class="plain">${f.bestSellers.map((b) => `<li>${esc(b.name)}: <b>${b.units}</b></li>`).join("")}</ol>` : '<p class="muted small">No sales yet.</p>'}</div>
          <div><h4>Peak hours</h4>${f.peakHours ? `<ol class="plain">${f.peakHours.map((p) => `<li>${p.hour}:00–${p.hour + 1}:00 · ${p.units} units</li>`).join("")}</ol>` : '<p class="muted small">Shown after 20 units have been sold.</p>'}</div>
        </div>
      </section>

      <section class="card"><h3>Customers</h3>
        <div class="kpis"><div><b>${cust.totalCustomers}</b><span>customers ever</span></div><div><b>${fmt(cust.expectedReturningNext30Days, 1)}</b><span>expected to return in 30 days</span></div>
          ${Object.entries(cust.purchaseFrequency).map(([k, v]) => `<div><b>${v}</b><span>ordered ${k}×</span></div>`).join("")}</div>
        ${barChart(cust.trend.map((t) => new Date(t.weekEnding).toLocaleDateString("en-IN", { day: "numeric", month: "short" })), [{ name: "New", values: cust.trend.map((t) => t.newCustomers) }, { name: "Returning", values: cust.trend.map((t) => t.repeatCustomers) }], { stacked: true })}
        <p class="small muted">30-day retention by week: ${cust.trend.map((t) => (t.retentionRate == null ? "—" : pct(t.retentionRate))).join(" · ")} (— = the 30 days haven't passed yet). Source: ${esc(cust.source)}. Aggregate counts only.</p>
      </section>

      <section class="card"><h3>Trust score vs collection</h3>
        <p class="small muted">${esc(d.trust.note)} ${d.trust.exploratory ? `<b>Exploratory:</b> only ${d.trust.resolvedOrders} resolved orders.` : ""}</p>
        <table class="tbl"><thead><tr><th>Score band</th><th>Resolved</th><th>Collected</th><th>Rate</th><th>Cancelled</th><th>Missed</th><th>You rejected</th></tr></thead><tbody>
          ${d.trust.bands.map((b) => `<tr><td>${b.band}</td><td class="num">${b.resolved}</td><td class="num">${b.collected}</td><td class="num">${pct(b.collectionRate)}</td><td class="num">${b.outcomes.customer_cancellation}</td><td class="num">${b.outcomes.missed_pickup}</td><td class="num">${b.outcomes.merchant_rejection}</td></tr>`).join("")}
        </tbody></table>
      </section>

      <section class="card"><h3>Models in use</h3>
        <ul class="plain small">${Object.entries(d.models).filter(([k]) => k !== "evaluatedAt").map(([k, m]) => `<li><b>${k}</b>: ${esc(m.live || m.baseline)}${m.selection ? ` · <span class="muted">${esc(m.selection.reason)}</span>` : m.note ? ` · <span class="muted">${esc(m.note)}</span>` : ""}</li>`).join("")}</ul>
        <p class="small muted">Last evaluated: ${d.models.evaluatedAt ? new Date(d.models.evaluatedAt).toLocaleString("en-IN") : "not yet"}.</p>
      </section>`;
    el.querySelector("#ifilter").onsubmit = (e) => { e.preventDefault(); const fd = new FormData(e.target); Object.assign(insightUi, { from: fd.get("from"), to: fd.get("to"), item: fd.get("item") }); insightsPage(el, vendor); };
  }

  /* ---------- research dashboard (administrator) ---------- */
  async function researchPage(el) {
    el.innerHTML = `<p class="eyebrow">Research analytics</p><h1>Model evaluation</h1>${skeleton(5)}`;
    const d = await S.api("GET", "/api/research/summary");
    if (d.error) { el.innerHTML = `<p class="eyebrow">Research analytics</p><h1>Model evaluation</h1>${errorBox(d.status === 403 ? "This page is only for the Campus Vendors administrator. Sign in with the administrator Gmail account." : d.error)}`; return; }
    const e = d.evaluation;
    const head = `<p class="eyebrow">Research analytics</p><h1>Model evaluation</h1>${d.demoSynthetic ? `<div class="alert demo-banner"><b>Demo data:</b> these figures come from synthetic test orders on a local demo server. They are not real Campus Vendors results.</div>` : ""}
      <div class="card research-actions"><div>${e ? `Last evaluated ${new Date(e.at).toLocaleString("en-IN")} (${fmt(e.durationMs / 1000, 1)} s). ${d.demoSynthetic ? "Demo mode: synthetic records included." : "Production data only: synthetic records are excluded."}` : "No evaluation has run yet."}</div>
      <div class="inline"><button class="btn primary" data-research="retrain">${d.running ? "Running…" : "Re-run evaluation"}</button><button class="btn" data-research="csv">Export CSV</button><button class="btn" data-research="json">Export JSON</button></div></div>`;
    if (!e) { el.innerHTML = head; bindResearch(el); return; }
    const a = e.audit, q = e.queue, dm = e.demand, t = e.trust, r = e.repeat, rc = e.recommendation;
    const metricRow = (name, m, extra = "") => `<tr><td>${name}</td><td class="num">${m && m.n != null ? m.n : "—"}</td><td class="num">${fmt(m && m.mae)}</td><td class="num">${fmt(m && m.rmse)}</td><td class="num">${fmt(m && m.meanSignedError)}</td>${extra}</tr>`;
    const clsRow = (name, m) => `<tr><td>${name}</td><td class="num">${m ? m.n : "—"}</td><td class="num">${fmt(m && m.precision, 3)}</td><td class="num">${fmt(m && m.recall, 3)}</td><td class="num">${fmt(m && m.f1, 3)}</td><td class="num">${fmt(m && m.rocAuc, 3)}</td><td class="num">${fmt(m && m.brier, 3)}</td></tr>`;
    const suff = (ok, msg) => `<span class="pill ${ok ? "pill-open" : "pill-busy"}"><i></i>${ok ? "Sufficient" : "Limited"}</span> <span class="small muted">${esc(msg)}</span>`;
    const cm = r.advanced && r.advanced.ruleOnMatched ? r.advanced.ruleOnMatched.confusion : r.baseline.rule.confusion;
    el.innerHTML = head + `
      <section class="card"><h3>Data audit</h3>
        <div class="kpis">${[["Orders", a.totalOrders], ["With analytics events", a.withAnalyticsEvents], ["Collected without ready time", a.collectedWithoutReadyTime], ["Missing queue snapshot", a.missingQueueSnapshot], ["Invalid queue snapshot", a.invalidQueueSnapshot], ["Resolved without trust snapshot", a.resolvedWithoutTrustSnapshot], ["Unresolved > 24 h", a.unresolvedOlderThan24h], ["Duplicate IDs", a.duplicateOrderIds], ["Item IDs renamed", a.itemIdsWithChangedNames]].map(([k, v]) => `<div><b>${v}</b><span>${k}</span></div>`).join("")}</div>
        <p class="small muted">Observation period: ${a.observationPeriod ? `${a.observationPeriod.from} to ${a.observationPeriod.to}` : "none"}. Orders placed before this upgrade have no queue or ready timestamps and are excluded from queue analysis.</p>
      </section>

      <section class="card model"><h3>1 · Queue waiting time</h3>
        <p class="small"><b>Baseline:</b> W = round((max(Q, accepted) + 1) × median(T/(Q+1))) over ≤40 recent collected orders; ≥3 earlier samples to validate. <b>Advanced:</b> linear regression, gradient boosting, XGBoost-style boosting and random forest on placement-time features, walk-forward retrained.</p>
        <p>${suff(!q.limitedHistory, `${q.evaluatedOrders} evaluated orders · ${q.eligibleSamples} eligible · ${q.excludedOrders} excluded · ${q.insufficientHistoryOrders} without 3 earlier samples`)}</p>
        <div class="scroll"><table class="tbl"><thead><tr><th>Model</th><th>n</th><th>MAE (min)</th><th>RMSE</th><th>Mean signed error</th><th>Missing</th><th>Baseline MAE on same orders</th></tr></thead><tbody>
          ${metricRow(`Median baseline (${esc(q.versions.baseline)})`, q.baseline, "<td>0</td><td></td>")}${metricRow("Configured service time", q.serviceTimeFallback, "<td>0</td><td></td>")}
          ${Object.entries(q.advanced).map(([k, v]) => metricRow(k, v.metrics, `<td class="num">${v.missingPredictions}</td><td class="num">${fmt(v.baselineOnMatched.mae)}</td>`)).join("")}
        </tbody></table></div>
        <p class="small"><b>Live:</b> ${esc(q.selection.live)} · ${esc(q.selection.reason)}</p>
        ${q.points.length > 1 ? lineChart(q.points.map((p) => clock(p.at)), [{ name: "Actual", values: q.points.map((p) => p.actual) }, { name: "Baseline", values: q.points.map((p) => p.baseline), dashed: true }, { name: "XGBoost-style", values: q.points.map((p) => p.xgb) }]) : ""}
        <p class="small muted">Limitations: queue counts are entered manually; staff numbers and item complexity aren't recorded.</p>
      </section>

      <section class="card model"><h3>2 · Demand forecasting</h3>
        <p class="small"><b>Baseline:</b> mean units on earlier same weekdays (India time), ≥2 matching weekdays, latest 56 dates, zero-sales days included. <b>Advanced:</b> 7-day moving average, exponential smoothing (α = 0.3) and XGBoost-style boosting on lag, rolling, calendar and price features.</p>
        <p>${suff(!dm.limitedHistory, `${dm.evaluatedItemDays} item-days · ${dm.calendarDates} calendar dates · MAPE on ${dm.baseline.metrics.mapeSamples} nonzero days`)}</p>
        <div class="scroll"><table class="tbl"><thead><tr><th>Model</th><th>n</th><th>MAE (units)</th><th>RMSE</th><th>MAPE (y>0)</th><th>WAPE</th><th>Missing</th></tr></thead><tbody>
          <tr><td>Same-weekday mean (all)</td><td class="num">${dm.baseline.metrics.n}</td><td class="num">${fmt(dm.baseline.metrics.mae)}</td><td class="num">${fmt(dm.baseline.metrics.rmse)}</td><td class="num">${fmt(dm.baseline.metrics.mape)}%</td><td class="num">${fmt(dm.baseline.metrics.wape)}%</td><td>0</td></tr>
          <tr><td>Same-weekday mean (matched)</td><td class="num">${dm.advanced.xgb.baselineOnMatched.n}</td><td class="num">${fmt(dm.advanced.xgb.baselineOnMatched.mae)}</td><td class="num">${fmt(dm.advanced.xgb.baselineOnMatched.rmse)}</td><td class="num">${fmt(dm.advanced.xgb.baselineOnMatched.mape)}%</td><td class="num">${fmt(dm.advanced.xgb.baselineOnMatched.wape)}%</td><td></td></tr>
          ${Object.entries(dm.advanced).map(([k, v]) => `<tr><td>${k} (matched)</td><td class="num">${v.onMatched.n}</td><td class="num">${fmt(v.onMatched.mae)}</td><td class="num">${fmt(v.onMatched.rmse)}</td><td class="num">${fmt(v.onMatched.mape)}%</td><td class="num">${fmt(v.onMatched.wape)}%</td><td class="num">${v.missingPredictions}</td></tr>`).join("")}
        </tbody></table></div>
        <p class="small"><b>Live:</b> ${esc(dm.selection.live)} · ${esc(dm.selection.reason)} Active-days sensitivity MAE: ${fmt(dm.sensitivity.activeDaysOnly.baseline.metrics.mae)}.</p>
        ${dm.points.length > 1 ? lineChart(dm.points.map((p) => dateLabel(p.date)), [{ name: "Actual units", values: dm.points.map((p) => p.actual) }, { name: "Baseline", values: dm.points.map((p) => p.baseline), dashed: true }, { name: "XGBoost-style", values: dm.points.map((p) => p.xgb) }]) : ""}
        <p class="small muted">Limitations: no holiday, exam or event calendar is recorded; out-of-stock days understate demand.</p>
      </section>

      <section class="card model"><h3>3 · Trust score validation</h3>
        <p class="small"><b>Score (deterministic, not trained):</b> ${esc(t.scoreDefinition)}. <b>Baseline:</b> Pearson r between score at placement and collection. <b>Advanced:</b> logistic regression for collection probability (research only, never used to make decisions).</p>
        <p>${suff(!t.exploratory, `${t.resolvedOrders} resolved orders with a snapshot · ${t.excludedWithoutSnapshot} without`)}</p>
        <div class="kpis"><div><b>${fmt(t.baseline.allResolved.pearsonR, 3)}</b><span>r, all resolved (n=${t.baseline.allResolved.n})</span></div><div><b>${fmt(t.improved.excludingMerchantRejections.pearsonR, 3)}</b><span>r, excluding merchant rejections (n=${t.improved.excludingMerchantRejections.n})</span></div>
          ${t.baseline.allResolved.ci95 ? `<div><b>${fmt(t.baseline.allResolved.ci95.low, 2)} – ${fmt(t.baseline.allResolved.ci95.high, 2)}</b><span>95% CI (student bootstrap)</span></div>` : ""}</div>
        ${barChart(t.baseline.bands.map((b) => b.band), [{ name: "Collection rate", values: t.baseline.bands.map((b) => (b.collectionRate || 0) * 100) }])}
        <p class="small">Outcomes: ${Object.entries(t.improved.outcomeCounts).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(" · ")}</p>
        ${t.advanced.status === "evaluated" ? `<div class="scroll"><table class="tbl"><thead><tr><th>Test period (${t.advanced.test} orders)</th><th>n</th><th>Precision</th><th>Recall</th><th>F1</th><th>ROC-AUC</th><th>Brier</th></tr></thead><tbody>${clsRow("Logistic regression", t.advanced.logistic)}${clsRow("Trust score ÷ 100", t.advanced.trustScoreAsProbability)}</tbody></table></div>` : `<p class="small muted">Logistic model: ${esc(t.advanced.reason)}</p>`}
        <p class="small muted">${esc(t.caution)}</p>
      </section>

      <section class="card model"><h3>4 · Repeat customers (30 days)</h3>
        <p class="small"><b>Baseline:</b> returns if ≥2 orders in prior 30 days or ≥1 in prior 7; weekly cutoffs with a complete 30-day window. <b>Advanced:</b> RFM features → logistic regression and gradient-boosting classifier, trained only on windows closed before each cutoff.</p>
        <p>${suff(!r.limitedHistory, `${r.evaluatedExamples} customer-cutoffs · ${r.evaluatedCutoffs} cutoffs · ${r.customers} customers · ${r.missingPredictions ?? 0} without an ML prediction`)}</p>
        <div class="scroll"><table class="tbl"><thead><tr><th>Model</th><th>n</th><th>Precision</th><th>Recall</th><th>F1</th><th>ROC-AUC</th><th>Brier</th></tr></thead><tbody>
          ${clsRow("Recency-frequency rule (all)", r.baseline.rule)}${clsRow("Majority class (paper)", r.baseline.majorityPaper)}
          ${r.advanced && r.advanced.logistic ? clsRow("Rule (matched)", r.advanced.ruleOnMatched) + clsRow("Majority from training data", r.advanced.majorityRefined) + clsRow("RFM logistic", r.advanced.logistic) + clsRow("RFM gradient boosting", r.advanced.gbc) : ""}
        </tbody></table></div>
        ${r.advanced && r.advanced.status ? `<p class="small muted">${esc(r.advanced.reason)}</p>` : ""}
        <div class="confusion"><div></div><div class="muted small">Predicted return</div><div class="muted small">Predicted no</div><div class="muted small">Returned</div><b>${cm.tp}</b><b>${cm.fn}</b><div class="muted small">Didn't</div><b>${cm.fp}</b><b>${cm.tn}</b></div>
        <p class="small"><b>Live:</b> ${esc(r.selection.live)} · ${esc(r.selection.reason)}</p>
      </section>

      <section class="card model"><h3>5 · Recommendations</h3>
        <p class="small"><b>Baseline:</b> S = 3F + ln(1+P) + B, top 3. <b>Advanced:</b> hybrid of recency-weighted history, item-to-item collaborative filtering, co-occurrence lift, content similarity, decayed popularity and time of day (fixed weights ${esc(Object.entries(rc.advancedHybrid.weights).map(([k, v]) => k + " " + v).join(", "))}).</p>
        <p>${suff(!rc.exploratory, `${rc.evaluatedStudents} students with ≥2 orders · ${rc.heldOutItemsNeverSeenBefore} held-out items never ordered before`)}</p>
        <div class="scroll"><table class="tbl"><thead><tr><th>Evaluation (leave latest order out)</th><th>Students</th><th>Precision@3</th><th>Recall@3</th><th>Repeat-item hits</th><th>New-item hits</th></tr></thead><tbody>
          ${[["Paper: popularity of unseen items", rc.paperPopularityBaseline], ["Live baseline 3F+ln(1+P)+B", rc.liveBaseline.all], ["Advanced hybrid", rc.advancedHybrid.all], ["Baseline: discovery only", rc.liveBaseline.discovery], ["Hybrid: discovery only", rc.advancedHybrid.discovery]].map(([n, m]) => `<tr><td>${n}</td><td class="num">${m.students}</td><td class="num">${fmt(m.precisionAt3, 3)}</td><td class="num">${fmt(m.recallAt3, 3)}</td><td class="num">${m.repeatItemHits ?? "—"}</td><td class="num">${m.newItemHits ?? "—"}</td></tr>`).join("")}
        </tbody></table></div>
        <p class="small"><b>Live:</b> ${esc(rc.selection.live)} · ${esc(rc.selection.reason)}</p>
        <p class="small muted">Offline evaluation only: it does not measure whether students saw or clicked suggestions. The popularity result is not the accuracy of the live recommender.</p>
      </section>

      <section class="card"><h3>Logged live predictions</h3>
        ${d.liveLoggedPredictions.length ? `<table class="tbl"><thead><tr><th>Model</th><th>Version</th><th>Resolved</th><th>MAE</th><th>Mean signed error</th></tr></thead><tbody>${d.liveLoggedPredictions.map((p) => `<tr><td>${esc(p.model)}</td><td>${esc(p.version)}</td><td class="num">${p.n}</td><td class="num">${fmt(p.mae)}</td><td class="num">${fmt(p.meanSignedError)}</td></tr>`).join("")}</tbody></table>` : '<p class="muted small">No resolved live predictions yet. Each order logs its wait estimate at placement and its error once it is marked ready.</p>'}
      </section>`;
    bindResearch(el);
  }
  function bindResearch(el) {
    el.querySelectorAll("[data-research]").forEach((b) => b.onclick = async () => {
      const act = b.dataset.research;
      if (act === "retrain") {
        b.disabled = true; b.textContent = "Running…";
        const r = await S.api("POST", "/api/research/retrain");
        if (r.error) { b.disabled = false; b.textContent = "Re-run evaluation"; return alertMsg(el, r.error); }
        return researchPage(el);
      }
      // downloads need the sign-in header, so fetch and save as a blob
      const tok = window.Auth && window.Auth.token();
      const res = await fetch(((window.CVD_CONFIG || {}).API_URL || "").replace(/\/$/, "") + "/api/research/export?format=" + act, { headers: tok ? { authorization: "Bearer " + tok } : {} });
      if (!res.ok) return alertMsg(el, "Export failed (" + res.status + ").");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a"); a.href = url; a.download = "campus-vendors-research." + act; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
  }
  const alertMsg = (el, m) => el.insertAdjacentHTML("afterbegin", errorBox(m));

  /* personalisation setting on the account page */
  async function setPersonalise(on) { return S.api("PUT", "/api/analytics/preferences", { personalise: !!on }); }

  setInterval(() => { if (!document.hidden) refreshWaits(); }, 20000);
  window.Analytics = { refreshWaits, wait, waitBadge, waitDetail, renderRecs, loadRecs, recs: () => recUi.data, resetRecs: () => { recUi.data = null; }, insightsPage, researchPage, setPersonalise, onWaits: (f) => waits.listeners.add(f), lineChart, barChart };
})();

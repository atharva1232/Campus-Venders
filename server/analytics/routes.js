/* Analytics API: live inference for students and merchants, research endpoints for the
   administrator, versioned model artifacts, prediction logging and scheduled retraining.
 *
 *   GET  /api/analytics/waits                 public   live wait estimate per shop
 *   GET  /api/analytics/recommendations       public   (personalised when signed in)
 *   PUT  /api/analytics/preferences           student  { personalise: boolean }
 *   GET  /api/vendor/analytics                merchant own shop only; ?from=&to=&item=
 *   GET  /api/research/summary                admin    all five evaluations + data audit
 *   GET  /api/research/export?format=csv|json admin    aggregate results only
 *   POST /api/research/retrain                admin    re-run evaluation and training
 */
"use strict";
const path = require("path");
const { Worker } = require("worker_threads");
const { normalizeOrder, pseudonym, istDate, dateMs, addDays } = require("./prep");
const ml = require("./ml");
const M = require("./metrics");
const Q = require("./queue"), D = require("./demand"), T = require("./trust"), R = require("./repeat"), REC = require("./recommend");

const SALT = process.env.ANALYTICS_SALT || "campus-vendors-analytics";
const RETRAIN_HOURS = Math.max(1, Number(process.env.ANALYTICS_RETRAIN_HOURS) || 24);
const DAY = 864e5;

function mount(app, ctx) {
  const { C, hooks, loadStudent, needStudent, needVendor, fail, wrap, canonicalGmail, ADMIN_EMAIL } = ctx;
  // Local demo only: include records flagged synthetic. Refused in production.
  const DEMO = !ctx.PRODUCTION && process.env.ANALYTICS_DEMO_SYNTHETIC === "1";
  if (DEMO) console.warn("analytics: DEMO MODE — synthetic records are included. Never use this for real results.");
  const state = { rows: null, rowsAt: 0, waits: null, waitsAt: 0, evaluation: null, live: {}, running: null };

  /* ---------- data access ---------- */
  async function rows() {
    if (state.rows && Date.now() - state.rowsAt < 30000) return state.rows;
    const docs = await C.orders.find(DEMO ? {} : { synthetic: { $ne: true } }, {   // synthetic records never enter production analytics
      projection: { vendorId: 1, studentId: 1, status: 1, createdAt: 1, analytics: 1, "data.type": 1, "data.items": 1, "data.total": 1, "data.subtotal": 1, "data.createdAt": 1, "data.print": 1, "data.student.id": 1, "data.student.trust.score": 1, "data.vendorId": 1 },
    }).toArray();
    state.rows = docs.map((d) => normalizeOrder(d, SALT));
    state.rowsAt = Date.now();
    return state.rows;
  }
  const vendors = async () => (await C.vendors.find({}).toArray()).map((v) => ({ ...v.data, id: v._id }));

  /* ---------- live models ---------- */
  async function loadLiveModels() {
    const active = await C.modelArtifacts.find({ active: true }).toArray();
    state.live = {};
    for (const a of active) {
      try { state.live[a.model] = { kind: a.kind, version: a._id, model: ml.fromJSON(a.artifact), trainedAt: a.trainedAt }; }
      catch (e) { console.error("analytics: could not load artifact", a._id, e.message); }
    }
  }
  const queueAdvanced = () => {
    const l = state.live.queue;
    return l ? { kind: l.kind, version: l.version, predict: (x) => l.model.predictOne(Q.liveFeatureRow(x)) } : null;
  };

  async function computeWaits() {
    if (state.waits && Date.now() - state.waitsAt < 15000) return state.waits;
    const [rs, vs, accepted] = await Promise.all([rows(), vendors(), C.orders.aggregate([{ $match: { status: "accepted" } }, { $group: { _id: "$vendorId", n: { $sum: 1 } } }]).toArray()]);
    const acc = Object.fromEntries(accepted.map((a) => [a._id, a.n]));
    const eligible = Q.eligible(rs);
    state.waits = Object.fromEntries(vs.map((v) => [v.id, Q.estimate(v, eligible.filter((s) => s.shop === v.id), acc[v.id] || 0, { advanced: queueAdvanced() })]));
    state.waitsAt = Date.now();
    return state.waits;
  }

  /* ---------- prediction logging (paper §VIII) ---------- */
  hooks.orderEvent = (vendorId, ev = {}) => {
    state.rows = null; state.waits = null;
    if (!ev.orderId) return;
    (async () => {
      if (ev.status === "placed") {
        const w = (await computeWaits())[vendorId];
        if (!w || w.minutes == null) return;
        const docs = [{ orderId: ev.orderId, shop: vendorId, model: "queue", version: w.model, layer: w.source.startsWith("ml_") ? "advanced" : "baseline", at: new Date(), predicted: w.minutes, inputWindow: { samples: w.samples, effectiveQueue: w.effectiveQueue }, actual: null, error: null }];
        if (w.baselineMinutes != null) docs.push({ ...docs[0], version: Q.VERSION.baseline, layer: "baseline", predicted: w.baselineMinutes });
        await C.predictions.insertMany(docs);
      } else if (ev.status === "ready") {
        const o = await C.orders.findOne({ _id: ev.orderId }, { projection: { analytics: 1 } });
        const a = o && o.analytics;
        if (!a || !a.placedAt || !a.readyAt) return;
        const actual = (a.readyAt - a.placedAt) / 60000;
        const preds = await C.predictions.find({ orderId: ev.orderId, model: "queue" }).toArray();
        for (const p of preds) await C.predictions.updateOne({ _id: p._id }, { $set: { actual: M.round(actual, 2), error: M.round(p.predicted - actual, 2), resolvedAt: new Date() } });
      }
    })().catch((e) => console.error("analytics: prediction log", e.message));
  };

  /* ---------- evaluation + training (worker thread) ---------- */
  async function runPipeline(trigger) {
    if (state.running) return state.running;
    state.running = (async () => {
      const [rs, vs, stock] = await Promise.all([rows(), vendors(), C.stockEvents.find({}).toArray()]);
      const result = await new Promise((resolve, reject) => {
        const w = new Worker(path.join(__dirname, "worker.js"), {
          workerData: { rows: rs, shops: vs.map((v) => ({ id: v.id, avgServe: v.avgServe, status: v.status })), stockEvents: stock.map((e) => ({ shop: e.shop, item: e.item, inStock: e.inStock, at: e.at.getTime() })), now: Date.now() },
          resourceLimits: { maxOldGenerationSizeMb: 256 },
        });
        w.once("message", (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error))));
        w.once("error", reject);
      });
      const at = new Date();
      for (const [model, art] of Object.entries(result.artifacts)) {
        if (!art) continue;
        const _id = `${art.version}-${at.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
        await C.modelArtifacts.updateMany({ model, active: true }, { $set: { active: false, retiredAt: at } });
        await C.modelArtifacts.insertOne({ _id, model, kind: art.kind, artifact: art.artifact, features: art.features, trainedOn: art.trainedOn, trainedAt: at, active: true });
      }
      // a model the latest evaluation no longer supports is retired (fallback to baseline)
      for (const model of ["queue", "repeat"]) if (result.reports[model].selection.live === "baseline") await C.modelArtifacts.updateMany({ model, active: true }, { $set: { active: false, retiredAt: at } });
      await C.evaluations.insertOne({ at, trigger, durationMs: result.durationMs, reports: result.reports });
      // keep the free database small: last 30 evaluations
      const old = await C.evaluations.find({}, { projection: { _id: 1 } }).sort({ at: -1 }).skip(30).toArray();
      if (old.length) await C.evaluations.deleteMany({ _id: { $in: old.map((o) => o._id) } });
      state.evaluation = { at, ...result.reports, durationMs: result.durationMs };
      await loadLiveModels();
      state.waits = null;
      return state.evaluation;
    })().finally(() => { state.running = null; });
    return state.running;
  }
  async function latestEvaluation() {
    if (state.evaluation) return state.evaluation;
    const e = await C.evaluations.find({}).sort({ at: -1 }).limit(1).next();
    if (e) state.evaluation = { at: e.at, durationMs: e.durationMs, ...e.reports };
    return state.evaluation;
  }

  /* ---------- auth helpers ---------- */
  async function needAdmin(req, res) {
    const s = await loadStudent(req);
    if (!s || !ADMIN_EMAIL || canonicalGmail(s.email) !== canonicalGmail(ADMIN_EMAIL)) { fail(res, 403, "Only the Campus Vendors administrator can open research analytics."); return null; }
    return s;
  }
  const audit = (actor, action, detail) => C.auditLog.insertOne({ at: new Date(), actor, action, detail }).catch(() => {});

  /* ---------- student-facing ---------- */
  app.get("/api/analytics/waits", wrap(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ waits: await computeWaits(), generatedAt: Date.now() });
  }));

  app.get("/api/analytics/recommendations", wrap(async (req, res) => {
    const s = await loadStudent(req).catch(() => null);
    const context = String(req.query.context || "").split(",").map((x) => x.trim()).filter((x) => /^[\w-]{1,60}\|[\w.-]{1,40}$/.test(x)).slice(0, 10);
    const personalise = !!s && !(s.prefs && s.prefs.personalise === false);
    const out = REC.liveSections(await rows(), await vendors(), s ? pseudonym(s._id, SALT) : null, {
      useHybrid: !!(state.evaluation && state.evaluation.recommendation && state.evaluation.recommendation.selection.live === "hybrid"),
      personalise, context,
    });
    res.set("Cache-Control", "no-store");
    res.json({ ...out, signedIn: !!s });
  }));

  app.put("/api/analytics/preferences", wrap(async (req, res) => {
    const s = await needStudent(req, res); if (!s) return;
    if (typeof req.body.personalise !== "boolean") return fail(res, 400, "personalise must be true or false.");
    await C.students.updateOne({ _id: s._id }, { $set: { "prefs.personalise": req.body.personalise } });
    res.json({ ok: true, personalise: req.body.personalise });
  }));

  /* ---------- merchant ---------- */
  app.get("/api/vendor/analytics", wrap(async (req, res) => {
    const v = await needVendor(req, res); if (!v) return;
    const shop = { ...v.data, id: v._id };
    const all = await rows();
    const mine = all.filter((r) => r.shop === v._id);           // merchant-level isolation
    const today = istDate(Date.now());
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : addDays(today, -27);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : today;
    const item = req.query.item ? String(req.query.item).slice(0, 40) : null;
    const inRange = mine.filter((r) => r.placedAt >= dateMs(from) && r.placedAt < dateMs(addDays(to, 1)));

    const daily = [];
    for (let d = from; d <= to && daily.length < 370; d = addDays(d, 1)) daily.push({ date: d, revenue: 0, orders: 0, units: 0 });
    const idx = Object.fromEntries(daily.map((x, i) => [x.date, i]));
    for (const r of inRange) {
      if (r.status !== "collected") continue;
      const e = daily[idx[istDate(r.placedAt)]];
      if (!e) continue;
      const its = item ? r.items.filter((i) => i.id === item) : r.items;
      if (item && !its.length) continue;
      e.orders++; e.units += its.reduce((s, i) => s + i.qty, 0);
      e.revenue += item ? its.reduce((s, i) => s + i.qty * i.price, 0) : r.total;
    }
    const statusCounts = {};
    inRange.forEach((r) => { statusCounts[r.status] = (statusCounts[r.status] || 0) + 1; });

    const evaln = await latestEvaluation();
    const stock = (await C.stockEvents.find({ shop: v._id }).toArray()).map((e) => ({ shop: e.shop, item: e.item, inStock: e.inStock, at: e.at.getTime() }));
    const useXgb = !!(evaln && evaln.demand && evaln.demand.selection.live === "xgb");
    const trustRows = T.resolvedWithScore(mine);
    const waits = await computeWaits();
    const qShop = evaln && evaln.queue ? evaln.queue.perShop.find((p) => p.shop === v._id) : null;
    res.set("Cache-Control", "no-store");
    res.json({
      range: { from, to, item }, generatedAt: Date.now(),
      sales: { daily, totalRevenue: daily.reduce((s, d) => s + d.revenue, 0), collectedOrders: daily.reduce((s, d) => s + d.orders, 0), statusCounts },
      queue: { live: waits[v._id], eligibleSamples: Q.eligible(mine).length, evaluation: qShop || null, points: evaln && evaln.queue ? evaln.queue.points.filter((p) => p.shop === v._id).slice(-60) : [] },
      forecast: D.forecastShop(all, shop, { useXgb, stockEvents: stock }),
      customers: R.shopTrends(all, v._id, { model: state.live.repeat ? state.live.repeat.model : null }),
      trust: { resolvedOrders: trustRows.length, exploratory: trustRows.length < T.EXPLORATORY, bands: T.bandTable(trustRows), note: "Advisory and observational. Never used to block, rank or price customers." },
      models: modelStatus(evaln), demoSynthetic: DEMO,
    });
  }));

  function modelStatus(evaln) {
    const sel = (k) => (evaln && evaln[k] && evaln[k].selection) || { live: "baseline", reason: "Not evaluated yet." };
    return {
      evaluatedAt: evaln ? evaln.at : null,
      queue: { baseline: Q.VERSION.baseline, live: state.live.queue ? state.live.queue.version : Q.VERSION.baseline, selection: sel("queue") },
      demand: { baseline: D.VERSION.baseline, live: sel("demand").live === "xgb" ? D.VERSION.advanced : D.VERSION.baseline, selection: sel("demand") },
      repeat: { baseline: R.VERSION.baseline, live: state.live.repeat ? state.live.repeat.version : R.VERSION.baseline, selection: sel("repeat") },
      recommendation: { baseline: REC.VERSION.baseline, live: sel("recommendation").live === "hybrid" ? REC.VERSION.advanced : REC.VERSION.baseline, selection: sel("recommendation") },
      trust: { baseline: T.VERSION.baseline, advanced: T.VERSION.advanced, note: "Logistic model is research-only and never used in the live app." },
    };
  }

  /* ---------- research (administrator) ---------- */
  app.get("/api/research/summary", wrap(async (req, res) => {
    const a = await needAdmin(req, res); if (!a) return;
    const evaln = await latestEvaluation();
    const preds = await C.predictions.aggregate([{ $match: { error: { $ne: null } } }, { $group: { _id: { model: "$model", version: "$version" }, n: { $sum: 1 }, mae: { $avg: { $abs: "$error" } }, bias: { $avg: "$error" } } }]).toArray();
    res.set("Cache-Control", "no-store");
    res.json({ evaluation: evaln, running: !!state.running, models: modelStatus(evaln), liveLoggedPredictions: preds.map((p) => ({ ...p._id, n: p.n, mae: M.round(p.mae), meanSignedError: M.round(p.bias) })), syntheticDataInProduction: false, demoSynthetic: DEMO });
  }));

  app.post("/api/research/retrain", wrap(async (req, res) => {
    const a = await needAdmin(req, res); if (!a) return;
    audit(a._id, "research.retrain", {});
    const e = await runPipeline("manual");
    res.json({ ok: true, evaluatedAt: e.at, durationMs: e.durationMs });
  }));

  app.get("/api/research/export", wrap(async (req, res) => {
    const a = await needAdmin(req, res); if (!a) return;
    const e = await latestEvaluation();
    if (!e) return fail(res, 404, "No evaluation has run yet.");
    audit(a._id, "research.export", { format: req.query.format });
    const out = exportRows(e);
    if (req.query.format === "csv") {
      const cols = ["model", "variant", "metric", "value", "n", "note"];
      const q = (x) => (x == null ? "" : /[",\n]/.test(String(x)) ? `"${String(x).replace(/"/g, '""')}"` : String(x));
      res.set("content-type", "text/csv; charset=utf-8").set("content-disposition", 'attachment; filename="campus-vendors-research.csv"');
      return res.send([cols.join(","), ...out.map((r) => cols.map((c) => q(r[c])).join(","))].join("\n"));
    }
    res.set("content-disposition", 'attachment; filename="campus-vendors-research.json"').json({ evaluatedAt: e.at, aggregateOnly: true, rows: out, audit: e.audit });
  }));

  /* ---------- scheduler ---------- */
  setTimeout(() => {
    loadLiveModels().catch(() => {});
    runPipeline("startup").catch((e) => console.error("analytics: evaluation failed", e.message));
    setInterval(() => runPipeline("scheduled").catch((e) => console.error("analytics: evaluation failed", e.message)), RETRAIN_HOURS * 3600e3).unref();
  }, Number(process.env.ANALYTICS_START_DELAY_MS ?? 20000)).unref();

  return { state, runPipeline, computeWaits };
}

/* flatten aggregate metrics (no identifiers) for CSV/JSON export */
function exportRows(e) {
  const rows = [];
  const add = (model, variant, obj, n, note) => { if (!obj) return; for (const [k, v] of Object.entries(obj)) if (typeof v === "number" || v === null) rows.push({ model, variant, metric: k, value: v, n, note }); };
  const q = e.queue; add("queue", "baseline_median", q.baseline, q.evaluatedOrders); add("queue", "service_time_fallback", q.serviceTimeFallback, q.evaluatedOrders);
  for (const [k, v] of Object.entries(q.advanced || {})) add("queue", k, v.metrics, v.metrics.n, `missing ${v.missingPredictions}`);
  const d = e.demand; add("demand", "baseline_weekday_mean", d.baseline.metrics, d.evaluatedItemDays);
  for (const [k, v] of Object.entries(d.advanced || {})) add("demand", k + "_matched", v.onMatched, d.matchedItemDays);
  const t = e.trust; add("trust", "all_resolved", { pearsonR: t.baseline.allResolved.pearsonR }, t.resolvedOrders, t.exploratory ? "exploratory" : "");
  add("trust", "excluding_rejections", { pearsonR: t.improved.excludingMerchantRejections.pearsonR }, t.improved.excludingMerchantRejections.n);
  t.baseline.bands.forEach((b) => add("trust", "band_" + b.band, { collectionRate: b.collectionRate, resolved: b.resolved }, b.resolved, b.exploratory ? "exploratory" : ""));
  if (t.advanced.logistic) add("trust", "logistic", { rocAuc: t.advanced.logistic.rocAuc, brier: t.advanced.logistic.brier, f1: t.advanced.logistic.f1 }, t.advanced.test);
  const r = e.repeat; add("repeat", "rule", { precision: r.baseline.rule.precision, recall: r.baseline.rule.recall, f1: r.baseline.rule.f1 }, r.evaluatedExamples, r.limitedHistory ? "limited history" : "");
  add("repeat", "majority_paper", { f1: r.baseline.majorityPaper.f1 }, r.evaluatedExamples);
  for (const k of ["majorityRefined", "logistic", "gbc", "ruleOnMatched"]) if (r.advanced && r.advanced[k]) add("repeat", k, { precision: r.advanced[k].precision, recall: r.advanced[k].recall, f1: r.advanced[k].f1, rocAuc: r.advanced[k].rocAuc }, r.matchedExamples);
  const c = e.recommendation;
  add("recommendation", "paper_popularity", { precisionAt3: c.paperPopularityBaseline.precisionAt3, recallAt3: c.paperPopularityBaseline.recallAt3 }, c.paperPopularityBaseline.students, c.exploratory ? "exploratory" : "");
  for (const [k, v] of [["live_baseline", c.liveBaseline], ["advanced_hybrid", c.advancedHybrid]]) { add("recommendation", k, { precisionAt3: v.all.precisionAt3, recallAt3: v.all.recallAt3 }, v.all.students); add("recommendation", k + "_discovery", { precisionAt3: v.discovery.precisionAt3, recallAt3: v.discovery.recallAt3 }, v.discovery.students); }
  return rows;
}

module.exports = { mount, exportRows };

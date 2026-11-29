/* MODEL 1 — Queue waiting-time prediction.
 *
 * Research baseline (paper §III, Table I):
 *   T = minutes from placement to ready, Q = queue snapshot at placement, R = T/(Q+1)
 *   rate = median of up to 40 most recent eligible R values for the shop
 *   W = round((max(live queue, accepted active orders) + 1) × rate)
 *   Fallback when no eligible history: the shop's configured service time per position.
 *   Validation: each eligible order predicted from ≥3 earlier eligible orders of the same shop.
 *
 * Advanced (Layer 2): linear regression, gradient boosting (GBR), XGBoost-style boosting
 *   and random forest on features available at placement time, trained walk-forward on
 *   strictly earlier orders and evaluated on exactly the same orders as the baseline.
 */
"use strict";
const ml = require("./ml");
const M = require("./metrics");
const { istHour, istDow } = require("./prep");

const VERSION = { baseline: "queue-median-v1", advanced: "queue-ml-v1" };
const WINDOW = 40, MIN_VALIDATION = 3, LIMITED = 5;
/* Data-quality rule (documented deviation): a ready time under 30 s after placement is a
   batch status click, not service; such orders are excluded and counted in the audit. */
const MIN_SERVICE_MIN = Number(process.env.ANALYTICS_MIN_SERVICE_SECONDS ?? 30) / 60;
const MIN_TRAIN = 30;              // pooled earlier samples before an ML model may predict
const RETRAIN_GROWTH = 0.15;       // walk-forward: retrain when the training set grows ≥15% (min 10 rows)

/* eligible service samples: collected, valid queue snapshot, ready after placement */
function eligible(rows) {
  return rows.filter((r) => r.status === "collected" && r.placedAt && r.readyAt && r.readyAt - r.placedAt >= MIN_SERVICE_MIN * 60000
    && r.queueAt != null && Number.isInteger(r.queueAt) && r.queueAt >= 0 && r.queueAt <= 200)
    .map((r) => ({ ...r, T: (r.readyAt - r.placedAt) / 60000, R: (r.readyAt - r.placedAt) / 60000 / (r.queueAt + 1) }))
    .sort((a, b) => a.placedAt - b.placedAt);
}

function medianRate(samples) {
  const recent = samples.slice(-WINDOW);
  return { rate: M.median(recent.map((s) => s.R)), samples: recent.length };
}

/* live estimate shown to students */
function estimate(shop, samples, acceptedActive, { advanced = null } = {}) {
  if (shop.status === "closed") return { minutes: null, closed: true, source: "closed", queue: 0, effectiveQueue: 0, limitedHistory: false };
  const queue = Math.max(0, Number(shop.queue) || 0);
  const effectiveQueue = Math.max(queue, acceptedActive || 0);
  const { rate, samples: n } = medianRate(samples);
  let minutes, source, perPosition;
  if (rate != null) { perPosition = rate; minutes = Math.round((effectiveQueue + 1) * rate); source = "history_median"; }
  else { perPosition = Number(shop.avgServe) || 2; minutes = Math.round((effectiveQueue + 1) * perPosition); source = "configured_service_time"; }
  const out = {
    minutes, source, model: VERSION.baseline, perPositionMinutes: M.round(perPosition, 2), queue, acceptedActive: acceptedActive || 0,
    effectiveQueue, samples: n, limitedHistory: n < LIMITED, readyAt: Date.now() + minutes * 60000,
    congestion: effectiveQueue >= 8 || minutes >= 20 ? "high" : effectiveQueue >= 4 || minutes >= 10 ? "medium" : "low",
  };
  if (advanced && advanced.predict) {
    const v = advanced.predict({ effectiveQueue, queue, active: acceptedActive || 0, shopRate: rate ?? perPosition, avgServe: Number(shop.avgServe) || 2 });
    if (v != null && Number.isFinite(v)) {
      out.baselineMinutes = out.minutes;
      out.minutes = Math.max(0, Math.round(v)); out.source = "ml_" + advanced.kind; out.model = advanced.version;
      out.readyAt = Date.now() + out.minutes * 60000;
    }
  }
  return out;
}

/* features known at placement time only */
const FEATURES = ["effectiveQueue", "queueAt", "activeAt", "qty", "distinctItems", "isPrint", "printUnits", "color", "hour", "dow", "recentVolume", "shopRate", "avgServe"];
function features(r, earlierSameShop, allEarlierShopRows, avgServe) {
  const recent60 = allEarlierShopRows.filter((o) => o.placedAt >= r.placedAt - 3600e3 && o.placedAt < r.placedAt).length;
  const rate = earlierSameShop.length ? medianRate(earlierSameShop).rate : avgServe;
  return [
    Math.max(r.queueAt, r.activeAt || 0), r.queueAt, r.activeAt || 0, r.qty, r.items.length, r.type === "print" ? 1 : 0,
    r.type === "print" ? (r.pages || 1) * (r.copies || 1) : 0, r.color || 0, istHour(r.placedAt), istDow(r.placedAt), recent60, rate, avgServe,
  ];
}
const liveFeatureRow = (x, now = Date.now()) => [x.effectiveQueue, x.queue, x.active, 1, 1, 0, 0, 0, istHour(now), istDow(now), 0, x.shopRate, x.avgServe];

const CANDIDATES = {
  linear: () => ml.ridgeRegression({ lambda: 1 }),
  gbr: () => ml.gradientBoostingRegressor({ nEstimators: 120, learningRate: 0.05, maxDepth: 3, minSamplesLeaf: 3 }),
  xgb: () => ml.xgbRegressor({ nEstimators: 150, learningRate: 0.05, maxDepth: 3, lambda: 1, minChildWeight: 2, subsample: 0.9, colsample: 0.9 }),
  rf: () => ml.randomForestRegressor({ nEstimators: 60, maxDepth: 6, minSamplesLeaf: 3 }),
};

/* chronological evaluation on identical records.
   rows: all normalised orders. shops: map id → {avgServe}. */
function evaluate(rows, shops = {}) {
  const samples = eligible(rows);
  const byShop = new Map();
  const all = rows.filter((r) => r.placedAt).sort((a, b) => a.placedAt - b.placedAt);
  const records = [];
  // build feature rows: each eligible order uses only earlier data
  for (const s of samples) {
    const earlier = byShop.get(s.shop) || [];
    const avgServe = Number((shops[s.shop] || {}).avgServe) || 2;
    const shopRows = all.filter((o) => o.shop === s.shop && o.placedAt < s.placedAt);
    const eff = Math.max(s.queueAt, s.activeAt || 0);
    records.push({
      id: s.id, shop: s.shop, at: s.placedAt, actual: s.T, eligibleForBaseline: earlier.length >= MIN_VALIDATION,
      baseline: earlier.length >= MIN_VALIDATION ? Math.round((eff + 1) * medianRate(earlier).rate) : null,
      serviceTime: Math.round((eff + 1) * avgServe),
      x: features(s, earlier, shopRows, avgServe),
    });
    byShop.set(s.shop, [...earlier, s]);
  }
  // walk-forward ML predictions, pooled across shops, trained only on strictly earlier records
  const ml = {};
  for (const name of Object.keys(CANDIDATES)) {
    let model = null, trainedAt = -1;
    ml[name] = records.map((rec, i) => {
      const train = records.slice(0, i).filter((r) => r.at < rec.at);
      if (train.length < MIN_TRAIN) return null;
      if (!model || train.length - trainedAt >= Math.max(10, trainedAt * RETRAIN_GROWTH)) {
        model = CANDIDATES[name]().fit(train.map((r) => r.x), train.map((r) => r.actual));
        trainedAt = train.length;
      }
      return Math.max(0, Math.round(model.predictOne(rec.x)));
    });
  }
  // the evaluated set is the baseline-eligible set (paper definition)
  const evalIdx = records.map((r, i) => i).filter((i) => records[i].eligibleForBaseline);
  const pick = (arr) => evalIdx.map((i) => arr[i]);
  const actual = pick(records.map((r) => r.actual));
  const report = {
    model: "queue", versions: VERSION, eligibleSamples: samples.length,
    excludedOrders: rows.length - samples.length, evaluatedOrders: evalIdx.length,
    insufficientHistoryOrders: records.length - evalIdx.length,
    baseline: M.regression(actual, pick(records.map((r) => r.baseline))),
    serviceTimeFallback: M.regression(actual, pick(records.map((r) => r.serviceTime))),
    advanced: {}, perShop: [],
    points: evalIdx.slice(-200).map((i) => ({ at: records[i].at, shop: records[i].shop, actual: M.round(records[i].actual, 1), baseline: records[i].baseline, ...Object.fromEntries(Object.keys(ml).map((k) => [k, ml[k][i]])) })),
  };
  for (const name of Object.keys(ml)) {
    const preds = pick(ml[name]);
    const matched = preds.map((p, k) => k).filter((k) => preds[k] != null);
    report.advanced[name] = {
      missingPredictions: preds.length - matched.length,
      metrics: M.regression(matched.map((k) => actual[k]), matched.map((k) => preds[k])),
      baselineOnMatched: M.regression(matched.map((k) => actual[k]), matched.map((k) => records[evalIdx[k]].baseline)),
      pairedImprovementCI: pairedCI(matched.map((k) => ({ shop: records[evalIdx[k]].shop, base: Math.abs(actual[k] - records[evalIdx[k]].baseline), cand: Math.abs(actual[k] - preds[k]) }))),
    };
  }
  for (const shop of new Set(evalIdx.map((i) => records[i].shop))) {
    const idx = evalIdx.filter((i) => records[i].shop === shop);
    report.perShop.push({ shop, n: idx.length, baseline: M.regression(idx.map((i) => records[i].actual), idx.map((i) => records[i].baseline)) });
  }
  report.limitedHistory = evalIdx.length < 30;
  report.selection = select(report);
  return report;
}

/* mean paired reduction in absolute error (baseline − candidate), bootstrapped by shop */
function pairedCI(pairs) {
  if (!pairs.length) return null;
  const stat = (rs) => (rs.length ? M.mean(rs.map((r) => r.base - r.cand)) : null);
  return { meanReduction: M.round(stat(pairs)), ci95: M.clusterBootstrap(pairs, (r) => r.shop, stat, { minClusters: 3 }) };
}

/* an advanced model replaces the baseline only with a meaningful, supported improvement */
function select(report, { minN = 50, minRelative = 0.1 } = {}) {
  let best = null;
  for (const [name, a] of Object.entries(report.advanced)) {
    const n = a.metrics.n, base = a.baselineOnMatched.mae, mae = a.metrics.mae;
    if (n < minN || base == null || mae == null) continue;
    const ci = a.pairedImprovementCI && a.pairedImprovementCI.ci95;
    if ((base - mae) / base >= minRelative && (!ci || ci.low > 0) && (!best || mae < best.mae)) best = { name, mae };
  }
  return best
    ? { live: best.name, reason: `${best.name} reduced matched MAE by at least ${minRelative * 100}% over ≥${minN} orders.` }
    : { live: "baseline", reason: `No advanced model has shown a ≥${minRelative * 100}% matched-MAE improvement over ≥${minN} evaluated orders yet.` };
}

/* train the selected model on all eligible history for live inference */
function trainLive(rows, shops, name) {
  if (!CANDIDATES[name]) return null;
  const rep = { records: [] };
  const samples = eligible(rows), byShop = new Map();
  const all = rows.filter((r) => r.placedAt);
  for (const s of samples) {
    const earlier = byShop.get(s.shop) || [];
    const avgServe = Number((shops[s.shop] || {}).avgServe) || 2;
    rep.records.push({ x: features(s, earlier, all.filter((o) => o.shop === s.shop && o.placedAt < s.placedAt), avgServe), y: s.T });
    byShop.set(s.shop, [...earlier, s]);
  }
  if (rep.records.length < MIN_TRAIN) return null;
  const model = CANDIDATES[name]().fit(rep.records.map((r) => r.x), rep.records.map((r) => r.y));
  return { kind: name, version: VERSION.advanced + "-" + name, artifact: model.toJSON(), trainedOn: rep.records.length, features: FEATURES };
}

module.exports = { VERSION, WINDOW, MIN_VALIDATION, LIMITED, eligible, medianRate, estimate, evaluate, select, trainLive, liveFeatureRow, FEATURES };

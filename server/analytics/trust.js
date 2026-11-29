/* MODEL 3 — Trust score analysis and validation.
 *
 * The trust score itself is deterministic and NOT trained (server/index.js studentTrustProfile):
 *   score = clamp(80 + min(20, 2 × collected) − 10 × cancelled − 15 × missed, 0, 100)
 * It is stored on the order at placement (analytics.trustAtPlacement).
 *
 * Research baseline (paper §V): Pearson r between the score snapshot and the outcome
 *   (1 collected, 0 any other resolved outcome), collection rate by band 0–59, 60–79,
 *   80–89, 90–100. Fewer than 30 resolved orders = exploratory.
 * Improved validation: outcomes split into collected / customer cancellation / missed pickup /
 *   merchant rejection; Pearson repeated with merchant rejections excluded.
 * Advanced (separate from the score): logistic regression for collection probability,
 *   trained on behaviour known before placement, chronological holdout. Used only for
 *   aggregate research evaluation — never to block, price or rank students.
 */
"use strict";
const ml = require("./ml");
const M = require("./metrics");
const { RESOLVED, istHour } = require("./prep");

const VERSION = { baseline: "trust-pearson-v1", advanced: "trust-logistic-v1" };
const BANDS = [[0, 59], [60, 79], [80, 89], [90, 100]];
const EXPLORATORY = 30;
const OUTCOME = { collected: "collected", cancelled: "customer_cancellation", no_show: "missed_pickup", rejected: "merchant_rejection" };

function resolvedWithScore(rows) {
  return rows.filter((r) => RESOLVED.includes(r.status) && r.trustAt != null && r.placedAt).sort((a, b) => a.placedAt - b.placedAt);
}

function bandTable(rs) {
  return BANDS.map(([lo, hi]) => {
    const b = rs.filter((r) => r.trustAt >= lo && r.trustAt <= hi);
    const collected = b.filter((r) => r.status === "collected").length;
    const outcomes = Object.fromEntries(Object.values(OUTCOME).map((o) => [o, 0]));
    b.forEach((r) => { outcomes[OUTCOME[r.status] || "other"] = (outcomes[OUTCOME[r.status] || "other"] || 0) + 1; });
    return { band: `${lo}–${hi}`, resolved: b.length, collected, collectionRate: b.length ? M.round(collected / b.length) : null, outcomes, exploratory: b.length < EXPLORATORY };
  });
}

function correlation(rs) {
  const x = rs.map((r) => r.trustAt), y = rs.map((r) => (r.status === "collected" ? 1 : 0));
  const r = M.pearson(x, y);
  return {
    n: rs.length, pearsonR: M.round(r), exploratory: rs.length < EXPLORATORY,
    ci95: rs.length >= EXPLORATORY ? M.clusterBootstrap(rs, (o) => o.student, (s) => M.pearson(s.map((o) => o.trustAt), s.map((o) => (o.status === "collected" ? 1 : 0)))) : null,
  };
}

/* behaviour before placement only */
const FEATURES = ["trustAtPlacement", "priorOrders", "priorCollected", "priorCancelled", "priorMissed", "priorRejected", "daysSinceLastOrder", "orderTotal", "isPrint", "hour", "itemCount"];
function featureRows(rs, all) {
  const byStudent = new Map();
  all.filter((r) => r.placedAt).sort((a, b) => a.placedAt - b.placedAt).forEach((r) => { if (!byStudent.has(r.student)) byStudent.set(r.student, []); byStudent.get(r.student).push(r); });
  return rs.map((r) => {
    // prior outcomes must have been resolved before this placement
    const prior = (byStudent.get(r.student) || []).filter((o) => o.placedAt < r.placedAt && o.id !== r.id);
    const resolvedBefore = prior.filter((o) => o.resolvedAt ? o.resolvedAt < r.placedAt : false);
    const cnt = (s) => resolvedBefore.filter((o) => o.status === s).length;
    const last = prior.length ? prior[prior.length - 1].placedAt : null;
    return [r.trustAt, prior.length, cnt("collected"), cnt("cancelled"), cnt("no_show"), cnt("rejected"), last ? Math.min(90, (r.placedAt - last) / 864e5) : 90, r.total, r.type === "print" ? 1 : 0, istHour(r.placedAt), r.qty];
  });
}

function evaluate(rows) {
  const rs = resolvedWithScore(rows);
  const noReject = rs.filter((r) => r.status !== "rejected");
  const report = {
    model: "trust", versions: VERSION, scoreDefinition: "clamp(80 + min(20, 2×collected) − 10×cancelled − 15×missed, 0, 100); deterministic, not trained",
    resolvedOrders: rs.length, excludedWithoutSnapshot: rows.filter((r) => RESOLVED.includes(r.status) && r.trustAt == null).length,
    baseline: { allResolved: correlation(rs), bands: bandTable(rs) },
    improved: { excludingMerchantRejections: correlation(noReject), bands: bandTable(noReject), outcomeCounts: Object.fromEntries(Object.entries(OUTCOME).map(([s, o]) => [o, rs.filter((r) => r.status === s).length])) },
    exploratory: rs.length < EXPLORATORY,
    caution: "Observational association only. The score is not a cause of collection, and merchant rejections are not customer unreliability.",
  };
  report.advanced = logisticEvaluation(noReject, rows);
  return report;
}

/* chronological 70/30 holdout; label excludes merchant rejection (not the customer's action) */
function logisticEvaluation(rs, all) {
  const n = rs.length, cut = Math.floor(n * 0.7);
  const result = { model: "logistic_regression", label: "collected vs customer cancellation or missed pickup", features: FEATURES, split: "chronological 70/30" };
  if (n < 50) return { ...result, status: "insufficient_data", reason: `Needs ≥50 resolved orders with a trust snapshot; ${n} available.` };
  const X = featureRows(rs, all), y = rs.map((r) => (r.status === "collected" ? 1 : 0));
  const tr = { X: X.slice(0, cut), y: y.slice(0, cut) }, te = { X: X.slice(cut), y: y.slice(cut) };
  if (new Set(tr.y).size < 2 || new Set(te.y).size < 2) return { ...result, status: "insufficient_data", reason: "Training or test period contains only one outcome class." };
  const lr = ml.logisticRegression({ l2: 1 }).fit(tr.X, tr.y);
  const p = lr.predictProba(te.X);
  const scoreAsProb = te.X.map((r) => r[0] / 100); // the trust score itself, read as a probability
  return {
    ...result, status: "evaluated", train: tr.y.length, test: te.y.length, testFrom: rs[cut].placedAt,
    logistic: M.classification(te.y, p.map((v) => (v >= 0.5 ? 1 : 0)), p),
    trustScoreAsProbability: M.classification(te.y, scoreAsProb.map((v) => (v >= 0.5 ? 1 : 0)), scoreAsProb),
    coefficients: Object.fromEntries(FEATURES.map((f, j) => [f, M.round(lr.coefficients().weights[j])])),
  };
}

module.exports = { VERSION, BANDS, EXPLORATORY, evaluate, bandTable, correlation, resolvedWithScore, featureRows };

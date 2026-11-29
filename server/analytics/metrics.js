/* Evaluation metrics. Every function returns null (not 0) when the metric is undefined,
   so "no result" is never confused with a numerical zero. */
"use strict";
const { rng } = require("./ml");

const round = (x, d = 3) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
function median(a) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function regression(actual, pred) {
  const n = actual.length;
  if (!n) return { n: 0, mae: null, rmse: null, meanSignedError: null };
  const e = actual.map((y, i) => pred[i] - y);
  return { n, mae: round(mean(e.map(Math.abs))), rmse: round(Math.sqrt(mean(e.map((x) => x * x)))), meanSignedError: round(mean(e)) };
}

/* demand metrics: MAPE only over y > 0 (paper §IV) */
function forecast(actual, pred) {
  const base = regression(actual, pred);
  const nz = actual.map((y, i) => [y, pred[i]]).filter(([y]) => y > 0);
  const sumY = actual.reduce((s, y) => s + y, 0);
  return {
    ...base,
    mape: nz.length ? round(100 * mean(nz.map(([y, p]) => Math.abs(y - p) / y)), 2) : null,
    mapeSamples: nz.length,
    wape: sumY > 0 ? round((100 * actual.reduce((s, y, i) => s + Math.abs(y - pred[i]), 0)) / sumY, 2) : null,
  };
}

function confusion(actual, predicted) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  actual.forEach((y, i) => { const p = predicted[i]; if (p && y) tp++; else if (p && !y) fp++; else if (!p && y) fn++; else tn++; });
  return { tp, fp, fn, tn };
}
function classification(actual, predicted, proba) {
  const c = confusion(actual, predicted);
  const precision = c.tp + c.fp ? c.tp / (c.tp + c.fp) : null;
  const recall = c.tp + c.fn ? c.tp / (c.tp + c.fn) : null;
  const f1 = precision != null && recall != null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : precision != null && recall != null ? 0 : null;
  const out = { n: actual.length, confusion: c, precision: round(precision), recall: round(recall), f1: round(f1), accuracy: actual.length ? round((c.tp + c.tn) / actual.length) : null };
  if (proba) { out.rocAuc = round(rocAuc(actual, proba)); out.brier = round(brier(actual, proba)); out.calibration = calibration(actual, proba); }
  return out;
}
/* ROC-AUC by the rank (Mann-Whitney) formula, ties get average rank */
function rocAuc(y, p) {
  const pos = y.filter(Boolean).length, neg = y.length - pos;
  if (!pos || !neg) return null;
  const idx = p.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const rank = new Array(p.length);
  for (let i = 0; i < idx.length;) {
    let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) rank[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  const sumPos = y.reduce((s, v, i) => s + (v ? rank[i] : 0), 0);
  return (sumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}
const brier = (y, p) => (y.length ? mean(y.map((v, i) => (p[i] - v) ** 2)) : null);
function calibration(y, p, bins = 5) {
  const out = [];
  for (let b = 0; b < bins; b++) {
    const lo = b / bins, hi = (b + 1) / bins;
    const idx = p.map((v, i) => i).filter((i) => p[i] >= lo && (p[i] < hi || (b === bins - 1 && p[i] <= hi)));
    out.push({ bin: `${lo.toFixed(1)}–${hi.toFixed(1)}`, n: idx.length, meanPredicted: idx.length ? round(mean(idx.map((i) => p[i]))) : null, observedRate: idx.length ? round(mean(idx.map((i) => y[i]))) : null });
  }
  return out;
}

function pearson(x, y) {
  const n = x.length;
  if (n < 3) return null;
  const mx = mean(x), my = mean(y);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

/* Percentile bootstrap over clusters (shop or student) so repeated rows from one unit
   are resampled together. stat(rows) → number|null. Returns null when too few clusters. */
function clusterBootstrap(rows, clusterOf, stat, { reps = 500, minClusters = 5, seed = 3 } = {}) {
  const groups = new Map();
  rows.forEach((r) => { const k = clusterOf(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  const keys = [...groups.keys()];
  if (keys.length < minClusters) return null;
  const rand = rng(seed), vals = [];
  for (let b = 0; b < reps; b++) {
    const sample = [];
    for (let i = 0; i < keys.length; i++) sample.push(...groups.get(keys[Math.floor(rand() * keys.length)]));
    const v = stat(sample);
    if (v != null && Number.isFinite(v)) vals.push(v);
  }
  if (vals.length < reps / 2) return null;
  vals.sort((a, b) => a - b);
  return { low: round(vals[Math.floor(0.025 * vals.length)]), high: round(vals[Math.ceil(0.975 * vals.length) - 1]), clusters: keys.length, reps };
}

module.exports = { round, mean, median, regression, forecast, confusion, classification, rocAuc, brier, calibration, pearson, clusterBootstrap };

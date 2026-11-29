/* MODEL 4 — Repeat-customer prediction (30-day return).
 *
 * Research baseline (paper §VI): predict "returns" if ≥2 eligible orders in the prior 30 days
 *   or ≥1 in the prior 7 days. Eligible = collected food orders. Weekly cutoffs; a cutoff is
 *   evaluated only when its full 30-day outcome window has ended. <30 examples = limited.
 *   Paper majority baseline: majority class of the evaluation period (uses its labels).
 *   Refinement (documented): majority class taken from earlier, already-closed training
 *   cutoffs only, so the baseline cannot see future labels.
 *
 * Advanced (Layer 2): RFM features → logistic regression and gradient-boosting classifier.
 *   For cutoff c the model trains only on examples whose outcome windows closed by c
 *   (c' + 30 days ≤ c). All candidates are scored on the same examples.
 */
"use strict";
const ml = require("./ml");
const M = require("./metrics");

const VERSION = { baseline: "repeat-rf-rule-v1", advanced: "repeat-rfm-v1" };
const DAY = 864e5, HORIZON = 30 * DAY, WEEK = 7 * DAY, LIMITED = 30, MIN_TRAIN = 30;

const eligibleOrders = (rows) => rows.filter((r) => r.type === "food" && r.status === "collected" && r.placedAt && r.student).sort((a, b) => a.placedAt - b.placedAt);
const ruleSays = (prior, c) => prior.filter((o) => o.placedAt > c - 30 * DAY).length >= 2 || prior.some((o) => o.placedAt > c - 7 * DAY);

const FEATURES = ["recencyDays", "frequencyAll", "frequency30", "frequency7", "monetary", "avgOrderValue", "tenureDays", "meanIntervalDays", "distinctShops", "cancellationsBefore"];
function rfm(prior, c, cancels) {
  const last = prior[prior.length - 1].placedAt, firstAt = prior[0].placedAt;
  const spend = prior.reduce((s, o) => s + o.total, 0);
  const gaps = prior.slice(1).map((o, i) => (o.placedAt - prior[i].placedAt) / DAY);
  return [(c - last) / DAY, prior.length, prior.filter((o) => o.placedAt > c - 30 * DAY).length, prior.filter((o) => o.placedAt > c - 7 * DAY).length,
    spend, spend / prior.length, (c - firstAt) / DAY, gaps.length ? M.mean(gaps) : 60, new Set(prior.map((o) => o.shop)).size, cancels];
}

/* examples: one per (customer, weekly cutoff) with a complete outcome window */
function examples(rows, { now = Date.now(), shop = null } = {}) {
  const orders = eligibleOrders(rows).filter((o) => !shop || o.shop === shop);
  if (!orders.length) return [];
  const cancelled = rows.filter((r) => ["cancelled", "no_show"].includes(r.status) && r.placedAt && r.student);
  const byStudent = new Map();
  orders.forEach((o) => { if (!byStudent.has(o.student)) byStudent.set(o.student, []); byStudent.get(o.student).push(o); });
  const start = orders[0].placedAt + WEEK, out = [];
  for (let c = start; c + HORIZON <= now; c += WEEK) {
    for (const [student, list] of byStudent) {
      const prior = list.filter((o) => o.placedAt <= c);
      if (!prior.length) continue;
      const returned = list.some((o) => o.placedAt > c && o.placedAt <= c + HORIZON);
      const cancels = cancelled.filter((o) => o.student === student && o.placedAt <= c).length;
      out.push({ student, cutoff: c, label: returned ? 1 : 0, rule: ruleSays(prior, c) ? 1 : 0, x: rfm(prior, c, cancels) });
    }
  }
  return out;
}

function evaluate(rows, opts = {}) {
  const ex = examples(rows, opts);
  const cutoffs = [...new Set(ex.map((e) => e.cutoff))].sort((a, b) => a - b);
  const report = { model: "repeat", versions: VERSION, evaluatedExamples: ex.length, evaluatedCutoffs: cutoffs.length, customers: new Set(ex.map((e) => e.student)).size, limitedHistory: ex.length < LIMITED };
  const y = ex.map((e) => e.label);
  report.baseline = { rule: M.classification(y, ex.map((e) => e.rule)) };
  const maj = y.filter(Boolean).length * 2 >= y.length ? 1 : 0;
  report.baseline.majorityPaper = { predicts: maj, ...M.classification(y, y.map(() => maj)), note: "Majority class of the evaluation period (paper definition)." };

  // walk-forward: for each cutoff train only on examples whose windows closed by then
  const preds = { majorityRefined: [], logistic: [], gbc: [] }, probs = { logistic: [], gbc: [] };
  const evalRows = [];
  for (const c of cutoffs) {
    const train = ex.filter((e) => e.cutoff + HORIZON <= c);
    const test = ex.filter((e) => e.cutoff === c);
    const ok = train.length >= MIN_TRAIN && new Set(train.map((e) => e.label)).size === 2;
    let lr = null, gb = null;
    if (ok) {
      lr = ml.logisticRegression({ l2: 1 }).fit(train.map((e) => e.x), train.map((e) => e.label));
      gb = ml.gradientBoostingClassifier({ nEstimators: 60, maxDepth: 2, learningRate: 0.1 }).fit(train.map((e) => e.x), train.map((e) => e.label));
    }
    const trainMaj = train.length ? (train.filter((e) => e.label).length * 2 >= train.length ? 1 : 0) : null;
    for (const e of test) {
      evalRows.push(e);
      preds.majorityRefined.push(trainMaj);
      const pl = lr ? lr.predictProbaOne(e.x) : null, pg = gb ? gb.predictProbaOne(e.x) : null;
      probs.logistic.push(pl); probs.gbc.push(pg);
      preds.logistic.push(pl == null ? null : pl >= 0.5 ? 1 : 0); preds.gbc.push(pg == null ? null : pg >= 0.5 ? 1 : 0);
    }
  }
  // all candidates on the identical subset where every one could predict
  const idx = evalRows.map((e, i) => i).filter((i) => preds.logistic[i] != null && preds.gbc[i] != null && preds.majorityRefined[i] != null);
  const ys = idx.map((i) => evalRows[i].label);
  report.matchedExamples = idx.length;
  report.missingPredictions = evalRows.length - idx.length;
  report.advanced = idx.length ? {
    ruleOnMatched: M.classification(ys, idx.map((i) => evalRows[i].rule)),
    majorityRefined: { ...M.classification(ys, idx.map((i) => preds.majorityRefined[i])), note: "Majority class from earlier closed training cutoffs only (refinement of the paper)." },
    logistic: M.classification(ys, idx.map((i) => preds.logistic[i]), idx.map((i) => probs.logistic[i])),
    gbc: M.classification(ys, idx.map((i) => preds.gbc[i]), idx.map((i) => probs.gbc[i])),
  } : { status: "insufficient_data", reason: `Needs ≥${MIN_TRAIN} closed training examples with both outcomes before a cutoff.` };
  const best = report.advanced.logistic && ["logistic", "gbc"].map((k) => [k, report.advanced[k].f1]).filter(([, f]) => f != null).sort((a, b) => b[1] - a[1])[0];
  const ruleF1 = report.advanced.ruleOnMatched && report.advanced.ruleOnMatched.f1;
  report.selection = best && idx.length >= 100 && ruleF1 != null && best[1] - ruleF1 >= 0.05
    ? { live: best[0], reason: `${best[0]} F1 exceeded the rule by ≥0.05 on ≥100 matched examples.` }
    : { live: "baseline", reason: "No RFM classifier has beaten the recency-frequency rule by ≥0.05 F1 on ≥100 matched examples yet." };
  return report;
}

/* merchant aggregates (no individual students exposed) */
function shopTrends(rows, shopId, { now = Date.now(), weeks = 8, model = null } = {}) {
  const orders = eligibleOrders(rows).filter((o) => o.shop === shopId);
  const firstSeen = new Map();
  orders.forEach((o) => { if (!firstSeen.has(o.student)) firstSeen.set(o.student, o.placedAt); });
  const trend = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const from = now - (w + 1) * WEEK, to = now - w * WEEK;
    const inWeek = orders.filter((o) => o.placedAt > from && o.placedAt <= to);
    const students = new Set(inWeek.map((o) => o.student));
    let fresh = 0; students.forEach((s) => { if (firstSeen.get(s) > from) fresh++; });
    const windowClosed = to + HORIZON <= now;
    const retained = windowClosed ? [...students].filter((s) => orders.some((o) => o.student === s && o.placedAt > to && o.placedAt <= to + HORIZON)).length : null;
    trend.push({ weekEnding: to, customers: students.size, newCustomers: fresh, repeatCustomers: students.size - fresh, orders: inWeek.length, retained30d: retained, retentionRate: retained == null || !students.size ? null : M.round(retained / students.size) });
  }
  const byStudent = new Map();
  orders.forEach((o) => byStudent.set(o.student, (byStudent.get(o.student) || []).concat(o)));
  const current = [...byStudent.values()].filter((l) => l[l.length - 1].placedAt > now - 60 * DAY);
  const expected = model
    ? M.round(current.reduce((s, l) => s + model.predictProbaOne(rfm(l, now, 0)), 0), 1)
    : current.filter((l) => ruleSays(l, now)).length;
  const freq = { "1": 0, "2–3": 0, "4–9": 0, "10+": 0 };
  byStudent.forEach((l) => { const n = l.length; freq[n === 1 ? "1" : n <= 3 ? "2–3" : n <= 9 ? "4–9" : "10+"]++; });
  return { trend, totalCustomers: byStudent.size, purchaseFrequency: freq, expectedReturningNext30Days: expected, source: model ? VERSION.advanced : VERSION.baseline };
}

function trainLive(rows, kind = "logistic", opts = {}) {
  const ex = examples(rows, opts);
  if (ex.length < MIN_TRAIN || new Set(ex.map((e) => e.label)).size < 2) return null;
  const m = kind === "gbc" ? ml.gradientBoostingClassifier({ nEstimators: 60, maxDepth: 2 }) : ml.logisticRegression({ l2: 1 });
  m.fit(ex.map((e) => e.x), ex.map((e) => e.label));
  return { kind, version: VERSION.advanced + "-" + kind, artifact: m.toJSON(), trainedOn: ex.length, features: FEATURES };
}

module.exports = { VERSION, LIMITED, ruleSays, examples, evaluate, shopTrends, trainLive, rfm, FEATURES };

/* Unit tests for the five research baselines, sample-size rules, missing/invalid data,
   temporal leakage, and the advanced pipelines. Run: npm test (from server/). */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeOrder, audit, istDate } = require("../analytics/prep");
const Q = require("../analytics/queue");
const D = require("../analytics/demand");
const T = require("../analytics/trust");
const R = require("../analytics/repeat");
const REC = require("../analytics/recommend");
const M = require("../analytics/metrics");
const ml = require("../analytics/ml");
const { generate } = require("./synthetic");

const MIN = 60000, DAY = 864e5;
const BASE = Date.parse("2026-10-05T04:30:00Z"); // 10:00 IST, Monday
let seq = 0;
function order(o) {
  const placed = o.placed ?? BASE;
  return normalizeOrder({
    _id: o.id || "o" + seq++, vendorId: o.shop || "s1", studentId: o.student || "u1", status: o.status || "collected",
    data: { type: o.type || "food", items: o.items || [{ id: "i1", name: "Tea", qty: 1, price: 10 }], total: o.total ?? 10, createdAt: placed },
    analytics: o.noAnalytics ? undefined : { placedAt: placed, queueAtPlacement: o.queue ?? 0, acceptedActiveAtPlacement: o.active ?? 0, readyAt: o.ready === null ? null : placed + (o.ready ?? 5) * MIN, trustAtPlacement: o.trust ?? null, collectedAt: o.status === "collected" || !o.status ? placed + 10 * MIN : null, cancelledAt: o.status === "cancelled" ? placed + MIN : null },
  });
}

/* ---------------- metrics & ML ---------------- */
test("metrics follow the paper's worked examples (Tables III, IV, V)", () => {
  assert.equal(M.regression([20, 14, 30], [25, 11, 34]).mae, 4);
  const f = M.forecast([10, 0, 5, 12], [8, 2, 6, 10]);
  assert.equal(f.mae, 1.75); assert.equal(f.mape, 18.89); assert.equal(f.mapeSamples, 3);
  const y = [...Array(18).fill(1), ...Array(7).fill(0), ...Array(5).fill(1), ...Array(20).fill(0)];
  const p = [...Array(25).fill(1), ...Array(25).fill(0)];
  const c = M.classification(y, p);
  assert.deepEqual(c.confusion, { tp: 18, fp: 7, fn: 5, tn: 20 });
  assert.equal(c.precision, 0.72); assert.equal(c.recall, 0.783); assert.equal(c.f1, 0.75);
});
test("undefined metrics are null, never zero", () => {
  assert.equal(M.regression([], []).mae, null);
  assert.equal(M.forecast([0, 0], [1, 1]).mape, null);
  assert.equal(M.rocAuc([1, 1], [0.3, 0.6]), null);
  assert.equal(M.pearson([1, 2], [1, 0]), null);
});
test("JS models reproduce scikit-learn on the reference dataset", () => {
  const d = require("./fixtures/sklearn_reference.json");
  const maxd = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  assert.ok(maxd(ml.ridgeRegression({ lambda: 0 }).fit(d.X, d.y).predict(d.X), d.lin) < 1e-8);
  assert.ok(maxd(ml.gradientBoostingRegressor({ nEstimators: 50 }).fit(d.X, d.y).predict(d.X), d.gbr) < 1e-8);
  assert.ok(maxd(ml.logisticRegression({ l2: 1 }).fit(d.X, d.yc).predictProba(d.X), d.logit) < 1e-3);
});
test("model artifacts round-trip through JSON", () => {
  const X = [[1, 2], [2, 1], [3, 4], [4, 3], [5, 6], [6, 5]], y = [1, 2, 3, 4, 5, 6];
  for (const m of [ml.xgbRegressor({ nEstimators: 10 }), ml.randomForestRegressor({ nEstimators: 5 }), ml.ridgeRegression()]) {
    m.fit(X, y);
    const back = ml.fromJSON(JSON.parse(JSON.stringify(m.toJSON())));
    assert.deepEqual(back.predict(X), m.predict(X));
  }
});

/* ---------------- Model 1: queue ---------------- */
test("queue baseline: W = round((max(Q, accepted)+1) × median(R)) over ≤40 samples", () => {
  const rows = [5, 10, 15].map((ready, i) => order({ placed: BASE + i * MIN, queue: 0, ready })); // R = 5, 10, 15
  const s = Q.eligible(rows);
  assert.equal(Q.medianRate(s).rate, 10);
  const e = Q.estimate({ status: "open", queue: 2, avgServe: 3 }, s, 4);
  assert.equal(e.effectiveQueue, 4); assert.equal(e.minutes, 50); assert.equal(e.source, "history_median");
  assert.equal(e.limitedHistory, true);
  const many = Array.from({ length: 60 }, (_, i) => order({ placed: BASE + i * MIN, queue: 1, ready: i < 20 ? 100 : 4 }));
  assert.equal(Q.medianRate(Q.eligible(many)).rate, 2, "only the 40 most recent samples are used");
});
test("queue: fallback to configured service time, closed shops show no estimate", () => {
  const e = Q.estimate({ status: "open", queue: 3, avgServe: 2 }, [], 0);
  assert.equal(e.source, "configured_service_time"); assert.equal(e.minutes, 8);
  const c = Q.estimate({ status: "closed", queue: 5, avgServe: 2 }, [], 3);
  assert.equal(c.minutes, null); assert.equal(c.closed, true);
});
test("queue: rejected, cancelled, uncollected and invalid snapshots are excluded", () => {
  const rows = [
    order({ status: "rejected" }), order({ status: "cancelled" }), order({ status: "no_show" }),
    order({ queue: -1 }), order({ queue: 2.5 }), order({ ready: null }), order({ noAnalytics: true }), order({ queue: 1, ready: 4 }),
  ];
  assert.equal(Q.eligible(rows).length, 1);
});
test("queue validation needs ≥3 earlier samples and never uses later orders", () => {
  const rows = Array.from({ length: 6 }, (_, i) => order({ placed: BASE + i * 10 * MIN, queue: 0, ready: 5 + i }));
  const rep = Q.evaluate(rows, { s1: { avgServe: 2 } });
  assert.equal(rep.evaluatedOrders, 3);
  assert.equal(rep.insufficientHistoryOrders, 3);
  // 4th order: earlier R = 5,6,7 → median 6 ⇒ prediction 6 (not influenced by later 8, 9, 10)
  assert.equal(rep.points[0].baseline, 6);
});

/* ---------------- Model 2: demand ---------------- */
test("demand baseline: same-weekday mean with zero days, ≥2 matching weekdays, IST dates", () => {
  // collected on Mondays: 4 then 6 units; Tuesdays and other days zero
  const mon = (w) => BASE + w * 7 * DAY;
  const rows = [order({ placed: mon(0), items: [{ id: "i1", name: "Tea", qty: 4, price: 10 }] }), order({ placed: mon(1), items: [{ id: "i1", name: "Tea", qty: 6, price: 10 }] }),
    order({ placed: mon(1) + DAY, status: "rejected", items: [{ id: "i1", name: "Tea", qty: 9, price: 10 }] })];
  const S = D.series(rows, "s1", { today: istDate(mon(2)) });
  assert.equal(S.dates[0], "2026-10-05");
  assert.equal(S.items[0].units["2026-10-12"], 6);
  assert.equal(S.items[0].units["2026-10-13"], 0, "rejected order is not a sale; zero day kept");
  const idx = S.dates.indexOf(istDate(mon(2)));
  assert.equal(D.sameWeekdayMean(S.items[0].units, S.dates, idx).value, 5);
  const idx2 = S.dates.indexOf("2026-10-13");
  assert.equal(D.sameWeekdayMean(S.items[0].units, S.dates, idx2).value, null, "fewer than 2 matching weekdays → no forecast");
});
test("demand: 23:30 UTC order lands on the next India date", () => {
  assert.equal(istDate(Date.parse("2026-10-05T19:00:00Z")), "2026-10-06");
});
test("demand: print jobs excluded and limited history flagged", () => {
  const rows = [order({ type: "print" }), order({})];
  const rep = D.evaluate(rows, ["s1"], { today: istDate(BASE + 3 * DAY) });
  assert.equal(rep.limitedHistory, true);
  assert.equal(D.series(rows, "s1", { today: istDate(BASE) }).items.length, 1);
});

/* ---------------- Model 3: trust ---------------- */
test("trust: Pearson, bands, exploratory flag and rejection-excluded variant", () => {
  const rows = [
    order({ trust: 95 }), order({ trust: 92 }), order({ trust: 85 }), order({ trust: 70, status: "cancelled" }),
    order({ trust: 50, status: "no_show" }), order({ trust: 90, status: "rejected" }), order({ status: "collected" }),
  ];
  const rep = T.evaluate(rows);
  assert.equal(rep.resolvedOrders, 6); assert.equal(rep.excludedWithoutSnapshot, 1);
  assert.equal(rep.exploratory, true);
  const b90 = rep.baseline.bands.find((b) => b.band === "90–100");
  assert.equal(b90.resolved, 3); assert.equal(b90.collected, 2); assert.equal(b90.outcomes.merchant_rejection, 1);
  assert.equal(rep.improved.excludingMerchantRejections.n, 5);
  assert.ok(rep.improved.excludingMerchantRejections.pearsonR > rep.baseline.allResolved.pearsonR);
  assert.equal(rep.advanced.status, "insufficient_data");
});
test("trust features only use outcomes resolved before placement", () => {
  const a = order({ id: "a", placed: BASE, status: "no_show", trust: 80 });
  a.resolvedAt = BASE + 5 * DAY;                         // resolved after b was placed
  const b = order({ id: "b", placed: BASE + DAY, trust: 80 });
  const [fb] = T.featureRows([b], [a, b]);
  assert.equal(fb[1], 1, "a counts as a prior order"); assert.equal(fb[4], 0, "but its missed pickup was not yet known");
});

/* ---------------- Model 4: repeat ---------------- */
test("repeat rule: ≥2 orders in 30 days or ≥1 in 7 days", () => {
  const c = BASE + 40 * DAY;
  assert.equal(R.ruleSays([{ placedAt: c - 20 * DAY }, { placedAt: c - 10 * DAY }], c), true);
  assert.equal(R.ruleSays([{ placedAt: c - 3 * DAY }], c), true);
  assert.equal(R.ruleSays([{ placedAt: c - 20 * DAY }], c), false);
});
test("repeat: only cutoffs with a complete 30-day window are evaluated", () => {
  const rows = [order({ placed: BASE }), order({ placed: BASE + 20 * DAY })];
  const now = BASE + 50 * DAY;
  const ex = R.examples(rows, { now });
  assert.ok(ex.length > 0);
  for (const e of ex) assert.ok(e.cutoff + 30 * DAY <= now);
  assert.equal(R.evaluate(rows, { now }).limitedHistory, true);
});

/* ---------------- Model 5: recommendations ---------------- */
test("recommendation score S = 3F + ln(1+P) + B and filtering", () => {
  const now = BASE + 10 * DAY;
  const rows = [order({ student: "u1", placed: BASE, items: [{ id: "a", name: "A", qty: 2, price: 10 }] }), order({ student: "u2", placed: BASE, items: [{ id: "b", name: "B", qty: 5, price: 10 }] })];
  const st = REC.stats(rows, now);
  const s = REC.baselineScores(st, normalizeOrder({ _id: "x", studentId: "u1", data: {} }).student, ["s1|a", "s1|b"], now);
  const a = s.find((r) => r.key === "s1|a");
  assert.ok(Math.abs(a.score - (6 + Math.log(3) + (1 - 10 / 30))) < 1e-9);
  const vendors = [{ id: "s1", name: "S", status: "open", menu: [{ id: "a", name: "A", inStock: false }, { id: "b", name: "B", inStock: true }] }, { id: "s2", name: "C", status: "closed", menu: [{ id: "z", name: "Z", inStock: true }] }];
  const live = REC.liveSections(rows, vendors, a && st.byStudent.keys().next().value, { now });
  assert.deepEqual(live.recommendedForYou.map((r) => r.itemId), ["b"], "out-of-stock and closed-shop items removed");
});
test("recommendation evaluation holds out the latest order with no future data", () => {
  const rows = [
    order({ student: "u1", placed: BASE, items: [{ id: "a", name: "A", qty: 1 }] }),
    order({ student: "u2", placed: BASE + DAY, items: [{ id: "b", name: "B", qty: 1 }] }),
    order({ student: "u1", placed: BASE + 2 * DAY, items: [{ id: "b", name: "B", qty: 1 }] }),
    order({ student: "u3", placed: BASE + 3 * DAY, items: [{ id: "c", name: "C", qty: 9 }] }), // after held-out → must not be recommended
  ];
  const rep = REC.evaluate(rows);
  assert.equal(rep.evaluatedStudents, 1);
  assert.equal(rep.paperPopularityBaseline.precisionAt3, 1);
  assert.equal(rep.exploratory, true);
});

/* ---------------- audit & full pipeline on synthetic data ---------------- */
test("orders recorded with the app-dev field names are understood the same way", () => {
  const placed = BASE;
  const r = normalizeOrder({ _id: "m1", vendorId: "s1", studentId: "u1", status: "collected", createdAt: new Date(placed),
    data: { type: "food", items: [], createdAt: placed, queueAtPlacement: 3, readyAt: placed + 8 * MIN, collectedAt: placed + 12 * MIN, student: { trust: { score: 88 } } } });
  assert.equal(r.queueAt, 3); assert.equal(r.readyAt, placed + 8 * MIN); assert.equal(r.trustAt, 88);
  assert.equal(Q.eligible([r])[0].R, 2);
});
test("audit counts missing, invalid and duplicate records", () => {
  const rows = [order({ id: "d" }), order({ id: "d" }), order({ ready: null }), order({ queue: -2 }), order({ noAnalytics: true })];
  const a = audit(rows);
  assert.equal(a.duplicateOrderIds, 1); assert.equal(a.collectedWithoutReadyTime, 2); assert.equal(a.invalidQueueSnapshot, 1); assert.equal(a.missingQueueSnapshot, 1);
});
test("advanced pipelines train and evaluate on identical chronological records (SYNTHETIC)", { timeout: 120000 }, () => {
  const { shops, orders } = generate({ days: 120, students: 40 });
  const rows = orders.map((o) => normalizeOrder(o));
  const q = Q.evaluate(rows, Object.fromEntries(shops.map((s) => [s.id, s])));
  assert.ok(q.evaluatedOrders > 50);
  for (const k of ["linear", "gbr", "xgb", "rf"]) assert.equal(q.advanced[k].metrics.n + q.advanced[k].missingPredictions, q.evaluatedOrders);
  const d = D.evaluate(rows, shops.map((s) => s.id), { today: istDate(Date.parse("2026-11-20T12:00:00Z")) });
  assert.ok(d.evaluatedItemDays > 100 && d.advanced.xgb.onMatched.n === d.matchedItemDays);
  const t = T.evaluate(rows);
  assert.equal(t.advanced.status, "evaluated");
  const r = R.evaluate(rows, { now: Date.parse("2026-11-20T12:00:00Z") });
  assert.ok(r.matchedExamples > 0);
  const rec = REC.evaluate(rows);
  assert.ok(rec.evaluatedStudents >= 20);
  assert.equal(audit(rows).syntheticRecords, rows.length);
});

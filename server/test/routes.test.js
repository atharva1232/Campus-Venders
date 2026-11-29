/* API integration tests for the analytics routes: authorisation, merchant isolation,
   synthetic-data exclusion, prediction logging, retraining and aggregate-only export.
   Uses an in-memory MongoDB stand-in (test/fakeMongo.js). */
"use strict";
process.env.ANALYTICS_START_DELAY_MS = "999999999";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { fakeDb } = require("./fakeMongo");
const Events = require("../analytics/events");
const { generate } = require("./synthetic");

const C = fakeDb(["orders", "vendors", "students", "stockEvents", "modelArtifacts", "predictions", "evaluations", "auditLog"]);
const STUDENTS = { u1: { _id: "u1", email: "student@gmail.com" }, admin: { _id: "adm", email: "boss@gmail.com" }, optout: { _id: "u9", email: "x@gmail.com", prefs: { personalise: false } } };
const fail = (res, status, error) => res.status(status).json({ error });
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch((e) => { console.error(e); fail(res, 500, "err"); });
const loadStudent = async (req) => STUDENTS[req.get("x-test-student")] || null;
const hooks = { orderEvent: () => {} };
const ctx = {
  C, hooks, fail, wrap, loadStudent, ADMIN_EMAIL: "boss@gmail.com", canonicalGmail: (e) => String(e).toLowerCase(),
  needStudent: async (req, res) => (await loadStudent(req)) || (fail(res, 401, "sign in"), null),
  needVendor: async (req, res) => { const v = await C.vendors.findOne({ _id: req.get("x-test-vendor") || "none" }); if (!v) fail(res, 401, "shop login"); return v; },
};
const app = express(); app.use(express.json());
const api = require("../analytics/routes").mount(app, ctx);
let server, base;
const call = async (method, p, { student, vendor, body } = {}) => {
  const r = await fetch(base + p, { method, headers: { "content-type": "application/json", ...(student ? { "x-test-student": student } : {}), ...(vendor ? { "x-test-vendor": vendor } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json, text };
};

test.before(async () => {
  await C.vendors.insertMany([
    { _id: "shopA", data: { name: "Shop A", status: "open", queue: 2, avgServe: 3, menu: [{ id: "a1", name: "Tea", price: 10, inStock: true }, { id: "a2", name: "Bun", price: 20, inStock: false }] } },
    { _id: "shopB", data: { name: "Shop B", status: "closed", queue: 4, avgServe: 2, menu: [{ id: "b1", name: "Dosa", price: 50, inStock: true }] } },
  ]);
  const t0 = Date.now() - 20 * 864e5;
  const real = (i, shop, item, student, ready) => ({ _id: "r" + i, vendorId: shop, studentId: student, status: "collected", createdAt: new Date(t0 + i * 864e5 / 4),
    data: { type: "food", items: [{ id: item, name: item, qty: 1, price: 10 }], total: 10, createdAt: t0 + i * 864e5 / 4 },
    analytics: { placedAt: new Date(t0 + i * 864e5 / 4), queueAtPlacement: 1, acceptedActiveAtPlacement: 0, trustAtPlacement: 90, readyAt: new Date(t0 + i * 864e5 / 4 + ready * 60000), collectedAt: new Date(t0 + i * 864e5 / 4 + 9e5) } });
  for (let i = 0; i < 12; i++) await C.orders.insertOne(real(i, "shopA", "a1", i % 2 ? "u1" : "u2", 8));
  for (let i = 12; i < 16; i++) await C.orders.insertOne(real(i, "shopB", "b1", "u3", 30));
  // synthetic rows must be ignored by production analytics
  for (const o of generate({ days: 10, students: 5 }).orders.slice(0, 30)) await C.orders.insertOne({ ...o, vendorId: "shopA" });
  server = app.listen(0); await new Promise((r) => server.once("listening", r));
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => server.close());

test("waits: history median for open shops, nothing for closed shops, synthetic excluded", async () => {
  const r = await call("GET", "/api/analytics/waits");
  assert.equal(r.status, 200);
  const a = r.json.waits.shopA, b = r.json.waits.shopB;
  assert.equal(a.source, "history_median"); assert.equal(a.samples, 12, "30 synthetic orders were not counted");
  assert.equal(a.perPositionMinutes, 4); assert.equal(a.minutes, 12); // R = 8/(1+1) = 4; (2+1)×4
  assert.equal(b.minutes, null); assert.equal(b.closed, true);
});

test("recommendations: popularity for guests, history for students, opt-out respected, stock filter", async () => {
  const guest = await call("GET", "/api/analytics/recommendations");
  assert.equal(guest.json.newCustomer, true);
  assert.deepEqual(guest.json.recommendedForYou.map((x) => x.itemId), ["a1"], "out-of-stock a2 and closed shopB removed");
  const me = await call("GET", "/api/analytics/recommendations", { student: "u1" });
  assert.equal(me.json.newCustomer, false); assert.match(me.json.recommendedForYou[0].reason, /You've ordered this/);
  assert.equal(me.json.orderAgain[0].itemId, "a1");
  const off = await call("GET", "/api/analytics/recommendations", { student: "optout" });
  assert.equal(off.json.personalised, false);
});

test("preferences require a signed-in student and a boolean", async () => {
  assert.equal((await call("PUT", "/api/analytics/preferences", { body: { personalise: false } })).status, 401);
  assert.equal((await call("PUT", "/api/analytics/preferences", { student: "u1", body: { personalise: "no" } })).status, 400);
});

test("merchant analytics: login required and data isolated to the merchant's shop", async () => {
  assert.equal((await call("GET", "/api/vendor/analytics")).status, 401);
  const a = await call("GET", "/api/vendor/analytics", { vendor: "shopA" });
  assert.equal(a.status, 200);
  assert.equal(a.json.queue.eligibleSamples, 12);
  assert.equal(a.json.sales.collectedOrders, 12, "only shop A's real collected orders");
  assert.ok(a.json.forecast.items.every((i) => i.id === "a1"));
  assert.equal(a.json.trust.exploratory, true);
  assert.equal(JSON.stringify(a.json).includes("u1"), false, "no student identifiers leak to merchants");
  const f = await call("GET", "/api/vendor/analytics?from=2000-01-01&to=2000-01-03", { vendor: "shopA" });
  assert.equal(f.json.sales.collectedOrders, 0); assert.equal(f.json.sales.daily.length, 3);
});

test("research endpoints are administrator-only", async () => {
  assert.equal((await call("GET", "/api/research/summary")).status, 403);
  assert.equal((await call("GET", "/api/research/summary", { student: "u1" })).status, 403);
  assert.equal((await call("POST", "/api/research/retrain", { student: "u1" })).status, 403);
  assert.equal((await call("GET", "/api/research/export?format=csv", { student: "u1" })).status, 403);
});

test("retrain runs the worker pipeline; export is aggregate-only", { timeout: 60000 }, async () => {
  const r = await call("POST", "/api/research/retrain", { student: "admin" });
  assert.equal(r.status, 200, r.text);
  const s = await call("GET", "/api/research/summary", { student: "admin" });
  assert.equal(s.json.evaluation.audit.totalOrders, 16, "synthetic orders excluded from the audit too");
  assert.equal(s.json.evaluation.audit.syntheticRecords, 0);
  assert.equal(s.json.models.queue.live, "queue-median-v1", "baseline stays live with limited data");
  const csv = await call("GET", "/api/research/export?format=csv", { student: "admin" });
  assert.match(csv.text.split("\n")[0], /^model,variant,metric,value,n,note$/);
  assert.equal(/u1|u2|u3|p_[0-9a-f]{16}/.test(csv.text), false, "no student identifiers in exports");
  assert.equal(C.auditLog.docs.filter((d) => d.action.startsWith("research.")).length >= 2, true);
});

test("prediction log stores the estimate at placement and the error when ready", async () => {
  const placedAt = new Date(Date.now() - 10 * 60000);
  await C.orders.insertOne({ _id: "live1", vendorId: "shopA", studentId: "u1", status: "placed", data: { type: "food", items: [], createdAt: placedAt.getTime() }, analytics: { placedAt, queueAtPlacement: 2 } });
  hooks.orderEvent("shopA", { orderId: "live1", status: "placed" });
  await new Promise((r) => setTimeout(r, 300));
  const p = await C.predictions.findOne({ orderId: "live1" });
  assert.equal(p.model, "queue"); assert.equal(p.predicted, 12); assert.equal(p.layer, "baseline");
  await C.orders.updateOne({ _id: "live1" }, Events.withStatusEvent({ $set: { status: "ready" } }, "ready"));
  hooks.orderEvent("shopA", { orderId: "live1", status: "ready" });
  await new Promise((r) => setTimeout(r, 300));
  const done = await C.predictions.findOne({ orderId: "live1" });
  assert.ok(Math.abs(done.actual - 10) < 0.2); assert.ok(Math.abs(done.error - 2) < 0.2);
  const o = await C.orders.findOne({ _id: "live1" });
  assert.equal(o.analytics.statusHistory.at(-1).status, "ready");
});

test("placement snapshot records queue, accepted orders and trust without touching existing fields", async () => {
  await C.orders.insertOne({ _id: "acc1", vendorId: "shopA", status: "accepted", data: {} });
  const snap = await Events.placementSnapshot(C, { _id: "shopA", data: { queue: 3, status: "busy" } }, 85);
  assert.equal(snap.queueAtPlacement, 3); assert.equal(snap.acceptedActiveAtPlacement, 1); assert.equal(snap.trustAtPlacement, 85);
  const bad = await Events.placementSnapshot(C, { _id: "shopA", data: { queue: "x" } }, undefined);
  assert.equal(bad.queueAtPlacement, null); assert.equal(bad.trustAtPlacement, null);
  const n = await Events.logStockChanges(C, "shopA", [{ id: "a1", inStock: true }], [{ id: "a1", name: "Tea", inStock: false }]);
  assert.equal(n, 1);
});

/* Shared preprocessing: turns raw MongoDB order documents (old and new) into one
   normalised shape, converts times to India local calendar dates, and audits data quality.
   Older orders recorded before analytics events existed are kept; each model decides
   whether they qualify (e.g. no ready time → not a queue sample, but still a sale). */
"use strict";
const crypto = require("crypto");

const IST_MS = 330 * 60000;          // Asia/Kolkata is UTC+05:30 all year (no DST)
const DAY = 864e5;
const RESOLVED = ["collected", "rejected", "cancelled", "no_show"];
const ACTIVE = ["placed", "accepted", "ready"];

const istDate = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istDow = (ms) => new Date(ms + IST_MS).getUTCDay();
const istHour = (ms) => new Date(ms + IST_MS).getUTCHours();
const dateMs = (d) => Date.parse(d + "T00:00:00Z") - IST_MS;          // IST midnight as epoch ms
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const dowOfDate = (d) => new Date(d + "T00:00:00Z").getUTCDay();

const toMs = (v) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v) || null);
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

function pseudonym(studentId, salt) {
  if (!studentId) return null;
  return "p_" + crypto.createHmac("sha256", salt || "campus-vendors-analytics").update(String(studentId)).digest("hex").slice(0, 16);
}

/* raw MongoDB order → normalised analytics row */
function normalizeOrder(o, salt) {
  const a = o.analytics || {}, d = o.data || {};
  const placedAt = toMs(a.placedAt) ?? toMs(d.createdAt) ?? toMs(o.createdAt);
  const trustLegacy = d.student && d.student.trust && num(d.student.trust.score); // app orders saved the profile at placement
  const items = (Array.isArray(d.items) ? d.items : []).map((it) => ({
    id: it.id ? String(it.id) : null, name: String(it.name || ""), qty: Math.max(0, num(it.qty) || 0), price: num(it.price) || 0, cat: it.cat || null,
  }));
  const p = d.print || null;
  return {
    id: String(o._id), shop: String(o.vendorId || d.vendorId || ""), student: pseudonym(o.studentId || (d.student && d.student.id), salt),
    type: d.type === "print" ? "print" : "food", status: o.status,
    // field names used by the app-dev analytics (data.queueAtPlacement, data.readyAt, data.collectedAt) are read as fallbacks
    placedAt, acceptedAt: toMs(a.acceptedAt), readyAt: toMs(a.readyAt) ?? toMs(d.readyAt), collectedAt: toMs(a.collectedAt) ?? toMs(d.collectedAt),
    resolvedAt: toMs(a.collectedAt) ?? toMs(d.collectedAt) ?? toMs(a.rejectedAt) ?? toMs(a.cancelledAt) ?? toMs(a.noShowAt) ?? null,
    queueAt: num(a.queueAtPlacement) ?? num(d.queueAtPlacement), activeAt: num(a.acceptedActiveAtPlacement), trustAt: num(a.trustAtPlacement) ?? trustLegacy ?? null,
    items, qty: items.reduce((s, i) => s + i.qty, 0), total: num(d.subtotal) ?? num(d.total) ?? 0,
    pages: p ? num(p.pages) : null, copies: p ? num(p.copies) : null, color: p ? (p.color === "color" ? 1 : 0) : null,
    hasAnalytics: !!o.analytics, synthetic: !!o.synthetic,
  };
}

/* data-quality audit (paper §IX "Validity, Data Quality, and Robustness") */
function audit(rows, now = Date.now()) {
  const ids = new Map(), names = new Map();
  let implausibleReady = 0, dup = 0, missingPlaced = 0, missingReady = 0, missingQueue = 0, invalidQueue = 0, staleUnresolved = 0, itemsNoId = 0, missingTrust = 0, synthetic = 0;
  for (const r of rows) {
    if (r.synthetic) synthetic++;
    ids.set(r.id, (ids.get(r.id) || 0) + 1);
    if (!r.placedAt) missingPlaced++;
    if (r.status === "collected" && !r.readyAt) missingReady++;
    if (r.readyAt && r.placedAt && r.readyAt - r.placedAt < 30000) implausibleReady++;
    if (r.queueAt == null) missingQueue++;
    else if (r.queueAt < 0 || !Number.isInteger(r.queueAt) || r.queueAt > 200) invalidQueue++;
    if (RESOLVED.includes(r.status) && r.trustAt == null) missingTrust++;
    if (ACTIVE.includes(r.status) && r.placedAt && now - r.placedAt > DAY) staleUnresolved++;
    for (const it of r.type === "food" ? r.items : []) {
      if (!it.id) { itemsNoId++; continue; }
      const k = r.shop + "|" + it.id;
      if (!names.has(k)) names.set(k, new Set());
      names.get(k).add(it.name.trim().toLowerCase());
    }
  }
  for (const n of ids.values()) if (n > 1) dup += n - 1;
  const renamed = [...names.values()].filter((s) => s.size > 1).length;
  const placed = rows.map((r) => r.placedAt).filter(Boolean);
  return {
    totalOrders: rows.length, duplicateOrderIds: dup, missingPlacementTime: missingPlaced,
    collectedWithoutReadyTime: missingReady, readyWithin30Seconds: implausibleReady, missingQueueSnapshot: missingQueue, invalidQueueSnapshot: invalidQueue,
    resolvedWithoutTrustSnapshot: missingTrust, unresolvedOlderThan24h: staleUnresolved,
    foodItemsWithoutStableId: itemsNoId, itemIdsWithChangedNames: renamed, syntheticRecords: synthetic,
    withAnalyticsEvents: rows.filter((r) => r.hasAnalytics).length,
    observationPeriod: placed.length ? { from: istDate(Math.min(...placed)), to: istDate(Math.max(...placed)) } : null,
  };
}

module.exports = { IST_MS, DAY, RESOLVED, ACTIVE, istDate, istDow, istHour, dateMs, addDays, dowOfDate, toMs, pseudonym, normalizeOrder, audit };

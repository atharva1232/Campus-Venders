/* Research-grade event recording. Adds an `analytics` sub-document to orders without
   changing any existing field, so old records and the mobile API stay compatible.
     placedAt, queueAtPlacement, acceptedActiveAtPlacement, trustAtPlacement,
     acceptedAt, readyAt, collectedAt, rejectedAt, cancelledAt, noShowAt, statusHistory[] */
"use strict";

const STATUS_FIELD = { accepted: "acceptedAt", ready: "readyAt", collected: "collectedAt", rejected: "rejectedAt", cancelled: "cancelledAt", no_show: "noShowAt" };

async function placementSnapshot(col, vendorRow, trustScore, session) {
  const now = new Date();
  const q = Number(vendorRow.data && vendorRow.data.queue);
  const accepted = await col.orders.countDocuments({ vendorId: vendorRow._id, status: "accepted" }, session ? { session } : undefined);
  return {
    placedAt: now,
    queueAtPlacement: Number.isInteger(q) && q >= 0 ? q : null,
    acceptedActiveAtPlacement: accepted,
    trustAtPlacement: Number.isFinite(trustScore) ? trustScore : null,
    shopStatusAtPlacement: (vendorRow.data && vendorRow.data.status) || null,
    statusHistory: [{ status: "placed", at: now }],
  };
}

/* merge into an existing update document */
function withStatusEvent(update, status) {
  const at = new Date();
  const field = STATUS_FIELD[status];
  return {
    ...update,
    $set: { ...(update.$set || {}), ...(field ? { ["analytics." + field]: at } : {}) },
    $push: { ...(update.$push || {}), "analytics.statusHistory": { status, at } },
  };
}

/* stock changes → stock_events, so demand analysis can tell "sold out" from "no demand" */
async function logStockChanges(col, vendorId, oldMenu, newMenu) {
  const before = new Map((oldMenu || []).map((m) => [String(m.id), m.inStock !== false]));
  const events = [];
  for (const m of newMenu || []) {
    const now = m.inStock !== false, was = before.get(String(m.id));
    if (was === undefined || was !== now) events.push({ shop: vendorId, item: String(m.id), name: m.name, inStock: now, price: m.price, at: new Date() });
  }
  if (events.length) await col.stockEvents.insertMany(events);
  return events.length;
}

module.exports = { STATUS_FIELD, placementSnapshot, withStatusEvent, logStockChanges };

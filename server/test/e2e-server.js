/* Runs the REAL server/index.js against the in-memory MongoDB stand-in (tests only),
   for browser end-to-end tests in environments without a MongoDB binary. */
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const DB = require("../db");
const { fakeDb } = require("./fakeMongo");
DB.connect = async () => {
  const names = ["students", "blockedEmails", "loginCodes", "sessions", "vendors", "vendorApplications", "vendorAdminActions", "vendorDeletions", "orders", "printFiles", "noShows", "feedback", "counters", "loginEvents", "rateLimits", "stockEvents", "modelArtifacts", "predictions", "evaluations", "auditLog"];
  Object.assign(DB.col, fakeDb(names));
  const sb = { window: { SEED_VENDORS: [] } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "..", "js", "data.js"), "utf8"), sb);
  for (const v of sb.window.SEED_VENDORS) await DB.col.vendors.insertOne({ _id: v.id, nameKey: DB.nameKey(v.name), pincode: String(v.pincode || "560059"), phone: String(v.phone || ""), data: { ...v, ratings: [], updatedAt: Date.now() }, createdAt: new Date() });
  return DB.col;
};
DB.transaction = (fn) => fn(undefined);
DB.ping = async () => true;

/* Local demo: ANALYTICS_DEMO_SYNTHETIC=1 also seeds menus and labelled synthetic orders. */
if (process.env.ANALYTICS_DEMO_SYNTHETIC === "1") {
  const { generate } = require("./synthetic");
  const origConnect = DB.connect;
  DB.connect = async () => {
    await origConnect();
    const ids = (await DB.col.vendors.find({}).toArray()).slice(0, 3).map((v) => v._id);
    const { shops, orders } = generate({ days: 120, students: 60, end: Date.now() - 3600e3 });
    const map = Object.fromEntries(shops.map((s, i) => [s.id, ids[i]]));
    for (const s of shops) await DB.col.vendors.updateOne({ _id: map[s.id] }, { $set: { "data.menu": s.menu, "data.avgServe": s.avgServe, "data.queue": s.queue, "data.status": s.status === "busy" ? "busy" : "open", ...(s.print ? { "data.print": { ...s.print, doubleSidedDiscount: 0.2, binding: 30 } } : {}) } });
    for (const o of orders) await DB.col.orders.insertOne({ ...o, vendorId: map[o.vendorId], data: { ...o.data, vendorId: map[o.vendorId] } });
    console.log(`demo: ${orders.length} SYNTHETIC orders seeded for shops ${ids.join(", ")}`);
    return DB.col;
  };
}

const { app } = require("../index.js");
DB.connect().then(() => app.listen(Number(process.env.PORT) || 10066, "127.0.0.1", () => console.log("e2e server on", process.env.PORT)));

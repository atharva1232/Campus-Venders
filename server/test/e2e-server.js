/* Runs the REAL server/index.js against the in-memory MongoDB stand-in (tests only),
   for browser end-to-end tests in environments without a MongoDB binary. */
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const DB = require("../db");
const { fakeDb } = require("./fakeMongo");
DB.connect = async () => {
  const names = ["students", "blockedEmails", "loginCodes", "sessions", "vendors", "vendorApplications", "orders", "printFiles", "noShows", "feedback", "counters", "loginEvents", "rateLimits", "stockEvents", "modelArtifacts", "predictions", "evaluations", "auditLog"];
  Object.assign(DB.col, fakeDb(names));
  const sb = { window: { SEED_VENDORS: [] } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "..", "js", "data.js"), "utf8"), sb);
  for (const v of sb.window.SEED_VENDORS) await DB.col.vendors.insertOne({ _id: v.id, nameKey: DB.nameKey(v.name), pincode: String(v.pincode || "560059"), phone: String(v.phone || ""), data: { ...v, ratings: [], updatedAt: Date.now() }, createdAt: new Date() });
  return DB.col;
};
DB.transaction = (fn) => fn(undefined);
DB.ping = async () => true;
const { app } = require("../index.js");
DB.connect().then(() => app.listen(Number(process.env.PORT) || 10066, "127.0.0.1", () => console.log("e2e server on", process.env.PORT)));

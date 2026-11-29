/* Runs the full evaluation + training pipeline off the main thread so the API stays
   responsive. Input: normalised rows, shops, stock events. Output: reports + live artifacts. */
"use strict";
const { parentPort, workerData } = require("worker_threads");
const { audit, istDate } = require("./prep");
const Q = require("./queue"), D = require("./demand"), T = require("./trust"), R = require("./repeat"), REC = require("./recommend");

function run({ rows, shops, stockEvents, now }) {
  const shopMap = Object.fromEntries(shops.map((s) => [s.id, s]));
  const started = Date.now();
  const reports = {
    audit: audit(rows, now),
    queue: Q.evaluate(rows, shopMap),
    demand: D.evaluate(rows, shops.map((s) => s.id), { today: istDate(now), stockEvents }),
    trust: T.evaluate(rows),
    repeat: R.evaluate(rows, { now }),
    recommendation: REC.evaluate(rows),
  };
  // train only the models the evaluation selected; the baselines need no training
  const artifacts = {};
  if (reports.queue.selection.live !== "baseline") artifacts.queue = Q.trainLive(rows, shopMap, reports.queue.selection.live);
  if (reports.repeat.selection.live !== "baseline") artifacts.repeat = R.trainLive(rows, reports.repeat.selection.live, { now });
  return { reports, artifacts, durationMs: Date.now() - started };
}

if (parentPort) {
  try { parentPort.postMessage({ ok: true, result: run(workerData) }); }
  catch (e) { parentPort.postMessage({ ok: false, error: e.stack || String(e) }); }
}
module.exports = { run };

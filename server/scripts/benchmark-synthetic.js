/* Offline pipeline benchmark on SYNTHETIC data (never touches a database).
   Purpose: check that training, inference and evaluation run end to end and that model
   selection behaves sensibly. Results are NOT real-world accuracy and must not be reported
   as such. Usage: npm run analytics:benchmark [-- --days 120 --students 60] */
"use strict";
const { normalizeOrder } = require("../analytics/prep");
const { run } = require("../analytics/worker");
const { generate } = require("../test/synthetic");

const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const { shops, orders } = generate({ days: arg("days", 120), students: arg("students", 60), seed: arg("seed", 1) });
const end = Math.max(...orders.map((o) => o.data.createdAt)) + 864e5;
const out = run({ rows: orders.map((o) => normalizeOrder(o)), shops, stockEvents: [], now: end });
const r = out.reports;
console.log("=== SYNTHETIC BENCHMARK — not real-world accuracy ===");
console.log(`orders ${r.audit.totalOrders} · ${out.durationMs} ms`);
console.log("queue MAE  baseline", r.queue.baseline.mae, "| service-time", r.queue.serviceTimeFallback.mae, "|", Object.entries(r.queue.advanced).map(([k, v]) => `${k} ${v.metrics.mae} (baseline on same ${v.baselineOnMatched.mae})`).join(" | "), "→ live:", r.queue.selection.live);
console.log("demand MAE matched: baseline", r.demand.advanced.xgb.baselineOnMatched.mae, "|", Object.entries(r.demand.advanced).map(([k, v]) => `${k} ${v.onMatched.mae}`).join(" | "), "→ live:", r.demand.selection.live);
console.log("trust r all", r.trust.baseline.allResolved.pearsonR, "| excl. rejections", r.trust.improved.excludingMerchantRejections.pearsonR, "| logistic AUC", r.trust.advanced.logistic && r.trust.advanced.logistic.rocAuc, "vs score AUC", r.trust.advanced.trustScoreAsProbability && r.trust.advanced.trustScoreAsProbability.rocAuc);
const ra = r.repeat.advanced;
console.log("repeat F1 rule", ra.ruleOnMatched && ra.ruleOnMatched.f1, "| majority(train)", ra.majorityRefined && ra.majorityRefined.f1, "| logistic", ra.logistic && ra.logistic.f1, "| gbc", ra.gbc && ra.gbc.f1, "→ live:", r.repeat.selection.live);
console.log("rec P@3 popularity", r.recommendation.paperPopularityBaseline.precisionAt3, "| baseline", r.recommendation.liveBaseline.all.precisionAt3, "| hybrid", r.recommendation.advancedHybrid.all.precisionAt3, "→ live:", r.recommendation.selection.live);

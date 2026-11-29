/* MODEL 2 — Sales and demand forecasting.
 *
 * Research baseline (paper §IV): for item i and target date d, ŷ = mean of units sold on
 *   earlier dates with the same India-local weekday. Horizon 7 days (sum of daily values).
 *   Walk-forward validation over up to the latest 56 dates; a target is scored only with ≥2
 *   earlier matching weekdays. Zero-sales days count from the shop's first collected food
 *   order. Only collected food orders are sales.
 *
 * Advanced (Layer 2), on identical item-dates: 7-day moving average, simple exponential
 *   smoothing, and XGBoost-style boosting on lag/rolling/calendar/price features trained
 *   only on dates before the target.
 *
 * Sensitivity variant (kept separate from the paper baseline): "active days" excludes dates
 *   on which the shop received no orders at all (probably closed) and item-dates marked
 *   unavailable by recorded stock events. Observed sales on out-of-stock days are censored
 *   demand, so they are not used as training targets in that variant.
 */
"use strict";
const ml = require("./ml");
const M = require("./metrics");
const { istDate, addDays, dowOfDate } = require("./prep");

const VERSION = { baseline: "demand-weekday-mean-v1", advanced: "demand-ml-v1" };
const HORIZON = 7, WINDOW = 56, MIN_MATCHING = 2, LIMITED_DATES = 14, ES_ALPHA = 0.3;

/* daily unit series per item for one shop */
function series(rows, shopId, { today = istDate(Date.now()), stockEvents = [] } = {}) {
  const shopRows = rows.filter((r) => r.shop === shopId && r.placedAt);
  const sales = shopRows.filter((r) => r.type === "food" && r.status === "collected");
  if (!sales.length) return { dates: [], items: [], activeDates: new Set(), first: null };
  const first = istDate(Math.min(...sales.map((r) => r.placedAt)));
  const dates = [];
  for (let d = first; d <= today; d = addDays(d, 1)) dates.push(d);
  const items = new Map();
  for (const r of sales) for (const it of r.items) {
    const key = it.id || "name:" + it.name.toLowerCase();
    if (!items.has(key)) items.set(key, { id: key, name: it.name, price: it.price, units: Object.fromEntries(dates.map((d) => [d, 0])) });
    const rec = items.get(key), d = istDate(r.placedAt);
    if (d in rec.units) rec.units[d] += it.qty;
    rec.name = it.name; rec.price = it.price;
  }
  const activeDates = new Set(shopRows.map((r) => istDate(r.placedAt)));
  const unavailable = new Set(stockEvents.filter((e) => e.shop === shopId && e.inStock === false).map((e) => e.item + "|" + istDate(e.at)));
  return { dates, items: [...items.values()], activeDates, unavailable, first };
}

const sameWeekdayMean = (units, dates, idx) => {
  const dow = dowOfDate(dates[idx]);
  const prior = dates.slice(0, idx).filter((d) => dowOfDate(d) === dow).map((d) => units[d]);
  return { value: prior.length >= MIN_MATCHING ? M.mean(prior) : null, matching: prior.length, anyValue: prior.length ? M.mean(prior) : null };
};
const movingAverage = (units, dates, idx, k = 7) => (idx >= k ? M.mean(dates.slice(idx - k, idx).map((d) => units[d])) : null);
function expSmoothing(units, dates, idx, alpha = ES_ALPHA) {
  if (idx < 2) return null;
  let level = units[dates[0]];
  for (let i = 1; i < idx; i++) level = alpha * units[dates[i]] + (1 - alpha) * level;
  return level;
}
function featureRow(units, dates, idx, price) {
  const v = (k) => (idx - k >= 0 ? units[dates[idx - k]] : 0);
  const win = (k) => M.mean(dates.slice(Math.max(0, idx - k), idx).map((d) => units[d])) ?? 0;
  const dow = dowOfDate(dates[idx]);
  return [v(1), v(7), win(7), win(28), sameWeekdayMean(units, dates, idx).anyValue ?? 0, dow, dow === 0 || dow === 6 ? 1 : 0, price || 0];
}
const FEATURES = ["lag1", "lag7", "rolling7", "rolling28", "sameWeekdayMean", "weekday", "weekend", "price"];

function evaluateShop(rows, shopId, opts = {}) {
  const S = series(rows, shopId, opts);
  const out = { shop: shopId, calendarDates: S.dates.length, items: S.items.length, limitedHistory: S.dates.length < LIMITED_DATES, records: [] };
  if (!S.dates.length) return out;
  const startIdx = Math.max(0, S.dates.length - WINDOW);
  // ML: one pooled model per target date, trained on all item-dates strictly before it
  const training = (idx) => {
    const X = [], y = [];
    for (const it of S.items) for (let j = 1; j < idx; j++) { X.push(featureRow(it.units, S.dates, j, it.price)); y.push(it.units[S.dates[j]]); }
    return { X, y };
  };
  let model = null, modelIdx = -1;
  for (let idx = startIdx; idx < S.dates.length; idx++) {
    const date = S.dates[idx];
    if (idx - modelIdx >= 7 || !model) {           // weekly retrain keeps evaluation affordable
      const { X, y } = training(idx);
      model = X.length >= 60 ? ml.xgbRegressor({ nEstimators: 80, maxDepth: 3, learningRate: 0.1, lambda: 1, minChildWeight: 2 }).fit(X, y) : null;
      modelIdx = idx;
    }
    for (const it of S.items) {
      const b = sameWeekdayMean(it.units, S.dates, idx);
      if (b.value == null) continue;                  // paper: needs ≥2 earlier matching weekdays
      out.records.push({
        date, item: it.id, name: it.name, actual: it.units[date], baseline: b.value,
        movingAverage: movingAverage(it.units, S.dates, idx), expSmoothing: expSmoothing(it.units, S.dates, idx),
        xgb: model ? Math.max(0, model.predictOne(featureRow(it.units, S.dates, idx, it.price))) : null,
        activeDay: S.activeDates.has(date), unavailable: S.unavailable.has(it.id + "|" + date),
      });
    }
  }
  return out;
}

function summarize(records, key) {
  const ok = records.filter((r) => r[key] != null);
  return { missingPredictions: records.length - ok.length, metrics: M.forecast(ok.map((r) => r.actual), ok.map((r) => r[key])) };
}

function evaluate(rows, shopIds, opts = {}) {
  const shops = shopIds.map((s) => evaluateShop(rows, s, opts));
  const records = shops.flatMap((s) => s.records.map((r) => ({ ...r, shop: s.shop })));
  const report = {
    model: "demand", versions: VERSION, evaluatedItemDays: records.length,
    calendarDates: Math.max(0, ...shops.map((s) => s.calendarDates)),
    baseline: summarize(records, "baseline"), advanced: {}, sensitivity: {}, perShop: [],
  };
  // advanced models compared on the item-days where every candidate produced a forecast
  const matched = records.filter((r) => ["movingAverage", "expSmoothing", "xgb"].every((k) => r[k] != null));
  report.matchedItemDays = matched.length;
  for (const k of ["movingAverage", "expSmoothing", "xgb"]) {
    report.advanced[k] = { ...summarize(records, k), baselineOnMatched: M.forecast(matched.map((r) => r.actual), matched.map((r) => r.baseline)), onMatched: M.forecast(matched.map((r) => r.actual), matched.map((r) => r[k])) };
  }
  const active = records.filter((r) => r.activeDay && !r.unavailable);
  report.sensitivity.activeDaysOnly = { note: "Excludes dates with no shop orders and item-days recorded as out of stock.", baseline: summarize(active, "baseline") };
  for (const s of shops) report.perShop.push({ shop: s.shop, calendarDates: s.calendarDates, items: s.items, limitedHistory: s.limitedHistory, baseline: summarize(s.records, "baseline").metrics });
  report.limitedHistory = report.calendarDates < LIMITED_DATES;
  const series = new Map();
  records.forEach((r) => { const e = series.get(r.date) || { date: r.date, actual: 0, baseline: 0, xgb: 0, n: 0 }; e.actual += r.actual; e.baseline += r.baseline; e.xgb += r.xgb ?? r.baseline; e.n++; series.set(r.date, e); });
  report.points = [...series.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).map((p) => ({ ...p, baseline: M.round(p.baseline, 2), xgb: M.round(p.xgb, 2) }));
  const xa = report.advanced.xgb;
  report.selection = xa.onMatched.n >= 100 && xa.baselineOnMatched.mae && (xa.baselineOnMatched.mae - xa.onMatched.mae) / xa.baselineOnMatched.mae >= 0.1
    ? { live: "xgb", reason: "XGBoost-style model reduced matched MAE by ≥10% over ≥100 item-days." }
    : { live: "baseline", reason: "Advanced forecasts have not yet shown a ≥10% matched-MAE improvement over ≥100 item-days." };
  return report;
}

/* live 7-day forecast and planning view for one shop */
function forecastShop(rows, shop, { useXgb = false, today = istDate(Date.now()), stockEvents = [] } = {}) {
  const S = series(rows, shop.id, { today, stockEvents });
  const menu = new Map((shop.menu || []).map((m) => [String(m.id), m]));
  const days = Array.from({ length: HORIZON }, (_, k) => addDays(today, k + 1));
  let model = null;
  if (useXgb && S.dates.length) {
    const X = [], y = [];
    for (const it of S.items) for (let j = 1; j < S.dates.length; j++) { X.push(featureRow(it.units, S.dates, j, it.price)); y.push(it.units[S.dates[j]]); }
    if (X.length >= 60) model = ml.xgbRegressor({ nEstimators: 80, maxDepth: 3, learningRate: 0.1, lambda: 1, minChildWeight: 2 }).fit(X, y);
  }
  const last28 = S.dates.slice(-28);
  const items = S.items.map((it) => {
    const ext = { ...it.units }, extDates = [...S.dates];
    const daily = days.map((d) => {
      extDates.push(d); ext[d] = 0;
      const idx = extDates.length - 1;
      const b = sameWeekdayMean(ext, extDates, idx);
      const v = model ? Math.max(0, model.predictOne(featureRow(ext, extDates, idx, it.price))) : b.anyValue;
      ext[d] = v ?? 0;   // recursive: later lags use earlier forecasts
      return { date: d, units: v == null ? null : M.round(v, 2), matchingWeekdays: b.matching };
    });
    const m = menu.get(it.id);
    const total = daily.every((x) => x.units == null) ? null : M.round(daily.reduce((s, x) => s + (x.units || 0), 0), 1);
    const sold28 = last28.reduce((s, d) => s + it.units[d], 0);
    const tomorrow = daily[0].units;
    const resid = sameWeekdaySd(it.units, S.dates, dowOfDate(days[0]));
    return {
      id: it.id, name: it.name, sevenDayUnits: total, daily, soldLast28Days: sold28,
      inStock: m ? m.inStock !== false : null, onMenu: !!m,
      suggestedPrepTomorrow: tomorrow == null ? null : Math.ceil(tomorrow + (resid || 0)),
      warning: m && m.inStock === false && total > 0 ? "Out of stock, but demand is expected this week." : null,
      censoredDays: last28.filter((d) => S.unavailable.has(it.id + "|" + d)).length,
    };
  }).sort((a, b) => (b.sevenDayUnits || 0) - (a.sevenDayUnits || 0));
  const hours = new Array(24).fill(0);
  rows.filter((r) => r.shop === shop.id && r.status === "collected" && r.type === "food").forEach((r) => { hours[new Date(r.placedAt + 330 * 60000).getUTCHours()] += r.qty; });
  const hourTotal = hours.reduce((a, b) => a + b, 0);
  return {
    model: model ? VERSION.advanced : VERSION.baseline, horizonDays: HORIZON, calendarDates: S.dates.length, limitedHistory: S.dates.length < LIMITED_DATES,
    days, items, bestSellers: items.slice().sort((a, b) => b.soldLast28Days - a.soldLast28Days).slice(0, 5).map((i) => ({ name: i.name, units: i.soldLast28Days })),
    peakHours: hourTotal >= 20 ? hours.map((u, h) => ({ hour: h, units: u })).filter((x) => x.units).sort((a, b) => b.units - a.units).slice(0, 3) : null,
    stockLevelsTracked: false,
    note: "Forecasts count observed sales. When an item was out of stock, true demand may have been higher. Stock quantities are not recorded, so overstock cannot be measured yet.",
  };
}
function sameWeekdaySd(units, dates, dow) {
  const v = dates.filter((d) => dowOfDate(d) === dow).map((d) => units[d]);
  if (v.length < 3) return null;
  const m = M.mean(v);
  return Math.sqrt(M.mean(v.map((x) => (x - m) ** 2)));
}

module.exports = { VERSION, HORIZON, WINDOW, MIN_MATCHING, LIMITED_DATES, series, sameWeekdayMean, movingAverage, expSmoothing, evaluate, evaluateShop, forecastShop, FEATURES };

/* Small, explainable baselines for Campus Vendors research analytics.
   All metrics are descriptive; sparse history is reported rather than hidden. */
const DAY = 86_400_000;
const INDIA_OFFSET = 330 * 60_000;
const memo = new Map();

function fingerprint(orders) {
  let hash = 2166136261;
  for (const order of orders) {
    const data = order.data || {};
    const fields = [order._id, order.vendorId, order.studentId, order.status, timestamp(order.createdAt), timestamp(data.readyAt), timestamp(data.collectedAt),
      data.queueAtPlacement, data.student?.trust?.score, data.total, data.type,
      ...(data.items || []).flatMap(item => [item.id, item.name, item.qty])].join('|');
    for (let i = 0; i < fields.length; i += 1) { hash ^= fields.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  }
  return `${orders.length}:${(hash >>> 0).toString(36)}`;
}
function memoized(key, produce, ttlMs = 60_000) {
  const entry = memo.get(key);
  if (entry && Date.now() - entry.at < ttlMs) return entry.value;
  const value = produce();
  memo.delete(key); memo.set(key, { at: Date.now(), value });
  while (memo.size > 100) memo.delete(memo.keys().next().value);
  return value;
}

const timestamp = value => {
  const n = Number(value instanceof Date ? value.getTime() : value);
  return Number.isFinite(n) && n > 0 ? n : NaN;
};
const median = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const mean = values => values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : null;
const businessDate = at => new Date(at + INDIA_OFFSET).toISOString().slice(0, 10);
const actualReadyMinutes = order => {
  const start = timestamp(order.data?.createdAt ?? order.createdAt);
  // Training targets must be the ready transition, not collection or an arbitrary update.
  const end = timestamp(order.data?.readyAt);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? (end - start) / 60_000 : null;
};

// Small in-process CART gradient boosting implementation for numeric tabular data.
// Shallow trees and bounded rounds keep per-request compute predictable on Render.
function regressionTree(X, residuals, depth = 0, maxDepth = 2) {
  const avg = mean(residuals) || 0;
  if (depth >= maxDepth || X.length < 8) return { value: avg };
  let best = null;
  const total = residuals.reduce((s, v) => s + v * v, 0);
  for (let feature = 0; feature < X[0].length; feature += 1) {
    const values = [...new Set(X.map(row => row[feature]).filter(Number.isFinite))].sort((a, b) => a - b);
    if (values.length < 2) continue;
    const stride = Math.max(1, Math.floor(values.length / 12));
    for (let i = stride; i < values.length; i += stride) {
      const threshold = (values[i - 1] + values[i]) / 2;
      const left = [], right = [];
      X.forEach((row, index) => (row[feature] <= threshold ? left : right).push(residuals[index]));
      if (left.length < 3 || right.length < 3) continue;
      const loss = group => group.reduce((s, v) => s + v * v, 0) - group.reduce((s, v) => s + v, 0) ** 2 / group.length;
      const gain = total - loss(left) - loss(right);
      if (!best || gain > best.gain) best = { feature, threshold, gain };
    }
  }
  if (!best || best.gain < 1e-8) return { value: avg };
  const leftIdx = [], rightIdx = [];
  X.forEach((row, i) => (row[best.feature] <= best.threshold ? leftIdx : rightIdx).push(i));
  return { feature: best.feature, threshold: best.threshold,
    left: regressionTree(leftIdx.map(i => X[i]), leftIdx.map(i => residuals[i]), depth + 1, maxDepth),
    right: regressionTree(rightIdx.map(i => X[i]), rightIdx.map(i => residuals[i]), depth + 1, maxDepth) };
}
function treeValue(tree, row) {
  while (tree.feature != null) tree = row[tree.feature] <= tree.threshold ? tree.left : tree.right;
  return tree.value;
}
function fitGradientBoosting(X, y, rounds = 28, rate = 0.08) {
  if (!X.length || X.length !== y.length) return null;
  const initial = mean(y), predictions = y.map(() => initial), trees = [];
  for (let round = 0; round < rounds; round += 1) {
    const residuals = y.map((value, i) => value - predictions[i]);
    const tree = regressionTree(X, residuals);
    trees.push(tree);
    predictions.forEach((value, i) => { predictions[i] = value + rate * treeValue(tree, X[i]); });
  }
  return { initial, rate, trees };
}
function predictGradientBoosting(model, row) {
  if (!model) return null;
  return model.trees.reduce((value, tree) => value + model.rate * treeValue(tree, row), model.initial);
}
function xgbTree(X, gradients, hessians, depth = 0, maxDepth = 2, lambda = 1, gamma = 0.01) {
  const sum = indexes => ({ g: indexes.reduce((s, i) => s + gradients[i], 0), h: indexes.reduce((s, i) => s + hessians[i], 0) });
  const all = X.map((_, i) => i), root = sum(all);
  if (depth >= maxDepth || X.length < 8) return { value: -root.g / (root.h + lambda) };
  let best = null;
  for (let feature = 0; feature < X[0].length; feature += 1) {
    const values = [...new Set(X.map(row => row[feature]).filter(Number.isFinite))].sort((a, b) => a - b);
    const stride = Math.max(1, Math.floor(values.length / 12));
    for (let i = stride; i < values.length; i += stride) {
      const threshold = (values[i - 1] + values[i]) / 2;
      const left = [], right = [];
      X.forEach((row, index) => (row[feature] <= threshold ? left : right).push(index));
      if (left.length < 4 || right.length < 4) continue;
      const l = sum(left), r = sum(right);
      const gain = 0.5 * (l.g ** 2 / (l.h + lambda) + r.g ** 2 / (r.h + lambda) - root.g ** 2 / (root.h + lambda)) - gamma;
      if (!best || gain > best.gain) best = { feature, threshold, gain };
    }
  }
  if (!best || best.gain <= 0) return { value: -root.g / (root.h + lambda) };
  const leftIdx = [], rightIdx = [];
  X.forEach((row, i) => (row[best.feature] <= best.threshold ? leftIdx : rightIdx).push(i));
  return { feature: best.feature, threshold: best.threshold,
    left: xgbTree(leftIdx.map(i => X[i]), leftIdx.map(i => gradients[i]), leftIdx.map(i => hessians[i]), depth + 1, maxDepth, lambda, gamma),
    right: xgbTree(rightIdx.map(i => X[i]), rightIdx.map(i => gradients[i]), rightIdx.map(i => hessians[i]), depth + 1, maxDepth, lambda, gamma) };
}
function fitXgbStyle(X, y, rounds = 32, rate = 0.08) {
  if (!X.length || X.length !== y.length) return null;
  const initial = mean(y), predictions = y.map(() => initial), trees = [];
  for (let round = 0; round < rounds; round += 1) {
    const gradients = predictions.map((p, i) => p - y[i]), hessians = predictions.map(() => 1);
    const tree = xgbTree(X, gradients, hessians);
    trees.push(tree);
    predictions.forEach((value, i) => { predictions[i] = value + rate * treeValue(tree, X[i]); });
  }
  return { initial, rate, trees };
}
function fitLogistic(X, y, steps = 800, rate = 0.08, l2 = 0.03) {
  if (!X.length || X.length !== y.length) return null;
  const dimensions = X[0].length, weights = Array(dimensions + 1).fill(0);
  const sigmoid = z => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
  for (let step = 0; step < steps; step += 1) {
    const gradient = Array(dimensions + 1).fill(0);
    X.forEach((row, i) => {
      const p = sigmoid(weights[0] + row.reduce((sum, v, j) => sum + v * weights[j + 1], 0));
      const error = p - y[i]; gradient[0] += error;
      row.forEach((v, j) => { gradient[j + 1] += error * v; });
    });
    weights.forEach((w, j) => { weights[j] -= rate * ((gradient[j] / X.length) + (j ? l2 * w : 0)); });
  }
  return { weights, sigmoid };
}
function logisticProbability(model, row) {
  if (!model) return null;
  return model.sigmoid(model.weights[0] + row.reduce((sum, v, i) => sum + v * model.weights[i + 1], 0));
}
function binaryMetrics(rows) {
  if (!rows.length) return { samples: 0, precision: null, recall: null, f1: null, auc: null, brier: null };
  const tp = rows.filter(r => r.p >= 0.5 && r.y).length, fp = rows.filter(r => r.p >= 0.5 && !r.y).length;
  const fn = rows.filter(r => r.p < 0.5 && r.y).length;
  const precision = tp + fp ? tp / (tp + fp) : 0, recall = tp + fn ? tp / (tp + fn) : 0;
  const positives = rows.filter(r => r.y), negatives = rows.filter(r => !r.y);
  let wins = 0;
  positives.forEach(pos => negatives.forEach(neg => { wins += pos.p > neg.p ? 1 : pos.p === neg.p ? 0.5 : 0; }));
  return { samples: rows.length, precision: +precision.toFixed(3), recall: +recall.toFixed(3),
    f1: +(precision + recall ? 2 * precision * recall / (precision + recall) : 0).toFixed(3),
    auc: positives.length && negatives.length ? +(wins / (positives.length * negatives.length)).toFixed(3) : null,
    brier: +(mean(rows.map(r => (r.p - Number(r.y)) ** 2))).toFixed(3) };
}

function queueEstimate(orders, queueCount, fallbackMinutes = 2) {
  const completed = orders.map(order => ({ order, actual: actualReadyMinutes(order) }))
    .filter(row => row.order.status === 'collected' && row.order.data?.queueAtPlacement != null && row.actual > 0 && row.actual <= 240)
    .sort((a, b) => timestamp(a.order.createdAt) - timestamp(b.order.createdAt));
  const samples = completed.map(({ order, actual }) => actual / (Math.max(0, Number(order.data.queueAtPlacement) || 0) + 1));
  const perPosition = median(samples.slice(-40));
  const perOrderMinutes = perPosition ?? Math.max(1, Math.min(60, Number(fallbackMinutes) || 2));
  const count = Math.max(0, Math.min(200, Number(queueCount) || 0));
  // Accepted orders are work currently in the queue; rejected ones were never served.
  // Their elapsed time is excluded from service-time training and live work-in-progress.
  const activeAccepted = orders.filter(order => order.status === 'accepted').length;
  const rejected = orders.filter(order => order.status === 'rejected').length;
  const effectiveQueue = Math.max(count, activeAccepted);
  const validationErrors = [];
  for (let index = 3; index < completed.length; index += 1) {
    const prior = completed.slice(Math.max(0, index - 40), index).map(({ order, actual }) =>
      actual / (Math.max(0, Number(order.data.queueAtPlacement) || 0) + 1));
    const baseline = median(prior);
    if (baseline != null) {
      const { order, actual } = completed[index];
      const predicted = (Math.max(0, Number(order.data.queueAtPlacement) || 0) + 1) * baseline;
      validationErrors.push(Math.abs(actual - predicted));
    }
  }
  return {
    minutes: Math.max(1, Math.round((effectiveQueue + 1) * perOrderMinutes)),
    queueCount: count,
    activeAccepted,
    rejectedExcluded: rejected,
    minutesPerPosition: Math.round(perOrderMinutes * 10) / 10,
    method: perPosition == null ? 'shop default service-time baseline' : 'median recent ready-time per queue position',
    maeMinutes: validationErrors.length ? Math.round(mean(validationErrors) * 10) / 10 : null,
    validationSamples: validationErrors.length,
    sampleSize: samples.length,
    confidence: samples.length < 5 ? 'limited history' : 'historical baseline',
  };
}

function queueGradientBoosting(orders, queueCount, now = Date.now()) {
  const rows = orders.map(order => {
    const at = timestamp(order.data?.createdAt ?? order.createdAt), actual = actualReadyMinutes(order);
    const queue = Math.max(0, Number(order.data?.queueAtPlacement) || 0);
    const items = (order.data?.items || []).reduce((sum, item) => sum + Math.max(0, Number(item.qty) || 0), 0);
    const date = Number.isFinite(at) ? new Date(at + INDIA_OFFSET) : null;
    return { at, actual, x: [queue, date?.getHours() || 0, date?.getDay() || 0, items] };
  }).filter(row => Number.isFinite(row.at) && row.actual > 0 && row.actual <= 240 && row.x[0] >= 0)
    .sort((a, b) => a.at - b.at);
  const errors = [], baseErrors = [];
  for (let i = 12; i < rows.length; i += 1) {
    const history = rows.slice(Math.max(0, i - 180), i);
    const model = fitGradientBoosting(history.map(r => r.x), history.map(r => r.actual));
    const predicted = Math.max(0, predictGradientBoosting(model, rows[i].x));
    const baseline = (rows[i].x[0] + 1) * (median(history.map(r => r.actual / (r.x[0] + 1))) || 0);
    errors.push({ actual: rows[i].actual, predicted }); baseErrors.push(Math.abs(rows[i].actual - baseline));
  }
  const liveModel = rows.length >= 12 ? fitGradientBoosting(rows.slice(-180).map(r => r.x), rows.slice(-180).map(r => r.actual)) : null;
  const active = orders.filter(order => order.status === 'accepted').length;
  const q = Math.max(Math.max(0, Number(queueCount) || 0), active);
  const date = new Date(now + INDIA_OFFSET);
  const feature = [q, date.getHours(), date.getDay(), 1];
  const liveMinutes = liveModel ? Math.max(0, predictGradientBoosting(liveModel, feature)) : null;
  return { model: 'Gradient Boosting Regression (shallow CART, squared error)',
    minutes: liveMinutes == null ? null : Math.max(1, Math.round(liveMinutes)),
    trainingSamples: rows.length, validationSamples: errors.length,
    maeMinutes: errors.length ? +mean(errors.map(r => Math.abs(r.actual - r.predicted))).toFixed(1) : null,
    rmseMinutes: errors.length ? +Math.sqrt(mean(errors.map(r => (r.actual - r.predicted) ** 2))).toFixed(1) : null,
    medianBaselineMaeMinutes: baseErrors.length ? +mean(baseErrors).toFixed(1) : null,
    status: rows.length < 12 ? 'insufficient history; baseline remains active' : 'chronological walk-forward evaluation' };
}

function demandForecast(orders, menu, now = Date.now()) {
  const completed = orders.filter(order => order.status === 'collected' && order.data?.type !== 'print');
  const daily = new Map();
  for (const order of completed) {
    const at = timestamp(order.data?.createdAt ?? order.createdAt);
    if (!Number.isFinite(at)) continue;
    const date = businessDate(at);
    for (const line of order.data?.items || []) {
      const key = String(line.id || line.name || '').toLowerCase();
      if (!key) continue;
      const rowKey = `${date}:${key}`;
      daily.set(rowKey, (daily.get(rowKey) || 0) + Math.max(0, Number(line.qty) || 0));
    }
  }
  const orderDates = [...new Set(completed.map(order => {
    const at = timestamp(order.data?.createdAt ?? order.createdAt);
    return Number.isFinite(at) ? businessDate(at) : null;
  }).filter(Boolean))].sort();
  const calendarDates = [];
  if (orderDates.length) {
    const todayStart = Math.floor((now + INDIA_OFFSET) / DAY) * DAY;
    const first = Math.max(Date.parse(`${orderDates[0]}T00:00:00Z`), todayStart - 365 * DAY);
    const last = Math.min(Date.parse(`${orderDates.at(-1)}T00:00:00Z`), todayStart - DAY);
    for (let at = first; at <= last; at += DAY) calendarDates.push(new Date(at).toISOString().slice(0, 10));
  }
  const itemRows = (menu || []).filter(item => item.inStock !== false).map(item => {
    const key = String(item.id || item.name || '').toLowerCase();
    const daysByItem = new Map();
    for (const [rowKey, qty] of daily) {
      const split = rowKey.indexOf(':');
      if (rowKey.slice(split + 1) === key) daysByItem.set(rowKey.slice(0, split), qty);
    }
    let next7 = 0;
    for (let offset = 1; offset <= 7; offset += 1) {
      const target = new Date(now + offset * DAY + INDIA_OFFSET);
      const weekday = target.getUTCDay();
      const historical = calendarDates.filter(date => new Date(`${date}T00:00:00Z`).getUTCDay() === weekday).map(date => daily.get(`${date}:${key}`) || 0);
      next7 += historical.length ? mean(historical) : 0;
    }
    return { itemId: item.id, name: item.name, unitsNext7Days: Math.round(next7 * 10) / 10, historyDays: daysByItem.size };
  }).sort((a, b) => b.unitsNext7Days - a.unitsNext7Days);

  const errors = [];
  // Walk-forward one-day baseline, evaluated only where earlier matching weekdays exist.
  for (const date of calendarDates.slice(-56)) {
    const targetDay = new Date(`${date}T00:00:00Z`).getUTCDay();
    const trainingDates = calendarDates.filter(previous => previous < date && new Date(`${previous}T00:00:00Z`).getUTCDay() === targetDay);
    if (trainingDates.length < 2) continue;
    for (const item of menu || []) {
      const key = String(item.id || item.name || '').toLowerCase();
      const actual = daily.get(`${date}:${key}`) || 0;
      const prediction = mean(trainingDates.map(previous => daily.get(`${previous}:${key}`) || 0));
      errors.push({ absolute: Math.abs(actual - prediction), actual, prediction });
    }
  }
  const nonzero = errors.filter(row => row.actual > 0);
  return {
    next7Days: itemRows,
    method: 'average collected units on the same weekday',
    sampleDays: calendarDates.length,
    evaluation: {
      samples: errors.length,
      maeUnits: errors.length ? Math.round(mean(errors.map(row => row.absolute)) * 100) / 100 : null,
      mapePercent: nonzero.length ? Math.round(mean(nonzero.map(row => row.absolute / row.actual * 100)) * 10) / 10 : null,
      mapeNonzeroSamples: nonzero.length,
    },
    confidence: calendarDates.length < 14 ? 'limited history' : 'historical baseline',
  };
}

function demandAdvanced(orders, menu, now = Date.now()) {
  const completed = orders.filter(order => order.status === 'collected' && order.data?.type !== 'print');
  const startVals = completed.map(o => timestamp(o.data?.createdAt ?? o.createdAt)).filter(Number.isFinite);
  if (!startVals.length) return { model: '7 day moving average and gradient boosted lag model', status: 'insufficient history', items: [] };
  const today = Math.floor((now + INDIA_OFFSET) / DAY) * DAY;
  const first = Math.max(Math.floor((Math.min(...startVals) + INDIA_OFFSET) / DAY) * DAY, today - 365 * DAY);
  const lastObserved = Math.min(Math.floor((Math.max(...startVals) + INDIA_OFFSET) / DAY) * DAY, today - DAY);
  const dayCount = Math.max(0, Math.floor((lastObserved - first) / DAY) + 1);
  const itemRows = (menu || []).filter(item => item.inStock !== false).map(item => {
    const key = String(item.id || item.name || '').toLowerCase(), daily = Array(dayCount).fill(0);
    completed.forEach(order => {
      const at = timestamp(order.data?.createdAt ?? order.createdAt); if (!Number.isFinite(at)) return;
      const index = Math.floor((Math.floor((at + INDIA_OFFSET) / DAY) * DAY - first) / DAY);
      if (index < 0 || index >= daily.length) return;
      (order.data?.items || []).filter(line => String(line.id || line.name || '').toLowerCase() === key)
        .forEach(line => { daily[index] += Math.max(0, Number(line.qty) || 0); });
    });
    // Compare the proposed recent moving average with boosted lag features via chronological holdout.
    const X = [], y = [];
    for (let i = 21; i < daily.length; i += 1) X.push([daily[i - 1], daily[i - 7], daily[i - 14], daily[i - 21], new Date(first + i * DAY).getUTCDay()]), y.push(daily[i]);
    const split = Math.floor(X.length * 0.8), predictions = [];
    if (split >= 28 && split < X.length) {
      const model = fitXgbStyle(X.slice(0, split), y.slice(0, split));
      for (let i = split; i < X.length; i += 1) predictions.push({ y: y[i], p: Math.max(0, predictGradientBoosting(model, X[i])) });
    }
    const movingErrors = [], weekdayErrors = [];
    const holdoutStart = 21 + split;
    for (let i = holdoutStart; i < daily.length; i += 1) {
      const movingPrediction = mean(daily.slice(Math.max(0, i - 7), i)) || 0;
      movingErrors.push(Math.abs(daily[i] - movingPrediction));
      const weekday = new Date(first + i * DAY).getUTCDay();
      const earlierMatchingWeekdays = daily.slice(0, i).filter((_, index) => new Date(first + index * DAY).getUTCDay() === weekday);
      if (earlierMatchingWeekdays.length >= 2) {
        weekdayErrors.push(Math.abs(daily[i] - (mean(earlierMatchingWeekdays) || 0)));
      }
    }
    const gb = X.length >= 49 ? fitXgbStyle(X, y) : null;
    const gbMae = predictions.length ? mean(predictions.map(row => Math.abs(row.y - row.p))) : null;
    const movingMae = movingErrors.length ? mean(movingErrors) : null;
    // Only expose the more complex forecast as the live estimate when its
    // chronological holdout error is no worse than the matched moving average.
    const useBoosted = !!gb && gbMae != null && (movingMae == null || gbMae <= movingMae);
    const future = daily.slice();
    let gbNext7 = 0, maNext7 = 0;
    for (let step = 0; step < 7; step += 1) {
      const idx = future.length, prev = (lag) => future[idx - lag] || 0;
      const features = [prev(1), prev(7), prev(14), prev(21), new Date(lastObserved + (step + 1) * DAY).getUTCDay()];
      const p = gb ? Math.max(0, predictGradientBoosting(gb, features)) : null;
      const movingPrediction = mean(future.slice(-7)) || 0;
      gbNext7 += useBoosted ? p : movingPrediction;
      maNext7 += movingPrediction;
      future.push(useBoosted ? p : movingPrediction);
    }
    return { itemId: item.id, name: item.name, unitsNext7Days: +(useBoosted ? gbNext7 : maNext7).toFixed(1),
      movingAverageNext7Days: +maNext7.toFixed(1), trainingDays: dayCount,
      movingAverageMae: movingErrors.length ? +mean(movingErrors).toFixed(2) : null,
      movingAverageValidationSamples: movingErrors.length,
      sameWeekdayMae: weekdayErrors.length ? +mean(weekdayErrors).toFixed(2) : null,
      sameWeekdayValidationSamples: weekdayErrors.length,
      selectedForecast: useBoosted ? 'xgboost-style lag model' : 'seven day moving average',
      gradientBoosting: { model: 'XGBoost style second order regression over 1, 7, 14, 21 day lags', trainingSamples: X.length,
        validationSamples: predictions.length, mae: predictions.length ? +mean(predictions.map(r => Math.abs(r.y - r.p))).toFixed(2) : null,
        rmse: predictions.length ? +Math.sqrt(mean(predictions.map(r => (r.y - r.p) ** 2))).toFixed(2) : null,
        status: !gb ? 'insufficient history; moving average selected'
          : useBoosted ? '80/20 chronological holdout; boosted forecast selected'
            : 'holdout error did not beat the moving average; moving average selected' } };
  }).sort((a, b) => b.unitsNext7Days - a.unitsNext7Days);
  const gbRows = itemRows.map(row => row.gradientBoosting).filter(row => row.mae != null);
  const maRows = itemRows.filter(row => row.movingAverageMae != null);
  const weekdayRows = itemRows.filter(row => row.sameWeekdayMae != null);
  const gbCount = gbRows.reduce((sum, row) => sum + row.validationSamples, 0);
  const maCount = maRows.reduce((sum, row) => sum + row.movingAverageValidationSamples, 0);
  const weekdayCount = weekdayRows.reduce((sum, row) => sum + row.sameWeekdayValidationSamples, 0);
  const boostedSelected = itemRows.filter(row => row.selectedForecast === 'xgboost-style lag model').length;
  const movingSelected = itemRows.length - boostedSelected;
  return { model: '7 day moving average and XGBoost style second order lag model',
    status: dayCount < 70 ? 'limited history; moving average used where boosted validation is unavailable'
      : `chronological holdout selection: boosted model for ${boostedSelected} items, moving average for ${movingSelected}`, items: itemRows,
    evaluation: { gradientBoostingMae: gbCount ? +(gbRows.reduce((sum, row) => sum + row.mae * row.validationSamples, 0) / gbCount).toFixed(2) : null,
      gradientBoostingRmse: gbCount ? +Math.sqrt(gbRows.reduce((sum, row) => sum + row.rmse ** 2 * row.validationSamples, 0) / gbCount).toFixed(2) : null,
      gradientBoostingSamples: gbCount,
      movingAverageMae: maCount ? +(maRows.reduce((sum, row) => sum + row.movingAverageMae * row.movingAverageValidationSamples, 0) / maCount).toFixed(2) : null,
      movingAverageSamples: maCount,
      sameWeekdayMae: weekdayCount ? +(weekdayRows.reduce((sum, row) => sum + row.sameWeekdayMae * row.sameWeekdayValidationSamples, 0) / weekdayCount).toFixed(2) : null,
      sameWeekdaySamples: weekdayCount } };
}

function trustValidation(orders) {
  const resolved = orders.filter(order => ['collected', 'rejected', 'cancelled', 'no_show'].includes(order.status)
    && Number.isFinite(Number(order.data?.student?.trust?.score)));
  const rows = resolved.map(order => ({
    score: Math.max(0, Math.min(100, Number(order.data.student.trust.score))),
    completed: order.status === 'collected' ? 1 : 0,
  }));
  const avgScore = mean(rows.map(row => row.score));
  const avgOutcome = mean(rows.map(row => row.completed));
  const numerator = rows.reduce((sum, row) => sum + (row.score - avgScore) * (row.completed - avgOutcome), 0);
  const scoreDenom = Math.sqrt(rows.reduce((sum, row) => sum + (row.score - avgScore) ** 2, 0));
  const outcomeDenom = Math.sqrt(rows.reduce((sum, row) => sum + (row.completed - avgOutcome) ** 2, 0));
  const bounds = [[0, 59], [60, 79], [80, 89], [90, 100]];
  return {
    sampleSize: rows.length,
    correlation: scoreDenom && outcomeDenom ? Math.round(numerator / scoreDenom / outcomeDenom * 1000) / 1000 : null,
    outcome: 'fraction of resolved orders collected, grouped by trust score at order placement',
    groups: bounds.map(([min, max]) => {
      const group = rows.filter(row => row.score >= min && row.score <= max);
      return { min, max, orders: group.length, completionRatePercent: group.length ? Math.round(mean(group.map(row => row.completed)) * 1000) / 10 : null };
    }),
    note: rows.length < 30 ? 'Exploratory only: collect more resolved orders before interpreting the relationship.' : 'Observational relationship; it does not show that trust score causes an outcome.',
  };
}

function trustLogisticModel(orders) {
  const rows = orders.filter(order => ['collected', 'rejected', 'cancelled', 'no_show'].includes(order.status)
    && Number.isFinite(Number(order.data?.student?.trust?.score)))
    .map(order => ({ at: timestamp(order.data?.createdAt ?? order.createdAt), x: [Number(order.data.student.trust.score) / 100], y: order.status === 'collected' ? 1 : 0 }))
    .filter(row => Number.isFinite(row.at)).sort((a, b) => a.at - b.at);
  const split = Math.floor(rows.length * 0.8), model = split >= 30 ? fitLogistic(rows.slice(0, split).map(r => r.x), rows.slice(0, split).map(r => r.y)) : null;
  const evaluation = model ? binaryMetrics(rows.slice(split).map(r => ({ y: !!r.y, p: logisticProbability(model, r.x) }))) : binaryMetrics([]);
  const all = rows.length >= 30 ? fitLogistic(rows.map(r => r.x), rows.map(r => r.y)) : null;
  const probabilityByScoreBand = all ? [[0, 59], [60, 79], [80, 89], [90, 100]].map(([min, max]) => {
    const group = rows.filter(row => Number(row.x[0] * 100) >= min && Number(row.x[0] * 100) <= max);
    return { min, max, sampleSize: group.length,
      meanPredictedProbability: group.length ? +mean(group.map(row => logisticProbability(all, row.x))).toFixed(3) : null };
  }) : [];
  return { model: 'Logistic Regression using trust score at order placement', trainingSamples: split,
    validationSamples: evaluation.samples, auc: evaluation.auc, brier: evaluation.brier,
    evaluation, probabilityByScoreBand,
    status: rows.length < 40 ? 'exploratory; at least 40 resolved orders needed' : 'chronological 80/20 holdout',
    caveat: 'Vendor rejection is included as a non-collection outcome; association is not causation.' };
}

function repeatCustomerModel(orders, now = Date.now()) {
  const valid = orders.filter(order => order.status === 'collected' && order.data?.type !== 'print')
    .map(order => ({ id: String(order.studentId || order.data?.student?.id || ''), at: timestamp(order.data?.createdAt ?? order.createdAt) }))
    .filter(order => order.id && Number.isFinite(order.at)).sort((a, b) => a.at - b.at);
  const cutoffs = [];
  for (let cutoff = now - 180 * DAY; cutoff <= now - 30 * DAY; cutoff += 7 * DAY) cutoffs.push(cutoff);
  let tp = 0, fp = 0, fn = 0, evaluated = 0;
  let baselineTp = 0, baselineFp = 0, baselineFn = 0;
  const priorOutcomes = [];
  for (const cutoff of cutoffs) {
    const priorByCustomer = new Map();
    for (const order of valid) if (order.at > cutoff - 30 * DAY && order.at <= cutoff) {
      const row = priorByCustomer.get(order.id) || { count: 0, last: 0 };
      row.count += 1; row.last = Math.max(row.last, order.at); priorByCustomer.set(order.id, row);
    }
    const labels = [];
    for (const [id, history] of priorByCustomer) {
      const actual = valid.some(order => order.id === id && order.at > cutoff && order.at <= cutoff + 30 * DAY);
      const predicted = history.count >= 2 || (history.count >= 1 && cutoff - history.last <= 7 * DAY);
      labels.push({ actual, predicted });
      evaluated += 1;
      if (predicted && actual) tp += 1;
      else if (predicted) fp += 1;
      else if (actual) fn += 1;
    }
    // Learn the majority baseline only from outcomes observable before this cutoff.
    const completedPrior = priorOutcomes.filter(row => row.availableAt <= cutoff);
    const baselinePredictsPositive = completedPrior.length > 0
      && completedPrior.filter(row => row.actual).length / completedPrior.length >= 0.5;
    for (const { actual } of labels) {
      if (baselinePredictsPositive && actual) baselineTp += 1;
      else if (baselinePredictsPositive) baselineFp += 1;
      else if (actual) baselineFn += 1;
    }
    labels.forEach(row => priorOutcomes.push({ actual: row.actual, availableAt: cutoff + 30 * DAY }));
  }
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision != null && recall != null && precision + recall ? 2 * precision * recall / (precision + recall) : null;
  const baselinePrecision = baselineTp + baselineFp ? baselineTp / (baselineTp + baselineFp) : null;
  const baselineRecall = baselineTp + baselineFn ? baselineTp / (baselineTp + baselineFn) : null;
  const baselineF1 = baselinePrecision != null && baselineRecall != null && baselinePrecision + baselineRecall
    ? 2 * baselinePrecision * baselineRecall / (baselinePrecision + baselineRecall) : null;
  const active = new Map();
  for (const order of valid) if (order.at > now - 30 * DAY) {
    const row = active.get(order.id) || { count: 0, last: 0 };
    row.count += 1; row.last = Math.max(row.last, order.at); active.set(order.id, row);
  }
  const likely = [...active.values()].filter(row => row.count >= 2 || now - row.last <= 7 * DAY).length;
  return {
    horizonDays: 30,
    likelyReturningCustomers: likely,
    activeCustomers: active.size,
    evaluation: { samples: evaluated,
      precision: precision == null ? null : Math.round(precision * 1000) / 1000,
      recall: recall == null ? null : Math.round(recall * 1000) / 1000,
      f1: f1 == null ? null : Math.round(f1 * 1000) / 1000,
      majorityBaselineF1: baselineF1 == null ? null : Math.round(baselineF1 * 1000) / 1000 },
    rule: 'likely if at least 2 eligible orders in the last 30 days, or an order in the last 7 days',
    confidence: evaluated < 30 ? 'limited history' : 'historical walk-forward evaluation',
  };
}

function repeatRfmModel(orders, now = Date.now()) {
  const valid = orders.filter(order => order.status === 'collected' && order.data?.type !== 'print')
    .map(order => ({ id: String(order.studentId || order.data?.student?.id || ''),
      at: timestamp(order.data?.createdAt ?? order.createdAt), amount: Math.max(0, Number(order.data?.total) || 0) }))
    .filter(row => row.id && Number.isFinite(row.at)).sort((a, b) => a.at - b.at);
  const customers = new Map();
  valid.forEach(row => { const list = customers.get(row.id) || []; list.push(row); customers.set(row.id, list); });
  const examples = [];
  // Each weekly historical snapshot uses only information available at that cutoff.
  for (let cutoff = now - 365 * DAY; cutoff <= now - 30 * DAY; cutoff += 7 * DAY) {
    for (const [id, history] of customers) {
      const prior = history.filter(row => row.at <= cutoff && row.at > cutoff - 90 * DAY);
      if (!prior.length) continue;
      const last = Math.max(...prior.map(row => row.at));
      const f30 = prior.filter(row => row.at > cutoff - 30 * DAY).length;
      const f90 = prior.length;
      const monetary = prior.reduce((sum, row) => sum + row.amount, 0);
      const futureReturn = history.some(row => row.at > cutoff && row.at <= cutoff + 30 * DAY);
      examples.push({ cutoff, id, x: [Math.min(365, (cutoff - last) / DAY) / 30, Math.min(12, f30), Math.min(20, f90), Math.log1p(monetary)], y: futureReturn ? 1 : 0 });
    }
  }
  examples.sort((a, b) => a.cutoff - b.cutoff);
  const uniqueCutoffs = [...new Set(examples.map(row => row.cutoff))];
  const boundary = uniqueCutoffs[Math.floor(uniqueCutoffs.length * 0.7)] || now;
  // Leave a full outcome horizon between training labels and the first test snapshot.
  const train = examples.filter(row => row.cutoff + 30 * DAY <= boundary);
  const test = examples.filter(row => row.cutoff >= boundary);
  const model = train.length >= 40 && test.length >= 10 ? fitLogistic(train.map(r => r.x), train.map(r => r.y)) : null;
  const evaluation = model ? binaryMetrics(test.map(row => ({ y: !!row.y, p: logisticProbability(model, row.x) }))) : binaryMetrics([]);
  const sameHoldoutRule = binaryMetrics(test.map(row => ({
    y: !!row.y, p: row.x[1] >= 2 || row.x[0] <= 7 / 30 ? 1 : 0,
  })));
  const finalModel = examples.length >= 40 ? fitLogistic(examples.map(r => r.x), examples.map(r => r.y)) : null;
  const active = [...customers].map(([id, history]) => ({ id, prior: history.filter(row => row.at > now - 90 * DAY && row.at <= now) })).filter(row => row.prior.length);
  const predictions = active.map(row => {
    const last = Math.max(...row.prior.map(order => order.at));
    const f30 = row.prior.filter(order => order.at > now - 30 * DAY).length;
    const features = [Math.min(365, (now - last) / DAY) / 30, Math.min(12, f30), Math.min(20, row.prior.length), Math.log1p(row.prior.reduce((sum, o) => sum + o.amount, 0))];
    const score = finalModel ? logisticProbability(finalModel, features) : null;
    return { score, predictedReturn: score == null ? (f30 >= 2 || now - last <= 7 * DAY) : score >= 0.5 };
  });
  return { model: 'RFM logistic classification (recency, frequency, monetary value)',
    method: finalModel ? 'trained from historical weekly snapshots' : 'fallback frequency and recency rule',
    likelyReturningCustomers: predictions.filter(p => p.predictedReturn).length, activeCustomers: active.length,
    evaluation, sameHoldoutRuleBaseline: sameHoldoutRule, trainingExamples: train.length, holdoutExamples: test.length,
    status: examples.length < 50 ? 'limited history; fallback rule used for live count' : 'chronological 80/20 holdout',
    caveat: 'Monetary value is order total; prediction is an experimental 30 day return estimate.' };
}

function collaborativeScores(studentOrders, allOrders) {
  const userItems = new Map(), itemUsers = new Map();
  const selfIds = new Set(studentOrders.map(row => String(row.studentId || row.data?.student?.id || '')).filter(Boolean));
  for (const order of allOrders.filter(row => row.status === 'collected' && row.data?.type !== 'print')) {
    const user = String(order.studentId || order.data?.student?.id || ''); if (!user) continue;
    const items = new Set((order.data?.items || []).map(line => `${order.vendorId}:${line.id || String(line.name || '').toLowerCase()}`));
    const set = userItems.get(user) || new Set(); items.forEach(item => set.add(item)); userItems.set(user, set);
    items.forEach(item => { const users = itemUsers.get(item) || new Set(); users.add(user); itemUsers.set(item, users); });
  }
  const own = new Set(studentOrders.filter(row => row.status === 'collected' && row.data?.type !== 'print')
    .flatMap(order => (order.data?.items || []).map(line => `${order.vendorId}:${line.id || String(line.name || '').toLowerCase()}`)));
  const scores = new Map();
  for (const user of new Set([...own].flatMap(item => [...(itemUsers.get(item) || [])]))) {
    if (!userItems.has(user)) continue;
    const otherItems = userItems.get(user);
    const overlap = [...own].filter(item => otherItems.has(item)).length;
    const similarity = overlap / Math.sqrt(Math.max(1, own.size) * Math.max(1, otherItems.size));
    if (similarity <= 0 || selfIds.has(user)) continue;
    for (const item of otherItems) if (!own.has(item)) scores.set(item, (scores.get(item) || 0) + similarity);
  }
  return { own, scores };
}

function itemRecommendations(studentOrders, vendorRows, allOrders) {
  const shops = new Map(vendorRows.map(vendor => [String(vendor._id), vendor.data]));
  const history = new Map();
  for (const order of studentOrders.filter(row => row.status === 'collected' && row.data?.type !== 'print')) {
    const at = timestamp(order.data?.createdAt ?? order.createdAt) || 0;
    for (const line of order.data?.items || []) {
      const key = `${order.vendorId}:${line.id || String(line.name || '').toLowerCase()}`;
      const row = history.get(key) || { vendorId: String(order.vendorId), itemId: line.id, name: line.name, count: 0, lastAt: 0 };
      row.count += Math.max(1, Number(line.qty) || 1); row.lastAt = Math.max(row.lastAt, at); history.set(key, row);
    }
  }
  const popularity = new Map();
  for (const order of allOrders.filter(row => row.status === 'collected' && row.data?.type !== 'print')) {
    for (const line of order.data?.items || []) {
      const key = `${order.vendorId}:${line.id || String(line.name || '').toLowerCase()}`;
      popularity.set(key, (popularity.get(key) || 0) + Math.max(1, Number(line.qty) || 1));
    }
  }
  const collaborative = collaborativeScores(studentOrders, allOrders);
  const candidateKeys = new Set([...history.keys(), ...popularity.keys(), ...collaborative.scores.keys()]);
  const recommendations = [...candidateKeys].map(key => {
    const split = key.indexOf(':');
    const vendorId = key.slice(0, split), itemId = key.slice(split + 1);
    const shop = shops.get(vendorId);
    if (!shop || shop.status === 'closed') return null;
    const item = (shop.menu || []).find(entry => String(entry.id || entry.name || '').toLowerCase() === itemId && entry.inStock !== false);
    if (!item) return null;
    const personal = history.get(key);
    const recentBoost = personal?.lastAt ? Math.max(0, 14 - (Date.now() - personal.lastAt) / DAY) / 14 : 0;
    const collaborativeScore = collaborative.scores.get(key) || 0;
    return { shop: { id: vendorId, name: shop.name }, item: { id: item.id, name: item.name, price: item.price },
      score: (personal?.count || 0) * 3 + Math.log1p(popularity.get(key) || 0) + recentBoost + collaborativeScore * 2,
      reason: collaborativeScore > 0 ? 'Suggested from similar customers and your history' : personal ? 'Based on your collected orders' : 'Popular with campus customers' };
  }).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 3).map(({ score, ...row }) => row);
  return { recommendations, evaluation: recommendationEvaluation(allOrders) };
}

function recommendationEvaluation(orders) {
  const cacheKey = `recommendation:${fingerprint(orders)}`;
  const existing = memo.get(cacheKey);
  if (existing && Date.now() - existing.at < 60_000) return existing.value;
  const byStudent = new Map();
  for (const order of orders.filter(row => row.status === 'collected' && row.data?.type !== 'print')) {
    const studentId = String(order.studentId || order.data?.student?.id || '');
    if (!studentId) continue;
    const at = timestamp(order.data?.createdAt ?? order.createdAt) || 0;
    const itemKeys = (order.data?.items || []).map(item => `${order.vendorId}:${item.id || String(item.name || '').toLowerCase()}`);
    const rows = byStudent.get(studentId) || [];
    rows.push({ at, itemKeys, orderId: order._id }); byStudent.set(studentId, rows);
  }
  let hits = 0, shown = 0, relevant = 0, samples = 0;
  let cfHits = 0, cfShown = 0, cfRelevant = 0, cfSamples = 0;
  for (const [studentId, history] of byStudent) {
    history.sort((a, b) => a.at - b.at);
    if (history.length < 2) continue;
    const heldOutOrder = history.at(-1);
    const heldOut = new Set(heldOutOrder.itemKeys);
    const seen = new Set(history.slice(0, -1).flatMap(row => row.itemKeys));
    const popularity = new Map();
    for (const order of orders) {
      if (order.status !== 'collected' || order.data?.type === 'print') continue;
      const at = timestamp(order.data?.createdAt ?? order.createdAt) || 0;
      if (at >= heldOutOrder.at) continue;
      for (const item of order.data?.items || []) {
        const key = `${order.vendorId}:${item.id || String(item.name || '').toLowerCase()}`;
        popularity.set(key, (popularity.get(key) || 0) + 1);
      }
    }
    const candidates = [...popularity].filter(([key]) => !seen.has(key)).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([key]) => key);
    const matched = candidates.filter(key => heldOut.has(key)).length;
    hits += matched; shown += candidates.length; relevant += heldOut.size; samples += 1;
    const earlierOrders = orders.filter(order => order.status === 'collected' && order.data?.type !== 'print'
      && (timestamp(order.data?.createdAt ?? order.createdAt) || 0) < heldOutOrder.at);
    const priorMine = history.slice(0, -1).map(row => ({ studentId, status: 'collected', vendorId: row.itemKeys[0]?.split(':')[0],
      data: { items: row.itemKeys.map(key => ({ id: key.slice(key.indexOf(':') + 1) })) } }));
    const cf = collaborativeScores(priorMine, earlierOrders);
    const cfCandidates = [...cf.scores].filter(([key]) => !seen.has(key)).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([key]) => key);
    cfHits += cfCandidates.filter(key => heldOut.has(key)).length; cfShown += cfCandidates.length;
    cfRelevant += heldOut.size; cfSamples += 1;
  }
  return memoized(cacheKey, () => ({ method: 'leave-last-collected-order-out, popularity baseline', samples,
    precisionAt3: shown ? Math.round(hits / shown * 1000) / 1000 : null,
    recallAt3: relevant ? Math.round(hits / relevant * 1000) / 1000 : null,
    collaborativeFiltering: { method: 'user-item cosine similarity, chronological leave-last-order-out', samples: cfSamples,
      precisionAt3: cfShown ? +((cfHits / cfShown).toFixed(3)) : null,
      recallAt3: cfRelevant ? +((cfHits / cfRelevant).toFixed(3)) : null },
    note: samples < 20 ? 'Exploratory only: more multi-order customers are needed.' : 'Historical holdout evaluation; recommendation quality may change over time.' }), 60_000);
}

function vendorAnalytics(orders, shop, now = Date.now()) {
  const key = `vendor:${String(shop._id || shop.name || 'shop')}:${fingerprint(orders)}:${shop.queue}:${shop.avgServe}:${(shop.menu || []).map(item => `${item.id}:${item.inStock}`).join(',')}`;
  const cached = memoized(key, () => {
  const timestamps = orders.map(order => timestamp(order.createdAt)).filter(Number.isFinite);
  const rangeStart = timestamps.length ? Math.min(...timestamps) : now;
  return {
    generatedAt: new Date(now).toISOString(),
    queueTime: { baseline: queueEstimate(orders, shop.queue, shop.avgServe), advanced: queueGradientBoosting(orders, shop.queue, now) },
    demand: { baseline: demandForecast(orders, shop.menu, now), advanced: demandAdvanced(orders, shop.menu, now) },
    trustValidation: { baseline: trustValidation(orders), advanced: trustLogisticModel(orders) },
    repeatCustomers: { baseline: repeatCustomerModel(orders, now), advanced: repeatRfmModel(orders, now) },
    dataWindowDays: Math.max(0, Math.floor((now - rangeStart) / DAY)),
  };
  });
  return { ...cached };
}

module.exports = { queueEstimate, demandForecast, trustValidation, repeatCustomerModel, itemRecommendations, vendorAnalytics,
  queueGradientBoosting, demandAdvanced, trustLogisticModel, repeatRfmModel, collaborativeScores };

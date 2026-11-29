# Campus Vendors analytics

Implements the five models from *Operational Analytics for a Campus Vendor Ordering Application*
(Shah, Sequeira, Patil, B; RVCE) as **research baselines**, plus **advanced models** compared on identical
chronological data. Everything is CPU-only JavaScript inside the existing Express server: no Python service,
no GPU and no paid AI API.

> **No real-world accuracy has been measured yet.** The production database does not have enough completed
> orders with timestamps. The dashboards show "limited history" and keep the baselines live until the
> evaluation supports a change. Synthetic data exists only in `server/test/` and is never written to a
> database or counted in production analytics (orders with `synthetic: true` are filtered out).

## Files

| File | Purpose |
|---|---|
| `prep.js` | Normalises old and new order documents, India-time dates (UTC+05:30), pseudonymous student IDs (HMAC), data-quality audit |
| `ml.js` | Ridge/linear regression, logistic regression (IRLS), gradient boosting (squared/log loss), XGBoost-style boosting, random forest; JSON artifacts |
| `metrics.js` | MAE, RMSE, mean signed error, MAPE (y>0), WAPE, precision/recall/F1, ROC-AUC, Brier, calibration, Pearson, cluster bootstrap CI |
| `queue.js` `demand.js` `trust.js` `repeat.js` `recommend.js` | One module per model: baseline, advanced pipeline, evaluation, model selection |
| `events.js` | Records queue/trust snapshots at placement, status timestamps and history, stock changes |
| `worker.js` | Runs evaluation + training in a worker thread so the API stays responsive |
| `routes.js` | API, model registry, prediction log, scheduler |

`ml.js` was checked against scikit-learn 1.9.1 on a fixed dataset (`test/fixtures/sklearn_reference.json`):
linear regression and gradient boosting match to about 1e-14, and logistic regression to 1e-4 (solver tolerance).
The XGBoost-style booster uses the xgboost objective (Newton leaf weights −G/(H+λ), gain with λ and γ,
`min_child_weight`, shrinkage, row and column subsampling). It is **not** the `xgboost` library: that would need
a separate Python service on the Render free tier.

## Models

| Model | Research baseline (paper, exact) | Advanced (Layer 2) | Evaluation |
|---|---|---|---|
| Queue wait | R = T/(Q+1), median of ≤40 recent collected orders; W = round((max(queue, accepted)+1) × median R); service-time fallback; <5 samples = limited; closed → no estimate | Linear, GBR, XGBoost-style, random forest on placement-time features (effective queue, queue, accepted, quantity, items, print pages × copies, colour, hour, weekday, orders in the previous hour, shop median R, service time) | Walk-forward per order; ≥3 earlier same-shop samples; MAE/RMSE/mean signed error; same orders for all models; paired improvement with shop-bootstrap CI |
| Demand | Same-weekday mean, IST dates, zero days after the first collected food order, ≥2 matching weekdays, latest 56 dates, 7-day horizon, <14 dates = limited | 7-day moving average, exponential smoothing (α 0.3), XGBoost-style on lag1, lag7, rolling 7/28, weekday mean, weekday, weekend, price | Walk-forward, weekly retrain; MAE, MAPE (y>0) with sample count, WAPE, RMSE; matched item-days |
| Trust | Pearson r (score at placement vs collected = 1); bands 0–59/60–79/80–89/90–100; <30 = exploratory | Outcomes split (cancellation, missed pickup, merchant rejection); r repeated without rejections; logistic regression for collection probability (research only) | Chronological 70/30; precision, recall, F1, ROC-AUC, Brier, calibration, confusion; compared with score ÷ 100 |
| Repeat | ≥2 orders in prior 30 days or ≥1 in prior 7; weekly cutoffs with complete 30-day windows; <30 = limited | RFM features (recency, frequency all/30/7 days, spend, average order value, tenure, mean interval, distinct shops, cancellations) → logistic regression, gradient-boosting classifier | Walk-forward: a cutoff trains only on windows closed before it; majority baseline both ways; F1/precision/recall/AUC |
| Recommendations | S = 3F + ln(1+P) + B, top 3, filtered for stock, closed shops and print jobs; popularity for new customers | Hybrid: recency-weighted history, item-item cosine CF, co-occurrence lift, content (category/shop/price), decayed popularity, time of day | Leave-latest-order-out: paper popularity protocol, live baseline and hybrid on the same held-out orders; repeat and new-item hits; discovery-only; <20 = exploratory |

### When an advanced model goes live
An advanced model replaces a baseline only when matched evaluation shows a meaningful improvement:
- **Queue:** ≥10% lower MAE over ≥50 orders, and a bootstrap CI excluding zero.
- **Demand:** ≥10% lower MAE over ≥100 item-days.
- **Repeat:** +0.05 F1 over ≥100 examples.
- **Recommendations:** +0.03 Precision@3 over ≥50 students.

Otherwise the baseline stays live and any older artifact is retired. The trust logistic model is never used live.

## Deviations from the paper (documented)
1. **Recency bonus** B = max(0, 1 − days since the student last bought the item / 30). The paper only says 0 ≤ B ≤ 1.
2. **Service-time fallback** applies the same formula, W = (effective queue + 1) × configured minutes per position. The old website used queue × service time.
3. **Data-quality rule:** an order marked ready under 30 s after placement is treated as a batch click and excluded from queue samples. It is counted in the audit as `readyWithin30Seconds`. Configure with `ANALYTICS_MIN_SERVICE_SECONDS`.
4. **Repeat population:** every student with at least one eligible order before the cutoff. The **refined majority baseline** uses the majority class of earlier, already-closed training cutoffs; the paper's evaluation-period majority is reported too.
5. **Trust feature leakage guard:** a prior outcome counts only if it was resolved before the new order was placed.
6. **Demand sensitivity variant** ("active days"): excludes dates with no shop orders and item-days recorded as out of stock. It is reported separately; the paper baseline is unchanged.
7. **Recommendation candidates in evaluation** are the items ordered by anyone before the held-out order. Historical menu availability wasn't recorded before this upgrade.
8. **Trust snapshot fallback:** app orders saved `data.student.trust.score` at placement, and that value is used when `analytics.trustAtPlacement` is missing.

## Data recorded (schema additions, backward compatible)
`orders.analytics` (new optional sub-document; existing fields untouched):
`placedAt, queueAtPlacement, acceptedActiveAtPlacement, trustAtPlacement, shopStatusAtPlacement,
acceptedAt, readyAt, collectedAt, rejectedAt, cancelledAt, noShowAt, statusHistory[{status, at}]`.

New collections:
- `stock_events {shop, item, name, inStock, price, at}`
- `model_artifacts {_id: version, model, kind, artifact, features, trainedOn, trainedAt, active}`
- `predictions {orderId, shop, model, version, layer, at, predicted, inputWindow, actual, error}`
- `model_evaluations {at, trigger, durationMs, reports}` (last 30 kept)
- `audit_log {at, actor, action, detail}`

`students.prefs.personalise` (default on). New indexes are created at startup. **No migration is needed.**
Orders from before the upgrade still count as sales, repeat visits and recommendations, but not as queue samples.

## API

| Route | Who | Returns |
|---|---|---|
| `GET /api/analytics/waits` | anyone | estimate per shop: minutes, source, samples, limited flag, ready-by, congestion |
| `GET /api/analytics/recommendations?context=shop\|item,…` | anyone (personalised when signed in) | Recommended for you, Order again, Popular, Trending, Frequently bought together |
| `PUT /api/analytics/preferences {personalise}` | student | turns personalisation on or off |
| `GET /api/vendor/analytics?from&to&item` | merchant, own shop only | sales, status counts, queue, 7-day forecast, customers (aggregate), trust bands, model status |
| `GET /api/research/summary` | administrator (`ADMIN_EMAIL`) | full evaluation, audit, logged prediction errors |
| `POST /api/research/retrain` | administrator | re-runs evaluation and training |
| `GET /api/research/export?format=csv\|json` | administrator | aggregate metrics only, no identifiers |

The mobile API routes (`/api/mobile/*`) and every existing route keep their request and response shapes.

## Training and evaluation
- **Automatic:** 20 s after start, then every `ANALYTICS_RETRAIN_HOURS` (default 24).
- **Manual:** use the Research analytics page → *Re-run evaluation*, or `POST /api/research/retrain`.
- **Offline pipeline check (synthetic, not accuracy):** `npm run analytics:benchmark`.
- **Tests:** `npm test` runs the unit tests and API tests. The browser e2e test runs the real `index.js` on an in-memory database stand-in:
  ```bash
  PORT=10066 ADMIN_EMAIL=boss@gmail.com node test/e2e-server.js &
  python3 test/e2e_browser.py http://127.0.0.1:10066
  ```

## Local demo (clearly labelled synthetic data)
```bash
cd server
PORT=10077 ADMIN_EMAIL=boss@gmail.com ANALYTICS_DEMO_SYNTHETIC=1 ANALYTICS_START_DELAY_MS=2000 node test/e2e-server.js
# open http://127.0.0.1:10077 · shop login: first shop, pincode 560059, phone 9876500011
```
Demo mode seeds 3 shops with menus and about 1,500 synthetic orders into an in-memory stand-in database. The analytics pages show a red "Demo data" banner. The flag is ignored when `NODE_ENV=production` or on Render, so synthetic data can never reach real results.

## Ethics
- The trust score is deterministic and advisory, not AI.
- No prediction blocks a student, changes a price or ranks customers.
- Merchants see only aggregate counts.
- Research exports contain no student identifiers.
- Correlation is described as association, not cause.

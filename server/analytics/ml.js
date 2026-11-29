/* Small CPU-only machine-learning toolkit (pure JavaScript, no native or paid dependencies).
 *
 * - ridgeRegression        linear regression with optional L2 penalty (normal equations)
 * - logisticRegression     L2-regularised logistic regression fitted by Newton/IRLS
 * - gradientBoostingRegressor   Friedman gradient boosting, squared loss (sklearn-style)
 * - xgbRegressor / xgbClassifier  XGBoost-style second-order boosting: Newton leaf weights
 *                          w = -G/(H+λ), split gain with λ and γ, min_child_weight, shrinkage,
 *                          row/column subsampling. Same objective as the xgboost library;
 *                          implemented here so the Node server needs no Python service.
 * - gradientBoostingClassifier  log-loss boosting (λ = 0)
 * - randomForestRegressor  bagged CART trees with feature subsampling
 *
 * All models serialise to plain JSON (toJSON / fromJSON) for versioned artifacts.
 * Randomness uses a seeded PRNG so training is reproducible.
 */
"use strict";

function rng(seed = 42) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
const sigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

/* ---------- scaling ---------- */
function fitScaler(X) {
  const d = X[0].length, mu = new Array(d).fill(0), sd = new Array(d).fill(0);
  for (const r of X) for (let j = 0; j < d; j++) mu[j] += r[j] / X.length;
  for (const r of X) for (let j = 0; j < d; j++) sd[j] += (r[j] - mu[j]) ** 2 / X.length;
  return { mu, sd: sd.map((v) => Math.sqrt(v) || 1) };
}
const scaleRow = (sc, r) => r.map((v, j) => (v - sc.mu[j]) / sc.sd[j]);

/* solve A x = b (Gaussian elimination with partial pivoting) */
function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const piv = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / piv;
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / (r[i] || 1e-12));
}

/* ---------- linear models ---------- */
function ridgeRegression({ lambda = 1e-6 } = {}) {
  let sc, w, b;
  return {
    kind: "ridge",
    fit(X, y) {
      sc = fitScaler(X);
      const Z = X.map((r) => scaleRow(sc, r)), d = Z[0].length, ym = mean(y);
      const A = Array.from({ length: d }, () => new Array(d).fill(0)), v = new Array(d).fill(0);
      Z.forEach((r, i) => { for (let j = 0; j < d; j++) { v[j] += r[j] * (y[i] - ym); for (let k = 0; k < d; k++) A[j][k] += r[j] * r[k]; } });
      for (let j = 0; j < d; j++) A[j][j] += lambda;
      w = solve(A, v); b = ym;
      return this;
    },
    predictOne(r) { const z = scaleRow(sc, r); return b + z.reduce((s, x, j) => s + x * w[j], 0); },
    predict(X) { return X.map((r) => this.predictOne(r)); },
    toJSON() { return { kind: "ridge", sc, w, b }; },
    load(j) { sc = j.sc; w = j.w; b = j.b; return this; },
  };
}

function logisticRegression({ l2 = 1, iters = 50 } = {}) {
  let sc, w, b;
  return {
    kind: "logistic",
    fit(X, y) {
      sc = fitScaler(X);
      const Z = X.map((r) => [1, ...scaleRow(sc, r)]), d = Z[0].length;
      let beta = new Array(d).fill(0);
      for (let it = 0; it < iters; it++) {
        const H = Array.from({ length: d }, () => new Array(d).fill(0)), g = new Array(d).fill(0);
        Z.forEach((r, i) => {
          const p = sigmoid(r.reduce((s, x, j) => s + x * beta[j], 0)), wt = Math.max(p * (1 - p), 1e-9);
          for (let j = 0; j < d; j++) { g[j] += (p - y[i]) * r[j]; for (let k = 0; k < d; k++) H[j][k] += wt * r[j] * r[k]; }
        });
        for (let j = 1; j < d; j++) { g[j] += l2 * beta[j]; H[j][j] += l2; } // intercept not penalised (sklearn convention)
        const step = solve(H, g);
        beta = beta.map((v, j) => v - step[j]);
        if (Math.max(...step.map(Math.abs)) < 1e-8) break;
      }
      b = beta[0]; w = beta.slice(1);
      return this;
    },
    predictProbaOne(r) { const z = scaleRow(sc, r); return sigmoid(b + z.reduce((s, x, j) => s + x * w[j], 0)); },
    predictProba(X) { return X.map((r) => this.predictProbaOne(r)); },
    coefficients() { return { intercept: b, weights: w }; },
    toJSON() { return { kind: "logistic", sc, w, b }; },
    load(j) { sc = j.sc; w = j.w; b = j.b; return this; },
  };
}

/* ---------- trees on gradient statistics ---------- */
/* Builds one tree from per-row gradients g and hessians h.
   Leaf weight = -G/(H+λ). Gain = ½[G_L²/(H_L+λ) + G_R²/(H_R+λ) − G²/(H+λ)] − γ.
   With λ = 0 and h = 1 this is an ordinary least-squares CART on residuals. */
function buildTree(X, g, h, rows, p, rand, depth = 0) {
  const G = rows.reduce((s, i) => s + g[i], 0), H = rows.reduce((s, i) => s + h[i], 0);
  const leaf = { w: -G / (H + p.lambda) };
  if (depth >= p.maxDepth || rows.length < 2 * p.minSamplesLeaf || H < 2 * p.minChildWeight) return leaf;
  const d = X[0].length;
  let feats = [...Array(d).keys()];
  if (p.colsample < 1) {
    feats = feats.filter(() => rand() < p.colsample);
    if (!feats.length) feats = [Math.floor(rand() * d)];
  }
  const score = (Gs, Hs) => (Gs * Gs) / (Hs + p.lambda);
  const parent = score(G, H);
  let best = null;
  for (const f of feats) {
    const sorted = rows.slice().sort((a, b) => X[a][f] - X[b][f]);
    let GL = 0, HL = 0;
    for (let k = 0; k < sorted.length - 1; k++) {
      const i = sorted[k];
      GL += g[i]; HL += h[i];
      const nL = k + 1, nR = sorted.length - nL;
      if (X[sorted[k]][f] === X[sorted[k + 1]][f]) continue;
      if (nL < p.minSamplesLeaf || nR < p.minSamplesLeaf || HL < p.minChildWeight || H - HL < p.minChildWeight) continue;
      const gain = 0.5 * (score(GL, HL) + score(G - GL, H - HL) - parent) - p.gamma;
      if (gain > 1e-12 && (!best || gain > best.gain)) best = { gain, f, t: (X[sorted[k]][f] + X[sorted[k + 1]][f]) / 2 };
    }
  }
  if (!best) return leaf;
  const L = rows.filter((i) => X[i][best.f] <= best.t), R = rows.filter((i) => X[i][best.f] > best.t);
  return { f: best.f, t: best.t, gain: best.gain, l: buildTree(X, g, h, L, p, rand, depth + 1), r: buildTree(X, g, h, R, p, rand, depth + 1) };
}
function treeValue(node, r) { while (node.l) node = r[node.f] <= node.t ? node.l : node.r; return node.w; }
function featureGain(trees, d) {
  const imp = new Array(d).fill(0);
  const walk = (n) => { if (!n.l) return; imp[n.f] += n.gain; walk(n.l); walk(n.r); };
  trees.forEach(walk);
  const tot = imp.reduce((a, b) => a + b, 0) || 1;
  return imp.map((v) => v / tot);
}

const TREE_DEFAULTS = { nEstimators: 100, learningRate: 0.1, maxDepth: 3, minSamplesLeaf: 1, minChildWeight: 0, lambda: 0, gamma: 0, subsample: 1, colsample: 1, seed: 7 };

/* generic boosting: loss "squared" or "logistic" */
function booster(kind, loss, opts) {
  const p = { ...TREE_DEFAULTS, ...opts };
  let base = 0, trees = [], d = 0;
  const raw = (r) => base + trees.reduce((s, t) => s + p.learningRate * treeValue(t, r), 0);
  return {
    kind, params: p,
    fit(X, y) {
      const rand = rng(p.seed), n = X.length; d = X[0].length;
      if (loss === "squared") base = mean(y);
      else { const m = Math.min(Math.max(mean(y), 1e-6), 1 - 1e-6); base = Math.log(m / (1 - m)); }
      const F = new Array(n).fill(base);
      trees = [];
      for (let t = 0; t < p.nEstimators; t++) {
        const g = new Array(n), h = new Array(n);
        for (let i = 0; i < n; i++) {
          if (loss === "squared") { g[i] = F[i] - y[i]; h[i] = 1; }
          else { const q = sigmoid(F[i]); g[i] = q - y[i]; h[i] = Math.max(q * (1 - q), 1e-6); }
        }
        let rows = [...Array(n).keys()];
        if (p.subsample < 1) rows = rows.filter(() => rand() < p.subsample);
        if (rows.length < 2) continue;
        const tree = buildTree(X, g, h, rows, p, rand);
        trees.push(tree);
        for (let i = 0; i < n; i++) F[i] += p.learningRate * treeValue(tree, X[i]);
      }
      return this;
    },
    predictOne(r) { return loss === "squared" ? raw(r) : sigmoid(raw(r)); },
    predict(X) { return X.map((r) => this.predictOne(r)); },
    predictProba(X) { return this.predict(X); },
    predictProbaOne(r) { return this.predictOne(r); },
    importance() { return featureGain(trees, d); },
    toJSON() { return { kind, loss, p, base, trees, d }; },
    load(j) { base = j.base; trees = j.trees; d = j.d; Object.assign(p, j.p); return this; },
  };
}

const gradientBoostingRegressor = (o = {}) => booster("gbr", "squared", { lambda: 0, minChildWeight: 0, ...o });
const xgbRegressor = (o = {}) => booster("xgb", "squared", { lambda: 1, gamma: 0, minChildWeight: 1, maxDepth: 4, learningRate: 0.1, ...o });
const xgbClassifier = (o = {}) => booster("xgb_clf", "logistic", { lambda: 1, minChildWeight: 1, maxDepth: 3, ...o });
const gradientBoostingClassifier = (o = {}) => booster("gbc", "logistic", { lambda: 0, minChildWeight: 1e-3, ...o });

function randomForestRegressor(o = {}) {
  const p = { nEstimators: 100, maxDepth: 8, minSamplesLeaf: 2, maxFeatures: 0.6, seed: 11, ...o };
  let trees = [], d = 0;
  return {
    kind: "rf", params: p,
    fit(X, y) {
      const rand = rng(p.seed), n = X.length; d = X[0].length;
      // CART on y with h = 1, g = -y and λ = 0 → leaf = mean(y)
      const g = y.map((v) => -v), h = y.map(() => 1);
      trees = [];
      for (let t = 0; t < p.nEstimators; t++) {
        const rows = Array.from({ length: n }, () => Math.floor(rand() * n));
        trees.push(buildTree(X, g, h, rows, { maxDepth: p.maxDepth, minSamplesLeaf: p.minSamplesLeaf, minChildWeight: 0, lambda: 0, gamma: 0, colsample: p.maxFeatures }, rand));
      }
      return this;
    },
    predictOne(r) { return mean(trees.map((t) => treeValue(t, r))); },
    predict(X) { return X.map((r) => this.predictOne(r)); },
    importance() { return featureGain(trees, d); },
    toJSON() { return { kind: "rf", p, trees, d }; },
    load(j) { trees = j.trees; d = j.d; return this; },
  };
}

/* rebuild a model from its JSON artifact */
function fromJSON(j) {
  const make = { ridge: ridgeRegression, logistic: logisticRegression, gbr: gradientBoostingRegressor, xgb: xgbRegressor, xgb_clf: xgbClassifier, gbc: gradientBoostingClassifier, rf: randomForestRegressor }[j.kind];
  if (!make) throw new Error("Unknown model kind " + j.kind);
  return make(j.p || {}).load(j);
}

module.exports = { rng, sigmoid, mean, solve, ridgeRegression, logisticRegression, gradientBoostingRegressor, xgbRegressor, xgbClassifier, gradientBoostingClassifier, randomForestRegressor, fromJSON };

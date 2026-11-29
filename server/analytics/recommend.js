/* MODEL 5 — Item recommendations.
 *
 * Research baseline (paper §VII): S = 3F + ln(1 + P) + B, top 3, where F = the student's
 *   collected quantity of the item, P = campus collected quantity, B ∈ [0,1] a recency bonus.
 *   B is defined here as max(0, 1 − days since the student last bought the item / 30).
 *   Out-of-stock items, closed/unapproved shops and print jobs are removed first. New
 *   customers (or those who turned personalisation off) get campus popularity.
 *
 * Advanced (Layer 2): hybrid of recency-weighted personal history, item-to-item collaborative
 *   filtering (cosine over student×item), co-occurrence lift, content similarity (category,
 *   shop, price), time-decayed popularity and a time-of-day affinity. Component weights are
 *   fixed, documented heuristics — not learned — and the hybrid only goes live if it beats
 *   the baseline on the chronological leave-last-order-out evaluation.
 *
 * Evaluation: (1) the paper's popularity-only unseen-item protocol, (2) the deployed baseline
 *   hybrid and (3) the advanced hybrid on identical held-out orders, with repeat-item hits and
 *   new-item discovery reported separately. <20 students = exploratory.
 */
"use strict";
const M = require("./metrics");
const { istHour } = require("./prep");

const VERSION = { baseline: "rec-3f-lnp-b-v1", advanced: "rec-hybrid-cf-v1" };
const DAY = 864e5, EXPLORATORY = 20, TOP = 3;
const WEIGHTS = { personal: 0.35, collaborative: 0.25, cooccurrence: 0.1, content: 0.1, popularity: 0.15, timeOfDay: 0.05 };

const key = (shop, item) => shop + "|" + item;
const sales = (rows) => rows.filter((r) => r.type === "food" && r.status === "collected" && r.placedAt && r.student).sort((a, b) => a.placedAt - b.placedAt);
const band = (h) => (h < 11 ? "breakfast" : h < 16 ? "lunch" : "evening");

/* aggregate statistics from a set of past sales (all strictly before "now") */
function stats(past, now) {
  const campus = new Map(), recentPop = new Map(), byStudent = new Map(), meta = new Map(), bands = new Map(), baskets = [];
  for (const o of past) {
    const keys = new Set();
    for (const it of o.items) {
      if (!it.id) continue;
      const k = key(o.shop, it.id);
      keys.add(k);
      campus.set(k, (campus.get(k) || 0) + it.qty);
      recentPop.set(k, (recentPop.get(k) || 0) + it.qty * Math.exp(-(now - o.placedAt) / (30 * DAY)));
      meta.set(k, { shop: o.shop, id: it.id, name: it.name, price: it.price, cat: it.cat });
      const s = byStudent.get(o.student) || new Map();
      const e = s.get(k) || { qty: 0, last: 0, decayed: 0 };
      e.qty += it.qty; e.last = Math.max(e.last, o.placedAt); e.decayed += it.qty * Math.exp(-(now - o.placedAt) / (21 * DAY));
      s.set(k, e); byStudent.set(o.student, s);
      const b = bands.get(k) || { breakfast: 0, lunch: 0, evening: 0, total: 0 };
      b[band(istHour(o.placedAt))] += it.qty; b.total += it.qty; bands.set(k, b);
    }
    if (keys.size) baskets.push({ student: o.student, keys: [...keys], at: o.placedAt });
  }
  // item → set of students (for cosine) and pair co-occurrence counts
  const itemUsers = new Map();
  byStudent.forEach((m, s) => m.forEach((_, k) => { if (!itemUsers.has(k)) itemUsers.set(k, new Set()); itemUsers.get(k).add(s); }));
  const pair = new Map(), itemBaskets = new Map();
  for (const b of baskets) for (const a of b.keys) {
    itemBaskets.set(a, (itemBaskets.get(a) || 0) + 1);
    for (const c of b.keys) if (a !== c) pair.set(a + "#" + c, (pair.get(a + "#" + c) || 0) + 1);
  }
  return { campus, recentPop, byStudent, meta, bands, itemUsers, pair, itemBaskets, baskets: baskets.length };
}

function cosine(st, a, b) {
  const A = st.itemUsers.get(a), B = st.itemUsers.get(b);
  if (!A || !B) return 0;
  let inter = 0; A.forEach((u) => { if (B.has(u)) inter++; });
  return inter / Math.sqrt(A.size * B.size);
}
function lift(st, a, b) {
  const ab = st.pair.get(a + "#" + b) || 0;
  if (ab < 2) return 0;                                   // minimum support
  return (ab * st.baskets) / ((st.itemBaskets.get(a) || 1) * (st.itemBaskets.get(b) || 1));
}

/* paper baseline score */
function baselineScores(st, student, candidates, now, personalise = true) {
  const mine = personalise ? st.byStudent.get(student) || new Map() : new Map();
  return candidates.map((k) => {
    const e = mine.get(k), F = e ? e.qty : 0, P = st.campus.get(k) || 0;
    const B = e ? Math.max(0, 1 - (now - e.last) / (30 * DAY)) : 0;
    return { key: k, score: 3 * F + Math.log(1 + P) + B, F, P, B: M.round(B, 2), reason: F ? "history" : "popularity" };
  }).sort((a, b) => b.score - a.score || (b.P - a.P));
}

/* advanced hybrid score */
function hybridScores(st, student, candidates, now, { personalise = true, context = [] } = {}) {
  const mine = personalise ? st.byStudent.get(student) || new Map() : new Map();
  const myItems = [...mine.entries()];
  const lastBasket = context.length ? context : myItems.sort((a, b) => b[1].last - a[1].last).slice(0, 3).map(([k]) => k);
  const myCats = new Map(), myShops = new Map();
  let priceSum = 0, priceN = 0;
  myItems.forEach(([k, e]) => { const m = st.meta.get(k) || {}; if (m.cat) myCats.set(m.cat, (myCats.get(m.cat) || 0) + e.qty); myShops.set(m.shop, (myShops.get(m.shop) || 0) + e.qty); if (m.price) { priceSum += m.price * e.qty; priceN += e.qty; } });
  const myPrice = priceN ? priceSum / priceN : null, hb = band(istHour(now));
  const raw = candidates.map((k) => {
    const m = st.meta.get(k) || {};
    const e = mine.get(k);
    const collaborative = myItems.reduce((s, [j, ej]) => (j === k ? s : s + cosine(st, k, j) * Math.log(1 + ej.qty)), 0);
    const cooccurrence = lastBasket.reduce((s, j) => (j === k ? s : s + lift(st, j, k)), 0);
    const content = (myCats.get(m.cat) || 0) * 0.6 + (myShops.get(m.shop) || 0) * 0.4 + (myPrice && m.price ? Math.max(0, 1 - Math.abs(m.price - myPrice) / myPrice) : 0);
    const b = st.bands.get(k);
    return { key: k, personal: e ? e.decayed : 0, collaborative, cooccurrence, content, popularity: Math.log(1 + (st.recentPop.get(k) || 0)), timeOfDay: b && b.total >= 20 ? b[hb] / b.total : 0 };
  });
  const max = {};
  Object.keys(WEIGHTS).forEach((c) => { max[c] = Math.max(1e-9, ...raw.map((r) => r[c])); });
  return raw.map((r) => {
    const parts = Object.fromEntries(Object.keys(WEIGHTS).map((c) => [c, r[c] / max[c]]));
    const score = Object.entries(WEIGHTS).reduce((s, [c, w]) => s + w * parts[c], 0);
    const top = Object.entries(parts).map(([c, v]) => [c, v * WEIGHTS[c]]).sort((a, b) => b[1] - a[1])[0];
    return { key: r.key, score, parts, reason: top && top[1] > 0 ? top[0] : "popularity" };
  }).sort((a, b) => b.score - a.score);
}

/* ---------------- evaluation ---------------- */
function evaluate(rows) {
  const all = sales(rows);
  const byStudent = new Map();
  all.forEach((o) => { if (!byStudent.has(o.student)) byStudent.set(o.student, []); byStudent.get(o.student).push(o); });
  const acc = { popularity: [], baseline: [], hybrid: [], baselineDiscovery: [], hybridDiscovery: [] };
  let students = 0, unreachable = 0;
  for (const [student, list] of byStudent) {
    if (list.length < 2) continue;
    const held = list[list.length - 1];
    const past = all.filter((o) => o.placedAt < held.placedAt);   // no future information
    const st = stats(past, held.placedAt);
    const relevant = new Set(held.items.filter((i) => i.id).map((i) => key(held.shop, i.id)));
    if (!relevant.size) continue;
    students++;
    const seen = new Set((st.byStudent.get(student) || new Map()).keys());
    const universe = [...st.campus.keys()];
    const unseen = universe.filter((k) => !seen.has(k));
    const newRelevant = new Set([...relevant].filter((k) => !seen.has(k)));
    relevant.forEach((k) => { if (!st.campus.has(k)) unreachable++; });
    const score = (ranked, rel) => {
      const shown = ranked.slice(0, TOP).map((r) => r.key);
      const hits = shown.filter((k) => rel.has(k));
      return { hits: hits.length, shown: shown.length, relevant: rel.size, repeatHits: hits.filter((k) => seen.has(k)).length, newHits: hits.filter((k) => !seen.has(k)).length };
    };
    const pop = unseen.map((k) => ({ key: k, score: st.campus.get(k) })).sort((a, b) => b.score - a.score);
    acc.popularity.push(score(pop, relevant));
    acc.baseline.push(score(baselineScores(st, student, universe, held.placedAt), relevant));
    acc.hybrid.push(score(hybridScores(st, student, universe, held.placedAt), relevant));
    if (newRelevant.size) {
      acc.baselineDiscovery.push(score(baselineScores(st, student, unseen, held.placedAt), newRelevant));
      acc.hybridDiscovery.push(score(hybridScores(st, student, unseen, held.placedAt), newRelevant));
    }
  }
  const agg = (list) => {
    if (!list.length) return { students: 0, precisionAt3: null, recallAt3: null };
    const shown = list.reduce((s, r) => s + r.shown, 0);
    return {
      students: list.length,
      precisionAt3: shown ? M.round(list.reduce((s, r) => s + r.hits, 0) / shown) : null,
      recallAt3: M.round(M.mean(list.map((r) => r.hits / r.relevant))),
      repeatItemHits: list.reduce((s, r) => s + r.repeatHits, 0), newItemHits: list.reduce((s, r) => s + r.newHits, 0),
    };
  };
  const report = {
    model: "recommendation", versions: VERSION, evaluatedStudents: students, exploratory: students < EXPLORATORY,
    heldOutItemsNeverSeenBefore: unreachable,
    paperPopularityBaseline: { ...agg(acc.popularity), protocol: "Unseen items ranked by campus popularity before the held-out order (paper §VII). Not the accuracy of the live recommender." },
    liveBaseline: { all: agg(acc.baseline), discovery: agg(acc.baselineDiscovery) },
    advancedHybrid: { all: agg(acc.hybrid), discovery: agg(acc.hybridDiscovery), weights: WEIGHTS },
  };
  const b = report.liveBaseline.all, h = report.advancedHybrid.all;
  report.selection = students >= 50 && h.precisionAt3 != null && b.precisionAt3 != null && h.precisionAt3 - b.precisionAt3 >= 0.03
    ? { live: "hybrid", reason: "Advanced hybrid raised Precision@3 by ≥0.03 over ≥50 students." }
    : { live: "baseline", reason: "Advanced hybrid has not beaten the 3F + ln(1+P) + B baseline by ≥0.03 Precision@3 over ≥50 students yet." };
  return report;
}

/* ---------------- live sections ---------------- */
function liveSections(rows, vendors, student, { useHybrid = false, personalise = true, context = [], now = Date.now() } = {}) {
  const past = sales(rows);
  const st = stats(past, now);
  const available = new Map();
  for (const v of vendors) {
    if (v.status === "closed") continue;
    for (const m of v.menu || []) if (m.inStock !== false && m.id) available.set(key(v.id, m.id), { shopId: v.id, shop: v.name, emoji: v.emoji, itemId: m.id, name: m.name, price: m.price, cat: m.cat });
  }
  const cand = [...available.keys()];
  const view = (k, extra) => ({ ...available.get(k), ...extra });
  const mine = personalise && student ? st.byStudent.get(student) : null;
  const isNew = !mine || !mine.size;
  let ranked;
  if (useHybrid && !isNew) ranked = hybridScores(st, student, cand, now, { personalise, context }).map((r) => ({ ...r, model: VERSION.advanced }));
  else ranked = baselineScores(st, student, cand, now, personalise && !isNew).map((r) => ({ ...r, model: VERSION.baseline }));
  const explain = (r) => {
    const e = mine && mine.get(r.key);
    if (e && (r.reason === "history" || r.reason === "personal")) return `You've ordered this ${e.qty} time${e.qty > 1 ? "s" : ""}`;
    if (r.reason === "collaborative") return "Students with similar orders liked this";
    if (r.reason === "cooccurrence") return "Often ordered with your recent items";
    if (r.reason === "content") return "Similar to items you buy";
    if (r.reason === "timeOfDay") return "Popular at this time of day";
    const P = st.campus.get(r.key) || 0;
    return P ? `Popular on campus · ordered ${P} time${P > 1 ? "s" : ""}` : "New on the menu";
  };
  const forYou = ranked.filter((r) => available.has(r.key)).slice(0, TOP).map((r) => view(r.key, { reason: explain(r), model: r.model }));
  const orderAgain = mine ? [...mine.entries()].filter(([k]) => available.has(k)).sort((a, b) => b[1].decayed - a[1].decayed).slice(0, 6).map(([k, e]) => view(k, { reason: `Ordered ${e.qty}×` })) : [];
  const month = new Map(), week = new Map(), prior = new Map();
  past.forEach((o) => o.items.forEach((it) => {
    if (!it.id) return; const k = key(o.shop, it.id), age = now - o.placedAt;
    if (age <= 30 * DAY) month.set(k, (month.get(k) || 0) + it.qty);
    if (age <= 7 * DAY) week.set(k, (week.get(k) || 0) + it.qty);
    else if (age <= 28 * DAY) prior.set(k, (prior.get(k) || 0) + it.qty);
  }));
  const popular = [...month.entries()].filter(([k]) => available.has(k)).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => view(k, { reason: `${n} ordered in the last 30 days` }));
  const trending = [...week.entries()].filter(([k, n]) => available.has(k) && n >= 3)
    .map(([k, n]) => [k, n, n / 7 / (((prior.get(k) || 0) + 1) / 21)]).filter(([, , r]) => r >= 1.5)
    .sort((a, b) => b[2] - a[2]).slice(0, 6).map(([k, n]) => view(k, { reason: `${n} this week, up from before` }));
  const anchors = context.length ? context : mine ? [...mine.entries()].sort((a, b) => b[1].last - a[1].last).slice(0, 2).map(([k]) => k) : [];
  const together = [];
  for (const a of anchors) for (const k of cand) {
    if (anchors.includes(k) || together.some((t) => t.key === k)) continue;
    const l = lift(st, a, k);
    if (l > 1) together.push({ key: k, l, with: (st.meta.get(a) || {}).name });
  }
  together.sort((a, b) => b.l - a.l);
  return {
    model: forYou[0] ? forYou[0].model : VERSION.baseline, newCustomer: isNew, personalised: personalise,
    recommendedForYou: forYou, orderAgain, popularOnCampus: popular, trending,
    frequentlyTogether: together.slice(0, 4).map((t) => view(t.key, { reason: `Often bought with ${t.with}` })),
  };
}

module.exports = { VERSION, WEIGHTS, EXPLORATORY, stats, baselineScores, hybridScores, evaluate, liveSections, key };

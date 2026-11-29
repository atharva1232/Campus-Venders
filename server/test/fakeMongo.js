/* Minimal in-memory stand-in for the MongoDB collection methods used by the analytics
   routes (tests only). Supports equality, dotted paths, $ne, $in, $exists, $gt/$gte/$lt/$lte,
   $set, $push, $inc, sort/skip/limit, and $match/$group aggregation with $sum/$avg/$abs. */
"use strict";
const get = (o, p) => p.split(".").reduce((v, k) => (v == null ? undefined : v[k]), o);
const setPath = (o, p, val) => { const ks = p.split("."); let c = o; ks.slice(0, -1).forEach((k) => { c[k] = c[k] ?? {}; c = c[k]; }); c[ks[ks.length - 1]] = val; };
const cmp = (a, b) => (a instanceof Date ? a.getTime() : a) - (b instanceof Date ? b.getTime() : b);

function matches(doc, f = {}) {
  return Object.entries(f).every(([k, cond]) => {
    if (k === "$or") return cond.some((c) => matches(doc, c));
    const v = get(doc, k);
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      return Object.entries(cond).every(([op, x]) => ({
        $ne: () => (x === null ? v != null : v !== x), $in: () => x.includes(v), $exists: () => (v !== undefined) === x,
        $gt: () => v != null && cmp(v, x) > 0, $gte: () => v != null && cmp(v, x) >= 0, $lt: () => v != null && cmp(v, x) < 0, $lte: () => v != null && cmp(v, x) <= 0,
      }[op] || (() => false))());
    }
    return v === cond || (v instanceof Date && cond instanceof Date && v.getTime() === cond.getTime());
  });
}
function apply(doc, u, inserting) {
  if (inserting) for (const [k, v] of Object.entries(u.$setOnInsert || {})) setPath(doc, k, v);
  for (const [k, v] of Object.entries(u.$set || {})) setPath(doc, k, v);
  for (const k of Object.keys(u.$unset || {})) { const ks = k.split("."); const parent = ks.length > 1 ? get(doc, ks.slice(0, -1).join(".")) : doc; if (parent) delete parent[ks[ks.length - 1]]; }
  for (const [k, v] of Object.entries(u.$pull || {})) { const a = get(doc, k); if (Array.isArray(a)) setPath(doc, k, a.filter((x) => !(v && typeof v === "object" ? matches(x, v) : x === v))); }
  for (const [k, v] of Object.entries(u.$inc || {})) setPath(doc, k, (get(doc, k) || 0) + v);
  for (const [k, v] of Object.entries(u.$push || {})) {
    let a = get(doc, k) || [];
    if (v && v.$each) { a.push(...v.$each); if (v.$slice != null) a = v.$slice < 0 ? a.slice(v.$slice) : a.slice(0, v.$slice); } else a.push(v);
    setPath(doc, k, a);
  }
}
function cursor(list) {
  let rows = list.slice();
  const c = {
    sort(s) { const [[k, d]] = Object.entries(s); rows.sort((a, b) => d * (cmp(get(a, k), get(b, k)) || 0)); return c; },
    skip(n) { rows = rows.slice(n); return c; }, limit(n) { rows = rows.slice(0, n); return c; },
    async toArray() { return rows.map((r) => structuredClone(r)); }, async next() { return rows[0] ? structuredClone(rows[0]) : null; },
  };
  return c;
}
function collection() {
  const docs = [];
  return {
    docs,
    find: (f) => cursor(docs.filter((d) => matches(d, f))),
    findOne: async (f) => { const d = docs.find((x) => matches(x, f)); return d ? structuredClone(d) : null; },
    insertOne: async (d) => { if (d._id != null && docs.some((x) => x._id === d._id)) { const e = new Error("duplicate key"); e.code = 11000; throw e; } docs.push(structuredClone({ _id: d._id ?? "id" + docs.length + Math.random(), ...d })); return { insertedId: d._id }; },
    insertMany: async (ds) => { ds.forEach((d) => docs.push(structuredClone({ _id: d._id ?? "id" + docs.length + Math.random(), ...d }))); },
    updateOne: async (f, u, o = {}) => {
      let d = docs.find((x) => matches(x, f));
      if (!d && o.upsert) { d = Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v !== "object" || v instanceof Date)); apply(d, u, true); docs.push(d); return { upsertedCount: 1, modifiedCount: 0 }; }
      if (d) apply(d, u); return { modifiedCount: d ? 1 : 0, matchedCount: d ? 1 : 0 };
    },
    findOneAndUpdate: async (f, u, o = {}) => {
      let d = docs.find((x) => matches(x, f));
      if (!d && o.upsert) { d = Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v !== "object" || v instanceof Date)); docs.push(d); apply(d, u, true); return structuredClone(d); }
      if (!d) return null;
      const before = structuredClone(d); apply(d, u);
      return o.returnDocument === "after" ? structuredClone(d) : before;
    },
    findOneAndDelete: async (f) => { const i = docs.findIndex((x) => matches(x, f)); return i < 0 ? null : docs.splice(i, 1)[0]; },
    deleteOne: async (f) => { const i = docs.findIndex((x) => matches(x, f)); if (i >= 0) docs.splice(i, 1); return { deletedCount: i >= 0 ? 1 : 0 }; },
    replaceOne: async (f, doc, o = {}) => { const i = docs.findIndex((x) => matches(x, f)); if (i >= 0) docs[i] = structuredClone(doc); else if (o.upsert) docs.push(structuredClone(doc)); return { modifiedCount: i >= 0 ? 1 : 0 }; },
    distinct: async (k, f) => [...new Set(docs.filter((d) => matches(d, f)).map((d) => get(d, k)))],
    createIndex: async () => {},
    updateMany: async (f, u) => { const ds = docs.filter((x) => matches(x, f)); ds.forEach((d) => apply(d, u)); return { modifiedCount: ds.length }; },
    deleteMany: async (f) => { for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i], f)) docs.splice(i, 1); },
    countDocuments: async (f) => docs.filter((d) => matches(d, f)).length,
    aggregate: (pipe) => ({
      async toArray() {
        let rows = docs.slice();
        for (const st of pipe) {
          if (st.$match) rows = rows.filter((d) => matches(d, st.$match));
          if (st.$group) {
            const g = new Map(), keyOf = (d) => (typeof st.$group._id === "string" ? get(d, st.$group._id.slice(1)) : JSON.stringify(Object.fromEntries(Object.entries(st.$group._id).map(([k, v]) => [k, get(d, v.slice(1))]))));
            const val = (d, e) => (typeof e === "number" ? e : e.$abs ? Math.abs(get(d, e.$abs.slice(1))) : get(d, e.slice(1)));
            for (const d of rows) { const k = keyOf(d); if (!g.has(k)) g.set(k, []); g.get(k).push(d); }
            rows = [...g.entries()].map(([k, ds]) => {
              const out = { _id: typeof st.$group._id === "string" ? k : JSON.parse(k) };
              for (const [f, spec] of Object.entries(st.$group)) {
                if (f === "_id") continue;
                if (spec.$sum !== undefined) out[f] = ds.reduce((s, d) => s + val(d, spec.$sum), 0);
                if (spec.$avg !== undefined) out[f] = ds.reduce((s, d) => s + val(d, spec.$avg), 0) / ds.length;
              }
              return out;
            });
          }
        }
        return rows;
      },
    }),
  };
}
const fakeDb = (names) => Object.fromEntries(names.map((n) => [n, collection()]));
module.exports = { fakeDb, matches };

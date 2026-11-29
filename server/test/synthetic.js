/* SYNTHETIC DATA — for isolated tests and pipeline benchmarks only.
   Every document carries synthetic: true. Never insert these into a real database and
   never report metrics computed on them as real-world accuracy. */
"use strict";
const { rng } = require("../analytics/ml");

const SHOPS = [
  { id: "syn-chai", name: "Synthetic Chai", avgServe: 1.5, status: "open", queue: 2, menu: [["c1", "Tea", 15, "Drinks"], ["c2", "Coffee", 20, "Drinks"], ["c3", "Samosa", 25, "Snacks"], ["c4", "Bun", 30, "Snacks"]] },
  { id: "syn-tiffin", name: "Synthetic Tiffin", avgServe: 3, status: "open", queue: 4, menu: [["t1", "Idli", 40, "Breakfast"], ["t2", "Dosa", 55, "Breakfast"], ["t3", "Thali", 90, "Meals"], ["t4", "Curd Rice", 45, "Meals"]] },
  { id: "syn-print", name: "Synthetic Print", avgServe: 4, status: "busy", queue: 3, print: { bw: 2, color: 10 }, menu: [["p1", "Binding", 30, "Services"]] },
].map((s) => ({ ...s, menu: s.menu.map(([id, name, price, cat]) => ({ id, name, price, cat, inStock: true })) }));

function generate({ days = 90, students = 60, seed = 1, end = Date.parse("2026-11-20T12:00:00Z") } = {}) {
  const r = rng(seed), start = end - days * 864e5, orders = [];
  const people = Array.from({ length: students }, (_, i) => ({ id: "syn-s" + i, rate: 0.05 + r() * 0.5, reliable: 0.75 + r() * 0.24, fav: Math.floor(r() * 4), churnAt: r() < 0.3 ? start + r() * days * 864e5 : Infinity }));
  const history = new Map();
  let n = 0;
  for (let t = start; t < end; t += 864e5) {
    const dow = new Date(t + 330 * 60000).getUTCDay(), dayBoost = dow === 0 ? 0.3 : dow === 6 ? 0.6 : 1;
    for (const p of people) {
      if (t > p.churnAt || r() > p.rate * dayBoost) continue;
      const shop = r() < 0.15 ? SHOPS[2] : SHOPS[r() < 0.5 ? 0 : 1];
      const hour = shop.id === "syn-tiffin" && r() < 0.6 ? 8 + Math.floor(r() * 3) : 11 + Math.floor(r() * 8);
      const placed = t - (t % 864e5) + (hour * 60 - 330 + Math.floor(r() * 60)) * 60000;
      const queue = Math.floor(r() * 9), active = Math.floor(r() * 4), isPrint = shop.id === "syn-print";
      const items = isPrint ? [{ name: "print job", qty: 1, price: 20 }]
        : [shop.menu[(p.fav + (r() < 0.3 ? 1 : 0)) % shop.menu.length], ...(r() < 0.35 ? [shop.menu[Math.floor(r() * shop.menu.length)]] : [])]
          .map((m) => ({ id: m.id, name: m.name, price: m.price, cat: m.cat, qty: 1 + (r() < 0.2 ? 1 : 0) }));
      const qty = items.reduce((s, i) => s + i.qty, 0), pages = isPrint ? 1 + Math.floor(r() * 30) : 0;
      const h = history.get(p.id) || { collected: 0, cancelled: 0, missed: 0 };
      const trust = Math.max(0, Math.min(100, 80 + Math.min(20, h.collected * 2) - h.cancelled * 10 - h.missed * 15));
      const service = shop.avgServe * (Math.max(queue, active) + 1) * (0.8 + 0.15 * qty) + pages * 0.15 + (hour >= 12 && hour <= 13 ? 3 : 0) + r() * 3;
      const u = r();
      const status = u < 0.05 ? "rejected" : u < 0.05 + (1 - p.reliable) * 0.5 ? "cancelled" : u < 0.05 + (1 - p.reliable) ? "no_show" : "collected";
      const readyAt = ["collected", "no_show"].includes(status) ? placed + service * 60000 : null;
      if (status === "collected") h.collected++; else if (status === "cancelled") h.cancelled++; else if (status === "no_show") h.missed++;
      history.set(p.id, h);
      const id = "syn-o" + n++;
      orders.push({
        _id: id, vendorId: shop.id, studentId: p.id, status, synthetic: true, createdAt: new Date(placed),
        data: { id, type: isPrint ? "print" : "food", items, total: items.reduce((s, i) => s + i.qty * i.price, 0), createdAt: placed, ...(isPrint ? { print: { pages, copies: 1, color: r() < 0.3 ? "color" : "bw" } } : {}) },
        analytics: {
          placedAt: new Date(placed), queueAtPlacement: queue, acceptedActiveAtPlacement: active, trustAtPlacement: trust,
          acceptedAt: status !== "rejected" && status !== "cancelled" ? new Date(placed + 60000) : null, readyAt: readyAt ? new Date(readyAt) : null,
          collectedAt: status === "collected" ? new Date(readyAt + 300000) : null,
          rejectedAt: status === "rejected" ? new Date(placed + 60000) : null, cancelledAt: status === "cancelled" ? new Date(placed + 30000) : null,
          noShowAt: status === "no_show" ? new Date(readyAt + 3600e3) : null,
        },
      });
    }
  }
  return { shops: SHOPS, orders };
}

module.exports = { generate, SHOPS };

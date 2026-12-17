// NFSR-SUP-004 (history first page <= 2 s, filtered search <= 1 s, p95) and NFSR-SUP-007 (CSV/JSON export of 10,000 supplies
// starts within 10 s). Real HTTP against the real server on a REAL MongoDB replica set (db forced to *_test).
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" SUPPLIES=10000 node scripts/benchmarks/supply-list-export.mjs
import { startHarness } from "../../tests/helpers/harness.mjs";
import { seedStock } from "../../tests/helpers/seedStock.mjs";
import mongoose from "mongoose";
const N = Number(process.env.SUPPLIES || 10000);
const h = await startHarness({ dbName: "zutrad_list_bench_test", port: 5123, users: { sa1: "superadmin" } });
const { T, BASE, U } = h;
const load = async (n) => (await import(`../../models/${n}.js`)).default;
const [Client, Supply, StockAllocation] = await Promise.all(["Client", "Supply", "StockAllocation"].map(load));
const clients = await Client.insertMany(Array.from({ length: 40 }, (_, i) => ({ companyName: `Client ${i}` })));
const { item, allocation } = await seedStock({ quantity: 1000000, description: "Printhead bench" });
const docs = Array.from({ length: N }, (_, i) => {
  const d = new Date(Date.now() - (i % 300) * 86400000), key = d.toISOString().slice(0, 10), lines = 1 + (i % 3);
  return { client: clients[i % 40]._id, user: U.sa1._id, status: "posted", supplyDate: d, supplyDateKey: key, postedAt: d, createdAt: d, updatedAt: d,
    lines: Array.from({ length: lines }, () => ({ _id: new mongoose.Types.ObjectId(), itemType: "part", sourceKind: "general_stock", storeItem: item._id, storeAllocation: allocation._id, serialNumber: item.serialNumber, goodsSupplied: "Printhead bench", quantity: 1, status: "posted" })) };
});
for (let i = 0; i < docs.length; i += 2000) await Supply.collection.insertMany(docs.slice(i, i + 2000));
const get = async (p) => { const t = performance.now(); const r = await fetch(BASE + p, { headers: { Authorization: `Bearer ${T.sa1}` } }); const ttfb = performance.now() - t; const body = await r.text(); return { status: r.status, ttfbMs: Math.round(ttfb), totalMs: Math.round(performance.now() - t), bytes: body.length }; };
const p95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };
const rep = async (path, n) => { const xs = []; let last; for (let i = 0; i < n; i++) { last = await get(path); xs.push(last.totalMs); } return { p95Ms: p95(xs), runs: xs, status: last.status }; };
const out = { supplies: N };
out["004_first_page"] = { ...(await rep("/supply/history?size=25&page=1", 10)), budgetMs: 2000 };
out["004_search"] = { ...(await rep("/supply/history?size=25&search=client%2017", 10)), budgetMs: 1000 };
out["007_csv"] = { ...(await get("/supply/export?format=csv")), budgetStartMs: 10000 };
out["007_json"] = { ...(await get("/supply/export?format=json")), budgetStartMs: 10000 };
for (const k of ["004_first_page", "004_search"]) out[k].pass = out[k].status === 200 && out[k].p95Ms <= out[k].budgetMs;
for (const k of ["007_csv", "007_json"]) out[k].pass = out[k].status === 200 && out[k].ttfbMs <= out[k].budgetStartMs;
console.log(JSON.stringify(out, null, 1));
await h.finish();

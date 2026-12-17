// Store performance benchmark: NFSR-STO-003 (list/search), 004 (import), 005 (export), 013 (serial preview).
//   Targets: first page p95 <= 2 s; search/filter p95 <= 1 s; 500 valid rows validate+commit <= 30 s;
//            first byte of a 10,000-row export <= 10 s; next-serial p95 <= 500 ms.
// Run ONLY against a TEST database (name must end in _test). The server must be running against it.
//   node scripts/benchmark-store.mjs --seed                              10,000 items (stock codes BM-*)
//   BENCH_TOKEN=<superadmin JWT> node scripts/benchmark-store.mjs --run [--base=http://localhost:5000] [--users=20] [--n=100]
//   MONGO_URI="mongodb://127.0.0.1:27018/zutrad_bench_test?replicaSet=zutradTest&directConnection=true" node scripts/benchmark-store.mjs --auto
//        ONE COMMAND (CP011): empties that _test DB, starts its own server on :5199, seeds, makes its own Super Admin token, runs, stops the server.
//   node scripts/benchmark-store.mjs --cleanup                           DROPS the whole _test database
// --run prints p50/p95/p99 + environment, writes store-benchmark-<date>.json, exits 1 if any target is missed.
// STATUS: --seed/--run written in Checkpoint 006; --auto added in Checkpoint 011. Neither has been executed yet.
import "dotenv/config";
import fs from "fs";
import os from "os";
import { performance } from "perf_hooks";
import mongoose from "mongoose";
import { spawn } from "child_process";
import jwt from "jsonwebtoken";

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? true]; }));
let BASE = args.base || "http://localhost:5000";
const USERS = Number(args.users || 20);
const N = Number(args.n || 100);
let TOKEN = process.env.BENCH_TOKEN;
const SEED_ITEMS = 10000;
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)]; };
const stats = (xs) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99), max: Math.max(...xs) });
const H = () => ({ Authorization: `Bearer ${TOKEN}` });

const connect = async () => {
  const uri = process.env.MONGO_URI;
  if (!uri || !/_test(\?|$)/.test(new URL(uri).pathname + (new URL(uri).search || ""))) throw new Error("MONGO_URI must point at a database whose name ends in _test");
  await mongoose.connect(uri);
};

const seed = async () => {
  await connect();
  const { default: StoreItem } = await import("../models/StoreItem.js");
  const { default: StockAllocation } = await import("../models/StockAllocation.js");
  const { default: StockMovement } = await import("../models/StockMovement.js");
  const { prefixForMachine } = await import("../utils/serialFormat.js");
  const { raiseSequence, reserveSerials } = await import("../services/serialAllocator.js"); // NFSR-STO-009: serials only through the allocator
  const { ensureMachineCategories, refreshCatalog } = await import("../services/machineCategories.js");
  await ensureMachineCategories(); await refreshCatalog(); // the prefix map is master data: load it in this process too
  const prefix = prefixForMachine("Macsa ID");
  const items = [], allocs = [], moves = [], resv = [];
  for (let i = 1; i <= SEED_ITEMS; i++) {
    const _id = new mongoose.Types.ObjectId(), a = new mongoose.Types.ObjectId();
    const serial = `${prefix}-${String(i).padStart(5, "0").replace(/^0(\d{4})$/, "$1")}`;
    items.push({ _id, itemType: i % 5 === 0 ? "Consumable" : "Part", stockCode: `BM-${i}`, stockCodeKey: `BM-${i}`.toUpperCase(), serialNumber: serial, machinePart: `Benchmark part ${i}`, machine: "Macsa ID", ...(i % 5 ? { classification: i % 2 ? "Main" : "Spare", classificationStatus: "confirmed" } : {}), isActive: true, createdAt: new Date(), updatedAt: new Date() });
    allocs.push({ _id: a, item: _id, ownerType: "general", ownerId: null, ownerKey: "general", quantity: i % 50, assignedQuantity: 0, lowStock: { flagged: false, since: null }, createdAt: new Date(), updatedAt: new Date() });
    moves.push({ item: _id, allocation: a, ownerType: "general", ownerId: null, movementType: "opening", balanceScope: "available", quantityChange: i % 50, balanceBefore: 0, balanceAfter: i % 50, reason: "[benchmark]", createdAt: new Date(), effectiveAt: new Date() });
    resv.push({ serial, source: "migration", itemType: "part" });
  }
  await StoreItem.collection.insertMany(items); await StockAllocation.collection.insertMany(allocs);
  await StockMovement.collection.insertMany(moves); await reserveSerials(resv);
  await raiseSequence(prefix, SEED_ITEMS, { allowStandalone: true });
  console.log(`Seeded ${SEED_ITEMS} items under prefix ${prefix}.`);
  await mongoose.disconnect();
};

const cleanup = async () => {
  // Serial reservations are permanent and only the allocator may write them (NFSR-STO-009), so the
  // benchmark data is removed by dropping the throwaway _test database.
  await connect();
  await mongoose.connection.dropDatabase();
  console.log(`Dropped database ${mongoose.connection.name}.`);
  await mongoose.disconnect();
};

const timeOne = async (path) => { const t = performance.now(); const r = await fetch(BASE + path, { headers: H() }); await r.arrayBuffer(); return { ms: performance.now() - t, ok: r.ok, status: r.status }; };
// N sequential rounds, USERS in parallel each round = shared workload
const load = async (path, rounds = N) => {
  const out = [];
  for (let i = 0; i < rounds; i += USERS) out.push(...await Promise.all(Array.from({ length: Math.min(USERS, rounds - i) }, () => timeOne(typeof path === "function" ? path() : path))));
  return { ms: out.map((o) => o.ms), failures: out.filter((o) => !o.ok).length };
};

const importBench = async () => {
  const tpl = await (await fetch(`${BASE}/store/import/template?format=csv`, { headers: H() })).text();
  const header = tpl.replace(/^﻿/, "").split(/\r?\n/)[0].split(",").map((h) => h.replace(/^"|"$/g, ""));
  const stamp = Date.now();
  const val = { "Item Type": () => "Part", "Stock Code": (i) => `BMI-${stamp}-${i}`, "Description": (i) => `Imported benchmark part ${i}`, "Machine Type": () => "Macsa ID", "Main or Spare": () => "Main", "Opening Quantity": () => "5" };
  const rows = Array.from({ length: 500 }, (_, i) => header.map((h) => (val[h] ? val[h](i) : "")).join(","));
  const csv = [header.join(","), ...rows].join("\r\n");
  const form = new FormData(); form.append("file", new Blob([csv], { type: "text/csv" }), "benchmark.csv");
  const t0 = performance.now();
  const pr = await fetch(`${BASE}/store/import/preview`, { method: "POST", headers: H(), body: form });
  const prev = await pr.json();
  if (!pr.ok) throw new Error(`preview failed: ${JSON.stringify(prev).slice(0, 300)}`);
  const tPreview = performance.now() - t0;
  const t1 = performance.now();
  const cr = await fetch(`${BASE}/store/import/${prev.id || prev._id || prev.batchId}/confirm`, { method: "POST", headers: { ...H(), "Content-Type": "application/json" }, body: JSON.stringify({ acknowledgeRegistrationOnly: true }) });
  const done = await cr.json();
  return { previewMs: tPreview, commitMs: performance.now() - t1, totalMs: performance.now() - t0, ok: cr.ok, response: cr.ok ? undefined : done };
};

const run = async () => {
  if (!TOKEN) throw new Error("Set BENCH_TOKEN to a Super Admin JWT");
  const res = {}, fails = [];
  const check = (name, value, limit) => { res[name] = { ...value, limitMs: limit, pass: value.p95 <= limit }; if (!res[name].pass) fails.push(name); };
  const list = await load("/store/list?page=1&pageSize=25"); check("NFSR-STO-003 first page", stats(list.ms), 2000); res["NFSR-STO-003 first page"].failures = list.failures;
  const terms = ["Benchmark", "BM-1", "BM-77", "Macsa", "part 99"];
  const search = await load(() => `/store/list?q=${encodeURIComponent(terms[Math.floor(Math.random() * terms.length)])}&pageSize=25`); check("NFSR-STO-003 search", stats(search.ms), 1000); res["NFSR-STO-003 search"].failures = search.failures;
  const filt = await load("/store/list?machine=Macsa%20ID&itemType=Part&pageSize=25"); check("NFSR-STO-003 filter", stats(filt.ms), 1000); res["NFSR-STO-003 filter"].failures = filt.failures;
  const ns = await load("/store/next-serial?machine=Macsa%20ID"); check("NFSR-STO-013 next-serial", stats(ns.ms), 500); res["NFSR-STO-013 next-serial"].failures = ns.failures;
  // export: time to first byte of the body
  const t = performance.now(); const ex = await fetch(`${BASE}/store/export?pageSize=10000`, { headers: H() }); const reader = ex.body.getReader(); await reader.read(); const ttfb = performance.now() - t;
  let bytes = 0; for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.length; }
  res["NFSR-STO-005 export first byte"] = { ms: ttfb, limitMs: 10000, pass: ex.ok && ttfb <= 10000, status: ex.status, bytesAfterFirstChunk: bytes }; if (!res["NFSR-STO-005 export first byte"].pass) fails.push("NFSR-STO-005");
  const imp = await importBench(); res["NFSR-STO-004 import 500 rows"] = { ...imp, limitMs: 30000, pass: imp.ok && imp.commitMs <= 30000 }; if (!res["NFSR-STO-004 import 500 rows"].pass) fails.push("NFSR-STO-004");
  const out = { when: new Date().toISOString(), base: BASE, users: USERS, requestsPerCheck: N, env: { node: process.version, cpus: os.cpus().length, mem: os.totalmem(), platform: os.platform() }, results: res, failed: fails };
  const file = `store-benchmark-${out.when.slice(0, 10)}.json`; fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out.results, null, 2), `\nsaved ${file}`, fails.length ? `\nFAILED: ${fails.join(", ")}` : "\nAll targets met.");
  process.exit(fails.length ? 1 : 0);
};

// CP011: self-contained run. Order matters: the server must start on an EMPTY database (its start-up
// serial gate then opens issuance), and only then is the benchmark data seeded.
const auto = async () => {
  await connect();
  await mongoose.connection.dropDatabase();
  const { default: User } = await import("../models/User.js");
  const user = await User.create({ firstName: "Bench", surname: "T", email: "bench@t.io", passwordHash: "x", role: "superadmin", isApproved: true });
  await mongoose.disconnect();
  const secret = "bench-secret", port = 5199;
  BASE = `http://127.0.0.1:${port}`; TOKEN = jwt.sign({ id: String(user._id), role: "superadmin", permissions: [] }, secret);
  if (await fetch(`${BASE}/schedules/config`).then(() => true, () => false)) throw new Error(`port ${port} is already in use`);
  const server = spawn("node", ["server.js"], { env: { ...process.env, PORT: String(port), MONGO_URI: process.env.MONGO_URI, MONGODB_URI: process.env.MONGO_URI, JWT_SECRET: secret }, stdio: "ignore" });
  process.on("exit", () => server.kill());
  let up = false;
  for (let i = 0; i < 120 && !up; i++) { up = await fetch(`${BASE}/schedules/config`).then(() => true, () => false); if (!up) await new Promise((r) => setTimeout(r, 250)); }
  if (!up) throw new Error("server did not start");
  await seed();
  await run();
};

if (args.auto) await auto(); else if (args.seed) await seed(); else if (args.run) await run(); else if (args.cleanup) await cleanup(); else console.log("use --seed, --run or --cleanup (see header)");

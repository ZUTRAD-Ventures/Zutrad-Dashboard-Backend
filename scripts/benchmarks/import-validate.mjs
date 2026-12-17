// NFSR-SUP-018 benchmark: validateImport for N entries (default 500) must finish <= 15 s.
// Needs a MongoDB REPLICA SET (see scripts/init-zutrad-test-replica.cjs). NOT RUN in the sandbox.
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" ROWS=500 node scripts/benchmarks/import-validate.mjs
// Prints one JSON line: { rows, runs:[ms...], medianMs, p95Ms, budgetMs, pass }. Database name is forced to *_test.
import mongoose from "mongoose";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ROWS = Number(process.env.ROWS || 500), RUNS = Number(process.env.RUNS || 5), BUDGET = 15000;
const u = new URL(process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/x_test"); u.pathname = "/zutrad_import_bench_test";
await mongoose.connect(u.toString()); await mongoose.connection.dropDatabase();
const load = async (n) => (await import(`../../models/${n}.js`)).default;
const [Client, User] = await Promise.all(["Client", "User"].map(load));
const { seedStock } = await import("../../tests/helpers/seedStock.mjs");
const { validateImport } = await import("../../services/supply/imports.js");

const actor = await User.create({ firstName: "Bench", surname: "T", email: "bench@t.io", passwordHash: "x", role: "superadmin", isApproved: true });
const clients = await Client.insertMany(Array.from({ length: 50 }, (_, i) => ({ companyName: `Bench Client ${i}` })));
const serials = [];
for (let i = 0; i < ROWS; i++) serials.push((await seedStock({ description: `bench ${i}`, quantity: 1000 })).serial);

const day = new Date().toISOString().slice(0, 10);
const header = "Entry Key,Recipient,Supply Date,Item Type,Serial or Stock Code,Quantity,Taken From,Source,Justification,Attachment File Names";
const lines = Array.from({ length: ROWS }, (_, i) => `E${i},Bench Client ${i % 50},${day},part,${serials[i]},1,,general_stock,,`);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "import-bench-"));
const sheet = { path: path.join(dir, "bench.csv"), originalname: "bench.csv" };
await fs.writeFile(sheet.path, [header, ...lines].join("\n"));

const runs = [];
for (let r = 0; r < RUNS; r++) { const t = performance.now(); const out = await validateImport(sheet, [], dir, { id: String(actor._id), role: "superadmin", permissions: ["supply", "supply:import", "store"] }); runs.push(Math.round(performance.now() - t)); if (r === 0) console.error(`first run: ${out.entries.length} entries, ${out.entries.filter((e) => e.errors.length).length} with errors (errors mean the seed shape needs adjusting, not a perf result)`); }
runs.sort((a, b) => a - b);
const p95 = runs[Math.min(runs.length - 1, Math.ceil(0.95 * runs.length) - 1)];
console.log(JSON.stringify({ rows: ROWS, runs, medianMs: runs[Math.floor(runs.length / 2)], p95Ms: p95, budgetMs: BUDGET, pass: p95 <= BUDGET }));
await fs.rm(dir, { recursive: true, force: true }); await mongoose.connection.dropDatabase(); await mongoose.disconnect();

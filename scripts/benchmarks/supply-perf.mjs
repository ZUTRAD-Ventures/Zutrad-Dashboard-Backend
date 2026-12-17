// Timed benchmarks on a REAL MongoDB replica set (database name forced to *_test):
//   NFSR-SUP-005  single-line approved supply commit            p95 <= 2000 ms
//   NFSR-SUP-010  50-line approved supply commit                p95 <= 3000 ms
//   NFSR-SUP-019  import: 500 rows in 100 entries
//                 stage 1 = confirmImport (staging/confirmation) <= 30 s
//                 stage 2 = approving the 100 valid entries       <= 30 s (reviewer wait excluded)
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node scripts/benchmarks/supply-perf.mjs
// Prints one JSON object. Times are measured against the DB you point it at: run it against Atlas/OCI for deployment numbers.
import mongoose from "mongoose";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const u = new URL(process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/x_test"); u.pathname = "/zutrad_perf_bench_test";
await mongoose.connect(u.toString()); await mongoose.connection.dropDatabase();
const load = async (n) => (await import(`../../models/${n}.js`)).default;
const [Client, User, StoreItem, StockAllocation] = await Promise.all(["Client", "User", "StoreItem", "StockAllocation"].map(load));
const { seedStock } = await import("../../tests/helpers/seedStock.mjs");
const { submitRequest, decideRequest } = await import("../../services/supply/index.js");
const { validateImport, confirmImport } = await import("../../services/supply/imports.js");
const { REQUEST_KINDS } = await import("../../utils/supplyRules.js");

const mk = (n, role) => User.create({ firstName: n, surname: "T", email: `${n}@t.io`, passwordHash: "x", role, isApproved: true, permissions: ["supply", "supply:import", "store"] });
const req = await mk("req", "superadmin"), rev = await mk("rev", "superadmin");
const A = (u) => ({ id: String(u._id), role: u.role, permissions: u.permissions });
const client = await Client.create({ companyName: "Bench Co" });
const day = new Date().toISOString().slice(0, 10);
const p95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };
const allocOf = async (item) => String((await StockAllocation.findOne({ item: item._id, ownerKey: "general" }))._id);
const timeApprove = async (lines) => {
  const { approval } = await submitRequest(REQUEST_KINDS.SUPPLY, { clientId: String(client._id), supplyDate: day, lines }, A(req), []);
  const t = performance.now(); await decideRequest(String(approval._id), "approve", "bench", A(rev)); return Math.round(performance.now() - t);
};
const out = {};

// 005: single line
{ const times = []; for (let i = 0; i < 30; i++) { const { item, serial } = await seedStock({ quantity: 1000 }); times.push(await timeApprove([{ itemType: "part", serialNumber: serial, quantity: 1, sourceKind: "general_stock", storeAllocationId: await allocOf(item) }])); }
  out["NFSR-SUP-005"] = { n: times.length, p95Ms: p95(times), budgetMs: 2000, pass: p95(times) <= 2000 }; }
// 010: 50 lines
{ const items = []; for (let i = 0; i < 50; i++) items.push(await seedStock({ quantity: 1000 }));
  const lines = []; for (const it of items) lines.push({ itemType: "part", serialNumber: it.serial, quantity: 1, sourceKind: "general_stock", storeAllocationId: await allocOf(it.item) });
  const times = []; for (let i = 0; i < 10; i++) times.push(await timeApprove(lines));
  out["NFSR-SUP-010"] = { n: times.length, lines: 50, p95Ms: p95(times), budgetMs: 3000, pass: p95(times) <= 3000 }; }
// 019: 500 rows / 100 entries
{ const serials = []; for (let i = 0; i < 100; i++) serials.push((await seedStock({ quantity: 1000 })).serial);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "perf019-")); const uploads = path.join(dir, "uploads"); await fs.mkdir(uploads);
  const rows = ["Entry Key,Recipient,Supply Date,Item Type,Serial or Stock Code,Quantity,Taken From,Source,Justification,Attachment File Names"];
  for (let e = 0; e < 100; e++) for (let l = 0; l < 5; l++) rows.push(`E${e},Bench Co,${day},part,${serials[(e + l) % 100]},1,,general_stock,,`);
  const sheet = { path: path.join(dir, "s.csv"), originalname: "s.csv" }; await fs.writeFile(sheet.path, rows.join("\n"));
  const preview = await validateImport(sheet, [], dir, A(req));
  const bad = preview.entries.filter((e) => e.errors.length).length; if (bad) console.error(`WARNING: ${bad} entries have validation errors`, JSON.stringify(preview.entries.find((e) => e.errors.length).errors.slice(0, 2)));
  let t = performance.now(); const rep = await confirmImport(preview, "bench-batch-019", A(req), true, uploads, "digest-019"); const stage1 = Math.round(performance.now() - t);
  const pend = await (await load("SupplyApproval")).find({ status: "pending", kind: REQUEST_KINDS.SUPPLY }).select("_id").lean();
  t = performance.now(); let ok = 0; for (const a of pend) { try { await decideRequest(String(a._id), "approve", "bench", A(rev)); ok++; } catch (e) { console.error("approve failed", e.body?.code || e.message); } }
  const stage2 = Math.round(performance.now() - t);
  out["NFSR-SUP-019"] = { entries: 100, rows: 500, stage1Ms: stage1, stage2Ms: stage2, approved: ok, pendingFound: pend.length, budgetMs: 30000, pass: stage1 <= 30000 && stage2 <= 30000 && ok === 100, report: rep?.status ?? undefined };
  await fs.rm(dir, { recursive: true, force: true }); }
// 008: bulk reversal of 100 posted supplies. Measured from batch approval (reviewer wait excluded) to the final per-item result.
{ const SupplyApproval = await load("SupplyApproval"); const { processQueuedBatches } = await import("../../services/supply/handlers/bulkReversal.js");
  const ids = [];
  for (let i = 0; i < 100; i++) { const { item, serial } = await seedStock({ quantity: 1000 });
    const { approval } = await submitRequest(REQUEST_KINDS.SUPPLY, { clientId: String(client._id), supplyDate: day, lines: [{ itemType: "part", serialNumber: serial, quantity: 1, sourceKind: "general_stock", storeAllocationId: await allocOf(item) }] }, A(req), []);
    await decideRequest(String(approval._id), "approve", "bench", A(rev)); ids.push(String(approval.subject)); }
  const files = [{ originalname: "evidence.pdf", storedName: "bench-evidence.pdf", filename: "bench-evidence.pdf", mimetype: "application/pdf", size: 10, path: "/tmp/bench-evidence.pdf" }];
  const { approval } = await submitRequest(REQUEST_KINDS.BULK_REVERSAL, { items: ids.map((supplyId) => ({ supplyId })), reasonType: "erroneous_posting", restoreStock: true, confirmed: true, reason: "benchmark" }, A(req), files);
  let t = performance.now(); await decideRequest(String(approval._id), "approve", "bench", A(rev)); const approveMs = Math.round(performance.now() - t);
  // what the production scheduler does: one tick every 60 s calling processQueuedBatches (SUPPLY_BATCH_TICKS = ticks needed)
  t = performance.now(); let ticks = 0, pending = 100;
  while (pending > 0 && ticks < 20) { await processQueuedBatches(); ticks++; const b = await SupplyApproval.findById(approval._id).lean(); pending = (b.result?.items ?? []).filter((x) => x.status === "pending").length; }
  const processMs = Math.round(performance.now() - t); const b = await SupplyApproval.findById(approval._id).lean();
  const summary = (b.result.items ?? []).reduce((m, x) => ({ ...m, [x.status]: (m[x.status] ?? 0) + 1 }), {});
  out["NFSR-SUP-008"] = { items: 100, approveMs, processMs, schedulerTicksNeeded: ticks, minutesAtProductionTickRate: ticks, itemStatus: summary, processing: b.result.processing, budgetMs: 60000, pass: processMs + approveMs <= 60000 && ticks === 1 && !summary.failed }; }
console.log(JSON.stringify(out, null, 1));
await mongoose.connection.dropDatabase(); await mongoose.disconnect();

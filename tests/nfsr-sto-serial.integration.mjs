// NFSR-STO-007 / 008 / 010 / 011 / 012 database acceptance tests.
//
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/nfsr-sto-serial.integration.mjs
//
// Needs a REAL replica set (Store writes refuse to run without transactions) and
// `npm ci` first. Count results with `grep -c '✓'` / `grep -c '✗'`: the closing
// "N passed" line hides failures.
//
// STATUS AT CHECKPOINT 003: written, syntax-checked only. It has NOT been run
// (no mongod / node_modules in that session). Do not mark 007/008/010/011/012
// Verified=Yes until this file has been executed green.
//
// The in-process parts import the atomic helper AFTER setting the fault switch,
// because utils/faultInjection.js reads the environment when it is first loaded.
import assert from "node:assert/strict";
import crypto from "node:crypto";
process.env.SCHEDULE_FAULT_INJECTION = "1";
const { startHarness } = await import("./helpers/harness.mjs");

const h = await startHarness({ dbName: "zutrad_nfsr_sto_serial_test", port: 5171 });
const { test, finish, mongoose, U } = h;

const { runStockAtomic } = await import("../utils/atomic.js");
const { armFault } = await import("../utils/faultInjection.js");
const { createInventoryItem } = await import("../services/itemCreation.js");
const { serialLockKey } = await import("../services/serialAllocator.js");
const { createCategory, ensureMachineCategories, refreshCatalog } = await import("../services/machineCategories.js");
const { previewMigration, applyMigration } = await import("../services/migration.js");
const { prefixForMachine } = await import("../utils/serialFormat.js");
const M = {};
for (const n of ["StoreItem", "StockAllocation", "StockMovement", "SerialReservation", "Counter", "StoreSettings", "MigrationException", "AuditLog", "StockItemHistory"]) {
  M[n] = (await import(`../models/${n}.js`)).default;
}

for (const m of Object.values(M)) await m.createIndexes(); // CP010: unique indexes must exist in the throwaway DB before the duplicate tests
await ensureMachineCategories();
await refreshCatalog();
const actor = U.sa1._id;
const body = (machine, i) => ({ itemType: "Part", stockCode: `S-${machine.slice(0, 3).toUpperCase()}-${i}-${Math.random().toString(36).slice(2, 7)}`, description: "serial test part", machine, quantity: 5, classification: "Main" });
const create = (machine, i = 0, budgetMs = 15000) =>
  runStockAtomic((session, undo, ctx) => createInventoryItem(body(machine, i), actor, session, undo, ctx), { budgetMs, lockKey: serialLockKey(machine) }); // same options as POST /store
const counterOf = async (prefix) => (await M.Counter.findById(`serial:${prefix}`).lean())?.seq ?? null;

// A hash of every stock collection the migration may touch, to prove "changes nothing".
const FP = ["StoreItem", "SerialReservation", "Counter", "StoreSettings", "MigrationException", "AuditLog", "StockAllocation", "StockMovement", "StockItemHistory"];
const fingerprint = async () => {
  const out = {};
  for (const n of FP) {
    const docs = await M[n].collection.find({}).sort({ _id: 1 }).toArray();
    out[n] = crypto.createHash("sha1").update(JSON.stringify(docs)).digest("hex");
  }
  return out;
};

console.log("NFSR-STO-010: new category is usable without a restart");
await test("[NFSR-STO-010] createCategory creates the counter and the first serial is <PREFIX>-0001", async () => {
  await createCategory({ name: "Zeta Test Machine", prefix: "ZTM" }, actor);
  assert.equal(await counterOf("ZTM"), 0, "counter must exist at 0 right after the category is created");
  const { row } = await create("Zeta Test Machine");
  assert.equal(row.serialNumber, "ZTM-0001");
  assert.equal(await counterOf("ZTM"), 1);
});

console.log("NFSR-STO-007: serial sequence is transactional");
await test("[NFSR-STO-007] a failure before commit leaves counter, reservations and records unchanged and gives the number back", async () => {
  await createCategory({ name: "Fault Test Machine", prefix: "FTM" }, actor);
  await create("Fault Test Machine"); // FTM-0001
  const before = { c: await counterOf("FTM"), r: await M.SerialReservation.countDocuments({ prefix: "FTM" }), i: await M.StoreItem.countDocuments({ serialNumber: /^FTM-/ }), a: await M.StockAllocation.countDocuments(), m: await M.StockMovement.countDocuments() };
  armFault("commit");
  await assert.rejects(create("Fault Test Machine"), /commit|Injected/i);
  const after = { c: await counterOf("FTM"), r: await M.SerialReservation.countDocuments({ prefix: "FTM" }), i: await M.StoreItem.countDocuments({ serialNumber: /^FTM-/ }), a: await M.StockAllocation.countDocuments(), m: await M.StockMovement.countDocuments() };
  assert.deepEqual(after, before, "nothing may change when the transaction fails at commit");
  const { row } = await create("Fault Test Machine");
  assert.equal(row.serialNumber, "FTM-0002", "the rolled-back number is issued again (no gap)");
});

console.log("NFSR-STO-008: unique serials");
await test("[NFSR-STO-008] 100 parallel creations on one prefix give 100 distinct consecutive serials", async () => {
  await createCategory({ name: "Parallel Test Machine", prefix: "PTM" }, actor);
  const t0 = Date.now();
  const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => create("Parallel Test Machine", i)));
  const failed = results.filter((r) => r.status === "rejected");
  assert.equal(failed.length, 0, `failures: ${failed.slice(0, 3).map((f) => f.reason?.message).join(" | ")}`);
  const serials = results.map((r) => r.value.row.serialNumber).sort();
  assert.equal(new Set(serials).size, 100);
  assert.deepEqual(serials, Array.from({ length: 100 }, (_, i) => `PTM-${String(i + 1).padStart(4, "0")}`));
  assert.equal(await counterOf("PTM"), 100);
  assert.equal(await M.SerialReservation.countDocuments({ prefix: "PTM" }), 100);
  console.log(`    (100 parallel creations took ${Date.now() - t0} ms)`);
});
await test("[NFSR-STO-008] the database itself rejects a duplicate serial (record, reservation id, prefix+seq)", async () => {
  const dup = (p) => assert.rejects(p, (e) => e.code === 11000);
  await dup(M.StoreItem.collection.insertOne({ serialNumber: "PTM-0001", itemType: "Part", machine: "Parallel Test Machine", machinePart: "raw dup" }));
  await dup(M.SerialReservation.collection.insertOne({ _id: "PTM-0001", prefix: "PTM", seq: 1, source: "generated" }));
  await assert.rejects(
    M.SerialReservation.collection.insertOne({ _id: "PTM-0001-alt", prefix: "PTM", seq: 1, source: "generated" }),
    (e) => e.code === 11000 && /prefix/.test(e.message),
    "(prefix, seq) unique index must reject a second reservation of the same number under another id"
  );
});

console.log("NFSR-STO-012 / 011: migration dry-run and idempotency on legacy data");
const P1 = prefixForMachine("Macsa ID");
const P2 = prefixForMachine("Savema");
assert.ok(P1 && P2 && P1 !== P2, "test needs two catalogue prefixes");
// start from a legacy-like state: records without reservations/counters, gate not yet run
for (const n of ["StoreItem", "SerialReservation", "Counter", "StoreSettings", "MigrationException", "AuditLog", "StockAllocation", "StockMovement", "StockItemHistory"]) await M[n].collection.deleteMany({});
const legacy = (serialNumber, machine, i) => ({ serialNumber, itemType: "Part", stockCode: `LEG-${i}`, machine, machinePart: `legacy ${i}`, classification: "Main", isActive: true, createdBy: actor, createdAt: new Date(), updatedAt: new Date() });
const L = [
  legacy(`${P1}-0007`, "Macsa ID", 1),
  legacy(`${P1}-0012`, "Macsa ID", 2),
  legacy("legacy-xyz", "Macsa ID", 3),            // malformed
  legacy(`${P2}-0003`, "Macsa ID", 4),            // prefix belongs to another machine
  legacy(`${P1}-0020`, "Macsa ID", 5),            // duplicate pair (case differs, so the unique index allows it)
  legacy(`${P1.toLowerCase()}-0020`, "Macsa ID", 6),
];
await M.StoreItem.collection.insertMany(L);
await M.StoreSettings.collection.insertOne({ _id: "store", serialIssuanceBlocked: false });

await test("[NFSR-STO-012] dry-run reports the conflicts and high-water marks and changes nothing", async () => {
  const before = await fingerprint();
  const p = await previewMigration();
  assert.deepEqual(await fingerprint(), before, "preview must not write anything (all stock collections identical)");
  assert.equal(p.dryRun, true);
  assert.ok(p.summary.malformed >= 1, "malformed serial reported");
  assert.ok(p.summary.duplicate >= 2, "both records of the duplicate pair reported");
  assert.ok(p.summary.legacyPrefixMismatch >= 1, "prefix mismatch reported");
  assert.equal(p.highWaterMarks[P1].inRecords, 20);
  assert.equal(p.highWaterMarks[P2].inRecords, 3);
  assert.equal(p.highWaterMarks[P1].nextSerial, `${P1}-0021`);
  assert.ok(p.gaps.serialsWithoutReservation.includes(`${P1}-0007`), "records with no reservation listed");
  assert.ok(p.gaps.counterBehindRecords.some((g) => g.prefix === P1 && g.to === 20));
  assert.ok(p.plannedWrites.reservationsToAdd >= 3 && p.plannedWrites.sequenceRaises >= 2);
  assert.ok(Array.isArray(p.unresolvedConflicts.items));
});
await test("[NFSR-STO-011] apply changes data once; a repeat run writes nothing and adds no audit row", async () => {
  const first = await applyMigration({ userId: actor });
  assert.equal(first.changed, true);
  assert.equal(await counterOf(P1), 20, "counter raised to the high-water mark");
  assert.equal(await counterOf(P2), 3);
  assert.ok(await M.SerialReservation.exists({ _id: `${P1}-0007` }));
  const audits = await M.AuditLog.countDocuments({ action: "store.metadata_migration" });
  assert.equal(audits, 1);
  const settings = await M.StoreSettings.findById("store").lean();
  const stamp = settings.serialMigration.completedAt;
  const before = await fingerprint();
  const second = await applyMigration({ userId: actor });
  assert.equal(second.changed, false);
  assert.equal(second.alreadyApplied, true);
  assert.deepEqual(await fingerprint(), before, "second run must leave every stock collection byte-identical");
  assert.equal(await M.AuditLog.countDocuments({ action: "store.metadata_migration" }), audits);
  assert.equal(String((await M.StoreSettings.findById("store").lean()).serialMigration.completedAt), String(stamp));
  const p = await previewMigration();
  assert.equal(p.alreadyApplied, true);
  assert.equal(p.plannedWrites.reservationsToAdd, 0);
});

await finish();

// FSR-STO update: end-to-end tests against the REAL server and a REAL replica set.
//
//   MONGO_TEST_URI="mongodb://127.0.0.1:27018/x_test?replicaSet=rs0" node tests/store-fsr.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_store_fsr_test", port: 5131 });
const { call, test, finish, User, U, T, mongoose, Notification } = h;
const M = {};
for (const n of ["StoreItem", "StockAllocation", "StockMovement", "StockItemHistory", "StockOperationRequest", "PartAssignment", "StoreImportBatch", "MigrationException", "SerialReservation", "Counter", "Client", "MachineCategory", "SupplyLedger", "AuditLog", "StoreSettings"]) M[n] = (await import(`../models/${n}.js`)).default;

// users: sa1 (super admin), admin, e1 (store user), e2 (store user), e3 (no store permission)
await User.updateMany({ _id: { $in: [U.admin._id, U.e1._id, U.e2._id] } }, { $set: { permissions: ["store"] } });
const base = { machine: "Macsa ID", quantity: 5, classification: "Main" };
let n = 0;
const code = (p = "STK") => `${p}-${String(++n).padStart(4, "0")}`;
const part = (who, over = {}) => call(who, "POST", "/store", { itemType: "Part", stockCode: code(), description: "Ribbon", ...base, ...over });
const cons = (who, over = {}) => call(who, "POST", "/store", { itemType: "Consumable", stockCode: code("CON"), description: "Solvent", machine: "Macsa ID", quantity: 20, ...over });
const ok = (r, s = 201) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const counts = async () => ({ items: await M.StoreItem.countDocuments(), alloc: await M.StockAllocation.countDocuments(), mov: await M.StockMovement.countDocuments(), res: await M.SerialReservation.countDocuments(), // Without transactions (standalone MongoDB) a failed save may leave a GAP in the counter; that is documented. Items and reservations still roll back.
  counter: !/replicaSet/.test(process.env.MONGO_TEST_URI ?? "") ? "n/a" : JSON.stringify((await M.Counter.find({ _id: /^serial:/ }).sort({ _id: 1 }).lean()).map((c) => [c._id, c.seq])) });

const acme = await M.Client.create({ companyName: "Acme Ltd", machines: [
  { serialNumber: "MX-1", machine: "Macsa ID", usageStatus: "main" }, { serialNumber: "MX-2", machine: "Macsa ID", usageStatus: "spare" },
  { serialNumber: "SV-1", machine: "Savema", usageStatus: "main" }, { serialNumber: "MX-OFF", machine: "Macsa ID", usageStatus: "not in use" }] });
const other = await M.Client.create({ companyName: "Other Co", machines: [{ serialNumber: "OT-1", machine: "Macsa ID", usageStatus: "main" }] });
const mid = (client, serial) => String(client.machines.find((m) => m.serialNumber === serial)._id);

// Legacy-style ledger rows (no obligation / approval / allocation references). The model rejects such rows for NEW events, but says
// "Historical rows are read as-is", and Store views must keep reading them, so the tests seed them below the model validator.
const legacyLedger = (docs) => M.SupplyLedger.collection.insertMany([].concat(docs).map((d) => ({ relatedSupply: null, relatedLine: null, note: "", movements: [], sourceKind: "", ...d, createdAt: new Date() })));

console.log("Registration rules: FSR-STO-004, 057, 060, 034");
await test("[FSR-STO-057] a Part must have Main or Spare; there is no silent default", async () => {
  const r = await call("e1", "POST", "/store", { itemType: "Part", stockCode: code(), description: "Ribbon", machine: "Macsa ID", quantity: 1 });
  assert.equal(r.status, 400); assert.equal(r.body.code, "CLASSIFICATION_REQUIRED");
  assert.equal((await part("e1", { classification: "Primary" })).body.code, "CLASSIFICATION_REQUIRED");
  const good = ok(await part("e1", { classification: "Spare" }));
  assert.equal(good.classification, "Spare"); assert.match(good.serialNumber, /^MC-\d{4}$/);
});
await test("[FSR-STO-060][FSR-STO-034] a Consumable has no Main/Spare and no manufacturer part number; quantity above 1 is fine", async () => {
  assert.equal((await cons("e1", { classification: "Main" })).body.code, "CONSUMABLE_CLASSIFICATION_NOT_ALLOWED");
  assert.equal((await cons("e1", { manufacturerPartNumber: "X" })).body.code, "CONSUMABLE_PART_NUMBER_NOT_ALLOWED");
  const c = ok(await cons("e1", { quantity: 40 }));
  assert.equal(c.classification, null); assert.equal(c.quantity, 40);
});
await test("[FSR-STO-004] lengths and whole numbers are enforced for both item types", async () => {
  for (const f of [part, cons]) {
    assert.equal((await f("e1", { stockCode: "ab" })).status, 400);
    assert.equal((await f("e1", { description: "ab" })).status, 400);
    assert.equal((await f("e1", { description: "d".repeat(501) })).status, 400);
    assert.equal((await f("e1", { quantity: 1.5 })).status, 400);
    assert.equal((await f("e1", { quantity: -1 })).status, 400);
    assert.equal((await f("e1", { quantity: "" })).status, 400);
  }
  assert.equal(ok(await part("e1", { description: "d".repeat(500) })).machinePart.length, 500);
});
await test("[FSR-STO-001][FSR-STO-044] a store user can not post without permission; serial can not be submitted", async () => {
  assert.equal((await part("e3")).status, 403);
  assert.equal((await part("e1", { serialNumber: "MC-0001" })).body.code, "SERIAL_NOT_ALLOWED");
});

console.log("Consumable lines at registration: FSR-STO-035, 036");
await test("[FSR-STO-035][FSR-STO-036] a part saves with up to 25 consumable lines, each with its own serial, in one save", async () => {
  const r = ok(await part("e1", { consumables: [{ stockCode: code("L"), description: "Ink", quantity: 12 }, { stockCode: code("L"), description: "Make-up", quantity: 3, machine: "Savema" }] }));
  assert.equal(r.consumables.length, 2);
  assert.equal(r.consumables[0].machine, "Macsa ID"); assert.equal(r.consumables[1].machine, "Savema"); // defaults from the part, overridable
  assert.match(r.consumables[1].serialNumber, /^SVM-/);
  assert.equal(new Set([r.serialNumber, ...r.consumables.map((c) => c.serialNumber)]).size, 3);
  assert.ok(r.consumables.every((c) => c.itemType === "Consumable" && c.classification === null));
});
await test("[FSR-STO-035] 26 lines are refused; zero lines are fine", async () => {
  const lines = Array.from({ length: 26 }, (_, i) => ({ stockCode: code("M"), description: "Line", quantity: 1 }));
  assert.equal((await part("e1", { consumables: lines })).body.code, "CONSUMABLE_LINES_LIMIT");
  ok(await part("e1", { consumables: [] }));
  assert.equal(ok(await part("e1", { consumables: lines.slice(0, 25).map((l) => ({ ...l, stockCode: code("N") })) })).consumables.length, 25);
});
await test("[FSR-STO-036] one invalid line saves nothing at all (all-or-nothing)", async () => {
  const before = await counts();
  const r = await part("e1", { consumables: [{ stockCode: code("Z"), description: "Fine", quantity: 2 }, { stockCode: code("Z"), description: "Bad", quantity: 1.5 }] });
  assert.equal(r.status, 400); assert.match(r.body.message, /line 2/i);
  assert.deepEqual(await counts(), before);
  const dup = await part("e1", { stockCode: "DUPX-1", consumables: [{ stockCode: "DUPX-1", description: "Same code", quantity: 1 }] });
  assert.equal(dup.body.code, "DUPLICATE_STOCK_CODE"); assert.deepEqual(await counts(), before);
});

console.log("Assignments: FSR-STO-061..069");
let assignedPart;
await test("[FSR-STO-061][FSR-STO-064][FSR-STO-065] assigning at registration takes one unit by default and keeps the owner total", async () => {
  assignedPart = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 5, assignment: { machineSerial: "MX-1" } }));
  assert.equal(assignedPart.quantity, 4); assert.equal(assignedPart.assignedQuantity, 1);
  assert.equal(assignedPart.assignedMachineText, "MX-1");
  const a = await M.StockAllocation.findById(assignedPart.allocationId).lean();
  assert.equal(a.quantity + a.assignedQuantity, 5); // ownership total unchanged
});
await test("[FSR-STO-063][FSR-STO-064][FSR-STO-066] ineligible machines are refused and change nothing", async () => {
  const p = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 3 }));
  const general = ok(await part("e1", { quantity: 3 }));
  const c = ok(await cons("e1", { ownerId: "Acme Ltd" }));
  const before = await counts();
  const tryIt = (body) => call("e1", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, ...body });
  assert.equal((await tryIt({ machineSerial: "SV-1" })).body.code, "MACHINE_TYPE_MISMATCH");
  assert.equal((await tryIt({ machineSerial: "MX-OFF" })).body.code, "MACHINE_INACTIVE");
  assert.equal((await tryIt({ machineSerial: "OT-1" })).body.code, "MACHINE_OWNER_MISMATCH"); // exists, but belongs to another owner
  assert.equal((await tryIt({ machineSerial: "NO-SUCH-MACHINE" })).body.code, "MACHINE_NOT_FOUND");
  assert.equal((await tryIt({ machineSerial: "MX-1", quantity: 4 })).body.code, "INSUFFICIENT_STOCK");
  assert.equal((await tryIt({ machineSerial: "MX-1", quantity: 0 })).body.code, "INVALID_QUANTITY");
  assert.equal((await tryIt({ machineSerial: "MX-1", quantity: 1.5 })).body.code, "INVALID_QUANTITY");
  const g = await call("e1", "POST", `/store/${general.itemId}/assignments`, { allocationId: general.allocationId, machineSerial: "MX-1" });
  assert.equal(g.body.code, "GENERAL_STOCK_NOT_ASSIGNABLE");
  assert.equal((await call("e1", "POST", `/store/${c.itemId}/assignments`, { allocationId: c.allocationId, machineSerial: "MX-1" })).body.code, "CONSUMABLE_NOT_ASSIGNABLE");
  assert.equal((await part("e1", { ownerId: "Acme Ltd", assignment: { machineSerial: "OT-1" } })).status, 409);
  assert.equal((await cons("e1", { ownerId: "Acme Ltd", assignment: { machineSerial: "MX-1" } })).body.code, "CONSUMABLE_NOT_ASSIGNABLE");
  assert.deepEqual(await counts(), before);
});
await test("[FSR-STO-067] only authorized users can assign, release or move (no change when refused)", async () => {
  const p = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 3 }));
  const before = await M.StockAllocation.findById(p.allocationId).lean();
  const denied = await call("e3", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, machineSerial: "MX-1" });
  assert.equal(denied.status, 403);
  assert.equal((await call("e3", "POST", `/store/assignments/${new mongoose.Types.ObjectId()}/release`, { quantity: 1, reason: "x y z" })).status, 403);
  assert.equal((await call("e3", "POST", `/store/assignments/${new mongoose.Types.ObjectId()}/move`, { toMachineSerial: "MX-2", quantity: 1, reason: "x y z" })).status, 403);
  const after = await M.StockAllocation.findById(p.allocationId).lean();
  assert.equal(after.quantity, before.quantity); assert.equal(after.assignedQuantity, 0);
});
await test("[FSR-STO-068] release returns units to available stock; releasing more than assigned is refused", async () => {
  const p = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 6, assignment: { machineSerial: "MX-1", quantity: 3 } }));
  const asg = await M.PartAssignment.findOne({ item: p.itemId }).lean();
  const bad = await call("e1", "POST", `/store/assignments/${asg._id}/release`, { quantity: 4, reason: "returned" });
  assert.equal(bad.body.code, "RELEASE_EXCEEDS_ASSIGNED");
  assert.equal((await call("e1", "POST", `/store/assignments/${asg._id}/release`, { quantity: 1 })).body.code, "REASON_REQUIRED");
  const r = await call("e1", "POST", `/store/assignments/${asg._id}/release`, { quantity: 2, reason: "Returned from site" });
  assert.equal(r.status, 200); assert.equal(r.body.availableQuantity, 5); assert.equal(r.body.assignedQuantity, 1);
  const a = await M.StockAllocation.findById(p.allocationId).lean(); assert.equal(a.quantity + a.assignedQuantity, 6);
});
await test("[FSR-STO-069] a move records one debit and one credit linked to both machines; totals unchanged", async () => {
  const p = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 4, assignment: { machineSerial: "MX-1", quantity: 2 } }));
  const asg = await M.PartAssignment.findOne({ item: p.itemId }).lean();
  assert.equal((await call("e1", "POST", `/store/assignments/${asg._id}/move`, { toMachineSerial: "MX-1", quantity: 1, reason: "same machine" })).body.code, "SAME_MACHINE");
  assert.equal((await call("e1", "POST", `/store/assignments/${asg._id}/move`, { toMachineSerial: "SV-1", quantity: 1, reason: "wrong type" })).body.code, "MACHINE_TYPE_MISMATCH");
  assert.equal((await call("e1", "POST", `/store/assignments/${asg._id}/move`, { toMachineSerial: "MX-2", quantity: 3, reason: "too many" })).body.code, "MOVE_EXCEEDS_ASSIGNED");
  const r = await call("e1", "POST", `/store/assignments/${asg._id}/move`, { toMachineSerial: "MX-2", quantity: 1, reason: "Moved to spare line" });
  assert.equal(r.status, 200); assert.equal(r.body.movements.length, 2);
  const [out, inn] = r.body.movements;
  assert.equal(out.quantityChange, -1); assert.equal(inn.quantityChange, 1);
  assert.equal(out.pairId, inn.pairId); assert.equal(out.machine.serial, "MX-1"); assert.equal(out.counterpartMachine.serial, "MX-2");
  assert.equal(inn.machine.serial, "MX-2"); assert.equal(inn.counterpartMachine.serial, "MX-1");
  const a = await M.StockAllocation.findById(p.allocationId).lean(); assert.equal(a.quantity, 2); assert.equal(a.assignedQuantity, 2);
});
await test("[FSR-STO-027] history lists assignments/releases/moves and the ledger reconciles to the balance (FSR-STO-027)", async () => {
  const hist = await call("e1", "GET", `/store/${assignedPart.itemId}/history`);
  assert.equal(hist.status, 200);
  assert.ok(hist.body.timeline.some((t) => t.type === "assignment" && t.machine === "MX-1" && t.actor));
  assert.ok(hist.body.reconciliation.every((r) => r.ok), JSON.stringify(hist.body.reconciliation));
});
await test("[FSR-STO-011][FSR-STO-058] details expose full record id, type, classification, assigned machine and creation/update actors (FSR-STO-011)", async () => {
  const d = ok(await call("e1", "GET", `/store/${assignedPart.itemId}`), 200);
  assert.equal(d.recordId, assignedPart.itemId); assert.equal(d.itemType, "Part"); assert.equal(d.classification, "Main");
  assert.equal(d.assignedMachines[0].serial, "MX-1"); assert.ok(d.created.at && d.created.by === "E1 T"); assert.ok(d.lastUpdated.at && d.lastUpdated.by);
});

console.log("Low stock: FSR-STO-015, 016, 072, 073");
await test("[FSR-STO-015][FSR-STO-073] thresholds are separate, Super Admin only, and a partial update leaves the other untouched", async () => {
  assert.deepEqual((await call("e1", "GET", "/store/settings")).body, { partLowStockThreshold: 2, consumableLowStockThreshold: 10, serialIssuanceBlocked: false });
  assert.equal((await call("admin", "PUT", "/store/settings", { partLowStockThreshold: 5 })).status, 403);
  assert.equal((await call("sa1", "PUT", "/store/settings", { partLowStockThreshold: -1 })).body.code, "INVALID_THRESHOLD");
  assert.equal((await call("sa1", "PUT", "/store/settings", { partLowStockThreshold: 1.5 })).status, 400);
  const r = ok(await call("sa1", "PUT", "/store/settings", { consumableLowStockThreshold: 15 }), 200);
  assert.deepEqual(r, { partLowStockThreshold: 2, consumableLowStockThreshold: 15 });
  ok(await call("sa1", "PUT", "/store/settings", { consumableLowStockThreshold: 10 }), 200);
});
await test("[FSR-STO-015][FSR-STO-016] flag at or below the threshold; one alert per crossing; recovery re-arms", async () => {
  const p = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 4 })); // above 2
  const lowRows = async () => (await call("e1", "GET", "/store/list?lowStock=true&pageSize=100")).body.rows;
  assert.ok(!(await lowRows()).some((r) => r.allocationId === p.allocationId));
  const assign = (q) => call("e1", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, machineSerial: "MX-1", quantity: q });
  const alerts = () => Notification.countDocuments({ event: "store_low_stock", message: new RegExp(p.serialNumber) });
  ok(await assign(1)); await new Promise((r) => setTimeout(r, 200)); assert.equal(await alerts(), 0);       // 3 left: not low
  ok(await assign(1)); await new Promise((r) => setTimeout(r, 400));                                         // 2 left: at threshold = low
  assert.ok((await lowRows()).some((r) => r.allocationId === p.allocationId && r.lowStockLabel));
  const first = await alerts(); assert.ok(first >= 2, "admin and super admin are told"); // both recipients
  ok(await assign(1)); await new Promise((r) => setTimeout(r, 300)); assert.equal(await alerts(), first);   // still low: no repeat
  const asg = await M.PartAssignment.findOne({ allocation: p.allocationId }).lean();
  ok(await call("e1", "POST", `/store/assignments/${asg._id}/release`, { quantity: 3, reason: "Returned to the store" }), 200); // back to 4
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!(await lowRows()).some((r) => r.allocationId === p.allocationId));
  ok(await assign(2)); await new Promise((r) => setTimeout(r, 400));                                         // dips again
  assert.equal(await alerts(), first * 2);
});
await test("[FSR-STO-072] consumables use their own threshold (10 by default)", async () => {
  const c = ok(await cons("e1", { quantity: 10 }));
  assert.equal(c.lowStock, true); assert.equal(c.lowStockThreshold, 10);
  const p = ok(await part("e1", { quantity: 10 })); assert.equal(p.lowStock, false);
});

console.log("List, summary, export: FSR-STO-012, 013, 014, 017, 070, 071");
await test("[FSR-STO-012][FSR-STO-013][FSR-STO-014][FSR-STO-070][FSR-STO-071] server paging is stable and summary cards cover the whole filtered set", async () => {
  const all = (await call("e1", "GET", "/store/list?pageSize=100&sort=createdAt&dir=asc")).body;
  const ids = new Set();
  let page = 1; let total = 0;
  for (;;) {
    const r = (await call("e1", "GET", `/store/list?pageSize=10&page=${page}&sort=serialNumber&dir=asc`)).body;
    for (const row of r.rows) { assert.ok(!ids.has(row.id)); ids.add(row.id); }
    total = r.total; if (page >= r.pageCount) break; page += 1;
  }
  assert.equal(ids.size, total); assert.equal(total, all.total);
  const sm = all.summary;
  assert.equal(sm.total.distinctItems, sm.Part.distinctItems + sm.Consumable.distinctItems);
  assert.equal(sm.total.unitsOnHand, all.rows.reduce((s, r) => s + r.quantity, 0));
  const p10 = (await call("e1", "GET", "/store/list?pageSize=10&page=1")).body;
  assert.equal(p10.summary.total.unitsOnHand, sm.total.unitsOnHand); // not just the visible page
  assert.equal((await call("e1", "GET", "/store/list?itemType=Consumable&classification=Main")).body.total, 0);
  const q = (await call("e1", "GET", "/store/list?q=MX-1&pageSize=100")).body; assert.ok(q.rows.length > 0 && q.rows.every((r) => /MX-1/.test(r.assignedMachineText)));
  assert.ok((await call("e1", "GET", "/store/list?q=acme")).body.total > 0);
});
await test("[FSR-STO-017] export: staff have no right by default; Admin / Super Admin and granted staff do; each export is logged", async () => {
  assert.equal((await call("e1", "GET", "/store/export")).status, 403);
  const csv = await call("admin", "GET", "/store/export?itemType=Part&pageSize=10", undefined, { raw: true });
  assert.equal(csv.status, 200);
  const lines = csv.text.replace(/^\ufeff/, "").trim().split(/\r?\n/);
  const list = (await call("e1", "GET", "/store/list?itemType=Part")).body;
  assert.equal(lines.length - 1, list.total);                      // every matching page, not the visible one
  assert.match(lines[0], /Item Type,Serial,Stock Code/);
  assert.equal((await call("admin", "PATCH", `/auth/users/${U.e2._id}/permissions`, { permissions: ["store", "store:export"] })).status, 403); // only Super Admin grants
  ok(await call("sa1", "PATCH", `/auth/users/${U.e2._id}/permissions`, { permissions: ["store", "store:export"] }), 200);
  assert.equal((await call("e2", "GET", "/store/export", undefined, { raw: true })).status, 200);
  const logs = await M.AuditLog.find({ action: "store_exported" }).lean();
  assert.ok(logs.length >= 2 && logs.every((l) => l.details.rowCount >= 0 && l.details.filters && l.actor));
});

console.log("Import: FSR-STO-018..022, 047..053, 074..076");
const csvOf = (rows) => ["Item Type,Serial,Stock Code,Description,Machine Type,Manufacturer Part Number,Main or Spare,Owner,Opening Quantity,Assigned Machine", ...rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : c)).join(","))].join("\r\n");
const upload = async (who, text, { name = "stock.csv", defaultMachine } = {}) => {
  const fd = new FormData(); fd.append("file", new Blob([text]), name); if (defaultMachine) fd.append("defaultMachine", defaultMachine);
  const r = await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T[who]}` }, body: fd });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
await User.updateOne({ _id: U.e1._id }, { $addToSet: { permissions: "store:import" } });
await test("[FSR-STO-020] import needs the explicit permission (store alone, and administrator alone, are not enough)", async () => {
  assert.equal((await upload("e2", csvOf([]))).status, 403);
  assert.equal((await upload("admin", csvOf([]))).status, 403);
  assert.equal((await call("e2", "GET", "/store/import/template?format=csv", undefined, { raw: true })).status, 403);
  assert.equal((await call("e2", "POST", `/store/import/${new mongoose.Types.ObjectId()}/confirm`, { acknowledgeRegistrationOnly: true })).status, 403);
  assert.equal((await call("e1", "POST", "/store/bulk", { rows: [] })).status, 410); // the old unpreviewed path is closed
});
await test("[FSR-STO-018] templates download as CSV and XLSX with the required columns", async () => {
  const c = await call("e1", "GET", "/store/import/template?format=csv", undefined, { raw: true });
  for (const col of ["Item Type", "Serial", "Main or Spare", "Assigned Machine"]) assert.ok(c.text.includes(col), col);
  const x = await fetch(`${h.BASE}/store/import/template?format=xlsx`, { headers: { Authorization: `Bearer ${T.e1}` } });
  const buf = Buffer.from(await x.arrayBuffer()); assert.equal(buf.subarray(0, 2).toString(), "PK");
  const { readXlsx } = await import("../utils/xlsxLite.js"); assert.ok(readXlsx(buf)[0].includes("Assigned Machine"));
  // a downloaded template can be uploaded straight back
  const back = await upload("e1", c.text.replace(/^\ufeff/, ""));
  assert.equal(back.status, 201); assert.equal(back.body.counts.total, 2);
});
await test("[FSR-STO-019][FSR-STO-074][FSR-STO-075] preview writes no stock, counter or reservation; it reports row, field and reason", async () => {
  const before = await counts();
  const r = await upload("e1", csvOf([
    ["Part", "", code("IMP"), "Ribbon", "Macsa ID", "P1", "Main", "", 3, ""],
    ["Part", "MC-777", code("IMP"), "Padded", "Macsa", "", "Spare", "", 2, ""],
    ["Part", "", code("IMP"), "No class", "Savema", "", "", "", 2, ""],
    ["Consumable", "", code("IMP"), "Bad", "Macsa ID", "PN", "Main", "", 2, "MX-1"],
    ["Part", "", code("IMP"), "Unknown machine", "Zebra", "", "Main", "", 2, ""],
  ]));
  assert.equal(r.status, 201);
  assert.deepEqual(await counts(), before);
  const rows = r.body.rows;
  assert.deepEqual(r.body.counts, { total: 5, valid: 2, invalid: 3, imported: 0, skipped: 0, failed: 3 });
  assert.equal(rows[1].warnings[0].code, "SERIAL_PADDED");
  assert.deepEqual(rows[3].errors.map((e) => e.code).sort(), ["CONSUMABLE_CLASSIFICATION_NOT_ALLOWED", "CONSUMABLE_NOT_ASSIGNABLE", "CONSUMABLE_PART_NUMBER_NOT_ALLOWED"]);
  assert.ok(rows.flatMap((x) => x.errors).every((e) => e.row && e.field && e.reason));
  assert.match(rows[4].errors[0].reason, /Zebra/);
  const cancel = await call("e1", "POST", `/store/import/${r.body.batchId}/cancel`);
  assert.equal(cancel.body.status, "cancelled"); assert.equal(cancel.body.counts.imported, 0); assert.deepEqual(await counts(), before);
  assert.equal((await call("e1", "POST", `/store/import/${r.body.batchId}/confirm`, { acknowledgeRegistrationOnly: true })).status, 409); // cancelled: nothing to confirm
});
await test("[FSR-STO-018] file rules: wrong type, mismatched content, too many rows, missing columns", async () => {
  assert.equal((await upload("e1", "x", { name: "a.txt" })).body.code, "UNSUPPORTED_FORMAT");
  assert.equal((await upload("e1", "PK\u0003\u0004zzzz", { name: "a.csv" })).body.code, "FORMAT_MISMATCH");
  assert.equal((await upload("e1", "not a workbook", { name: "a.xlsx" })).body.code, "FORMAT_MISMATCH");
  const many = csvOf(Array.from({ length: 501 }, (_, i) => ["Part", "", `ROW-${i}`, "Ribbon", "Macsa ID", "", "Main", "", 1, ""]));
  assert.equal((await upload("e1", many)).body.code, "ROW_LIMIT");
  const ok500 = await upload("e1", csvOf(Array.from({ length: 500 }, (_, i) => ["Part", "", `OK5-${i}`, "Ribbon", "Macsa ID", "", "Main", "", 1, ""])));
  assert.equal(ok500.body.counts.valid, 500);
  assert.equal((await upload("e1", "Item Type,Stock Code\nPart,ABC")).body.code, "MISSING_COLUMNS");
  const big = await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T.e1}` }, body: (() => { const fd = new FormData(); fd.append("file", new Blob(["a".repeat(5 * 1024 * 1024 + 10)]), "big.csv"); return fd; })() });
  assert.equal(big.status, 413);
});
await test("[FSR-STO-020][FSR-STO-022][FSR-STO-050][FSR-STO-052][FSR-STO-053] confirm imports only selected valid rows; sequences are raised and blanks get one contiguous block in file order", async () => {
  await M.Counter.updateOne({ _id: "serial:BC" }, { $set: { seq: 10 } }, { upsert: true });
  const stock = [code("CF"), code("CF"), code("CF"), code("CF"), code("CF")];
  const r = await upload("e1", csvOf([
    ["Part", "", stock[0], "Blank one", "BestCode", "", "Main", "", 1, ""],
    ["Part", "BC-0120", stock[1], "Explicit", "BestCode", "", "Main", "", 1, ""],
    ["Part", "", stock[2], "Blank two", "BestCode", "", "Spare", "", 1, ""],
    ["Consumable", "", stock[3], "Blank three", "BestCode", "", "", "", 9, ""],
    ["Part", "", stock[4], "Not selected", "BestCode", "", "Main", "", 1, ""],
  ]));
  assert.equal(r.body.counts.valid, 5);
  assert.deepEqual(r.body.rows.map((x) => x.provisionalSerial), ["BC-0121", null, "BC-0122", "BC-0123", "BC-0124"]);
  assert.equal((await call("e1", "POST", `/store/import/${r.body.batchId}/confirm`, { rowNumbers: [2, 3, 4, 5] })).body.code, "CONFIRMATION_REQUIRED");
  assert.equal((await call("e1", "POST", `/store/import/${r.body.batchId}/confirm`, { rowNumbers: [99], acknowledgeRegistrationOnly: true })).body.code, "ROW_NOT_VALID");
  assert.equal((await call("e2", "POST", `/store/import/${r.body.batchId}/confirm`, { acknowledgeRegistrationOnly: true })).status, 403);
  const c = ok(await call("e1", "POST", `/store/import/${r.body.batchId}/confirm`, { rowNumbers: [2, 3, 4, 5], acknowledgeRegistrationOnly: true }), 200);
  assert.deepEqual(c.counts, { total: 5, valid: 5, invalid: 0, imported: 4, skipped: 1, failed: 0 });
  assert.equal(c.reconciles, true);
  const serial = (row) => c.outcomes.find((o) => o.rowNumber === row)?.serialNumber;
  assert.equal(serial(3), "BC-0120");            // explicit kept
  assert.equal(serial(2), "BC-0121");            // blank rows: one block after the highest, in file order
  assert.equal(serial(4), "BC-0122"); assert.equal(serial(5), "BC-0123");
  assert.equal((await M.Counter.findById("serial:BC").lean()).seq, 123);        // FSR-STO-050
  assert.equal(await M.StoreItem.countDocuments({ stockCode: stock[4] }), 0);   // skipped row not saved
  const next = ok(await part("e1", { machine: "BestCode", stockCode: code() })); assert.equal(next.serialNumber, "BC-0124");
  const it = await M.StoreItem.findOne({ serialNumber: "BC-0122" }).lean(); assert.equal(it.classification, "Spare"); assert.equal(String(it.createdBy), String(U.e1._id));
  const opening = await M.StockMovement.findOne({ item: it._id }).lean(); assert.equal(opening.movementType, "opening");
  assert.equal((await call("e1", "POST", `/store/import/${r.body.batchId}/confirm`, { acknowledgeRegistrationOnly: true })).status, 409); // cannot run twice
});
await test("[FSR-STO-076][FSR-STO-062] an import can assign a part to the owner's machine (FSR-STO-076) and is atomic", async () => {
  const s1 = code("AS"), s2 = code("AS");
  const r = await upload("e1", csvOf([
    ["Part", "", s1, "Assigned part", "Macsa ID", "", "Main", "Acme Ltd", 3, "MX-1"],
    ["Part", "", s2, "Other owner's machine", "Macsa ID", "", "Main", "Acme Ltd", 3, "OT-1"],
  ]));
  assert.equal(r.body.counts.valid, 1); assert.equal(r.body.rows[1].errors[0].code, "MACHINE_OWNER_MISMATCH");
  ok(await call("e1", "POST", `/store/import/${r.body.batchId}/confirm`, { acknowledgeRegistrationOnly: true }), 200);
  const it = await M.StoreItem.findOne({ stockCode: s1 }).lean();
  const a = await M.StockAllocation.findOne({ item: it._id }).lean(); assert.equal(a.quantity, 2); assert.equal(a.assignedQuantity, 1);
  assert.equal(await M.PartAssignment.countDocuments({ item: it._id, machineSerial: "MX-1", quantity: 1 }), 1);
  const hist = await call("e1", "GET", `/store/${it._id}/history`); assert.ok(hist.body.reconciliation.every((x) => x.ok));
});
await test("[FSR-STO-020][FSR-STO-022] a conflict found at commit aborts the whole batch and reports it (nothing half-imported)", async () => {
  const a = code("CX"), b = code("CX");
  const r = await upload("e1", csvOf([["Part", "", a, "First", "Savema", "", "Main", "", 1, ""], ["Part", "", b, "Second", "Savema", "", "Main", "", 1, ""]]));
  assert.equal(r.body.counts.valid, 2);
  ok(await part("e1", { stockCode: b, machine: "Savema" })); // someone registers row 3's stock code after the preview
  const before = await counts();
  const c = await call("e1", "POST", `/store/import/${r.body.batchId}/confirm`, { acknowledgeRegistrationOnly: true });
  assert.equal(c.status, 409); assert.equal(c.body.code, "IMPORT_CONFLICT");
  assert.equal(await M.StoreItem.countDocuments({ stockCode: a }), 0);
  assert.deepEqual(await counts(), before);
  const rep = ok(await call("e1", "GET", `/store/import/${r.body.batchId}`), 200);
  assert.equal(rep.status, "failed"); assert.equal(rep.counts.imported, 0); assert.equal(rep.reconciles, true);
  assert.equal(rep.counts.imported + rep.counts.skipped + rep.counts.failed, rep.counts.total);
  const errs = await call("e1", "GET", `/store/import/${r.body.batchId}/errors.csv`, undefined, { raw: true });
  assert.match(errs.text, /DUPLICATE_STOCK_CODE/);
});
await test("[FSR-STO-021][FSR-STO-018] XLSX uploads work, and leading zeros in text cells survive", async () => {
  const { writeXlsx } = await import("../utils/xlsxLite.js");
  const { IMPORT_COLUMNS } = await import("../config/storeImportColumns.js");
  const sc = `00${Date.now() % 100000}`;
  const buf = writeXlsx({ columns: IMPORT_COLUMNS.map((c) => ({ label: c.label, text: c.text })), examples: [["Part", "", sc, "Zero padded code", "Savema", "", "Main", "", 2, ""]] });
  const fd = new FormData(); fd.append("file", new Blob([buf]), "stock.xlsx");
  const r = await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T.e1}` }, body: fd });
  const body = await r.json(); assert.equal(r.status, 201, JSON.stringify(body)); assert.equal(body.rows[0].data.stockCode, sc);
});
await test("[FSR-STO-018] defaultMachine lets a file without a Machine Type column import into the selected tab", async () => {
  const text = "Item Type,Stock Code,Description,Main or Spare,Opening Quantity\nPart,TAB-001,Tab part,Main,2";
  const r = await upload("e1", text, { defaultMachine: "Sojet" });
  assert.equal(r.status, 201); assert.equal(r.body.rows[0].data.machine, "Sojet");
});

console.log("Archive / restore: FSR-STO-010");
await test("[FSR-STO-010] archive: Super Admin only, needs confirmation, blocked while stock/assignments/obligations remain", async () => {
  const p = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 2, assignment: { machineSerial: "MX-1" } }));
  assert.equal((await call("admin", "POST", `/store/${p.itemId}/archive`, { confirmed: true })).status, 403);
  assert.equal((await call("sa1", "POST", `/store/${p.itemId}/archive`, {})).body.code, "CONFIRMATION_REQUIRED");
  const blocked = await call("sa1", "POST", `/store/${p.itemId}/archive`, { confirmed: true });
  assert.equal(blocked.status, 409); assert.ok(blocked.body.blockers.some((b) => b.code === "STOCK_REMAINS") && blocked.body.blockers.some((b) => b.code === "ASSIGNMENTS_REMAIN"));
  await M.StockAllocation.updateOne({ _id: p.allocationId }, { $set: { quantity: 0, assignedQuantity: 0 } });
  await M.PartAssignment.updateMany({ item: p.itemId }, { $set: { quantity: 0 } });
  await legacyLedger({ client: acme._id, serialNumber: p.serialNumber, goodsSupplied: "x", qtyChange: -2, type: "borrowed_out", createdBy: U.sa1._id });
  assert.ok((await call("sa1", "POST", `/store/${p.itemId}/archive`, { confirmed: true })).body.blockers.some((b) => b.code === "OBLIGATIONS_REMAIN"));
  await M.SupplyLedger.collection.deleteMany({ serialNumber: p.serialNumber }); // ledger rows are immutable through the model; these were seeded below it
  ok(await call("sa1", "POST", `/store/${p.itemId}/archive`, { confirmed: true, reason: "Obsolete" }), 200);
  const active = (await call("e1", "GET", "/store/list?pageSize=100")).body.rows; assert.ok(!active.some((r) => r.itemId === p.itemId));
  const arch = (await call("e1", "GET", "/store/list?status=archived")).body.rows; assert.ok(arch.some((r) => r.itemId === p.itemId && r.archived));
  assert.equal((await call("e1", "GET", `/store/${p.itemId}`)).body.archived, true);       // still readable
  assert.equal((await call("e1", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, machineSerial: "MX-1" })).status, 404); // not operable
  const back = ok(await call("sa1", "POST", `/store/${p.itemId}/restore`, {}), 200);
  assert.equal(back.serialNumber, p.serialNumber);                                          // serial preserved
  assert.equal((await call("sa1", "POST", `/store/${p.itemId}/restore`, {})).body.code, "NOT_ARCHIVED");
  assert.ok((await call("e1", "GET", `/store/${p.itemId}/history`)).body.metadata.some((m) => m.action === "archived"));
});

console.log("Machine-type correction: FSR-STO-077");
await test("[FSR-STO-077] a wrong machine type is corrected by request, approval and a NEW serial - never by editing", async () => {
  const bad = ok(await part("e1", { ownerId: "Acme Ltd", quantity: 6 }));
  const edit = await call("e1", "PATCH", `/store/${bad.itemId}`, { machine: "Savema" });
  assert.equal(edit.status, 400); assert.equal(edit.body.code, "MACHINE_TYPE_CORRECTION_REQUIRED");
  assert.equal((await M.StoreItem.findById(bad.itemId).lean()).machine, "Macsa ID");
  const req = (over = {}) => call("e1", "POST", "/store/requests", { type: "machine_correction", itemId: bad.itemId, targetMachine: "Savema", newStockCode: code("FIX"), reason: "Registered under the wrong machine", evidenceDescription: "Photo of the label shows a Savema part", ...over });
  assert.equal((await req({ evidenceDescription: "" })).body.code, "EVIDENCE_REQUIRED");
  assert.equal((await req({ targetMachine: "Macsa ID" })).body.code, "NO_CHANGE");
  assert.equal((await req({ newStockCode: bad.stockCode })).body.code, "DUPLICATE_STOCK_CODE");
  assert.equal((await req({ newStockCode: "x" })).status, 400);
  ok(await call("e1", "POST", `/store/${bad.itemId}/assignments`, { allocationId: bad.allocationId, machineSerial: "MX-1" }));
  assert.equal((await req()).body.code, "CORRECTION_BLOCKED");                              // assignments must be resolved first
  const asg = await M.PartAssignment.findOne({ item: bad.itemId }).lean();
  ok(await call("e1", "POST", `/store/assignments/${asg._id}/release`, { quantity: 1, reason: "Moving to correction" }), 200);
  const created = ok(await req());
  assert.equal((await call("e1", "PATCH", `/store/requests/${created._id}/approve`)).status, 403);  // requester is not an administrator
  const dup = await req(); assert.equal(dup.body.code, "CORRECTION_BLOCKED");                // pending request already open
  const done = ok(await call("admin", "PATCH", `/store/requests/${created._id}/approve`), 200);
  const newItem = await M.StoreItem.findById(done.correction.newItem).lean();
  assert.equal(newItem.machine, "Savema"); assert.match(newItem.serialNumber, /^SVM-\d{4}$/); assert.equal(String(newItem.correctedFrom), bad.itemId);
  assert.equal(newItem.correctionLink.fromSerial, bad.serialNumber); assert.equal(newItem.correctionLink.fromStockCode, bad.stockCode);
  const oldItem = await M.StoreItem.findById(bad.itemId).lean();
  assert.equal(String(oldItem.supersededBy), String(newItem._id)); assert.equal(oldItem.serialNumber, bad.serialNumber); // old serial untouched, never reused
  assert.equal(oldItem.isActive, true);                                                      // an Admin approved: waits for a Super Admin
  const oldA = await M.StockAllocation.findOne({ item: bad.itemId }).lean(); const newA = await M.StockAllocation.findOne({ item: newItem._id }).lean();
  assert.equal(oldA.quantity, 0); assert.equal(newA.quantity, 6); assert.equal(String(newA.ownerId), String(acme._id));
  const mv = await M.StockMovement.find({ operationRequest: created._id }).lean();
  assert.equal(mv.length, 2); assert.equal(mv.reduce((s, m) => s + m.quantityChange, 0), 0); assert.equal(String(mv[0].pairId), String(mv[1].pairId));
  assert.equal((await call("e1", "POST", "/store/receipts", { itemId: bad.itemId, quantity: 1, receiptReference: "R-SUP", sourceReference: "S", evidenceDescription: "box", receiptDate: new Date().toISOString() })).body.code, "ITEM_SUPERSEDED");
  assert.equal((await call("admin", "POST", `/store/${bad.itemId}/archive`, { confirmed: true })).status, 403);
  ok(await call("sa1", "POST", `/store/${bad.itemId}/archive`, { confirmed: true, reason: "Superseded" }), 200);
  assert.equal((await call("sa1", "POST", `/store/${bad.itemId}/restore`, {})).body.code, "ITEM_SUPERSEDED"); // a replaced item cannot come back
  const h1 = await call("e1", "GET", `/store/${newItem._id}/history`); assert.ok(h1.body.metadata.some((m) => m.action === "correction_linked")); assert.ok(h1.body.reconciliation.every((x) => x.ok));
});
await test("[FSR-STO-077] when a Super Admin approves, the old zero-balance item is archived in the same step", async () => {
  const bad = ok(await part("e1", { quantity: 3 }));
  const r = ok(await call("e1", "POST", "/store/requests", { type: "machine_correction", itemId: bad.itemId, targetMachine: "Sojet", newStockCode: code("FIX"), reason: "Wrong type", evidenceDescription: "Supplier invoice" }));
  ok(await call("sa1", "PATCH", `/store/requests/${r._id}/approve`), 200);
  assert.equal((await M.StoreItem.findById(bad.itemId).lean()).isActive, false);
});

console.log("Machine master data: FSR-STO-005, 021, 028, 054, 055, 056");
await test("[FSR-STO-005][FSR-STO-021] categories are seeded with the required names; legacy spellings and the Macsa alias still resolve", async () => {
  const list = (await call("e1", "GET", "/store/machine-categories")).body;
  assert.deepEqual(list.map((c) => c.name), ["Macsa ID", "Savema", "Sojet", "BestCode", "Hitachi", "EIDOS", "Markem-Imaje"]);
  assert.ok(list.find((c) => c.name === "Macsa ID").aliases.includes("Macsa"));
  const legacy = ok(await part("e1", { machine: "MARKEM IMARJE", stockCode: code() })); assert.equal(legacy.machine, "Markem-Imaje"); assert.match(legacy.serialNumber, /^MI-/);
  assert.equal(ok(await part("e1", { machine: "Macsa", stockCode: code() })).machine, "Macsa ID");
});
await test("[FSR-STO-054][FSR-STO-055][FSR-STO-056][FSR-STO-028] only a Super Admin manages categories; prefix rules and uniqueness hold", async () => {
  assert.equal((await call("admin", "POST", "/store/machine-categories", { name: "Domino", prefix: "DOM" })).status, 403);
  assert.equal((await call("sa1", "POST", "/store/machine-categories", { name: "Domino", prefix: "D" })).body.code, "INVALID_PREFIX");
  assert.equal((await call("sa1", "POST", "/store/machine-categories", { name: "Domino", prefix: "ABCDE" })).body.code, "INVALID_PREFIX");
  assert.equal((await call("sa1", "POST", "/store/machine-categories", { name: "Domino", prefix: "MC" })).body.code, "PREFIX_TAKEN");
  assert.equal((await call("sa1", "POST", "/store/machine-categories", { name: "macsa id", prefix: "ZZZ" })).body.code, "MACHINE_LABEL_TAKEN");
  const d = ok(await call("sa1", "POST", "/store/machine-categories", { name: "Domino", prefix: "dom", aliases: ["Domino Ax"] }));
  assert.equal(d.prefix, "DOM");
  const first = ok(await part("e1", { machine: "Domino Ax", stockCode: code() })); assert.equal(first.serialNumber, "DOM-0001"); // starts at 0001, alias resolves
  assert.equal((await call("sa1", "PATCH", `/store/machine-categories/${d.id}`, { prefix: "DMN" })).body.code, "PREFIX_IMMUTABLE"); // now used
  const fresh = ok(await call("sa1", "POST", "/store/machine-categories", { name: "Videojet", prefix: "VJ" }));
  ok(await call("sa1", "PATCH", `/store/machine-categories/${fresh.id}`, { prefix: "VJT" }), 200);                                    // unused: may change
});
await test("[FSR-STO-028][FSR-STO-021] renaming keeps the old name working and every existing record's stable reference", async () => {
  const cats = (await call("e1", "GET", "/store/machine-categories")).body; const sojet = cats.find((c) => c.name === "Sojet");
  const rec = ok(await part("e1", { machine: "Sojet", stockCode: code() }));
  const ren = ok(await call("sa1", "PATCH", `/store/machine-categories/${sojet.id}`, { name: "SoJet Pro" }), 200);
  assert.ok(ren.aliases.includes("Sojet")); assert.equal(ren.prefix, "SJ");
  const row = (await call("e1", "GET", "/store/list?q=" + rec.serialNumber)).body.rows[0];
  assert.equal(row.machine, "SoJet Pro"); assert.equal(row.machineCategory, sojet.id);   // same stable id, new display name
  assert.equal(ok(await part("e1", { machine: "Sojet", stockCode: code() })).machine, "SoJet Pro");
  assert.equal((await call("e1", "GET", `/store/list?tab=${encodeURIComponent("Sojet")}&pageSize=100`)).body.rows.some((r) => r.serialNumber === rec.serialNumber), true);
});
await test("[FSR-STO-028] deactivation is blocked while stock, assignments, debt or active client machines exist; then history is kept", async () => {
  const cats = (await call("e1", "GET", "/store/machine-categories")).body; const eidos = cats.find((c) => c.name === "EIDOS");
  const p = ok(await part("e1", { machine: "EIDOS", stockCode: code(), quantity: 2 }));
  const blocked = await call("sa1", "POST", `/store/machine-categories/${eidos.id}/deactivate`);
  assert.equal(blocked.status, 409); assert.equal(blocked.body.code, "CATEGORY_IN_USE");
  await M.StockAllocation.updateOne({ _id: p.allocationId }, { $set: { quantity: 0 } });
  const off = ok(await call("sa1", "POST", `/store/machine-categories/${eidos.id}/deactivate`), 200); assert.equal(off.isActive, false);
  assert.equal((await part("e1", { machine: "EIDOS", stockCode: code() })).status, 400);                    // no new records
  const old = (await call("e1", "GET", "/store/list?q=" + p.serialNumber)).body.rows[0]; assert.equal(old.machine, "EIDOS");   // history unchanged
  ok(await call("sa1", "POST", `/store/machine-categories/${eidos.id}/reactivate`), 200);
});

console.log("Migration and exception queue: FSR-STO-050, 051, 057");
await test("[FSR-STO-051][FSR-STO-057][FSR-STO-059] legacy data: nothing is renumbered, counters are seeded, issuance is blocked until Super Admin resolves", async () => {
  const mk = (over) => M.StoreItem.collection.insertOne({ itemType: "Part", machinePart: "Legacy", machine: "Macsa ID", isActive: true, createdAt: new Date(), updatedAt: new Date(), refNo: `ST-L${Math.random().toString(36).slice(2, 6)}`, ...over });
  await mk({ serialNumber: "MC-0900", stockCode: "LEG-1", classification: "Main" });
  await mk({ serialNumber: "SN-1001", stockCode: "LEG-2", classification: "Main" });
  await mk({ serialNumber: "BC-0042", stockCode: "LEG-3", classification: "Spare" });         // prefix does not match its machine
  await mk({ serialNumber: "MC-0901", stockCode: "LEG-4", itemType: "Consumable", classification: "Main", partNumber: "" });
  const hist = await M.StoreItem.collection.insertOne({ itemType: "Part", machinePart: "Edited", machine: "Savema", serialNumber: "SVM-0500", stockCode: "LEG-5", classification: "Spare", isActive: true, createdAt: new Date(), updatedAt: new Date(), refNo: "ST-LX1" });
  await M.StockItemHistory.collection.insertOne({ item: hist.insertedId, action: "metadata_updated", before: { classification: "Main" }, after: { classification: "Spare" }, changedFields: ["classification"], changedBy: U.e1._id, createdAt: new Date(), updatedAt: new Date() });
  assert.equal((await call("e1", "GET", "/store/migration/preview")).status, 403);
  const before = await counts(); const preview = ok(await call("sa1", "GET", "/store/migration/preview"), 200);
  assert.deepEqual(await counts(), before);                                                   // the preview changes nothing
  assert.equal(preview.serialSeeds.MC.highestExisting >= 901, true);
  assert.ok(preview.serialDiscrepancies.some((d) => d.code === "MALFORMED_SERIAL" && d.serial === "SN-1001"));
  assert.ok(preview.serialDiscrepancies.some((d) => d.code === "PREFIX_MISMATCH" && d.serial === "BC-0042"));
  assert.equal(preview.issuanceWillBeBlocked, true);
  const res = ok(await call("sa1", "POST", "/store/migration/apply", { confirmed: true }), 200);
  assert.equal(res.issuanceBlocked, true); assert.ok(res.quarantined >= 3); assert.equal(res.confirmed, 1);
  assert.ok((await M.Counter.findById("serial:MC").lean()).seq >= 901);
  assert.equal((await M.StoreItem.findOne({ stockCode: "LEG-2" }).lean()).serialNumber, "SN-1001");  // never renumbered
  assert.equal((await M.StoreItem.findOne({ stockCode: "LEG-4" }).lean()).classification, undefined); // consumables carry none
  assert.equal((await M.StoreItem.findOne({ stockCode: "LEG-5" }).lean()).classificationStatus, "confirmed"); // proven by history
  assert.equal((await M.StoreItem.findOne({ stockCode: "LEG-1" }).lean()).classificationStatus, "pending_review");
  const again = ok(await call("sa1", "POST", "/store/migration/apply", { confirmed: true }), 200); assert.equal(again.reserved, 0); // idempotent
  assert.equal((await part("e1")).body.code, "SERIAL_ISSUANCE_BLOCKED");                      // FSR-STO-051
  assert.equal((await upload("e1", csvOf([["Part", "", code("Q"), "Blocked", "Macsa ID", "", "Main", "", 1, ""]]))).status, 201);
  const queue = ok(await call("sa1", "GET", "/store/exceptions?status=open"), 200);
  assert.ok(queue.some((x) => x.kind === "serial" && x.code === "MALFORMED_SERIAL") && queue.some((x) => x.kind === "classification"));
  assert.equal((await call("admin", "GET", "/store/exceptions")).status, 403);
  // a quarantined part cannot be assigned and its classification cannot be edited around the queue
  const leg1 = await M.StoreItem.findOne({ stockCode: "LEG-1" }).lean();
  assert.equal((await call("e1", "PATCH", `/store/${leg1._id}`, { classification: "Spare" })).body.code, "USE_EXCEPTION_QUEUE");
  // resolve everything (evidence + reviewer recorded)
  for (const ex of queue) {
    assert.equal((await call("sa1", "POST", `/store/exceptions/${ex._id}/resolve`, { resolution: "classified", classification: "Main" })).body.code, "EVIDENCE_REQUIRED");
    const body = ex.kind === "classification" ? { classification: "Spare", evidence: "Checked against the supplier catalogue" } : { resolution: "accepted_legacy_serial", evidence: "Legacy record, serial kept as issued" };
    ok(await call("sa1", "POST", `/store/exceptions/${ex._id}/resolve`, body), 200);
  }
  const fixed = await M.StoreItem.findById(leg1._id).lean();
  assert.equal(fixed.classification, "Spare"); assert.equal(fixed.classificationStatus, "confirmed"); assert.equal(String(fixed.classificationReview.by), String(U.sa1._id));
  assert.equal((await call("sa1", "GET", "/store/settings")).body.serialIssuanceBlocked, false);
  ok(await part("e1"));                                                                      // registrations resume
  assert.ok((await M.StockItemHistory.find({ item: leg1._id, action: "classification_resolved" }).lean()).length === 1);
});

console.log("Owed stock: FSR-STO-024..026");
await test("[FSR-STO-024][FSR-STO-026] the Store owed view uses the same ledger as Supply and supports the required filters", async () => {
  const p = ok(await part("e1", { stockCode: code("OWE"), quantity: 5 }));
  await legacyLedger([{ client: acme._id, serialNumber: p.serialNumber, goodsSupplied: "Ribbon", qtyChange: -3, type: "borrowed_out", sourceAllocation: new mongoose.Types.ObjectId(p.allocationId), createdBy: U.sa1._id }, { client: other._id, serialNumber: p.serialNumber, goodsSupplied: "Ribbon", qtyChange: -2, type: "borrowed_out", sourceAllocation: new mongoose.Types.ObjectId(p.allocationId), createdBy: U.sa1._id }]);
  const supply = (await call("admin", "GET", "/supply/owed")).body.filter((r) => r.serialNumber === p.serialNumber);
  const store = (await call("e1", "GET", `/store/owed?part=${p.serialNumber}`)).body;
  assert.equal(store.totalOwed, supply.reduce((s, r) => s + r.owed, 0)); assert.equal(store.rows.length, 2);
  assert.equal((await call("e1", "GET", `/store/owed?part=${p.serialNumber}&client=Acme%20Ltd`)).body.totalOwed, 3);
  assert.equal((await call("e1", "GET", `/store/owed?part=${p.serialNumber}&machine=Savema`)).body.rows.length, 0);
  assert.equal((await call("e1", "GET", `/store/owed?part=${p.serialNumber}&machine=Macsa`)).body.rows.length, 2);
  assert.equal((await call("e1", "GET", `/store/owed?part=${p.serialNumber}&status=settled`)).body.rows.length, 0);
  assert.equal((await call("e1", "GET", `/store/owed?part=${p.serialNumber}&from=2999-01-01`)).body.rows.length, 0);
  assert.equal((await call("e1", "GET", "/store/owed/export", undefined, { raw: true })).status, 403);   // export: admin / super admin
  const csv = await call("admin", "GET", `/store/owed/export?part=${p.serialNumber}`, undefined, { raw: true }); assert.equal(csv.status, 200); assert.ok(csv.text.includes(p.serialNumber));
  const sm = (await call("e1", "GET", "/store/list?owedOnly=true&pageSize=100")).body; assert.ok(sm.rows.some((r) => r.serialNumber === p.serialNumber) && sm.summary.total.owedUnits >= 5);
});

await finish();

// Audit suite 2: scope plumbing, alerts via Supply, concurrency, permission matrix, list/summary
// reconciliation and the migration's "next serial" rule. See store-audit.integration.mjs.
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_store_audit2_test", port: 5151, env: { STORE_TEST_SEAMS: "1", STORE_SCOPE_TEST_RULE: JSON.stringify({ roles: ["engineer"], machineCategoryNames: ["Savema"] }) } });
const { call, test, finish, User, U, T, mongoose, Notification } = h;
const M = {};
for (const n of ["StoreItem", "StockAllocation", "StockMovement", "StockOperationRequest", "PartAssignment", "SerialReservation", "Counter", "Client", "Supply", "SupplyLedger", "AuditLog", "MigrationException", "StoreSettings"]) M[n] = (await import(`../models/${n}.js`)).default;
await User.updateMany({ _id: { $in: [U.admin._id, U.e1._id, U.e2._id] } }, { $set: { permissions: ["store", "supply"] } });
await User.updateOne({ _id: U.e2._id }, { $addToSet: { permissions: "store:export" } });

let n = 0; const code = (p = "A2") => `${p}-${String(++n).padStart(4, "0")}`;
const base = { machine: "Macsa ID", quantity: 5, classification: "Main" };
const part = (who, o = {}) => call(who, "POST", "/store", { itemType: "Part", stockCode: code(), description: "Audit part", ...base, ...o });
const cons = (who, o = {}) => call(who, "POST", "/store", { itemType: "Consumable", stockCode: code("C2"), description: "Audit consumable", machine: "Macsa ID", quantity: 20, ...o });
const ok = (r, s = 201) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
// Supply requests (borrow, repayment, plain supply) only change stock after a DIFFERENT Super Admin approves them.
const approve = async (r, who = "sa2") => { const a = r.approval ?? r; const res = await call(who, "POST", `/supply/approvals/${a._id ?? a.id}/approve`, { note: "test approval" }); assert.equal(res.status, 200, `approve ${a._id ?? a.id} -> ${JSON.stringify(res.body)} from ${JSON.stringify(Object.keys(a))}`); return res.body; };
const alloc = (id) => M.StockAllocation.findById(id).lean();
const today = () => new Date().toISOString().slice(0, 10);
const acme = await M.Client.create({ companyName: "A2 Acme", machines: [{ serialNumber: "A2-M1", machine: "Macsa ID", usageStatus: "main" }] });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("Record scope applies to every read path: 017, 027");
// Legacy-style ledger rows (no obligation / approval / allocation references). The model rejects such rows for NEW events, but says
// "Historical rows are read as-is", and Store views must keep reading them, so the tests seed them below the model validator.
const legacyLedger = (docs) => M.SupplyLedger.collection.insertMany([].concat(docs).map((d) => ({ relatedSupply: null, relatedLine: null, note: "", movements: [], sourceKind: "", ...d, createdAt: new Date() })));

await test("[FSR-STO-027][FSR-STO-017] out-of-scope records are not returned by list, rows, details, history, assignments, export or owed", async () => {
  const mac = ok(await part("admin", { ownerId: "A2 Acme", quantity: 4 })); const sav = ok(await part("admin", { machine: "Savema", ownerId: "A2 Acme", quantity: 4 }));
  // engineers are scoped to Savema by the test rule; the admin is unrestricted
  const seen = (await call("e1", "GET", "/store/list?pageSize=100")).body.rows; assert.ok(seen.length > 0 && seen.every((r) => r.machine === "Savema"));
  assert.ok(!seen.some((r) => r.itemId === mac.itemId)); assert.ok(seen.some((r) => r.itemId === sav.itemId));
  assert.ok((await call("e1", "GET", "/store")).body.every((r) => r.machine === "Savema"));
  assert.equal((await call("e1", "GET", `/store/${mac.itemId}`)).status, 404); assert.equal((await call("e1", "GET", `/store/${sav.itemId}`)).status, 200);
  assert.equal((await call("e1", "GET", `/store/${mac.itemId}/history`)).status, 404); assert.equal((await call("e1", "GET", `/store/${sav.itemId}/history`)).status, 200);
  assert.equal((await call("e1", "GET", `/store/${mac.itemId}/assignments`)).status, 404);
  const exp = await call("e2", "GET", "/store/export", undefined, { raw: true }); assert.equal(exp.status, 200);
  const lines = exp.text.replace(/^\ufeff/, "").trim().split(/\r?\n/).slice(1); assert.ok(lines.length > 0 && lines.every((l) => l.includes("Savema")) && !lines.some((l) => l.includes(mac.serialNumber)));
  const log = await M.AuditLog.findOne({ action: "store_exported", actor: U.e2._id }).sort({ createdAt: -1 }).lean(); assert.deepEqual(log.details.scope.machineCategoryIds.length, 1); assert.equal(log.details.rowCount, lines.length); // the audit records the scope
  assert.ok((await call("admin", "GET", `/store/list?q=${mac.serialNumber}`)).body.rows.length === 1);                                  // unrestricted roles still see everything
  await legacyLedger([{ client: acme._id, serialNumber: mac.serialNumber, goodsSupplied: "x", qtyChange: -1, type: "borrowed_out", createdBy: U.sa1._id }, { client: acme._id, serialNumber: sav.serialNumber, goodsSupplied: "x", qtyChange: -1, type: "borrowed_out", createdBy: U.sa1._id }]);
  const owed = (await call("e1", "GET", "/store/owed")).body.rows; assert.ok(owed.every((r) => r.machine === "Savema") && owed.some((r) => r.serialNumber === sav.serialNumber));
  assert.ok((await call("admin", "GET", "/store/owed")).body.rows.some((r) => r.serialNumber === mac.serialNumber));
});

console.log("Low-stock alerts through Supply: 015, 016, 072");
await test("[FSR-STO-015][FSR-STO-072] defaults: parts flagged at 0 and at 2 (not 3); consumables at 10 (not 11)", async () => {
  const rows = async (id) => (await call("admin", "GET", `/store/list?q=${id}`)).body.rows[0];
  for (const [q, low] of [[0, true], [1, true], [2, true], [3, false]]) { const r = await rows(ok(await part("admin", { quantity: q })).serialNumber); assert.equal(r.lowStock, low, `part ${q}`); assert.ok(!low || (r.lowStockLabel && r.lowStockThreshold === 2)); }
  for (const [q, low] of [[10, true], [11, false]]) assert.equal((await rows(ok(await cons("admin", { quantity: q })).serialNumber)).lowStock, low, `consumable ${q}`);
  assert.equal((await rows(ok(await part("admin", { quantity: 0 })).serialNumber)).lowStockLabel, "Out of stock");
});
await test("[FSR-STO-016] a Supply debit that crosses into low stock alerts Admins and Super Admins once; the Part and Consumable thresholds are separate; opted-out users are skipped; recovery re-arms", async () => {
  const sup = async (serial, qty) => { const item = await M.StoreItem.findOne({ serialNumber: serial }); const al = await M.StockAllocation.findOne({ item: item._id }); const sent = await call("sa1", "POST", "/supply", { goodsSupplied: item.machinePart, serialNumber: serial, quantity: qty, supplyDate: today(), clientId: String(acme._id), storeAllocationId: String(al._id) }); if (sent.status === 201) await approve(sent.body); return sent; };
  const alerts = (serial) => Notification.find({ event: "store_low_stock", message: new RegExp(serial) }).lean();
  const p = ok(await part("admin", { quantity: 5 }));
  ok(await sup(p.serialNumber, 2)); await wait(300); assert.equal((await alerts(p.serialNumber)).length, 0);                  // 3 left: not low
  ok(await sup(p.serialNumber, 1)); await wait(500); const a1 = await alerts(p.serialNumber);                                       // 2 left: crossed
  const recipients = new Set(a1.map((x) => String(x.recipient))); assert.ok(recipients.has(String(U.admin._id)) && recipients.has(String(U.sa1._id)) && !recipients.has(String(U.e1._id)));
  assert.ok(a1.every((x) => x.type === "store" && x.link === "/store"));
  // the alert reaches the person through the real notifications endpoint, can be read, and is marked as a Store alert
  const inbox = (await call("admin", "GET", "/schedules/notifications")).body.items.filter((i) => i.event === "store_low_stock" && new RegExp(p.serialNumber).test(i.message));
  assert.equal(inbox.length, 1); assert.equal(inbox[0].type, "store"); assert.equal(inbox[0].link, "/store"); assert.equal(inbox[0].read, false);
  ok(await call("admin", "PATCH", `/schedules/notifications/${inbox[0]._id}/read`), 200);
  assert.equal((await call("admin", "GET", "/schedules/notifications")).body.items.find((i) => i._id === inbox[0]._id).read, true);
  assert.equal((await call("e1", "GET", "/schedules/notifications")).body.items.some((i) => i.event === "store_low_stock"), false); // store users are not Admins: not told
  ok(await sup(p.serialNumber, 1)); await wait(300); assert.equal((await alerts(p.serialNumber)).length, a1.length);                // still low: no repeat
  ok(await call("e1", "POST", "/store/receipts", { itemId: p.itemId, quantity: 5, receiptReference: code("R2"), sourceReference: "PO", evidenceDescription: "box 1", receiptDate: new Date().toISOString() }));
  ok(await sup(p.serialNumber, 5)); await wait(500); assert.equal((await alerts(p.serialNumber)).length, a1.length * 2);              // recovered, then crossed again
  await User.updateOne({ _id: U.admin._id }, { $set: { "settings.notifLowStock": false } });
  const q = ok(await part("admin", { quantity: 3 })); ok(await sup(q.serialNumber, 1)); await wait(500);
  const a2 = new Set((await alerts(q.serialNumber)).map((x) => String(x.recipient))); assert.ok(!a2.has(String(U.admin._id)) && a2.has(String(U.sa1._id)));
  await User.updateOne({ _id: U.admin._id }, { $set: { "settings.notifLowStock": true } });
  const c = ok(await cons("admin", { quantity: 12 })); ok(await sup(c.serialNumber, 1)); await wait(300); assert.equal((await alerts(c.serialNumber)).length, 0);   // 11: above 10
  ok(await sup(c.serialNumber, 1)); await wait(500); assert.ok((await alerts(c.serialNumber)).length >= 2);                          // 10: at the consumable threshold
});

console.log("Concurrency: 007, 009, 040, 064");
await test("[FSR-STO-064][FSR-STO-065] simultaneous assignments can never exceed the available stock", async () => {
  const p = ok(await part("e2", { machine: "Macsa ID", ownerId: "A2 Acme", quantity: 3 })).valueOf();
  const rs = await Promise.all(Array.from({ length: 8 }, () => call("admin", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, machineSerial: "A2-M1", quantity: 1 })));
  assert.equal(rs.filter((r) => r.status === 201).length, 3, JSON.stringify(rs.map((r) => r.status))); assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.status === 409));
  const a = await alloc(p.allocationId); assert.equal(a.quantity, 0); assert.equal(a.assignedQuantity, 3);
  const hist = (await call("admin", "GET", `/store/${p.itemId}/history`)).body.reconciliation; assert.ok(hist.every((x) => x.ok));
});
await test("[FSR-STO-007][FSR-STO-008] a request can be approved only once even when approvals race", async () => {
  const p = ok(await part("e2", { quantity: 5, machine: "Savema" })); // e2 is scoped to Savema
  const r = ok(await call("e2", "POST", "/store/requests", { type: "adjustment", allocationId: p.allocationId, delta: -2, reason: "Race test", evidenceDescription: "count" }));
  const rs = await Promise.all(["admin", "sa1", "sa2", "admin"].map((w) => call(w, "PATCH", `/store/requests/${r._id}/approve`)));
  assert.equal(rs.filter((x) => x.status === 200).length, 1, JSON.stringify(rs.map((x) => x.status))); assert.equal(await M.StockMovement.countDocuments({ operationRequest: r._id }), 1); assert.equal((await alloc(p.allocationId)).quantity, 3);
});
await test("[FSR-STO-009] racing receipts with one reference create exactly one movement", async () => {
  const p = ok(await part("e2", { quantity: 1, machine: "Savema" })); const ref = code("RACE");
  const rs = await Promise.all(Array.from({ length: 6 }, () => call("e2", "POST", "/store/receipts", { itemId: p.itemId, quantity: 2, receiptReference: ref, sourceReference: "PO", evidenceDescription: "box", receiptDate: new Date().toISOString() })));
  assert.equal(rs.filter((x) => x.status === 201).length, 1, JSON.stringify(rs.map((x) => x.status))); assert.equal((await alloc(p.allocationId)).quantity, 3); assert.equal(await M.StockMovement.countDocuments({ item: p.itemId, movementType: "receipt" }), 1);
});
await test("[FSR-STO-002][FSR-STO-040] racing registrations of one stock code create one item and burn no extra serial", async () => {
  const c = code("RACE"); const before = (await M.Counter.findById("serial:MC").lean())?.seq ?? 0;
  const rs = await Promise.all(Array.from({ length: 8 }, () => part("admin", { stockCode: c })));
  assert.equal(rs.filter((x) => x.status === 201).length, 1); assert.ok(rs.filter((x) => x.status !== 201).every((x) => x.status === 409));
  assert.equal(await M.StoreItem.countDocuments({ stockCodeKey: c.toUpperCase() }), 1);
  const after = (await M.Counter.findById("serial:MC").lean()).seq;
  if (/replicaSet/.test(process.env.MONGO_TEST_URI ?? "")) { assert.equal(after, before + 1); assert.equal(await M.SerialReservation.countDocuments({ prefix: "MC", seq: { $gt: before } }), after - before); } // transactions roll the losers' counter back; without them a gap is possible (documented)
  else assert.ok(after >= before + 1);
});

console.log("Permission matrix across roles");
await test("[FSR-STO-017][FSR-STO-020][FSR-STO-067][FSR-STO-010][FSR-STO-028] every Store endpoint demands authentication and enforces its role/permission rule", async () => {
  const id = new mongoose.Types.ObjectId().toString();
  // [method, path, body, expected status for: none, e3 (no permissions), e1 (store), admin, sa1]; "ok" = anything but 401/403
  const matrix = [
    ["GET", "/store/list", undefined, [401, 403, "ok", "ok", "ok"]],
    ["GET", "/store/export", undefined, [401, 403, 403, "ok", "ok"]],
    ["GET", "/store/import/template", undefined, [401, 403, 403, 403, "ok"]],
    ["POST", "/store/import/preview", undefined, [401, 403, 403, 403, "ok"]],
    ["POST", `/store/import/${id}/confirm`, { acknowledgeRegistrationOnly: true }, [401, 403, 403, 403, "ok"]],
    ["PUT", "/store/settings", { partLowStockThreshold: 2 }, [401, 403, 403, 403, "ok"]],
    ["POST", "/store/machine-categories", { name: "Zz", prefix: "ZZ" }, [401, 403, 403, 403, "ok"]],
    ["GET", "/store/exceptions", undefined, [401, 403, 403, 403, "ok"]],
    ["GET", "/store/migration/preview", undefined, [401, 403, 403, 403, "ok"]],
    ["POST", `/store/${id}/archive`, { confirmed: true }, [401, 403, 403, 403, "ok"]],
    ["POST", `/store/${id}/restore`, {}, [401, 403, 403, 403, "ok"]],
    ["DELETE", `/store/${id}`, undefined, [401, 403, 403, 403, "ok"]],
    ["POST", "/store", { itemType: "Part" }, [401, 403, "ok", "ok", "ok"]],
    ["POST", `/store/${id}/assignments`, {}, [401, 403, "ok", "ok", "ok"]],
    ["POST", `/store/assignments/${id}/release`, {}, [401, 403, "ok", "ok", "ok"]],
    ["POST", `/store/assignments/${id}/move`, {}, [401, 403, "ok", "ok", "ok"]],
    ["POST", "/store/requests", { type: "transfer" }, [401, 403, "ok", "ok", "ok"]],
    ["PATCH", `/store/requests/${id}/approve`, undefined, [401, 403, 403, "ok", "ok"]],
    ["PATCH", `/store/requests/${id}/reject`, { reason: "nope" }, [401, 403, 403, "ok", "ok"]],
    ["POST", "/store/receipts", {}, [401, 403, "ok", "ok", "ok"]],
    ["PATCH", `/store/${id}`, { description: "abc" }, [401, 403, "ok", "ok", "ok"]],
    ["GET", `/store/${id}`, undefined, [401, 403, "ok", "ok", "ok"]],
    ["GET", `/store/${id}/history`, undefined, [401, 403, "ok", "ok", "ok"]],
    ["GET", "/store/owed", undefined, [401, 403, "ok", "ok", "ok"]],
    ["GET", "/store/owed/export", undefined, [401, 403, 403, "ok", "ok"]],
    ["GET", "/store/next-serial?machine=Savema", undefined, [401, 403, "ok", "ok", "ok"]],
    ["POST", "/supply/owed/repay", {}, [401, 403, 403, "ok", "ok"]],
    ["POST", "/store/bulk", {}, [401, "gone", "gone", "gone", "gone"]],
  ];
  const as = (who, m, p, b) => (who ? call(who, m, p, b) : fetch(`${h.BASE}${p}`, { method: m, headers: { "Content-Type": "application/json" }, body: b === undefined ? undefined : JSON.stringify(b) }).then((r) => ({ status: r.status })));
  const bad = [];
  for (const [m, p, b, want] of matrix) {
    for (const [i, who] of [null, "e3", "e1", "admin", "sa1"].entries()) {
      const got = (await as(who, m, p, b)).status; const exp = want[i];
      const pass = exp === "ok" ? ![401, 403].includes(got) : exp === "gone" ? got === 410 : got === exp;
      if (!pass) bad.push(`${who ?? "anon"} ${m} ${p} -> ${got}, wanted ${exp}`);
    }
  }
  assert.deepEqual(bad, []);
});

console.log("List, summary and tabs: 005, 012, 014");
await test("[FSR-STO-005][FSR-STO-012][FSR-STO-014] a tab shows only matching parts; search stays inside the tab; cards equal the totals of the filtered rows", async () => {
  ok(await part("admin", { machine: "Sojet", quantity: 1 })); ok(await cons("admin", { machine: "Sojet", quantity: 30 })); ok(await part("admin", { machine: "Sojet", quantity: 9, ownerId: "A2 Acme" }));
  const all = (await call("admin", "GET", "/store/list?tab=Sojet&pageSize=100")).body; assert.ok(all.total >= 3 && all.rows.every((r) => r.machine === "Sojet"));
  const inTab = (await call("admin", "GET", "/store/list?tab=Sojet&q=Audit%20part&pageSize=100")).body; assert.ok(inTab.rows.every((r) => r.machine === "Sojet" && /audit part/i.test(r.machinePart)));
  const other = (await call("admin", "GET", "/store/list?tab=Savema&q=Audit%20part&pageSize=100")).body; assert.ok(other.rows.every((r) => r.machine === "Savema"));
  for (const filter of ["", "&itemType=Part", "&itemType=Consumable", "&lowStock=true", "&classification=Main"]) {
    const r = (await call("admin", "GET", `/store/list?tab=Sojet&pageSize=10${filter}`)).body; const full = (await call("admin", "GET", `/store/list?tab=Sojet&pageSize=100${filter}`)).body;
    assert.equal(r.summary.total.unitsOnHand, full.rows.reduce((s, x) => s + x.quantity, 0), `units ${filter}`);
    assert.equal(r.summary.total.lowStockAllocations, full.rows.filter((x) => x.lowStock).length, `low ${filter}`);
    assert.equal(r.summary.total.distinctItems, new Set(full.rows.map((x) => x.itemId)).size, `distinct ${filter}`);
    assert.equal(r.summary.Part.unitsOnHand + r.summary.Consumable.unitsOnHand, r.summary.total.unitsOnHand);
    assert.equal(r.total, full.total);
  }
  assert.equal((await call("admin", "GET", "/store/list?tab=Nonexistent")).body.total, 0);
});

console.log("Migration: 051");
await test("[FSR-STO-051] after migration the next serial follows the highest existing serial; issuance is blocked until the discrepancy is resolved; no serial changes", async () => {
  const mk = (o) => M.StoreItem.collection.insertOne({ itemType: "Part", machinePart: "Legacy", machine: "EIDOS", isActive: true, classification: "Main", classificationStatus: "confirmed", createdAt: new Date(), updatedAt: new Date(), refNo: `ST-Z${Math.random().toString(36).slice(2, 7)}`, ...o });
  await mk({ serialNumber: "ED-0500", stockCode: "MIG-1" }); await mk({ serialNumber: "ED-0007", stockCode: "MIG-2" }); await mk({ serialNumber: "ED-12", stockCode: "MIG-3" });
  await M.Counter.updateOne({ _id: "serial:ED" }, { $set: { seq: 3 } }, { upsert: true });
  const pre = ok(await call("sa1", "GET", "/store/migration/preview"), 200); assert.equal(pre.serialSeeds.ED.nextSerial, "ED-0501"); assert.ok(pre.serialDiscrepancies.some((d) => d.serial === "ED-12" && d.code === "MALFORMED_SERIAL"));
  ok(await call("sa1", "POST", "/store/migration/apply", { confirmed: true }), 200);
  assert.equal((await call("sa1", "GET", "/store/next-serial?machine=EIDOS")).body.serial, "ED-0501");
  assert.equal((await part("admin", { machine: "EIDOS" })).body.code, "SERIAL_ISSUANCE_BLOCKED");
  for (const ex of await M.MigrationException.find({ status: "open" }).lean()) ok(await call("sa1", "POST", `/store/exceptions/${ex._id}/resolve`, ex.kind === "classification" ? { classification: "Main", evidence: "audit fixture" } : { resolution: "accepted_legacy_serial", evidence: "legacy value kept" }), 200);
  assert.equal(ok(await part("admin", { machine: "EIDOS" })).serialNumber, "ED-0501");
  assert.deepEqual((await M.StoreItem.find({ stockCode: /^MIG-/ }).sort({ stockCode: 1 }).lean()).map((i) => i.serialNumber), ["ED-0500", "ED-0007", "ED-12"]);
});

console.log("Audit trail and indexes");
await test("[FSR-STO-017][FSR-STO-020][FSR-STO-026][FSR-STO-028] governance actions leave an audit record with the actor and what was affected", async () => {
  const d = ok(await call("sa1", "POST", "/store/machine-categories", { name: "Audit Videojet", prefix: "AVJ" })); assert.ok(d.id);
  ok(await call("sa1", "PUT", "/store/settings", { partLowStockThreshold: 3 }), 200); ok(await call("sa1", "PUT", "/store/settings", { partLowStockThreshold: 2 }), 200);
  const fd = new FormData(); fd.append("file", new Blob([`Item Type,Stock Code,Description,Machine Type,Main or Spare,Opening Quantity\nPart,${code("IMPA")},Audit import,Macsa ID,Main,1`]), "a.csv");
  const pv = await (await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T.sa1}` }, body: fd })).json();
  ok(await call("sa1", "POST", `/store/import/${pv.batchId}/confirm`, { acknowledgeRegistrationOnly: true }), 200);
  assert.equal((await call("admin", "GET", "/store/export", undefined, { raw: true })).status, 200); assert.equal((await call("admin", "GET", "/store/owed/export", undefined, { raw: true })).status, 200);
  const seen = async (action, who) => M.AuditLog.findOne({ action, actor: U[who]._id }).lean();
  for (const [action, who] of [["machine_category_created", "sa1"], ["store_settings_updated", "sa1"], ["store_import_committed", "sa1"], ["store_exported", "admin"], ["store_owed_exported", "admin"]]) {
    const row = await seen(action, who); assert.ok(row && row.entityId && row.createdAt && row.details, `${action} is logged with actor`);
  }
  assert.equal((await M.AuditLog.findOne({ action: "store_import_committed" }).lean()).details.counts.imported, 1);
});
await test("[FSR-STO-002][FSR-STO-010][FSR-STO-046][FSR-STO-056] the database enforces identity: unique stock code, serial, reservation, allocation, prefix and assignment indexes exist", async () => {
  const idx = async (Model) => (await Model.collection.indexes()).map((i) => `${i.name}${i.unique ? "!" : ""}`);
  assert.ok((await idx(M.StoreItem)).some((n) => n === "uniq_store_stock_code!")); assert.ok((await idx(M.StoreItem)).some((n) => /serialNumber/.test(n) && n.endsWith("!")));
  assert.ok((await idx(M.StockAllocation)).some((n) => n.endsWith("!") && n !== "_id_")); assert.ok((await idx(M.PartAssignment)).includes("uniq_allocation_machine_assignment!"));
  const MC = (await import("../models/MachineCategory.js")).default; assert.ok((await idx(MC)).includes("uniq_machine_prefix!")); assert.ok((await idx(MC)).includes("uniq_machine_label!"));
  assert.ok((await idx(M.MigrationException)).includes("uniq_migration_exception!")); assert.ok((await idx(M.StockMovement)).some((n) => /receipt/i.test(n) && n.endsWith("!")));
  assert.ok(await M.SerialReservation.collection.findOne({ _id: /^MC-/ }));                  // a reservation is keyed by the serial itself: a second one cannot exist
});

await finish();

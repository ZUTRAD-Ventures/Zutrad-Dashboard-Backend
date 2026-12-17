// Audit suite: every acceptance criterion in STO - FSR.csv, checked literally against
// the real server and a real MongoDB. Test titles start with the requirement ids they
// verify ("[FSR-STO-007]"), which scripts/check-traceability.mjs reads.
//
//   MONGO_TEST_URI="mongodb://127.0.0.1:27018/x_test?replicaSet=rs0" node tests/store-audit.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_store_audit_test", port: 5141 });
const { call, test, finish, User, U, T, mongoose, Notification } = h;
const M = {};
for (const n of ["StoreItem", "StockAllocation", "StockMovement", "StockItemHistory", "StockOperationRequest", "PartAssignment", "SerialReservation", "Counter", "Client", "Supply", "SupplyLedger", "Obligation", "AuditLog", "MigrationException"]) M[n] = (await import(`../models/${n}.js`)).default;
await User.updateMany({ _id: { $in: [U.admin._id, U.e1._id, U.e2._id] } }, { $set: { permissions: ["store", "supply"] } });
await User.updateOne({ _id: U.e1._id }, { $addToSet: { permissions: "store:import" } });

let n = 0;
const code = (p = "AUD") => `${p}-${String(++n).padStart(4, "0")}`;
const base = { machine: "Macsa ID", quantity: 5, classification: "Main" };
const part = (who, o = {}) => call(who, "POST", "/store", { itemType: "Part", stockCode: code(), description: "Test part", ...base, ...o });
const cons = (who, o = {}) => call(who, "POST", "/store", { itemType: "Consumable", stockCode: code("CON"), description: "Test consumable", machine: "Macsa ID", quantity: 20, ...o });
const ok = (r, s = 201) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
// Supply requests (borrow, repayment, plain supply) only change stock after a DIFFERENT Super Admin approves them.
const approve = async (r, who = "sa2") => { const a = r.approval ?? r; const res = await call(who, "POST", `/supply/approvals/${a._id ?? a.id}/approve`, { note: "test approval" }); assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body; };
const alloc = (id) => M.StockAllocation.findById(id).lean();
const acme = await M.Client.create({ companyName: "Audit Acme", machines: [{ serialNumber: "AM-1", machine: "Macsa ID", usageStatus: "main" }] });
const beta = await M.Client.create({ companyName: "Audit Beta", machines: [{ serialNumber: "BM-1", machine: "Macsa ID", usageStatus: "main" }] });
const dead = await M.Client.create({ companyName: "Audit Dormant", isActive: false });

console.log("Identity and allocations: 002, 003");
await test("[FSR-STO-002] stock codes are trimmed and case-folded; variants are rejected; a duplicate cannot create another item type", async () => {
  const c = code("Sku"); ok(await part("e1", { stockCode: c }));
  for (const v of [c.toUpperCase(), c.toLowerCase(), `  ${c}  `, c.replace("-", " - ").replace(/ /g, "")]) {
    if (v.replace(/\s/g, "").toLowerCase() === c.toLowerCase()) assert.equal((await part("e1", { stockCode: v })).status, 409, `variant "${v}"`);
  }
  assert.equal((await cons("e1", { stockCode: c.toUpperCase() })).status, 409);           // not a Consumable of the same code
  assert.equal((await M.StoreItem.countDocuments({ stockCodeKey: c.toUpperCase() })), 1);
});
await test("[FSR-STO-002][FSR-STO-003] the same item holds separate balances per owner (General Stock and each active client)", async () => {
  const p = ok(await part("e1", { quantity: 4 }));                                         // General Stock
  const a = ok(await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: "Audit Acme" }));
  const b = ok(await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: String(beta._id) }));
  assert.equal((await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: "Audit Acme" })).status, 409); // one allocation per (item, owner)
  assert.equal(new Set([p.allocationId, a.allocationId, b.allocationId]).size, 3);
  assert.equal(await M.StoreItem.countDocuments({ stockCodeKey: p.stockCode.toUpperCase() }), 1); // no duplicate item
  const rows = (await call("e1", "GET", `/store/list?q=${p.stockCode}`)).body.rows;
  assert.deepEqual(rows.map((r) => r.quantity).sort(), [0, 0, 4]);                         // balances are independent
  assert.equal((await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: "Audit Acme", quantity: 5 })).status, 400); // no stock through the back door
});
await test("[FSR-STO-003] an inactive client can hold no stock", async () => {
  assert.equal((await part("e1", { ownerId: String(dead._id) })).status, 400);
  const p = ok(await part("e1"));
  assert.equal((await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: String(dead._id) })).status, 400);
});

console.log("Metadata and item type: 006, 029, 030, 031, 032, 033, 034");
await test("[FSR-STO-006][FSR-STO-045][FSR-STO-030] ordinary edits of machine type, quantity, owner, serial and item type fail for every role; allowed edits keep history", async () => {
  const p = ok(await part("e1", { ownerId: "Audit Acme" }));
  for (const who of ["e1", "admin", "sa1"]) {
    for (const body of [{ machine: "Savema" }, { quantity: 99 }, { ownerId: String(beta._id) }, { serialNumber: "MC-9876" }, { itemType: "Consumable" }, { refNo: "ST-9999" }]) {
      for (const method of ["PATCH", "PUT"]) {
        const r = await call(who, method, `/store/${p.itemId}`, body);
        assert.equal(r.status, 400, `${who} ${method} ${JSON.stringify(body)} -> ${r.status}`);
      }
    }
  }
  const before = await M.StoreItem.findById(p.itemId).lean(); assert.equal(before.serialNumber, p.serialNumber); assert.equal(before.itemType, "Part");
  ok(await call("e1", "PATCH", `/store/${p.itemId}`, { description: "Renamed part", stockCode: code("NEW"), manufacturerPartNumber: "pn-77", classification: "Spare" }), 200);
  const hist = (await call("e1", "GET", `/store/${p.itemId}/history`)).body.metadata;
  const entry = hist.find((x) => x.changedFields.includes("machinePart")); assert.ok(entry && entry.changedBy && entry.createdAt && entry.before.machinePart === "Test part" && entry.after.machinePart === "Renamed part");
  assert.ok(hist.some((x) => x.action === "classification_changed" && x.after.classification === "Spare" && x.changedBy)); // FSR-STO-059
  assert.equal(String((await M.StoreItem.findById(p.itemId).lean())._id), p.itemId);       // stable id
  assert.equal((await call("e3", "PATCH", `/store/${p.itemId}`, { description: "nope" })).status, 403);
});
await test("[FSR-STO-029] a record without an item type is rejected; the list shows the type", async () => {
  assert.equal((await call("e1", "POST", "/store", { stockCode: code(), description: "No type", ...base })).status, 400);
  assert.equal((await call("e1", "POST", "/store", { itemType: "Gadget", stockCode: code(), description: "Bad type", ...base })).status, 400);
  const p = ok(await part("e1")); const row = (await call("e1", "GET", `/store/list?q=${p.serialNumber}`)).body.rows[0]; assert.equal(row.itemType, "Part");
});
await test("[FSR-STO-031][FSR-STO-032][FSR-STO-033][FSR-STO-034] consumables: required fields, no part number, identified by serial, bulk quantity on one serial", async () => {
  for (const missing of ["stockCode", "description", "machine", "quantity"]) {
    const body = { itemType: "Consumable", stockCode: code("CM"), description: "Solvent", machine: "Macsa ID", quantity: 5 }; delete body[missing];
    assert.equal((await call("e1", "POST", "/store", body)).status, 400, missing);
  }
  for (const f of ["partNumber", "manufacturerPartNumber"]) assert.equal((await cons("e1", { [f]: "X-1" })).status, 400, f);
  assert.equal((await cons("e1", { partNumber: "" })).status, 400);                         // even an empty key is refused
  const big = ok(await cons("e1", { quantity: 200 }));
  assert.equal(big.quantity, 200); assert.equal(big.partNumber, ""); assert.match(big.serialNumber, /^MC-\d{4,}$/);
  assert.equal(await M.StoreItem.countDocuments({ stockCode: big.stockCode }), 1);
  const open = await M.StockMovement.find({ item: big.itemId }).lean(); assert.equal(open.length, 1); assert.equal(open[0].movementType, "opening"); assert.equal(open[0].quantityChange, 200);
  const found = (await call("e1", "GET", `/store/list?q=${big.serialNumber}`)).body; assert.equal(found.total, 1); assert.equal(found.rows[0].partNumber, "");
  assert.equal((await call("e1", "GET", `/store?serial=${big.serialNumber}`)).body.length, 1);
  assert.equal((await call("e1", "GET", `/store/${big.itemId}`)).body.serialNumber, big.serialNumber);   // details
  const raw = await M.StoreItem.findById(big.itemId).lean(); assert.ok(!raw.partNumber);   // nothing stored
});

console.log("Serials: 037, 038, 039, 040, 044, 045, 046, 047");
await test("[FSR-STO-037] the serial after MC-9999 is MC-10000", async () => {
  await M.Counter.updateOne({ _id: "serial:MC" }, { $set: { seq: 9998 } });
  const a = ok(await part("e1")); const b = ok(await part("e1")); const c = ok(await cons("e1"));
  assert.deepEqual([a.serialNumber, b.serialNumber, c.serialNumber], ["MC-9999", "MC-10000", "MC-10001"]);
  assert.equal(ok(await call("e1", "GET", `/store/list?q=MC-10000`, undefined), 200).rows[0].serialNumber, "MC-10000");
});
await test("[FSR-STO-038] each machine type issues only its own prefix", async () => {
  const want = { "Macsa ID": "MC", Savema: "SVM", Sojet: "SJ", BestCode: "BC", Hitachi: "HT", EIDOS: "ED", "Markem-Imaje": "MI" };
  for (const [machine, prefix] of Object.entries(want)) {
    const p = ok(await part("e1", { machine })); assert.match(p.serialNumber, new RegExp(`^${prefix}-\\d{4,}$`), machine);
    const c = ok(await cons("e1", { machine })); assert.match(c.serialNumber, new RegExp(`^${prefix}-\\d{4,}$`), machine);
  }
});
await test("[FSR-STO-039] one continuous sequence per prefix shared by parts and consumables; other prefixes untouched", async () => {
  await M.Counter.updateOne({ _id: "serial:MC" }, { $set: { seq: 41 } }); const svm = (await M.Counter.findById("serial:SVM").lean()).seq;
  const a = ok(await part("e1")); const b = ok(await cons("e1")); const c = ok(await part("e1"));
  assert.deepEqual([a.serialNumber, b.serialNumber, c.serialNumber], ["MC-0042", "MC-0043", "MC-0044"]);
  assert.equal((await M.Counter.findById("serial:SVM").lean()).seq, svm);
  await M.Counter.updateOne({ _id: "serial:MC" }, { $set: { seq: 41 } }); // makes the NEXT numbers collide with issued ones: they must be skipped, never reissued
  const d = ok(await part("e1")); assert.ok(!["MC-0042", "MC-0043", "MC-0044"].includes(d.serialNumber), d.serialNumber);
});
await test("[FSR-STO-040] concurrent saves never receive the same serial", async () => {
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? part("e1", { machine: "Sojet" }) : cons("e2", { machine: "Sojet" }))));
  const oks = results.filter((r) => r.status === 201); assert.equal(oks.length, 30, JSON.stringify(results.filter((r) => r.status !== 201).map((r) => r.body)));
  const serials = oks.map((r) => r.body.serialNumber); assert.equal(new Set(serials).size, 30);
  assert.equal(await M.SerialReservation.countDocuments({ _id: { $in: serials } }), 30);
});
await test("[FSR-STO-044] a serial submitted by the client is rejected under any name and creates nothing", async () => {
  const before = await M.StoreItem.countDocuments();
  for (const field of ["serialNumber", "serial", "systemSerial", "serialNo", "legacySerialNumber"]) {
    const r = await part("e1", { [field]: "MC-7777" }); assert.equal(r.status, 400, field); assert.equal(r.body.code, "SERIAL_NOT_ALLOWED", field);
    assert.equal((await cons("e1", { [field]: "MC-7777" })).status, 400, `consumable ${field}`);
  }
  const line = await part("e1", { consumables: [{ stockCode: code(), description: "Line", quantity: 1, serialNumber: "MC-7778" }] });
  assert.equal(line.status, 400); assert.equal(line.body.code, "SERIAL_NOT_ALLOWED");     // also inside consumable lines
  assert.equal(await M.StoreItem.countDocuments(), before);
  assert.equal(await M.StoreItem.countDocuments({ serialNumber: { $in: ["MC-7777", "MC-7778"] } }), 0);
});
await test("[FSR-STO-046] a serial is never reissued: not after archive, not after deleting an empty item, not by import", async () => {
  const a = ok(await part("e1", { quantity: 0 }));
  ok(await call("sa1", "POST", `/store/${a.itemId}/archive`, { confirmed: true }), 200);
  const deleted = ok(await part("e1", { quantity: 0 })); await M.StockItemHistory.collection.deleteMany({ item: new mongoose.Types.ObjectId(deleted.itemId) }); // history of a never-used item
  ok(await call("sa1", "DELETE", `/store/${deleted.itemId}`), 200); assert.equal(await M.StoreItem.countDocuments({ serialNumber: deleted.serialNumber }), 0);
  assert.ok(await M.SerialReservation.findById(deleted.serialNumber).lean(), "reservation survives deletion");
  await M.Counter.updateOne({ _id: "serial:MC" }, { $set: { seq: 0 } });                      // even a reset counter must not reissue
  const issued = []; for (let i = 0; i < 6; i += 1) issued.push(ok(await part("e1")).serialNumber);
  assert.ok(!issued.includes(a.serialNumber) && !issued.includes(deleted.serialNumber));
  const fd = new FormData(); fd.append("file", new Blob([`Item Type,Serial,Stock Code,Description,Machine Type,Main or Spare,Opening Quantity\nPart,${a.serialNumber},${code()},Reuse attempt,Macsa ID,Main,1`]), "x.csv");
  await User.updateOne({ _id: U.e1._id }, { $addToSet: { permissions: "store:import" } });
  const pv = await (await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T.e1}` }, body: fd })).json();
  assert.equal(pv.rows[0].status, "invalid"); assert.equal(pv.rows[0].errors[0].code, "SERIAL_DUPLICATE");  // archived serial stays reserved
});
await test("[FSR-STO-047] a conforming serial in an import row is kept", async () => {
  await M.Counter.updateOne({ _id: "serial:MC" }, { $set: { seq: 5000 } });
  const fd = new FormData(); fd.append("file", new Blob([`Item Type,Serial,Stock Code,Description,Machine Type,Main or Spare,Opening Quantity\nPart,MC-0120,${code()},Keep my serial,Macsa ID,Main,1`]), "x.csv");
  const pv = await (await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T.e1}` }, body: fd })).json();
  const c = ok(await call("e1", "POST", `/store/import/${pv.batchId}/confirm`, { acknowledgeRegistrationOnly: true }), 200);
  assert.equal(c.outcomes[0].serialNumber, "MC-0120"); assert.ok(await M.StoreItem.findOne({ serialNumber: "MC-0120" }).lean());
  assert.equal((await M.Counter.findById("serial:MC").lean()).seq, 5000);                    // MC-0120 < counter: never lowered
});

console.log("Transfers, adjustments, receipts: 007, 008, 009");
await test("[FSR-STO-007] transfer: reason 3-500, nothing moves before approval, self-approval and insufficient stock fail, approval conserves stock and records both actors", async () => {
  const p = ok(await part("e1", { quantity: 6 })); const a = ok(await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: "Audit Acme" }));
  const req = (o = {}) => call("e1", "POST", "/store/requests", { type: "transfer", sourceAllocationId: p.allocationId, destinationAllocationId: a.allocationId, quantity: 4, reason: "Move to client", ...o });
  assert.equal((await req({ reason: "ab" })).status, 400); assert.equal((await req({ reason: "r".repeat(501) })).status, 400);
  assert.equal((await req({ quantity: 7 })).status, 409); assert.equal((await req({ quantity: 0 })).status, 400); assert.equal((await req({ quantity: 1.5 })).status, 400);
  assert.equal((await req({ destinationAllocationId: p.allocationId })).status, 400);
  assert.equal((await call("e3", "POST", "/store/requests", { type: "transfer", sourceAllocationId: p.allocationId, destinationAllocationId: a.allocationId, quantity: 1, reason: "x y z" })).status, 403);
  const r = ok(await req()); assert.equal(r.status, "Pending");
  assert.equal((await alloc(p.allocationId)).quantity, 6); assert.equal((await alloc(a.allocationId)).quantity, 0);                // no change before approval
  assert.equal(await M.StockMovement.countDocuments({ operationRequest: r._id }), 0);
  assert.equal((await call("e1", "PATCH", `/store/requests/${r._id}/approve`)).status, 403);                                          // not an approver
  const own = ok(await call("admin", "POST", "/store/requests", { type: "transfer", sourceAllocationId: p.allocationId, destinationAllocationId: a.allocationId, quantity: 1, reason: "Admin's own" }));
  assert.equal((await call("admin", "PATCH", `/store/requests/${own._id}/approve`)).body.code, "SELF_APPROVAL_NOT_ALLOWED");       // distinct approver
  assert.equal((await call("admin", "PATCH", `/store/requests/${own._id}/reject`, { reason: "own" })).status, 403);
  const done = ok(await call("admin", "PATCH", `/store/requests/${r._id}/approve`), 200); assert.equal(done.status, "Approved");
  assert.equal((await alloc(p.allocationId)).quantity, 2); assert.equal((await alloc(a.allocationId)).quantity, 4);                 // conserved: 6 = 2 + 4
  const mv = await M.StockMovement.find({ operationRequest: r._id }).lean(); assert.deepEqual(mv.map((m) => m.movementType).sort(), ["transfer_in", "transfer_out"]); assert.equal(mv.reduce((s, m) => s + m.quantityChange, 0), 0);
  assert.equal(String(done.requestedBy), String(U.e1._id)); assert.equal(String(done.reviewedBy), String(U.admin._id)); assert.ok(mv.every((m) => String(m.createdBy) === String(U.admin._id)));
  assert.equal((await call("sa1", "PATCH", `/store/requests/${r._id}/approve`)).body.code, "REQUEST_ALREADY_REVIEWED");              // once only
  const big = ok(await req({ quantity: 2 }));                                                                                          // approval re-checks stock at approval time
  await M.StockAllocation.updateOne({ _id: p.allocationId }, { $set: { quantity: 1 } });
  assert.equal((await call("admin", "PATCH", `/store/requests/${big._id}/approve`)).status, 409); assert.equal((await alloc(p.allocationId)).quantity, 1);
  const rej = ok(await req({ quantity: 1 })); ok(await call("admin", "PATCH", `/store/requests/${rej._id}/reject`, { reason: "Not needed" }), 200);
  assert.equal(await M.StockMovement.countDocuments({ operationRequest: rej._id }), 0);
});
await test("[FSR-STO-007] stock cannot be transferred into an inactive client's allocation", async () => {
  const p = ok(await part("e1", { quantity: 3 })); const a = ok(await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: "Audit Beta" }));
  const r = ok(await call("e1", "POST", "/store/requests", { type: "transfer", sourceAllocationId: p.allocationId, destinationAllocationId: a.allocationId, quantity: 1, reason: "Before client closes" }));
  await M.Client.updateOne({ _id: beta._id }, { $set: { isActive: false } });
  assert.equal((await call("admin", "PATCH", `/store/requests/${r._id}/approve`)).body.code, "INACTIVE_DESTINATION_OWNER");
  await M.Client.updateOne({ _id: beta._id }, { $set: { isActive: true } });
});
await test("[FSR-STO-008] adjustment: -6 against 5 fails unchanged; zero and fractions rejected; evidence and reason required; pending/rejected have no effect; approval = exactly one movement and both actors", async () => {
  const p = ok(await part("e1", { quantity: 5 }));
  const req = (o = {}) => call("e1", "POST", "/store/requests", { type: "adjustment", allocationId: p.allocationId, delta: -2, reason: "Count discrepancy", evidenceDescription: "Stock take sheet 12", ...o });
  const under = await req({ delta: -6 }); assert.equal(under.status, 409); assert.equal((await alloc(p.allocationId)).quantity, 5);
  for (const bad of [{ delta: 0 }, { delta: 1.5 }, { delta: "x" }, { reason: "no" }, { evidenceDescription: "" }, { evidenceDescription: "e".repeat(501) }]) assert.equal((await req(bad)).status, 400, JSON.stringify(bad));
  const r = ok(await req()); assert.equal((await alloc(p.allocationId)).quantity, 5); assert.equal(await M.StockMovement.countDocuments({ operationRequest: r._id }), 0);
  assert.equal((await call("admin", "PATCH", `/store/requests/${(ok(await call("admin", "POST", "/store/requests", { type: "adjustment", allocationId: p.allocationId, delta: 1, reason: "Own", evidenceDescription: "Own count" }))._id)}/approve`)).status, 403);
  const rej = ok(await req({ delta: 3 })); ok(await call("sa1", "PATCH", `/store/requests/${rej._id}/reject`, { reason: "Recount first" }), 200); assert.equal((await alloc(p.allocationId)).quantity, 5);
  const done = ok(await call("admin", "PATCH", `/store/requests/${r._id}/approve`), 200);
  assert.equal((await alloc(p.allocationId)).quantity, 3); const mv = await M.StockMovement.find({ operationRequest: r._id }).lean();
  assert.equal(mv.length, 1); assert.equal(mv[0].quantityChange, -2); assert.equal(mv[0].balanceBefore, 5); assert.equal(mv[0].balanceAfter, 3);
  assert.equal(String(done.requestedBy), String(U.e1._id)); assert.equal(String(mv[0].createdBy), String(U.admin._id)); assert.equal(done.evidenceDescription, "Stock take sheet 12");
  await M.StockAllocation.updateOne({ _id: p.allocationId }, { $set: { quantity: 3 } });
  const late = ok(await req({ delta: -2 }));                                                                                           // valid when requested (needs 2 of 3)...
  await M.StockAllocation.updateOne({ _id: p.allocationId }, { $set: { quantity: 1 } });                                              // ...but stock fell before approval
  const lateFail = await call("admin", "PATCH", `/store/requests/${late._id}/approve`); assert.equal(lateFail.status, 409);
  assert.equal((await alloc(p.allocationId)).quantity, 1); assert.equal(await M.StockMovement.countDocuments({ operationRequest: late._id }), 0);
  assert.equal((await M.StockOperationRequest.findById(late._id).lean()).status, "Pending");                                           // failed approval leaves it pending
});
await test("[FSR-STO-009] receipt: exactly one movement for a part or a consumable serial; unique reference, evidence, date and source are required", async () => {
  const pt = ok(await part("e1", { quantity: 1 })); const cs = ok(await cons("e1", { quantity: 2 }));
  const rc = (o = {}) => call("e1", "POST", "/store/receipts", { itemId: pt.itemId, quantity: 3, receiptReference: code("RCT"), sourceReference: "PO-1", evidenceDescription: "Delivery note 55", receiptDate: new Date().toISOString(), ...o });
  for (const bad of [{ quantity: 0 }, { quantity: 1.5 }, { quantity: -1 }, { receiptReference: "" }, { sourceReference: "" }, { evidenceDescription: "" }, { receiptDate: "" }, { receiptDate: "not a date" }, { itemId: undefined }]) assert.equal((await rc(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await call("e3", "POST", "/store/receipts", { itemId: pt.itemId, quantity: 1 })).status, 403);
  const ref = code("RCT"); const a = ok(await rc({ receiptReference: ref })); assert.equal(a.row.quantity, 4);
  assert.equal(await M.StockMovement.countDocuments({ item: pt.itemId, movementType: "receipt" }), 1);
  assert.equal((await rc({ receiptReference: ref.toLowerCase() })).body.code, "DUPLICATE_RECEIPT_REFERENCE"); assert.equal((await alloc(pt.allocationId)).quantity, 4); // unique, case-insensitively
  const b = ok(await call("e1", "POST", "/store/receipts", { serialNumber: cs.serialNumber, quantity: 5, receiptReference: code("RCT"), sourceReference: "PO-2", evidenceDescription: "Delivery note 56", receiptDate: new Date().toISOString() }));
  assert.equal(b.row.quantity, 7); assert.equal(await M.StockMovement.countDocuments({ item: cs.itemId, movementType: "receipt" }), 1);
  const owned = ok(await rc({ ownerId: "Audit Acme", receiptReference: code("RCT") }));                                                   // owner-specific balance
  assert.equal(owned.row.clientName, "Audit Acme"); assert.equal(owned.row.quantity, 3); assert.equal((await alloc(pt.allocationId)).quantity, 4);
  assert.equal((await call("e1", "POST", "/store/receipts", { itemId: pt.itemId, serialNumber: cs.serialNumber, quantity: 1, receiptReference: code("RCT"), sourceReference: "s", evidenceDescription: "ev ev", receiptDate: new Date().toISOString() })).status, 400); // mismatched id/serial
});

console.log("Supply and owed stock: 023, 025, 033");
await test("[FSR-STO-023] one borrow produces one supply, one obligation and one stock issue through the shared Supply workflow (Store has no separate deduction)", async () => {
  const p = ok(await part("e1", { quantity: 8, ownerId: "Audit Beta" }));
  const body = { goodsSupplied: "Test part", serialNumber: p.serialNumber, quantity: 3, supplyDate: new Date().toISOString().slice(0, 10), clientId: String(acme._id), takenFromClientId: String(beta._id), storeAllocationId: p.allocationId, transferNote: "Borrowed urgently" };
  assert.equal((await call("e1", "POST", "/supply", body)).status, 403);                    // only Admin / Super Admin may borrow across clients
  const r = ok(await call("sa1", "POST", "/supply", body)); await approve(r);
  assert.equal(await M.Supply.countDocuments({ "lines.serialNumber": p.serialNumber }), 1); // serial lives on the supply lines
  const ledger = await M.SupplyLedger.find({ serialNumber: p.serialNumber }).lean(); assert.equal(ledger.length, 1); assert.equal(ledger[0].qtyChange, -3); assert.equal(ledger[0].type, "borrowed_out");
  const mv = await M.StockMovement.find({ item: p.itemId, movementType: "supply_issue" }).lean(); assert.equal(mv.length, 1); assert.equal(mv[0].quantityChange, -3);
  assert.equal((await alloc(p.allocationId)).quantity, 5);
  assert.ok(r.approval && (r.approval._id || r.approval.id)); // a Supply borrow answers with its approval record
  const store404 = await call("sa1", "POST", "/store/borrow", {}); assert.equal(store404.status, 404);   // no independent Store borrow endpoint
});
await test("[FSR-STO-025][FSR-STO-024] settlement uses the shared repayment workflow: Admin/Super Admin only, same ledger as the Store owed view", async () => {
  const p = ok(await part("e1", { quantity: 6, ownerId: "Audit Beta" }));
  await approve(ok(await call("sa1", "POST", "/supply", { goodsSupplied: "Test part", serialNumber: p.serialNumber, quantity: 4, supplyDate: new Date().toISOString().slice(0, 10), clientId: String(acme._id), takenFromClientId: String(beta._id), storeAllocationId: p.allocationId, transferNote: "Borrow for repay test" })));
  const owedNow = async () => (await call("e1", "GET", `/store/owed?part=${p.serialNumber}`)).body.totalOwed;
  assert.equal(await owedNow(), 4);
  assert.equal((await call("e1", "POST", "/supply/owed/repay", { clientId: String(beta._id), serialNumber: p.serialNumber, quantity: 1 })).status, 403);
  assert.equal((await call("e1", "GET", "/supply/owed")).status, 200);
  // a repayment names its obligation and where the stock comes from: here, General Stock received for this same part
  ok(await call("e1", "POST", "/store/receipts", { itemId: p.itemId, quantity: 3, receiptReference: code("RCT"), sourceReference: "PO-1", evidenceDescription: "Delivery note 55", receiptDate: new Date().toISOString() }));
  const gen = await M.StockAllocation.findOne({ item: p.itemId, ownerType: "general" }).lean(); const ob = await M.Obligation.findOne({ sourceItem: p.itemId, status: "open" }).lean();
  await approve(ok(await call("admin", "POST", "/supply/owed/repay", { obligationId: String(ob._id), quantity: 1, sourceKind: "general_stock", sourceAllocationId: String(gen._id), note: "Returned one" }), 201));
  assert.equal(await owedNow(), 3); assert.equal((await call("admin", "GET", "/supply/owed")).body.filter((r) => r.serialNumber === p.serialNumber).reduce((s, r) => s + r.owed, 0), 3);
  const hist = (await call("e1", "GET", `/store/${p.itemId}/history`)).body.timeline;                 // repayments appear in the item history (027)
  assert.ok(hist.some((t) => t.type === "repayment" && t.quantity === 1 && t.actor && t.at));
});

console.log("Quarantine, assignment ownership, import merge, export content: 057, 063, 002/019, 017");
await test("[FSR-STO-063] a machine of another owner is rejected as such", async () => {
  const p = ok(await part("e1", { ownerId: "Audit Acme" }));
  const r = await call("e1", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, machineSerial: "BM-1" });
  assert.equal(r.status, 409); assert.equal(r.body.code, "MACHINE_OWNER_MISMATCH"); assert.match(r.body.message, /different owner/i);
  const reg = await part("e1", { ownerId: "Audit Acme", assignment: { machineSerial: "BM-1" } }); assert.equal(reg.body.code, "MACHINE_OWNER_MISMATCH");
});
await test("[FSR-STO-057] a part awaiting Super Admin classification takes part in no stock operation until resolved", async () => {
  const p = ok(await part("e1", { ownerId: "Audit Acme", quantity: 5 }));
  await M.StoreItem.collection.updateOne({ _id: new mongoose.Types.ObjectId(p.itemId) }, { $set: { classificationStatus: "pending_review" }, $unset: { classification: "" } });
  const dest = ok(await call("e1", "POST", `/store/${p.itemId}/allocations`, { ownerId: "Audit Beta" }));
  const blocked = [
    await call("e1", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, machineSerial: "AM-1" }),
    await call("e1", "POST", "/store/requests", { type: "transfer", sourceAllocationId: p.allocationId, destinationAllocationId: dest.allocationId, quantity: 1, reason: "quarantined" }),
    await call("e1", "POST", "/store/requests", { type: "adjustment", allocationId: p.allocationId, delta: 1, reason: "quarantined", evidenceDescription: "count" }),
    await call("e1", "POST", "/store/receipts", { itemId: p.itemId, quantity: 1, receiptReference: code("Q"), sourceReference: "s", evidenceDescription: "ev ev", receiptDate: new Date().toISOString() }),
    await call("sa1", "POST", "/supply", { goodsSupplied: "x", serialNumber: p.serialNumber, quantity: 1, supplyDate: new Date().toISOString().slice(0, 10), clientId: String(acme._id), storeAllocationId: p.allocationId }),
  ];
  blocked.forEach((r, i) => { assert.equal(r.status, i === 4 ? 422 /* Supply line error */ : 409, `operation ${i}: ${JSON.stringify(r.body)}`); assert.equal(r.body.code, "PART_QUARANTINED", `operation ${i}`); });
  assert.equal((await alloc(p.allocationId)).quantity, 5);
  const ex = await M.MigrationException.create({ kind: "classification", item: p.itemId, code: "CLASSIFICATION_UNCERTAIN", status: "open" });
  ok(await call("sa1", "POST", `/store/exceptions/${ex._id}/resolve`, { classification: "Main", evidence: "Catalogue page 41" }), 200);
  ok(await call("e1", "POST", "/store/receipts", { itemId: p.itemId, quantity: 1, receiptReference: code("Q"), sourceReference: "s", evidenceDescription: "ev ev", receiptDate: new Date().toISOString() }));   // active again
});
await test("[FSR-STO-002][FSR-STO-003][FSR-STO-019] import: the same stock code for different owners in one file is one item with separate allocations; same owner twice, or a different item under one code, is an error", async () => {
  await User.updateOne({ _id: U.e1._id }, { $addToSet: { permissions: "store:import" } });
  const sku = code("MULTI");
  const csv = ["Item Type,Serial,Stock Code,Description,Machine Type,Main or Spare,Owner,Opening Quantity",
    `Part,,${sku},Shared ribbon,Macsa ID,Main,Audit Acme,3`, `Part,,${sku},Shared ribbon,Macsa ID,Main,Audit Beta,4`, `Part,,${sku},Shared ribbon,Macsa ID,Main,Audit Acme,5`,
    `Part,,${sku},Different thing,Macsa ID,Main,,6`, `Consumable,,${sku},Shared ribbon,Macsa ID,,,6`].join("\n");
  const fd = new FormData(); fd.append("file", new Blob([csv]), "multi.csv");
  const pv = await (await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T.e1}` }, body: fd })).json();
  assert.deepEqual(pv.rows.map((r) => r.status), ["valid", "valid", "invalid", "invalid", "invalid"], JSON.stringify(pv.rows.map((r) => r.errors)));
  assert.equal(pv.rows[2].errors[0].code, "DUPLICATE_ALLOCATION_KEY"); assert.equal(pv.rows[3].errors[0].code, "DUPLICATE_STOCK_CODE_CONFLICT"); assert.equal(pv.rows[4].errors[0].code, "DUPLICATE_STOCK_CODE_CONFLICT");
  ok(await call("e1", "POST", `/store/import/${pv.batchId}/confirm`, { rowNumbers: [2, 3], acknowledgeRegistrationOnly: true }), 200);
  const items = await M.StoreItem.find({ stockCode: sku }).lean(); assert.equal(items.length, 1);
  const allocs = await M.StockAllocation.find({ item: items[0]._id }).lean(); assert.deepEqual(allocs.map((a) => a.quantity).sort(), [3, 4]);
  assert.equal(await M.StockMovement.countDocuments({ item: items[0]._id, movementType: "opening" }), 2);
  const again = new FormData(); again.append("file", new Blob([csv]), "multi.csv");
  const pv2 = await (await fetch(`${h.BASE}/store/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${T.e1}` }, body: again })).json();
  assert.ok(pv2.rows.every((r) => r.status === "invalid" && r.errors[0].code === "DUPLICATE_STOCK_CODE"));       // an existing item is never changed by an import (020)
});
await test("[FSR-STO-017] the CSV export carries item type, serial, Main/Spare and assigned machine, and matches the filter", async () => {
  const p = ok(await part("e1", { ownerId: "Audit Acme", quantity: 3, classification: "Spare", assignment: { machineSerial: "AM-1" } }));
  const csv = await call("admin", "GET", `/store/export?q=${p.serialNumber}`, undefined, { raw: true });
  const lines = csv.text.replace(/^\ufeff/, "").trim().split(/\r?\n/); assert.equal(lines.length, 2);
  assert.match(lines[0], /Item Type,Serial,Stock Code,Description,Machine Type,Main or Spare,Manufacturer Part Number,Owner,Assigned Machine/);
  assert.match(lines[1], new RegExp(`^Part,${p.serialNumber},.*,Spare,.*,Audit Acme,AM-1,`));
  const cc = await call("admin", "GET", "/store/export?itemType=Consumable", undefined, { raw: true }); const n1 = cc.text.trim().split(/\r?\n/).length - 1;
  assert.equal(n1, (await call("e1", "GET", "/store/list?itemType=Consumable")).body.total);
  const log = await M.AuditLog.findOne({ action: "store_exported", "details.filters.itemType": "Consumable" }).lean(); assert.ok(log && log.details.rowCount === n1 && log.actor);
});

await finish();

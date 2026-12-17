// NFSR-STO-001 scenario acceptance: after assignment, release, move and an approved adjustment,
// done through the REAL routes, the reconciliation report finds no discrepancy; a deliberate
// corruption is then found. Written in CP012, NOT YET RUN.
//   $env:MONGO_TEST_URI="mongodb://127.0.0.1:27018/x_test?replicaSet=zutradTest&directConnection=true"
//   node tests/nfsr-sto-reconciliation.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_nfsr_sto_recon_test", port: 5174 });
const { call, test, finish, User, U, mongoose } = h;
const M = {};
for (const n of ["StockAllocation", "StockMovement", "PartAssignment", "Client"]) M[n] = (await import(`../models/${n}.js`)).default;
const { reconcileStock } = await import("../services/reconciliation.js");
await User.updateMany({ _id: { $in: [U.admin._id, U.e1._id] } }, { $set: { permissions: ["store", "supply"] } });
await M.Client.create({ companyName: "Acme Ltd", machines: [
  { serialNumber: "MX-1", machine: "Macsa ID", usageStatus: "main" }, { serialNumber: "MX-2", machine: "Macsa ID", usageStatus: "spare" }] });

const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const clean = async (label) => {
  const r = await reconcileStock();
  assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.discrepancies.slice(0, 3))}`);
  return r;
};
let p; // the part under test
const qty = async () => M.StockAllocation.findById(p.allocationId).lean();

await test("[NFSR-STO-001] empty database reconciles", async () => { await clean("empty"); });
await test("[NFSR-STO-001] create (with an assignment), assign more, release, move, approved adjustment: every step reconciles", async () => {
  p = ok(await call("e1", "POST", "/store", { itemType: "Part", stockCode: "RC-1", description: "recon part", machine: "Macsa ID", classification: "Main", quantity: 10, ownerId: "Acme Ltd", assignment: { machineSerial: "MX-1", quantity: 3 } }), 201);
  const r1 = await clean("after create+assignment"); assert.ok(r1.checkedAllocations >= 1);
  ok(await call("e1", "POST", `/store/${p.itemId}/assignments`, { allocationId: p.allocationId, machineSerial: "MX-2", quantity: 2 }), 201);
  await clean("after second assignment");
  const asg = await M.PartAssignment.findOne({ item: p.itemId, quantity: { $gt: 0 } }).sort({ createdAt: 1 }).lean();
  ok(await call("e1", "POST", `/store/assignments/${asg._id}/release`, { quantity: 1, reason: "Returned from site" }));
  await clean("after release");
  ok(await call("e1", "POST", `/store/assignments/${asg._id}/move`, { toMachineSerial: "MX-2", quantity: 1, reason: "Moved to the spare machine" }));
  await clean("after move");
  const req = ok(await call("e1", "POST", "/store/requests", { type: "adjustment", allocationId: String(p.allocationId), delta: 3, reason: "count correction", evidenceDescription: "counted on shelf" }), 201);
  ok(await call("admin", "PATCH", `/store/requests/${req._id}/approve`, {}));
  await clean("after approved adjustment");
  const a = await qty();
  assert.equal(a.quantity + a.assignedQuantity, 13, "10 opening + 3 adjustment, whatever the split between available and assigned");
});
await test("[NFSR-STO-001] a deliberately corrupted balance and a corrupted assignment are both reported", async () => {
  const before = await qty();
  await M.StockAllocation.collection.updateOne({ _id: before._id }, { $set: { quantity: before.quantity + 5 } }); // bypasses every service
  const r = await reconcileStock();
  assert.equal(r.ok, false); assert.ok(r.discrepancies.some((d) => String(d.allocation) === String(before._id)), "the tampered allocation is named");
  await M.StockAllocation.collection.updateOne({ _id: before._id }, { $set: { quantity: before.quantity } });
  await clean("after restoring the balance");
  const asg = await M.PartAssignment.findOne({ item: p.itemId, quantity: { $gt: 0 } }).lean();
  await M.PartAssignment.collection.updateOne({ _id: asg._id }, { $set: { quantity: asg.quantity + 4 } });
  const r2 = await reconcileStock();
  assert.equal(r2.ok, false, "assigned units that no longer match the allocation must be reported");
  await M.PartAssignment.collection.updateOne({ _id: asg._id }, { $set: { quantity: asg.quantity } });
  await clean("after restoring the assignment");
});

await finish();

// NFSR-SUP-009 (guarded decrement) and NFSR-SUP-001 (reconciliation after each transaction).
// Needs a MongoDB replica set. Run with a MongoDB replica set:
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/supply-guarded-decrement.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";
import { seedStock, setAllocationQty, allocationQty } from "./helpers/seedStock.mjs";

const h = await startHarness({
  dbName: "zutrad_supply_race_test", port: 5122,
  users: { sa1: "superadmin", sa2: "superadmin", sa3: "superadmin" },
});
const { T, BASE, call, dayKey, test, arm } = h;
const load = async (n) => (await import(`../models/${n}.js`)).default;
const [StoreItem, Client, StockMovement, SupplyApproval, StockAllocation] =
  await Promise.all(["StoreItem", "Client", "StockMovement", "SupplyApproval", "StockAllocation"].map(load));
const { checkSupplyIntegrity } = await import("../utils/supplyIntegrity.js");

const B = await Client.create({ companyName: "Beta" });
await seedStock({ serialNumber: "SVM-0001", description: "last three", quantity: 3 });
await seedStock({ serialNumber: "SVM-0002", description: "rollback item", quantity: 10 });

const allocOf = async (serialNumber) => { const item = await StoreItem.findOne({ serialNumber }); return String((await StockAllocation.findOne({ item: item._id, ownerKey: "general" }))._id); };
const submit = async (serialNumber, quantity) => {
  const storeAllocationId = await allocOf(serialNumber);
  const fd = new FormData();
  Object.entries({ clientId: String(B._id), supplyDate: dayKey(0), lines: JSON.stringify([{ itemType: "part", serialNumber, quantity, sourceKind: "general_stock", storeAllocationId }]) }).forEach(([k, v]) => fd.append(k, v));
  const r = await fetch(`${BASE}/supply`, { method: "POST", headers: { Authorization: `Bearer ${T.sa1}` }, body: fd });
  const body = await r.json();
  assert.equal(r.status, 201, JSON.stringify(body));
  return body.approval._id;
};
const approve = (who, id) => call(who, "POST", `/supply/approvals/${id}/approve`, {});
const qty = (serialNumber) => allocationQty(serialNumber);
const outs = async (serial) => { const item = await StoreItem.findOne({ serialNumber: serial }); return StockMovement.countDocuments({ item: item._id, movementType: { $ne: "opening" }, quantityChange: { $lt: 0 } }); };

console.log("NFSR-SUP-009: two entries race for the last units");
await test("009: two approvals for the same last 3 units -> exactly one succeeds, stock never negative", async () => {
  const [a1, a2] = [await submit("SVM-0001", 3), await submit("SVM-0001", 3)];
  const [r1, r2] = await Promise.all([approve("sa2", a1), approve("sa3", a2)]);
  const codes = [r1.status, r2.status].sort();
  assert.deepEqual(codes, [200, 409], `statuses ${r1.status}/${r2.status}: ${JSON.stringify([r1.body, r2.body])}`);
  const loser = [r1, r2].find((r) => r.status === 409);
  assert.match(String(loser.body.code), /INSUFFICIENT_STOCK|WRITE_CONFLICT|TRANSACTION/);
  assert.equal(await qty("SVM-0001"), 0);
  assert.equal(await outs("SVM-0001"), 1, "exactly one stock-out movement");
  assert.equal(await StockAllocation.countDocuments({ quantity: { $lt: 0 } }), 0);
  assert.equal(await SupplyApproval.countDocuments({ status: "approved" }), 1);
});
await test("009: repeating the race 10 times never oversells", async () => {
  for (let i = 0; i < 10; i++) {
    await setAllocationQty("SVM-0002", 4);
    const ids = [await submit("SVM-0002", 3), await submit("SVM-0002", 3)];
    const res = await Promise.all([approve("sa2", ids[0]), approve("sa3", ids[1])]);
    assert.equal(res.filter((r) => r.status === 200).length, 1, `round ${i}: ${res.map((r) => r.status)}`);
    await setAllocationQty("SVM-0002", 10);
  }
});

console.log("NFSR-SUP-001: reconciliation rolls back an inconsistent posting");
await test("001: a failure at the reconcile step leaves no stock change, no movement and a still-pending request", async () => {
  const before = [await qty("SVM-0002"), await outs("SVM-0002")];
  const id = await submit("SVM-0002", 1);
  await arm("reconcile", 1);
  const r = await approve("sa2", id);
  assert.ok(r.status >= 400, `expected failure, got ${r.status}`);
  assert.deepEqual([await qty("SVM-0002"), await outs("SVM-0002")], before, "nothing half-saved");
  assert.equal((await SupplyApproval.findById(id)).status, "pending");
  const again = await approve("sa2", id); // fault consumed: the same request now posts
  assert.equal(again.status, 200, JSON.stringify(again.body));
});
await test("001: global integrity scan is clean after the run", async () => {
  assert.deepEqual(await checkSupplyIntegrity(), []);
});
await h.finish();

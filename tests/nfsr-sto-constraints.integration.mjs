// NFSR-STO-002 DB acceptance: direct invalid writes fail. NOT YET RUN (CP003 session had no mongod).
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/nfsr-sto-constraints.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_nfsr_sto_constraints_test", port: 5172 });
const { test, finish, mongoose } = h;
const { applyDbConstraints } = await import("../utils/dbConstraints.js");
const { reconcileStock } = await import("../services/reconciliation.js");
const db = mongoose.connection.db;
await applyDbConstraints(db);
const oid = () => new mongoose.Types.ObjectId();
const bad = (p) => assert.rejects(p, (e) => e.code === 121, "expected document validation failure (code 121)");

await test("[NFSR-STO-002] direct invalid balance writes fail", async () => {
  const al = db.collection("stockallocations");
  const base = { item: oid(), ownerType: "general", ownerId: null, ownerKey: "general", quantity: 1, assignedQuantity: 0 };
  await bad(al.insertOne({ ...base, quantity: -1 }));
  await bad(al.insertOne({ ...base, quantity: 1.5 }));
  await bad(al.insertOne({ ...base, quantity: "5" }));
  await bad(al.insertOne({ ...base, assignedQuantity: -2 }));
  const ok = await al.insertOne(base);
  await bad(al.updateOne({ _id: ok.insertedId }, { $set: { quantity: -3 } }));
  await bad(db.collection("partassignments").insertOne({ quantity: -1 }));
  await bad(db.collection("stockmovements").insertOne({ quantityChange: 1, balanceBefore: -1, balanceAfter: 0 }));
});
await test("[NFSR-STO-002] duplicate identifiers fail at the database", async () => {
  const al = db.collection("stockallocations"); const item = oid();
  const d = { item, ownerType: "general", ownerId: null, ownerKey: "general", quantity: 0, assignedQuantity: 0 };
  await al.insertOne(d);
  await assert.rejects(al.insertOne({ ...d, _id: oid() }), (e) => e.code === 11000);
});
await test("[NFSR-STO-001] reconciliation sees a tampered balance", async () => {
  const r = await reconcileStock({ includeSupply: false });
  assert.equal(typeof r.ok, "boolean");
  const al = db.collection("stockallocations");
  const { insertedId } = await al.insertOne({ item: oid(), ownerType: "general", ownerId: null, ownerKey: "general", quantity: 4, assignedQuantity: 0 });
  const r2 = await reconcileStock({ includeSupply: false });
  assert.ok(r2.discrepancies.some((x) => x.allocation === String(insertedId) && x.code === "NO_MOVEMENTS"));
});
await finish();

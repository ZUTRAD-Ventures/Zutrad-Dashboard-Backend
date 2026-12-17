// NFSR-STO-006 DB/HTTP acceptance: explicit outcome + 2 s p95 + error injection. NOT YET RUN (CP005 session had no mongod).
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/nfsr-sto-feedback.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_nfsr_sto_feedback_test", port: 5173 });
const { call, test, finish, User, U, mongoose, arm, p95 } = h;
const M = {};
for (const n of ["StockAllocation", "StockMovement", "StockOperationRequest"]) M[n] = (await import(`../models/${n}.js`)).default;
await User.updateMany({ _id: { $in: [U.admin._id, U.e1._id, U.e2._id] } }, { $set: { permissions: ["store", "supply"] } });

let n = 0;
const part = async (qty = 10) => {
  const r = await call("admin", "POST", "/store", { itemType: "Part", stockCode: `FB-${++n}`, description: "feedback part", machine: "Macsa ID", quantity: qty, classification: "Main" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return M.StockAllocation.findOne({ item: r.body.itemId }).lean();
};
const request = (alloc, delta) => call("e1", "POST", "/store/requests", { type: "adjustment", allocationId: String(alloc._id), delta, reason: "count correction", evidenceDescription: "counted on shelf" });
const qty = async (alloc) => (await M.StockAllocation.findById(alloc._id).lean()).quantity;
const timed = async (fn) => { const t = Date.now(); const r = await fn(); return [r, Date.now() - t]; };

await test("[NFSR-STO-006] a new request is 'pending_review' and moves no stock", async () => {
  const a = await part();
  const r = await request(a, 3);
  assert.equal(r.status, 201); assert.equal(r.body.outcome, "pending_review"); assert.equal(r.body.committed, false); assert.equal(r.body.status, "Pending");
  assert.equal(await qty(a), 10);
});
await test("[NFSR-STO-006] approval is 'committed' only after the balance and movement are saved", async () => {
  const a = await part(); const req = (await request(a, 3)).body;
  const r = await call("admin", "PATCH", `/store/requests/${req._id}/approve`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.outcome, "committed"); assert.equal(r.body.committed, true);
  assert.equal(await qty(a), 13);
  assert.equal(await M.StockMovement.countDocuments({ allocation: a._id, movementType: "adjustment" }), 1);
});
await test("[NFSR-STO-006] rejection is 'rejected' and changes nothing", async () => {
  const a = await part(); const req = (await request(a, -2)).body;
  const r = await call("admin", "PATCH", `/store/requests/${req._id}/reject`, { reason: "not supported by evidence" });
  assert.equal(r.status, 200); assert.equal(r.body.outcome, "rejected"); assert.equal(r.body.committed, false);
  assert.equal(await qty(a), 10);
});
await test("[NFSR-STO-006] an injected failure during approval is 'failed': not committed, request still pending", async () => {
  const a = await part(); const req = (await request(a, 4)).body;
  await arm("stock-request-approve");
  const r = await call("admin", "PATCH", `/store/requests/${req._id}/approve`, {});
  assert.ok(r.status >= 400, `expected an error, got ${r.status}`);
  assert.equal(r.body.outcome, "failed"); assert.equal(r.body.committed, false);
  assert.equal(await qty(a), 10, "balance must be untouched");
  assert.equal((await M.StockOperationRequest.findById(req._id).lean()).status, "Pending");
  assert.equal(await M.StockMovement.countDocuments({ allocation: a._id, movementType: "adjustment" }), 0);
});
await test("[NFSR-STO-006] validation errors are 'failed' with a message", async () => {
  const a = await part();
  const r = await call("e1", "POST", "/store/requests", { type: "adjustment", allocationId: String(a._id), delta: 0, reason: "x" });
  assert.ok(r.status >= 400); assert.ok(r.body.message);
});
await test("[NFSR-STO-006] p95 of request and decision responses is within 2000 ms (30 each)", async () => {
  const reqTimes = [], decTimes = [];
  for (let i = 0; i < 30; i++) {
    const a = await part();
    const [req, t1] = await timed(() => request(a, 1)); reqTimes.push(t1);
    const [, t2] = await timed(() => call("admin", "PATCH", `/store/requests/${req.body._id}/approve`, {})); decTimes.push(t2);
  }
  console.log(`    request p95 ${p95(reqTimes)} ms, decision p95 ${p95(decTimes)} ms`);
  assert.ok(p95(reqTimes) <= 2000, `request p95 ${p95(reqTimes)}`);
  assert.ok(p95(decTimes) <= 2000, `decision p95 ${p95(decTimes)}`);
});
await finish();

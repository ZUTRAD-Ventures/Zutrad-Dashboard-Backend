// NFSR-SUP-001: per-transaction reconciliation. Pure checks run with injected data
// (no MongoDB needed). The database layer + rollback is covered by
// tests/supply-reconcile.integration.mjs, which needs a replica set (NOT RUN in the sandbox).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { reconcileScope, assertReconciled, reconcileEnabled } from "../services/supply/reconcile.js";

const A = "a1", L1 = "l1", S = "s1", OB = "ob1", AP = "ap1", PA = "pa1";
const alloc = (o = {}) => ({ _id: A, quantity: 7, assignedQuantity: 0, ...o });
const out = (o = {}) => ({ _id: "m1", allocation: A, balanceScope: "available", balanceBefore: 10, delta: -3, balanceAfter: 7, seq: 1, kind: "supply_out", supply: S, supplyLine: L1, ...o });
const line = (o = {}) => ({ _id: L1, status: "posted", serialNumber: "SN1", storeAllocation: A, ...o });
const supply = (o = {}) => ({ _id: S, refNo: "SUP-1", status: "posted", approval: AP, lines: [line()], ...o });
const good = (o = {}) => ({ allocations: [alloc()], movements: [out()], supplies: [supply()], lineMoves: { [`${L1}|supply_out`]: 1 }, ...o });
const has = (problems, re) => assert.ok(problems.some((p) => re.test(p)), `expected /${re}/ in ${JSON.stringify(problems)}`);

test("a consistent supply posting reconciles with zero discrepancies", () => {
  assert.deepEqual(reconcileScope(good()), []);
});
test("empty scope is fine", () => assert.deepEqual(reconcileScope({}), []));

test("allocation balance checks", () => {
  has(reconcileScope(good({ allocations: [alloc({ quantity: -1 })] })), /available balance is invalid/);
  has(reconcileScope(good({ allocations: [alloc({ assignedQuantity: 2 })] })), /assigned balance 2 differs/);
  has(reconcileScope(good({ assignments: [{ _id: PA, allocation: A, quantity: 4 }] })), /assigned balance 0 differs.*\(4\)/);
  has(reconcileScope(good({ assignments: [{ _id: PA, allocation: "zzz", quantity: 1 }] })), /allocation that was not found/);
});

test("movement must end on the live balance and chain", () => {
  has(reconcileScope(good({ allocations: [alloc({ quantity: 8 })] })), /recorded balance 7 but the live available balance is 8/);
  has(reconcileScope(good({ movements: [out({ balanceAfter: 6 })] })), /is not 6/);
  const two = [out(), out({ _id: "m2", seq: 2, balanceBefore: 9, delta: -2, balanceAfter: 7, supplyLine: "l2" })];
  has(reconcileScope(good({ movements: two })), /balance chain is broken/);
  const ok = [out(), out({ _id: "m2", seq: 2, balanceBefore: 7, delta: -2, balanceAfter: 5, supplyLine: "l2" })];
  assert.deepEqual(reconcileScope(good({ allocations: [alloc({ quantity: 5 })], movements: ok, supplies: [] })), []);
  has(reconcileScope(good({ allocations: [] })), /balance it changed was not found/);
});

test("machine (assigned) movements are checked against the assignment and the allocation register", () => {
  const al = alloc({ quantity: 10, assignedQuantity: 4 });
  const as = { _id: PA, allocation: A, quantity: 4 };
  const mv = out({ balanceScope: "assigned", assignment: PA, balanceBefore: 6, delta: -2, balanceAfter: 4 });
  assert.deepEqual(reconcileScope({ allocations: [al], assignments: [as], movements: [mv], supplies: [supply()], lineMoves: { [`${L1}|supply_out`]: 1 } }), []);
  has(reconcileScope({ allocations: [al], assignments: [{ ...as, quantity: 5 }], movements: [mv] }), /live assigned balance is 5/);
  has(reconcileScope({ allocations: [al], assignments: [{ ...as, quantity: -1 }], movements: [] }), /invalid quantity/);
});

test("obligation balances must equal minus the ledger sum", () => {
  const ob = { _id: OB, refNo: "OB-1", quantity: 5, outstanding: 3, status: "open", sourceAllocation: A };
  assert.deepEqual(reconcileScope({ obligations: [ob], ledgerSums: { [OB]: -3 } }), []);
  has(reconcileScope({ obligations: [ob], ledgerSums: { [OB]: -5 } }), /outstanding 3 but the ledger says 5/);
  has(reconcileScope({ obligations: [{ ...ob, outstanding: 6 }], ledgerSums: { [OB]: -6 } }), /outside 0\.\.5/);
  has(reconcileScope({ obligations: [{ ...ob, status: "settled" }], ledgerSums: { [OB]: -3 } }), /settled with 3 outstanding/);
  has(reconcileScope({ obligations: [{ ...ob, outstanding: 0 }], ledgerSums: { [OB]: 0 } }), /open with nothing outstanding/);
  has(reconcileScope({ obligations: [{ ...ob, sourceAllocation: null }], ledgerSums: { [OB]: -3 } }), /missing source allocation/);
  // fully repaid and a reversed borrow are both consistent
  assert.deepEqual(reconcileScope({ obligations: [{ ...ob, outstanding: 0, status: "settled" }], ledgerSums: { [OB]: 0 } }), []);
  assert.deepEqual(reconcileScope({ obligations: [{ ...ob, outstanding: 0, status: "reversed" }], ledgerSums: { [OB]: 0 } }), []);
});

test("supply line state must agree with stock movements and obligations", () => {
  has(reconcileScope(good({ lineMoves: {} })), /has 0 stock-out movements \(expected 1\)/);
  has(reconcileScope(good({ lineMoves: { [`${L1}|supply_out`]: 2 } })), /has 2 stock-out movements/);
  has(reconcileScope(good({ supplies: [supply({ lines: [line({ status: "pending" })], status: "pending_approval" })] })), /pending but has stock-out/);
  has(reconcileScope(good({ supplies: [supply({ lines: [line({ storeAllocation: null })] })] })), /has no allocation/);
  has(reconcileScope(good({ supplies: [supply({ lines: [line({ takenFrom: "c2" })] })] })), /no owed record/);
  assert.deepEqual(reconcileScope(good({ supplies: [supply({ lines: [line({ takenFrom: "c2", obligation: OB })] })] })), []);
  has(reconcileScope(good({ supplies: [supply({ status: "posted", lines: [line({ status: "pending" })] })] })), /posted but has a pending line/);
  has(reconcileScope(good({ supplies: [supply({ status: "reversed", lines: [line()] })] })), /reversed but not every line is/);
});

test("a reversal with stock returned is consistent; an unexpected return is not", () => {
  const rev = supply({ status: "reversed", lines: [line({ status: "reversed" })] });
  const lm = { [`${L1}|supply_out`]: 1, [`${L1}|supply_reversal_in`]: 1 };
  const back = out({ _id: "m9", seq: 9, kind: "supply_reversal_in", balanceBefore: 7, delta: 3, balanceAfter: 10 });
  assert.deepEqual(reconcileScope({ allocations: [alloc({ quantity: 10 })], movements: [back], supplies: [rev], lineMoves: lm }), []);
  // reversed without restocking (restoreStock=false) is allowed
  assert.deepEqual(reconcileScope({ supplies: [rev], lineMoves: { [`${L1}|supply_out`]: 1 } }), []);
  has(reconcileScope({ supplies: [supply({ lines: [line()] })], lineMoves: { [`${L1}|supply_out`]: 1, [`${L1}|supply_reversal_in`]: 1 } }), /unexpected stock-return/);
});

test("legacy supplies without an approval are not expected to have movements", () => {
  assert.deepEqual(reconcileScope({ supplies: [supply({ approval: null })] }), []);
});

test("assertReconciled is a no-op when switched off or when there is no approval", async () => {
  assert.equal(reconcileEnabled(), true);
  assert.deepEqual(await assertReconciled({}, {}), []);
  process.env.SUPPLY_RECONCILE = "off";
  try { assert.equal(reconcileEnabled(), false); assert.deepEqual(await assertReconciled({}, { approvalId: "x" }), []); }
  finally { delete process.env.SUPPLY_RECONCILE; }
});

test("wiring (source): every approve path reconciles before commit; indexes exist", () => {
  const life = fs.readFileSync(new URL("../services/supply/lifecycle.js", import.meta.url), "utf8");
  const approveAt = life.indexOf("await handler.approve(ctx, claimed)");
  const reconAt = life.indexOf("await assertReconciled(ctx, { approvalId: approval._id })");
  const auditAt = life.indexOf("`supply.${approval.kind}.${decision}`");
  assert.ok(approveAt > 0 && reconAt > approveAt && reconAt < auditAt, "decideRequest must reconcile right after approve, before the audit row and commit");
  const bulk = fs.readFileSync(new URL("../services/supply/handlers/bulkReversal.js", import.meta.url), "utf8");
  assert.ok(bulk.indexOf("supplyReversalHandler.approve") < bulk.indexOf("assertReconciled(ctx,{approvalId:batch._id,supplyId:item.supplyId})"));
  assert.match(fs.readFileSync(new URL("../models/StockMovement.js", import.meta.url), "utf8"), /index\(\{ approval: 1 \}\)/);
  assert.match(fs.readFileSync(new URL("../models/SupplyLedger.js", import.meta.url), "utf8"), /index\(\{ approval: 1 \}\)/);
});

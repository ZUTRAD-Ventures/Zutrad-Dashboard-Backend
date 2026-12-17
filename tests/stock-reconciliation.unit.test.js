// NFSR-STO-001 pure-rule tests (no database): node --test tests/stock-reconciliation.unit.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { reconcileAllocations } from "../utils/stockReconciliation.js";

const A = (o = {}) => ({ _id: "a1", item: "i1", ownerType: "general", ownerId: null, quantity: 10, assignedQuantity: 0, ...o });
const run = (o = {}) => reconcileAllocations({ allocations: [A(o.alloc)], movementTotals: new Map([["a1", o.mv ?? { sum: 10, count: 1, chainBreaks: 0 }]]), assignmentTotals: new Map(o.asg ? [["a1", o.asg]] : []), itemIds: new Set(["i1"]), clientIds: new Set(["c1"]) });
const codes = (r) => r.map((x) => x.code);

test("consistent allocation has zero discrepancies", () => assert.deepEqual(run(), []));
test("opening 10, assign 4 (available 6, assigned 4), release 1, move: reconciles", () => {
  assert.deepEqual(run({ alloc: { quantity: 7, assignedQuantity: 3 }, mv: { sum: 7, count: 3, chainBreaks: 0 }, asg: 3 }), []);
});
test("balance differing from opening + movements is detected", () => assert.deepEqual(codes(run({ alloc: { quantity: 9 } })), ["BALANCE_MISMATCH"]));
test("broken balance chain is detected", () => assert.ok(codes(run({ mv: { sum: 10, count: 2, chainBreaks: 1 } })).includes("CHAIN_BREAK")));
test("assigned quantity must equal the machine assignment total", () => {
  assert.deepEqual(codes(run({ alloc: { assignedQuantity: 2 }, asg: 3 })), ["ASSIGNED_MISMATCH"]);
  assert.deepEqual(codes(run({ alloc: { assignedQuantity: 0 }, asg: 3 })), ["ASSIGNED_MISMATCH"]);
});
test("negative / fractional balances are invalid", () => {
  assert.ok(codes(run({ alloc: { quantity: -1 }, mv: { sum: -1, count: 1, chainBreaks: 0 } })).includes("INVALID_BALANCE"));
  assert.ok(codes(run({ alloc: { quantity: 1.5 }, mv: { sum: 1.5, count: 1, chainBreaks: 0 } })).includes("INVALID_BALANCE"));
});
test("stock without any movement is detected; empty allocation without movements is fine", () => {
  assert.deepEqual(codes(reconcileAllocations({ allocations: [A()] })), ["NO_MOVEMENTS", "NO_MOVEMENTS"].slice(0, 1));
  assert.deepEqual(reconcileAllocations({ allocations: [A({ quantity: 0 })] }), []);
});
test("orphans are detected", () => {
  const r = reconcileAllocations({ allocations: [A({ ownerType: "client", ownerId: "zz" })], movementTotals: new Map([["a1", { sum: 10, count: 1, chainBreaks: 0 }]]), itemIds: new Set(), clientIds: new Set(["c1"]), orphanMovementAllocations: ["gone"], orphanAssignmentAllocations: ["gone2"] });
  assert.deepEqual(codes(r).sort(), ["ORPHAN_ASSIGNMENT", "ORPHAN_ITEM", "ORPHAN_MOVEMENT", "ORPHAN_OWNER"]);
});

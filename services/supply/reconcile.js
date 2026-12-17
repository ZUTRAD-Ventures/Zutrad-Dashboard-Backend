// NFSR-SUP-001: cross-module consistency, checked INSIDE the posting transaction.
//
// After a supply / repayment / reversal / write-off has written everything it
// needs to write, and before the transaction commits, we re-read only the records
// that transaction touched and check they agree with each other:
//   allocation balances  <->  machine assignments  <->  stock movements
//   supply line state    <->  stock movements      <->  owed obligations (ledger)
// Any discrepancy throws 409 RECONCILIATION_FAILED, which aborts the transaction,
// so inconsistent data is never committed (acceptance: 0 discrepancies after each txn).
//
// Two layers:
//   reconcileScope(data)      pure, no database; unit-tested with injected data
//   assertReconciled(ctx, o)  loads the touched scope inside ctx.session, then calls the pure layer
// The full-database scan stays in utils/supplyIntegrity.js (run after deploys/migrations).
import StockMovement from "../../models/StockMovement.js";
import StockAllocation from "../../models/StockAllocation.js";
import PartAssignment from "../../models/PartAssignment.js";
import Obligation from "../../models/Obligation.js";
import SupplyLedger from "../../models/SupplyLedger.js";
import Supply from "../../models/Supply.js";
import { fail } from "../../utils/supplyRules.js";
import { inSession } from "./context.js";

const id = (v) => String(v ?? "");
// unique by string value but keeps the original ObjectId values (needed for Mongo $in / $match)
const uniq = (list) => [...new Map(list.filter(Boolean).map((v) => [id(v), v])).values()];
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

// data = {
//   allocations, assignments (ALL assignments of those allocations), movements (this txn's),
//   obligations, ledgerSums: {obligationId: sum(qtyChange) over ALL its ledger rows},
//   supplies, lineMoves: {"<lineId>|<kind>": count} for the lines of those supplies
// }
export function reconcileScope({ allocations = [], assignments = [], movements = [], obligations = [], ledgerSums = {}, supplies = [], lineMoves = {} } = {}) {
  const problems = [];
  const allocById = new Map(allocations.map((a) => [id(a._id), a]));
  const assignById = new Map(assignments.map((a) => [id(a._id), a]));

  // 1. allocation balances and the machine-assignment register
  const assignedTotals = new Map();
  for (const a of assignments) {
    if (!isCount(a.quantity)) problems.push(`Machine assignment ${a._id} has an invalid quantity (${a.quantity}).`);
    assignedTotals.set(id(a.allocation), (assignedTotals.get(id(a.allocation)) ?? 0) + (a.quantity ?? 0));
    if (!allocById.has(id(a.allocation))) problems.push(`Machine assignment ${a._id} points at an allocation that was not found.`);
  }
  for (const al of allocations) {
    if (!isCount(al.quantity)) problems.push(`Allocation ${al._id}: available balance is invalid (${al.quantity}).`);
    if (!isCount(al.assignedQuantity)) problems.push(`Allocation ${al._id}: assigned balance is invalid (${al.assignedQuantity}).`);
    const total = assignedTotals.get(id(al._id)) ?? 0;
    if (al.assignedQuantity !== total) problems.push(`Allocation ${al._id}: assigned balance ${al.assignedQuantity} differs from the machine assignments (${total}).`);
  }

  // 2. stock movements written by this transaction must chain and end on the live balance
  const chains = new Map();
  for (const m of movements) {
    const scope = m.balanceScope === "assigned" ? `assigned:${id(m.assignment ?? m.machineAssignment)}` : `available:${id(m.allocation)}`;
    if (!chains.has(scope)) chains.set(scope, []);
    chains.get(scope).push(m);
  }
  for (const [scope, list] of chains) {
    list.sort((x, y) => x.seq - y.seq);
    for (const m of list) {
      if (m.balanceBefore + m.delta !== m.balanceAfter || (m.quantityChange !== undefined && m.quantityChange !== m.delta)) problems.push(`Movement ${m._id}: balance before ${m.balanceBefore} plus change ${m.delta} is not ${m.balanceAfter}.`);
    }
    for (let i = 1; i < list.length; i++) {
      if (list[i].balanceBefore !== list[i - 1].balanceAfter) problems.push(`Movements ${list[i - 1]._id} and ${list[i]._id}: balance chain is broken (${list[i - 1].balanceAfter} then ${list[i].balanceBefore}).`);
    }
    const last = list[list.length - 1];
    const live = scope.startsWith("assigned:") ? assignById.get(id(last.assignment ?? last.machineAssignment))?.quantity : allocById.get(id(last.allocation))?.quantity;
    if (live === undefined) problems.push(`Movement ${last._id}: the ${scope.split(":")[0]} balance it changed was not found.`);
    else if (last.balanceAfter !== live) problems.push(`Movement ${last._id}: recorded balance ${last.balanceAfter} but the live ${scope.split(":")[0]} balance is ${live}.`);
  }

  // 3. obligations: outstanding is always minus the sum of its ledger rows
  for (const ob of obligations) {
    const ref = ob.refNo ?? ob._id;
    const expected = -(ledgerSums[id(ob._id)] ?? 0);
    if (ob.outstanding !== expected) problems.push(`Obligation ${ref}: outstanding ${ob.outstanding} but the ledger says ${expected}.`);
    if (!isCount(ob.outstanding) || ob.outstanding > ob.quantity) problems.push(`Obligation ${ref}: outstanding ${ob.outstanding} is outside 0..${ob.quantity}.`);
    if (ob.status === "settled" && ob.outstanding !== 0) problems.push(`Obligation ${ref} is settled with ${ob.outstanding} outstanding.`);
    if (ob.status === "open" && ob.outstanding === 0) problems.push(`Obligation ${ref} is open with nothing outstanding.`);
    if (!ob.sourceAllocation) problems.push(`Obligation ${ref}: missing source allocation.`);
  }

  // 4. supply entry state <-> movements <-> obligations
  for (const s of supplies) {
    const ref = s.refNo ?? s._id;
    const states = new Set((s.lines ?? []).map((l) => l.status));
    if (s.status === "pending_approval" && [...states].some((x) => x !== "pending")) problems.push(`Supply ${ref} is pending but has a line that is ${[...states].join("/")}.`);
    if (s.status === "posted" && states.has("pending")) problems.push(`Supply ${ref} is posted but has a pending line.`);
    if (s.status === "reversed" && [...states].some((x) => x !== "reversed")) problems.push(`Supply ${ref} is reversed but not every line is.`);
    if (!s.approval) continue; // saved before approvals existed: no linked movement to expect
    for (const l of s.lines ?? []) {
      const out = lineMoves[`${l._id}|supply_out`] ?? 0;
      const back = lineMoves[`${l._id}|supply_reversal_in`] ?? 0;
      const posted = l.status === "posted" || l.status === "reversed";
      if (posted && !l.storeAllocation) problems.push(`Supply ${ref}: line ${l.serialNumber} has no allocation.`);
      if (posted && out !== 1) problems.push(`Supply ${ref}: line ${l.serialNumber} is ${l.status} but has ${out} stock-out movements (expected 1).`);
      if (!posted && out !== 0) problems.push(`Supply ${ref}: line ${l.serialNumber} is ${l.status} but has stock-out movements.`);
      if (back > 1 || (back === 1 && l.status !== "reversed")) problems.push(`Supply ${ref}: line ${l.serialNumber} has an unexpected stock-return movement.`);
      if (l.takenFrom && posted && !l.obligation) problems.push(`Supply ${ref}: borrowed line ${l.serialNumber} has no owed record.`);
    }
  }
  return problems;
}

// ── database layer ───────────────────────────────────────────────────────────
// Scope = everything this approval (or one item of a bulk batch, via supplyId) wrote.
export async function loadScope(ctx, { approvalId, supplyId = null }) {
  const byApproval = { approval: approvalId };
  const moveFilter = supplyId ? { ...byApproval, supply: supplyId } : byApproval;
  const ledgerFilter = supplyId ? { ...byApproval, relatedSupply: supplyId } : byApproval;
  const [movements, ledgerRows] = await Promise.all([
    inSession(StockMovement.find(moveFilter).lean(), ctx),
    inSession(SupplyLedger.find(ledgerFilter).select("obligation relatedSupply").lean(), ctx),
  ]);
  const allocationIds = uniq(movements.map((m) => m.allocation));
  const obligationIds = uniq([...movements.map((m) => m.obligation), ...ledgerRows.map((r) => r.obligation)]);
  const supplyIds = uniq([supplyId, ...movements.map((m) => m.supply), ...ledgerRows.map((r) => r.relatedSupply)]);

  const [allocations, assignments, obligations, sums, supplies] = await Promise.all([
    allocationIds.length ? inSession(StockAllocation.find({ _id: { $in: allocationIds } }).lean(), ctx) : [],
    allocationIds.length ? inSession(PartAssignment.find({ allocation: { $in: allocationIds } }).lean(), ctx) : [],
    obligationIds.length ? inSession(Obligation.find({ _id: { $in: obligationIds } }).lean(), ctx) : [],
    obligationIds.length ? inSession(SupplyLedger.aggregate([{ $match: { obligation: { $in: obligationIds } } }, { $group: { _id: "$obligation", total: { $sum: "$qtyChange" } } }]), ctx) : [],
    supplyIds.length ? inSession(Supply.find({ _id: { $in: supplyIds } }).lean(), ctx) : [],
  ]);
  const lineIds = supplies.flatMap((s) => (s.lines ?? []).map((l) => l._id));
  const moveCounts = lineIds.length ? await inSession(StockMovement.aggregate([
    { $match: { supplyLine: { $in: lineIds }, kind: { $in: ["supply_out", "supply_reversal_in"] } } },
    { $group: { _id: { line: "$supplyLine", kind: "$kind" }, n: { $sum: 1 } } },
  ]), ctx) : [];
  return {
    allocations, assignments, movements, obligations, supplies,
    ledgerSums: Object.fromEntries(sums.map((r) => [id(r._id), r.total])),
    lineMoves: Object.fromEntries(moveCounts.map((r) => [`${r._id.line}|${r._id.kind}`, r.n])),
  };
}

export const reconcileEnabled = () => String(process.env.SUPPLY_RECONCILE ?? "on").toLowerCase() !== "off";

// Call as the last write step of a posting transaction. Throws (=> rollback) on any discrepancy.
export async function assertReconciled(ctx, { approvalId, supplyId = null } = {}) {
  if (!reconcileEnabled() || !approvalId) return [];
  await ctx.step?.("reconcile");
  const problems = reconcileScope(await loadScope(ctx, { approvalId, supplyId }));
  if (problems.length) {
    throw fail(409, "RECONCILIATION_FAILED", "Stock, owed records and supply state would not agree, so nothing was saved.", { problems: problems.slice(0, 20), count: problems.length });
  }
  return problems;
}

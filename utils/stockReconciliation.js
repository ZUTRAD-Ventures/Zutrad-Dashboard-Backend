// NFSR-STO-001: pure reconciliation rules (no database), so they can be unit tested
// and reused by services/reconciliation.js and scripts/check-stock-reconciliation.js.
//
// Rules:
//  R1 BALANCE_MISMATCH   allocation.quantity === sum(quantityChange of its "available" movements)
//                        (the opening movement carries the opening balance, so this is opening + signed movements)
//  R2 CHAIN_BREAK        every movement satisfies balanceAfter === balanceBefore + quantityChange
//  R3 NO_MOVEMENTS       an allocation with stock must have at least one movement
//  R4 ASSIGNED_MISMATCH  allocation.assignedQuantity === sum(PartAssignment.quantity of that allocation)
//  R5 INVALID_BALANCE    balances are non-negative whole numbers
//  R6 ORPHAN_*           allocation points at a missing item / client; movement or assignment at a missing allocation
// Owed balances vs the shared Supply ledger are checked by utils/supplyIntegrity.js (OBLIGATION rules) and merged by the service.
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const d = (code, allocation, message, extra = {}) => ({ code, allocation: allocation == null ? null : String(allocation), message, ...extra });

// allocations: [{_id,item,ownerId,ownerType,quantity,assignedQuantity}]
// movementTotals: Map(allocationId -> { sum, count, chainBreaks })   (available scope only)
// assignmentTotals: Map(allocationId -> sum)
// itemIds / clientIds: Set of existing ids as strings; allocationIds is derived from allocations.
export const reconcileAllocations = ({ allocations, movementTotals = new Map(), assignmentTotals = new Map(), itemIds = null, clientIds = null, orphanMovementAllocations = [], orphanAssignmentAllocations = [] }) => {
  const out = [];
  for (const a of allocations) {
    const id = String(a._id);
    const m = movementTotals.get(id) ?? { sum: 0, count: 0, chainBreaks: 0 };
    const assigned = assignmentTotals.get(id) ?? 0;
    const qty = a.quantity;
    const asg = a.assignedQuantity ?? 0;
    if (!isCount(qty) || !isCount(asg)) out.push(d("INVALID_BALANCE", id, `Allocation ${id}: balance must be a non-negative whole number (quantity ${qty}, assigned ${asg}).`));
    if (m.count === 0 && qty > 0) out.push(d("NO_MOVEMENTS", id, `Allocation ${id} holds ${qty} but has no movements.`));
    else if (qty !== m.sum) out.push(d("BALANCE_MISMATCH", id, `Allocation ${id}: balance ${qty} but opening + signed movements = ${m.sum}.`, { expected: m.sum, actual: qty }));
    if (m.chainBreaks > 0) out.push(d("CHAIN_BREAK", id, `Allocation ${id}: ${m.chainBreaks} movement(s) where balanceAfter != balanceBefore + change.`, { count: m.chainBreaks }));
    if (asg !== assigned) out.push(d("ASSIGNED_MISMATCH", id, `Allocation ${id}: assigned ${asg} but machine assignments total ${assigned}.`, { expected: assigned, actual: asg }));
    if (itemIds && !itemIds.has(String(a.item))) out.push(d("ORPHAN_ITEM", id, `Allocation ${id} refers to a missing Store item.`));
    if (clientIds && a.ownerType === "client" && !clientIds.has(String(a.ownerId))) out.push(d("ORPHAN_OWNER", id, `Allocation ${id} refers to a missing client.`));
  }
  for (const id of orphanMovementAllocations) out.push(d("ORPHAN_MOVEMENT", id, `Movements exist for missing allocation ${id}.`));
  for (const id of orphanAssignmentAllocations) out.push(d("ORPHAN_ASSIGNMENT", id, `Machine assignments exist for missing allocation ${id}.`));
  return out;
};

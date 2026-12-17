// NFSR-STO-001: inventory reconciliation. Read-only. Returns a list of discrepancies
// (empty = zero discrepancies). Pure rules live in utils/stockReconciliation.js; owed
// balances against the shared Supply ledger are checked by utils/supplyIntegrity.js.
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import PartAssignment from "../models/PartAssignment.js";
import StoreItem from "../models/StoreItem.js";
import Client from "../models/Client.js";
import { reconcileAllocations } from "../utils/stockReconciliation.js";
import { checkSupplyIntegrity } from "../utils/supplyIntegrity.js";

export async function reconcileStock({ includeSupply = true } = {}) {
  const allocations = await StockAllocation.find({}).select("item ownerType ownerId quantity assignedQuantity").lean();
  const ids = new Set(allocations.map((a) => String(a._id)));
  // "available" scope only; rows saved before balanceScope existed default to available
  const moves = await StockMovement.aggregate([
    { $match: { allocation: { $ne: null }, balanceScope: { $ne: "assigned" }, quantityChange: { $type: "number" } } },
    { $group: { _id: "$allocation", sum: { $sum: "$quantityChange" }, count: { $sum: 1 },
      chainBreaks: { $sum: { $cond: [{ $eq: [{ $add: ["$balanceBefore", "$quantityChange"] }, "$balanceAfter"] }, 0, 1] } } } },
  ]);
  const movementTotals = new Map(moves.map((r) => [String(r._id), { sum: r.sum, count: r.count, chainBreaks: r.chainBreaks }]));
  const asg = await PartAssignment.aggregate([{ $group: { _id: "$allocation", sum: { $sum: "$quantity" } } }]);
  const assignmentTotals = new Map(asg.map((r) => [String(r._id), r.sum]));
  const itemIds = new Set((await StoreItem.find({}).select("_id").lean()).map((i) => String(i._id)));
  const clientIds = new Set((await Client.find({}).select("_id").lean()).map((c) => String(c._id)));
  const discrepancies = reconcileAllocations({
    allocations, movementTotals, assignmentTotals, itemIds, clientIds,
    orphanMovementAllocations: [...movementTotals.keys()].filter((k) => !ids.has(k)),
    orphanAssignmentAllocations: [...assignmentTotals.keys()].filter((k) => !ids.has(k)),
  });
  if (includeSupply) for (const message of await checkSupplyIntegrity()) discrepancies.push({ code: "SUPPLY_INTEGRITY", allocation: null, message });
  return { ok: discrepancies.length === 0, checkedAllocations: allocations.length, discrepancies };
}

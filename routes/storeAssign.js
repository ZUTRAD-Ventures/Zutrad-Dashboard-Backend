// Assignment of parts to client machines (FSR-STO-061..069). Mounted twice:
//   /store/:id/assignments        list + assign for one item
//   /store/assignments/:aid/...   release / move an existing assignment
// Authorization is checked first, so an unauthorized request changes nothing (FSR-STO-067).
import express from "express";
import StockAllocation from "../models/StockAllocation.js";
import PartAssignment from "../models/PartAssignment.js";
import { verifyToken, requirePermission } from "../middleware/auth.js";
import { requireCapability } from "../middleware/storeAuth.js";
import { runAtomic } from "../utils/atomic.js";
import { assignInTx, listAssignments, moveInTx, releaseInTx } from "../services/assignments.js";
import { reconcileLowStock } from "../services/lowStockService.js";
import { fail, getAllocation, getItem } from "../services/storeCore.js";
import { resolveStoreScope, rowInScope } from "../utils/storeScope.js";

const router = express.Router({ mergeParams: true });
const denied = requireCapability("assign", "You are not authorized to assign, release or move parts.");
const send = (res, err) => res.status(err.status || 500).json({ message: err.message, ...(typeof err.code === "string" ? { code: err.code } : {}) });

router.get("/", verifyToken, requirePermission("store"), async (req, res) => {
  try {
    if (!req.itemId) return res.status(400).json({ message: "An item is required." });
    const item = await getItem(req.itemId, null, { includeArchived: true });
    const scope = resolveStoreScope(req);
    if (!rowInScope(scope, { machineCategory: String(item.machineCategory ?? ""), ownerId: null }) && scope.machineCategoryIds) return res.status(404).json({ message: "Stock item not found." });
    res.json(await listAssignments(req.itemId));
  } catch (err) { send(res, err); }
});

router.post("/", verifyToken, denied, async (req, res) => {
  try {
    if (!req.itemId) return res.status(400).json({ message: "An item is required." });
    const body = req.body ?? {};
    const result = await runAtomic(async (session, undo, ctx) => {
      const item = await getItem(req.itemId, session);
      if (item.itemType !== "Part") throw fail(400, "Consumables cannot be assigned to a machine.", "CONSUMABLE_NOT_ASSIGNABLE"); // FSR-STO-066
      const allocation = await getAllocation(body.allocationId, session);
      if (String(allocation.item) !== String(item._id)) throw fail(400, "The allocation does not belong to this item.");
      return assignInTx({ item, allocation, machine: { machineId: body.machineId, machineSerial: body.machineSerial }, quantity: body.quantity, userId: req.userId }, session, undo, ctx);
    });
    reconcileLowStock([result.allocation._id]).catch((e) => console.error("[low stock]", e.message));
    res.status(201).json({ assignment: result.assignment, availableQuantity: result.allocation.quantity, assignedQuantity: result.allocation.assignedQuantity });
  } catch (err) { send(res, err); }
});

router.post("/:aid/release", verifyToken, denied, async (req, res) => {
  try {
    const result = await runAtomic(async (session, undo, ctx) => releaseInTx({ assignmentId: req.params.aid, quantity: req.body?.quantity, reason: req.body?.reason, userId: req.userId }, session, undo, ctx));
    reconcileLowStock([result.allocation._id]).catch((e) => console.error("[low stock]", e.message));
    res.json({ assignment: result.assignment, availableQuantity: result.allocation.quantity, assignedQuantity: result.allocation.assignedQuantity });
  } catch (err) { send(res, err); }
});

router.post("/:aid/move", verifyToken, denied, async (req, res) => {
  try {
    const result = await runAtomic(async (session, undo, ctx) => moveInTx({ assignmentId: req.params.aid, toMachine: { machineId: req.body?.toMachineId, machineSerial: req.body?.toMachineSerial }, quantity: req.body?.quantity, reason: req.body?.reason, userId: req.userId }, session, undo, ctx));
    res.json({ from: result.from, to: result.to, movements: result.movements });
  } catch (err) { send(res, err); }
});

export default router;

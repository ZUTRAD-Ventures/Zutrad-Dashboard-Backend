// Assignment of parts to client machines (FSR-STO-061..069). Mounted twice:
//   /store/:id/assignments        list + assign for one item
//   /store/assignments/:aid/...   release / move an existing assignment
// Authorization is checked first, so an unauthorized request changes nothing (FSR-STO-067).
import express from "express";
import User from "../models/User.js";
import AuditLog from "../models/AuditLog.js";
import { ELIGIBLE } from "../utils/notify.js";
import { isObjectIdString } from "../utils/normalize.js";
import StockAllocation from "../models/StockAllocation.js";
import PartAssignment from "../models/PartAssignment.js";
import { verifyToken, requirePermission, requireSuperAdmin } from "../middleware/auth.js";
import { requireCapability } from "../middleware/storeAuth.js";
import { runStockAtomic as runAtomic } from "../utils/atomic.js";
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

// A Super Admin explicitly confirms the internal machine notification contact.
// Never infer ownership from the user who registered or assigned the part.
router.get("/notification-contacts", verifyToken, requireSuperAdmin, async (req,res) => {
  try { res.json(await User.find(ELIGIBLE).select("firstName surname role").sort({firstName:1,surname:1}).lean()); }
  catch(err) { send(res,err); }
});
router.patch("/:aid/notification-contact", verifyToken, requireSuperAdmin, async (req,res) => {
  try {
    const ownerUser=req.body?.ownerUser;
    if(!isObjectIdString(req.params.aid)||!isObjectIdString(String(ownerUser??""))) throw fail(400,"Select an eligible notification contact.");
    const result=await runAtomic(async(session,undo,ctx)=>{
      if(!session?.inTransaction?.()||undo)throw fail(503,"An active database transaction is required.");
      const opts={session};
      const assignment=await PartAssignment.findById(req.params.aid).session(session);
      if(!assignment)throw fail(404,"Assignment not found.");
      await getItem(assignment.item,session);
      const contact=await User.findOne({_id:ownerUser,...ELIGIBLE}).select("_id").session(session);
      if(!contact)throw fail(400,"Contact must be an active, approved user.");
      await ctx.step("assignment-contact");
      const updated=await PartAssignment.findOneAndUpdate({_id:assignment._id},{$set:{ownerUser:contact._id,updatedBy:req.userId}},{new:true,...opts});
      if(!updated)throw fail(409,"Assignment changed. Refresh and try again.");
      await AuditLog.create([{action:"store.assignment.notification_contact",entity:"partAssignment",entityId:String(assignment._id),actor:req.userId,details:{previous:assignment.ownerUser??null,contact:contact._id}}],opts);
      return {assignmentId:updated._id,ownerUser:updated.ownerUser};
    });
    res.json(result);
  }catch(err){send(res,err);}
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

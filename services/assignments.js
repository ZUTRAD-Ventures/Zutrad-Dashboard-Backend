// Assigning parts to client machines (FSR-STO-061..069). Every function here runs
// INSIDE a runAtomic transaction supplied by the caller, so registration, import
// and the assignment routes share one implementation and one set of rules.
import mongoose from "mongoose";
import Client from "../models/Client.js";
import PartAssignment from "../models/PartAssignment.js";
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import StoreItem from "../models/StoreItem.js";
import { checkAssignmentTarget, defaultAssignmentQuantity, machineLabel } from "../utils/assignmentRules.js";
import { QUARANTINE_BLOCKS } from "../config/storePolicy.js";
import { exactCI } from "../utils/normalize.js";
import { resolveMachine } from "../utils/machineCatalog.js";
import { parsePositiveQuantity } from "../utils/storeValidation.js";
import { fail, sessionOptions, undoAllocationFields, withSession } from "./storeCore.js";

const machineRef = (m) => ({ machineId: m.machineId ?? m._id, serial: m.machineSerial ?? machineLabel(m) });
const reasonOf = (raw) => {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (reason.length < 3 || reason.length > 500) throw fail(400, "A reason of 3 to 500 characters is required.", "REASON_REQUIRED");
  return reason;
};
const partView = (item) => ({ itemType: item.itemType, machineCategory: String(item.machineCategory ?? resolveMachine(item.machine)?.id ?? ""), classificationStatus: item.classificationStatus });

async function loadMachine(ownerId, ref, session) {
  if (!ownerId) return { client: null, machine: null };
  const client = await withSession(Client.findById(ownerId).select("companyName isActive machines"), session);
  if (!client) return { client: null, machine: null };
  const wanted = String(ref.machineId ?? "");
  const serial = String(ref.machineSerial ?? ref.serial ?? "").trim().toLowerCase();
  const machine = client.machines.find((m) => (wanted && String(m._id) === wanted) || (serial && String(m.serialNumber).trim().toLowerCase() === serial));
  if (!machine && (wanted || serial)) {
    // FSR-STO-063 / 076: say WHY. If the machine exists but belongs to someone else, it is an owner mismatch.
    const q = [];
    if (wanted && mongoose.isValidObjectId(wanted)) q.push({ "machines._id": wanted });
    if (serial) q.push({ machines: { $elemMatch: { serialNumber: exactCI(serial) } } });
    const other = q.length ? await withSession(Client.findOne({ _id: { $ne: ownerId }, $or: q }).select("_id"), session) : null;
    if (other) return { client, machine: null, foreignOwner: true };
  }
  return { client, machine: machine ?? null };
}

// FSR-STO-061 / 062 / 063 / 064 / 065
export async function assignInTx({ item, allocation, machine: ref, quantity, userId }, session, undo, ctx) {
  const qty = defaultAssignmentQuantity(quantity);
  const parsed = parsePositiveQuantity(qty);
  if (parsed === null) throw fail(400, "Quantity must be a whole number of 1 or more.", "INVALID_QUANTITY");
  const { client, machine, foreignOwner } = await loadMachine(allocation.ownerId, ref ?? {}, session);
  if (foreignOwner) throw fail(409, "The machine belongs to a different owner than the allocated stock.", "MACHINE_OWNER_MISMATCH");
  const problem = checkAssignmentTarget({ part: partView(item), ownerId: allocation.ownerId ? String(allocation.ownerId) : null, machine, client, quantity: parsed, available: allocation.quantity });
  if (problem) throw fail(problem.status, problem.reason, problem.code);
  const opts = sessionOptions(session);
  await ctx?.step?.("assignment-debit");
  const updated = await StockAllocation.findOneAndUpdate(
    { _id: allocation._id, quantity: { $gte: parsed } },
    { $inc: { quantity: -parsed, assignedQuantity: parsed } },
    { new: true, ...opts },
  );
  if (!updated) throw fail(409, "Quantity is above the available stock.", "INSUFFICIENT_STOCK");
  if (undo) undo.push(() => undoAllocationFields(allocation._id, { quantity: parsed, assignedQuantity: -parsed }));
  const assignment = await PartAssignment.findOneAndUpdate(
    { allocation: allocation._id, machineId: machine._id },
    { $inc: { quantity: parsed }, $set: { updatedBy: userId }, $setOnInsert: { item: item._id, client: client._id, machineSerial: machineLabel(machine), machineCategory: partView(item).machineCategory, createdBy: userId } },
    { upsert: true, new: true, ...opts },
  );
  const [movement] = await StockMovement.create([{
    item: item._id, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId,
    movementType: "assignment", quantityChange: -parsed, balanceBefore: updated.quantity + parsed, balanceAfter: updated.quantity,
    machine: { machineId: machine._id, serial: machineLabel(machine), client: client._id }, assignment: assignment._id,
    reason: `Assigned to machine ${machineLabel(machine)}`, createdBy: userId,
  }], opts);
  if (undo) {
    undo.push(() => StockMovement.collection.deleteOne({ _id: movement._id }));
    undo.push(() => PartAssignment.collection.updateOne({ _id: assignment._id }, { $inc: { quantity: -parsed } }));
  }
  return { assignment, allocation: updated, movement };
}

// FSR-STO-068
export async function releaseInTx({ assignmentId, quantity, reason, userId }, session, undo, ctx) {
  const why = reasonOf(reason);
  const q = parsePositiveQuantity(quantity === undefined ? 1 : quantity);
  if (q === null) throw fail(400, "Quantity must be a whole number of 1 or more.", "INVALID_QUANTITY");
  const assignment = await withSession(PartAssignment.findById(assignmentId), session);
  if (!assignment) throw fail(404, "Assignment not found.");
  if (q > assignment.quantity) throw fail(409, `Cannot release ${q}: only ${assignment.quantity} assigned.`, "RELEASE_EXCEEDS_ASSIGNED");
  const opts = sessionOptions(session);
  await ctx?.step?.("assignment-release");
  const reduced = await PartAssignment.findOneAndUpdate({ _id: assignment._id, quantity: { $gte: q } }, { $inc: { quantity: -q }, $set: { updatedBy: userId } }, { new: true, ...opts });
  if (!reduced) throw fail(409, "The assigned quantity just changed. Refresh and try again.", "ASSIGNMENT_CHANGED");
  if (undo) undo.push(() => PartAssignment.collection.updateOne({ _id: assignment._id }, { $inc: { quantity: q } }));
  const allocation = await StockAllocation.findOneAndUpdate({ _id: assignment.allocation, assignedQuantity: { $gte: q } }, { $inc: { quantity: q, assignedQuantity: -q } }, { new: true, ...opts });
  if (!allocation) throw fail(409, "The stock allocation no longer reconciles with this assignment.", "ALLOCATION_MISMATCH");
  if (undo) undo.push(() => undoAllocationFields(assignment.allocation, { quantity: -q, assignedQuantity: q }));
  const [movement] = await StockMovement.create([{
    item: assignment.item, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId,
    movementType: "assignment_release", quantityChange: q, balanceBefore: allocation.quantity - q, balanceAfter: allocation.quantity,
    machine: { machineId: assignment.machineId, serial: assignment.machineSerial, client: assignment.client }, assignment: assignment._id,
    reason: why, createdBy: userId,
  }], opts);
  if (undo) undo.push(() => StockMovement.collection.deleteOne({ _id: movement._id }));
  return { assignment: reduced, allocation, movement };
}

// FSR-STO-069: one debit and one credit, each linked to BOTH machines.
export async function moveInTx({ assignmentId, toMachine, quantity, reason, userId }, session, undo, ctx) {
  const why = reasonOf(reason);
  const q = parsePositiveQuantity(quantity === undefined ? 1 : quantity);
  if (q === null) throw fail(400, "Quantity must be a whole number of 1 or more.", "INVALID_QUANTITY");
  const source = await withSession(PartAssignment.findById(assignmentId), session);
  if (!source) throw fail(404, "Assignment not found.");
  if (q > source.quantity) throw fail(409, `Cannot move ${q}: only ${source.quantity} assigned.`, "MOVE_EXCEEDS_ASSIGNED");
  const item = await withSession(StoreItem.findById(source.item), session);
  if (!item || item.isActive === false) throw fail(404, "Stock item not found.");
  if (item.classificationStatus === "pending_review" && QUARANTINE_BLOCKS.includes("move")) throw fail(409, "This part is awaiting classification review and cannot be moved.", "PART_QUARANTINED");
  const allocation = await withSession(StockAllocation.findById(source.allocation), session);
  const { client, machine, foreignOwner } = await loadMachine(allocation.ownerId, toMachine ?? {}, session);
  if (foreignOwner) throw fail(409, "The machine belongs to a different owner than the allocated stock.", "MACHINE_OWNER_MISMATCH");
  if (machine && String(machine._id) === String(source.machineId)) throw fail(400, "Choose a different machine.", "SAME_MACHINE");
  const problem = checkAssignmentTarget({ part: { ...partView(item), classificationStatus: undefined }, ownerId: allocation.ownerId ? String(allocation.ownerId) : null, machine, client });
  if (problem) throw fail(problem.status, problem.reason, problem.code);
  const opts = sessionOptions(session);
  await ctx?.step?.("assignment-move");
  const debited = await PartAssignment.findOneAndUpdate({ _id: source._id, quantity: { $gte: q } }, { $inc: { quantity: -q }, $set: { updatedBy: userId } }, { new: true, ...opts });
  if (!debited) throw fail(409, "The assigned quantity just changed. Refresh and try again.", "ASSIGNMENT_CHANGED");
  if (undo) undo.push(() => PartAssignment.collection.updateOne({ _id: source._id }, { $inc: { quantity: q } }));
  const target = await PartAssignment.findOneAndUpdate(
    { allocation: source.allocation, machineId: machine._id },
    { $inc: { quantity: q }, $set: { updatedBy: userId }, $setOnInsert: { item: source.item, client: client._id, machineSerial: machineLabel(machine), machineCategory: source.machineCategory, createdBy: userId } },
    { upsert: true, new: true, ...opts },
  );
  if (undo) undo.push(() => PartAssignment.collection.updateOne({ _id: target._id }, { $inc: { quantity: -q } }));
  const pairId = new mongoose.Types.ObjectId();
  const from = { machineId: source.machineId, serial: source.machineSerial, client: source.client };
  const to = { machineId: machine._id, serial: machineLabel(machine), client: client._id };
  const base = { item: source.item, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId, balanceScope: "assigned", pairId, reason: why, createdBy: userId };
  const movements = await StockMovement.create([
    { ...base, movementType: "assignment_move_out", quantityChange: -q, balanceBefore: debited.quantity + q, balanceAfter: debited.quantity, machine: from, counterpartMachine: to, assignment: source._id },
    { ...base, movementType: "assignment_move_in", quantityChange: q, balanceBefore: target.quantity - q, balanceAfter: target.quantity, machine: to, counterpartMachine: from, assignment: target._id },
  ], { ordered: true, ...opts });
  if (undo) for (const m of movements) undo.push(() => StockMovement.collection.deleteOne({ _id: m._id }));
  return { from: debited, to: target, movements };
}

export const listAssignments = (itemId) => PartAssignment.find({ item: itemId }).sort({ createdAt: 1 }).lean();
export { machineRef };

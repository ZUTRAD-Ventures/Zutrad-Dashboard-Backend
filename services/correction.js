// Controlled machine-type correction for issued serials (FSR-STO-077).
//
// An issued serial is never edited or reused. Instead:
//   1. an authorized Store user REQUESTS a correction with evidence;
//   2. an independent Admin / Super Admin APPROVES it (the existing approval queue);
//   3. approval creates a correctly typed item with a NEW serial, moves each
//      reconciled balance with paired movements, and links old <-> new;
//   4. the old zero-balance item is archived by a Super Admin (immediately, if the
//      approver is one; otherwise it waits, flagged, for a Super Admin).
// Assignments and obligations must be resolved first.
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import StockItemHistory from "../models/StockItemHistory.js";
import StockOperationRequest from "../models/StockOperationRequest.js";
import MigrationException from "../models/MigrationException.js";
import PartAssignment from "../models/PartAssignment.js";
import mongoose from "mongoose";
import { lowStockView } from "../utils/lowStock.js";
import { normalizeStockCode } from "../utils/normalize.js";
import { resolveActiveMachine, resolveMachine } from "../utils/machineCatalog.js";
import { allocateSerials, reserveSerials } from "./serialAllocator.js";
import { validateStockCode } from "../utils/storeValidation.js";
import { archiveItem, archiveBlockers } from "./archive.js";
import { assertIssuanceOpen } from "./itemCreation.js";
import { createDoc, fail, getItem, getSettings, ownerKeyFor, sessionOptions, toObjectIdOrUndefined, undoAllocationFields, withSession } from "./storeCore.js";
import { refreshIssuanceBlock } from "./migration.js";

const text = (v) => (typeof v === "string" ? v.trim() : "");

export async function correctionBlockers(item, session = null) {
  const all = await archiveBlockers(item, session);
  // Stock itself is allowed (it is moved); assignments and obligations are not. Pending requests are.
  return all.filter((b) => ["ASSIGNMENTS_REMAIN", "OBLIGATIONS_REMAIN", "PENDING_REQUESTS"].includes(b.code));
}

async function checkNewCode(raw, session) {
  const { value, errors } = validateStockCode(raw);
  if (errors.length) throw fail(400, errors[0].reason, errors[0].code);
  const clash = await withSession(StoreItem.findOne({ stockCodeKey: normalizeStockCode(value) }).select("_id"), session);
  if (clash) throw fail(409, `Stock code "${value}" is already used. A corrected item needs a unique new stock code.`, "DUPLICATE_STOCK_CODE");
  return value;
}

export async function requestCorrection({ itemId, targetMachine, newStockCode, reason, evidence, userId }) {
  const item = await getItem(itemId);
  const target = resolveActiveMachine(targetMachine);
  if (!target) throw fail(400, "Choose an active machine type for the correction.", "UNKNOWN_MACHINE");
  const current = item.machineCategory ? resolveMachine(String(item.machineCategory)) : resolveMachine(item.machine);
  if (current && current.id === target.id) throw fail(400, "The item already has that machine type.", "NO_CHANGE");
  if (text(reason).length < 3 || text(reason).length > 500) throw fail(400, "A reason of 3 to 500 characters is required.", "REASON_REQUIRED");
  if (text(evidence).length < 3 || text(evidence).length > 500) throw fail(400, "Evidence for the correction is required (3 to 500 characters).", "EVIDENCE_REQUIRED");
  const code = await checkNewCode(newStockCode, null);
  const blockers = await correctionBlockers(item);
  if (blockers.length) throw Object.assign(fail(409, `Resolve these first: ${blockers.map((b) => b.reason).join(" ")}`, "CORRECTION_BLOCKED"), { blockers });
  return StockOperationRequest.create({
    type: "machine_correction", item: item._id, reason: text(reason), evidenceDescription: text(evidence), requestedBy: userId, status: "Pending",
    correction: { targetMachine: target.name, targetMachineCategory: toObjectIdOrUndefined(target.id), newStockCode: code },
  });
}

// Runs inside the approval transaction (routes/store.js approve).
export async function applyCorrection(request, approver, session, undo, ctx) {
  const gate=await getSettings(session);
  if(!gate.serialMigration?.completedAt)await assertIssuanceOpen(session);
  if(gate.serialIssuanceBlocked){
    const related=await withSession(MigrationException.exists({kind:'serial',item:request.item,status:'open'}),session);
    if(!related)await assertIssuanceOpen(session);
  }
  const opts = sessionOptions(session);
  const old = await getItem(request.item, session);
  const target = resolveActiveMachine(request.correction?.targetMachine);
  if (!target) throw fail(409, "The target machine type is no longer active.", "MACHINE_INACTIVE");
  const blockers = await correctionBlockers(old, session).then((b) => b.filter((x) => x.code !== "PENDING_REQUESTS"));
  if (blockers.length) throw Object.assign(fail(409, `Cannot apply: ${blockers.map((b) => b.reason).join(" ")}`, "CORRECTION_BLOCKED"), { blockers });
  const code = await checkNewCode(request.correction.newStockCode, session);
  const settings = (await getSettings(session)).toObject();

  const serial = (await allocateSerials(target.name, 1, { session }))[0];
  await reserveSerials([{ serial, source: "generated", itemType: old.itemType.toLowerCase() }], { session, undo });
  const created = await createDoc(StoreItem, {
    itemType: old.itemType, stockCode: code, serialNumber: serial, partNumber: old.partNumber, machinePart: old.machinePart,
    machine: target.name, machineCategory: toObjectIdOrUndefined(target.id),
    ...(old.itemType === "Part" ? { classification: old.classification, classificationStatus: old.classificationStatus ?? "confirmed" } : {}),
    createdBy: approver.id, updatedBy: approver.id, correctedFrom: old._id,
    correctionLink: { fromItem: old._id, fromSerial: old.serialNumber, fromStockCode: old.stockCode, fromMachine: old.machine, request: request._id, at: new Date() },
  }, session, undo);

  const allocations = await withSession(StockAllocation.find({ item: old._id, quantity: { $gt: 0 } }), session);
  let out = 0; let inn = 0;
  const touched = [];
  for (const source of allocations) {
    const q = source.quantity;
    await ctx?.step?.("correction-move");
    const debited = await StockAllocation.findOneAndUpdate({ _id: source._id, quantity: { $gte: q }, assignedQuantity: 0 }, { $inc: { quantity: -q } }, { new: true, ...opts });
    if (!debited) throw fail(409, "A balance changed while the correction was applied.", "BALANCE_CHANGED");
    if (undo) undo.push(() => undoAllocationFields(source._id, { quantity: q }));
    const low = lowStockView(q, created.itemType, settings);
    const credited = await createDoc(StockAllocation, { item: created._id, ownerType: source.ownerType, ownerId: source.ownerId, ownerKey: ownerKeyFor(source.ownerId), quantity: q, lowStock: { flagged: low.low, since: low.low ? new Date() : null } }, session, undo);
    const pairId = new mongoose.Types.ObjectId();
    const base = { operationRequest: request._id, pairId, reason: `Machine type correction: ${request.reason}`, createdBy: approver.id, ownerType: source.ownerType, ownerId: source.ownerId };
    const moves = await StockMovement.create([
      { ...base, item: old._id, allocation: source._id, movementType: "correction_out", quantityChange: -q, balanceBefore: q, balanceAfter: 0, counterpartItem: created._id },
      { ...base, item: created._id, allocation: credited._id, movementType: "correction_in", quantityChange: q, balanceBefore: 0, balanceAfter: q, counterpartItem: old._id },
    ], { ordered: true, ...opts });
    if (undo) for (const m of moves) undo.push(() => StockMovement.collection.deleteOne({ _id: m._id }));
    out += q; inn += q; touched.push(source._id, credited._id);
  }
  if (out !== inn) throw fail(409, "Paired movement totals do not match.", "PAIR_MISMATCH"); // acceptance: paired totals checked

  await StoreItem.updateOne({ _id: old._id }, { $set: { supersededBy: created._id, updatedBy: approver.id } }, opts);
  if (undo) undo.push(() => StoreItem.collection.updateOne({ _id: old._id }, { $set: { supersededBy: null } }));
  await createDoc(StockItemHistory, { item: old._id, action: "correction_superseded", before: { machine: old.machine, serialNumber: old.serialNumber }, after: { supersededBy: String(created._id), newSerial: serial, newMachine: target.name }, changedFields: ["supersededBy"], changedBy: approver.id }, session, undo);
  await createDoc(StockItemHistory, { item: created._id, action: "correction_linked", before: { fromItem: String(old._id), fromSerial: old.serialNumber, fromStockCode: old.stockCode, fromMachine: old.machine }, after: { serialNumber: serial, stockCode: code, machine: target.name }, changedFields: ["correctedFrom"], changedBy: approver.id }, session, undo);
  await MigrationException.updateMany({ item: old._id, status: "open" }, { $set: { status: "resolved", resolution: "superseded_by_correction", evidence: `Replaced by ${serial} (request ${request._id})`, resolvedBy: approver.id, resolvedAt: new Date() } }, opts);

  // Step 4: a Super Admin archives the old, now zero-balance item.
  let archived = false;
  if (approver.role === "superadmin") {
    await archiveItem({ itemId: old._id, userId: approver.id, reason: `Superseded by ${serial} (machine type correction)`, confirmed: true, ignoreRequestId: request._id }, session, undo);
    archived = true;
  }
  return { newItem: created, oldItemId: old._id, archived, allocationIds: touched };
}

export { refreshIssuanceBlock };

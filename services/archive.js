// Archive and restore (FSR-STO-010). Archiving is a Super Admin action behind a
// confirmation, and only when nothing is held, assigned or owed. Archived records
// stay readable and keep their serial, history and reservation forever.
import Supply from "../models/Supply.js";
import MachineAssignment from "../models/MachineAssignment.js";
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import StockItemHistory from "../models/StockItemHistory.js";
import StockOperationRequest from "../models/StockOperationRequest.js";
import PartAssignment from "../models/PartAssignment.js";
import SerialReservation from "../models/SerialReservation.js";
import { resolveActiveMachine, resolveMachine } from "../utils/machineCatalog.js";
import { owedForSerial } from "./owed.js";
import { createDoc, fail, getItem, withSession } from "./storeCore.js";

export const archiveBlockers = async (item, session = null, { ignoreRequestId = null } = {}) => {
  const [stock, assigned, owed, pending, pendingSupply,legacyAssigned] = await Promise.all([
    withSession(StockAllocation.countDocuments({ item: item._id, quantity: { $gt: 0 } }), session),
    Promise.all([
      withSession(StockAllocation.countDocuments({ item: item._id, assignedQuantity: { $gt: 0 } }), session),
      withSession(PartAssignment.countDocuments({ item: item._id, quantity: { $gt: 0 } }), session),
    ]).then(([a, b]) => a + b),
    owedForSerial(item.serialNumber, session),
    withSession(StockOperationRequest.countDocuments({ item: item._id, status: "Pending", ...(ignoreRequestId ? { _id: { $ne: ignoreRequestId } } : {}) }), session),
    withSession(Supply.exists({status:"pending_approval","lines.storeItem":item._id}),session),
    withSession(MachineAssignment.exists({storeItem:item._id,quantity:{$gt:0}}),session),
  ]);
  const blockers = [];
  if (stock) blockers.push({ code: "STOCK_REMAINS", reason: "Stock is still held in at least one allocation." });
  if (assigned||legacyAssigned) blockers.push({ code: "ASSIGNMENTS_REMAIN", reason: "Units are still assigned to machines." });
  if (owed) blockers.push({ code: "OBLIGATIONS_REMAIN", reason: `${owed} unit(s) are still owed to clients.` });
  if (pending||pendingSupply) blockers.push({ code: "PENDING_REQUESTS", reason: "A stock request for this item is still pending." });
  return blockers;
};

export async function archiveItem({ itemId, userId, reason, confirmed, ignoreRequestId = null }, session, undo) {
  if (confirmed !== true) throw fail(400, "Archiving needs explicit confirmation.", "CONFIRMATION_REQUIRED");
  const item = await getItem(itemId, session, { includeArchived: true });
  if (item.isActive === false) throw fail(409, "This item is already archived.", "ALREADY_ARCHIVED");
  const blockers = await archiveBlockers(item, session, { ignoreRequestId });
  if (blockers.length) throw Object.assign(fail(409, `This item cannot be archived: ${blockers.map((b) => b.reason).join(" ")}`, "ARCHIVE_BLOCKED"), { blockers });
  const note = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  item.isActive = false; item.archivedAt = new Date(); item.archivedBy = userId; item.archiveReason = note; item.updatedBy = userId;
  await item.save(session ? { session } : {});
  if (undo) undo.push(() => StoreItem.collection.updateOne({ _id: item._id }, { $set: { isActive: true, archivedAt: null, archivedBy: null, archiveReason: "" } }));
  await createDoc(StockItemHistory, { item: item._id, action: "archived", before: { isActive: true }, after: { isActive: false, reason: note }, changedFields: ["isActive"], changedBy: userId }, session, undo);
  return item;
}

// Restoration revalidates what could have changed while the item was archived.
export async function restoreItem({ itemId, userId }, session, undo) {
  const item = await withSession(StoreItem.findById(itemId).select("+stockCodeKey"), session);
  if (!item) throw fail(404, "Stock item not found.");
  if (item.isActive !== false) throw fail(409, "This item is not archived.", "NOT_ARCHIVED");
  if (item.supersededBy) throw fail(409, "This item was replaced by a corrected item (FSR-STO-077) and cannot be restored.", "ITEM_SUPERSEDED");
  const category = item.machineCategory ? resolveMachine(String(item.machineCategory)) : resolveMachine(item.machine);
  if (!category || !resolveActiveMachine(category.id)) throw fail(409, "Its machine type is no longer active; reactivate the machine type first.", "MACHINE_INACTIVE");
  if (item.stockCodeKey && await withSession(StoreItem.exists({ stockCodeKey: item.stockCodeKey, _id: { $ne: item._id }, isActive: { $ne: false } }), session)) {
    throw fail(409, "Its stock code is now used by another active item.", "DUPLICATE_STOCK_CODE");
  }
  const reservation = await withSession(SerialReservation.findById(item.serialNumber).lean(), session);
  if (!reservation && !item.legacySerialAccepted?.at && /^[A-Z]{2,4}-\d{4,}$/.test(item.serialNumber)) {
    throw fail(409, "Its serial has no permanent reservation; run the serial migration first.", "SERIAL_NOT_RESERVED");
  }
  item.isActive = true; item.archivedAt = null; item.archivedBy = null; item.archiveReason = ""; item.updatedBy = userId; // the serial is untouched
  await item.save(session ? { session } : {});
  if (undo) undo.push(() => StoreItem.collection.updateOne({ _id: item._id }, { $set: { isActive: false } }));
  await createDoc(StockItemHistory, { item: item._id, action: "restored", before: { isActive: false }, after: { isActive: true }, changedFields: ["isActive"], changedBy: userId }, session, undo);
  return item;
}

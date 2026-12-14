// The Super Admin resolution queue (FSR-STO-051, 057): each decision records who
// decided and on what evidence, and writes item history.
import {runStockAtomic} from "../utils/atomic.js";
import MigrationException from "../models/MigrationException.js";
import StoreItem from "../models/StoreItem.js";
import StockItemHistory from "../models/StockItemHistory.js";
import { normalizeClassification } from "../utils/storeValidation.js";
import { createDoc, fail } from "./storeCore.js";
import { refreshIssuanceBlock } from "./migration.js";

export const listExceptions = async ({ kind, status = "open" } = {}) => {
  const filter = { ...(kind ? { kind } : {}), ...(status !== "all" ? { status } : {}) };
  const rows = await MigrationException.find(filter).sort({ createdAt: 1 }).populate("item", "serialNumber stockCode machinePart machine itemType classification classificationStatus isActive").populate("resolvedBy", "firstName surname").lean();
  return rows;
};

export async function resolveException({ id, resolution, classification, evidence, userId }) {
  return runStockAtomic(async(session)=>{
  const ex = await MigrationException.findById(id).session(session);
  if (!ex) throw fail(404, "Exception not found.");
  if (ex.status === "resolved") throw fail(409, "This exception is already resolved.", "ALREADY_RESOLVED");
  const note = typeof evidence === "string" ? evidence.trim() : "";
  if (note.length < 3 || note.length > 500) throw fail(400, "Evidence is required (3 to 500 characters).", "EVIDENCE_REQUIRED");
  const item = await StoreItem.findById(ex.item).select("+stockCodeKey").session(session);
  if (!item) throw fail(404, "The item no longer exists.");

  if (ex.kind === "classification") {
    const value = normalizeClassification(classification);
    if (!value) throw fail(400, "Choose Main or Spare.", "CLASSIFICATION_REQUIRED");
    const before = { classification: item.classification ?? null, classificationStatus: item.classificationStatus };
    item.classification = value; item.classificationStatus = "confirmed"; item.classificationReview = { by: userId, at: new Date(), evidence: note }; item.updatedBy = userId;
    await item.save({session});
    await createDoc(StockItemHistory, { item: item._id, action: "classification_resolved", before, after: { classification: value, classificationStatus: "confirmed", evidence: note }, changedFields: ["classification"], changedBy: userId },session);
    ex.resolution = "classified";
  } else {
    if (resolution !== "accepted_legacy_serial") throw fail(400, "Serial discrepancies are resolved by accepting the legacy serial as it is, or by a machine-type correction (FSR-STO-077).", "RESOLUTION_NOT_ALLOWED");
    if (ex.code === "DUPLICATE_SERIAL") throw fail(409, "A duplicate serial cannot be accepted; correct one of the records (FSR-STO-077).", "DUPLICATE_NOT_ACCEPTABLE");
    await StoreItem.collection.updateOne({ _id: item._id }, { $set: { legacySerialAccepted: { by: userId, at: new Date(), note } } },{session});
    await createDoc(StockItemHistory, { item: item._id, action: "serial_exception_resolved", before: { serialNumber: item.serialNumber, code: ex.code }, after: { accepted: true, note }, changedFields: ["legacySerialAccepted"], changedBy: userId },session);
    ex.resolution = "accepted_legacy_serial";
  }
  ex.status = "resolved"; ex.evidence = note; ex.resolvedBy = userId; ex.resolvedAt = new Date();
  await ex.save({session});
  const blocked = await refreshIssuanceBlock(session);
  return { exception: ex, issuanceBlocked: blocked };
  });
}

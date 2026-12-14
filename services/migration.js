// One-time legacy-data migration (FSR-STO-051 serials, FSR-STO-057 classification).
//
// Principles taken from the requirements:
//   * legacy serials are PRESERVED, never renumbered;
//   * malformed / duplicate / mismatched values are REPORTED, not guessed;
//   * the preview changes nothing;
//   * new registrations stay blocked while any serial discrepancy is open.
// Safe to run more than once (idempotent).
import StoreItem from "../models/StoreItem.js";
import StockMovement from "../models/StockMovement.js";
import StockItemHistory from "../models/StockItemHistory.js";
import SerialReservation from "../models/SerialReservation.js";
import Counter from "../models/Counter.js";
import MigrationException from "../models/MigrationException.js";
import StoreSettings from "../models/StoreSettings.js";
import { counterNameFor, parseSerial, prefixForMachine } from "../utils/serialFormat.js";
import { resolveMachine } from "../utils/machineCatalog.js";
import { getSettings, toObjectIdOrUndefined } from "./storeCore.js";

const upper = (s) => String(s ?? "").trim().toUpperCase();

// Pure part: classify every item's serial. Returns seeds + discrepancies.
export const analyseSerials = (items) => {
  const seeds = {};
  const discrepancies = [];
  const groups = new Map();
  for (const item of items) {
    const key = upper(item.serialNumber);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const item of items) {
    const serial = String(item.serialNumber ?? "");
    const parsed = parseSerial(serial);
    const expected = prefixForMachine(item.machine);
    const dup = groups.get(upper(serial)).length > 1;
    if (dup) discrepancies.push({ itemId: item._id, serial, code: "DUPLICATE_SERIAL", reason: `Serial "${serial}" is held by ${groups.get(upper(serial)).length} records.` });
    if (!parsed) {
      discrepancies.push({ itemId: item._id, serial, code: "MALFORMED_SERIAL", reason: `Serial "${serial}" is not PREFIX-NNNN. It is kept as it is.` });
      continue;
    }
    if (expected && parsed.prefix !== expected) {
      discrepancies.push({ itemId: item._id, serial, code: "PREFIX_MISMATCH", reason: `Serial "${serial}" has prefix ${parsed.prefix}, but the record's machine (${item.machine}) uses ${expected}.` });
    }
    seeds[parsed.prefix] = Math.max(seeds[parsed.prefix] ?? 0, parsed.seq); // highest existing, even for a mismatched one: its number is taken
  }
  return { seeds, discrepancies };
};

// Pure part: which legacy parts have no trustworthy Main/Spare value?
export const analyseClassification = (items, historyByItem) => {
  const confirmed = [];
  const uncertain = [];
  const cleanConsumables = [];
  for (const item of items) {
    if (item.itemType === "Consumable") { if (item.classification) cleanConsumables.push(item); continue; }
    if (item.classificationStatus) continue; // already migrated or created under the new rules
    const evidence = historyByItem.get(String(item._id));
    if (item.classification && evidence) confirmed.push({ item, evidence });
    else uncertain.push(item);
  }
  return { confirmed, uncertain, cleanConsumables };
};

const loadHistory = async () => {
  const rows = await StockItemHistory.find({ action: "metadata_updated", changedFields: "classification" }).sort({ createdAt: 1 }).lean();
  const map = new Map();
  for (const r of rows) map.set(String(r.item), r); // latest explicit edit wins
  return map;
};

export async function previewMigration() {
  const items = await StoreItem.find({}).select("+quantity serialNumber machine itemType classification classificationStatus machineCategory createdBy").lean();
  const serial = analyseSerials(items);
  const counters = Object.fromEntries((await Counter.find({ _id: /^serial:/ }).lean()).map((c) => [c._id.slice(7), c.seq]));
  const cls = analyseClassification(items, await loadHistory());
  const openExisting = await MigrationException.countDocuments({ status: "open" });
  return {
    items: items.length,
    serialSeeds: Object.fromEntries(Object.entries(serial.seeds).map(([p, n]) => [p, { highestExisting: n, currentCounter: counters[p] ?? 0, willBecome: Math.max(n, counters[p] ?? 0), nextSerial: `${p}-${String(Math.max(n, counters[p] ?? 0) + 1).padStart(4, "0")}` }])),
    serialDiscrepancies: serial.discrepancies,
    classification: { confirmedFromHistory: cls.confirmed.length, quarantined: cls.uncertain.length, consumablesToClear: cls.cleanConsumables.length },
    openExceptionsAlready: openExisting,
    issuanceWillBeBlocked: serial.discrepancies.length > 0 || openExisting > 0,
  };
}

export const refreshIssuanceBlock = async () => {
  const open = await MigrationException.countDocuments({ kind: "serial", status: "open" });
  await StoreSettings.updateOne({ _id: "store" }, { $set: { serialIssuanceBlocked: open > 0 } }, { upsert: true });
  return open > 0;
};

export async function applyMigration({ userId = null } = {}) {
  const items = await StoreItem.find({}).select("+quantity serialNumber machine itemType classification classificationStatus machineCategory createdBy isActive").lean();
  const serial = analyseSerials(items);
  await getSettings();

  // 1. Seed sequences from the highest existing serial (never lower an existing counter).
  for (const [prefix, highest] of Object.entries(serial.seeds)) {
    await Counter.updateOne({ _id: counterNameFor(prefix) }, { $max: { seq: highest } }, { upsert: true });
  }
  // 2. Make every canonical legacy serial permanent (nothing is renumbered).
  const reserved = new Set((await SerialReservation.find({}).select("_id").lean()).map((r) => r._id));
  const toReserve = [];
  for (const item of items) {
    const p = parseSerial(String(item.serialNumber));
    if (p && !reserved.has(item.serialNumber)) { toReserve.push({ _id: item.serialNumber, prefix: p.prefix, seq: p.seq, source: "migration", itemType: String(item.itemType ?? "Part").toLowerCase() }); reserved.add(item.serialNumber); }
  }
  if (toReserve.length) await SerialReservation.insertMany(toReserve, { ordered: false }).catch((e) => { if (!e.writeErrors) throw e; });

  // 3. Stable machine id and creator back-fill.
  for (const item of items) {
    const set = {};
    if (!item.machineCategory) { const id = toObjectIdOrUndefined(resolveMachine(item.machine)?.id); if (id) set.machineCategory = id; }
    if (!item.createdBy) {
      const opening = await StockMovement.findOne({ item: item._id, createdBy: { $ne: null } }).sort({ createdAt: 1 }).select("createdBy").lean();
      if (opening?.createdBy) set.createdBy = opening.createdBy;
    }
    // Native update: machineCategory is guarded against edits through Mongoose, and this is the one sanctioned back-fill.
    if (Object.keys(set).length) await StoreItem.collection.updateOne({ _id: item._id }, { $set: set });
  }
  // 4. Serial discrepancies -> exception queue.
  for (const d of serial.discrepancies) {
    await MigrationException.updateOne({ kind: "serial", item: d.itemId, code: d.code }, { $setOnInsert: { status: "open", details: { serial: d.serial, reason: d.reason } } }, { upsert: true });
  }
  // 5. Classification: keep proven values, quarantine the rest, clear consumables.
  const cls = analyseClassification(items, await loadHistory());
  for (const { item, evidence } of cls.confirmed) {
    await StoreItem.collection.updateOne({ _id: item._id }, { $set: { classificationStatus: "confirmed", classificationReview: { by: evidence.changedBy, at: evidence.createdAt, evidence: "Set by an explicit, recorded metadata edit (item history)." } } });
  }
  for (const item of cls.uncertain) {
    await StoreItem.collection.updateOne({ _id: item._id }, { $set: { classificationStatus: "pending_review" }, $unset: { classification: "" } });
    await MigrationException.updateOne({ kind: "classification", item: item._id, code: "CLASSIFICATION_UNCERTAIN" }, { $setOnInsert: { status: "open", details: { legacyValue: item.classification ?? null, reason: "No evidence that Main or Spare was ever chosen deliberately." } } }, { upsert: true });
  }
  if (cls.cleanConsumables.length) await StoreItem.collection.updateMany({ _id: { $in: cls.cleanConsumables.map((i) => i._id) } }, { $unset: { classification: "", classificationStatus: "" } });

  const blocked = await refreshIssuanceBlock();
  await StoreSettings.updateOne({ _id: "store" }, { $set: { "serialMigration.completedAt": new Date(), "serialMigration.completedBy": userId, "serialMigration.seeded": serial.seeds } });
  return { seeded: serial.seeds, reserved: toReserve.length, serialDiscrepancies: serial.discrepancies.length, quarantined: cls.uncertain.length, confirmed: cls.confirmed.length, issuanceBlocked: blocked };
}

// Helpers shared by every Store route and service: errors, owner resolution,
// allocation lookup and the serialized list row. Kept free of route concerns so
// new Store features (assignments, imports, corrections) compose from the same parts.
import mongoose from "mongoose";
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import PartAssignment from "../models/PartAssignment.js";
import StoreSettings from "../models/StoreSettings.js";
import Client from "../models/Client.js";
import { exactCI, isObjectIdString } from "../utils/normalize.js";
import { lowStockView } from "../utils/lowStock.js";
import { resolveMachine } from "../utils/machineCatalog.js";
import { QUARANTINE_BLOCKS } from "../config/storePolicy.js";

export const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj ?? {}, key);
export const fail = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
export const sessionOptions = (session) => (session ? { session } : {});
export const ownerKeyFor = (clientId) => (clientId ? `client:${String(clientId)}` : "general");
export const withSession = (query, session) => (session ? query.session(session) : query);

export const createDoc = async (Model, payload, session, undo) => {
  const [doc] = await Model.create([payload], sessionOptions(session));
  if (undo) undo.push(() => Model.collection.deleteOne({ _id: doc._id }));
  return doc;
};
export const undoAllocationFields = (allocationId, inc) =>
  StockAllocation.collection.updateOne({ _id: allocationId }, { $inc: inc });

export const getSettings = async (session = null) => {
  let doc = await withSession(StoreSettings.findById("store"), session);
  if (!doc) {
    try { doc = (await StoreSettings.create([{ _id: "store" }], sessionOptions(session)))[0]; }
    catch (e) { if (e.code !== 11000) throw e; doc = await withSession(StoreSettings.findById("store"), session); }
  }
  return doc;
};

export async function resolveOwnerId(input, session = null) {
  if (input === undefined || input === null || String(input).trim() === "") return null;
  const value = String(input).trim();
  let client = null;
  if (isObjectIdString(value)) client = await withSession(Client.findById(value).select("_id isActive").lean(), session);
  if (!client) client = await withSession(Client.findOne({ companyName: exactCI(value) }).select("_id isActive").lean(), session);
  if (!client) throw fail(400, `Client "${value}" was not found.`);
  if (client.isActive === false) throw fail(400, "Stock can only be allocated to an active client.");
  return client._id;
}

// Archived items are readable but not operable, so most callers refuse them.
// FSR-STO-057: a legacy part with no confirmed Main/Spare is "quarantined".
export const isQuarantined = (item) => item?.itemType === "Part" && (item.classificationStatus === "pending_review" || !item.classification);
export const assertOperable = (item, operation) => {
  if (isQuarantined(item) && QUARANTINE_BLOCKS.includes(operation)) {
    throw fail(409, "This part's Main or Spare classification is awaiting Super Admin review, so it cannot take part in stock operations yet.", "PART_QUARANTINED");
  }
  return item;
};

export async function getItem(itemId, session = null, { includeArchived = false, operation = null } = {}) {
  if (!isObjectIdString(String(itemId ?? ""))) throw fail(400, "A valid item ID is required.");
  const item = await withSession(StoreItem.findById(itemId), session);
  if (!item || (!includeArchived && item.isActive === false)) throw fail(404, "Stock item not found.");
  // FSR-STO-077: an item replaced by a corrected one takes no further operations.
  if (!includeArchived && item.supersededBy) throw fail(409, "This item was superseded by a corrected item and can no longer be changed.", "ITEM_SUPERSEDED");
  if (operation) assertOperable(item, operation);
  return item;
}

export async function getAllocation(allocationId, session = null) {
  if (!isObjectIdString(String(allocationId ?? ""))) throw fail(400, "A valid allocation ID is required.");
  const allocation = await withSession(StockAllocation.findById(allocationId), session);
  if (!allocation) throw fail(404, "Stock allocation not found.");
  return allocation;
}

export async function findOrCreateAllocation(itemId, ownerId, session, undo) {
  const ownerType = ownerId ? "client" : "general";
  const ownerKey = ownerKeyFor(ownerId);
  let allocation = await withSession(StockAllocation.findOne({ item: itemId, ownerKey }), session);
  if (!allocation) {
    try {
      allocation = await createDoc(StockAllocation, { item: itemId, ownerType, ownerId, ownerKey, quantity: 0 }, session, undo);
    } catch (err) {
      if (err.code !== 11000) throw err;
      allocation = await withSession(StockAllocation.findOne({ item: itemId, ownerKey }), session);
    }
  }
  return allocation;
}

export const plainClient = (client) => (client ? { _id: client._id, id: client._id, companyName: client.companyName, isActive: client.isActive !== false } : null);

const idString = (v) => (v === undefined || v === null ? "" : String(v));

// One list row = one owner allocation of one item (the existing shape), extended
// with classification state, assignments and the low-stock flag.
export function serializeRow(item, allocation, client, { legacy = false, assignments = [], settings = null } = {}) {
  const quantity = allocation?.quantity ?? item.quantity ?? 0;
  const category = item.machineCategory ? resolveMachine(String(item.machineCategory)) : resolveMachine(item.machine);
  const assignedMachines = assignments.filter((a) => a.quantity > 0).map((a) => ({ assignmentId: a._id, machineId: a.machineId, serial: a.machineSerial, quantity: a.quantity }));
  const low = lowStockView(quantity, item.itemType || "Part", settings ?? {});
  return {
    _id: allocation?._id ?? item._id,
    id: allocation?._id ?? item._id,
    allocationId: allocation?._id ?? null,
    itemId: item._id,
    refNo: item.refNo,
    itemType: item.itemType || "Part",
    stockCode: item.stockCode || "",
    serialNumber: item.serialNumber,
    partNumber: item.partNumber || "",
    manufacturerPartNumber: item.partNumber || "",
    machinePart: item.machinePart,
    description: item.machinePart,
    machine: category?.name ?? item.machine,
    machineCategory: idString(item.machineCategory) || category?.id || "",
    // FSR-STO-060: consumables carry no classification at all.
    classification: item.itemType === "Consumable" ? null : (item.classification ?? null),
    classificationStatus: item.itemType === "Consumable" ? null : (item.classificationStatus ?? (item.classification ? "confirmed" : "pending_review")),
    quarantined: item.itemType !== "Consumable" && (item.classificationStatus === "pending_review" || !item.classification),
    ownerType: allocation?.ownerType ?? (client ? "client" : "general"),
    ownerId: allocation?.ownerId?._id ?? allocation?.ownerId ?? client?._id ?? null,
    client: plainClient(client),
    clientName: client?.companyName || "",
    quantity,
    assignedQuantity: allocation?.assignedQuantity ?? 0,
    assignedMachines,
    assignedMachineText: assignedMachines.map((a) => a.serial).join(", "),
    lowStock: low.low, lowStockLabel: low.label, lowStockThreshold: low.threshold,
    archived: item.isActive === false,
    supersededBy: item.supersededBy ?? null,
    createdAt: item.createdAt,
    updatedAt: allocation?.updatedAt ?? item.updatedAt,
    legacy: Boolean(legacy),
    needsStockCodeReview: !item.stockCode,
  };
}

export async function loadRows({ archived = false } = {}) {
  const settings = (await getSettings()).toObject();
  const items = await StoreItem.find({ isActive: archived ? false : { $ne: false } }).select("+quantity +client").sort({ createdAt: -1 }).lean();
  if (!items.length) return [];
  const itemIds = items.map((i) => i._id);
  const [allocations, assignments] = await Promise.all([
    StockAllocation.find({ item: { $in: itemIds } }).populate("ownerId", "companyName isActive").sort({ createdAt: -1 }).lean(),
    PartAssignment.find({ item: { $in: itemIds }, quantity: { $gt: 0 } }).lean(),
  ]);
  const byItem = new Map();
  for (const a of allocations) { const l = byItem.get(String(a.item)) ?? []; l.push(a); byItem.set(String(a.item), l); }
  const assignByAllocation = new Map();
  for (const a of assignments) { const l = assignByAllocation.get(String(a.allocation)) ?? []; l.push(a); assignByAllocation.set(String(a.allocation), l); }

  const rows = [];
  for (const item of items) {
    const list = byItem.get(String(item._id)) ?? [];
    if (list.length) {
      for (const allocation of list) rows.push(serializeRow(item, allocation, allocation.ownerId, { assignments: assignByAllocation.get(String(allocation._id)) ?? [], settings }));
      continue;
    }
    if (item.quantity !== undefined || item.client) {
      const client = item.client ? await Client.findById(item.client).select("companyName").lean() : null;
      rows.push(serializeRow(item, null, client, { legacy: true, settings }));
    } else if (archived) {
      rows.push(serializeRow(item, null, null, { settings }));
    }
  }
  return rows;
}

export const toObjectIdOrUndefined = (v) => (v && mongoose.isValidObjectId(String(v)) && !String(v).startsWith("seed:") ? new mongoose.Types.ObjectId(String(v)) : undefined);

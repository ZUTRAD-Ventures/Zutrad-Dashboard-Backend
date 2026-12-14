// Creating Store records: one registration (with optional assignment and up to 25
// consumable lines, all in one transaction) and the bulk path used by import
// commit. Both call the same validators (utils/storeValidation.js) so a rule means
// the same thing on a form and in a file. FSR-STO-001, 004, 029, 031, 034, 035, 036,
// 050, 052, 053, 057, 060, 061.
import mongoose from "mongoose";
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import StockItemHistory from "../models/StockItemHistory.js";
import PartAssignment from "../models/PartAssignment.js";
import Counter from "../models/Counter.js";
import Client from "../models/Client.js";
import { MAX_CONSUMABLE_LINES } from "../config/storePolicy.js";
import { lowStockView } from "../utils/lowStock.js";
import { normalizeStockCode } from "../utils/normalize.js";
import { checkSerialForMachine, counterNameFor, formatSerial, parseSerial, prefixForMachine, SerialError } from "../utils/serialFormat.js";
import { err, validateItemFields } from "../utils/storeValidation.js";
import { allocateSerials, reserveSerials, takenAmong } from "../utils/serial.js";
import { assignInTx } from "./assignments.js";
import { createDoc, fail, getSettings, hasOwn, ownerKeyFor, resolveOwnerId, serializeRow, sessionOptions, toObjectIdOrUndefined, withSession } from "./storeCore.js";

const firstError = (errors, prefix = "") => {
  const e = errors[0];
  return Object.assign(fail(400, `${prefix}${e.reason}`, e.code), { field: e.field, errors });
};

// FSR-STO-044: the server alone issues serials. A serial in ANY of these fields is an
// error (never silently ignored), on the part and on every consumable line.
export const CLIENT_SERIAL_FIELDS = Object.freeze(["serialNumber", "serial", "systemSerial", "serialNo", "serial_number", "legacySerialNumber"]);
export const assertNoClientSerial = (body, where = "") => {
  const hit = CLIENT_SERIAL_FIELDS.find((f) => body && Object.prototype.hasOwnProperty.call(body, f));
  if (hit) throw fail(400, `${where}Serial numbers are assigned by the server and cannot be submitted ("${hit}").`, "SERIAL_NOT_ALLOWED");
};

export const assertIssuanceOpen = async (session) => {
  const settings=await getSettings(session);
  if (!settings.serialMigration?.completedAt || settings.serialIssuanceBlocked) {
    throw fail(409, "New registrations are blocked until the legacy serial discrepancies are resolved by a Super Admin.", "SERIAL_ISSUANCE_BLOCKED"); // FSR-STO-051
  }
};

// Request body -> canonical input. Accepts the older field names too.
export const bodyToInput = (body) => ({
  itemType: body.itemType, stockCode: body.stockCode, description: body.description ?? body.machinePart,
  machine: body.machine ?? body.machineType, partNumber: body.manufacturerPartNumber ?? body.partNumber,
  classification: body.classification, quantity: body.openingQuantity ?? body.quantity,
});

export const parseItemBody = (body, { prefix = "", defaultMachine = "" } = {}) => {
  const { value, errors } = validateItemFields(bodyToInput(body), { defaultMachine });
  if (value.itemType === "Consumable" && (hasOwn(body, "partNumber") || hasOwn(body, "manufacturerPartNumber"))) {
    errors.unshift(err("Manufacturer Part Number", "CONSUMABLE_PART_NUMBER_NOT_ALLOWED", "Consumables cannot include a manufacturer part number."));
  }
  if (errors.length) throw firstError(errors, prefix);
  return value;
};

// Writes one item + allocation + opening movement (+ history, low-stock state).
async function persistItem(parsed, { userId, ownerId, serial, source }, session, undo, settings) {
  const taken = await takenAmong([serial], { session });
  if (taken.length) throw fail(409, `Serial "${serial}" is already in use.`, "SERIAL_DUPLICATE");
  await reserveSerials([{ serial, source, itemType: parsed.itemType.toLowerCase() }], { session, undo });
  const item = await createDoc(StoreItem, {
    itemType: parsed.itemType, stockCode: parsed.stockCode, serialNumber: serial, partNumber: parsed.partNumber,
    machinePart: parsed.description, machine: parsed.machine, machineCategory: toObjectIdOrUndefined(parsed.machineCategory),
    ...(parsed.itemType === "Part" ? { classification: parsed.classification } : {}),
    createdBy: userId, updatedBy: userId,
  }, session, undo);
  const low = lowStockView(parsed.quantity, parsed.itemType, settings);
  const allocation = await createDoc(StockAllocation, {
    item: item._id, ownerType: ownerId ? "client" : "general", ownerId, ownerKey: ownerKeyFor(ownerId), quantity: parsed.quantity,
    lowStock: { flagged: low.low, since: low.low ? new Date() : null }, // initial state is set silently: starting low is not a crossing
  }, session, undo);
  await createDoc(StockMovement, {
    item: item._id, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId, movementType: "opening",
    quantityChange: parsed.quantity, balanceBefore: 0, balanceAfter: parsed.quantity, reason: "Opening stock balance", createdBy: userId,
  }, session, undo);
  if (parsed.itemType === "Part") {
    await createDoc(StockItemHistory, { item: item._id, action: "classification_set", before: {}, after: { classification: parsed.classification }, changedFields: ["classification"], changedBy: userId }, session, undo); // FSR-STO-059
  }
  return { item, allocation };
}

const issueSerial = async (machine, session) => (await allocateSerials(machine, 1, { session }))[0];

// FSR-STO-001, 035, 036, 061
export async function createInventoryItem(body, userId, session, undo, ctx) {
  assertNoClientSerial(body);
  await assertIssuanceOpen(session);
  const parsed = parseItemBody(body);
  const settings = (await getSettings(session)).toObject();
  const lines = body.consumables === undefined ? [] : body.consumables;
  if (!Array.isArray(lines)) throw fail(400, "consumables must be a list.", "INVALID_CONSUMABLE_LINES");
  if (lines.length && parsed.itemType !== "Part") throw fail(400, "Consumable lines can only be added when registering a part.", "CONSUMABLE_LINES_NOT_ALLOWED");
  if (lines.length > MAX_CONSUMABLE_LINES) throw fail(400, `A part can have at most ${MAX_CONSUMABLE_LINES} consumable lines.`, "CONSUMABLE_LINES_LIMIT");
  if (body.assignment && parsed.itemType !== "Part") throw fail(400, "Consumables cannot be assigned to a machine.", "CONSUMABLE_NOT_ASSIGNABLE"); // FSR-STO-066

  lines.forEach((line, i) => assertNoClientSerial(line, `Consumable line ${i + 1}: `));
  const parsedLines = lines.map((line, i) => parseItemBody({
    itemType: "Consumable", stockCode: line?.stockCode, description: line?.description, quantity: line?.quantity ?? line?.openingQuantity,
    machine: line?.machine ?? parsed.machine, // machine type defaults from the part
    ...(line && hasOwn(line, "partNumber") ? { partNumber: line.partNumber } : {}),
    ...(line && line.classification ? { classification: line.classification } : {}),
  }, { prefix: `Consumable line ${i + 1}: ` }));

  // Stock codes must be unique inside the request and against the database.
  const keys = [parsed, ...parsedLines].map((p) => normalizeStockCode(p.stockCode));
  keys.forEach((k, i) => { if (keys.indexOf(k) !== i) throw fail(409, `${i === 0 ? "Stock code" : `Consumable line ${i}: stock code`} "${[parsed, ...parsedLines][i].stockCode}" is duplicated in this request.`, "DUPLICATE_STOCK_CODE"); });
  const clash = await withSession(StoreItem.findOne({ stockCodeKey: { $in: keys } }).select("+stockCodeKey stockCode"), session);
  if (clash) throw fail(409, `Stock code "${clash.stockCode}" is already registered.`, "DUPLICATE_STOCK_CODE");
  const ownerId = await resolveOwnerId(body.ownerId ?? body.clientId ?? body.client, session);

  const { item, allocation } = await persistItem(parsed, { userId, ownerId, serial: await issueSerial(parsed.machine, session), source: "generated" }, session, undo, settings);
  let finalAllocation = allocation;
  if (body.assignment) {
    const result = await assignInTx({ item, allocation, machine: body.assignment, quantity: body.assignment.quantity, userId }, session, undo, ctx);
    finalAllocation = result.allocation;
  }
  const consumables = [];
  for (const line of parsedLines) {
    const made = await persistItem(line, { userId, ownerId, serial: await issueSerial(line.machine, session), source: "generated" }, session, undo, settings);
    consumables.push(made);
  }
  const client = ownerId ? await withSession(Client.findById(ownerId).select("companyName isActive").lean(), session) : null;
  const assignments = body.assignment ? await withSession(PartAssignment.find({ allocation: allocation._id }).lean(), session) : [];
  const row = serializeRow(item.toObject(), finalAllocation.toObject?.() ?? finalAllocation, client, { assignments, settings });
  if (consumables.length) row.consumables = consumables.map((c) => serializeRow(c.item.toObject(), c.allocation.toObject(), client, { settings }));
  return { row, allocationIds: [finalAllocation._id, ...consumables.map((c) => c.allocation._id)] };
}

// ── import commit ────────────────────────────────────────────────────────────
// rows: validated import rows ({ rowNumber, data }). Runs inside the caller's
// transaction; any error aborts the lot (FSR-STO-020).
export async function commitImportRows(rows, userId, session, undo, ctx) {
  await assertIssuanceOpen(session);
  const settings = (await getSettings(session)).toObject();
  const opts = sessionOptions(session);

  // FSR-STO-050 / 052 / 053: raise each sequence to the highest serial present, then
  // reserve ONE contiguous block per prefix for blank rows, handed out in file order.
  // Rows that JOIN an item registered by an earlier row (same new SKU, different owner) own no serial.
  const registering = rows.filter((r) => !r.data.joinsRow);
  const prefixes = new Set(registering.map((r) => prefixForMachine(r.data.machine)));
  const serialOf = new Map();
  for (const prefix of prefixes) {
    const mine = registering.filter((r) => prefixForMachine(r.data.machine) === prefix);
    const explicit = mine.filter((r) => r.data.serial);
    const blanks = mine.filter((r) => !r.data.serial);
    const name = counterNameFor(prefix);
    const previous = (await withSession(Counter.findById(name).lean(), session))?.seq ?? 0;
    if (undo) undo.push(() => Counter.collection.updateOne({ _id: name }, { $set: { seq: previous } }));
    const highest = explicit.reduce((m, r) => Math.max(m, parseSerial(r.data.serial)?.seq ?? 0), 0);
    if (highest) await Counter.findOneAndUpdate({ _id: name }, { $max: { seq: highest } }, { upsert: true, new: true, ...opts });
    for (const r of explicit) serialOf.set(r.rowNumber, r.data.serial);
    if (blanks.length) {
      let claimed = null;
      for (let attempt = 0; attempt < 5 && !claimed; attempt += 1) {
        const doc = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: blanks.length } }, { upsert: true, new: true, ...opts });
        const candidates = blanks.map((_, i) => formatSerial(prefix, doc.seq - blanks.length + 1 + i));
        if (!(await takenAmong(candidates, { session })).length) claimed = candidates; // a taken number means the block is not clean: claim another
      }
      if (!claimed) throw fail(409, "Could not reserve a contiguous block of serials. Please try again.", "SERIAL_BLOCK_FAILED");
      blanks.forEach((r, i) => serialOf.set(r.rowNumber, claimed[i]));
    }
  }

  const finals = [...serialOf.values()];
  if (new Set(finals).size !== finals.length) throw fail(409, "The import would issue the same serial twice.", "SERIAL_DUPLICATE");
  const taken = await takenAmong(finals, { session });
  if (taken.length) throw fail(409, `Serial "${taken[0]}" is already in use.`, "SERIAL_DUPLICATE");
  await reserveSerials(registering.map((r) => ({ serial: serialOf.get(r.rowNumber), source: r.data.serial ? "import" : "generated", itemType: r.data.itemType.toLowerCase() })), { session, undo });

  const now = new Date();
  const docs = { items: [], allocations: [], movements: [], history: [], assignments: [] };
  const created = [];
  const itemIdByRow = new Map();
  for (const r of rows) {
    const d = r.data;
    const joined = Boolean(d.joinsRow);
    const itemId = joined ? itemIdByRow.get(d.joinsRow) : new mongoose.Types.ObjectId();
    if (!itemId) throw fail(409, `Row ${r.rowNumber} joins row ${d.joinsRow}, which is not part of this import.`, "IMPORT_CONFLICT");
    itemIdByRow.set(r.rowNumber, itemId);
    const allocationId = new mongoose.Types.ObjectId();
    const serial = joined ? serialOf.get(d.joinsRow) : serialOf.get(r.rowNumber);
    const assignedQty = d.assigned ? 1 : 0;
    const available = d.quantity - assignedQty;
    const low = lowStockView(available, d.itemType, settings);
    if (!joined) docs.items.push({ _id: itemId, itemType: d.itemType, stockCode: d.stockCode, serialNumber: serial, partNumber: d.partNumber, machinePart: d.description, machine: d.machine, machineCategory: toObjectIdOrUndefined(d.machineCategory), ...(d.itemType === "Part" ? { classification: d.classification, classificationStatus: "confirmed" } : {}), createdBy: userId, updatedBy: userId });
    docs.allocations.push({ _id: allocationId, item: itemId, ownerType: d.ownerId ? "client" : "general", ownerId: d.ownerId ? new mongoose.Types.ObjectId(d.ownerId) : null, ownerKey: ownerKeyFor(d.ownerId), quantity: available, assignedQuantity: assignedQty, lowStock: { flagged: low.low, since: low.low ? now : null } });
    const ownerFields = { item: itemId, allocation: allocationId, ownerType: d.ownerId ? "client" : "general", ownerId: d.ownerId ? new mongoose.Types.ObjectId(d.ownerId) : null, createdBy: userId };
    docs.movements.push({ ...ownerFields, movementType: "opening", quantityChange: d.quantity, balanceBefore: 0, balanceAfter: d.quantity, reason: "Opening stock balance (import)" });
    if (d.assigned) {
      const assignmentId = new mongoose.Types.ObjectId();
      docs.assignments.push({ _id: assignmentId, item: itemId, allocation: allocationId, client: new mongoose.Types.ObjectId(d.assigned.clientId), machineId: new mongoose.Types.ObjectId(d.assigned.machineId), machineSerial: d.assigned.serial, machineCategory: d.machineCategory, quantity: 1, createdBy: userId });
      docs.movements.push({ ...ownerFields, movementType: "assignment", quantityChange: -1, balanceBefore: d.quantity, balanceAfter: available, machine: { machineId: new mongoose.Types.ObjectId(d.assigned.machineId), serial: d.assigned.serial, client: new mongoose.Types.ObjectId(d.assigned.clientId) }, assignment: assignmentId, reason: `Assigned to machine ${d.assigned.serial} (import)` });
    }
    if (d.itemType === "Part" && !joined) docs.history.push({ item: itemId, action: "classification_set", before: {}, after: { classification: d.classification }, changedFields: ["classification"], changedBy: userId });
    created.push({ rowNumber: r.rowNumber, itemId, allocationId, serialNumber: serial });
  }
  const insert = async (Model, list) => {
    if (!list.length) return;
    await ctx?.step?.(`import-insert-${Model.modelName}`);
    await Model.insertMany(list, { ordered: true, ...opts });
    if (undo) undo.push(() => Model.collection.deleteMany({ _id: { $in: list.map((x) => x._id).filter(Boolean) } }));
  };
  await insert(StoreItem, docs.items);
  await insert(StockAllocation, docs.allocations);
  await insert(PartAssignment, docs.assignments);
  await insert(StockMovement, docs.movements);
  if (docs.history.length) {
    const inserted = await StockItemHistory.insertMany(docs.history, { ordered: true, ...opts });
    if (undo) undo.push(() => StockItemHistory.collection.deleteMany({ _id: { $in: inserted.map((x) => x._id) } }));
  }
  return { created, allocationIds: docs.allocations.map((a) => a._id) };
}

export { SerialError, checkSerialForMachine };

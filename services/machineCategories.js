// Machine master data (FSR-STO-005, 021, 028, 054, 055, 056): add, rename,
// alias and deactivate machine categories without a code change. The DB is the
// source of truth; utils/machineCatalog.js is the fast in-memory copy that the
// rest of the code reads. Every write ends with refreshCatalog().
import mongoose from "mongoose";
import MachineCategory from "../models/MachineCategory.js";
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import PartAssignment from "../models/PartAssignment.js";
import SerialReservation from "../models/SerialReservation.js";
import Counter from "../models/Counter.js";
import Client from "../models/Client.js";
import AuditLog from "../models/AuditLog.js";
import { MACHINE_REGISTRY } from "../config/machineTypes.js";
import { catalogKey, loadCatalog, resolveMachine } from "../utils/machineCatalog.js";
import { counterNameFor } from "../utils/serialFormat.js";
import { fail } from "./storeCore.js";
import { owedUnitsBySerial } from "./owed.js";
import { isMachineActive } from "../utils/assignmentRules.js";

const labelKeys = (name, aliases) => [...new Set([name, ...aliases.map((a) => a.value ?? a)].map(catalogKey))];
const toAlias = (value) => ({ value: String(value).trim(), key: catalogKey(value) });

export const refreshCatalog = async () => {
  const docs = await MachineCategory.find({}).sort({ createdAt: 1, _id: 1 }).lean();
  if (!docs.length) return null; // leave the seeded fallback in place
  loadCatalog(docs.map((d) => ({ id: d._id, name: d.name, prefix: d.prefix, aliases: d.aliases.map((a) => a.value), isActive: d.isActive })));
  return docs;
};

// Called at start-up. Seeds the table once; afterwards only reads it.
export const ensureMachineCategories = async () => {
  if ((await MachineCategory.estimatedDocumentCount()) === 0) {
    const docs = MACHINE_REGISTRY.map((m) => ({ name: m.machine, nameKey: catalogKey(m.machine), prefix: m.prefix, aliases: m.aliases.map(toAlias), labelKeys: labelKeys(m.machine, m.aliases), isActive: true }));
    try { await MachineCategory.insertMany(docs, { ordered: true }); } catch (e) { if (e.code !== 11000 && !e.writeErrors) throw e; }
  }
  // Legacy spellings on existing data stay valid: add them as aliases of the matching category once.
  return refreshCatalog();
};

const serialize = (d) => ({ id: String(d._id), name: d.name, prefix: d.prefix, aliases: d.aliases.map((a) => a.value), isActive: d.isActive, createdAt: d.createdAt, updatedAt: d.updatedAt });
export const listCategories = async () => (await MachineCategory.find({}).sort({ createdAt: 1, _id: 1 }).lean()).map(serialize);

const checkPrefix = (raw) => {
  const prefix = String(raw ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2,4}$/.test(prefix)) throw fail(400, "Serial prefix must be two to four letters.", "INVALID_PREFIX"); // FSR-STO-054
  return prefix;
};
const checkLabels = async (labels, ownId = null) => {
  for (const label of labels) {
    const key = catalogKey(label);
    if (!key || String(label).trim().length < 2 || String(label).trim().length > 100) throw fail(400, "Names and aliases must be 2 to 100 characters.", "INVALID_NAME");
    const clash = await MachineCategory.findOne({ labelKeys: key, ...(ownId ? { _id: { $ne: ownId } } : {}) }).select("name").lean();
    if (clash) throw fail(409, `"${label}" is already used by machine category "${clash.name}".`, "MACHINE_LABEL_TAKEN");
  }
};
const audit = (action, doc, actor, details = {}) => AuditLog.create({ action, entity: "machine_category", entityId: String(doc._id), actor, details: { name: doc.name, prefix: doc.prefix, ...details } });

// FSR-STO-055: a Super Admin sets the prefix when adding a category; it issues from 0001.
export const createCategory = async ({ name, prefix, aliases = [] }, actor) => {
  const cleanName = String(name ?? "").trim();
  const cleanPrefix = checkPrefix(prefix);
  const cleanAliases = (Array.isArray(aliases) ? aliases : []).map((a) => String(a).trim()).filter(Boolean);
  await checkLabels([cleanName, ...cleanAliases]);
  if (new Set([cleanName, ...cleanAliases].map(catalogKey)).size !== cleanAliases.length + 1) throw fail(400, "A name or alias is repeated.", "INVALID_NAME");
  if (await MachineCategory.exists({ prefix: cleanPrefix })) throw fail(409, `Serial prefix ${cleanPrefix} is already used by another machine category.`, "PREFIX_TAKEN");
  // A prefix that old, unconverted serials already start with would collide with them.
  if (await StoreItem.exists({ serialNumber: new RegExp(`^${cleanPrefix}-`) })) throw fail(409, `Prefix ${cleanPrefix} is already used by existing serial numbers.`, "PREFIX_IN_USE");
  let doc;
  try {
    doc = await MachineCategory.create({ name: cleanName, nameKey: catalogKey(cleanName), prefix: cleanPrefix, aliases: cleanAliases.map(toAlias), labelKeys: labelKeys(cleanName, cleanAliases), createdBy: actor, updatedBy: actor });
  } catch (e) {
    if (e.code === 11000) throw fail(409, `Serial prefix ${cleanPrefix} (or a name) is already in use.`, "PREFIX_TAKEN");
    throw e;
  }
  await Counter.updateOne({ _id: counterNameFor(cleanPrefix) }, { $setOnInsert: { seq: 0 } }, { upsert: true });
  await refreshCatalog();
  await audit("machine_category_created", doc, actor);
  return serialize(doc);
};

const prefixInUse = async (prefix) =>
  Boolean(await SerialReservation.exists({ prefix })) || Boolean(await StoreItem.exists({ serialNumber: new RegExp(`^${prefix}-`) }));

// Rename (the old name becomes an alias so nothing breaks), add/remove aliases,
// and change the prefix only while no serial uses it (FSR-STO-056).
export const updateCategory = async (id, { name, addAliases = [], removeAliases = [], prefix }, actor) => {
  const doc = await MachineCategory.findById(id);
  if (!doc) throw fail(404, "Machine category not found.");
  const before = serialize(doc);
  if (prefix !== undefined && String(prefix).trim().toUpperCase() !== doc.prefix) {
    const next = checkPrefix(prefix);
    if (await prefixInUse(doc.prefix)) throw fail(409, `Prefix ${doc.prefix} is already used by issued serials and can no longer be changed.`, "PREFIX_IMMUTABLE"); // FSR-STO-056
    if (await MachineCategory.exists({ prefix: next, _id: { $ne: doc._id } })) throw fail(409, `Serial prefix ${next} is already in use.`, "PREFIX_TAKEN");
    await Counter.deleteOne({ _id: counterNameFor(doc.prefix), seq: 0 });
    await Counter.updateOne({ _id: counterNameFor(next) }, { $setOnInsert: { seq: 0 } }, { upsert: true });
    doc.prefix = next;
  }
  const newAliases = (Array.isArray(addAliases) ? addAliases : []).map((a) => String(a).trim()).filter(Boolean);
  let aliasList = doc.aliases.map((a) => a.value);
  if (name !== undefined && catalogKey(name) !== catalogKey(doc.name)) {
    const nextName = String(name).trim();
    await checkLabels([nextName], doc._id);
    aliasList = aliasList.filter((a) => catalogKey(a) !== catalogKey(nextName));
    aliasList.push(doc.name); // the previous name keeps resolving
    doc.name = nextName; doc.nameKey = catalogKey(nextName);
  }
  await checkLabels(newAliases, doc._id);
  for (const a of newAliases) if (!aliasList.some((x) => catalogKey(x) === catalogKey(a)) && catalogKey(a) !== catalogKey(doc.name)) aliasList.push(a);
  const drop = new Set((Array.isArray(removeAliases) ? removeAliases : []).map(catalogKey));
  aliasList = aliasList.filter((a) => !drop.has(catalogKey(a)));
  doc.aliases = aliasList.map(toAlias);
  doc.labelKeys = labelKeys(doc.name, aliasList);
  doc.updatedBy = actor;
  try { await doc.save(); } catch (e) { if (e.code === 11000) throw fail(409, "A name, alias or prefix is already in use.", "MACHINE_LABEL_TAKEN"); throw e; }
  await refreshCatalog();
  await audit("machine_category_updated", doc, actor, { before, after: serialize(doc) });
  return serialize(doc);
};

// FSR-STO-028: what stops a category being disabled.
export const deactivationBlockers = async (id) => {
  const doc = await MachineCategory.findById(id).lean();
  if (!doc) throw fail(404, "Machine category not found.");
  const items = await StoreItem.find({ machineCategory: doc._id, isActive: { $ne: false } }).select("serialNumber").lean();
  const legacy = await StoreItem.find({ machineCategory: { $exists: false }, isActive: { $ne: false } }).select("serialNumber machine").lean();
  const itemIds = [...items, ...legacy.filter((i) => resolveMachine(i.machine)?.id === String(doc._id))];
  const ids = itemIds.map((i) => i._id);
  const serials = new Set(itemIds.map((i) => i.serialNumber));
  const [stock, assignments] = await Promise.all([
    StockAllocation.countDocuments({ item: { $in: ids }, $or: [{ quantity: { $gt: 0 } }, { assignedQuantity: { $gt: 0 } }] }),
    PartAssignment.countDocuments({ item: { $in: ids }, quantity: { $gt: 0 } }),
  ]);
  const owed = [...(await owedUnitsBySerial()).entries()].filter(([serial, qty]) => serials.has(serial) && qty > 0).length;
  const clients = await Client.find({ isActive: { $ne: false }, "machines.0": { $exists: true } }).select("machines isActive").lean();
  let activeClientMachines = 0;
  for (const c of clients) for (const m of c.machines) if (resolveMachine(m.machine)?.id === String(doc._id) && isMachineActive(m, c)) activeClientMachines += 1;
  const blockers = [];
  if (stock) blockers.push({ code: "ACTIVE_STOCK", count: stock, reason: `${stock} stock allocation(s) still hold units.` });
  if (assignments) blockers.push({ code: "ACTIVE_ASSIGNMENTS", count: assignments, reason: `${assignments} machine assignment(s) are active.` });
  if (owed) blockers.push({ code: "OUTSTANDING_DEBT", count: owed, reason: `${owed} item(s) have outstanding owed stock.` });
  if (activeClientMachines) blockers.push({ code: "ACTIVE_CLIENT_MACHINES", count: activeClientMachines, reason: `${activeClientMachines} active client machine(s) use this type.` });
  return blockers;
};

export const setCategoryActive = async (id, isActive, actor) => {
  const doc = await MachineCategory.findById(id);
  if (!doc) throw fail(404, "Machine category not found.");
  if (doc.isActive === isActive) return serialize(doc);
  if (!isActive) {
    const blockers = await deactivationBlockers(id);
    if (blockers.length) throw Object.assign(fail(409, `This category cannot be deactivated yet: ${blockers.map((b) => b.reason).join(" ")}`, "CATEGORY_IN_USE"), { blockers });
  }
  doc.isActive = isActive; doc.deactivatedAt = isActive ? null : new Date(); doc.updatedBy = actor;
  await doc.save();
  await refreshCatalog(); // historical references keep their stable id: nothing else is rewritten
  await audit(isActive ? "machine_category_reactivated" : "machine_category_deactivated", doc, actor);
  return serialize(doc);
};

// Multi-instance safety: re-read the table at most every `ttlMs`.
let lastRefresh = 0;
export const refreshCatalogIfStale = async (ttlMs = 30000) => {
  if (Date.now() - lastRefresh < ttlMs) return;
  lastRefresh = Date.now();
  await refreshCatalog().catch(() => {});
};
export const markCatalogFresh = () => { lastRefresh = Date.now(); };
export const isValidCategoryId = (v) => mongoose.isValidObjectId(String(v));

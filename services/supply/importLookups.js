// NFSR-SUP-018: validating 500 rows must not run 500+ database round trips.
// validateImport used to call findClient / StoreItem.find / StockAllocation.find /
// PartAssignment.findById once per row. This module reads every distinct client,
// item and machine assignment the sheet mentions in a handful of batched queries
// (one per collection), then answers the same lookups from memory with the same
// rules as before (exact, case-insensitive match; unique result required).
import Client from "../../models/Client.js";
import StoreItem from "../../models/StoreItem.js";
import StockAllocation from "../../models/StockAllocation.js";
import PartAssignment from "../../models/PartAssignment.js";
import { exactCI, isObjectIdString } from "../../utils/normalize.js";

const lower = (s) => String(s ?? "").trim().toLowerCase();
const text = (v) => (typeof v === "string" ? v.trim() : "");
const idKey = (v) => String(v ?? "");

const defaultStore = {
  clients: (ids, names) => Client.find({ $or: [...(ids.length ? [{ _id: { $in: ids } }] : []), ...(names.length ? [{ companyName: { $in: names.map(exactCI) } }] : [])] }).select("_id companyName").lean(),
  items: (codes) => StoreItem.find({ $or: [{ serialNumber: { $in: codes.map(exactCI) } }, { stockCode: { $in: codes.map(exactCI) } }] }).lean(),
  allocations: (itemIds) => StockAllocation.find({ item: { $in: itemIds } }).lean(),
  assignments: (ids) => PartAssignment.find({ _id: { $in: ids } }).populate("item").lean(),
};

export async function prefetchImportLookups(rows, store = defaultStore) {
  const stats = { queries: 0 };
  const q = async (fn, ...args) => { stats.queries++; return fn(...args); };

  // what the sheet refers to
  const clientRefs = new Set(), codes = new Set(), assignmentIds = new Set();
  for (const r of rows) {
    clientRefs.add(text(r.recipient));
    const source = lower(r.source).replace(/ /g, "_");
    if (source === "other_client") clientRefs.add(text(r["taken from"]));
    if (source === "machine") { if (isObjectIdString(r["taken from"] ?? "")) assignmentIds.add(String(r["taken from"])); }
    else if (text(r["serial or stock code"])) codes.add(text(r["serial or stock code"]));
  }
  clientRefs.delete("");
  const ids = [...clientRefs].filter(isObjectIdString);
  // every ref is also tried as a company name: an id-looking text matching no client id may still be a name (same fallback as findClient)
  const clients = clientRefs.size ? await q(store.clients, ids, [...clientRefs]) : [];
  const items = codes.size ? await q(store.items, [...codes]) : [];
  const assignments = assignmentIds.size ? await q(store.assignments, [...assignmentIds]) : [];
  const itemIds = [...new Set(items.map((i) => idKey(i._id)))];
  const allocations = itemIds.length ? await q(store.allocations, items.map((i) => i._id)) : [];

  const clientById = new Map(clients.map((c) => [idKey(c._id), c]));
  const clientByName = new Map(); for (const c of clients) if (!clientByName.has(lower(c.companyName))) clientByName.set(lower(c.companyName), c);
  const assignmentById = new Map(assignments.map((a) => [idKey(a._id), a]));
  const allocByItem = new Map(); for (const a of allocations) { const k = idKey(a.item); if (!allocByItem.has(k)) allocByItem.set(k, []); allocByItem.get(k).push(a); }

  return {
    stats,
    client: (ref) => { const t = text(ref); if (!t) return null; return (isObjectIdString(t) ? clientById.get(t.toLowerCase()) : null) || clientByName.get(lower(t)) || null; },
    items: (code) => { const c = lower(code); return items.filter((i) => lower(i.serialNumber) === c || lower(i.stockCode) === c).slice(0, 2); },
    allocations: (itemId, ownerType, ownerId) => (allocByItem.get(idKey(itemId)) ?? []).filter((a) => a.ownerType === ownerType && idKey(a.ownerId) === idKey(ownerId)).slice(0, 2),
    assignment: (id) => assignmentById.get(idKey(id)) ?? null,
  };
}

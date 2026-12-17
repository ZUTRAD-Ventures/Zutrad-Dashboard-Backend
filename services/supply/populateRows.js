// NFSR-SUP-004: the history/export list used Mongoose populate on 8 paths for every row (~560 ms of ~1 s at 10,000
// supplies). This does the same job with one batched $in query per collection and plain Map lookups, producing the same
// shapes populate produced (selected fields + _id; null when the referenced document is missing).
import User from "../../models/User.js";
import Client from "../../models/Client.js";
import StoreItem from "../../models/StoreItem.js";
import SupplyApproval from "../../models/SupplyApproval.js";
import Supply from "../../models/Supply.js";

const defaultModels = {
  users: (ids) => User.find({ _id: { $in: ids } }).select("firstName surname").lean(),
  clients: (ids) => Client.find({ _id: { $in: ids } }).select("companyName").lean(),
  items: (ids) => StoreItem.find({ _id: { $in: ids } }).select("machinePart serialNumber quantity").lean(),
  approvals: (ids) => SupplyApproval.find({ _id: { $in: ids } }).select("status requestedBy decidedBy decidedAt refNo").lean(),
  supplies: (ids) => Supply.find({ _id: { $in: ids } }).select("refNo").lean(),
};
const key = (v) => String(v?._id ?? v);
const collect = (set, v) => { if (v) set.add(key(v)); };
const byId = (docs) => new Map(docs.map((d) => [String(d._id), d]));
const swap = (map, v) => (v ? map.get(key(v)) ?? null : v);

export async function populateHistoryRows(rows, M = defaultModels) {
  const userIds = new Set(), clientIds = new Set(), itemIds = new Set(), approvalIds = new Set(), supplyIds = new Set();
  for (const r of rows) {
    collect(userIds, r.user); collect(clientIds, r.client); collect(clientIds, r.takenFrom); collect(itemIds, r.storeItem);
    collect(approvalIds, r.approval); collect(supplyIds, r.replaces); collect(supplyIds, r.replacedBy);
    for (const l of r.lines ?? []) collect(clientIds, l.takenFrom);
  }
  const list = (s) => [...s];
  const [clients, items, approvals, supplies] = await Promise.all([
    clientIds.size ? M.clients(list(clientIds)) : [], itemIds.size ? M.items(list(itemIds)) : [],
    approvalIds.size ? M.approvals(list(approvalIds)) : [], supplyIds.size ? M.supplies(list(supplyIds)) : [],
  ]);
  for (const a of approvals) collect(userIds, a.decidedBy);
  const users = userIds.size ? await M.users(list(userIds)) : [];
  const U = byId(users), C = byId(clients), I = byId(items), A = byId(approvals), S = byId(supplies);
  // approvals carry a populated decidedBy (same copy of each approval is shared by rows that point at it)
  const approvalOut = new Map([...A].map(([id, a]) => [id, { ...a, decidedBy: swap(U, a.decidedBy) }]));
  for (const r of rows) {
    r.user = swap(U, r.user); r.client = swap(C, r.client); r.takenFrom = swap(C, r.takenFrom); r.storeItem = swap(I, r.storeItem);
    r.approval = swap(approvalOut, r.approval); r.replaces = swap(S, r.replaces); r.replacedBy = swap(S, r.replacedBy);
    if (r.lines) for (const l of r.lines) l.takenFrom = swap(C, l.takenFrom);
  }
  return rows;
}

// Owed stock read model (FSR-STO-024, 026). One aggregation over the existing
// SupplyLedger, used by Supply AND Store so both always show the same numbers.
import SupplyLedger from "../models/SupplyLedger.js";
import Client from "../models/Client.js";
import StoreItem from "../models/StoreItem.js";
import { resolveMachine } from "../utils/machineCatalog.js";
import { withId } from "../utils/normalize.js";

// Grouped totals per (client, serial). total < 0 means stock is owed.
export const ledgerGroups = async () =>
  SupplyLedger.aggregate([
    { $sort: { createdAt: 1 } },
    { $group: { _id: { client: "$client", serialNumber: "$serialNumber", sourceAllocation:{$ifNull:["$sourceAllocation",null]},machineAssignment:{$ifNull:["$machineAssignment",null]} },sourceMachineSerial:{$last:"$sourceMachineSerial"}, total: { $sum: "$qtyChange" }, goodsSupplied: { $last: "$goodsSupplied" },
        lastTakenAt: { $max: { $cond: [{ $eq: ["$type", "borrowed_out"] }, "$createdAt", null] } },
        firstTakenAt: { $min: { $cond: [{ $eq: ["$type", "borrowed_out"] }, "$createdAt", null] } },
        lastEventAt: { $max: "$createdAt" } } },
  ]);

// Existing /supply/owed shape (unchanged contract): only groups below zero.
export const outstandingRows = async () => {
  const groups = (await ledgerGroups()).filter((g) => g.total < 0).sort((a, b) => new Date(b.lastTakenAt ?? 0) - new Date(a.lastTakenAt ?? 0));
  const rows = groups.map((g) => ({ client: g._id.client, serialNumber: g._id.serialNumber,sourceAllocation:g._id.sourceAllocation,machineAssignment:g._id.machineAssignment,sourceMachineSerial:g.sourceMachineSerial, goodsSupplied: g.goodsSupplied, lastTakenAt: g.lastTakenAt, owed: -g.total }));
  await Client.populate(rows, { path: "client", select: "companyName" });
  return rows.filter((r) => r.client).map((r) => ({ ...r, client: withId(r.client.toObject?.() ?? r.client) }));
};

// serial -> total units owed across all clients (used by summary cards and archive checks).
export const owedUnitsBySerial = async () => {
  const map = new Map();
  for (const g of await ledgerGroups()) if (g.total < 0) map.set(g._id.serialNumber, (map.get(g._id.serialNumber) ?? 0) + -g.total);
  return map;
};

// FSR-STO-024 filters. DECISION: the ledger records client + serial only, so
// "machine" filters by the part's machine TYPE, not an individual client machine.
export const owedView = async (filters = {}) => {
  const groups = await ledgerGroups();
  const serials = [...new Set(groups.map((g) => g._id.serialNumber))];
  const items = await StoreItem.find({ serialNumber: { $in: serials } }).select("serialNumber stockCode machinePart machine machineCategory itemType").lean();
  const bySerial = new Map(items.map((i) => [i.serialNumber, i]));
  const clients = new Map((await Client.find({ _id: { $in: groups.map((g) => g._id.client) } }).select("companyName").lean()).map((c) => [String(c._id), c]));
  const from = filters.from ? new Date(filters.from) : null;
  const to = filters.to ? new Date(filters.to) : null;
  const q = String(filters.part ?? "").trim().toLowerCase();
  const machine = filters.machine ? resolveMachine(filters.machine) : null;
  const rows = [];
  for (const g of groups) {
    const item = bySerial.get(g._id.serialNumber);
    const client = clients.get(String(g._id.client));
    if (!client) continue;
    const owed = Math.max(0, -g.total);
    const status = owed > 0 ? "outstanding" : "settled";
    const category = item ? (item.machineCategory ? resolveMachine(String(item.machineCategory)) : resolveMachine(item.machine)) : null;
    const row = { clientId: String(g._id.client), clientName: client.companyName, serialNumber: g._id.serialNumber, sourceAllocation:g._id.sourceAllocation,machineAssignment:g._id.machineAssignment,sourceMachineSerial:g.sourceMachineSerial,stockCode: item?.stockCode ?? "", part: item?.machinePart ?? g.goodsSupplied, machine: category?.name ?? "", machineCategory: category?.id ?? "", owed, status, lastTakenAt: g.lastTakenAt, lastEventAt: g.lastEventAt };
    if (filters.client && ![row.clientId, row.clientName.toLowerCase()].includes(String(filters.client).toLowerCase())) continue;
    if (machine && category?.id !== machine.id) continue;
    if (q && ![row.serialNumber, row.stockCode, row.part].some((v) => String(v).toLowerCase().includes(q))) continue;
    if (filters.status && filters.status !== "all" && row.status !== filters.status) continue;
    const when = row.lastTakenAt ? new Date(row.lastTakenAt) : null;
    if ((from || to) && !when) continue;
    if (from && when < from) continue;
    if (to && when > to) continue;
    rows.push(row);
  }
  rows.sort((a, b) => new Date(b.lastTakenAt ?? 0) - new Date(a.lastTakenAt ?? 0) || a.serialNumber.localeCompare(b.serialNumber));
  return { rows, totalOwed: rows.reduce((s, r) => s + r.owed, 0) };
};

// Units currently owed to clients for ONE serial (0 when nothing is outstanding).
export const owedForSerial = async (serial, session = null) => {
  let agg = SupplyLedger.aggregate([{ $match: { serialNumber: String(serial).toUpperCase() } }, { $group: { _id:{client:"$client",sourceAllocation:{$ifNull:["$sourceAllocation",null]},machineAssignment:{$ifNull:["$machineAssignment",null]}}, total: { $sum: "$qtyChange" } } }, { $match: { total: { $lt: 0 } } }]);
  if (session) agg = agg.session(session);
  return (await agg).reduce((s, g) => s - g.total, 0);
};

// Debt is attributed to the actual owed allocation, not every row for a serial.
export async function owedUnitsByAllocation(){
  const map=new Map();for(const g of await ledgerGroups())if(g.total<0&&g._id.sourceAllocation){const id=String(g._id.sourceAllocation);map.set(id,(map.get(id)??0)-g.total);}return map;
}

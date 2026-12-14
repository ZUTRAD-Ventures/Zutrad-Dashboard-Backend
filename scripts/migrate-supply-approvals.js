// One-off, safe to run twice. Brings data saved BEFORE the approval workflow into the new shape:
//   1. every old Supply entry gets one posted line (copied from its flat fields) and status "posted";
//   2. every old borrow in the ledger becomes an Obligation. Old repayments were recorded per
//      client + serial number, so they are applied to the oldest borrow first.
// Old repayments cannot be reversed individually (they have no linked stock movement).
//   npm run migrate:supply          (add -- --dry-run to only print what would change)
import mongoose from "mongoose";
import dotenv from "dotenv";
import Supply from "../models/Supply.js";
import StoreItem from "../models/StoreItem.js";
import SupplyLedger from "../models/SupplyLedger.js";
import Obligation from "../models/Obligation.js";
import { allocateFifo } from "../utils/supplyRules.js";
import { normalizeSerial } from "../utils/normalize.js";

dotenv.config();
const dry = process.argv.includes("--dry-run");
await mongoose.connect(process.env.MONGO_URI);

let entries = 0;
for (const s of await Supply.collection.find({ $or: [{ lines: { $exists: false } }, { lines: { $size: 0 } }] }).toArray()) {
  const item = s.storeItem ? await StoreItem.findById(s.storeItem).lean() : null;
  const key = s.supplyDateKey || (s.supplyDate ? new Date(s.supplyDate).toISOString().slice(0, 10) : "");
  const line = {
    _id: new mongoose.Types.ObjectId(), storeItem: s.storeItem ?? item?._id ?? null, serialNumber: s.serialNumber ?? "",
    itemType: item?.itemType ?? "part", stockCode: item?.refNo ?? "",
    partNumber: item?.itemType === "consumable" ? "" : item?.partNumber ?? "", goodsSupplied: s.goodsSupplied ?? "", machine: item?.machine ?? "", quantity: s.quantity ?? 1,
    sourceOwner: null, takenFrom: s.takenFrom ?? null, transferNote: s.transferNote ?? "", status: "posted",
    postedAt: s.createdAt ?? null, movement: null, obligation: null, reversedAt: null, reversal: null, stockRestored: null,
  };
  entries++;
  if (!dry) await Supply.collection.updateOne({ _id: s._id }, { $set: { lines: [line], status: "posted", supplyDateKey: key, postedAt: s.createdAt ?? null } });
}

let obligations = 0;
const rows = await SupplyLedger.find({ obligation: null }).sort({ createdAt: 1 }).lean();
const groups = new Map();
for (const r of rows) {
  const k = `${r.client}|${normalizeSerial(r.serialNumber)}`;
  (groups.get(k) ?? groups.set(k, []).get(k)).push(r);
}
for (const [, list] of groups) {
  // already converted by an earlier run (old ledger rows are never edited, so check the obligations)
  if (await Obligation.exists({ legacy: true, sourceClient: list[0].client, serialNumber: normalizeSerial(list[0].serialNumber) })) continue;
  const borrows = [];
  let settled = 0;
  for (const r of list) {
    if (r.type === "borrowed_out") borrows.push({ row: r, quantity: -r.qtyChange });
    else if (r.type === "settled") settled += r.qtyChange;
    else if (r.type === "reversed") settled += r.qtyChange; // a deleted entry cancels its borrow the same way
  }
  for (const b of allocateFifo(borrows, settled).filter((x) => x.outstanding > 0)) {
    const supply = b.row.relatedSupply ? await Supply.collection.findOne({ _id: b.row.relatedSupply }) : null;
    const item = await StoreItem.findOne({ serialNumber: new RegExp(`^${normalizeSerial(b.row.serialNumber).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }).lean();
    if (!item) { console.warn(`No store row for ${b.row.serialNumber}; borrow skipped.`); continue; }
    obligations++;
    if (!dry) {
      await Obligation.create({
        sourceClient: b.row.client, borrowerClient: supply?.client ?? null, sourceItem: item._id, serialNumber: normalizeSerial(b.row.serialNumber),
        itemType: item.itemType ?? "part", partNumber: item.itemType === "consumable" ? "" : item.partNumber ?? "", goodsSupplied: b.row.goodsSupplied, quantity: b.quantity, outstanding: b.outstanding,
        originSupply: supply?._id ?? null, originalBorrowAt: b.row.createdAt, stockCode: item.refNo ?? "", legacy: true,
      });
    }
  }
}
console.log(`${dry ? "Would convert" : "Converted"} ${entries} supply entries and ${obligations} open borrows.`);
await mongoose.disconnect();

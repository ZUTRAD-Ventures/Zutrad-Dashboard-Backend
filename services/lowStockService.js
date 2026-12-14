// Low-stock state and alerts (FSR-STO-015, 016, 072, 073).
//
// reconcileLowStock() is called AFTER any quantity change commits. It compares the
// allocation's current quantity with the right threshold and flips the stored flag
// with a compare-and-set, so exactly one caller wins each crossing and notifies.
// Recovering above the threshold re-arms the alert; a later dip alerts again.
import StockAllocation from "../models/StockAllocation.js";
import StoreItem from "../models/StoreItem.js";
import User from "../models/User.js";
import { getSettings } from "./storeCore.js";
import { isLowStock, lowStockTransition, thresholdFor } from "../utils/lowStock.js";
import { notify } from "../utils/notify.js";

// Who is told: every active Admin and Super Admin (FSR-STO-016) who has not
// switched Low-stock notifications off in their own settings.
const alertRecipients = async () => {
  const rows = await User.find({ role: { $in: ["administrator", "superadmin"] }, isApproved: true, isActive: { $ne: false }, "settings.notifLowStock": { $ne: false } }).select("_id");
  return rows.map((u) => String(u._id));
};

export const reconcileLowStock = async (allocationIds, { alert = true } = {}) => {
  const ids = [...new Set((Array.isArray(allocationIds) ? allocationIds : [allocationIds]).filter(Boolean).map(String))];
  if (!ids.length) return [];
  const settings = (await getSettings()).toObject();
  const crossings = [];
  for (const id of ids) {
    const allocation = await StockAllocation.findById(id).lean();
    if (!allocation) continue;
    const item = await StoreItem.findById(allocation.item).select("itemType stockCode machinePart serialNumber").lean();
    if (!item) continue;
    const threshold = thresholdFor(item.itemType, settings);
    const nowLow = isLowStock(allocation.quantity, threshold);
    const move = lowStockTransition(Boolean(allocation.lowStock?.flagged), nowLow);
    if (move === "none") continue;
    const since = new Date();
    const updated = await StockAllocation.findOneAndUpdate(
      { _id: allocation._id, quantity: allocation.quantity, "lowStock.flagged": move === "recover" },
      { $set: { "lowStock.flagged": move === "enter", "lowStock.since": move === "enter" ? since : null } },
      { new: true, timestamps: false },
    );
    if (!updated) continue; // someone else flipped it first: they alert, we do not
    if (move === "enter") {
      crossings.push({ allocationId: id, item, quantity: allocation.quantity, threshold });
      if (alert) {
        const recipients = await alertRecipients();
        const label = item.stockCode || item.serialNumber;
        await notify(recipients, {
          type: "store", event: "store_low_stock", dedupeKey: `${id}:${since.getTime()}`,
          title: `Low stock: ${label}`,
          message: `${item.itemType} ${label} (${item.serialNumber}) is at ${allocation.quantity}, at or below its threshold of ${threshold}.`,
          link: "/store", public: false,
        });
      }
    }
  }
  return crossings;
};

// After a Super Admin changes a threshold, bring every stored flag in line WITHOUT
// alerting (DECISION: a settings change is not a stock crossing).
export const resyncLowStockFlags = async () => {
  const settings = (await getSettings()).toObject();
  const items = await StoreItem.find({}).select("itemType").lean();
  const typeById = new Map(items.map((i) => [String(i._id), i.itemType]));
  const allocations = await StockAllocation.find({}).select("item quantity lowStock").lean();
  let changed = 0;
  for (const a of allocations) {
    const low = isLowStock(a.quantity, thresholdFor(typeById.get(String(a.item)), settings));
    if (low !== Boolean(a.lowStock?.flagged)) {
      await StockAllocation.updateOne({ _id: a._id, quantity: a.quantity, "lowStock.flagged": Boolean(a.lowStock?.flagged) }, { $set: { "lowStock.flagged": low, "lowStock.since": low ? new Date() : null } }, { timestamps: false });
      changed += 1;
    }
  }
  return changed;
};

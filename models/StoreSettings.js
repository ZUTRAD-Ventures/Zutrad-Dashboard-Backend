import mongoose from "mongoose";
import { DEFAULT_SETTINGS } from "../config/storePolicy.js";

// Single document (_id "store"). Thresholds are separate so changing one never
// touches the other (FSR-STO-015, 073).
const storeSettingsSchema = new mongoose.Schema({
  _id: { type: String, default: "store" },
  partLowStockThreshold: { type: Number, default: DEFAULT_SETTINGS.partLowStockThreshold, min: 0, validate: Number.isInteger },
  consumableLowStockThreshold: { type: Number, default: DEFAULT_SETTINGS.consumableLowStockThreshold, min: 0, validate: Number.isInteger },
  // FSR-STO-051: set by the serial migration while discrepancies are open.
  serialIssuanceBlocked: { type: Boolean, default: false },
  serialMigration: {
    completedAt: { type: Date, default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    seeded: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true });

export default mongoose.models.StoreSettings || mongoose.model("StoreSettings", storeSettingsSchema);

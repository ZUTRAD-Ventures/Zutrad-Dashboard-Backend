import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";

const stockItemHistorySchema = new mongoose.Schema({
  item: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true, index: true },
  action: {
    type: String, required: true,
    // classification_* : FSR-STO-059; archived/restored : FSR-STO-010;
    // correction_* : FSR-STO-077; serial_exception_resolved : FSR-STO-051.
    enum: ["metadata_updated", "classification_set", "classification_changed", "classification_resolved", "archived", "restored", "correction_linked", "correction_superseded", "serial_exception_resolved"],
  },
  before: { type: mongoose.Schema.Types.Mixed, required: true },
  after: { type: mongoose.Schema.Types.Mixed, required: true },
  changedFields: { type: [String], default: [] },
  changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

stockItemHistorySchema.index({ item: 1, createdAt: -1 });
immutableRecords(stockItemHistorySchema, { name: "Stock item history" });

export default mongoose.models.StockItemHistory || mongoose.model("StockItemHistory", stockItemHistorySchema);

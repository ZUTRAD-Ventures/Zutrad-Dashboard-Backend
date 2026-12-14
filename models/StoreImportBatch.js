import mongoose from "mongoose";

// One uploaded import file. The validated rows are stored here, so confirming
// re-uses what the user previewed instead of trusting rows sent back by the
// browser (FSR-STO-019, 020, 022). Previewing writes only this document.
const storeImportBatchSchema = new mongoose.Schema({
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  fileName: { type: String, required: true, maxlength: 255 },
  fileFormat: { type: String, enum: ["csv", "xlsx"], required: true },
  fileSize: { type: Number, required: true },
  fileHash: { type: String, required: true },
  status: { type: String, enum: ["previewed", "committed", "cancelled", "expired", "failed"], default: "previewed", index: true },
  rows: { type: [mongoose.Schema.Types.Mixed], default: [] },
  counts: {
    total: { type: Number, default: 0 },
    valid: { type: Number, default: 0 },
    invalid: { type: Number, default: 0 },
    imported: { type: Number, default: 0 },
    skipped: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
  },
  // What the importer confirmed, and the per-row outcome after commit/abort.
  confirmedRows: { type: [Number], default: [] },
  outcomes: { type: [mongoose.Schema.Types.Mixed], default: [] },
  finishedAt: { type: Date, default: null },
  failure: { type: String, default: "" },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

export default mongoose.models.StoreImportBatch || mongoose.model("StoreImportBatch", storeImportBatchSchema);

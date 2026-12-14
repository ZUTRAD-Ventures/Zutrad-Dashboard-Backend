import mongoose from "mongoose";

// The controlled-resolution queue for legacy data that cannot be migrated
// automatically (FSR-STO-051 serials, FSR-STO-057 classification). Nothing is
// renumbered or guessed: each row waits for a Super Admin decision, which is
// recorded with the reviewer and evidence.
const migrationExceptionSchema = new mongoose.Schema({
  kind: { type: String, enum: ["serial", "classification"], required: true, index: true },
  item: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true },
  code: { type: String, required: true },           // MALFORMED_SERIAL, DUPLICATE_SERIAL, PREFIX_MISMATCH, CLASSIFICATION_UNCERTAIN ...
  status: { type: String, enum: ["open", "resolved"], default: "open", index: true },
  details: { type: mongoose.Schema.Types.Mixed, default: {} },
  resolution: { type: String, default: "" },        // classified | accepted_legacy_serial | superseded_by_correction
  evidence: { type: String, trim: true, default: "", maxlength: 500 },
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  resolvedAt: { type: Date, default: null },
}, { timestamps: true });

migrationExceptionSchema.index({ kind: 1, item: 1, code: 1 }, { unique: true, name: "uniq_migration_exception" });

export default mongoose.models.MigrationException || mongoose.model("MigrationException", migrationExceptionSchema);

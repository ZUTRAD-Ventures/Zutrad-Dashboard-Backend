import mongoose from "mongoose";

// ── ScheduleExportLog (FSR-SCH-024) ───────────────────────────────────────────
// Every export, and every refused attempt, is recorded. Rows are never edited.
const ScheduleExportLogSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    role: { type: String, default: "" },
    result: { type: String, enum: ["exported", "denied"], required: true },
    scope: { type: String, enum: ["all", "own"], default: "own" }, // all records, or only the caller's own tasks
    from: { type: String, default: "" },
    to: { type: String, default: "" },
    status: { type: String, default: "all" },
    rowCount: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export default mongoose.model("ScheduleExportLog", ScheduleExportLogSchema);

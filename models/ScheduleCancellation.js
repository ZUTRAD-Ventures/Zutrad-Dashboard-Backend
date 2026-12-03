import mongoose from "mongoose";
import { TEXT_MAX, REASON_MIN } from "./Schedule.js";

// ── ScheduleCancellation (FSR-SCH-014) ────────────────────────────────────────
// A Super Admin's request to cancel a Pending task. Nothing happens to the task
// until a DIFFERENT Super Admin approves. Every row is kept forever, so the
// task's history can always show who asked, why, and who decided.
const ScheduleCancellationSchema = new mongoose.Schema(
  {
    schedule: { type: mongoose.Schema.Types.ObjectId, ref: "Schedule", required: true },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reason: { type: String, required: true, trim: true, minlength: REASON_MIN, maxlength: TEXT_MAX },

    status: { type: String, enum: ["proposed", "approved", "rejected", "stale"], default: "proposed" },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true, maxlength: TEXT_MAX, default: "" },
    staleReason: { type: String, default: "" },
  },
  { timestamps: true }
);

// At most one open request per task, so two Super Admins can't both be waiting.
ScheduleCancellationSchema.index(
  { schedule: 1 },
  { unique: true, partialFilterExpression: { status: "proposed" } }
);

export default mongoose.model("ScheduleCancellation", ScheduleCancellationSchema);

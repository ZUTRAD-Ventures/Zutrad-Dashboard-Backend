import mongoose from "mongoose";
import { TEXT_MAX, REASON_MIN } from "./Schedule.js";

// ── ScheduleCorrection (FSR-SCH-009) ──────────────────────────────────────────
// A proposed change to a Pending task (an edit and/or a reassignment). Nothing
// touches the task until a different Super Admin approves it. Every row is kept
// forever, so the prior values are always available.
//
// before / after hold only the fields that change:
//   { title, description, dueDate: "YYYY-MM-DD", assignedTo: "<user id>" }
const ScheduleCorrectionSchema = new mongoose.Schema(
  {
    schedule: { type: mongoose.Schema.Types.ObjectId, ref: "Schedule", required: true },
    proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reason: { type: String, required: true, trim: true, minlength: REASON_MIN, maxlength: TEXT_MAX },
    kinds: { type: [String], enum: ["edit", "reassign"], default: [] },
    before: { type: mongoose.Schema.Types.Mixed, required: true },
    after: { type: mongoose.Schema.Types.Mixed, required: true },

    // FSR-SCH-035: the task version (its updatedAt, in ms) the proposer had open.
    // Approval only goes ahead if the task is still at this version.
    baseVersion: { type: Number, required: true },
    // FSR-SCH-005 / 031: the proposer explicitly confirmed these warnings.
    confirmedDuplicate: { type: Boolean, default: false },
    confirmedNonWorkingDay: { type: Boolean, default: false },
    historyId: { type: mongoose.Schema.Types.ObjectId, ref: "ScheduleHistory", default: null },

    status: { type: String, enum: ["proposed", "approved", "rejected", "stale"], default: "proposed" },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true, maxlength: TEXT_MAX, default: "" },
    staleReason: { type: String, default: "" },
  },
  { timestamps: true }
);

// At most one open correction per task, so approvals can't pile up and clash.
ScheduleCorrectionSchema.index(
  { schedule: 1 },
  { unique: true, partialFilterExpression: { status: "proposed" } }
);

export default mongoose.model("ScheduleCorrection", ScheduleCorrectionSchema);

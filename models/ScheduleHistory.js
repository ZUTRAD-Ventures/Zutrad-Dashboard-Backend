import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";

// ── ScheduleHistory (FSR-SCH-034) ─────────────────────────────────────────────
// One row per SUCCESSFUL correction (edit and/or reassignment). It is written in
// the same transaction as the task update, so a rejected, stale or failed
// correction never leaves a row here. Rows are never edited or deleted.
const ChangeSchema = new mongoose.Schema(
  {
    field: { type: String, required: true }, // title | description | dueDate | assignedTo
    from: { type: mongoose.Schema.Types.Mixed, default: null },
    to: { type: mongoose.Schema.Types.Mixed, default: null },
    // readable names for assignedTo, kept as they were at the time
    fromLabel: { type: String, default: "" },
    toLabel: { type: String, default: "" },
  },
  { _id: false }
);

const PersonSchema = new mongoose.Schema(
  { id: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, name: { type: String, default: "" } },
  { _id: false }
);

const ScheduleHistorySchema = new mongoose.Schema(
  {
    schedule: { type: mongoose.Schema.Types.ObjectId, ref: "Schedule", required: true, index: true },
    correction: { type: mongoose.Schema.Types.ObjectId, ref: "ScheduleCorrection", required: true, unique: true },
    kinds: { type: [String], default: [] }, // "edit" and/or "reassign"
    actedBy: { type: PersonSchema, required: true }, // the Admin / Super Admin who made the correction
    approvedBy: { type: PersonSchema, required: true }, // the different Super Admin who approved it
    reason: { type: String, required: true },
    proposedAt: { type: Date, required: true },
    at: { type: Date, required: true }, // when the change took effect
    changes: { type: [ChangeSchema], default: [] },
    previousAssignee: { type: PersonSchema, default: null },
    newAssignee: { type: PersonSchema, default: null },
  },
  { timestamps: false }
);

// NFSR-SCH-009: append-only. The routes have no way to change or delete a row and
// the data layer refuses it too.
ScheduleHistorySchema.plugin(immutableRecords, { name: "Task change history" });

export default mongoose.model("ScheduleHistory", ScheduleHistorySchema);

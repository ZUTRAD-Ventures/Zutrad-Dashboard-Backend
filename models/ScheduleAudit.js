import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";

// ── ScheduleAudit (NFSR-SCH-009) ──────────────────────────────────────────────
// The permanent, server-recorded trail of everything that happens to a task:
// creation (original deadline), accepted submissions (with their timestamp and
// the deadline that applied), returns, approvals, cancellation requests and
// decisions, and every correction (with original and revised deadline).
//
//  - Written in the SAME atomic save as the change it describes, so a change that
//    did not happen has no row and a change that did happen always has one.
//  - actor and `at` are set by the server. Nothing from a request body can set them.
//  - Append-only: updates and deletes are refused (utils/immutableRecords.js) and
//    there is no route that could ask for either.
//  - Kept after the task is archived. It holds ids and plain values only, so it
//    does not depend on the task row staying editable.
export const AUDIT_EVENTS = [
  "task_created",
  "completion_submitted", "completion_returned", "completion_approved",
  "correction_proposed", "correction_applied", "correction_rejected",
  "cancellation_requested", "cancellation_approved", "cancellation_rejected",
  "submission_cleared",
];

const PersonSchema = new mongoose.Schema(
  { id: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, name: { type: String, default: "" } },
  { _id: false }
);

const ScheduleAuditSchema = new mongoose.Schema(
  {
    schedule: { type: mongoose.Schema.Types.ObjectId, ref: "Schedule", required: true, index: true },
    event: { type: String, enum: AUDIT_EVENTS, required: true },
    actor: { type: PersonSchema, default: null }, // null = the system
    at: { type: Date, required: true }, // server clock when the change was accepted
    reason: { type: String, default: "" },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: false }
);
ScheduleAuditSchema.index({ schedule: 1, at: 1, _id: 1 });
ScheduleAuditSchema.plugin(immutableRecords, { name: "Audit" });

export default mongoose.model("ScheduleAudit", ScheduleAuditSchema);

import mongoose from "mongoose";

// ── Schedule ──────────────────────────────────────────────────────────────────
// Tasks an administrator hands to a team member. There is deliberately no edit
// or delete route: completed and archived rows are the audit trail.
export const TITLE_MIN = 3;
export const TITLE_MAX = 100;
export const TEXT_MAX = 500; // description, completion note and correction reason
export const REASON_MIN = 3;

// FSR-SCH-006: only these three states are STORED. "Overdue" is worked out when
// a task is read (Pending and past its deadline) and is never saved.
export const STATUSES = ["pending", "completed", "cancelled"];

// A completion an assignee has submitted and a reviewer has not decided yet.
const SubmissionSchema = new mongoose.Schema(
  {
    sid: { type: mongoose.Schema.Types.ObjectId, required: true }, // identifies this submission
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, required: true },
    note: { type: String, trim: true, maxlength: TEXT_MAX, default: "" },
  },
  { _id: false }
);

// Earlier submissions that a reviewer sent back, kept for the audit trail.
const SubmissionLogSchema = new mongoose.Schema(
  {
    submissionId: mongoose.Schema.Types.ObjectId,
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    submittedAt: Date,
    note: { type: String, default: "" },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    rejectedAt: Date,
    reason: { type: String, default: "" },
  },
  { _id: false }
);

const ScheduleSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, minlength: TITLE_MIN, maxlength: TITLE_MAX },
    description: { type: String, trim: true, maxlength: TEXT_MAX, default: "" },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

    // The chosen calendar day, stored as 12:00 UTC of that day so every client
    // reads the same day. The real deadline is deadlineAt (below).
    dueDate: { type: Date, required: true },
    // End of the due calendar day in the business timezone (FSR-SCH-004).
    deadlineAt: { type: Date, required: true },

    status: { type: String, enum: STATUSES, default: "pending" },

    // FSR-SCH-010: the assignee has submitted completion. The task stays
    // Pending until a reviewer approves it.
    awaitingApproval: { type: Boolean, default: false },
    submission: { type: SubmissionSchema, default: null },
    submissionLog: { type: [SubmissionLogSchema], default: [] },

    // reserved for a future cancel action; cancelled tasks can't be changed
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    // set from the login token, never from the request body
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

    // First successful completion only (FSR-SCH-012). completedBy is the
    // reviewer whose approval completed it; the assignee's submission (who, when,
    // note) stays in `submission`. Written by one atomic update that only matches
    // pending rows that are awaiting approval, so it can never be overwritten.
    completedAt: { type: Date, default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    completionNote: { type: String, trim: true, maxlength: TEXT_MAX, default: "" },

    // set by the cleanup job (jobs/archiveSchedules.js) 21 days after completion
    archivedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ScheduleSchema.index({ status: 1, completedAt: 1 });
ScheduleSchema.index({ archivedAt: 1 });
ScheduleSchema.index({ assignedTo: 1 });

export default mongoose.model("Schedule", ScheduleSchema);

import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";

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

// FSR-SCH-015: Completed and Cancelled are terminal. They are never reopened,
// edited or hard-deleted; the original history stays as it was recorded.
export const TERMINAL_STATUSES = ["completed", "cancelled"];

// A completion an assignee has submitted and a reviewer has not decided yet.
const SubmissionSchema = new mongoose.Schema(
  {
    sid: { type: mongoose.Schema.Types.ObjectId, required: true }, // identifies this submission
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // FSR-SCH-013: the accepted submission time (server clock) and the deadline
    // that applied at that moment. Timeliness is judged from these two only, so
    // a later deadline change or a slow approval never alters it.
    at: { type: Date, required: true },
    dueDate: { type: Date, default: null },
    deadlineAt: { type: Date, default: null },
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

// FSR-SCH-013: every deadline the task has had, oldest first. The first entry is
// the original deadline; each approved due-date change appends one.
const DeadlineEntrySchema = new mongoose.Schema(
  {
    dueDate: { type: Date, required: true },
    deadlineAt: { type: Date, required: true },
    effectiveFrom: { type: Date, required: true },
    setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reason: { type: String, default: "" },
    correction: { type: mongoose.Schema.Types.ObjectId, ref: "ScheduleCorrection", default: null },
  },
  { _id: false }
);

// Written once, when a completion is approved (FSR-SCH-013).
const TimelinessSchema = new mongoose.Schema(
  {
    submittedAt: { type: Date, required: true },
    approvedAt: { type: Date, default: null },
    deadlineAt: { type: Date, required: true },
    dueDate: { type: String, default: "" }, // YYYY-MM-DD of the deadline that applied
    onTime: { type: Boolean, required: true },
    daysLate: { type: Number, default: 0 },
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
    deadlineHistory: { type: [DeadlineEntrySchema], default: [] },

    status: { type: String, enum: STATUSES, default: "pending" },

    // FSR-SCH-010: the assignee has submitted completion. The task stays
    // Pending until a reviewer approves it.
    awaitingApproval: { type: Boolean, default: false },
    submission: { type: SubmissionSchema, default: null },
    submissionLog: { type: [SubmissionLogSchema], default: [] },

    // FSR-SCH-014: set only when a SECOND Super Admin approves a cancellation
    // request. cancelledBy is that approver; the request itself (who, why) is in
    // ScheduleCancellation and copied here so the task card needs no extra query.
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    cancellationReason: { type: String, trim: true, maxlength: TEXT_MAX, default: "" },
    cancellationRequestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

    // FSR-SCH-015: a replacement is a NEW task that points back at a Completed or
    // Cancelled one. The original is never touched.
    replacesSchedule: { type: mongoose.Schema.Types.ObjectId, ref: "Schedule", default: null },

    // set from the login token, never from the request body
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

    // First successful completion only (FSR-SCH-012). completedBy is the
    // reviewer whose approval completed it; the assignee's submission (who, when,
    // note) stays in `submission`. Written by one atomic update that only matches
    // pending rows that are awaiting approval, so it can never be overwritten.
    completedAt: { type: Date, default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    completionNote: { type: String, trim: true, maxlength: TEXT_MAX, default: "" },
    completionTimeliness: { type: TimelinessSchema, default: null },

    // FSR-SCH-025: set only on tasks created by a bulk import, so the importer
    // and the batch are always on record.
    importedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    importBatchId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // FSR-SCH-027: remembers which deadline version the overdue alerts were sent
    // for and how many weekly reminders have gone out. Reminders only; the
    // notifications themselves are what stops duplicates.
    overdueNotice: {
      type: new mongoose.Schema(
        { forDeadline: Date, firstAt: Date, weeks: { type: Number, default: 0 } },
        { _id: false }
      ),
      default: null,
    },

    // set by the cleanup job (jobs/archiveSchedules.js) 21 days after completion
    archivedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ScheduleSchema.index({ status: 1, completedAt: 1 });
ScheduleSchema.index({ archivedAt: 1 });
ScheduleSchema.index({ assignedTo: 1 });
ScheduleSchema.index({ importBatchId: 1 }, { sparse: true });
ScheduleSchema.index({ status: 1, assignedTo: 1, dueDate: 1 });
ScheduleSchema.index({ replacesSchedule: 1 });
// NFSR-SCH-003: the Schedule page lists "every Pending task + recent closed ones" in
// due-date order; NFSR-SCH-007: the per-minute reminder scan finds overdue Pending
// tasks by deadline; NFSR-SCH-006: exports filter and sort by due date.
ScheduleSchema.index({ dueDate: 1, createdAt: 1, _id: 1 });
ScheduleSchema.index({ status: 1, awaitingApproval: 1, deadlineAt: 1 });
ScheduleSchema.index({ assignedTo: 1, dueDate: 1, createdAt: 1 });

// ── FSR-SCH-015: terminal records are protected in the data layer ─────────────
// The routes never reopen, edit or delete a Completed/Cancelled task, and these
// hooks make sure nothing else in the app can do it by accident either. The only
// thing allowed to change on a terminal task is archivedAt (the 21-day cleanup).
export class TerminalRecordError extends Error {
  constructor(message) {
    super(message);
    this.name = "TerminalRecordError";
    this.code = "TERMINAL_RECORD";
  }
}
const REOPEN_MSG = "Completed and Cancelled tasks cannot be reopened or changed.";
const DELETE_MSG = "Completed and Cancelled tasks cannot be deleted.";
const ARCHIVE_ONLY = new Set(["archivedAt", "updatedAt"]);

// Which top-level fields an update touches, and what it sets status to.
export const describeUpdate = (update) => {
  const touched = new Set();
  let status;
  if (!update || Array.isArray(update)) return { touched, status, opaque: true };
  const read = (obj) => {
    for (const [k, v] of Object.entries(obj ?? {})) {
      touched.add(k.split(".")[0]);
      if (k === "status") status = v;
    }
  };
  for (const [k, v] of Object.entries(update)) {
    if (k === "$setOnInsert") continue; // Mongoose adds createdAt here to every update; it only applies to inserts
    if (k.startsWith("$")) {
      read(v);
      if (k === "$set" && v && "status" in v) status = v.status;
      if (k === "$unset" && v && "status" in v) status = null;
    } else {
      touched.add(k.split(".")[0]);
      if (k === "status") status = v;
    }
  }
  return { touched, status, opaque: false };
};

function guardUpdateQuery() {
  const { touched, status, opaque } = describeUpdate(this.getUpdate());
  if (status === "pending" || status === null) throw new TerminalRecordError(REOPEN_MSG);
  const archiveOnly = !opaque && [...touched].every((f) => ARCHIVE_ONLY.has(f));
  if (!archiveOnly) {
    // Any other change can only ever land on a Pending task. A Completed or
    // Cancelled one simply doesn't match, so it can't be edited, completed
    // again, or cancelled after completion.
    this.and([{ status: "pending" }]);
  }
}
ScheduleSchema.pre(["findOneAndUpdate", "updateOne", "updateMany"], guardUpdateQuery);
ScheduleSchema.pre("replaceOne", function () { throw new TerminalRecordError(REOPEN_MSG); });

ScheduleSchema.pre(["deleteOne", "deleteMany", "findOneAndDelete"], { document: false, query: true }, async function () {
  const hit = await this.model.exists({ $and: [this.getFilter(), { status: { $in: TERMINAL_STATUSES } }] });
  if (hit) throw new TerminalRecordError(DELETE_MSG);
});
ScheduleSchema.pre("deleteOne", { document: true, query: false }, function () {
  if (TERMINAL_STATUSES.includes(this.status)) throw new TerminalRecordError(DELETE_MSG);
});

// doc.save() on a task that was Completed/Cancelled when it was loaded.
ScheduleSchema.post("init", function () { this.$locals.statusWhenLoaded = this.status; });
ScheduleSchema.pre("save", function () {
  if (this.isNew) return;
  if (!TERMINAL_STATUSES.includes(this.$locals.statusWhenLoaded)) return;
  const changed = this.modifiedPaths().filter((p) => !ARCHIVE_ONLY.has(p.split(".")[0]));
  if (changed.length) throw new TerminalRecordError(REOPEN_MSG);
});
ScheduleSchema.index({ status: 1, cancelledAt: 1 });

// Short reference number (SC-0001).
ScheduleSchema.plugin(refNumberPlugin, { name: "schedule", prefix: "SC" });

export default mongoose.model("Schedule", ScheduleSchema);

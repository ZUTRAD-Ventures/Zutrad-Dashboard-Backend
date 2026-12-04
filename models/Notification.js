import mongoose from "mongoose";

// ── Notification ──────────────────────────────────────────────────────────────
// Stored notifications for Schedule events. The unique index on
// (recipient, event, dedupeKey) is what makes "recorded once" true: sending the
// same event to the same person twice is silently ignored.
const NotificationSchema = new mongoose.Schema(
  {
    recipient: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: { type: String, default: "schedule" },
    event: { type: String, required: true },
    dedupeKey: { type: String, required: true },
    schedule: { type: mongoose.Schema.Types.ObjectId, ref: "Schedule", default: null },
    // Report notifications (FSR-REP-014) point at the report instead.
    report: { type: mongoose.Schema.Types.ObjectId, ref: "Report", default: null },
    title: { type: String, required: true },
    message: { type: String, required: true },
    // Front-end path to the task. Opening it still goes through the normal
    // task access check, so it only works for people allowed to see the task.
    link: { type: String, default: "" },
    // FSR-SCH-029: read state lives on the server so it survives a new browser
    // or device. null = unread.
    readAt: { type: Date, default: null },
    // true = the text carries no task details, so it may still be shown after
    // the person has lost access to the task (e.g. "a task was reassigned").
    public: { type: Boolean, default: false },
  },
  { timestamps: true }
);

NotificationSchema.index({ recipient: 1, event: 1, dedupeKey: 1 }, { unique: true });
NotificationSchema.index({ recipient: 1, createdAt: -1 });
NotificationSchema.index({ recipient: 1, readAt: 1 });

export default mongoose.model("Notification", NotificationSchema);

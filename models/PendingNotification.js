import mongoose from "mongoose";

// ── PendingNotification (NFSR-SCH-001) ────────────────────────────────────────
// A transactional outbox. When a saved change has to tell people about itself
// (a correction applied, a completion approved ...), the messages are written
// here INSIDE the same atomic save, so they exist exactly when the change does.
// They are delivered to the Notification collection right after the save has
// committed. If that delivery fails the saved change is NOT rolled back: the row
// stays here, a worker retries it with a growing delay, and after the last
// attempt it is marked "failed" and logged for an operator. Delivery is
// idempotent (the Notification unique index), so a retry never notifies twice.
export const OUTBOX_MAX_ATTEMPTS = 8;

const ItemSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["schedule", "supply", "store"], default: "schedule" },
    recipient: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    event: { type: String, required: true },
    dedupeKey: { type: String, required: true },
    schedule: { type: mongoose.Schema.Types.ObjectId, ref: "Schedule", default: null },
    title: { type: String, required: true },
    message: { type: String, required: true },
    link: { type: String, default: "" },
    public: { type: Boolean, default: false },
  },
  { _id: false }
);

const PendingNotificationSchema = new mongoose.Schema(
  {
    items: { type: [ItemSchema], default: [] },
    status: { type: String, enum: ["pending", "delivered", "failed"], default: "pending", index: true },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: () => new Date() },
    lastError: { type: String, default: "" },
    deliveredAt: { type: Date, default: null },
  },
  { timestamps: true }
);
PendingNotificationSchema.index({ status: 1, nextAttemptAt: 1 });

export default mongoose.model("PendingNotification", PendingNotificationSchema);

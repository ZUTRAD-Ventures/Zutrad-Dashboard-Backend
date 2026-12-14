import mongoose from "mongoose";

// A closed inventory/accounting period (FSR-SUP-003). Nothing in the Supply module
// posts into a closed period: posting is stamped with the day it really happens,
// and a posting that would land in a closed period is refused. No screen closes
// periods are managed by Super Admins through /supply/periods (services/supply/periods.js).
const AccountingPeriodSchema = new mongoose.Schema(
  {
    startKey: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // inclusive
    endKey:   { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // inclusive
    status:   { type: String, enum: ["open", "closed", "locked"], default: "closed" }, // locked = permanently closed
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    closedAt: { type: Date, default: null },
    note:     { type: String, default: "" },
    lockedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    lockedAt: { type: Date, default: null },
    // a Super Admin asks to reopen; a DIFFERENT Super Admin approves (four-eyes, like supply approvals)
    reopenRequest: {
      type: new mongoose.Schema({
        requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        requestedAt: { type: Date, required: true },
        reason: { type: String, required: true },
      }, { _id: false }),
      default: null,
    },
  },
  { timestamps: true }
);
AccountingPeriodSchema.index({ startKey: 1, endKey: 1 });

export default mongoose.model("AccountingPeriod", AccountingPeriodSchema);

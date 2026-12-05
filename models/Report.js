import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";

// One entry per review decision. A review belongs to the report `version` it
// was made on; correcting the report bumps `version` and marks earlier
// reviews `invalidated` (FSR-REP-004).
const ReviewSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    decision: { type: String, enum: ["approved", "rejected"], required: true },
    reviewer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reviewedAt: { type: Date, required: true },
    reason: { type: String, default: "" },
    invalidated: { type: Boolean, default: false },
  },
  { _id: false }
);

// Values a correction replaced. One entry per correction (FSR-REP-012), so the
// earlier text is never lost.
const RevisionSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true }, // the version these values belonged to
    reportDetails: { type: String, default: "" },
    lineNumber: { type: String, default: "" },
    invoiceNumber: { type: String, default: "" },
    poNumber: { type: String, default: "" },
    waybillNumber: { type: String, default: "" },
    client: { type: mongoose.Schema.Types.ObjectId, ref: "Client" },
    changedAt: { type: Date, required: true },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { _id: false }
);

const refField = { type: String, trim: true, maxlength: 100, default: "" };

const reportSchema = new mongoose.Schema(
  {
    reportDetails: { type: String, required: true, trim: true },
    // Optional reference numbers. Duplicates are allowed (no unique index).
    lineNumber: refField,
    invoiceNumber: refField,
    poNumber: refField,
    waybillNumber: refField,

    imagePaths: { type: [String], default: [] }, // legacy mirror of attachments[].storedName
    attachments: {
      type: [
        {
          name: { type: String, required: true },       // original file name
          storedName: { type: String, required: true }, // name on disk
          mimetype: { type: String, default: "" },      // detected from content, not from the browser
          size: { type: Number, default: 0 },
          // Only "clean" attachments are ever listed or served. Anything
          // stored before scanning existed is "unverified" until re-scanned.
          // "pending" (scan not finished) and "infected" are never served either.
          scanStatus: { type: String, enum: ["clean", "unverified", "pending", "infected"], default: "unverified" },
          scannedAt: { type: Date },
          _id: false,
        },
      ],
      default: [],
    },

    // Review status. Approved, Rejected and Withdrawn are terminal.
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "withdrawn"],
      default: "pending",
    },
    // Separate, read-only flag: archived records cannot be changed (FSR-REP-010).
    archived: { type: Boolean, default: false },
    archivedAt: { type: Date, default: null },
    archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, // null = automatic 90-day archive
    // When the report reached a terminal status. Starts the 90-day archive
    // clock and the retention period.
    closedAt: { type: Date, default: null },

    // Retention class (NFSR-GEN-014): tax/accounting evidence is kept longer
    // than operational reports. See utils/reportRetention.js.
    retentionClass: { type: String, enum: ["operational", "tax_accounting"], default: "operational" },
    legalHold: {
      active: { type: Boolean, default: false },
      reason: { type: String, default: "" },
      setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      setAt: { type: Date, default: null },
    },
    // Two-person permanent deletion. Once approved the report is removed, so
    // only "none" and "requested" are ever stored.
    deletion: {
      status: { type: String, enum: ["none", "requested"], default: "none" },
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      requestedAt: { type: Date, default: null },
      reason: { type: String, default: "" },
    },
    version: { type: Number, default: 1 },
    reviews: { type: [ReviewSchema], default: [] },
    rejectionReason: { type: String, default: "" },
    revisions: { type: [RevisionSchema], default: [] },
    // Withdrawal is a terminal status, not a deletion (FSR-REP-012).
    withdrawal: {
      at: { type: Date, default: null },
      by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      reason: { type: String, default: "" },
    },
    // Set on a report created by resubmitting a Rejected one. The rejected
    // original is never modified; at most one resubmission per original.
    resubmissionOf: { type: mongoose.Schema.Types.ObjectId, ref: "Report", default: undefined },

    client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
  },
  { timestamps: true } // createdAt / updatedAt are set automatically
);

// Short, human-friendly number (RP-0001) shown in the UI instead of the long Mongo _id.
reportSchema.plugin(refNumberPlugin, { name: "report", prefix: "RP" });

reportSchema.index({ user: 1, archived: 1, status: 1, createdAt: -1 });
reportSchema.index({ archived: 1, status: 1, closedAt: 1 });
reportSchema.index({ client: 1, invoiceNumber: 1 });
reportSchema.index(
  { resubmissionOf: 1 },
  { unique: true, partialFilterExpression: { resubmissionOf: { $type: "objectId" } } }
);

export default mongoose.model("Report", reportSchema);

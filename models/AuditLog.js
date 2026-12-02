import mongoose from "mongoose";

// Append-only audit trail for sensitive Report actions (rejection, downloads,
// archive, legal hold, permanent deletion). It deliberately holds the report id
// as a plain value, not a reference, and nothing here is ever deleted with the
// report: after an approved permanent deletion this is what remains.
const AuditLogSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, index: true },
    entity: { type: String, default: "report" },
    entityId: { type: String, required: true, index: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, // null = system job
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export default mongoose.model("AuditLog", AuditLogSchema);

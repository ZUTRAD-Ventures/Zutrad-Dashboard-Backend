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

// Append-only (NFSR-REP-009). The application can only ADD audit records: every
// way of changing or removing one through Mongoose is refused, so a bug or an
// ordinary user action cannot rewrite history. (Someone with direct database
// access can still change it; protect that with database permissions and backups.)
const IMMUTABLE_MESSAGE = "Audit records cannot be changed or deleted.";
const refuse = function (next) { next(new Error(IMMUTABLE_MESSAGE)); };
for (const op of [
  "updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne",
  "deleteOne", "deleteMany", "findOneAndDelete",
]) {
  AuditLogSchema.pre(op, refuse);
}
AuditLogSchema.pre("save", function (next) {
  // Creating is fine; saving an existing record again is an edit.
  if (!this.isNew) return next(new Error(IMMUTABLE_MESSAGE));
  next();
});
AuditLogSchema.pre("bulkWrite", function (next, ops) {
  const allowed = (ops ?? []).every((o) => o && Object.keys(o).length === 1 && "insertOne" in o);
  next(allowed ? undefined : new Error(IMMUTABLE_MESSAGE));
});

export default mongoose.model("AuditLog", AuditLogSchema);

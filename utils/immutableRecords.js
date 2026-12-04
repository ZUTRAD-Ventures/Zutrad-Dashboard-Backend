// NFSR-SCH-009: append-only records.
//
// Mongoose plugin that makes a collection insert-only through the application:
// every update, replace and delete (query, document and bulkWrite forms) throws.
// The routes also expose no way to change these records; this makes sure nothing
// else in the app can do it by accident either.
//
// (A database administrator can still change data directly in MongoDB. Where that
// matters, give the application's database user insert/find rights only on these
// collections - see docs/NFSR-SCH-traceability.md.)
export class ImmutableRecordError extends Error {
  constructor(name) {
    super(`${name} records are permanent and cannot be changed or deleted.`);
    this.name = "ImmutableRecordError";
    this.code = "IMMUTABLE_RECORD";
  }
}

const WRITE_OPS = new Set(["updateOne", "updateMany", "replaceOne", "deleteOne", "deleteMany"]);

export default function immutableRecords(schema, { name = "Audit" } = {}) {
  const block = () => { throw new ImmutableRecordError(name); };
  schema.pre(
    ["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "findOneAndDelete", "deleteMany", "deleteOne"],
    { document: false, query: true },
    block
  );
  schema.pre("deleteOne", { document: true, query: false }, block);
  schema.pre("save", function () { if (!this.isNew) block(); });
  schema.pre("bulkWrite", function (next, ops) {
    for (const op of ops ?? []) {
      if (Object.keys(op ?? {}).some((k) => WRITE_OPS.has(k))) return next(new ImmutableRecordError(name));
    }
    next();
  });
}

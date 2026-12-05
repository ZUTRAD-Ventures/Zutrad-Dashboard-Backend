import Counter from "../models/Counter.js";

// Reference numbers are PREFIX-0001, PREFIX-0002 ... (e.g. RP-0001 for reports).
// Four digits to start; after 9999 they simply grow (RP-10000) - nothing breaks.
export const REF_PAD = 4;

// Next number for a counter, e.g. nextRef("report", "RP") -> "RP-0001".
// findOneAndUpdate + $inc + upsert is atomic, so numbers are never duplicated,
// even when two people create records at the same moment.
export const nextRef = async (name, prefix, pad = REF_PAD) => {
  const { seq } = await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return `${prefix}-${String(seq).padStart(pad, "0")}`;
};

// Mongoose plugin: adds a `refNo` field and fills it in when a record is first
// created, in creation order.
//
//   schema.plugin(refNumberPlugin, { name: "report", prefix: "RP" });
//
// - validate hook: covers Model.create() and new Model().save()
// - insertMany hook: bulk imports are numbered one after another in the order
//   of the rows, so an imported file keeps its order (validation alone runs
//   rows in parallel and could shuffle them).
export const refNumberPlugin = (schema, { name, prefix, pad = REF_PAD }) => {
  schema.add({
    // sparse: records created before this existed have no refNo until backfilled
    refNo: { type: String, unique: true, sparse: true, immutable: true, trim: true },
  });

  schema.pre("validate", async function assignRefNo() {
    if (this.isNew && !this.refNo) this.refNo = await nextRef(name, prefix, pad);
  });

  schema.pre("insertMany", async function assignBulkRefNos(next, docs) {
    try {
      for (const doc of Array.isArray(docs) ? docs : []) {
        if (doc && !doc.refNo) doc.refNo = await nextRef(name, prefix, pad);
      }
      next();
    } catch (err) {
      next(err);
    }
  });
};

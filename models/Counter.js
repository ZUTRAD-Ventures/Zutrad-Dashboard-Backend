import mongoose from "mongoose";

// One document per kind of record ("report", "client", ...). `seq` is bumped
// atomically with $inc, so two simultaneous creates can never get the same number.
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true }, // the counter name, e.g. "report"
  seq: { type: Number, default: 0 },
});

export default mongoose.models.Counter || mongoose.model("Counter", counterSchema);

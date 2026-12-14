import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";
// LEGACY collection only. PartAssignment is authoritative for new writes.
// Retained to inspect and migrate old assignment IDs, balances and notification contacts.
// Do not alias the collection or create a second installed-stock balance.
const schema = new mongoose.Schema({
  client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, immutable: true },
  machineId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  storeItem: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true, immutable: true },
  ownerUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  quantity: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
}, { timestamps: true, autoIndex: false, autoCreate: false });
schema.index({ client: 1, machineId: 1, storeItem: 1 }, { unique: true });
// Historical reads only; Phase 6 migration uses explicit raw collection operations.
schema.pre("validate", function () { if (this.isNew) this.invalidate("storeItem", "Use PartAssignment for new machine assignments."); });
schema.pre("save", function () { throw new Error("Legacy MachineAssignment is read-only."); });
schema.pre("insertMany", function (next) { next(new Error("Use PartAssignment for new machine assignments.")); });
schema.pre("bulkWrite", function (next) { next(new Error("Legacy MachineAssignment is read-only.")); });
schema.plugin(immutableRecords, { name: "Legacy machine assignment" });
export default mongoose.model("MachineAssignment", schema);

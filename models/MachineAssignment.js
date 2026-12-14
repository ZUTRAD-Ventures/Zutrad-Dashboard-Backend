import mongoose from "mongoose";
// Installed stock is separate from warehouse stock. Initial balances must be verified.
const schema = new mongoose.Schema({
  client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, immutable: true },
  machineId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  storeItem: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true, immutable: true },
  ownerUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  quantity: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
}, { timestamps: true });
schema.index({ client: 1, machineId: 1, storeItem: 1 }, { unique: true });
export default mongoose.model("MachineAssignment", schema);

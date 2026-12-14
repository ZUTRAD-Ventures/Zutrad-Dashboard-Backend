import mongoose from "mongoose";

// A quantity of one part allocation assigned to one machine of the stock owner's
// client machine register (FSR-STO-061..069). The row is kept at quantity 0 after
// a full release so the link stays visible in history; movements are the ledger.
const partAssignmentSchema = new mongoose.Schema({
  item: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true, index: true },
  allocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", required: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true, index: true },
  // _id of the machine sub-document inside Client.machines (the existing register).
  machineId: { type: mongoose.Schema.Types.ObjectId, required: true },
  machineSerial: { type: String, required: true, trim: true },   // snapshot for display / search
  machineCategory: { type: String, default: "" },                 // stable category id at assignment time
  // Optional notification contact, required by the Supply borrow workflow (not by normal Store assignment).
  ownerUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  quantity: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true });

partAssignmentSchema.index({ allocation: 1, machineId: 1 }, { unique: true, name: "uniq_allocation_machine_assignment" });

export default mongoose.models.PartAssignment || mongoose.model("PartAssignment", partAssignmentSchema);

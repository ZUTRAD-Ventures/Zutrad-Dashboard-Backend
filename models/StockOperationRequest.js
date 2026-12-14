import mongoose from "mongoose";

const stockOperationRequestSchema = new mongoose.Schema({
  type: { type: String, enum: ["transfer", "adjustment", "machine_correction"], required: true },
  item: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true },
  sourceAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
  destinationAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
  allocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
  // Not used by machine_correction (FSR-STO-077), which moves every reconciled balance.
  quantity: { type: Number, required: function () { return this.type !== "machine_correction"; }, validate: Number.isInteger },
  // FSR-STO-077 payload: the new machine type, the new unique stock code, and the
  // replacement item once approved.
  correction: {
    type: new mongoose.Schema({
      targetMachine: { type: String, trim: true },
      targetMachineCategory: { type: mongoose.Schema.Types.ObjectId, ref: "MachineCategory" },
      newStockCode: { type: String, trim: true, maxlength: 100 },
      newItem: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem" },
    }, { _id: false }),
    default: undefined,
  },
  reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 500 },
  evidenceDescription: { type: String, trim: true, default: "", maxlength: 500 },
  status: { type: String, enum: ["Pending", "Approved", "Rejected"], default: "Pending", index: true },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  reviewedAt: { type: Date, default: null },
  rejectionReason: { type: String, trim: true, default: "", maxlength: 500 },
  movementIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "StockMovement" }],
}, { timestamps: true });

stockOperationRequestSchema.index({ status: 1, createdAt: -1 });
stockOperationRequestSchema.index({ requestedBy: 1, createdAt: -1 });

export default mongoose.models.StockOperationRequest || mongoose.model("StockOperationRequest", stockOperationRequestSchema);

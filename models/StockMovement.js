import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";

const stockMovementSchema = new mongoose.Schema({
  item: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true, index: true },
  allocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", required: true, index: true },
  ownerType: { type: String, enum: ["general", "client"], required: true },
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", default: null },
  movementType: {
    type: String,
    enum: [
      "opening", "migration_opening", "transfer_out", "transfer_in", "adjustment", "receipt", "supply_issue",
      // FSR-STO-065 / 068 / 069
      "assignment", "assignment_release", "assignment_move_out", "assignment_move_in",
      // FSR-STO-077: balances moved between the old and the replacement item
      "correction_out", "correction_in",
    ],
    required: true,
  },
  // "available" movements sum to the allocation's available balance (FSR-STO-027).
  // "assigned" movements (machine-to-machine moves) track a machine's assigned quantity.
  balanceScope: { type: String, enum: ["available", "assigned"], default: "available" },
  // Machine references for assignment movements (FSR-STO-069: linked to both machines).
  machine: { type: new mongoose.Schema({ machineId: mongoose.Schema.Types.ObjectId, serial: String, client: mongoose.Schema.Types.ObjectId }, { _id: false }), default: undefined },
  counterpartMachine: { type: new mongoose.Schema({ machineId: mongoose.Schema.Types.ObjectId, serial: String, client: mongoose.Schema.Types.ObjectId }, { _id: false }), default: undefined },
  assignment: { type: mongoose.Schema.Types.ObjectId, ref: "PartAssignment", default: undefined },
  pairId: { type: mongoose.Schema.Types.ObjectId, default: undefined },      // shared by the two halves of a paired movement
  counterpartItem: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", default: undefined },
  quantityChange: { type: Number, required: true, validate: Number.isInteger },
  balanceBefore: { type: Number, required: true, min: 0, validate: Number.isInteger },
  balanceAfter: { type: Number, required: true, min: 0, validate: Number.isInteger },
  operationRequest: { type: mongoose.Schema.Types.ObjectId, ref: "StockOperationRequest" },
  sourceAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
  destinationAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
  relatedSupply: { type: mongoose.Schema.Types.ObjectId, ref: "Supply", default: null },
  receiptReference: { type: String, trim: true },
  sourceReference: { type: String, trim: true, default: "" },
  reason: { type: String, trim: true, default: "" },
  evidenceDescription: { type: String, trim: true, default: "" },
  effectiveAt: { type: Date, default: Date.now },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  systemCreated: { type: Boolean, default: false },
}, { timestamps: { createdAt: true, updatedAt: false } });

stockMovementSchema.pre("validate", function () {
  if (Number.isInteger(this.balanceBefore) && Number.isInteger(this.balanceAfter) && Number.isInteger(this.quantityChange)
      && this.balanceBefore + this.quantityChange !== this.balanceAfter) {
    this.invalidate("balanceAfter", "Movement balanceAfter must equal balanceBefore plus quantityChange.");
  }
});

// One transfer request produces one debit and one credit; one adjustment or
// receipt produces exactly one movement. These indexes prevent retry duplicates.
stockMovementSchema.index(
  { operationRequest: 1, movementType: 1, allocation: 1 },
  { unique: true, partialFilterExpression: { operationRequest: { $type: "objectId" } }, name: "uniq_request_allocation_movement" }
);
stockMovementSchema.index({ receiptReference: 1 }, { unique: true, partialFilterExpression: { receiptReference: { $type: "string" } }, name: "uniq_receipt_reference" });
stockMovementSchema.index({ item: 1, createdAt: -1 });
immutableRecords(stockMovementSchema, { name: "Stock movement" });

export default mongoose.models.StockMovement || mongoose.model("StockMovement", stockMovementSchema);

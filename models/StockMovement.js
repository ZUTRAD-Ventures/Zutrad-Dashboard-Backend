import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";
import { MOVEMENT_KINDS, SUPPLY_MOVEMENT_TYPES, movementProblems } from "../utils/movementContract.js";
export { MOVEMENT_KINDS };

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
      "correction_out", "correction_in", ...Object.values(SUPPLY_MOVEMENT_TYPES).filter(t => t !== "supply_issue"),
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
  quantityChange: { type: Number, required: true, validate: Number.isSafeInteger },
  balanceBefore: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  balanceAfter: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  // Supply-specific provenance, retained alongside the canonical Store fields.
  // Old movement rows keep their original shape until migration. New rows use
  // allocation/quantityChange/balanceBefore, plus these audit links for Supply.
  seq: { type: Number, validate: Number.isSafeInteger },
  kind: { type: String, enum: MOVEMENT_KINDS },
  storeItem: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem" },
  serialNumber: { type: String },
  delta: { type: Number, validate: Number.isSafeInteger },
  postedAt: { type: Date },
  effectiveDate: { type: String, default: "" },
  supply: { type: mongoose.Schema.Types.ObjectId, ref: "Supply", default: null },
  supplyLine: { type: mongoose.Schema.Types.ObjectId, default: null },
  obligation: { type: mongoose.Schema.Types.ObjectId, ref: "Obligation", default: null },
  approval: { type: mongoose.Schema.Types.ObjectId, ref: "SupplyApproval", default: null },
  initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  machineAssignment: { type: mongoose.Schema.Types.ObjectId, ref: "PartAssignment", default: null },
  operationRequest: { type: mongoose.Schema.Types.ObjectId, ref: "StockOperationRequest" },
  sourceAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
  destinationAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
  relatedSupply: { type: mongoose.Schema.Types.ObjectId, ref: "Supply", default: null },
  supplyReceiptReference:{type:String,trim:true},
  receiptReference: { type: String, trim: true },
  reversesMovement: {type:mongoose.Schema.Types.ObjectId,ref:"StockMovement",default:undefined},
  sourceReference: { type: String, trim: true, default: "" },
  reason: { type: String, trim: true, default: "" },
  evidenceDescription: { type: String, trim: true, default: "" },
  effectiveAt: { type: Date, default: Date.now },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  systemCreated: { type: Boolean, default: false },
}, { timestamps: { createdAt: true, updatedAt: false } });

stockMovementSchema.pre("validate", function () {
  if (!this.isNew) return;
  if (Object.hasOwn(SUPPLY_MOVEMENT_TYPES, this.kind)) {
    // Store history uses effectiveAt/createdBy; Supply history uses postedAt/initiatedBy.
    this.effectiveAt = this.postedAt;
    this.createdBy = this.initiatedBy;
  }
  for (const [field, message] of Object.entries(movementProblems(this))) this.invalidate(field, message);
});

// One transfer request produces one debit and one credit; one adjustment or
// receipt produces exactly one movement. These indexes prevent retry duplicates.
stockMovementSchema.index(
  { operationRequest: 1, movementType: 1, allocation: 1 },
  { unique: true, partialFilterExpression: { operationRequest: { $type: "objectId" } }, name: "uniq_request_allocation_movement" }
);
stockMovementSchema.index({ receiptReference: 1 }, { unique: true, partialFilterExpression: { receiptReference: { $type: "string" } }, name: "uniq_receipt_reference" });
stockMovementSchema.index({ item: 1, createdAt: -1 });
// Only Supply movements carry seq. The old non-sparse unique seq index must
// be migrated before mixed Store/Supply inserts can be enabled.
stockMovementSchema.index({ seq: 1 }, { unique: true, partialFilterExpression: { seq: { $type: "number" } }, name: "uniq_supply_movement_seq" });
stockMovementSchema.index({ postedAt: 1, seq: 1 });
stockMovementSchema.index({ supply: 1, supplyLine: 1, kind: 1 }, { unique: true,
  partialFilterExpression: { kind: { $in: ["supply_out", "supply_reversal_in"] } } });
// NFSR-SUP-001: per-transaction reconciliation looks movements up by approval and by line.
stockMovementSchema.index({ approval: 1 });
stockMovementSchema.index({ supplyLine: 1, kind: 1 });
immutableRecords(stockMovementSchema, { name: "Stock movement" });

export default mongoose.models.StockMovement || mongoose.model("StockMovement", stockMovementSchema);

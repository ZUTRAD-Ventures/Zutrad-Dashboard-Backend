import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";

// Append-only record of every change to a Store quantity made by the Supply module
// (FSR-SUP-005 "linked movement"). Rows are never edited or removed.
//
//  postedAt       when the stock really moved (server clock). This is the ONLY date
//                 movements are ordered or reported by (FSR-SUP-003).
//  effectiveDate  the supply date the user gave (informational; never used to order
//                 or to place the movement in an accounting period).
//  seq            increasing number; with postedAt it fixes the order.
export const MOVEMENT_KINDS = Object.freeze([
  "supply_out", "supply_reversal_in",
  "repayment_receipt_in", "repayment_transfer_out", "repayment_transfer_in",
  "settlement_reversal_out", "settlement_reversal_in",
  // a direct edit on the Store page: no approval, but never unrecorded (FSR-SUP-005 "linked movement")
  "manual_adjustment",
]);
// Kinds that happen outside the Supply approval workflow.
const needsApproval = function () { return this.kind !== "manual_adjustment"; };

const StockMovementSchema = new mongoose.Schema(
  {
    seq: { type: Number, required: true, unique: true },
    kind: { type: String, enum: MOVEMENT_KINDS, required: true },
    machineAssignment: { type: mongoose.Schema.Types.ObjectId, ref: "MachineAssignment", default: null },
    storeItem: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true, index: true },
    serialNumber: { type: String, required: true },
    delta: { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
    postedAt: { type: Date, required: true },
    effectiveDate: { type: String, default: "" }, // "YYYY-MM-DD" or empty
    supply: { type: mongoose.Schema.Types.ObjectId, ref: "Supply", default: null },
    supplyLine: { type: mongoose.Schema.Types.ObjectId, default: null },
    obligation: { type: mongoose.Schema.Types.ObjectId, ref: "Obligation", default: null },
    approval: { type: mongoose.Schema.Types.ObjectId, ref: "SupplyApproval", required: needsApproval, default: null },
    initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: needsApproval, default: null },
  },
  { timestamps: false }
);

StockMovementSchema.index({ postedAt: 1, seq: 1 });
// A supply line takes stock out exactly once and gives it back at most once
// (FSR-SUP-005, 042): the database itself refuses a second movement.
StockMovementSchema.index(
  { supply: 1, supplyLine: 1, kind: 1 },
  { unique: true, partialFilterExpression: { kind: { $in: ["supply_out", "supply_reversal_in"] } } }
);
StockMovementSchema.plugin(immutableRecords, { name: "Stock movement" });

export default mongoose.model("StockMovement", StockMovementSchema);

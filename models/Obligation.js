import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";
import { itemTypeKeys, DEFAULT_ITEM_TYPE } from "./itemTypes.js";

// The owed record for ONE cross-client supply line (FSR-SUP-007): the source
// client's stock was given to the borrower and must be replaced.
//
// `outstanding` is changed only by conditional atomic updates (never below 0, never
// above `quantity`), so two repayments at once cannot both pass. Every change is
// ALSO written to the append-only SupplyLedger, which stays the audit trail;
// scripts/check-supply-integrity.js compares the two.
const ObligationSchema = new mongoose.Schema(
  {
    machineAssignment: { type: mongoose.Schema.Types.ObjectId, ref: "PartAssignment", default: null },
    sourceMachineSerial: { type: String, default: "" },
    sourceClient:   { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true },   // is owed
    borrowerClient: { type: mongoose.Schema.Types.ObjectId, ref: "Client", default: null },    // received the stock (null: unknown legacy)
    sourceItem:     { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true }, // catalog identity
    sourceAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation" }, // the owed owner's allocation
    serialNumber:   { type: String, required: true },
    itemType:       { type: String, enum: itemTypeKeys, default: DEFAULT_ITEM_TYPE }, // consumables have no part number
    partNumber:     { type: String, default: "" },
    goodsSupplied:  { type: String, default: "" },
    quantity:       { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    outstanding:    { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    status:         { type: String, enum: ["open", "settled", "reversed"], default: "open" },
    reminderCheckedAt: { type: Date, default: null },
    originalBorrowAt: { type: Date, immutable: true },
    stockCode: { type: String, default: "" },
    originSupply:   { type: mongoose.Schema.Types.ObjectId, ref: "Supply", default: null },
    originLine:     { type: mongoose.Schema.Types.ObjectId, default: undefined }, // undefined (not null) so the sparse unique index skips legacy rows
    originApproval: { type: mongoose.Schema.Types.ObjectId, ref: "SupplyApproval", default: null },
    legacy:         { type: Boolean, default: false }, // created by the migration from pre-approval ledger rows
  },
  { timestamps: true }
);

ObligationSchema.pre("validate", function () {
  if (this.isNew && !this.legacy) {
    for (const field of ["sourceAllocation", "originSupply", "originLine", "originApproval"]) {
      if (!this[field]) this.invalidate(field, "An approved borrow must identify its source and approval.");
    }
  }
  if (this.outstanding > this.quantity) this.invalidate("outstanding", "Outstanding cannot exceed original quantity.");
});
ObligationSchema.index({ sourceAllocation: 1, status: 1 });

// one obligation per supply line: a second post of the same line cannot create another
ObligationSchema.index({ originLine: 1 }, { unique: true, sparse: true });
ObligationSchema.index({ sourceClient: 1, status: 1 });
ObligationSchema.plugin(refNumberPlugin, { name: "obligation", prefix: "OB" });

export default mongoose.model("Obligation", ObligationSchema);

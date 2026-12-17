import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";

// ── SupplyLedger ──────────────────────────────────────────────────────────────
// An append-only record of stock that was taken from one client's holding and
// given to another. "Owed" is never stored as a number you edit. It is worked
// out by adding up qtyChange for each (client, serialNumber):
//
//   qtyChange < 0  -> stock was taken (we owe that client more)
//   qtyChange > 0  -> stock was replaced or the supply entry was deleted
//
// Never update or delete rows here. Fix mistakes by adding a new row.
// (The one exception is routes/supply.js undoing a row it only just inserted
// when the matching supply entry failed to save.)
const SupplyLedgerSchema = new mongoose.Schema(
  {
    // the client who is OWED (the one the stock was taken FROM)
    machineAssignment: { type: mongoose.Schema.Types.ObjectId, ref: "PartAssignment", default: null },
    sourceAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation" },
    sourceMachineSerial: { type: String, default: "" },
    client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true },
    // the store item's serial number, trimmed + uppercased
    serialNumber: {
      type: String,
      required: true,
      trim: true,
      set: (v) => String(v ?? "").trim().toUpperCase(),
    },
    goodsSupplied: { type: String, trim: true, default: "" },
    qtyChange: { type: Number, required: true, validate: Number.isSafeInteger },
    // borrowed_out / settled / reversed (borrow undone) as before; settlement_reversed
    // puts a reversed repayment back on the debt (FSR-SUP-017).
    type: { type: String, enum: ["borrowed_out", "settled", "reversed", "settlement_reversed", "write_off"], required: true },
    relatedSupply: { type: mongoose.Schema.Types.ObjectId, ref: "Supply", default: null },
    relatedLine: { type: mongoose.Schema.Types.ObjectId, default: null }, // the supply line a borrow came from
    note: { type: String, trim: true, maxlength: 500, default: "" },
    // Added with the approval workflow. Older rows have none of these.
    obligation: { type: mongoose.Schema.Types.ObjectId, ref: "Obligation", default: null },
    approval: { type: mongoose.Schema.Types.ObjectId, ref: "SupplyApproval", default: null },
    reverses: { type: mongoose.Schema.Types.ObjectId, ref: "SupplyLedger", default: undefined }, // set on settlement_reversed
    writeOff: { type: mongoose.Schema.Types.Mixed, default: undefined },
    receiptRef: { type: String, trim: true, default: "" },
    sourceKind: { type: String, default: "" },        // external_receipt | general_stock | borrower_stock
    movements: { type: [mongoose.Schema.Types.ObjectId], default: [] }, // StockMovement ids

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  // only createdAt: rows are never edited, so there is no updatedAt
  { timestamps: { createdAt: true, updatedAt: false } }
);

// New events are always linked to the approved obligation and allocation.
// Historical rows are read as-is; the migration will backfill references.
SupplyLedgerSchema.pre("validate", function () {
  if (!this.isNew) return;
  for (const field of ["sourceAllocation", "obligation", "approval"]) {
    if (!this[field]) this.invalidate(field, "Approved ledger events require this reference.");
  }
  if (this.type === "borrowed_out" && (!this.relatedSupply || !this.relatedLine)) this.invalidate("relatedLine", "A borrow must identify its supply line.");
  if (this.type === "settlement_reversed" && !this.reverses) this.invalidate("reverses", "A settlement reversal must identify its original event.");
  if (this.type === "borrowed_out" || this.type === "settlement_reversed") {
    if (!(this.qtyChange < 0)) this.invalidate("qtyChange", "Borrow and settlement reversal must increase debt.");
  } else if (!(this.qtyChange > 0)) this.invalidate("qtyChange", "Settlement, reversal and write-off must decrease debt.");
});
// The old per-supply unique index would block multi-line borrowing. Phase 6
// must retire it after validating existing rows; never silently drop it at startup.
SupplyLedgerSchema.index({ relatedSupply: 1, relatedLine: 1 }, { unique: true,
  partialFilterExpression: { type: "borrowed_out", relatedSupply: { $type: "objectId" }, relatedLine: { $type: "objectId" } },
  name: "uniq_borrow_obligation_per_line" });
SupplyLedgerSchema.index({ relatedSupply: 1, relatedLine: 1, type: 1 });
SupplyLedgerSchema.index({ client: 1, serialNumber: 1 });
SupplyLedgerSchema.index({ relatedSupply: 1 });
SupplyLedgerSchema.index({ obligation: 1, type: 1 });
SupplyLedgerSchema.index({ approval: 1 }); // NFSR-SUP-001 per-transaction reconciliation
SupplyLedgerSchema.index({ reverses: 1 }, { unique: true, sparse: true }); // a settlement can be reversed once

SupplyLedgerSchema.plugin(immutableRecords, {name: "Supply ledger"});

export default mongoose.model("SupplyLedger", SupplyLedgerSchema);

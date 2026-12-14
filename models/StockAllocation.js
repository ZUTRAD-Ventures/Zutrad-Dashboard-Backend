import mongoose from "mongoose";

const stockAllocationSchema = new mongoose.Schema({
  item: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true, index: true },
  ownerType: { type: String, enum: ["general", "client"], required: true },
  // null for General Stock; otherwise the stable Client document id.
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "Client", default: null },
  ownerKey: { type: String, required: true },
  // AVAILABLE stock. The movement ledger's "available" scope sums to this number.
  quantity: { type: Number, required: true, min: 0, validate: Number.isSafeInteger, default: 0 },
  // Units of this allocation currently assigned to machines (FSR-STO-065). Owner
  // total = quantity + assignedQuantity; assigning moves units between the two and
  // never changes the owner total.
  assignedQuantity: { type: Number, min: 0, validate: Number.isSafeInteger, default: 0 },
  // Low-stock alert state (FSR-STO-016): flagged flips false -> true exactly once
  // per crossing, which is what makes "no repeat alert until recovery" hold.
  lowStock: {
    flagged: { type: Boolean, default: false },
    since: { type: Date, default: null },
  },
}, { timestamps: true });

stockAllocationSchema.pre("validate", function () {
  if (this.ownerType === "general") {
    if (this.ownerId) this.invalidate("ownerId", "General Stock allocations cannot reference a client.");
    if (this.ownerKey !== "general") this.invalidate("ownerKey", "General Stock ownerKey must be 'general'.");
  }
  if (this.ownerType === "client") {
    if (!this.ownerId) this.invalidate("ownerId", "Client allocations require an ownerId.");
    if (this.ownerId && this.ownerKey !== `client:${String(this.ownerId)}`) {
      this.invalidate("ownerKey", "Client allocation ownerKey must match its ownerId.");
    }
  }
});

stockAllocationSchema.index({ item: 1, ownerKey: 1 }, { unique: true, name: "uniq_item_owner_allocation" });
stockAllocationSchema.index({ ownerType: 1, ownerId: 1 });

export default mongoose.models.StockAllocation || mongoose.model("StockAllocation", stockAllocationSchema);

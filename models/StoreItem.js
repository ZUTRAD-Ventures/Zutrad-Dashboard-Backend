import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";
import { normalizeSerial, normalizeStockCode } from "../utils/normalize.js";
import { MACHINE_TYPES, canonicalMachine, isActiveMachineName } from "../utils/machineCatalog.js";
import { checkSerialForMachine, SerialError } from "../utils/serialFormat.js";
import { FIELD_LIMITS, ITEM_TYPES, PART_CLASSIFICATIONS } from "../config/storePolicy.js";

// Re-exported so existing imports keep working. MACHINE_TYPES is the live list of
// ACTIVE categories (machine master data, FSR-STO-028), not a fixed enum.
export { MACHINE_TYPES, ITEM_TYPES, PART_CLASSIFICATIONS, canonicalMachine };

const storeItemSchema = new mongoose.Schema({
  // StoreItem is the stable catalog identity. Owner-specific balances live in
  // StockAllocation; quantities must never be edited on this document.
  itemType: { type: String, enum: ITEM_TYPES, required: true, immutable: true },
  stockCode: { type: String, trim: true, maxlength: FIELD_LIMITS.stockCode.max, default: null },
  stockCodeKey: { type: String, select: false },
  // System-issued serial. Kept separate from stockCode and manufacturer P/N.
  serialNumber: {
    type: String, required: true, unique: true, trim: true, immutable: true, set: normalizeSerial,
    validate: {
      validator(value) {
        if (typeof this?.isNew !== "boolean" || !this.isNew) return true;
        try { checkSerialForMachine(value, this.machine); return true; }
        catch (err) { if (err instanceof SerialError) return false; throw err; }
      },
      message: "Serial must be PREFIX-NNNN with the prefix of the record's machine type.",
    },
  },
  partNumber: {
    type: String, trim: true, uppercase: true, default: "", maxlength: FIELD_LIMITS.manufacturerPartNumber.max,
    validate: {
      validator(value) { return this.itemType !== "Consumable" || !String(value ?? "").trim(); },
      message: "Consumables cannot have a manufacturer part number.",
    },
  },
  machinePart: { type: String, required: true, trim: true, maxlength: FIELD_LIMITS.description.max },
  // Machine type as typed at registration; the current display name always comes
  // from the catalogue (getter), so renaming a category never rewrites a record.
  machine: {
    type: String, required: true, immutable: true, set: canonicalMachine, get: canonicalMachine,
    validate: {
      validator(value) { return !this.isNew || isActiveMachineName(value); },
      message: (props) => `${props.value} is not an active machine type.`,
    },
  },
  // Stable machine id (FSR-STO-021, 028). Unset only for records created before the
  // machine master data existed; scripts/migrate-store-fsr.js back-fills it.
  machineCategory: { type: mongoose.Schema.Types.ObjectId, ref: "MachineCategory", immutable: true },

  // FSR-STO-057 / 060: Parts must carry Main or Spare; Consumables must not.
  // There is deliberately NO default (the old default silently made every part "Main").
  classification: { type: String, enum: PART_CLASSIFICATIONS },
  // pending_review = legacy part waiting in the migration exception queue.
  classificationStatus: { type: String, enum: ["confirmed", "pending_review"] },
  classificationReview: {
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    at: { type: Date },
    evidence: { type: String, trim: true, maxlength: 500 },
  },

  // Lifecycle (FSR-STO-010): isActive=false means archived. Records stay readable.
  isActive: { type: Boolean, default: true },
  archivedAt: { type: Date, default: null },
  archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  archiveReason: { type: String, trim: true, default: "", maxlength: 500 },

  // FSR-STO-077: a wrongly typed item is never edited; it is superseded by a new one.
  supersededBy: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", default: null },
  correctedFrom: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", immutable: true },
  correctionLink: {
    type: new mongoose.Schema({
      fromItem: { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem" },
      fromSerial: String, fromStockCode: String, fromMachine: String,
      request: { type: mongoose.Schema.Types.ObjectId, ref: "StockOperationRequest" },
      at: Date,
    }, { _id: false }),
    immutable: true,
  },
  // FSR-STO-051: a Super Admin decided to keep a legacy serial exactly as it is.
  legacySerialAccepted: {
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, at: Date, note: { type: String, maxlength: 500 },
  },

  // FSR-STO-011 metadata.
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

  // Kept only so databases from before the allocation model can be migrated.
  legacySerialNumber: { type: String, trim: true, immutable: true },
  quantity: { type: Number, min: 0, select: false },
  client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", select: false },
}, { timestamps: true, toJSON: { getters: true } });

storeItemSchema.pre("validate", function () {
  // Legacy balance fields remain readable for migration only. New stock lives in StockAllocation.
  if (this.isNew && this.quantity !== undefined) this.invalidate("quantity", "Use a stock allocation for balances.");
  if (this.isNew && this.client != null) this.invalidate("client", "Use a stock allocation for ownership.");
  if (this.stockCode !== undefined && this.stockCode !== null && String(this.stockCode).trim()) {
    this.stockCode = String(this.stockCode).normalize("NFKC").trim();
    this.stockCodeKey = normalizeStockCode(this.stockCode);
  } else {
    this.stockCode = null;
    this.stockCodeKey = undefined;
  }
  if (this.itemType === "Consumable") {
    if (String(this.partNumber ?? "").trim()) this.invalidate("partNumber", "Consumables cannot have a manufacturer part number.");
    if (this.classification) this.invalidate("classification", "Consumables have no Main or Spare classification.");
  }
  if (this.itemType === "Part" && this.isNew) {
    if (!this.classification) this.invalidate("classification", "Main or Spare is required for a part.");
    else if (!this.classificationStatus) this.classificationStatus = "confirmed";
  }
});

const immutableStoreFields = ["quantity", "client", "serialNumber", "refNo", "itemType", "machine", "machineCategory", "legacySerialNumber", "correctedFrom", "correctionLink"];
const touchedPaths = (update) => {
  const paths = new Set();
  const walk = (obj) => {
    for (const [key, value] of Object.entries(obj ?? {})) {
      if (key.startsWith("$")) {
        if (key === "$rename") for (const target of Object.values(value ?? {})) paths.add(String(target).split(".")[0]);
        if (value && typeof value === "object") walk(value);
      }
      else paths.add(key.split(".")[0]);
    }
  };
  walk(update);
  return paths;
};
storeItemSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], function () {
  const update = this.getUpdate();
  if (Array.isArray(update) || this.op === "replaceOne" || this.op === "findOneAndReplace") throw new SerialError("SERIAL_IMMUTABLE", "Catalog identity cannot be replaced or updated using a pipeline.");
  const hit = immutableStoreFields.find((field) => touchedPaths(update).has(field));
  if (hit) throw new SerialError("SERIAL_IMMUTABLE", `${hit} cannot be changed once the record is saved.`);
});

storeItemSchema.pre("save", function () {
  if (!this.isNew && (this.isModified("quantity") || this.isModified("client"))) throw new SerialError("SERIAL_IMMUTABLE", "Legacy balances cannot be edited; use StockAllocation.");
});

storeItemSchema.index({ stockCodeKey: 1 }, { unique: true, sparse: true, name: "uniq_store_stock_code" });
storeItemSchema.index({ machineCategory: 1, isActive: 1 });
storeItemSchema.plugin(refNumberPlugin, { name: "store", prefix: "ST" });

export default mongoose.models.StoreItem || mongoose.model("StoreItem", storeItemSchema);

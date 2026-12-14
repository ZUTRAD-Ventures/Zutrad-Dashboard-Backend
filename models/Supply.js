import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";
import { itemTypeKeys, DEFAULT_ITEM_TYPE } from "./itemTypes.js";

// ── attachment sub-schema ─────────────────────────────────────────────────────
// name:       original filename shown to the user (e.g. "invoice.pdf")
// storedName: unique filename on disk. Legacy entries have name only; the download
//             route returns a clear error if storedName is missing.
const AttachmentSchema = new mongoose.Schema(
  {
    name:       { type: String, required: true },
    storedName: { type: String, default: null },
    mimetype:   { type: String, default: null },
    size:       { type: Number, default: null },
    scanStatus: {type:String,enum:["pending","clean","infected","failed"],default:"pending"},
    removedAt: {type:Date,default:null}, removedBy: {type:mongoose.Schema.Types.ObjectId,default:null}, removalReason: String, retentionUntil:Date, legalHold: {type:Boolean,default:false},
  },
  { _id: false }
);

// ── one line of a supply entry (FSR-SUP-002, 033, 035) ────────────────────────
// Identity fields (itemType ... machine) are a SNAPSHOT copied from the Store row by
// the server. They are never taken from the request and stay as they were even if
// the Store row is edited later.
const LineSchema = new mongoose.Schema({
  storeItem:    { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", required: true },
  // Immutable source allocation; old lines are backfilled in the migration, not guessed here.
  storeAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation" },
  itemType:     { type: String, enum: itemTypeKeys, default: DEFAULT_ITEM_TYPE },
  serialNumber: { type: String, required: true },
  partNumber:   { type: String, default: "" },        // always blank for consumables (FSR-SUP-035)
  stockCode:    { type: String, default: "" },        // the Store reference (ST-0001) at request time (FSR-SUP-033)
  goodsSupplied:{ type: String, required: true },     // the item's description at request time
  machine:      { type: String, default: "" },
  quantity:     { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  sourceKind: { type: String, enum: ["general_stock", "own_allocation", "other_client", "machine"] },
  machineAssignment: { type: mongoose.Schema.Types.ObjectId, ref: "PartAssignment", default: null },
  sourceMachineId: { type: mongoose.Schema.Types.ObjectId, default: null },
  sourceMachineSerial: { type: String, default: "" },
  impactAssessment: { type: String, trim: true, maxlength: 500, default: "" },
  // Whose stock it comes from: null = General Stock, otherwise the allocation's owner.
  sourceOwner:  { type: mongoose.Schema.Types.ObjectId, ref: "Client", default: null },
  // Cross-client lines only (FSR-SUP-006). takenFrom === sourceOwner.
  takenFrom:    { type: mongoose.Schema.Types.ObjectId, ref: "Client", default: null },
  transferNote: { type: String, trim: true, maxlength: 500, default: "" },
  // ── state: the only parts of a line that may change after it is created ──
  status:       { type: String, enum: ["pending", "posted", "reversed"], default: "pending" },
  postedAt:     { type: Date, default: null },
  movement:     { type: mongoose.Schema.Types.ObjectId, ref: "StockMovement", default: null },
  obligation:   { type: mongoose.Schema.Types.ObjectId, ref: "Obligation", default: null },
  reversedAt:   { type: Date, default: null },
  reversal:     { type: mongoose.Schema.Types.ObjectId, ref: "SupplyApproval", default: null },
  stockRestored:{ type: Boolean, default: null },
});

// The line fields that are STATE. Everything else on a line is identity and is locked
// once the entry exists (FSR-SUP-018).
export const LINE_STATE_FIELDS = Object.freeze(["status", "postedAt", "movement", "obligation", "reversedAt", "reversal", "stockRestored"]);

// Entry statuses:
//   pending_approval  waiting for a different Super Admin (no stock moved)
//   rejected          refused by a different Super Admin (no stock moved)
//   withdrawn         taken back by the person who asked, before anyone decided (no stock moved)
//   posted            approved; stock moved
//   reversed          every line reversed (a partly reversed entry stays "posted";
//                     its lines say which are reversed)
// Entries saved before approvals existed have no status and count as posted.
export const ENTRY_STATUSES = ["pending_approval", "rejected", "withdrawn", "expired", "posted", "reversed"];
export const UNPOSTED_STATUSES = ["rejected", "withdrawn"]; // the only entries that may be hard-deleted

const ref = (name) => ({ type: mongoose.Schema.Types.ObjectId, ref: name, default: null });

const SupplySchema = new mongoose.Schema(
  {
    // Entry-level data, held once for all lines (FSR-SUP-038, 043)
    lines: { type: [LineSchema], default: [] },
    client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true }, // the recipient
    status: { type: String, enum: ENTRY_STATUSES, default: "pending_approval", index: true },

    // FSR-SUP-003: the date the goods were really supplied (a business day in
    // Africa/Lagos) and, separately, when the stock was posted (set by the server
    // at approval, never by a request).
    supplyDate:    { type: Date, required: true },
    supplyDateKey: { type: String, default: "" },
    postedAt:      { type: Date, default: null },
    backdateReason:{ type: String, trim: true, maxlength: 500, default: "" },

    approval: ref("SupplyApproval"),
    importBatch: {type:String,default:null,index:true},
    evidenceHold: {type:Boolean,default:false},
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },   // who requested it
    attachments: { type: [AttachmentSchema], default: [] },                         // shared by every line (FSR-SUP-043)

    // ── correction chain (FSR-SUP-018) ──
    // A replacement is a NEW entry linked to a fully reversed original. At most one
    // replacement may be live (pending or posted) per original; a rejected or
    // withdrawn replacement releases the link so another can be logged.
    replaces:          ref("Supply"),
    replacementActive: { type: Boolean, default: undefined },
    replacedBy:        ref("Supply"),

    // ── legacy single-line fields (entries created before lines existed) ──
    legacyCutover: { type: mongoose.Schema.Types.Mixed, immutable: true },
    partNumber: { type: String, trim: true },
    goodsSupplied: { type: String, trim: true },
    serialNumber:  { type: String, trim: true },
    quantity:      { type: Number, min: 1 },
    storeItem:     { type: mongoose.Schema.Types.ObjectId, ref: "StoreItem", default: null },
    // Flat allocation reference from the Store branch is retained for historical entries.
    storeAllocation: { type: mongoose.Schema.Types.ObjectId, ref: "StockAllocation", default: null },
    takenFrom:     { type: mongoose.Schema.Types.ObjectId, ref: "Client", default: null },
    transferNote:  { type: String, trim: true, maxlength: 500, default: "" },
  },
  { timestamps: true }
);

// New requests must use the unified allocation model. Existing flat/line records
// remain readable and are converted only by an audited migration.
SupplySchema.pre("validate", function () {
  if (!this.isNew) return;
  if (this.legacyCutover) this.invalidate("legacyCutover", "Only the reviewed offline migration may mark historical entries.");
  if (!this.lines?.length) this.invalidate("lines", "New supplies require at least one line.");
  if (this.status !== "pending_approval") this.invalidate("status", "New supplies must await independent approval.");
  for (const [i, line] of (this.lines ?? []).entries()) {
    if (!line.sourceKind) this.invalidate(`lines.${i}.sourceKind`, "A source kind is required.");
    if (line.itemType === "consumable" && line.partNumber) this.invalidate(`lines.${i}.partNumber`, "Consumables cannot have a part number.");
    if (!line.storeAllocation) this.invalidate(`lines.${i}.storeAllocation`, "A source allocation is required.");
    if (line.status !== "pending") this.invalidate(`lines.${i}.status`, "New lines must await approval.");
    if (line.sourceKind === "machine" && !line.machineAssignment) this.invalidate(`lines.${i}.machineAssignment`, "An assigned machine part is required.");
  }
});
SupplySchema.index({ createdAt: -1 });
SupplySchema.index({ "lines._id": 1 });
SupplySchema.index({ replaces: 1 }, { unique: true, partialFilterExpression: { replacementActive: true } });

// ── immutability (FSR-SUP-018) ───────────────────────────────────────────────
// Posted supply details are never edited in place. What may change is state only:
// the entry's status / posting / approval / replacement link and each line's state
// fields. (Services that must undo a step on a standalone database use the raw
// collection on purpose, like utils/audit.js; nothing else may.)
const PROTECTED_ENTRY = [
  "client", "supplyDate", "supplyDateKey", "backdateReason", "user", "attachments", "replaces",
  "legacyCutover", "partNumber", "goodsSupplied", "serialNumber", "quantity", "storeItem", "storeAllocation", "takenFrom", "transferNote",
];
export const LOCKED_MESSAGE = "Supply details cannot be edited. Reverse the entry and log a replacement.";

export const isProtectedPath = (path) => {
  const [head, , field] = String(path).split(".");
  if (head === "lines") return !(field && LINE_STATE_FIELDS.includes(field)); // "lines", "lines.0", "lines.0.quantity" ... are locked
  return PROTECTED_ENTRY.includes(head);
};

SupplySchema.pre("save", function lockDetails(next) {
  next(!this.isNew && this.directModifiedPaths().some(isProtectedPath) ? new Error(LOCKED_MESSAGE) : undefined);
});
// FSR-SUP-003: the posting timestamp is written ONCE, by the approval that moves the entry out of
// pending_approval (the update is filtered on that status), and never rewritten afterwards.
export const POSTED_AT_MESSAGE = "The posting timestamp is set once, when the entry is approved, and cannot be changed.";
export const rewritesPostingTime = (update, filter) => {
  const paths = Object.entries(update ?? {}).flatMap(([k, v]) => (k.startsWith("$") ? Object.keys(v ?? {}) : [k]));
  return paths.includes("postedAt") && filter?.status !== "pending_approval";
};
SupplySchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"], function lockUpdates(next) {
  const update = this.getUpdate() ?? {};
  const replacing = this.op === "replaceOne" || this.op === "findOneAndReplace";
  const paths = Object.entries(update).flatMap(([k, v]) => (k.startsWith("$") ? Object.keys(v ?? {}) : [k]));
  // $push / $pull / $pop on a line array or any pipeline update could rewrite identity
  const structural = Object.entries(update).some(([k, v]) => ["$push", "$pull", "$pop", "$addToSet", "$pullAll"].includes(k) && Object.keys(v ?? {}).some((p) => p.split(".")[0] === "lines"));
  if (!replacing && !Array.isArray(update) && !structural && !paths.some(isProtectedPath) && rewritesPostingTime(update, this.getFilter())) return next(new Error(POSTED_AT_MESSAGE));
  next(replacing || Array.isArray(update) || structural || paths.some(isProtectedPath) ? new Error(LOCKED_MESSAGE) : undefined);
});
// the same rule for save(): no code path saves an existing entry's postedAt, so any change is refused
SupplySchema.pre("save", function lockPostedAt(next) {
  next(!this.isNew && this.directModifiedPaths().includes("postedAt") ? new Error(POSTED_AT_MESSAGE) : undefined);
});
// Only entries that never posted can be deleted (rejected or withdrawn). A pending
// entry has to be withdrawn or rejected first, so its approval request is never orphaned.
SupplySchema.pre(["deleteOne", "deleteMany", "findOneAndDelete"], { document: false, query: true }, async function keepHistory() {
  const blocked = await this.model.exists({ $and: [this.getFilter(), { status: { $nin: UNPOSTED_STATUSES } }] });
  if (blocked) throw new Error("Only rejected or withdrawn supply entries can be deleted. Reverse posted entries instead.");
});

// Short reference number (SP-0001) shown in the UI instead of the long Mongo _id.
SupplySchema.plugin(refNumberPlugin, { name: "supply", prefix: "SP" });

export default mongoose.model("Supply", SupplySchema);

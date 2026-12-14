import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";
import { REQUEST_KINDS } from "../utils/supplyRules.js";

// One collection for every request that needs a distinct Super Admin before it
// changes stock or debt (FSR-SUP-003, 005, 006, 011, 016, 017). A new kind of
// approval is a new handler in services/supply/handlers/ plus a name in
// REQUEST_KINDS; this model does not change.
const EvidenceSchema = new mongoose.Schema(
  { name: String, storedName: String, mimetype: String, size: Number, scanStatus: {type:String,default:"pending"} },
  { _id: false }
);

const SupplyApprovalSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: Object.values(REQUEST_KINDS), required: true, index: true },
    // withdrawn = taken back by the person who asked, before anyone decided
    status: { type: String, enum: ["pending", "approved", "rejected", "withdrawn", "expired"], default: "pending", index: true },
    // What is being changed: the Supply entry, the Obligation or the ledger row
    subject: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} }, // validated per kind, never trusted again without a re-check
    reason: { type: String, trim: true, maxlength: 500, default: "" },
    evidence: { type: [EvidenceSchema], default: [] },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    expiresAt: {type:Date,index:true},
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    decidedAt: { type: Date, default: null },
    decisionNote: { type: String, trim: true, maxlength: 500, default: "" },
    result: { type: mongoose.Schema.Types.Mixed, default: null }, // ids written when it was approved
    // While a request is pending or in force these keys are held, so the database
    // itself refuses a second request for the same receipt or the same line.
    uniqueKeys: { type: [String], default: undefined },
    // a retry of the same submit returns the first request instead of making another
    idempotencyKey: { type: String, default: undefined, maxlength: 100 },
  },
  { timestamps: true }
);

SupplyApprovalSchema.index({ uniqueKeys: 1 }, { unique: true, sparse: true });
SupplyApprovalSchema.index({ requestedBy: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });
SupplyApprovalSchema.index({ status: 1, createdAt: -1 });

SupplyApprovalSchema.plugin(refNumberPlugin, { name: "supplyapproval", prefix: "AP" });

export default mongoose.model("SupplyApproval", SupplyApprovalSchema);

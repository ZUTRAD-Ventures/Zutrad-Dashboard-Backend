// Small helpers shared by the Supply workflow. Everything a handler writes goes
// through these so it works both inside a MongoDB transaction (session) and in
// the undo-based fallback used on a standalone server (see utils/atomic.js).
import mongoose from "mongoose";
import AuditLog from "../../models/AuditLog.js";
import Client from "../../models/Client.js";
import StoreItem from "../../models/StoreItem.js";
import StockAllocation from "../../models/StockAllocation.js";
import { assertAllocationIdentity } from "./allocationContract.js";
import AccountingPeriod from "../../models/AccountingPeriod.js";
import { exactCI, isObjectIdString } from "../../utils/normalize.js";
import { fail, todayKey } from "../../utils/supplyRules.js";

export const so = (ctx) => (ctx.session ? { session: ctx.session } : {});
export const inSession = (query, ctx) => (ctx.session ? query.session(ctx.session) : query);

// Insert one document; the undo (standalone fallback) goes around any
// immutability guard on purpose, like utils/audit.js does.
export const insertOne = async (Model, doc, ctx) => {
  const [created] = await Model.create([doc], so(ctx));
  if (ctx.undo) ctx.undo.push(() => Model.collection.deleteOne({ _id: created._id }));
  return created;
};

export const audit = (ctx, action, entityId, details = {}) =>
  insertOne(AuditLog, { action, entity: "supply", entityId: String(entityId), actor: ctx.actor.id, details }, ctx);

// A client by id or exact company name. (The old "1-based position in the list"
// lookup is not accepted: the position changes whenever a client is added.)
export const findClient = async (ref, ctx) => {
  const text = typeof ref === "string" ? ref.trim() : "";
  if (!text) return null;
  if (isObjectIdString(text)) {
    const byId = await inSession(Client.findById(text), ctx);
    if (byId) return byId;
  }
  return inSession(Client.findOne({ companyName: exactCI(text) }), ctx);
};

// Allocation IDs are explicit. Never fall back to a serial/catalog lookup: an
// item may have several independent owner balances.
export const loadAllocationSource = async (ctx, allocationId, expectedItem = null) => {
  if (!isObjectIdString(String(allocationId ?? ""))) throw fail(422, "ALLOCATION_REQUIRED", "Choose a stock allocation.");
  const allocation = await inSession(StockAllocation.findById(allocationId), ctx);
  if (!allocation) throw fail(409, "ALLOCATION_MISSING", "The stock allocation no longer exists.");
  const item = await inSession(StoreItem.findById(allocation.item), ctx);
  assertAllocationIdentity(allocation,item,expectedItem);
  if (allocation.ownerId) {
    const owner = await inSession(Client.findById(allocation.ownerId),ctx);
    if (!owner || owner.isActive === false) throw fail(409,"SOURCE_CLIENT_INACTIVE","The stock owner is no longer an active client.");
  }
  return {allocation,item};
};

export const toId = (v) => (v && mongoose.isValidObjectId(v) ? new mongoose.Types.ObjectId(String(v)) : null);

// FSR-SUP-003: nothing is posted into a closed period. Posting is stamped with the
// day it really happens, so a backdated supply date never touches an old period.
export const assertPostingPeriodOpen = async (ctx) => {
  const key = todayKey(ctx.postedAt ?? new Date());
  const closed = await inSession(
    AccountingPeriod.findOne({ status: { $in: ["closed", "locked"] }, startKey: { $lte: key }, endKey: { $gte: key } }).select("startKey endKey").lean(),
    ctx
  );
  if (closed) {
    throw fail(409, "PERIOD_CLOSED", `The accounting period ${closed.startKey} to ${closed.endKey} is closed, so nothing can be posted today.`);
  }
};

export const evidenceOf = (files = []) =>
  files.map((f) => ({ name: f.originalname, storedName: f.filename, mimetype: f.mimetype, size: f.size, scanStatus: f.scanStatus ?? "pending" }));

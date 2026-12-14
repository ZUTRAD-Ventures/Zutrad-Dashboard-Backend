// Small helpers shared by the Supply workflow. Everything a handler writes goes
// through these so it works both inside a MongoDB transaction (session) and in
// the undo-based fallback used on a standalone server (see utils/atomic.js).
import mongoose from "mongoose";
import AuditLog from "../../models/AuditLog.js";
import Client from "../../models/Client.js";
import StoreItem from "../../models/StoreItem.js";
import AccountingPeriod from "../../models/AccountingPeriod.js";
import { exactCI, isObjectIdString, normalizeSerial } from "../../utils/normalize.js";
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

// A store row by id, or (older callers) by serial number.
export const findStoreItem = async (ref, ctx) => {
  if (typeof ref?.storeItemId === "string" && isObjectIdString(ref.storeItemId)) {
    return inSession(StoreItem.findById(ref.storeItemId), ctx);
  }
  if (typeof ref?.serialNumber === "string" && ref.serialNumber.trim()) {
    return inSession(StoreItem.findOne({ serialNumber: exactCI(normalizeSerial(ref.serialNumber)) }), ctx);
  }
  return null;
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

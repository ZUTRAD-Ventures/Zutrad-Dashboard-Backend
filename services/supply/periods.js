// Accounting periods (FSR-SUP-003). A Super Admin creates month-sized (or any whole-day) periods and
// closes them; a closed period refuses every Supply posting (see assertPostingPeriodOpen).
// Reopening needs a written reason and a DIFFERENT Super Admin to approve. "Locked" is permanent.
// Every action is audited. Posting is stamped with the day it really happens, so a late request
// approved after a close simply lands in the next open period; pending requests are not touched.
import AccountingPeriod from "../../models/AccountingPeriod.js";
import SupplyApproval from "../../models/SupplyApproval.js";
import { runStockAtomic as runAtomic } from "../../utils/atomic.js";
import { fail, todayKey } from "../../utils/supplyRules.js";
import { isObjectIdString } from "../../utils/normalize.js";
import { audit, so } from "./context.js";

export const REASON_MIN = 10, REASON_MAX = 500;
const KEY = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (k) => {
  if (typeof k !== "string" || !KEY.test(k)) return false;
  const d = new Date(`${k}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === k;   // rejects 2026-02-30 and 2026-13-01
};

// Pure rules (unit-tested without a database)
export const periodInputProblem = (startKey, endKey) => {
  if (!realDate(startKey) || !realDate(endKey)) return { code: "INVALID_DATE", message: "Start and end must be real dates (YYYY-MM-DD)." };
  if (endKey < startKey) return { code: "INVALID_RANGE", message: "The end date cannot be before the start date." };
  return null;
};
export const periodsOverlap = (a, b) => a.startKey <= b.endKey && b.startKey <= a.endKey;
export const reopenReasonProblem = (reason) => {
  const t = typeof reason === "string" ? reason.trim() : "";
  return t.length < REASON_MIN || t.length > REASON_MAX ? { code: "INVALID_REASON", message: `Give a reason of ${REASON_MIN} to ${REASON_MAX} characters.` } : null;
};
export const reopenApproverProblem = ({ requestedBy, actorId }) =>
  String(requestedBy) === String(actorId) ? { code: "SELF_APPROVAL", message: "A different Super Admin must approve this reopen request." } : null;

const needSuperAdmin = (actor) => { if (actor?.role !== "superadmin") throw fail(403, "SUPER_ADMIN_REQUIRED", "Super Admin required."); };
const load = async (id, ctx) => {
  if (!isObjectIdString(id)) throw fail(404, "NOT_FOUND", "Period not found.");
  const p = await AccountingPeriod.findById(id).session(ctx.session ?? null).lean();
  if (!p) throw fail(404, "NOT_FOUND", "Period not found.");
  return p;
};
// conditional update (filter on the status we expect) + audit, undone together on the standalone fallback
const transition = async (ctx, before, expectedStatus, set, action, details) => {
  const res = await AccountingPeriod.updateOne({ _id: before._id, status: expectedStatus }, { $set: set }, so(ctx));
  if (res.modifiedCount !== 1) throw fail(409, "PERIOD_CHANGED", "The period changed while you were working. Reload and try again.");
  if (ctx.undo) ctx.undo.push(() => AccountingPeriod.collection.replaceOne({ _id: before._id }, before));
  await audit(ctx, action, before._id, { startKey: before.startKey, endKey: before.endKey, ...details });
  return AccountingPeriod.findById(before._id).session(ctx.session ?? null).lean();
};
const run = (actor, work) => runAtomic(async (session, undo, c) => work({ session, undo, step: c.step, actor }));

export const listPeriods = async () => {
  const periods = await AccountingPeriod.find({}).sort({ startKey: -1 }).lean();
  return { today: todayKey(), periods };
};

export async function createPeriod(input, actor) {
  needSuperAdmin(actor);
  const { startKey, endKey } = input ?? {};
  const bad = periodInputProblem(startKey, endKey);
  if (bad) throw fail(422, bad.code, bad.message);
  return run(actor, async (ctx) => {
    const clash = await AccountingPeriod.findOne({ startKey: { $lte: endKey }, endKey: { $gte: startKey } }).session(ctx.session ?? null).lean();
    if (clash) throw fail(409, "PERIOD_OVERLAP", `This overlaps the period ${clash.startKey} to ${clash.endKey}.`);
    const [created] = await AccountingPeriod.create([{ startKey, endKey, status: "open", note: String(input.note ?? "").slice(0, 200) }], so(ctx));
    if (ctx.undo) ctx.undo.push(() => AccountingPeriod.collection.deleteOne({ _id: created._id }));
    await audit(ctx, "supply.period.create", created._id, { startKey, endKey });
    return created.toObject();
  });
}

export async function closePeriod(id, actor) {
  needSuperAdmin(actor);
  return run(actor, async (ctx) => {
    const p = await load(id, ctx);
    if (p.status !== "open") throw fail(409, "NOT_OPEN", `Only an open period can be closed (this one is ${p.status}).`);
    const pendingRequests = await SupplyApproval.countDocuments({ status: "pending" }).session(ctx.session ?? null);
    const period = await transition(ctx, p, "open", { status: "closed", closedBy: actor.id, closedAt: new Date(), reopenRequest: null }, "supply.period.close", { pendingRequests });
    return { period, pendingRequests };      // they stay pending and post into the next open period when approved
  });
}

export async function requestReopen(id, input, actor) {
  needSuperAdmin(actor);
  const bad = reopenReasonProblem(input?.reason);
  if (bad) throw fail(422, bad.code, bad.message);
  return run(actor, async (ctx) => {
    const p = await load(id, ctx);
    if (p.status === "locked") throw fail(409, "PERIOD_LOCKED", "A locked period is permanently closed and cannot be reopened.");
    if (p.status !== "closed") throw fail(409, "NOT_CLOSED", "Only a closed period can be reopened.");
    if (p.reopenRequest) throw fail(409, "REOPEN_PENDING", "A reopen request is already waiting for approval.");
    const reason = input.reason.trim();
    return transition(ctx, p, "closed", { reopenRequest: { requestedBy: actor.id, requestedAt: new Date(), reason } }, "supply.period.reopen_request", { reason });
  });
}

export async function decideReopen(id, approve, input, actor) {
  needSuperAdmin(actor);
  return run(actor, async (ctx) => {
    const p = await load(id, ctx);
    if (p.status !== "closed" || !p.reopenRequest) throw fail(409, "NO_REOPEN_REQUEST", "There is no reopen request to decide on this period.");
    if (approve) {
      const bad = reopenApproverProblem({ requestedBy: p.reopenRequest.requestedBy, actorId: actor.id });
      if (bad) throw fail(403, bad.code, bad.message);
      return transition(ctx, p, "closed", { status: "open", reopenRequest: null, closedBy: null, closedAt: null }, "supply.period.reopen", { requestedBy: String(p.reopenRequest.requestedBy), reason: p.reopenRequest.reason });
    }
    // the requester may withdraw, any Super Admin may reject
    return transition(ctx, p, "closed", { reopenRequest: null }, "supply.period.reopen_reject", { requestedBy: String(p.reopenRequest.requestedBy), note: String(input?.reason ?? "").slice(0, 500) });
  });
}

export async function lockPeriod(id, actor) {
  needSuperAdmin(actor);
  return run(actor, async (ctx) => {
    const p = await load(id, ctx);
    if (p.status !== "closed") throw fail(409, "NOT_CLOSED", "Only a closed period can be locked.");
    return transition(ctx, p, "closed", { status: "locked", lockedBy: actor.id, lockedAt: new Date(), reopenRequest: null }, "supply.period.lock", {});
  });
}

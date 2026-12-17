import fs from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {expiryDate,isExpired,requestDays} from "../../utils/supplyLifecyclePolicy.js";
import SupplyImportBatch from "../../models/SupplyImportBatch.js";
import Supply from "../../models/Supply.js";
// The one place that decides how a request is submitted and approved. Every kind
// of request (new supply, supply reversal, repayment, settlement reversal) goes
// through the same two functions, so the four-eyes rule, the "decide once" claim,
// the atomic save and the audit row cannot differ between kinds (FSR-SUP-005,
// 006, 011, 016, 017). A kind plugs in by registering a handler:
//
//   { kind, assertMayRequest(actor),
//     submit(ctx, input, files)   -> { subject, payload, reason?, evidence?, uniqueKeys?, auditDetails? }
//     afterSubmit?(ctx, approval, plan),
//     approve(ctx, approval)      -> result (saved on the request),
//     reject?(ctx, approval, { withdrawn }),   // also runs when the requester withdraws
//     duplicate?: { code, message } | (err) => { code, message } }
import { deliver } from "../../utils/outbox.js";
import SupplyApproval from "../../models/SupplyApproval.js";
import { requireStockTransaction } from "./allocationContract.js";
import { runStockAtomic as runAtomic } from "../../utils/atomic.js";
import { assertReconciled } from "./reconcile.js";
import { approverProblem, fail, needText } from "../../utils/supplyRules.js";
import { approvalSources } from "./approvalSources.js";
import { audit, insertOne, so, evidenceOf } from "./context.js";

const HANDLERS = new Map();
export const registerHandler = (handler) => HANDLERS.set(handler.kind, handler);
export const handlerFor = (kind) => {
  const h = HANDLERS.get(kind);
  if (!h) throw fail(400, "UNKNOWN_REQUEST_KIND", "That kind of request is not supported.");
  return h;
};
export const registeredKinds = () => [...HANDLERS.keys()];

const BUDGET_MS = Number(process.env.SUPPLY_TRANSITION_BUDGET_MS) || 5000;
const makeCtx = (session, undo, c, actor, extra = {}) => ({ session, undo, step: c.step, actor, ...extra });

export const submitRequest = async (kind, input, actor, files = [], importClaim = null) => {
  const handler = handlerFor(kind);
  handler.assertMayRequest(actor);
  const key = typeof input.idempotencyKey === "string" && input.idempotencyKey.trim() ? input.idempotencyKey.trim().slice(0, 100) : undefined;

  if (key) {
    const prior = await SupplyApproval.findOne({ requestedBy: actor.id, idempotencyKey: key });
    if (prior) return { approval: prior, replayed: true };
  }
  try {
    const approval = await runAtomic(async (session, undo, c) => {
      const ctx = makeCtx(session, undo, c, actor);
      if(importClaim){
        const active=await SupplyImportBatch.updateOne({_id:importClaim.batch,actor:actor.id,status:'processing',leaseToken:importClaim.token,leaseUntil:{$gt:new Date()}},{$set:{leaseUntil:new Date(Date.now()+120000)},$inc:{postingFence:1}},so(ctx));
        if(!active.matchedCount)throw fail(409,'IMPORT_NOT_ACTIVE','Import was cancelled or another worker holds the batch.');
      }
      const plan = await handler.submit(ctx, input, files);
      const created = await insertOne(SupplyApproval, {
        kind, subject: plan.subject, payload: plan.payload ?? {}, reason: plan.reason ?? "",
        evidence: plan.evidence ?? evidenceOf(files), requestedBy: actor.id,
        uniqueKeys: plan.uniqueKeys?.length ? plan.uniqueKeys : undefined, idempotencyKey: key, expiresAt:expiryDate(),
      }, ctx);
      if (handler.afterSubmit) await handler.afterSubmit(ctx, created, plan);
      await audit(ctx, `supply.${kind}.request`, plan.subject, { approval: created._id, reason: created.reason, ledgerSources: await approvalSources(ctx, created), ...(plan.auditDetails ?? {}) });
      if(importClaim){
        const field=`entries.${importClaim.index}`;
        await SupplyImportBatch.updateOne({_id:importClaim.batch,leaseToken:importClaim.token,status:'processing'},{$set:{[field]:{...importClaim.result,status:'Awaiting approval',approvalId:created._id,entryId:created.subject}}},so(ctx));
      }
      return created;
    }, { budgetMs: kind === "bulk_reversal" ? Math.max(BUDGET_MS, 30000) : BUDGET_MS });
    return { approval, replayed: false };
  } catch (err) {
    if (err?.code === 11000) {
      if (err.keyPattern?.idempotencyKey || err.keyPattern?.requestedBy) {
        const prior = await SupplyApproval.findOne({ requestedBy: actor.id, idempotencyKey: key });
        if (prior) return { approval: prior, replayed: true };
      }
      const d = (typeof handler.duplicate === "function" ? handler.duplicate(err) : handler.duplicate) ?? {};
      throw fail(409, d.code ?? "DUPLICATE_REQUEST", d.message ?? "An identical request is already waiting or in force.");
    }
    throw err;
  }
};

export const decideRequest = async (approvalId, decision, note, actor) => {
  if (decision !== "approve" && decision !== "reject") throw fail(400, "BAD_DECISION", "Decision must be approve or reject.");
  return runAtomic(async (session, undo, c) => {
    const ctx = makeCtx(session, undo, c, actor, { postedAt: new Date() });
    if (decision === "approve") requireStockTransaction(ctx);
    const query = SupplyApproval.findById(approvalId);
    const approval = await (session ? query.session(session) : query);
    if (!approval) throw fail(404, "NOT_FOUND", "Request not found.");
    if (approval.status !== "pending") throw fail(409, "ALREADY_DECIDED", "This request has already been decided.");
    if(isExpired(approval,ctx.postedAt))throw fail(409,"REQUEST_EXPIRED","This request expired. Submit a new request.");
    const problem = approverProblem({ requestedBy: approval.requestedBy, actorId: actor.id, actorRole: actor.role });
    if (problem) throw problem;
    ctx.initiatedBy = approval.requestedBy;
    const handler = handlerFor(approval.kind);

    const cleanNote = decision === "reject"
      ? needText(note, "Rejection reason", "REASON_REQUIRED")
      : typeof note === "string" ? note.trim().slice(0, 500) : "";

    // Claim: only ONE decision can move a request out of "pending".
    await ctx.step("claim");
    const update = { $set: { status: decision === "approve" ? "approved" : "rejected", decidedBy: actor.id, decidedAt: ctx.postedAt, decisionNote: cleanNote } };
    if (decision === "reject") update.$unset = { uniqueKeys: "" }; // frees the receipt / line for a new request
    const claimed = await SupplyApproval.findOneAndUpdate({ _id: approval._id, status: "pending" }, update, { new: true, ...so(ctx) });
    if (!claimed) throw fail(409, "ALREADY_DECIDED", "This request has already been decided.");
    if (undo) {
      const back = { status: "pending", decidedBy: null, decidedAt: null, decisionNote: "", result: null };
      if (approval.uniqueKeys?.length) back.uniqueKeys = approval.uniqueKeys;
      undo.push(() => SupplyApproval.collection.updateOne({ _id: approval._id }, { $set: back }));
    }

    if (decision === "approve") {
      const result = await handler.approve(ctx, claimed);
      await SupplyApproval.updateOne({ _id: approval._id }, { $set: { result: result ?? null } }, so(ctx));
      await assertReconciled(ctx, { approvalId: approval._id }); // NFSR-SUP-001: roll back if records disagree
    } else if (handler.reject) {
      await handler.reject(ctx, claimed);
    }
    await audit(ctx, `supply.${approval.kind}.${decision}`, approval.subject, { approval: approval._id, requestedBy: approval.requestedBy, reason: approval.reason, note: cleanNote, ledgerSources: await approvalSources(ctx, claimed) });
    return approval._id;
  }, { budgetMs: BUDGET_MS }).then(async (id) => {
    const approval = await SupplyApproval.findById(id);
    if (approval?.result?.outboxId) await deliver(approval.result.outboxId);
    return approval;
  });
};

// The person who asked can take a request back while nobody has decided it. Everything a
// rejection undoes is undone the same way (the receipt or line is freed, the entry shows
// "Withdrawn"), but no other Super Admin is needed: nothing had been posted. Only the
// requester may do this; anyone else must reject it (a different Super Admin, with a reason).
// Pending imported evidence is never accessible after withdrawal. Keep metadata
// for audit, but remove staged bytes after the transaction has committed.
const cleanWithdrawnImport=async approval=>{if(approval?.kind!=="supply"||approval.status!=="withdrawn")return approval;const e=await Supply.findById(approval.subject).lean();if(e?.importBatch&&!e.evidenceHold){const dir=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../../../uploads/supply");for(const f of e.attachments??[])if(!f.legalHold&&f.storedName&&path.basename(f.storedName)===f.storedName)await fs.unlink(path.join(dir,f.storedName)).catch(err=>{if(err.code!=="ENOENT")console.error("[import cleanup]",err.message);});}return approval;};
export const withdrawRequest = async (approvalId, note, actor) =>
  runAtomic(async (session, undo, c) => {
    const ctx = makeCtx(session, undo, c, actor, { postedAt: new Date() });
    const query = SupplyApproval.findById(approvalId);
    const approval = await (session ? query.session(session) : query);
    if (!approval) throw fail(404, "NOT_FOUND", "Request not found.");
    if (String(approval.requestedBy) !== String(actor.id)) throw fail(403, "NOT_REQUESTER", "Only the person who made a request can withdraw it.");
    if (approval.status !== "pending") throw fail(409, "ALREADY_DECIDED", "This request has already been decided.");
    const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) : "";

    await ctx.step("claim");
    const claimed = await SupplyApproval.findOneAndUpdate(
      { _id: approval._id, status: "pending" },
      { $set: { status: "withdrawn", decidedBy: actor.id, decidedAt: ctx.postedAt, decisionNote: cleanNote }, $unset: { uniqueKeys: "" } },
      { new: true, ...so(ctx) }
    );
    if (!claimed) throw fail(409, "ALREADY_DECIDED", "This request has already been decided.");
    if (undo) {
      const back = { status: "pending", decidedBy: null, decidedAt: null, decisionNote: "" };
      if (approval.uniqueKeys?.length) back.uniqueKeys = approval.uniqueKeys;
      undo.push(() => SupplyApproval.collection.updateOne({ _id: approval._id }, { $set: back }));
    }
    const handler = handlerFor(approval.kind);
    if (handler.reject) await handler.reject(ctx, claimed, { withdrawn: true });
    await audit(ctx, `supply.${approval.kind}.withdraw`, approval.subject, { approval: approval._id, reason: approval.reason, note: cleanNote, ledgerSources: await approvalSources(ctx, claimed) });
    return approval._id;
  }, { budgetMs: BUDGET_MS }).then((id) => SupplyApproval.findById(id)).then(cleanWithdrawnImport);

// A system transition, not an approval: no stock/debt changes. CAS shares the
// same pending-state claim as reviewer decisions; a concurrent decision wins once.
export async function expireRequests(now=new Date()){
 const old=new Date(+now-requestDays()*86400000);
 const due=await SupplyApproval.find({status:'pending',$or:[{expiresAt:{$lte:now}},{expiresAt:null,createdAt:{$lte:old}}]}).select('_id').limit(100).lean();
 for(const row of due)await runAtomic(async(session,undo,c)=>{
  const ctx=makeCtx(session,undo,c,{id:null,role:'system'},{postedAt:now});
  const approval=await SupplyApproval.findById(row._id).session(session);
  if(!approval||approval.status!=='pending'||!isExpired(approval,now))return;
  const claimed=await SupplyApproval.findOneAndUpdate({_id:approval._id,status:'pending'},{$set:{status:'expired',decidedAt:now,decisionNote:'Request expired without posting.'},$unset:{uniqueKeys:''}},{new:true,session});
  if(!claimed)return;
  const handler=handlerFor(claimed.kind);if(handler.reject)await handler.reject(ctx,claimed,{expired:true});
  await audit(ctx,`supply.${claimed.kind}.expire`,claimed.subject,{approval:claimed._id,reason:'Request expired',ledgerSources:await approvalSources(ctx,claimed)});
 },{budgetMs:BUDGET_MS});
}

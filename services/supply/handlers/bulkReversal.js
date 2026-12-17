import mongoose from 'mongoose';
import SupplyApproval from '../../../models/SupplyApproval.js';
import { REQUEST_KINDS, fail, needText, REVERSAL_REASON_TYPES } from '../../../utils/supplyRules.js';
import { isObjectIdString } from '../../../utils/normalize.js';
import { inSession, so, audit } from '../context.js';
import { supplyReversalHandler } from './supplyReversal.js';
import { approvalSources } from "../approvalSources.js";
import { runStockAtomic as runAtomic, Abort } from '../../../utils/atomic.js';
import { assertReconciled } from '../reconcile.js';

import {requireStockTransaction as requireTx} from "../allocationContract.js";
const validate = input => {
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) throw fail(422,'BATCH_SIZE','Select 1–100 entries or lines.');
  const seen = new Map();
  for (const item of input.items) {
    if (!isObjectIdString(String(item?.supplyId ?? '')) || (item.lineId && !isObjectIdString(String(item.lineId)))) throw fail(422,'INVALID_ID','Invalid entry or line ID.');
    const key = String(item.supplyId), line = item.lineId ? String(item.lineId) : '';
    const prior = seen.get(key) ?? new Set();
    if (prior.has(line) || prior.has('') || (!line && prior.size)) throw fail(422,'OVERLAPPING_ITEMS','Do not select overlapping entries or lines.');
    prior.add(line); seen.set(key,prior);
  }
  if (!REVERSAL_REASON_TYPES.includes(input.reasonType)) throw fail(422,'REASON_TYPE_REQUIRED','Select a reversal reason type.');
  if (![true,false,'true','false'].includes(input.restoreStock)) throw fail(422,'RESTORE_CHOICE_REQUIRED','Explicitly select stock treatment.');
  return input.items.map(i=>({supplyId:String(i.supplyId),...(i.lineId?{lineId:String(i.lineId)}:{})}));
};
export const previewBatch = async (ctx,input,files=[{}]) => {
  const items = validate(input);
  const results=[];
  for (const item of items) {
    try {
      const plan = await supplyReversalHandler.submit(ctx,{...input, ...item, lineIds:item.lineId?[item.lineId]:null, confirmed:true, reason:input.reason || 'Eligibility preview'},files);
      const held = await inSession(SupplyApproval.exists({uniqueKeys:{$in:plan.uniqueKeys}}),ctx);
      if (held) throw fail(409,'REVERSAL_ALREADY_REQUESTED','A selected line already has a reversal request.');
      results.push({...item,eligible:true,lineIds:plan.payload.lineIds.map(String)});
    } catch(e) { if (!(e instanceof Abort)) throw e; results.push({...item,eligible:false,code:e.body?.code,message:e.body?.message}); }
  }
  return results;
};
export const bulkReversalHandler = {
  kind:REQUEST_KINDS.BULK_REVERSAL,
  assertMayRequest: supplyReversalHandler.assertMayRequest,
  async submit(ctx,input,files) {
    requireTx(ctx);
    const reason=needText(input.reason,'Reason','REASON_REQUIRED');
    if (!files.length) throw fail(422,'EVIDENCE_REQUIRED','Attach supporting evidence.');
    if (![true,'true'].includes(input.confirmed)) throw fail(422,'CONFIRMATION_REQUIRED','Confirm the preview.');
    const items=await previewBatch(ctx,input,files);
    if (!items.some(i=>i.eligible)) throw fail(409,'NO_ELIGIBLE_ITEMS','No eligible items.',{items});
    return {subject:new mongoose.Types.ObjectId(),reason,payload:{items,reasonType:input.reasonType,restoreStock:input.restoreStock===true||input.restoreStock==='true'}};
  },
  async approve(ctx,approval) {
    requireTx(ctx);
    return {items:approval.payload.items.map(i=>({...i,status:i.eligible?'pending':'ineligible'})), processing:'queued'};
  }
};
// Each item and its result commit together. A crash or a concurrent worker cannot
// post an item twice. The scheduler resumes approved batches after a restart.
// NFSR-SUP-008: a queued batch is drained in one run (up to 100 items) inside a time budget instead of 10 items per
// 60 s scheduler tick (which needed ~10 minutes for 100 items). Items stay independently claimed, so two workers never post one twice.
export const BATCH_DRAIN_BUDGET_MS = 45000;
export async function processBatch(id, limit=10, deadline=Infinity) {
  const batch=await SupplyApproval.findOne({_id:id,kind:REQUEST_KINDS.BULK_REVERSAL,status:'approved'}).lean();
  if (!batch) return;
  const items=batch.result?.items ?? [];
  for (const [index,item] of items.entries()) {
    if (item.status!=='pending') continue;
    if (limit--<=0 || Date.now()>deadline) break;
    const statusPath=`result.items.${index}.status`, resultPath=`result.items.${index}.outcome`;
    const filter={_id:id,status:'approved',[statusPath]:'pending'};
    try {
      await runAtomic(async(session,undo,c)=>{
        const ctx={session,undo,step:c.step,actor:{id:batch.decidedBy,role:'superadmin'},initiatedBy:batch.requestedBy,postedAt:new Date()};
        requireTx(ctx);
        const claim=await SupplyApproval.updateOne(filter,{$set:{[statusPath]:'succeeded'}},so(ctx));
        if (!claim.modifiedCount) return;
        const plan=await supplyReversalHandler.submit(ctx,{supplyId:item.supplyId,lineIds:item.lineIds,reasonType:batch.payload.reasonType,restoreStock:batch.payload.restoreStock,confirmed:true,reason:batch.reason},batch.evidence);
        if (await inSession(SupplyApproval.exists({uniqueKeys:{$in:plan.uniqueKeys}}),ctx)) throw fail(409,'REVERSAL_ALREADY_REQUESTED','Another reversal request holds a selected line.');
        const result=await supplyReversalHandler.approve(ctx,{...batch,subject:plan.subject,payload:plan.payload});
        await SupplyApproval.updateOne({_id:id},{$set:{[resultPath]:result}},so(ctx));
        await assertReconciled(ctx,{approvalId:batch._id,supplyId:item.supplyId}); // NFSR-SUP-001 per item
        await audit(ctx,'supply.bulk_reversal.item',item.supplyId,{approval:id,lineIds:item.lineIds,result,reason:batch.reason,ledgerSources:await approvalSources(ctx,{kind:"supply_reversal",subject:item.supplyId,payload:{lineIds:item.lineIds}})});
      },{budgetMs:5000});
    } catch(e) {
      // Infrastructure failures stay queued; deterministic business failures are final.
      if (!(e instanceof Abort) || e.status>=500 || e.body?.code==='TRANSACTION_REQUIRED' || e.body?.timedOut) throw e;
      await runAtomic(async(session,undo,c)=>{
        const ctx={session,undo,step:c.step,actor:{id:batch.decidedBy,role:'superadmin'}};requireTx(ctx);
        const outcome={code:e.body?.code,message:e.body?.message};
        const changed=await SupplyApproval.updateOne(filter,{$set:{[statusPath]:'failed',[resultPath]:outcome}},so(ctx));
        if(changed.modifiedCount)await audit(ctx,'supply.bulk_reversal.item',item.supplyId,{approval:id,lineIds:item.lineIds,outcome,reason:batch.reason,ledgerSources:await approvalSources(ctx,{kind:'supply_reversal',subject:item.supplyId,payload:{lineIds:item.lineIds}})});
      });
    }
  }
  await SupplyApproval.updateOne({_id:id,'result.items':{$not:{$elemMatch:{status:'pending'}}}},{$set:{'result.processing':'complete'}});
}
export async function processQueuedBatches() {
  const batches=await SupplyApproval.find({kind:REQUEST_KINDS.BULK_REVERSAL,status:'approved','result.processing':'queued'}).sort({decidedAt:1}).limit(10).select('_id');
  for (const batch of batches) await processBatch(batch._id,100,Date.now()+BATCH_DRAIN_BUDGET_MS);
}

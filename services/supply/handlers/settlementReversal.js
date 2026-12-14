// FSR-SUP-017: a Super Admin may reverse a settlement, but only with a documented
// inverse stock movement and enough stock; a second Super Admin approves it.
import Obligation from "../../../models/Obligation.js";
import SupplyLedger from "../../../models/SupplyLedger.js";
import SupplyApproval from "../../../models/SupplyApproval.js";
import StockMovement from "../../../models/StockMovement.js";
import mongoose from "mongoose";
import {requireStockTransaction,sameId} from "../allocationContract.js";
import {enqueueLowStock} from "../lowStock.js";
import { isObjectIdString } from "../../../utils/normalize.js";
import { REQUEST_KINDS, fail, needText } from "../../../utils/supplyRules.js";
import { inSession, insertOne, so, assertPostingPeriodOpen, loadAllocationSource } from "../context.js";
import { loadMachineSource, requireMachineTransaction } from "../machine.js";
import { moveStock } from "../stock.js";

const asBool = (v) => v === true || v === "true";

// The inverse of every movement the settlement made, newest first.
const inverseOf = async (ctx, row) => {
  const moves = await inSession(StockMovement.find({ _id: { $in: row.movements } }).sort({ seq: -1 }).lean(), ctx);
  if (!moves.length || moves.length!==row.movements.length || !row.sourceAllocation || moves.some(m=>!m.allocation||!sameId(m.obligation,row.obligation)||!sameId(m.approval,row.approval)||!sameId(m.item,m.storeItem)||m.delta!==m.quantityChange||!['repayment_receipt_in','repayment_transfer_out','repayment_transfer_in'].includes(m.kind))) throw fail(409,"MOVEMENT_RECONCILIATION_REQUIRED","Settlement movements must be complete and reconciled.");
  const credits=moves.filter(m=>m.delta>0),debits=moves.filter(m=>m.delta<0);
  if(credits.length!==1||credits[0].delta!==row.qtyChange||!sameId(credits[0].allocation,row.sourceAllocation)||!sameId(credits[0].machineAssignment,row.machineAssignment)|| (row.sourceKind==='external_receipt'?debits.length!==0:debits.length!==1||debits[0].delta!==-row.qtyChange||!credits[0].pairId||!sameId(credits[0].pairId,debits[0].pairId)))throw fail(409,"MOVEMENT_RECONCILIATION_REQUIRED","Settlement movements do not balance.");
  return moves;
};
const checkEnoughStock = async (ctx,moves)=>{
  for(const m of moves){
    const source=m.machineAssignment?await loadMachineSource(ctx,m.machineAssignment,{allocationId:m.allocation,itemId:m.item}):await loadAllocationSource(ctx,m.allocation,m.item);
    const available=m.machineAssignment?source.assignment.quantity:source.allocation.quantity;
    if(m.delta>0&&available<m.delta)throw fail(422,"INSUFFICIENT_STOCK","Not enough stock to reverse settlement.",{available});
  }
};

export const settlementReversalHandler = {
  kind: REQUEST_KINDS.SETTLEMENT_REVERSAL,
  duplicate: { code: "REVERSAL_ALREADY_REQUESTED", message: "A reversal for this settlement is already waiting or done." },
  assertMayRequest(actor) {
    if (actor.role !== "superadmin") throw fail(403, "SUPER_ADMIN_REQUIRED", "Only a Super Admin can reverse a settlement.");
  },

  async submit(ctx, input, files) {
    if (typeof input.settlementId !== "string" || !isObjectIdString(input.settlementId)) throw fail(422, "SETTLEMENT_REQUIRED", "Choose the settlement to reverse.");
    const row = await inSession(SupplyLedger.findById(input.settlementId), ctx);
    if (!row || row.type !== "settled") throw fail(404, "NOT_FOUND", "Settlement not found.");
    if (!row.obligation || !row.movements?.length) {
      throw fail(422, "LEGACY_SETTLEMENT", "This settlement was recorded before stock movements were linked, so it cannot be reversed here.");
    }
    if (await inSession(SupplyLedger.exists({ reverses: row._id }), ctx)) throw fail(409, "ALREADY_REVERSED", "This settlement has already been reversed.");
    const reason = needText(input.reason, "Reason", "REASON_REQUIRED");
    if (!asBool(input.confirmed)) throw fail(422, "CONFIRMATION_REQUIRED", "Confirm that you want to reverse this settlement.");
    if (!files.length) throw fail(422, "EVIDENCE_REQUIRED", "Attach evidence documenting the reversal.");
    await checkEnoughStock(ctx, await inverseOf(ctx, row));
    return {
      subject: row._id,
      payload: { settlementId: row._id, obligationId: row.obligation, quantity: row.qtyChange },
      reason, uniqueKeys: [`srev:${row._id}`], auditDetails: { quantity: row.qtyChange },
    };
  },

  async approve(ctx, approval) {
    requireStockTransaction(ctx);
    await assertPostingPeriodOpen(ctx);
    const row = await inSession(SupplyLedger.findById(approval.subject), ctx);
    if (!row || row.type!=="settled") throw fail(409, "NOT_FOUND", "The settlement no longer exists.");
    if (await inSession(SupplyLedger.exists({ reverses: row._id }), ctx)) throw fail(409, "ALREADY_REVERSED", "This settlement has already been reversed.");
    if (row.machineAssignment) requireMachineTransaction(ctx);
    const q = row.qtyChange;
    const originals=await inverseOf(ctx,row);
    await checkEnoughStock(ctx,originals);

    // debt goes back up, never above the original quantity and never on a reversed borrow
    const ob = await Obligation.collection.findOneAndUpdate(
      { _id: row.obligation,sourceAllocation:row.sourceAllocation,status: { $in: ["open", "settled"] }, $expr: { $lte: [{ $add: ["$outstanding", q] }, "$quantity"] } },
      [{ $set: { outstanding: { $add: ["$outstanding", q] }, status: "open", updatedAt: ctx.postedAt } }],
      { returnDocument: "before", ...so(ctx) }
    );
    if (!ob) throw fail(409, "OBLIGATION_STATE", "The obligation changed, so this settlement can no longer be reversed. Nothing was posted.");
    if (ctx.undo) ctx.undo.push(() => Obligation.collection.updateOne({ _id: ob._id }, { $set: { outstanding: ob.outstanding, status: ob.status } }));

    const created = [];
    const pair=originals.length===2?{pairId:new mongoose.Types.ObjectId(),sourceAllocation:originals.find(m=>m.delta>0).allocation,destinationAllocation:originals.find(m=>m.delta<0).allocation}:{};
    for (const m of originals) {
      created.push(await moveStock(ctx, {
        ...pair,allocationId:m.allocation,itemId: m.storeItem,reversesMovement:m._id,machineAssignment: m.machineAssignment, delta: -m.delta, kind: m.delta > 0 ? "settlement_reversal_out" : "settlement_reversal_in",
        approval: approval._id, supply: m.supply, line: m.supplyLine, obligation: row.obligation,
      }));
    }
    const rev = await insertOne(SupplyLedger, {
      sourceAllocation:row.sourceAllocation,machineAssignment: row.machineAssignment, sourceMachineSerial: row.sourceMachineSerial, client: row.client, serialNumber: row.serialNumber, goodsSupplied: row.goodsSupplied, qtyChange: -q, type: "settlement_reversed",
      relatedSupply: row.relatedSupply, relatedLine: row.relatedLine, sourceKind: row.sourceKind, note: `Settlement reversed: ${approval.reason}`.slice(0, 500), createdBy: approval.requestedBy,
      obligation: row.obligation, approval: approval._id, reverses: row._id, movements: created.map((m) => m._id),
    }, ctx);

    // a reversed external receipt can be recorded again with the same reference
    if (row.approval) {
      const prior = await SupplyApproval.findOneAndUpdate({ _id: row.approval }, { $unset: { uniqueKeys: "" } }, { ...so(ctx) });
      if (ctx.undo && prior?.uniqueKeys?.length) ctx.undo.push(() => SupplyApproval.collection.updateOne({ _id: prior._id }, { $set: { uniqueKeys: prior.uniqueKeys } }));
    }
    const outboxId=await enqueueLowStock(ctx,created.map(m=>m._id),approval._id);
    return { outboxId,ledgerRow: rev._id, movements: created.map((m) => m._id) };
  },
};

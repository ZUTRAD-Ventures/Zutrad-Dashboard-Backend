// FSR-SUP-011 (request a repayment) and 012 (validation).
import StockMovement from "../../../models/StockMovement.js";
import {canonicalReceipt,receiptLookup} from "../../../utils/receiptIdentity.js";
import Obligation from "../../../models/Obligation.js";
import mongoose from "mongoose";
import { enqueueLowStock } from "../lowStock.js";
import { requireStockTransaction } from "../allocationContract.js";
import SupplyLedger from "../../../models/SupplyLedger.js";
import { isObjectIdString } from "../../../utils/normalize.js";
import {
  REQUEST_KINDS, REPAYMENT_SOURCES, fail, parseQuantity, sameCatalogItem, normKey, checkText,
} from "../../../utils/supplyRules.js";
import { inSession, insertOne, so, assertPostingPeriodOpen, loadAllocationSource } from "../context.js";
import { requireMachineTransaction, loadMachineSource } from "../machine.js";
import { moveStock } from "../stock.js";

const same = (a, b) => String(a ?? "") === String(b ?? "");

// What the chosen internal source really is, judged from the Store row itself.
const sourceKindOf = (source, obligation) =>
  !source.ownerId ? "general_stock" : obligation.borrowerClient && same(source.ownerId, obligation.borrowerClient) ? "borrower_stock" : "other_client";

// Shared by the request and the approval, so both apply the same rules.
const checkInternalSource = async (ctx, obligation, creditItem, sourceItemId, declaredKind, qty) => {
  const {allocation: source,item} = await loadAllocationSource(ctx,sourceItemId);
  if (!obligation.machineAssignment && same(source._id, obligation.sourceAllocation)) throw fail(422,"SAME_ITEM","The repayment cannot come from the stock it is repaying.");
  if (!sameCatalogItem(item,creditItem)) throw fail(422,"PART_MISMATCH","Source stock must be the same item.");
  if(obligation.machineAssignment){const m=await loadMachineSource(ctx,obligation.machineAssignment,{allocationId:obligation.sourceAllocation,itemId:obligation.sourceItem});if(normKey(item.machine)!==normKey(m.machine.machine))throw fail(422,"MACHINE_TYPE_MISMATCH","Repayment part must match the owning machine type.");}
  const actual = sourceKindOf(source, obligation);
  if (actual === "other_client") {
    throw fail(422, "SOURCE_REQUIRES_BORROW", "Stock held for another client can only be used through a separate approved borrowing transaction.");
  }
  if (actual !== declaredKind) throw fail(422, "SOURCE_KIND_MISMATCH", `That stock is ${actual === "general_stock" ? "General Stock" : "the borrower's own stock"}; choose the matching source.`);
  if (source.quantity < qty) throw fail(422, "INSUFFICIENT_SOURCE_STOCK", `Only ${source.quantity} available in the source stock.`, { available: source.quantity });
  return {allocation:source,item};
};

async function creditSource(ctx,ob){
  const source=await loadAllocationSource(ctx,ob.sourceAllocation,ob.sourceItem);
  if(!same(source.allocation.ownerId,ob.sourceClient))throw fail(409,"OBLIGATION_OWNER_MISMATCH","Obligation owner and allocation differ.");
  if(ob.machineAssignment)await loadMachineSource(ctx,ob.machineAssignment,{allocationId:ob.sourceAllocation,itemId:ob.sourceItem});
  return source.item;
}
export const repaymentHandler = {
  kind: REQUEST_KINDS.REPAYMENT,
  duplicate: { code: "DUPLICATE_RECEIPT", message: "This receipt reference has already been used for these units." },
  assertMayRequest(actor) {
    if (actor.role !== "administrator" && actor.role !== "superadmin") throw fail(403, "ADMIN_REQUIRED", "Only administrators and super admins can request a repayment.");
  },

  async submit(ctx, input, files) {
    if (typeof input.obligationId !== "string" || !isObjectIdString(input.obligationId)) throw fail(422, "OBLIGATION_REQUIRED", "Choose the obligation being repaid.");
    const ob = await inSession(Obligation.findById(input.obligationId), ctx);
    if (!ob) throw fail(404, "NOT_FOUND", "Obligation not found.");
    if (ob.status !== "open" || ob.outstanding <= 0) throw fail(422, "NOTHING_OUTSTANDING", "Nothing is outstanding on this obligation.");

    const qty = parseQuantity(input.quantity);
    if (!qty) throw fail(422, "INVALID_QUANTITY", "The repayment must be a positive whole number.");
    if (qty > ob.outstanding) throw fail(422, "EXCEEDS_OUTSTANDING", `Only ${ob.outstanding} is outstanding. Enter ${ob.outstanding} or less.`, { outstanding: ob.outstanding });
    if (!REPAYMENT_SOURCES.includes(input.sourceKind)) throw fail(422, "SOURCE_REQUIRED", "Choose where the repayment comes from.");

    const creditItem = await creditSource(ctx,ob);
    const payload = { obligationId: ob._id, quantity: qty, sourceKind: input.sourceKind };
    let uniqueKeys;

    if (input.sourceKind === "external_receipt") {
      const ref = typeof input.receiptRef === "string" ? input.receiptRef.trim() : "";
      if (!ref || ref.length > 100) throw fail(422, "RECEIPT_REQUIRED", "Enter the receipt reference (up to 100 characters).");
      if (!files.length) throw fail(422, "EVIDENCE_REQUIRED", "Attach the receipt document.");
      if(canonicalReceipt(ref).length>100)throw fail(422,"RECEIPT_REQUIRED","Receipt reference exceeds 100 normalized characters.");
      if(await inSession(StockMovement.exists(receiptLookup(ref)),ctx))throw fail(409,"DUPLICATE_RECEIPT","Receipt line already posted in Store or Supply.");
      payload.receiptRef = ref;
      if(ob.machineAssignment){const m=await loadMachineSource(ctx,ob.machineAssignment);if(!input.receiptMachineType||normKey(input.receiptMachineType)!==normKey(m.machine.machine))throw fail(422,"MACHINE_TYPE_MISMATCH","Specify the received part's machine type; it must match the owning machine.");payload.receiptMachineType=input.receiptMachineType;}
      uniqueKeys = [`receipt-line:${canonicalReceipt(ref)}`];
    } else {
      await checkInternalSource(ctx, ob, creditItem, input.sourceAllocationId, input.sourceKind, qty);
      payload.sourceAllocationId = String(input.sourceAllocationId);
    }
    let reason = "";
    if (input.note !== undefined && input.note !== null && String(input.note).trim() !== "") {
      const t = checkText(input.note, "Note");
      if (!t.ok) throw fail(422, "INVALID_NOTE", t.message);
      reason = t.value;
    }
    return { subject: ob._id, payload, reason, uniqueKeys, auditDetails: { quantity: qty, sourceKind: input.sourceKind, receiptRef: payload.receiptRef } };
  },

  async approve(ctx, approval) {
    requireStockTransaction(ctx);
    await assertPostingPeriodOpen(ctx);
    const { obligationId, quantity: q, sourceKind, sourceAllocationId, receiptRef } = approval.payload;
    const ob0 = await inSession(Obligation.findById(obligationId), ctx);
    if (!ob0) throw fail(409, "NOT_FOUND", "The obligation no longer exists.");
    if (ob0.machineAssignment) { requireMachineTransaction(ctx); const m=await loadMachineSource(ctx, ob0.machineAssignment);if(sourceKind==="external_receipt"&&normKey(approval.payload.receiptMachineType)!==normKey(m.machine.machine))throw fail(422,"MACHINE_TYPE_MISMATCH","Receipt machine type must match the owning machine."); }
    if(!Number.isSafeInteger(q)||q<=0||!REPAYMENT_SOURCES.includes(sourceKind))throw fail(422,"INVALID_REPAYMENT","Invalid repayment payload.");
    const creditItem=await creditSource(ctx,ob0);
    const source=sourceKind!=="external_receipt"?await checkInternalSource(ctx,ob0,creditItem,sourceAllocationId,sourceKind,q):null;
    if(sourceKind==="external_receipt"&&(!receiptRef||!approval.evidence?.length))throw fail(422,"EVIDENCE_REQUIRED","Receipt reference and evidence required.");
    if(sourceKind==="external_receipt"&&await inSession(StockMovement.exists(receiptLookup(receiptRef)),ctx))throw fail(409,"DUPLICATE_RECEIPT","Receipt line already posted in Store or Supply.");
    // One atomic step: only if still open and still owing at least q. The new balance
    // and status are computed by the database, so concurrent repayments cannot both pass.
    const ob = await Obligation.collection.findOneAndUpdate(
      { _id: ob0._id, status: "open", outstanding: { $gte: q } },
      [{ $set: {
        outstanding: { $subtract: ["$outstanding", q] },
        status: { $cond: [{ $eq: [{ $subtract: ["$outstanding", q] }, 0] }, "settled", "open"] },
        updatedAt: ctx.postedAt,
      } }],
      { returnDocument: "after", ...so(ctx) }
    );
    if (!ob) throw fail(409, "EXCEEDS_OUTSTANDING", "The outstanding amount changed. Nothing was posted; submit a new request.");
    if (ctx.undo) ctx.undo.push(() => Obligation.collection.updateOne({ _id: ob0._id }, { $set: { outstanding: ob0.outstanding, status: ob0.status } }));

    const common = { approval: approval._id, obligation: ob0._id, supply: ob0.originSupply, line: ob0.originLine ?? null };
    const movements = [];
    if (sourceKind === "external_receipt") {
      movements.push(await moveStock(ctx, { ...common, allocationId: ob0.sourceAllocation, itemId: ob0.sourceItem, machineAssignment: ob0.machineAssignment, delta: q, kind: "repayment_receipt_in", receiptReference:receiptRef }));
    } else {
      const pair={pairId:new mongoose.Types.ObjectId(),sourceAllocation:source.allocation._id,destinationAllocation:ob0.sourceAllocation};
      movements.push(await moveStock(ctx, { ...common,...pair, allocationId:source.allocation._id,itemId:source.item._id, delta: -q, kind: "repayment_transfer_out" }));
      movements.push(await moveStock(ctx, { ...common,...pair, allocationId: ob0.sourceAllocation, itemId: ob0.sourceItem, machineAssignment: ob0.machineAssignment, delta: q, kind: "repayment_transfer_in" }));
    }
    const row = await insertOne(SupplyLedger, {
      sourceAllocation:ob0.sourceAllocation, machineAssignment: ob0.machineAssignment, sourceMachineSerial: ob0.sourceMachineSerial, client: ob0.sourceClient, serialNumber: ob0.serialNumber, goodsSupplied: ob0.goodsSupplied, qtyChange: q, type: "settled",
      relatedSupply: ob0.originSupply, relatedLine: ob0.originLine, note: approval.reason, createdBy: approval.requestedBy, obligation: ob0._id,
      approval: approval._id, receiptRef: receiptRef ?? "", sourceKind, movements: movements.map((m) => m._id),
    }, ctx);
    const outboxId=await enqueueLowStock(ctx,movements.map(m=>m._id),approval._id);
    return { outboxId,ledgerRow: row._id, movements: movements.map((m) => m._id), outstanding: ob.outstanding, status: ob.status };
  },
};

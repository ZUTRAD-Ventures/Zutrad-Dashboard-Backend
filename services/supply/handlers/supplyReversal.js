import StockMovement from "../../../models/StockMovement.js";
import {requireStockTransaction,sameId} from "../allocationContract.js";
import {enqueueLowStock} from "../lowStock.js";
// FSR-SUP-016 (reverse a posted entry or line) and the borrow half of 017
// (a borrow cannot be reversed while settlements are still effective).
import Supply from "../../../models/Supply.js";
import Obligation from "../../../models/Obligation.js";
import SupplyLedger from "../../../models/SupplyLedger.js";
import { isObjectIdString, normalizeSerial } from "../../../utils/normalize.js";
import { REQUEST_KINDS, REVERSAL_REASON_TYPES, fail, needText, entryStatusFromLines } from "../../../utils/supplyRules.js";
import { inSession, insertOne, so, assertPostingPeriodOpen } from "../context.js";
import { requireMachineTransaction } from "../machine.js";
import { moveStock } from "../stock.js";

const asBool = (v) => (v === true || v === "true" ? true : v === false || v === "false" ? false : null);

export const supplyReversalHandler = {
  kind: REQUEST_KINDS.SUPPLY_REVERSAL,
  duplicate: { code: "REVERSAL_ALREADY_REQUESTED", message: "A reversal for one of these lines is already waiting or done." },
  assertMayRequest(actor) {
    if (actor.role !== "superadmin") throw fail(403, "SUPER_ADMIN_REQUIRED", "Only a Super Admin can reverse a posted supply.");
  },

  async submit(ctx, input, files) {
    if (typeof input.supplyId !== "string" || !isObjectIdString(input.supplyId)) throw fail(422, "INVALID_SUPPLY", "Choose the supply entry to reverse.");
    const supply = await inSession(Supply.findById(input.supplyId), ctx);
    if (!supply) throw fail(404, "NOT_FOUND", "Supply entry not found.");
    if (!supply.lines.length) throw fail(422, "LEGACY_ENTRY", "Historical supply has no verified original stock movement. It is read-only until supporting evidence is reconciled.");
    if (["pending_approval", "rejected", "withdrawn"].includes(supply.status)) throw fail(409, "NOT_POSTED", "Only a posted supply can be reversed.");

    const wanted = Array.isArray(input.lineIds) && input.lineIds.length ? input.lineIds.map(String) : null;
    if (wanted && !wanted.every(isObjectIdString)) throw fail(422, "INVALID_LINE", "lineIds must be valid line ids.");
    const chosen = supply.lines.filter((l) => (wanted ? wanted.includes(String(l._id)) : l.status === "posted"));
    if (wanted && chosen.length !== new Set(wanted).size) throw fail(422, "INVALID_LINE", "One of the lines is not part of this entry.");
    if (!chosen.length) throw fail(409, "NOTHING_TO_REVERSE", "There are no posted lines to reverse.");
    if (chosen.some((l) => l.status !== "posted")) throw fail(409, "ALREADY_REVERSED", "One of the lines is already reversed.");

    if (!REVERSAL_REASON_TYPES.includes(input.reasonType)) throw fail(422, "REASON_TYPE_REQUIRED", "Say whether goods were returned or the posting was erroneous.");
    const reason = needText(input.reason, "Reason", "REASON_REQUIRED");
    if (asBool(input.confirmed) !== true) throw fail(422, "CONFIRMATION_REQUIRED", "Confirm that you want to reverse this supply.");
    const restoreStock = asBool(input.restoreStock);
    if (restoreStock === null) throw fail(422, "RESTORE_CHOICE_REQUIRED", "Say whether the source stock should be restored.");
    if (chosen.some(l => l.machineAssignment) && !restoreStock) throw fail(422, "MACHINE_RESTORE_REQUIRED", "Machine-sourced lines must restore their assigned quantity.");
    if (!files.length) throw fail(422, "EVIDENCE_REQUIRED", "Attach evidence of the returned goods or the erroneous posting.");

    await checkBorrowsUntouched(ctx, chosen);
    return {
      subject: supply._id,
      payload: { supplyId: supply._id, lineIds: chosen.map((l) => l._id), reasonType: input.reasonType, restoreStock },
      reason, uniqueKeys: chosen.map((l) => `rev:${l._id}`),
      auditDetails: { lines: chosen.length, reasonType: input.reasonType, restoreStock },
    };
  },

  async approve(ctx, approval) {
    requireStockTransaction(ctx);
    await assertPostingPeriodOpen(ctx);
    const { lineIds, restoreStock } = approval.payload;
    const supply = await inSession(Supply.findById(approval.subject), ctx);
    if (!supply) throw fail(409, "NOT_FOUND", "The supply entry no longer exists.");
    const ids = new Set(lineIds.map(String));
    const chosen = supply.lines.filter((l) => ids.has(String(l._id)));
    if (chosen.length !== ids.size || chosen.some((l) => l.status !== "posted")) throw fail(409, "ALREADY_REVERSED", "One of the lines is no longer posted.");

    if (chosen.some(l => l.machineAssignment)) { requireMachineTransaction(ctx); if (!restoreStock) throw fail(422, "MACHINE_RESTORE_REQUIRED", "Machine stock must be restored."); }
    const original = supply.toObject();
    if (ctx.undo) ctx.undo.push(() => Supply.collection.updateOne({ _id: supply._id }, { $set: { status: original.status, lines: original.lines } }));
    const patch = {};
    const movements = [];
    for (const line of chosen) {
      const i = supply.lines.findIndex((l) => String(l._id) === String(line._id));
      const originalMovement=await inSession(StockMovement.findById(line.movement).lean(),ctx);
      if(!line.storeAllocation||!originalMovement||originalMovement.kind!=="supply_out"||!sameId(originalMovement.allocation,line.storeAllocation)||!sameId(originalMovement.item,line.storeItem)||!sameId(originalMovement.supply,supply._id)||!sameId(originalMovement.supplyLine,line._id)||!sameId(originalMovement.machineAssignment,line.machineAssignment)||originalMovement.quantityChange!==-line.quantity)throw fail(409,"MOVEMENT_RECONCILIATION_REQUIRED","Original supply movement must be reconciled before reversal.");
      let obligationId = null;
      if (line.obligation) {
        // conditional: only while nothing has been repaid. Settlements still in force make this fail.
        const ob = await Obligation.findOneAndUpdate(
          { _id: line.obligation, sourceAllocation:line.storeAllocation,originLine:line._id,status: "open", outstanding: line.quantity, quantity: line.quantity },
          { $set: { status: "reversed", outstanding: 0 } }, { new: true, ...so(ctx) }
        );
        if (!ob) throw fail(409, "BORROW_HAS_SETTLEMENTS", "This borrow has effective settlements or write-offs. Reverse eligible repayments first; a write-off correction requires a separately specified workflow.");
        if (ctx.undo) ctx.undo.push(() => Obligation.collection.updateOne({ _id: ob._id }, { $set: { status: "open", outstanding: line.quantity } }));
        await insertOne(SupplyLedger, {
          sourceAllocation:line.storeAllocation,machineAssignment: line.machineAssignment, sourceMachineSerial: line.sourceMachineSerial, client: line.takenFrom, serialNumber: normalizeSerial(line.serialNumber), goodsSupplied: line.goodsSupplied,
          qtyChange: line.quantity, type: "reversed", relatedSupply: supply._id, relatedLine: line._id, sourceKind: line.sourceKind, note: `Reversed: ${approval.reason}`.slice(0, 500),
          createdBy: approval.requestedBy, obligation: ob._id, approval: approval._id,
        }, ctx);
        obligationId = ob._id;
      }
      if (restoreStock) {
        const mv = await moveStock(ctx, {
          allocationId:line.storeAllocation,itemId: line.storeItem, machineAssignment: line.machineAssignment, delta: line.quantity, kind: "supply_reversal_in", approval: approval._id,
          supply: supply._id, line: line._id, obligation: obligationId,reversesMovement:originalMovement._id, effectiveDate: supply.supplyDateKey,
        });
        movements.push(mv._id);
      }
      patch[`lines.${i}.status`] = "reversed";
      patch[`lines.${i}.reversedAt`] = ctx.postedAt;
      patch[`lines.${i}.reversal`] = approval._id;
      patch[`lines.${i}.stockRestored`] = restoreStock;
    }
    const after = supply.lines.map((l) => (ids.has(String(l._id)) ? { status: "reversed" } : { status: l.status }));
    patch.status = entryStatusFromLines(after);
    await Supply.updateOne({ _id: supply._id }, { $set: patch }, so(ctx));
    const outboxId=await enqueueLowStock(ctx,movements,`${approval._id}:${supply._id}`);
    return { supplyId: supply._id, movements, entryStatus: patch.status,outboxId };
  },
};

// A borrow line can only be reversed while nothing has been repaid against it.
const checkBorrowsUntouched = async (ctx, lines) => {
  for (const line of lines.filter((l) => l.obligation)) {
    const ob = await inSession(Obligation.findById(line.obligation).select("quantity outstanding status").lean(), ctx);
    if (!ob || ob.status !== "open" || ob.outstanding !== ob.quantity) {
      throw fail(409, "BORROW_HAS_SETTLEMENTS", `${line.serialNumber}: settlements or write-offs are still in force. Reverse eligible repayments first; write-off correction needs a separate workflow.`);
    }
  }
};

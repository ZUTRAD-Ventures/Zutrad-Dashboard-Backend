import { moveMachineQuantity } from "./machine.js";
import StoreItem from "../../models/StoreItem.js";
import StockMovement from "../../models/StockMovement.js";
import Counter from "../../models/Counter.js";
import { fail } from "../../utils/supplyRules.js";
import { insertOne, so, inSession } from "./context.js";

// Not part of the transaction on purpose: bumping one shared counter inside every
// transaction would make all concurrent postings conflict with each other. A rolled
// back posting can leave a gap in `seq`; the order of the rows that exist is kept.
const nextSeq = async () =>
  (await Counter.findOneAndUpdate({ _id: "stockmovement" }, { $inc: { seq: 1 } }, { new: true, upsert: true })).seq;

// Change one store row's quantity and write the linked movement (FSR-SUP-004/005).
// A debit is ONE conditional update ("only if quantity is still enough"), so two
// requests at the same moment can never take the same units twice.
export const moveStock = async (ctx, { itemId, machineAssignment = null, delta, kind, approval, supply = null, line = null, obligation = null, effectiveDate = "" }) => {
  await ctx.step("stock");
  if (machineAssignment) {
    const { item, balance } = await moveMachineQuantity(ctx, machineAssignment, delta);
    return insertOne(StockMovement, {
      seq: await nextSeq(), kind, storeItem: item._id, machineAssignment, serialNumber: item.serialNumber,
      delta, balanceAfter: balance, postedAt: ctx.postedAt, effectiveDate, supply, supplyLine: line, obligation, approval,
      initiatedBy: ctx.initiatedBy, approvedBy: ctx.actor.id,
    }, ctx);
  }
  const filter = delta < 0 ? { _id: itemId, quantity: { $gte: -delta } } : { _id: itemId };
  const item = await StoreItem.findOneAndUpdate(filter, { $inc: { quantity: delta } }, { new: true, ...so(ctx) });
  if (!item) {
    const current = await inSession(StoreItem.findById(itemId).select("quantity serialNumber").lean(), ctx);
    if (!current) throw fail(409, "PART_MISSING", "A part in this request no longer exists in the Store.");
    throw fail(409, "INSUFFICIENT_STOCK", `Not enough stock of ${current.serialNumber}: ${current.quantity} available, ${-delta} needed.`, { available: current.quantity });
  }
  if (ctx.undo) ctx.undo.push(() => StoreItem.collection.updateOne({ _id: itemId }, { $inc: { quantity: -delta } }));
  return insertOne(StockMovement, {
    seq: await nextSeq(), kind, storeItem: item._id, serialNumber: item.serialNumber,
    delta, balanceAfter: item.quantity, postedAt: ctx.postedAt, effectiveDate,
    supply, supplyLine: line, obligation, approval,
    initiatedBy: ctx.initiatedBy, approvedBy: ctx.actor.id,
  }, ctx);
};

// A direct edit on the Store page (opening balance, +/- adjustment, edited quantity, import).
// No approval is involved, but the change is never unrecorded: it is the same append-only
// movement log the Supply module uses, so the history of a Store row is in one place.
// Best effort: a failure to log is reported but never undoes the Store edit the person made.
export const recordManualMovement = async ({ itemId, serialNumber, delta, balanceAfter, userId }) => {
  if (!delta) return null;
  try {
    return await StockMovement.create({
      seq: await nextSeq(), kind: "manual_adjustment", storeItem: itemId, serialNumber, delta, balanceAfter,
      postedAt: new Date(), initiatedBy: userId,
    });
  } catch (err) {
    console.error("[store movement]", err.message);
    return null;
  }
};

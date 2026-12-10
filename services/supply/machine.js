import MachineAssignment from "../../models/MachineAssignment.js";
import StoreItem from "../../models/StoreItem.js";
import Client from "../../models/Client.js";
import User from "../../models/User.js";
import { inSession, so } from "./context.js";
import { fail } from "../../utils/supplyRules.js";
import { isObjectIdString } from "../../utils/normalize.js";
import { ELIGIBLE } from "../../utils/notify.js";

export const loadMachineSource = async (ctx, id, { ownerRequired = false } = {}) => {
  if (!isObjectIdString(String(id ?? ""))) throw fail(422, "MACHINE_PART_REQUIRED", "Choose an assigned machine part.");
  const assignment = await inSession(MachineAssignment.findById(id), ctx);
  if (!assignment) throw fail(409, "MACHINE_PART_MISSING", "The machine part assignment no longer exists.");
  const client = await inSession(Client.findById(assignment.client), ctx);
  const machine = client?.machines?.id(assignment.machineId);
  const item = await inSession(StoreItem.findById(assignment.storeItem), ctx);
  if (!machine || !item || item.itemType === "consumable") throw fail(409, "MACHINE_PART_MISSING", "The source machine or assigned part no longer exists.");
  if (ownerRequired && !await inSession(User.exists({ _id: assignment.ownerUser, ...ELIGIBLE }), ctx))
    throw fail(409, "MACHINE_OWNER_REQUIRED", "Configure an active, approved notification contact for this machine before borrowing.");
  return { assignment, client, machine, item };
};
// Installed stock is never changed on a standalone database: undo is not a transaction.
export const requireMachineTransaction = (ctx) => {
  if (!ctx.session) throw fail(503, "MACHINE_TRANSACTION_REQUIRED", "Machine stock changes require a MongoDB replica set or Atlas transaction.");
};
export const moveMachineQuantity = async (ctx, id, delta) => {
  requireMachineTransaction(ctx);
  const { assignment, item } = await loadMachineSource(ctx, id);
  const filter = { _id: assignment._id, ...(delta < 0 ? { quantity: { $gte: -delta } } : {}) };
  const updated = await MachineAssignment.findOneAndUpdate(filter, { $inc: { quantity: delta } }, { new: true, ...so(ctx) });
  if (!updated) throw fail(409, "INSUFFICIENT_MACHINE_STOCK", `Only ${assignment.quantity} assigned units available.`, { available: assignment.quantity });
  return { item, balance: updated.quantity };
};

// Seeds stock the way the rebuilt Store does (services/itemCreation.js persistItem):
// StoreItem (no quantity) + StockAllocation (the balance) + opening StockMovement.
// Older tests set `quantity` on StoreItem, which the model now rejects ("Use a stock allocation for balances").
import mongoose from "mongoose";
const load = async (n) => (await import(`../../models/${n}.js`)).default;
const PREFIX = { "Macsa ID": "MC", BestCode: "BC", Sojet: "SJ", Savema: "SVM" };
const counters = {};
export async function seedStock({ machine = "Savema", itemType = "Part", classification = "Main", description = "seeded item", partNumber, stockCode, quantity = 0, client = null, serialNumber, userId = null } = {}) {
  const [StoreItem, StockAllocation, StockMovement] = await Promise.all(["StoreItem", "StockAllocation", "StockMovement"].map(load));
  const p = PREFIX[machine] ?? "XX";
  counters[p] = (counters[p] ?? 0) + 1;
  const serial = serialNumber ?? `${p}-${String(counters[p]).padStart(4, "0")}`;
  const item = await StoreItem.create({
    itemType, stockCode: stockCode ?? `SC-${serial}`, serialNumber: serial, machinePart: description, machine,
    ...(itemType === "Part" ? { classification, partNumber: partNumber ?? `PN-${serial}` } : {}),
    ...(userId ? { createdBy: userId, updatedBy: userId } : {}),
  });
  const ownerId = client ? (client._id ?? client) : null;
  const allocation = await StockAllocation.create({
    item: item._id, ownerType: ownerId ? "client" : "general", ownerId, ownerKey: ownerId ? `client:${ownerId}` : "general", quantity,
  });
  await StockMovement.create({
    item: item._id, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId, movementType: "opening",
    quantityChange: quantity, balanceBefore: 0, balanceAfter: quantity, reason: "Opening stock balance", createdBy: userId,
  });
  return { item, allocation, serial };
}
export const setAllocationQty = async (serialNumber, quantity) => {
  const [StoreItem, StockAllocation] = await Promise.all(["StoreItem", "StockAllocation"].map(load));
  const item = await StoreItem.findOne({ serialNumber });
  await StockAllocation.updateOne({ item: item._id, ownerKey: "general" }, { quantity });
};
export const allocationQty = async (serialNumber, ownerKey = "general") => {
  const [StoreItem, StockAllocation] = await Promise.all(["StoreItem", "StockAllocation"].map(load));
  const item = await StoreItem.findOne({ serialNumber });
  return (await StockAllocation.findOne({ item: item._id, ownerKey })).quantity;
};

// Adds another owner's allocation to an EXISTING item (what the rebuilt Store does for client stock),
// with its opening movement so the movement chain ends on the live balance.
export async function addAllocation(item, { client, quantity = 0, userId = null } = {}) {
  const [StockAllocation, StockMovement] = await Promise.all(["StockAllocation", "StockMovement"].map(load));
  const ownerId = client ? (client._id ?? client) : null;
  const allocation = await StockAllocation.create({ item: item._id, ownerType: ownerId ? "client" : "general", ownerId, ownerKey: ownerId ? `client:${ownerId}` : "general", quantity });
  await StockMovement.create({ item: item._id, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId, movementType: "opening", quantityChange: quantity, balanceBefore: 0, balanceAfter: quantity, reason: "Opening stock balance", createdBy: userId });
  return allocation;
}
// Assigns `quantity` units of a client's allocation to one of that client's machines, producing exactly the
// state of services/assignments.js assignInTx: available -q, assignedQuantity +q, PartAssignment row, "assignment" movement.
export async function seedAssignment({ item, client, machine, quantity, ownerUser = null, userId = null }) {
  const [StockAllocation, StockMovement, PartAssignment] = await Promise.all(["StockAllocation", "StockMovement", "PartAssignment"].map(load));
  let allocation = await StockAllocation.findOne({ item: item._id, ownerKey: `client:${client._id}` });
  if (!allocation) allocation = await addAllocation(item, { client, quantity, userId });
  else await StockAllocation.updateOne({ _id: allocation._id }, { $inc: { quantity } });
  const updated = await StockAllocation.findOneAndUpdate({ _id: allocation._id, quantity: { $gte: quantity } }, { $inc: { quantity: -quantity, assignedQuantity: quantity } }, { new: true });
  const assignment = await PartAssignment.create({ item: item._id, allocation: allocation._id, client: client._id, machineId: machine._id, machineSerial: machine.serialNumber, ownerUser, quantity, createdBy: userId, updatedBy: userId });
  await StockMovement.create({ item: item._id, allocation: allocation._id, ownerType: "client", ownerId: client._id, movementType: "assignment", quantityChange: -quantity, balanceBefore: updated.quantity + quantity, balanceAfter: updated.quantity, machine: { machineId: machine._id, serial: machine.serialNumber, client: client._id }, assignment: assignment._id, reason: `Assigned to machine ${machine.serialNumber}`, createdBy: userId });
  return { assignment, allocation: updated };
}
export const assignedQty = async (assignmentId) => (await load("PartAssignment").then((M) => M.findById(assignmentId))).quantity;

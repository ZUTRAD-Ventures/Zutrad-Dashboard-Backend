// Who may a part be assigned to? One pure rule set used by the assignment
// routes, the registration form and the import preview, so they cannot disagree
// (FSR-STO-061..066, 076). The data comes from the existing client machine
// register (models/Client.js); nothing here reads the database.
import { ALLOW_GENERAL_STOCK_ASSIGNMENT, INACTIVE_MACHINE_STATUSES, QUARANTINE_BLOCKS } from "../config/storePolicy.js";
import { resolveMachine } from "./machineCatalog.js";

// DECISION: the register has no isActive flag on a machine, so "active" means the
// client is active and the machine's usageStatus is not an inactive one.
export const isMachineActive = (machine, client) => {
  if (!machine) return false;
  if (client && client.isActive === false) return false;
  const status = String(machine.usageStatus ?? "").trim().toLowerCase();
  return !INACTIVE_MACHINE_STATUSES.includes(status);
};

export const machineLabel = (machine) => String(machine?.serialNumber ?? "").trim();

const reject = (code, reason, status = 400) => ({ code, reason, status });

// part: { itemType, machineCategory (stable id string), classificationStatus }
// target: { ownerId (string|null), machine (client.machines entry), client }
// Returns null when the target is eligible, else { code, reason, status }.
export const checkAssignmentTarget = ({ part, ownerId, machine, client, quantity, available }) => {
  if (part.itemType !== "Part") return reject("CONSUMABLE_NOT_ASSIGNABLE", "Consumables cannot be assigned to a machine.", 400); // FSR-STO-066
  if (part.classificationStatus === "pending_review" && QUARANTINE_BLOCKS.includes("assign")) {
    return reject("PART_QUARANTINED", "This part's Main or Spare classification is awaiting Super Admin review; it cannot be assigned yet.", 409);
  }
  if (!ownerId) {
    if (!ALLOW_GENERAL_STOCK_ASSIGNMENT) return reject("GENERAL_STOCK_NOT_ASSIGNABLE", "General Stock has no owner, so it cannot be assigned to a client's machine. Transfer the stock to the machine owner first.", 409);
  }
  if (!machine || !client) return reject("MACHINE_NOT_FOUND", "The selected machine was not found in the client machine register.", 404);
  if (ownerId && String(client._id ?? client.id) !== String(ownerId)) {
    return reject("MACHINE_OWNER_MISMATCH", "The machine belongs to a different owner than the allocated stock.", 409); // FSR-STO-063 / 076
  }
  if (!isMachineActive(machine, client)) return reject("MACHINE_INACTIVE", "The machine is not active.", 409);
  const category = resolveMachine(machine.machine);
  if (!category || String(category.id) !== String(part.machineCategory)) {
    return reject("MACHINE_TYPE_MISMATCH", `The machine is ${category?.name ?? machine.machine ?? "another type"}, which is not the same machine type as the part.`, 409);
  }
  if (quantity !== undefined) {
    if (!Number.isSafeInteger(quantity) || quantity < 1) return reject("INVALID_QUANTITY", "Quantity must be a whole number of 1 or more.", 400);
    if (available !== undefined && quantity > available) {
      return reject("INSUFFICIENT_STOCK", `Quantity ${quantity} is above the available stock (${available}).`, 409); // FSR-STO-064
    }
  }
  return null;
};

// FSR-STO-064: omitted quantity means one.
export const defaultAssignmentQuantity = (raw) => (raw === undefined || raw === null || raw === "" ? 1 : raw);

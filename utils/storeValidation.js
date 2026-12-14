// Field rules shared by single registration, consumable lines, metadata edits
// and import rows, so one rule means one behaviour everywhere (FSR-STO-004, 057,
// 060, 074, 075). Pure: no database, no Express. Every function returns
// { value, errors } where errors is [{ field, code, reason }] and never throws.
import { FIELD_LIMITS, ITEM_TYPES, PART_CLASSIFICATIONS } from "../config/storePolicy.js";
import { resolveActiveMachine, resolveMachine } from "./machineCatalog.js";

export const err = (field, code, reason) => ({ field, code, reason });

const isBlank = (v) => v === undefined || v === null || String(v).trim() === "";
const text = (v) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));

// FSR-STO-004: a whole number >= 0. "5" is accepted (form fields are text), "",
// "1.5", "-1", "1e3", "abc", NaN, Infinity and null are not.
export const parseQuantity = (raw) => {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw === "string" && /^\d{1,15}$/.test(raw.trim())) return Number(raw.trim());
  return null;
};
export const parsePositiveQuantity = (raw) => {
  const n = parseQuantity(raw);
  return n !== null && n > 0 ? n : null;
};

export const validateStockCode = (raw) => {
  const value = text(raw).normalize("NFKC").trim();
  const { min, max } = FIELD_LIMITS.stockCode;
  if (value.length < min || value.length > max) {
    return { value, errors: [err("Stock Code", "INVALID_STOCK_CODE", `Stock code must be ${min} to ${max} characters.`)] };
  }
  return { value, errors: [] };
};

export const validateDescription = (raw) => {
  const value = text(raw).trim();
  const { min, max } = FIELD_LIMITS.description;
  if (value.length < min || value.length > max) {
    return { value, errors: [err("Description", "INVALID_DESCRIPTION", `Description must be ${min} to ${max} characters.`)] };
  }
  return { value, errors: [] };
};

export const normalizeItemType = (raw) => {
  const key = text(raw).trim().toLowerCase();
  return ITEM_TYPES.find((t) => t.toLowerCase() === key) ?? null;
};
export const normalizeClassification = (raw) => {
  const key = text(raw).trim().toLowerCase();
  return PART_CLASSIFICATIONS.find((c) => c.toLowerCase() === key) ?? null;
};

// Everything about one item that needs no database. `input` uses canonical keys:
//   itemType, stockCode, description, machine, partNumber, classification, quantity
// `labels` lets the import report use column headings in its row errors.
export const validateItemFields = (input, { requireMachine = true, defaultMachine = "" } = {}) => {
  const errors = [];
  const value = {};

  value.itemType = normalizeItemType(input.itemType);
  if (!value.itemType) errors.push(err("Item Type", "INVALID_ITEM_TYPE", "Item type is required and must be Part or Consumable."));

  const code = validateStockCode(input.stockCode);
  value.stockCode = code.value;
  errors.push(...code.errors);

  const desc = validateDescription(input.description);
  value.description = desc.value;
  errors.push(...desc.errors);

  const machineText = isBlank(input.machine) ? defaultMachine : text(input.machine).trim();
  const entry = machineText ? resolveMachine(machineText) : null;
  if (!machineText) {
    if (requireMachine) errors.push(err("Machine Type", "MACHINE_REQUIRED", "Machine type is required."));
  } else if (!entry) {
    errors.push(err("Machine Type", "UNKNOWN_MACHINE", `Unrecognized machine "${machineText}". Use a machine category name or approved alias.`));
  } else if (!resolveActiveMachine(machineText)) {
    errors.push(err("Machine Type", "MACHINE_INACTIVE", `Machine type "${entry.name}" is deactivated and cannot receive new records.`));
  } else {
    value.machine = entry.name;
    value.machineCategory = entry.id;
  }

  const quantity = parseQuantity(input.quantity);
  if (quantity === null) errors.push(err("Opening Quantity", "INVALID_QUANTITY", "Opening quantity must be a whole number of 0 or more."));
  else value.quantity = quantity;

  const partNumber = text(input.partNumber).trim();
  const classificationRaw = text(input.classification).trim();
  if (value.itemType === "Consumable") {
    // FSR-STO-032 / 074: a consumable never carries a part number, even an empty submitted key is handled by the caller.
    if (partNumber) errors.push(err("Manufacturer Part Number", "CONSUMABLE_PART_NUMBER_NOT_ALLOWED", "A consumable cannot have a manufacturer part number."));
    // FSR-STO-060: consumables have no Main/Spare value.
    if (classificationRaw) errors.push(err("Main or Spare", "CONSUMABLE_CLASSIFICATION_NOT_ALLOWED", "Main or Spare does not apply to consumables."));
    value.partNumber = "";
    value.classification = null;
  } else if (value.itemType === "Part") {
    if (partNumber.length > FIELD_LIMITS.manufacturerPartNumber.max) {
      errors.push(err("Manufacturer Part Number", "INVALID_PART_NUMBER", `Manufacturer part number must be ${FIELD_LIMITS.manufacturerPartNumber.max} characters or fewer.`));
    }
    value.partNumber = partNumber;
    // FSR-STO-057 / 075
    value.classification = normalizeClassification(classificationRaw);
    if (!value.classification) {
      errors.push(err("Main or Spare", "CLASSIFICATION_REQUIRED", classificationRaw ? `"${classificationRaw}" is not valid. Choose Main or Spare.` : "Main or Spare is required for a part."));
    }
  }
  return { value, errors };
};

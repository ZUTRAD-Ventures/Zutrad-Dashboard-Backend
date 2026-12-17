// Turns an uploaded grid into validated, previewable import rows
// (FSR-STO-018, 019, 021, 048, 049, 053, 074, 075, 076). Pure: every lookup the
// rules need is passed in `ctx`, so it is unit-tested without a database and the
// commit step can run the SAME function again against fresh data (FSR-STO-020).
import { IMPORT_COLUMNS, headerKey } from "../config/storeImportColumns.js";
import { IMPORT_LIMITS } from "../config/storePolicy.js";
import { catalogKey } from "./machineCatalog.js";
import { err, normalizeItemType, validateItemFields } from "./storeValidation.js";
import { SerialError, normalizeImportSerial, planImportSerials, prefixForMachine } from "./serialFormat.js";
import { checkAssignmentTarget, machineLabel } from "./assignmentRules.js";
import { normalizeStockCode } from "./normalize.js";

// ── grid -> rows ─────────────────────────────────────────────────────────────
export const mapHeaders = (grid) => {
  const header = grid[0] ?? [];
  const index = new Map();
  header.forEach((cell, i) => {
    const k = headerKey(cell);
    if (!k) return;
    const col = IMPORT_COLUMNS.find((c) => headerKey(c.label) === k || c.aliases.some((a) => headerKey(a) === k));
    if (col && !index.has(col.key)) index.set(col.key, i);
  });
  return index;
};

export const gridToRows = (grid, { defaultMachine = "" } = {}) => {
  const index = mapHeaders(grid);
  // Machine Type may be missing when the user imports from a machine tab (previous behaviour).
  const missing = IMPORT_COLUMNS.filter((c) => c.required && !index.has(c.key) && !(c.key === "machine" && defaultMachine));
  const rows = [];
  for (let r = 1; r < grid.length; r += 1) {
    const cells = grid[r] ?? [];
    if (cells.every((c) => String(c ?? "").trim() === "")) continue; // blank spreadsheet rows are not data rows
    const raw = {};
    for (const col of IMPORT_COLUMNS) raw[col.key] = index.has(col.key) ? String(cells[index.get(col.key)] ?? "").trim() : "";
    rows.push({ rowNumber: r + 1, raw });
  }
  return { rows, missingColumns: missing.map((c) => c.label) };
};

// File-level limits (FSR-STO-018). Returns an error string or "".
export const checkFileLimits = ({ size, dataRows }) => {
  if (size > IMPORT_LIMITS.maxBytes) return `The file is larger than ${IMPORT_LIMITS.maxBytes / 1024 / 1024} MB.`;
  if (dataRows > IMPORT_LIMITS.maxRows) return `The file has ${dataRows} data rows; the limit is ${IMPORT_LIMITS.maxRows}.`;
  if (dataRows === 0) return "The file has no data rows.";
  return "";
};

// ── row validation ───────────────────────────────────────────────────────────
// ctx = {
//   defaultMachine,
//   existingStockKeys: Set<normalized stock code>,
//   takenSerials: Set<serial>,            // already used (live records or permanent reservations)
//   clients: [{ _id, companyName, isActive, machines: [{ _id, serialNumber, machine, usageStatus }] }],
//   counters: { PREFIX: seq }             // for provisional serials
// }
//
// Stock codes (FSR-STO-002, 003, 019, 020):
//   * a code that already exists in the Store is an error: imports register NEW items only;
//   * rows of the SAME new code for DIFFERENT owners describe ONE item with separate owner
//     allocations; the first valid row registers the item, the others join it (data.joinsRow);
//   * the same code + the same owner twice is a duplicate allocation key;
//   * the same code for a different item (type, description, machine, part number or
//     Main/Spare differ) is a conflict.
const sameItem = (a, b) => a.itemType === b.itemType && a.machineCategory === b.machineCategory
  && String(a.description).trim().toLowerCase() === String(b.description).trim().toLowerCase()
  && String(a.partNumber ?? "").trim().toUpperCase() === String(b.partNumber ?? "").trim().toUpperCase()
  && (a.classification ?? null) === (b.classification ?? null);
const differing = (a, b) => [
  a.itemType !== b.itemType && "item type", a.machineCategory !== b.machineCategory && "machine type",
  String(a.description).trim().toLowerCase() !== String(b.description).trim().toLowerCase() && "description",
  String(a.partNumber ?? "").trim().toUpperCase() !== String(b.partNumber ?? "").trim().toUpperCase() && "part number",
  (a.classification ?? null) !== (b.classification ?? null) && "Main or Spare",
].filter(Boolean);

export const validateImportRows = (parsedRows, ctx) => {
  const clientsByName = new Map(ctx.clients.map((c) => [catalogKey(c.companyName), c]));
  const machineBySerial = new Map();
  for (const client of ctx.clients) for (const m of client.machines ?? []) machineBySerial.set(catalogKey(m.serialNumber), { client, machine: m });

  const primaries = new Map();   // stock key -> { rowNumber, value, owners:Set, serial }
  const seenSerial = new Map();  // serial -> first row number
  const out = [];

  for (const { rowNumber, raw } of parsedRows) {
    const errors = [];
    const warnings = [];
    const { value, errors: fieldErrors } = validateItemFields(
      { itemType: raw.itemType, stockCode: raw.stockCode, description: raw.description, machine: raw.machine,
        partNumber: raw.partNumber, classification: raw.classification, quantity: raw.quantity },
      { defaultMachine: ctx.defaultMachine },
    );
    errors.push(...fieldErrors);

    // Owner (blank = General Stock)
    let owner = null;
    if (raw.owner) {
      owner = clientsByName.get(catalogKey(raw.owner)) ?? ctx.clients.find((c) => String(c._id) === raw.owner) ?? null;
      if (!owner) errors.push(err("Owner", "UNKNOWN_OWNER", `Client "${raw.owner}" was not found.`));
      else if (owner.isActive === false) errors.push(err("Owner", "OWNER_INACTIVE", `Client "${owner.companyName}" is not active.`));
    }
    const ownerKey = owner ? String(owner._id) : "general";
    const ownerOk = !raw.owner || (owner && owner.isActive !== false);

    // Stock code identity (see the rules above)
    let joinsRow = null;
    let primary = null;
    const stockKey = fieldErrors.some((e) => e.field === "Stock Code") ? null : normalizeStockCode(value.stockCode);
    if (stockKey) {
      if (ctx.existingStockKeys.has(stockKey)) {
        errors.push(err("Stock Code", "DUPLICATE_STOCK_CODE", `Stock code "${value.stockCode}" is already registered. Imports cannot change existing items or their balances; use receipts, adjustments or transfers.`));
      } else if (primaries.has(stockKey)) {
        primary = primaries.get(stockKey);
        if (primary.owners.has(ownerKey) && ownerOk) {
          errors.push(err("Stock Code", "DUPLICATE_ALLOCATION_KEY", `Stock code "${value.stockCode}" for ${owner ? owner.companyName : "General Stock"} duplicates row ${primary.rowNumber} (same stock code and owner).`));
        } else if (!errors.some((e) => ["INVALID_ITEM_TYPE", "MACHINE_REQUIRED", "UNKNOWN_MACHINE", "MACHINE_INACTIVE"].includes(e.code)) && !sameItem(value, primary.value)) {
          errors.push(err("Stock Code", "DUPLICATE_STOCK_CODE_CONFLICT", `Stock code "${value.stockCode}" is used by row ${primary.rowNumber} for a different item (${differing(value, primary.value).join(", ")} differ). One stock code is one item.`));
        } else if (ownerOk) joinsRow = primary.rowNumber;
      }
    }

    // Serial (FSR-STO-048 / 049). An item has ONE serial; extra owner rows must leave it blank or repeat it.
    let serial = null;
    if (raw.serial) {
      if (!value.machine) {
        errors.push(err("Serial", "SERIAL_UNCHECKED", "The serial cannot be checked until the machine type is valid."));
      } else {
        try {
          const norm = normalizeImportSerial(raw.serial, value.machine);
          serial = norm.serial;
          if (norm.padded) warnings.push({ field: "Serial", code: "SERIAL_PADDED", reason: `Serial "${norm.original}" was normalized to "${norm.serial}".`, before: norm.original, after: norm.serial });
          if (joinsRow) {
            if (!primary.serial || primary.serial !== serial) errors.push(err("Serial", "SERIAL_FOR_JOINED_ROW", `Row ${joinsRow} registers this item; leave Serial blank here (an item has one serial).`));
            serial = null;
          } else if (seenSerial.has(serial)) {
            errors.push(err("Serial", "SERIAL_DUPLICATE", `Serial "${serial}" duplicates row ${seenSerial.get(serial)} of this file.`));
          } else if (ctx.takenSerials.has(serial)) {
            errors.push(err("Serial", "SERIAL_DUPLICATE", `Serial "${serial}" is already in use.`));
          } else seenSerial.set(serial, rowNumber);
        } catch (e) {
          if (!(e instanceof SerialError)) throw e;
          errors.push(err("Serial", e.code, e.message));
        }
      }
    }

    // Assigned machine (FSR-STO-066, 076)
    let assigned = null;
    if (raw.assignedMachine) {
      if (value.itemType === "Consumable") {
        errors.push(err("Assigned Machine", "CONSUMABLE_NOT_ASSIGNABLE", "Consumables cannot be assigned to a machine."));
      } else if (value.itemType === "Part") {
        const found = machineBySerial.get(catalogKey(raw.assignedMachine));
        if (!found) {
          errors.push(err("Assigned Machine", "UNKNOWN_MACHINE", `Machine "${raw.assignedMachine}" was not found in the client machine register.`));
        } else if (!value.machineCategory) {
          errors.push(err("Assigned Machine", "ASSIGNMENT_UNCHECKED", "The machine cannot be checked until the part's machine type is valid."));
        } else {
          const problem = checkAssignmentTarget({
            // A row with a valid Main/Spare is created "confirmed" by the model (StoreItem pre-validate), so it is not
            // quarantined. Without this the rule (status must be "confirmed") rejected EVERY import assignment (FSR-STO-076).
            part: { itemType: "Part", machineCategory: value.machineCategory, classificationStatus: value.classification ? "confirmed" : undefined },
            ownerId: owner ? String(owner._id) : null,
            machine: found.machine, client: found.client,
            quantity: 1, available: value.quantity ?? 0, // an import assigns the default quantity of one (FSR-STO-064)
          });
          if (problem) errors.push(err("Assigned Machine", problem.code, problem.reason));
          else assigned = { clientId: String(found.client._id), machineId: String(found.machine._id), serial: machineLabel(found.machine) };
        }
      }
    }

    const data = errors.length ? null : {
      ...value,
      serial,                       // null = the server issues it at commit
      ownerId: owner ? String(owner._id) : null, ownerName: owner?.companyName ?? "",
      assigned, joinsRow,
    };
    // Only a fully valid row can register an item that later rows may join.
    if (data && stockKey && !joinsRow) primaries.set(stockKey, { rowNumber, value, owners: new Set([ownerKey]), serial });
    else if (data && joinsRow) primaries.get(stockKey).owners.add(ownerKey);
    out.push({ rowNumber, raw, status: errors.length ? "invalid" : "valid", data, errors: errors.map((e) => ({ ...e, row: rowNumber })), warnings: warnings.map((w) => ({ ...w, row: rowNumber })), provisionalSerial: null });
  }

  // Provisional serials for blank rows, in file order (FSR-STO-053). Display only.
  const valid = out.filter((r) => r.status === "valid");
  const registering = valid.filter((r) => !r.data.joinsRow);
  const plan = planImportSerials({
    explicit: registering.filter((r) => r.data.serial).map((r) => ({ row: r.rowNumber, serial: r.data.serial })),
    blanks: registering.filter((r) => !r.data.serial).map((r) => ({ row: r.rowNumber, prefix: prefixForMachine(r.data.machine) })),
    counters: ctx.counters ?? {},
  });
  // Explicit serials are not provisional (null); blank rows get the planned number.
  for (const r of registering) r.provisionalSerial = r.data.serial ? null : plan.assigned.get(r.rowNumber) ?? null;
  for (const r of valid.filter((x) => x.data.joinsRow)) { // a joined row shows the serial of the item it joins
    const p = out.find((x) => x.rowNumber === r.data.joinsRow);
    r.provisionalSerial = p?.data?.serial ?? p?.provisionalSerial ?? null;
  }
  return out;
};

export const countRows = (rows) => ({
  total: rows.length,
  valid: rows.filter((r) => r.status === "valid").length,
  invalid: rows.filter((r) => r.status === "invalid").length,
});

export { normalizeItemType };

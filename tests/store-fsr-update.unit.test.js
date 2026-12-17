// Unit tests for the FSR-STO update that need no database.
import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv } from "../utils/csvParse.js";
import { readXlsx, writeXlsx, XlsxError } from "../utils/xlsxLite.js";
import { zipSync, strToU8 } from "fflate";
import { gridToRows, validateImportRows, checkFileLimits, mapHeaders } from "../utils/importPlan.js";
import { normalizeImportSerial, planImportSerials, highestSeqForPrefix } from "../utils/serialFormat.js";
import { checkAssignmentTarget, isMachineActive } from "../utils/assignmentRules.js";
import { validateItemFields, parseQuantity } from "../utils/storeValidation.js";
import { runListQuery, parseListParams } from "../utils/storeQuery.js";
import { isLowStock, lowStockTransition, thresholdFor } from "../utils/lowStock.js";
import { hasCapability } from "../config/storePolicy.js";
import { loadCatalog, resolveMachine, seedCatalog, canonicalMachine, MACHINE_TYPES } from "../utils/machineCatalog.js";
import { analyseSerials, analyseClassification } from "../services/migration.js";
import { rowInScope } from "../utils/storeScope.js";

const HEAD = ["Item Type", "Serial", "Stock Code", "Description", "Machine Type", "Manufacturer Part Number", "Main or Spare", "Owner", "Opening Quantity", "Assigned Machine"];
const ctx = (over = {}) => ({ existingStockKeys: new Set(), takenSerials: new Set(), clients: [], counters: {}, ...over });
const validate = (rows, c = ctx()) => validateImportRows(gridToRows([HEAD, ...rows]).rows, c);

test("FSR-STO-004: quantities must be whole numbers; field lengths enforced for both item types", () => {
  for (const bad of ["", "1.5", "-1", "1e3", "abc", NaN, Infinity, null, undefined, 2.5]) assert.equal(parseQuantity(bad), null, String(bad));
  assert.equal(parseQuantity("5"), 5); assert.equal(parseQuantity(0), 0);
  const base = { itemType: "Part", stockCode: "ab", description: "Ribbon", machine: "Macsa ID", classification: "Main", quantity: 1 };
  assert.equal(validateItemFields(base).errors[0].code, "INVALID_STOCK_CODE");
  assert.equal(validateItemFields({ ...base, stockCode: "x".repeat(101) }).errors[0].code, "INVALID_STOCK_CODE");
  assert.equal(validateItemFields({ ...base, stockCode: "abc", description: "ab" }).errors[0].code, "INVALID_DESCRIPTION");
  assert.equal(validateItemFields({ ...base, stockCode: "abc", description: "d".repeat(501) }).errors[0].code, "INVALID_DESCRIPTION");
  assert.equal(validateItemFields({ ...base, stockCode: "abc", description: "d".repeat(500) }).errors.length, 0);
  const cons = { ...base, itemType: "Consumable", classification: "" };
  assert.equal(validateItemFields({ ...cons, stockCode: "ab" }).errors[0].code, "INVALID_STOCK_CODE");
  assert.equal(validateItemFields({ ...cons, stockCode: "abc", quantity: "1.5" }).errors[0].code, "INVALID_QUANTITY");
});

test("FSR-STO-057/060: Part needs Main or Spare; Consumable must not have it", () => {
  const base = { itemType: "Part", stockCode: "abc", description: "Ribbon", machine: "Macsa ID", quantity: 1 };
  assert.equal(validateItemFields(base).errors[0].code, "CLASSIFICATION_REQUIRED");
  assert.equal(validateItemFields({ ...base, classification: "Primary" }).errors[0].code, "CLASSIFICATION_REQUIRED");
  assert.equal(validateItemFields({ ...base, classification: "spare" }).value.classification, "Spare");
  const c = validateItemFields({ ...base, itemType: "Consumable", classification: "Main" });
  assert.equal(c.errors[0].code, "CONSUMABLE_CLASSIFICATION_NOT_ALLOWED");
  const ok = validateItemFields({ ...base, itemType: "Consumable" });
  assert.equal(ok.errors.length, 0); assert.equal(ok.value.classification, null);
});

test("FSR-STO-021: approved aliases resolve to the stable machine id; legacy spellings still work", () => {
  assert.equal(resolveMachine("Macsa").name, "Macsa ID");
  assert.equal(resolveMachine("  macsa   id ").id, resolveMachine("MACSA").id);
  assert.equal(resolveMachine("HITACHI").name, "Hitachi");
  assert.equal(resolveMachine("MARKEM IMARJE").name, "Markem-Imaje");
  assert.equal(resolveMachine("nope"), null);
  assert.deepEqual(MACHINE_TYPES, ["Macsa ID", "Savema", "Sojet", "BestCode", "Hitachi", "EIDOS", "Markem-Imaje"]);
});

test("FSR-STO-028/054/055: the catalogue is data - a new or renamed category works without code changes", () => {
  try {
    loadCatalog([{ id: "a1", name: "Macsa Prime", prefix: "MC", aliases: ["Macsa ID", "Macsa"], isActive: true }, { id: "b2", name: "Domino", prefix: "DOM", aliases: [], isActive: true }, { id: "c3", name: "Old", prefix: "OLD", aliases: [], isActive: false }]);
    assert.equal(resolveMachine("Macsa ID").id, "a1");           // old name kept as alias after a rename
    assert.equal(canonicalMachine("Macsa"), "Macsa Prime");
    assert.equal(normalizeImportSerial("DOM-7", "Domino").serial, "DOM-0007"); // new prefix issues serials
    assert.deepEqual(MACHINE_TYPES, ["Macsa Prime", "Domino"]);   // inactive ones are not offered for new records
    assert.equal(validateItemFields({ itemType: "Part", stockCode: "abc", description: "xxx", machine: "Old", classification: "Main", quantity: 1 }).errors[0].code, "MACHINE_INACTIVE");
  } finally { seedCatalog(); }
});

test("FSR-STO-049: only missing zero padding is repaired (and flagged); everything else is rejected", () => {
  assert.deepEqual(normalizeImportSerial("MC-7", "Macsa ID"), { serial: "MC-0007", padded: true, original: "MC-7" });
  assert.equal(normalizeImportSerial(" mc-0007 ", "Macsa ID").padded, false);
  for (const [v, code] of [["MC-00007", "SERIAL_FORMAT"], ["MC7", "SERIAL_FORMAT"], ["MC-0", "SERIAL_FORMAT"], ["BC-7", "SERIAL_PREFIX_MISMATCH"], ["BC-0007", "SERIAL_PREFIX_MISMATCH"], ["SN-1001", "SERIAL_FORMAT"]]) {
    assert.throws(() => normalizeImportSerial(v, "Macsa ID"), { code }, v);
  }
});

test("FSR-STO-050/052/053: raise to the highest imported serial, then one contiguous block in file order", () => {
  const a = planImportSerials({ blanks: [{ row: 3, prefix: "MC" }, { row: 4, prefix: "MC" }, { row: 5, prefix: "MC" }], counters: { MC: 10 } });
  assert.deepEqual([...a.assigned], [[3, "MC-0011"], [4, "MC-0012"], [5, "MC-0013"]]);
  const b = planImportSerials({ explicit: [{ row: 2, serial: "MC-0120" }], blanks: [{ row: 3, prefix: "MC" }, { row: 4, prefix: "MC" }], counters: { MC: 10 } });
  assert.equal(b.raiseTo.MC, 122); assert.deepEqual([...b.assigned.values()], ["MC-0121", "MC-0122"]);
  const c = planImportSerials({ explicit: [{ row: 2, serial: "MC-0120" }], counters: { MC: 10 } });
  assert.equal(c.raiseTo.MC, 120);                                   // next record is MC-0121
  const d = planImportSerials({ blanks: [{ row: 2, prefix: "MC" }, { row: 3, prefix: "SVM" }, { row: 4, prefix: "MC" }], counters: { MC: 5, SVM: 1 } });
  assert.deepEqual([...d.assigned].sort((x, y) => x[0] - y[0]), [[2, "MC-0006"], [3, "SVM-0002"], [4, "MC-0007"]]); // per prefix, in file order
  assert.equal(highestSeqForPrefix(["MC-0003", "MC-0120", "BC-0900", "junk"], "MC"), 120);
});

test("FSR-STO-018: CSV is parsed with quotes, BOM, CRLF and leading zeros kept as text", () => {
  const rows = parseCsv("\ufeffA,B\r\n\"x, y\",\"he said \"\"hi\"\"\"\r\n007,\"line\nbreak\"\r\n");
  assert.deepEqual(rows, [["A", "B"], ["x, y", 'he said "hi"'], ["007", "line\nbreak"]]);
  assert.throws(() => parseCsv('a,"open'), /not closed/);
  assert.throws(() => parseCsv("a\u0000b"), /binary/);
});

test("FSR-STO-018: XLSX round-trips, keeps text identifiers, and refuses a decompression bomb", () => {
  const buf = writeXlsx({ columns: [{ label: "Stock Code", text: true }, { label: "Qty" }], examples: [["00123", 5], ["A&B <c>", 2]] });
  assert.deepEqual(readXlsx(buf), [["Stock Code", "Qty"], ["00123", "5"], ["A&B <c>", "2"]]);
  const bomb = Buffer.from(zipSync({ "xl/workbook.xml": strToU8("<workbook/>"), "xl/worksheets/sheet1.xml": new Uint8Array(60 * 1024 * 1024) }));
  assert.throws(() => readXlsx(bomb), XlsxError);
  assert.throws(() => readXlsx(Buffer.from("not a zip")), XlsxError);
});

test("FSR-STO-018: file limits - 5 MB, 500 rows", () => {
  assert.match(checkFileLimits({ size: 5 * 1024 * 1024 + 1, dataRows: 3 }), /5 MB/);
  assert.match(checkFileLimits({ size: 10, dataRows: 501 }), /500/);
  assert.equal(checkFileLimits({ size: 10, dataRows: 500 }), "");
  assert.match(checkFileLimits({ size: 10, dataRows: 0 }), /no data/);
});

test("FSR-STO-019/048/074/075: every row error names row, field and reason; valid rows stay importable", () => {
  const out = validate([
    ["Part", "MC-7", "S100", "Ribbon", "Macsa", "P1", "Main", "", "3", ""],       // valid, padded
    ["Part", "", "S100", "Dup", "Macsa ID", "", "Main", "", "3", ""],             // duplicate in file
    ["Consumable", "", "C100", "Solvent", "Savema", "PN", "", "", "3", ""],       // part number on consumable
    ["Part", "", "S300", "No class", "Savema", "", "", "", "3", ""],              // classification missing
    ["Part", "BC-0001", "S400", "Wrong prefix", "Macsa ID", "", "Spare", "", "3", ""],
    ["Part", "", "S500", "Unknown", "Zebra", "", "Spare", "", "3", ""],
    ["Part", "", "S600", "Okay", "Macsa ID", "", "Spare", "", "x", ""],              // bad quantity
  ]);
  assert.deepEqual(out.map((r) => r.status), ["valid", "invalid", "invalid", "invalid", "invalid", "invalid", "invalid"]);
  assert.equal(out[0].warnings[0].code, "SERIAL_PADDED"); assert.equal(out[0].data.serial, "MC-0007");
  assert.equal(out[1].errors[0].code, "DUPLICATE_ALLOCATION_KEY");
  assert.equal(out[2].errors[0].code, "CONSUMABLE_PART_NUMBER_NOT_ALLOWED");
  assert.equal(out[3].errors[0].code, "CLASSIFICATION_REQUIRED");
  assert.equal(out[4].errors[0].code, "SERIAL_PREFIX_MISMATCH");
  assert.equal(out[5].errors[0].code, "UNKNOWN_MACHINE"); assert.match(out[5].errors[0].reason, /Zebra/);
  assert.equal(out[6].errors[0].code, "INVALID_QUANTITY");
  for (const r of out.filter((x) => x.errors.length)) for (const e of r.errors) assert.ok(e.row && e.field && e.reason, "row, field and reason are all present");
});

test("FSR-STO-053: provisional serials for blank rows follow file order after the highest explicit serial", () => {
  const out = validate([
    ["Part", "MC-0120", "A10", "One", "Macsa ID", "", "Main", "", "1", ""],
    ["Part", "", "A20", "Two", "Macsa ID", "", "Main", "", "1", ""],
    ["Part", "", "A30", "Three", "Macsa ID", "", "Spare", "", "1", ""],
  ], ctx({ counters: { MC: 10 } }));
  assert.deepEqual(out.map((r) => r.provisionalSerial), [null, "MC-0121", "MC-0122"]);
});

test("FSR-STO-076: Assigned Machine must be the owner's active machine of the same type", () => {
  const macsa = resolveMachine("Macsa ID").id;
  const clients = [
    { _id: "c1", companyName: "Acme", isActive: true, machines: [{ _id: "m1", serialNumber: "M-1", machine: "Macsa ID", usageStatus: "main" }, { _id: "m2", serialNumber: "M-2", machine: "Savema", usageStatus: "main" }, { _id: "m3", serialNumber: "M-3", machine: "Macsa ID", usageStatus: "not in use" }] },
    { _id: "c2", companyName: "Other", isActive: true, machines: [{ _id: "m9", serialNumber: "M-9", machine: "Macsa ID", usageStatus: "main" }] },
  ];
  const row = (owner, assigned, extra = {}) => ["Part", "", `S${Math.random().toString(36).slice(2, 8)}`, "Ribbon", "Macsa ID", "", "Main", owner, extra.qty ?? "2", assigned];
  const [ok, wrongOwner, wrongType, inactive, general, unknown, noStock] = validate([row("Acme", "M-1"), row("Acme", "M-9"), row("Acme", "M-2"), row("Acme", "M-3"), row("", "M-1"), row("Acme", "NOPE"), row("Acme", "M-1", { qty: "0" })], ctx({ clients }));
  assert.equal(ok.status, "valid"); assert.equal(ok.data.assigned.machineId, "m1");
  assert.equal(wrongOwner.errors[0].code, "MACHINE_OWNER_MISMATCH");
  assert.equal(wrongType.errors[0].code, "MACHINE_TYPE_MISMATCH");
  assert.equal(inactive.errors[0].code, "MACHINE_INACTIVE");
  assert.equal(general.errors[0].code, "GENERAL_STOCK_NOT_ASSIGNABLE");
  assert.equal(unknown.errors[0].code, "UNKNOWN_MACHINE");
  assert.equal(noStock.errors[0].code, "INSUFFICIENT_STOCK");
  const consumable = validate([["Consumable", "", "CX1", "Solvent", "Macsa ID", "", "", "Acme", "2", "M-1"]], ctx({ clients }))[0];
  assert.equal(consumable.errors[0].code, "CONSUMABLE_NOT_ASSIGNABLE");
  assert.equal(macsa, resolveMachine("Macsa").id);
});

test("FSR-STO-063..066: assignment eligibility rules", () => {
  const cat = resolveMachine("Macsa ID").id;
  const client = { _id: "c1", isActive: true };
  const machine = { _id: "m1", machine: "Macsa ID", usageStatus: "main" };
  const part = { itemType: "Part", machineCategory: cat, classificationStatus: "confirmed" }; // a part is assignable only once its Main/Spare is confirmed (FSR-STO-057)
  const base = { part, ownerId: "c1", machine, client };
  assert.equal(checkAssignmentTarget({ ...base, quantity: 1, available: 1 }), null);
  assert.equal(checkAssignmentTarget({ ...base, quantity: 3, available: 2 }).code, "INSUFFICIENT_STOCK");
  assert.equal(checkAssignmentTarget({ ...base, quantity: 0, available: 2 }).code, "INVALID_QUANTITY");
  assert.equal(checkAssignmentTarget({ ...base, quantity: 1.5, available: 2 }).code, "INVALID_QUANTITY");
  assert.equal(checkAssignmentTarget({ ...base, part: { ...part, itemType: "Consumable" } }).code, "CONSUMABLE_NOT_ASSIGNABLE");
  assert.equal(checkAssignmentTarget({ ...base, ownerId: null }).code, "GENERAL_STOCK_NOT_ASSIGNABLE");
  assert.equal(checkAssignmentTarget({ ...base, part: { ...part, classificationStatus: "pending_review" } }).code, "PART_QUARANTINED");
  assert.equal(checkAssignmentTarget({ ...base, part: { ...part, classificationStatus: undefined } }).code, "PART_QUARANTINED", "an unconfirmed (missing) status is quarantined too, as in isQuarantined()");
  assert.equal(checkAssignmentTarget({ ...base, client: { _id: "c1", isActive: false } }).code, "MACHINE_INACTIVE");
  assert.equal(isMachineActive({ usageStatus: "spare" }, { isActive: true }), true);
  assert.equal(isMachineActive({ usageStatus: "Not In Use" }, { isActive: true }), false);
});

const row = (i, over = {}) => ({ id: `r${String(i).padStart(3, "0")}`, itemId: `i${i}`, itemType: i % 2 ? "Part" : "Consumable", classification: i % 2 ? (i % 3 ? "Main" : "Spare") : null, stockCode: `S${i}`, serialNumber: `MC-${String(i).padStart(4, "0")}`, partNumber: "", machinePart: i % 5 ? "Ribbon" : "Solvent", machine: "Macsa ID", machineCategory: resolveMachine("Macsa ID").id, clientName: i % 4 ? "" : "Acme", assignedMachineText: i % 7 ? "" : "M-1", quantity: i % 6, assignedQuantity: 0, lowStock: i % 6 <= 2, createdAt: new Date(2026, 0, 1 + (i % 5)), updatedAt: new Date(2026, 0, 1), ...over });

test("FSR-STO-012/013/014/070/071: search fields, stable paging, summary over the whole filtered set", () => {
  const rows = Array.from({ length: 120 }, (_, i) => row(i + 1));
  const owedBySerial = new Map([["MC-0004", 3], ["MC-0008", 2]]);
  const c = { owedBySerial };
  assert.ok(runListQuery(rows, { q: "m-1" }, c).filtered.every((r) => r.assignedMachineText.toLowerCase().includes("m-1") || r.serialNumber.toLowerCase().includes("m-1") || r.stockCode.toLowerCase().includes("m-1")));
  assert.ok(runListQuery(rows, { q: "acme" }, c).total > 0);
  // stable: ties on the sort key never duplicate or drop a row across pages
  const seen = new Set();
  for (let p = 1; p <= 5; p += 1) for (const r of runListQuery(rows, { sort: "createdAt", dir: "asc", page: p, pageSize: 25 }, c).rows) { assert.ok(!seen.has(r.id)); seen.add(r.id); }
  assert.equal(seen.size, 120);
  const page2 = runListQuery(rows, { pageSize: 10, page: 2 }, c);
  assert.equal(page2.rangeStart, 11); assert.equal(page2.rangeEnd, 20); assert.equal(page2.total, 120);
  assert.equal(parseListParams({ pageSize: 7 }).pageSize, 25); // unsupported size falls back
  // summary counts the whole filtered set, split by item type, regardless of the page
  const all = runListQuery(rows, { pageSize: 10 }, c);
  assert.equal(all.summary.total.distinctItems, 120);
  assert.equal(all.summary.Part.distinctItems + all.summary.Consumable.distinctItems, 120);
  assert.equal(all.summary.total.unitsOnHand, rows.reduce((s, r) => s + r.quantity, 0));
  assert.equal(all.summary.total.lowStockAllocations, rows.filter((r) => r.lowStock).length);
  assert.equal(all.summary.total.owedUnits, 5);
  const parts = runListQuery(rows, { itemType: "Part" }, c);
  assert.ok(parts.filtered.every((r) => r.itemType === "Part")); assert.equal(parts.summary.Consumable.distinctItems, 0);
  // classification filter: consumables have no value and drop out
  const main = runListQuery(rows, { classification: "Main" }, c);
  assert.ok(main.filtered.length > 0 && main.filtered.every((r) => r.classification === "Main" && r.itemType === "Part"));
  assert.ok(runListQuery(rows, { owedOnly: "true" }, c).filtered.every((r) => owedBySerial.has(r.serialNumber)));
  assert.equal(runListQuery(rows, { tab: "Savema" }, { ...c, resolveTab: (t) => resolveMachine(t)?.id ?? "__x" }).total, 0);
});

test("FSR-STO-015/016/072/073: separate thresholds; alert once per crossing", () => {
  assert.equal(thresholdFor("Part", {}), 2); assert.equal(thresholdFor("Consumable", {}), 10);
  assert.equal(thresholdFor("Part", { partLowStockThreshold: 5, consumableLowStockThreshold: 20 }), 5);
  assert.equal(thresholdFor("Consumable", { partLowStockThreshold: 99 }), 10); // changing one never moves the other
  assert.equal(isLowStock(2, 2), true); assert.equal(isLowStock(3, 2), false); assert.equal(isLowStock(0, 2), true);
  assert.equal(lowStockTransition(false, true), "enter");
  assert.equal(lowStockTransition(true, true), "none");     // staying low never repeats the alert
  assert.equal(lowStockTransition(true, false), "recover"); // recovery re-arms
  assert.equal(lowStockTransition(false, true), "enter");   // a new dip alerts again
});

test("FSR-STO-017/020/067: capability table", () => {
  const u = (role, permissions = []) => ({ role, permissions });
  assert.equal(hasCapability(u("engineer", ["store"]), "export"), false);          // staff: no export by default
  assert.equal(hasCapability(u("engineer", ["store", "store:export"]), "export"), true);
  assert.equal(hasCapability(u("administrator"), "export"), false);
  assert.equal(hasCapability(u("administrator", ["store"]), "import"), false);     // import needs the explicit grant
  assert.equal(hasCapability(u("engineer", ["store:import"]), "import"), true);
  assert.equal(hasCapability(u("engineer"), "assign"), false);
  assert.equal(hasCapability(u("engineer", ["store"]), "assign"), true);
  assert.equal(hasCapability(u("administrator"), "configure"), false);
  assert.equal(hasCapability(u("superadmin"), "configure"), true);
});

test("FSR-STO-051: serial analysis preserves legacy values and reports discrepancies without renumbering", () => {
  const items = [
    { _id: 1, serialNumber: "MC-0005", machine: "Macsa ID" }, { _id: 2, serialNumber: "MC-0120", machine: "Macsa ID" },
    { _id: 3, serialNumber: "SN-1001", machine: "Macsa ID" }, { _id: 4, serialNumber: "BC-0007", machine: "Macsa ID" },
    { _id: 5, serialNumber: "SVM-0002", machine: "Savema" }, { _id: 6, serialNumber: "mc-0005", machine: "Macsa ID" },
  ];
  const r = analyseSerials(items);
  assert.equal(r.seeds.MC, 120); assert.equal(r.seeds.SVM, 2); assert.equal(r.seeds.BC, 7);
  const codes = r.discrepancies.map((d) => `${d.itemId}:${d.code}`).sort();
  assert.deepEqual(codes, ["1:DUPLICATE_SERIAL", "3:MALFORMED_SERIAL", "4:PREFIX_MISMATCH", "6:DUPLICATE_SERIAL", "6:MALFORMED_SERIAL"]);
  assert.ok(items.every((i, n) => i.serialNumber === ["MC-0005", "MC-0120", "SN-1001", "BC-0007", "SVM-0002", "mc-0005"][n])); // untouched
});

test("FSR-STO-057: legacy parts without proof of a deliberate Main/Spare choice are quarantined", () => {
  const hist = new Map([["p2", { changedBy: "u" }]]);
  const r = analyseClassification([
    { _id: "p1", itemType: "Part", classification: "Main" }, { _id: "p2", itemType: "Part", classification: "Spare" },
    { _id: "p3", itemType: "Part", classification: "Main", classificationStatus: "confirmed" }, { _id: "c1", itemType: "Consumable", classification: "Main" }, { _id: "c2", itemType: "Consumable" },
  ], hist);
  assert.deepEqual(r.uncertain.map((i) => i._id), ["p1"]);
  assert.deepEqual(r.confirmed.map((c) => c.item._id), ["p2"]);
  assert.deepEqual(r.cleanConsumables.map((i) => i._id), ["c1"]);
});

test("FSR-STO-017/027: the record-scope hook filters rows when a scope is defined", () => {
  const r = { machineCategory: "m1", ownerId: "c1" };
  assert.equal(rowInScope({ machineCategoryIds: null, ownerIds: null }, r), true);
  assert.equal(rowInScope({ machineCategoryIds: ["m2"], ownerIds: null }, r), false);
  assert.equal(rowInScope({ machineCategoryIds: ["m1"], ownerIds: ["c9"] }, r), false);
});

test("mapHeaders: header aliases and spacing are tolerated", () => {
  const idx = mapHeaders([["item type", " Serial Number ", "STOCK-CODE", "Machine", "Qty", "Main/Spare", "client", "Machine Serial", "Part Number", "Machine Part"]]);
  for (const key of ["itemType", "serial", "stockCode", "machine", "quantity", "classification", "owner", "assignedMachine", "partNumber", "description"]) assert.ok(idx.has(key), key);
});

import { assertNoClientSerial, CLIENT_SERIAL_FIELDS } from "../services/itemCreation.js";
import { assertOperable, isQuarantined } from "../services/storeCore.js";
import { QUARANTINE_BLOCKS } from "../config/storePolicy.js";

test("[FSR-STO-044] a client-supplied serial is rejected under every known field name", () => {
  for (const f of CLIENT_SERIAL_FIELDS) assert.throws(() => assertNoClientSerial({ [f]: "MC-0001" }), { code: "SERIAL_NOT_ALLOWED" }, f);
  assert.throws(() => assertNoClientSerial({ serial: "" }, "Consumable line 2: "), /line 2/);   // even an empty one
  assert.doesNotThrow(() => assertNoClientSerial({ stockCode: "ABC", description: "ok" }));
});

test("[FSR-STO-057] a part awaiting classification is blocked from every stock operation; consumables and confirmed parts are not", () => {
  const pending = { itemType: "Part", classificationStatus: "pending_review" }, noValue = { itemType: "Part" };
  assert.equal(isQuarantined(pending), true); assert.equal(isQuarantined(noValue), true);
  assert.equal(isQuarantined({ itemType: "Part", classification: "Main", classificationStatus: "confirmed" }), false);
  assert.equal(isQuarantined({ itemType: "Consumable" }), false);
  for (const op of ["assign", "move", "transfer", "adjustment", "receipt", "supply"]) { assert.ok(QUARANTINE_BLOCKS.includes(op), op); assert.throws(() => assertOperable(pending, op), { code: "PART_QUARANTINED" }, op); }
  assert.doesNotThrow(() => assertOperable({ itemType: "Consumable" }, "supply"));
});

test("[FSR-STO-002][FSR-STO-003][FSR-STO-019] import merge rules: one SKU for several owners = one item; same owner twice or a different item under one code is an error; an existing SKU is never changed", () => {
  const clients = [{ _id: "c1", companyName: "Acme", isActive: true, machines: [] }, { _id: "c2", companyName: "Beta", isActive: true, machines: [] }];
  const head = ["Item Type", "Serial", "Stock Code", "Description", "Machine Type", "Main or Spare", "Owner", "Opening Quantity", "Manufacturer Part Number"];
  const run = (rows, c = {}) => validateImportRows(gridToRows([head, ...rows]).rows, { existingStockKeys: new Set(), takenSerials: new Set(), clients, counters: { MC: 10 }, ...c });
  const out = run([
    ["Part", "", "SKU-1", "Ribbon", "Macsa ID", "Main", "Acme", "3", "pn-1"], ["Part", "", "sku-1", "RIBBON", "Macsa ID", "Main", "Beta", "4", "PN-1"],
    ["Part", "", "SKU-1", "Ribbon", "Macsa ID", "Main", "Acme", "5", "PN-1"], ["Part", "", "SKU-1", "Other", "Macsa ID", "Main", "", "1", "PN-1"],
    ["Part", "", "SKU-1", "Ribbon", "Savema", "Main", "", "1", "PN-1"], ["Consumable", "", "SKU-1", "Ribbon", "Macsa ID", "", "", "1", ""],
    ["Part", "MC-0050", "SKU-1", "Ribbon", "Macsa ID", "Main", "", "2", "PN-1"],
  ]);
  assert.deepEqual(out.map((r) => r.status), ["valid", "valid", "invalid", "invalid", "invalid", "invalid", "invalid"]);
  assert.equal(out[1].data.joinsRow, 2); assert.equal(out[0].provisionalSerial, "MC-0011"); assert.equal(out[1].provisionalSerial, "MC-0011"); // joined row shows the item's serial
  assert.equal(out[2].errors[0].code, "DUPLICATE_ALLOCATION_KEY");
  for (const i of [3, 4, 5]) assert.equal(out[i].errors[0].code, "DUPLICATE_STOCK_CODE_CONFLICT", `row ${i + 2}`);
  assert.equal(out[6].errors[0].code, "SERIAL_FOR_JOINED_ROW");
  assert.match(out[3].errors[0].reason, /description/); assert.match(out[4].errors[0].reason, /machine type/); assert.match(out[5].errors[0].reason, /item type/);
  const existing = run([["Part", "", "SKU-1", "Ribbon", "Macsa ID", "Main", "Acme", "3", ""]], { existingStockKeys: new Set(["SKU-1"]) });
  assert.equal(existing[0].errors[0].code, "DUPLICATE_STOCK_CODE");
  const invalidPrimary = run([["Part", "", "SKU-2", "Ribbon", "Macsa ID", "", "Acme", "3", ""], ["Part", "", "SKU-2", "Ribbon", "Macsa ID", "Main", "Beta", "3", ""]]);
  assert.deepEqual(invalidPrimary.map((r) => r.status), ["invalid", "valid"]); assert.equal(invalidPrimary[1].data.joinsRow, null);   // an invalid first row registers nothing, so the next becomes the item
});

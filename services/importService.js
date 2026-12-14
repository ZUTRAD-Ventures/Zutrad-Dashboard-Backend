// Store import workflow (FSR-STO-018..022, 047..053): upload -> preview (no stock
// change) -> confirm selected valid rows or cancel -> report. The previewed rows
// live in a StoreImportBatch, so commit re-validates the SAME rows against current
// data instead of trusting anything sent back by the browser.
import crypto from "node:crypto";
import path from "node:path";
import AuditLog from "../models/AuditLog.js";
import Client from "../models/Client.js";
import Counter from "../models/Counter.js";
import StoreImportBatch from "../models/StoreImportBatch.js";
import StoreItem from "../models/StoreItem.js";
import { IMPORT_COLUMNS } from "../config/storeImportColumns.js";
import { IMPORT_LIMITS } from "../config/storePolicy.js";
import { catalogKey, resolveActiveMachine } from "../utils/machineCatalog.js";
import { toCsv } from "../utils/csv.js";
import { parseCsv, CsvError } from "../utils/csvParse.js";
import { checkFileLimits, countRows, gridToRows, validateImportRows } from "../utils/importPlan.js";
import { normalizeStockCode } from "../utils/normalize.js";
import { normalizeImportSerial, prefixForMachine } from "../utils/serialFormat.js";
import { takenAmong } from "../utils/serial.js";
import { readXlsx, writeXlsx, XlsxError } from "../utils/xlsxLite.js";
import { runStockAtomic as runAtomic } from "../utils/atomic.js";
import { commitImportRows } from "./itemCreation.js";
import { fail, withSession } from "./storeCore.js";

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const looksLikeZip = (buf) => buf.length > 4 && ZIP_MAGIC.every((b, i) => buf[i] === b);

// The real type is decided from the bytes and must agree with the extension (ASVS V5).
export const detectFormat = (originalName, buffer) => {
  const ext = path.extname(String(originalName ?? "")).toLowerCase().replace(".", "");
  if (!IMPORT_LIMITS.formats.includes(ext)) throw fail(400, "Unsupported file type. Upload a .csv or .xlsx file.", "UNSUPPORTED_FORMAT");
  if (ext === "xlsx" && !looksLikeZip(buffer)) throw fail(400, "The file is not a real XLSX workbook.", "FORMAT_MISMATCH");
  if (ext === "csv" && (looksLikeZip(buffer) || buffer.includes(0))) throw fail(400, "The file is not a plain CSV text file.", "FORMAT_MISMATCH");
  return ext;
};

const toGrid = (format, buffer) => {
  try { return format === "xlsx" ? readXlsx(buffer) : parseCsv(buffer); }
  catch (e) {
    if (e instanceof XlsxError || e instanceof CsvError) throw fail(400, e.message, "UNREADABLE_FILE");
    throw e;
  }
};

// Everything the pure validator needs, read in one go (inside a transaction when a session is given).
export const buildImportContext = async (parsedRows, { defaultMachine = "", session = null } = {}) => {
  const stockKeys = [...new Set(parsedRows.map((r) => normalizeStockCode(r.raw.stockCode)).filter(Boolean))];
  const existing = stockKeys.length ? await withSession(StoreItem.find({ stockCodeKey: { $in: stockKeys } }).select("+stockCodeKey").lean(), session) : [];
  const candidateSerials = new Set();
  for (const r of parsedRows) {
    if (!r.raw.serial) continue;
    candidateSerials.add(r.raw.serial.trim().toUpperCase());
    const machine = r.raw.machine || defaultMachine;
    try { candidateSerials.add(normalizeImportSerial(r.raw.serial, machine).serial); } catch { /* reported per row */ }
  }
  const taken = await takenAmong([...candidateSerials], { session });
  const clients = await withSession(Client.find({}).select("companyName isActive machines").lean(), session);
  const counters = {};
  for (const c of await withSession(Counter.find({ _id: /^serial:/ }).lean(), session)) counters[c._id.slice(7)] = c.seq;
  return { defaultMachine, existingStockKeys: new Set(existing.map((e) => e.stockCodeKey)), takenSerials: new Set(taken), clients, counters };
};

const rowView = (r) => ({ rowNumber: r.rowNumber, status: r.status, raw: r.raw, data: r.data, errors: r.errors, warnings: r.warnings, provisionalSerial: r.provisionalSerial });

export async function previewImport({ file, defaultMachine, userId }) {
  if (!file?.buffer) throw fail(400, "Choose a CSV or XLSX file to upload.", "FILE_REQUIRED");
  if (file.size > IMPORT_LIMITS.maxBytes) throw fail(413, `The file is larger than ${IMPORT_LIMITS.maxBytes / 1024 / 1024} MB.`, "FILE_TOO_LARGE");
  const format = detectFormat(file.originalname, file.buffer);
  const machineDefault = defaultMachine && resolveActiveMachine(defaultMachine) ? resolveActiveMachine(defaultMachine).name : "";
  const grid = toGrid(format, file.buffer);
  const { rows: parsed, missingColumns } = gridToRows(grid, { defaultMachine: machineDefault });
  if (missingColumns.length) throw Object.assign(fail(400, `The file is missing required column(s): ${missingColumns.join(", ")}.`, "MISSING_COLUMNS"), { missingColumns });
  const limit = checkFileLimits({ size: file.size, dataRows: parsed.length });
  if (limit) throw fail(400, limit, parsed.length ? "ROW_LIMIT" : "NO_ROWS");

  const ctx = await buildImportContext(parsed, { defaultMachine: machineDefault });
  const rows = validateImportRows(parsed, ctx);
  const counts = countRows(rows);
  // Preview writes ONLY the batch record: no item, allocation, movement, counter or reservation.
  const batch = await StoreImportBatch.create({
    createdBy: userId, fileName: path.basename(file.originalname).slice(0, 255), fileFormat: format, fileSize: file.size,
    fileHash: crypto.createHash("sha256").update(file.buffer).digest("hex"), rows: rows.map(rowView),
    counts: { total: counts.total, valid: counts.valid, invalid: counts.invalid, imported: 0, skipped: 0, failed: counts.invalid },
    expiresAt: new Date(Date.now() + IMPORT_LIMITS.previewTtlMs),
  });
  return { batchId: batch._id, fileName: batch.fileName, expiresAt: batch.expiresAt, counts: batch.counts, rows: batch.rows, provisionalNote: "Serials shown for blank rows are provisional; the server issues the final numbers when you confirm." };
}

const ownBatch = async (batchId, userId) => {
  const batch = await StoreImportBatch.findById(batchId);
  if (!batch) throw fail(404, "Import preview not found.", "BATCH_NOT_FOUND");
  if (String(batch.createdBy) !== String(userId)) throw fail(403, "This import was started by another user.", "BATCH_OWNER_ONLY");
  return batch;
};
const usable = async (batch) => {
  if (batch.status === "previewed" && batch.expiresAt < new Date()) { batch.status = "expired"; await batch.save(); }
  if (batch.status !== "previewed") throw fail(409, `This import is already ${batch.status}.`, "BATCH_NOT_PENDING");
};

export async function cancelImport({ batchId, userId }) {
  const batch = await ownBatch(batchId, userId);
  await usable(batch);
  batch.status = "cancelled"; batch.finishedAt = new Date();
  batch.counts.skipped = batch.counts.valid; batch.counts.imported = 0; // nothing was saved
  await batch.save();
  return batch;
}

export async function confirmImport({ batchId, userId, rowNumbers, acknowledged }) {
  const batch = await ownBatch(batchId, userId);
  await usable(batch);
  if (acknowledged !== true) throw fail(400, "Confirm that these rows are registration-only (they cannot change existing stock).", "CONFIRMATION_REQUIRED"); // FSR-STO-020
  const byNumber = new Map(batch.rows.map((r) => [r.rowNumber, r]));
  const requested = Array.isArray(rowNumbers) ? rowNumbers.map(Number) : batch.rows.filter((r) => r.status === "valid").map((r) => r.rowNumber);
  const bad = requested.find((n) => byNumber.get(n)?.status !== "valid");
  if (bad !== undefined) throw fail(400, `Row ${bad} is not a valid row and cannot be imported.`, "ROW_NOT_VALID");
  if (!requested.length) throw fail(400, "Select at least one valid row to import.", "NOTHING_SELECTED");
  const selectedSet = new Set(requested);

  const outcomes = [];
  const finish = async (status, extra = {}) => {
    batch.status = status; batch.finishedAt = new Date(); batch.confirmedRows = requested; batch.outcomes = outcomes;
    batch.counts.imported = outcomes.filter((o) => o.outcome === "imported").length;
    batch.counts.skipped = outcomes.filter((o) => o.outcome === "skipped").length;
    batch.counts.failed = outcomes.filter((o) => o.outcome === "failed").length;
    Object.assign(batch, extra);
    await batch.save();
  };
  const outcomeFor = (committed, created, conflicts = new Map()) => batch.rows.map((r) => {
    if (r.status === "invalid") return { rowNumber: r.rowNumber, outcome: "failed", errors: r.errors };
    if (conflicts.has(r.rowNumber)) return { rowNumber: r.rowNumber, outcome: "failed", errors: conflicts.get(r.rowNumber) };
    if (!selectedSet.has(r.rowNumber)) return { rowNumber: r.rowNumber, outcome: "skipped", reason: "Not selected for import." };
    if (committed) return { rowNumber: r.rowNumber, outcome: "imported", serialNumber: created.get(r.rowNumber) };
    return { rowNumber: r.rowNumber, outcome: "skipped", reason: "Not saved: the batch was aborted." };
  });

  try {
    const result = await runAtomic(async (session, undo, ctx) => {
      // Re-validate at commit time against the data as it is NOW (FSR-STO-020).
      const selected = batch.rows.filter((r) => selectedSet.has(r.rowNumber)).map((r) => ({ rowNumber: r.rowNumber, raw: r.raw }));
      const context = await buildImportContext(selected, { session });
      const fresh = validateImportRows(selected, context);
      const conflicts = fresh.filter((r) => r.status === "invalid");
      if (conflicts.length) throw Object.assign(fail(409, `Row ${conflicts[0].rowNumber} no longer passes validation: ${conflicts[0].errors[0].reason} Nothing was imported.`, "IMPORT_CONFLICT"), { conflicts: new Map(conflicts.map((c) => [c.rowNumber, c.errors])) });
      return commitImportRows(fresh, userId, session, undo, ctx);
    }, { budgetMs: IMPORT_LIMITS.commitBudgetMs });
    const created = new Map(result.created.map((c) => [c.rowNumber, c.serialNumber]));
    outcomes.push(...outcomeFor(true, created));
    await finish("committed");
    await AuditLog.create({ action: "store_import_committed", entity: "store_import", entityId: String(batch._id), actor: userId, details: { fileName: batch.fileName, fileHash: batch.fileHash, counts: batch.counts } });
    return { batch, allocationIds: result.allocationIds };
  } catch (err) {
    if (err.code === "IMPORT_CONFLICT") {
      outcomes.push(...outcomeFor(false, new Map(), err.conflicts));
      await finish("failed", { failure: err.message });
    }
    throw err;
  }
}

export async function getBatch({ batchId, userId, isReviewer = false }) {
  const batch = await StoreImportBatch.findById(batchId);
  if (!batch) throw fail(404, "Import not found.", "BATCH_NOT_FOUND");
  if (!isReviewer && String(batch.createdBy) !== String(userId)) throw fail(403, "This import was started by another user.", "BATCH_OWNER_ONLY");
  return batch;
}

// FSR-STO-022: downloadable row errors. Counts always reconcile with the input rows.
export const errorsCsv = (batch) => {
  const lines = [];
  for (const r of batch.rows) for (const e of r.errors ?? []) lines.push([r.rowNumber, e.field, e.reason, e.code]);
  for (const o of batch.outcomes ?? []) if (o.outcome === "failed" && o.errors) {
    for (const e of o.errors) if (!lines.some((l) => l[0] === o.rowNumber && l[3] === e.code)) lines.push([o.rowNumber, e.field, e.reason, e.code]);
  }
  lines.sort((a, b) => a[0] - b[0]);
  return toCsv(["Row", "Field", "Reason", "Code"], lines);
};

export const reportView = (batch) => ({
  batchId: batch._id, fileName: batch.fileName, status: batch.status, counts: batch.counts, finishedAt: batch.finishedAt, failure: batch.failure,
  outcomes: batch.outcomes,
  reconciles: batch.counts.imported + batch.counts.skipped + batch.counts.failed === batch.counts.total,
});

// FSR-STO-018: downloadable templates generated from the column config.
export const buildTemplate = (format) => {
  const columns = IMPORT_COLUMNS.map((c) => ({ label: c.label, text: c.text, list: c.list }));
  const examples = [0, 1].map((i) => IMPORT_COLUMNS.map((c) => c.example[i]));
  if (format === "xlsx") return { buffer: writeXlsx({ columns, examples }), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename: "store-import-template.xlsx" };
  return { buffer: Buffer.from("\ufeff" + toCsv(columns.map((c) => c.label), examples), "utf8"), contentType: "text/csv; charset=utf-8", filename: "store-import-template.csv" };
};

export { catalogKey, prefixForMachine };

// ── Report integrity checks (NFSR-REP-004) ───────────────────────────────────
// Finds report records and stored files that no longer agree with each other:
//   missing_file            a report points at an attachment that is not on disk
//   unsafe_stored_name      an attachment name that could escape the upload folder
//   orphan_file             a file on disk that no report refers to
//   mirror_mismatch         imagePaths and attachments[].storedName disagree
//   invalid_reference_field Line / Invoice / PO / Waybill is not text, or over 100 characters
//   dangling_client         the report's client no longer exists
//   dangling_resubmission   resubmissionOf points at a report that does not exist
//   missing_closed_at       a Withdrawn / Approved / Rejected report with no closing time
//   missing_withdrawal      a Withdrawn report with no withdrawal record
//
// analyzeReports() is a pure function (easy to test); checkReportIntegrity()
// gathers the data from MongoDB and the upload folder and calls it.
import fs from "fs";
import path from "path";
import { REF_FIELDS, REF_MAX_LENGTH } from "./reportInput.js";
import { TERMINAL_STATUSES } from "./reportRetention.js";

// A file younger than this is probably an upload still in progress, not an orphan.
export const ORPHAN_GRACE_MS = 60 * 60 * 1000;

const sid = (v) => (v === null || v === undefined ? "" : String(v));

export const analyzeReports = ({
  reports,
  filesOnDisk,            // Map<fileName, { mtimeMs }>
  clientIds,              // Set<string>
  reportIds,              // Set<string>
  now = Date.now(),
}) => {
  const issues = [];
  const add = (type, reportId, detail) => issues.push({ type, reportId: reportId ?? null, detail });
  const referenced = new Set();

  for (const r of reports) {
    const id = sid(r._id);
    const attachments = Array.isArray(r.attachments) ? r.attachments : [];

    for (const a of attachments) {
      const name = sid(a.storedName);
      if (!name || name !== path.basename(name)) {
        add("unsafe_stored_name", id, `Attachment "${name}" is not a plain file name.`);
        continue;
      }
      referenced.add(name);
      if (!filesOnDisk.has(name)) add("missing_file", id, `Attachment "${a.name}" (${name}) is missing from storage.`);
    }

    const mirror = new Set((r.imagePaths ?? []).map(sid));
    const stored = new Set(attachments.map((a) => sid(a.storedName)));
    for (const name of mirror) if (!stored.has(name)) add("mirror_mismatch", id, `imagePaths lists "${name}" but attachments does not.`);
    for (const name of stored) if (!mirror.has(name)) add("mirror_mismatch", id, `attachments lists "${name}" but imagePaths does not.`);

    for (const { key, label } of REF_FIELDS) {
      const v = r[key];
      if (v === undefined || v === null) continue; // older records may simply lack the field
      if (typeof v !== "string" || v.length > REF_MAX_LENGTH) add("invalid_reference_field", id, `${label} is not valid text of at most ${REF_MAX_LENGTH} characters.`);
    }

    if (r.client && !clientIds.has(sid(r.client))) add("dangling_client", id, "The report's client no longer exists.");
    if (r.resubmissionOf && !reportIds.has(sid(r.resubmissionOf))) add("dangling_resubmission", id, "resubmissionOf points at a report that does not exist.");
    if (TERMINAL_STATUSES.includes(r.status) && !r.closedAt) add("missing_closed_at", id, `A ${r.status} report has no closedAt.`);
    if (r.status === "withdrawn" && !r.withdrawal?.at) add("missing_withdrawal", id, "A Withdrawn report has no withdrawal record.");
  }

  for (const [name, meta] of filesOnDisk) {
    if (!referenced.has(name) && now - (meta.mtimeMs ?? 0) > ORPHAN_GRACE_MS) {
      add("orphan_file", null, `File "${name}" is stored but no report refers to it.`);
    }
  }
  return issues;
};

export const summarizeIssues = (issues) => {
  const byType = {};
  for (const i of issues) byType[i.type] = (byType[i.type] ?? 0) + 1;
  return byType;
};

// Reads MongoDB and the upload folder. `Report` and `Client` are passed in so
// the function stays testable.
export const checkReportIntegrity = async ({ Report, Client, uploadDir, now = Date.now() }) => {
  const filesOnDisk = new Map();
  let entries = [];
  try { entries = await fs.promises.readdir(uploadDir); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  for (const name of entries) {
    const stat = await fs.promises.stat(path.join(uploadDir, name)).catch(() => null);
    if (stat?.isFile()) filesOnDisk.set(name, { mtimeMs: stat.mtimeMs });
  }

  const reports = await Report.find({})
    .select("attachments imagePaths lineNumber invoiceNumber poNumber waybillNumber client resubmissionOf status closedAt withdrawal")
    .lean();
  const clients = await Client.find({}).select("_id").lean();

  const issues = analyzeReports({
    reports,
    filesOnDisk,
    clientIds: new Set(clients.map((c) => sid(c._id))),
    reportIds: new Set(reports.map((r) => sid(r._id))),
    now,
  });
  return { checkedReports: reports.length, checkedFiles: filesOnDisk.size, issueCount: issues.length, summary: summarizeIssues(issues), issues };
};

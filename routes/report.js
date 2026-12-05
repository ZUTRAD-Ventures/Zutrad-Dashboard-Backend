import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import Report from "../models/Report.js";
import Client from "../models/Client.js";
import User from "../models/User.js";
import Notification from "../models/Notification.js";
import AuditLog from "../models/AuditLog.js";
import { verifyToken, loadActiveUser, requireSuperAdmin } from "../middleware/auth.js";
import { validateReportInput, validateReason, parseListQuery, parsePaging } from "../utils/reportInput.js";
import { sendFailure, describeFailure } from "../utils/httpErrors.js";
import { checkReportIntegrity } from "../utils/reportIntegrity.js";
import { toCsv } from "../utils/csv.js";
import { classifyReport, deletionBlockers, retentionEndsAt, TERMINAL_STATUSES } from "../utils/reportRetention.js";
import {
  ALLOWED_EXTENSIONS,
  ALLOWED_FORMATS_TEXT,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  verifyFileContent,
} from "../utils/fileVerification.js";
import { scanFile, ScannerUnavailableError } from "../utils/malwareScan.js";

const router = express.Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, "../../uploads/reports");
// Uploads land here first. Nothing in this folder is ever served; a file only
// moves to UPLOAD_DIR after its type has been verified and it scanned clean.
const QUARANTINE_DIR = path.join(__dirname, "../../uploads/reports-quarantine");
[UPLOAD_DIR, QUARANTINE_DIR].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

// Permission names (stored in User.permissions).
export const REPORT_PAGE_PERMISSION = "reports";        // FSR-REP-001: open the module
export const REPORT_SUBMIT_PERMISSION = "reportSubmit"; // FSR-REP-002: submit reports
export const REPORT_EXPORT_PERMISSION = "reportExport"; // FSR-REP-011: staff CSV export (granted by a Super Admin)

/* ────────────────────────────────────────────────────────────────────────────
   ACCESS CONTROL
   ──────────────────────────────────────────────────────────────────────────── */

// Super Admins hold every page permission implicitly (the same rule as the rest
// of the app). Everyone else, Administrators included, needs it listed.
const holds = (req, permission) =>
  req.userRole === "superadmin" || req.userPermissions.includes(permission);

const requireReportAccess = (req, res, next) =>
  holds(req, REPORT_PAGE_PERMISSION)
    ? next()
    : res.status(403).json({ message: "You do not have access to the Report module." });

// Anyone who can open the Report module may submit. "reportSubmit" is kept as an
// explicit grant for backwards compatibility, but nothing needs to hand it out.
const requireReportSubmission = (req, res, next) =>
  holds(req, REPORT_SUBMIT_PERMISSION) || holds(req, REPORT_PAGE_PERMISSION)
    ? next()
    : res.status(403).json({ message: "You do not have permission to submit reports." });

const isElevated = (req) => req.userRole === "administrator" || req.userRole === "superadmin";

// Record scope: reviewers (Administrators and Super Admins) see every report;
// everyone else sees only the reports they submitted.
const scopeFilter = (req) => (isElevated(req) ? {} : { user: req.userId });

const isOwnReport = (report, req) => String(report.user?._id ?? report.user) === String(req.userId);

// Every report route needs a valid token, a still-active account and the
// Report page permission, using the user's CURRENT permissions.
router.use(verifyToken, loadActiveUser, requireReportAccess);

/* ────────────────────────────────────────────────────────────────────────────
   HELPERS
   ──────────────────────────────────────────────────────────────────────────── */

const isObjectId = (val) => typeof val === "string" && /^[0-9a-fA-F]{24}$/.test(val);

const populateReport = (query) =>
  query
    .populate("user", "firstName surname")
    .populate("client", "companyName")
    .populate("reviews.reviewer", "firstName surname");

// Only verified (clean) attachments are ever returned to a client. Pending-scan,
// infected and unverified files are not listed, so they cannot be requested.
// Legal-hold and deletion details are for Super Admins only.
const present = (doc, req) => {
  const report = doc.toObject();
  report.attachments = (report.attachments || []).filter((a) => a.scanStatus === "clean");
  const visible = new Set(report.attachments.map((a) => a.storedName));
  report.imagePaths = (report.imagePaths || []).filter((n) => visible.has(n));
  if (req?.userRole === "superadmin") {
    report.retentionEndsAt = TERMINAL_STATUSES.includes(report.status) ? retentionEndsAt(report) : null;
  } else {
    delete report.legalHold;
    delete report.deletion;
    delete report.retentionClass;
  }
  return report;
};

// Append-only audit trail. Failures are logged, never thrown, except where the
// caller awaits it on purpose (downloads and deletions fail closed).
const audit = (action, req, entityId, details = {}) =>
  AuditLog.create({ action, entityId: String(entityId), actor: req?.userId ?? null, details });

const trimmed = (text, max = 140) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// ── in-app notifications (FSR-REP-006, FSR-REP-014) ──────────────────────────
// Stored in the shared inbox (Notification). Always called AFTER the change is
// committed, so a failed change notifies nobody. The unique index on
// (recipient, event, dedupeKey) makes a retry or double submit harmless, and a
// failure here is logged without undoing the change that caused it.
const ELIGIBLE = { isApproved: true, isActive: { $ne: false } };

const eligibleOnly = async (ids) => {
  const unique = [...new Set(ids.map(String))];
  if (!unique.length) return [];
  const users = await User.find({ _id: { $in: unique }, ...ELIGIBLE }).select("_id").lean();
  return users.map((u) => String(u._id));
};

// Every active Super Admin except the submitter (who may not review it anyway).
const reviewerIds = async (excludeId) => {
  const supers = await User.find({ role: "superadmin", ...ELIGIBLE }).select("_id").lean();
  return supers.map((u) => String(u._id)).filter((id) => id !== String(excludeId));
};

const notifyUsers = async (recipients, { event, dedupeKey, report, title, message }) => {
  try {
    const ids = await eligibleOnly(recipients);
    if (!ids.length) return;
    await Notification.insertMany(
      ids.map((recipient) => ({
        recipient, type: "report", event, dedupeKey: String(dedupeKey), report: report._id,
        title, message, link: `/reports?report=${report._id}`,
      })),
      { ordered: false }
    );
  } catch (err) {
    const dupOnly = err?.code === 11000 || (err?.writeErrors?.length && err.writeErrors.every((w) => w.code === 11000 || w.err?.code === 11000));
    if (!dupOnly) console.error("[reports notify]", err);
  }
};

const personName = (u) => (u ? `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() : "Someone");
const clientName = (report) => report.client?.companyName ?? "a client";
const idOf = (ref) => ref?._id ?? ref;

// A saved submission (or resubmission) -> every eligible Super Admin reviewer.
const notifySubmitted = async (populated) =>
  notifyUsers(await reviewerIds(idOf(populated.user)), {
    event: "report_submitted", dedupeKey: `${populated._id}:v${populated.version}`, report: populated,
    title: "Report Pending Approval",
    message: `${personName(populated.user)} submitted a report for ${clientName(populated)}: ${trimmed(populated.reportDetails, 100)}`,
  });

// Final review -> the submitter.
const notifyReviewed = async (populated, decision, reason = "") =>
  notifyUsers([idOf(populated.user)], {
    event: `report_${decision}`, dedupeKey: `${populated._id}:v${populated.version}`, report: populated,
    title: decision === "approved" ? "Report Approved" : "Report Rejected",
    message: decision === "approved"
      ? `Your report for ${clientName(populated)} was approved.`
      : `Your report for ${clientName(populated)} was rejected: ${trimmed(reason)}`,
  });

// Withdrawal -> the reviewers.
const notifyWithdrawn = async (populated) =>
  notifyUsers(await reviewerIds(idOf(populated.user)), {
    event: "report_withdrawn", dedupeKey: String(populated._id), report: populated,
    title: "Report Withdrawn",
    message: `${personName(populated.user)} withdrew their report for ${clientName(populated)}.`,
  });

// ── duplicate reference numbers (FSR-REP-013) ───────────────────────────────
// Invoice, PO and Waybill numbers repeated for the SAME client are warned about,
// never blocked: the caller repeats the request with confirmDuplicates=true.
// Everyone is warned (so the warning cannot be dodged), but report ids are only
// revealed for reports the caller may already see.
const DUPLICATE_FIELDS = [["invoiceNumber", "Invoice"], ["poNumber", "PO"], ["waybillNumber", "Waybill"]];
const isConfirmed = (raw) => raw === true || raw === "true";

const findDuplicates = async (req, { client, values, excludeIds = [] }) => {
  const found = [];
  for (const [field, label] of DUPLICATE_FIELDS) {
    const value = values[field];
    if (!value) continue;
    const matches = await Report.find({
      client, _id: { $nin: excludeIds }, [field]: new RegExp(`^${escapeRegex(value)}$`, "i"),
    }).select("user").lean();
    if (matches.length) {
      found.push({
        field, label, value, count: matches.length,
        reportIds: matches.filter((m) => isElevated(req) || String(m.user) === String(req.userId)).map((m) => String(m._id)),
      });
    }
  }
  return found;
};

const duplicateResponse = (duplicates) => ({
  code: "DUPLICATE_REFERENCE",
  message: `${duplicates.map((d) => `${d.label} number "${d.value}"`).join(", ")} already exist${duplicates.length === 1 ? "s" : ""} for this client. Confirm to save anyway.`,
  duplicates,
});

// Search is limited to the same record scope as the list (the scope filter is
// ANDed in by the caller). Matches report text, reference numbers, client name
// and submitter name. User input is escaped and never reaches Mongo as an operator.
const searchClause = async (q) => {
  const safe = escapeRegex(q);
  const rx = new RegExp(safe, "i");
  const [clients, users] = await Promise.all([
    Client.find({ companyName: rx }).select("_id").lean(),
    User.find({ $expr: { $regexMatch: { input: { $concat: ["$firstName", " ", "$surname"] }, regex: safe, options: "i" } } })
      .select("_id").lean(),
  ]);
  return {
    $or: [
      { reportDetails: rx }, { lineNumber: rx }, { invoiceNumber: rx }, { poNumber: rx }, { waybillNumber: rx },
      { client: { $in: clients.map((c) => c._id) } },
      { user: { $in: users.map((u) => u._id) } },
    ],
  };
};

// Record scope + optional search, the single source for list, totals and details.
const scopedFilter = async (req, q = "") => {
  const parts = [scopeFilter(req)];
  if (q) parts.push(await searchClause(q));
  return { $and: parts };
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const resolveClientReference = async (clientId) => {
  if (isObjectId(String(clientId))) {
    const client = await Client.findById(String(clientId));
    if (client) return client._id;
  }
  if (/^\d+$/.test(String(clientId))) {
    const index = Number(clientId);
    if (Number.isInteger(index) && index > 0) {
      const clients = await Client.find().sort({ createdAt: 1 }).select("_id");
      if (clients[index - 1]) return clients[index - 1]._id;
    }
  }
  const client = await Client.findOne({ companyName: new RegExp(`^${escapeRegex(String(clientId))}$`, "i") });
  if (client) return client._id;
  throw new Error("Client not found.");
};

// Reports saved before versioning existed have no `version` field in the
// database (Mongoose only shows the default of 1), so version 1 also matches a
// missing field.
const versionFilter = (version) => (version === 1 ? { $in: [1, null] } : version);

// Deletes files and returns the ones that could NOT be removed (a file that is
// already gone counts as removed). Callers that must tell the truth about
// deletion (the exceptional permanent deletion) use the result; the others
// are cleaning up after a failed request and can ignore it.
const removeFiles = async (paths) => {
  const failed = [];
  await Promise.all(paths.map((p) => fs.promises.unlink(p).catch((err) => {
    if (err?.code !== "ENOENT") failed.push({ file: path.basename(p), code: err?.code ?? "UNKNOWN" });
  })));
  return failed;
};

/* ────────────────────────────────────────────────────────────────────────────
   UPLOAD HANDLING (FSR-REP-003)
   ──────────────────────────────────────────────────────────────────────────── */

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, QUARANTINE_DIR),
    filename: (_req, _file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}.upload`),
  }),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return cb(new Error(`"${file.originalname}" is not an allowed format. Allowed: ${ALLOWED_FORMATS_TEXT}.`));
    }
    cb(null, true);
  },
});

// Cheap early rejection of an oversized request before any bytes are written.
// The exact 250 MB total is re-checked from the real file sizes afterwards.
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
const precheckRequestSize = (req, res, next) => {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_TOTAL_BYTES + MULTIPART_OVERHEAD_BYTES) {
    return res.status(413).json({ message: "Attachments are larger than the 250 MB total limit." });
  }
  next();
};

const handleUpload = (req, res, next) => {
  upload.array("files", MAX_FILES)(req, res, (err) => {
    if (!err) return next();
    removeFiles((req.files || []).map((f) => f.path));
    const tooMany = err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE";
    const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    const message =
      err.code === "LIMIT_FILE_SIZE" ? "A file is larger than the 100 MB limit." :
      tooMany ? `You can attach up to ${MAX_FILES} files.` :
      err.message;
    res.status(status).json({ message });
  });
};

const sanitizeFileName = (name) =>
  path.basename(String(name)).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255) || "file";

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports?status=&q= : report history (FSR-REP-007, FSR-REP-008)
   status: all | pending | approved | rejected | withdrawn | archived
   "all" and the status filters cover ACTIVE reports only; archived reports
   (read-only) are listed only by status=archived. q searches the same scope.
   ──────────────────────────────────────────────────────────────────────────── */
const statusClause = (status) =>
  status === "archived" ? { archived: true }
  : status === "all" ? { archived: { $ne: true } }
  : { archived: { $ne: true }, status };

router.get("/", async (req, res) => {
  try {
    const parsed = parseListQuery(req.query);
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    const paging = parsePaging(req.query);
    if (paging.error) return res.status(400).json({ message: paging.error });
    const filter = { $and: [await scopedFilter(req, parsed.q), statusClause(parsed.status)] };
    // One page at a time (NFSR-REP-005). _id is the tie-breaker so that two
    // reports created in the same millisecond never swap places between pages.
    const reports = await populateReport(
      Report.find(filter).sort({ createdAt: -1, _id: -1 }).skip((paging.page - 1) * paging.limit).limit(paging.limit)
    );
    res.json(reports.map((r) => present(r, req)));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports/summary?q= : status totals for the caller's scope
   Totals are computed over the same scoped (and, when given, searched) records
   as the list. Archived records are counted only under `archived`, never in
   `all` or the status totals.
   ──────────────────────────────────────────────────────────────────────────── */
router.get("/summary", async (req, res) => {
  try {
    const parsed = parseListQuery({ q: req.query.q });
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    const base = await scopedFilter(req, parsed.q);
    const count = (extra) => Report.countDocuments({ $and: [base, extra] });
    const [all, pending, approved, rejected, withdrawn, archived] = await Promise.all([
      count(statusClause("all")),
      ...["pending", "approved", "rejected", "withdrawn"].map((s) => count(statusClause(s))),
      count(statusClause("archived")),
    ]);
    res.json({ all, pending, approved, rejected, withdrawn, archived });
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports/export?status=&q= : CSV of the current list (FSR-REP-011)
   Administrators and Super Admins export within their scope. Staff need the
   explicit "reportExport" permission (given by a Super Admin) and then export
   only their own reports. Uses the same filters as the list, so the rows match
   what is on screen. Every export is audit-logged before anything is sent.
   ──────────────────────────────────────────────────────────────────────────── */
const EXPORT_HEADER = [
  "Report ID", "Client", "Line Number", "Invoice Number", "PO Number", "Waybill Number",
  "Filed By", "Submitted At", "Last Updated", "Status", "Archived", "Report Details",
  "Rejection Reason", "Attachments", "Resubmission Of",
];

router.get("/export", async (req, res) => {
  try {
    if (!isElevated(req) && !req.userPermissions.includes(REPORT_EXPORT_PERMISSION)) {
      return res.status(403).json({ message: "You do not have permission to export reports." });
    }
    const parsed = parseListQuery(req.query);
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    const filter = { $and: [await scopedFilter(req, parsed.q), statusClause(parsed.status)] };
    const reports = await populateReport(Report.find(filter).sort({ createdAt: -1 }));

    const rows = reports.map((doc) => {
      const r = present(doc, req);
      return [
        r._id, r.client?.companyName, r.lineNumber, r.invoiceNumber, r.poNumber, r.waybillNumber,
        r.user ? `${r.user.firstName} ${r.user.surname}` : "",
        r.createdAt?.toISOString(), r.updatedAt?.toISOString(), r.status, r.archived ? "yes" : "no",
        r.reportDetails, r.status === "rejected" ? r.rejectionReason : "",
        r.attachments.map((a) => a.name).join("; "), r.resubmissionOf ?? "",
      ];
    });

    await audit("report.export", req, "export", { status: parsed.status, q: parsed.q, rows: rows.length });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="zutrad_reports_${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(toCsv(EXPORT_HEADER, rows));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports/integrity : consistency check (NFSR-REP-004), Super Admin only
   Lists missing or orphaned attachment files and records that disagree with
   themselves. Read-only. The same check runs from the command line:
   npm run check:reports
   ──────────────────────────────────────────────────────────────────────────── */
router.get("/integrity", requireSuperAdmin, async (req, res) => {
  try {
    res.json(await checkReportIntegrity({ Report, Client, uploadDir: UPLOAD_DIR }));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports/audit?entityId=&action=&limit= : audit trail (NFSR-REP-009)
   Super Admin only. This is the only way to read the history of a report that
   has been permanently deleted. Records are append-only.
   ──────────────────────────────────────────────────────────────────────────── */
const auditEntry = (a) => ({
  id: a._id, action: a.action, entityId: a.entityId, createdAt: a.createdAt,
  actor: a.actor ? { id: a.actor._id, firstName: a.actor.firstName, surname: a.actor.surname } : null, // null = the system
  details: a.details ?? {},
});

router.get("/audit", requireSuperAdmin, async (req, res) => {
  try {
    const { entityId, action, limit } = req.query;
    for (const [name, value] of Object.entries({ entityId, action, limit })) {
      if (value !== undefined && typeof value !== "string") return res.status(400).json({ message: `${name} must be text.` });
    }
    if (entityId !== undefined && !isObjectId(entityId)) return res.status(400).json({ message: "Invalid report id." });
    if (action !== undefined && !/^[a-z_.]{1,60}$/.test(action)) return res.status(400).json({ message: "Invalid action." });
    const size = limit === undefined ? 100 : Number(limit);
    if (!Number.isInteger(size) || size < 1 || size > 500) return res.status(400).json({ message: "Limit must be between 1 and 500." });

    const filter = {};
    if (entityId) filter.entityId = entityId;
    if (action) filter.action = action;
    const rows = await AuditLog.find(filter).sort({ createdAt: -1, _id: -1 }).limit(size).populate("actor", "firstName surname");
    res.json(rows.map(auditEntry));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   POST /reports : submit a report (FSR-REP-002, -003, -004)
   Permission is checked BEFORE the upload is read, so an unauthorised caller
   never gets a file written to disk.
   ──────────────────────────────────────────────────────────────────────────── */
router.post("/", requireReportSubmission, precheckRequestSize, handleUpload, async (req, res) => {
  const files = req.files || [];
  const quarantined = files.map((f) => f.path);
  const finalPaths = [];

  const reject = async (status, message, errors, extra = {}) => {
    await removeFiles([...quarantined, ...finalPaths]);
    return res.status(status).json(errors ? { message, errors, ...extra } : { message, ...extra });
  };

  try {
    // 1. Text fields
    const { values, errors } = validateReportInput(req.body);
    let clientRef = null;
    if (!errors.client) {
      try { clientRef = await resolveClientReference(values.clientRaw); }
      catch (e) { errors.client = e.message; }
    }
    if (Object.keys(errors).length) {
      return reject(400, Object.values(errors).join(" "), errors);
    }

    // 1b. Duplicate Invoice / PO / Waybill for this client: warn, don't block
    if (!isConfirmed(req.body?.confirmDuplicates)) {
      const duplicates = await findDuplicates(req, { client: clientRef, values });
      if (duplicates.length) return reject(409, duplicateResponse(duplicates).message, null, duplicateResponse(duplicates));
    }

    // 2. Attachment limits
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    if (totalBytes > MAX_TOTAL_BYTES) {
      return reject(413, "Attachments are larger than the 250 MB total limit.");
    }

    // 3. Real file type (from content) must be an allowed format
    const verified = [];
    for (const file of files) {
      const result = await verifyFileContent(file.path, file.originalname);
      if (!result.ok) return reject(400, result.reason);
      verified.push(result);
    }

    // 4. Malware scan. Fails closed: if the scanner can't confirm a file is
    //    clean, the whole submission is refused and nothing is stored.
    const scannedAt = new Date();
    for (const file of files) {
      let verdict;
      try { verdict = await scanFile(file.path); }
      catch (e) {
        if (e instanceof ScannerUnavailableError) {
          console.error("[reports] malware scan unavailable:", e.message);
          return reject(503, "Attachments could not be verified as safe right now. Please try again later.");
        }
        throw e;
      }
      if (verdict.status !== "clean") {
        return reject(422, `"${file.originalname}" was rejected because it contains unsafe content.`);
      }
    }

    // 5. Move verified files out of quarantine
    const attachments = [];
    for (let i = 0; i < files.length; i++) {
      const storedName = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${verified[i].ext}`;
      const dest = path.join(UPLOAD_DIR, storedName);
      await fs.promises.rename(files[i].path, dest);
      finalPaths.push(dest);
      attachments.push({
        name: sanitizeFileName(files[i].originalname),
        storedName,
        mimetype: verified[i].mime,
        size: files[i].size,
        scanStatus: "clean",
        scannedAt,
      });
    }

    // 6. Save. status/version/archived take their schema defaults (Pending, 1, false);
    //    createdAt/updatedAt are set by the timestamps option.
    const report = await Report.create({
      reportDetails: values.reportDetails,
      lineNumber: values.lineNumber,
      invoiceNumber: values.invoiceNumber,
      poNumber: values.poNumber,
      waybillNumber: values.waybillNumber,
      retentionClass: classifyReport(values),
      imagePaths: attachments.map((a) => a.storedName),
      attachments,
      client: clientRef,
      user: req.userId,
    });
    const populated = await populateReport(Report.findById(report._id));
    audit("report.submit", req, report._id, { attachments: attachments.length }).catch((e) => console.error("[reports audit]", e));
    await notifySubmitted(populated); // after commit: one notification per eligible reviewer
    res.status(201).json(present(populated, req));
  } catch (err) {
    // Storage or database trouble: nothing was saved, the files already moved are
    // removed by reject(), and the user is told so in plain words (NFSR-REP-006).
    console.error("[reports POST /]", err);
    const failure = describeFailure(err);
    await reject(failure.status, failure.message);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   PATCH /reports/:id : correct a Pending report (submitter only)
   Bumps `version` and invalidates earlier review entries, so a review of the
   old text can never be read as a review of the corrected report.
   ──────────────────────────────────────────────────────────────────────────── */
router.patch("/:id", requireReportSubmission, async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid report id." });

    const report = await Report.findOne({ _id: req.params.id, user: req.userId });
    if (!report) return res.status(404).json({ message: "Report not found." });
    if (report.archived || report.status !== "pending") {
      return res.status(409).json({ message: "Only active Pending reports can be edited." });
    }

    const { values, errors } = validateReportInput(req.body, { partial: true });
    const set = { ...values };
    delete set.clientRaw;
    if (values.clientRaw !== undefined && !errors.client) {
      try { set.client = await resolveClientReference(values.clientRaw); }
      catch (e) { errors.client = e.message; }
    }
    if (Object.keys(errors).length) {
      return res.status(400).json({ message: Object.values(errors).join(" "), errors });
    }
    if (!Object.keys(set).length) return res.status(400).json({ message: "Nothing to update." });

    // Duplicate Invoice / PO / Waybill warning (FSR-REP-013): only for values
    // that actually changed (or all of them if the client changed).
    if (!isConfirmed(req.body?.confirmDuplicates)) {
      const client = set.client ?? report.client;
      const clientChanged = set.client && String(set.client) !== String(report.client);
      const changed = {};
      for (const [field] of DUPLICATE_FIELDS) {
        if (field in set && (clientChanged || set[field] !== report[field])) changed[field] = set[field];
      }
      const duplicates = await findDuplicates(req, { client, values: changed, excludeIds: [report._id] });
      if (duplicates.length) return res.status(409).json(duplicateResponse(duplicates));
    }
    // Adding an invoice / PO / waybill number can only raise retention, never lower it.
    if (classifyReport({ ...report.toObject(), ...set }) === "tax_accounting") set.retentionClass = "tax_accounting";

    const updated = await Report.findOneAndUpdate(
      { _id: report._id, user: req.userId, status: "pending", archived: { $ne: true }, version: versionFilter(report.version) },
      {
        // The values being replaced are kept (FSR-REP-012), never overwritten.
        $push: {
          revisions: {
            version: report.version, reportDetails: report.reportDetails, lineNumber: report.lineNumber,
            invoiceNumber: report.invoiceNumber, poNumber: report.poNumber, waybillNumber: report.waybillNumber,
            client: report.client, changedAt: new Date(), changedBy: req.userId,
          },
        },
        $set: {
          ...set,
          version: report.version + 1,
          // `$[]` fails if the array is absent, so only touch it when it has entries
          ...(report.reviews.length ? { "reviews.$[].invalidated": true } : {}),
        },
      },
      { new: true }
    );
    if (!updated) return res.status(409).json({ message: "The report changed while you were editing. Reload and try again." });
    await audit("report.correct", req, updated._id, {
      fromVersion: report.version, toVersion: updated.version, fields: Object.keys(set),
    });
    res.json(present(await populateReport(Report.findById(updated._id)), req));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   PATCH /reports/:id/withdraw : submitter withdraws their own Pending report
   ──────────────────────────────────────────────────────────────────────────── */
router.patch("/:id/withdraw", requireReportSubmission, async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid report id." });
    let reason = "";
    if (req.body?.reason !== undefined && req.body.reason !== "") {
      const checked = validateReason(req.body.reason, "The withdrawal reason");
      if (checked.error) return res.status(400).json({ message: checked.error });
      reason = checked.value;
    }
    const now = new Date();
    // Withdrawal is a status change, not a deletion: every earlier value stays.
    const updated = await Report.findOneAndUpdate(
      { _id: req.params.id, user: req.userId, status: "pending", archived: { $ne: true } },
      { $set: { status: "withdrawn", closedAt: now, withdrawal: { at: now, by: req.userId, reason } } },
      { new: true }
    );
    if (!updated) {
      const exists = await Report.exists({ _id: req.params.id, user: req.userId });
      return exists
        ? res.status(409).json({ message: "Only active Pending reports can be withdrawn." })
        : res.status(404).json({ message: "Report not found." });
    }
    await audit("report.withdraw", req, updated._id, { reason, version: updated.version });
    const populated = await populateReport(Report.findById(updated._id));
    await notifyWithdrawn(populated);
    res.json(present(populated, req));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   POST /reports/:id/resubmit : resubmit a Rejected report as a NEW linked report
   (FSR-REP-012) The rejected original is never modified. The new report carries
   the original's values (overridable in the body), copies of its clean
   attachments, and `resubmissionOf` pointing back at the rejection.
   ──────────────────────────────────────────────────────────────────────────── */
router.post("/:id/resubmit", requireReportSubmission, async (req, res) => {
  const copied = [];
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid report id." });
    const original = await Report.findOne({ _id: req.params.id, user: req.userId });
    if (!original) return res.status(404).json({ message: "Report not found." });
    if (original.status !== "rejected") {
      return res.status(409).json({ message: "Only Rejected reports can be resubmitted." });
    }
    if (await Report.exists({ resubmissionOf: original._id })) {
      return res.status(409).json({ message: "This report has already been resubmitted." });
    }

    const body = req.body ?? {};
    const merged = {
      reportDetails: original.reportDetails,
      clientId: String(original.client),
      lineNumber: original.lineNumber, invoiceNumber: original.invoiceNumber,
      poNumber: original.poNumber, waybillNumber: original.waybillNumber,
    };
    for (const key of ["reportDetails", "lineNumber", "invoiceNumber", "poNumber", "waybillNumber"]) {
      if (key in body) merged[key] = body[key];
    }
    if ("clientId" in body || "client" in body) merged.clientId = body.clientId ?? body.client;

    const { values, errors } = validateReportInput(merged);
    let clientRef = null;
    if (!errors.client) {
      try { clientRef = await resolveClientReference(values.clientRaw); }
      catch (e) { errors.client = e.message; }
    }
    if (Object.keys(errors).length) return res.status(400).json({ message: Object.values(errors).join(" "), errors });

    // The original naturally shares its numbers with the resubmission, so it is excluded.
    if (!isConfirmed(body.confirmDuplicates)) {
      const duplicates = await findDuplicates(req, { client: clientRef, values, excludeIds: [original._id] });
      if (duplicates.length) return res.status(409).json(duplicateResponse(duplicates));
    }

    // Copy (not share) the clean attachments, so the two reports never depend on one file.
    const attachments = [];
    for (const a of original.attachments.filter((x) => x.scanStatus === "clean")) {
      const src = path.join(UPLOAD_DIR, path.basename(a.storedName));
      if (!fs.existsSync(src)) continue;
      const storedName = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${path.extname(a.storedName)}`;
      const dest = path.join(UPLOAD_DIR, storedName);
      await fs.promises.copyFile(src, dest);
      copied.push(dest);
      attachments.push({ name: a.name, storedName, mimetype: a.mimetype, size: a.size, scanStatus: "clean", scannedAt: a.scannedAt });
    }

    const report = await Report.create({
      reportDetails: values.reportDetails,
      lineNumber: values.lineNumber, invoiceNumber: values.invoiceNumber,
      poNumber: values.poNumber, waybillNumber: values.waybillNumber,
      retentionClass: classifyReport(values),
      imagePaths: attachments.map((a) => a.storedName), attachments,
      client: clientRef, user: req.userId, resubmissionOf: original._id,
    });
    await audit("report.resubmit", req, report._id, { originalId: String(original._id) });
    const populated = await populateReport(Report.findById(report._id));
    await notifySubmitted(populated);
    res.status(201).json(present(populated, req));
  } catch (err) {
    await removeFiles(copied);
    if (err?.code === 11000) return res.status(409).json({ message: "This report has already been resubmitted." });
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   REVIEW (FSR-REP-005, FSR-REP-006)
   ──────────────────────────────────────────────────────────────────────────── */

// Shared by approve/reject. Both are Super Admin only (enforced on the route).
// Checks run in this order so the caller gets the most useful error; the final
// write is atomic, so two simultaneous reviews cannot both succeed.
const review = async (req, res, decision) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid report id." });

    // FSR-REP-006: a rejection needs a reason.
    let reason = "";
    if (decision === "rejected") {
      const checked = validateReason(req.body?.reason, "A rejection reason");
      if (checked.error) return res.status(400).json({ message: checked.error });
      reason = checked.value;
    }

    const report = await Report.findById(req.params.id).select("user status archived version");
    if (!report) return res.status(404).json({ message: "Report not found." });

    if (isOwnReport(report, req)) {
      return res.status(403).json({ message: "You cannot review a report you submitted." });
    }
    if (report.archived || report.status !== "pending") {
      return res.status(409).json({ message: `Only Pending reports can be ${decision}.` });
    }
    // A report is reviewed only at its latest version (FSR-REP-012): the reviewer
    // must say which version they read, and it must still be the current one.
    const expected = Number(req.body?.version);
    if (!Number.isInteger(expected)) {
      return res.status(400).json({ message: "The report version being reviewed is required." });
    }
    if (expected !== report.version) {
      return res.status(409).json({ message: "The report was corrected after you opened it. Reload and review the latest version." });
    }

    const now = new Date();
    const updated = await Report.findOneAndUpdate(
      {
        _id: report._id,
        status: "pending",
        archived: { $ne: true },
        version: versionFilter(report.version),
        user: { $ne: req.userId },
      },
      {
        $set: { status: decision, closedAt: now, ...(decision === "rejected" ? { rejectionReason: reason } : {}) },
        $push: {
          reviews: {
            version: report.version,
            decision,
            reviewer: req.userId,
            reviewedAt: now,
            reason,
            invalidated: false,
          },
        },
      },
      { new: true }
    );
    if (!updated) {
      return res.status(409).json({ message: "This report has already been reviewed or was changed." });
    }
    const populated = await populateReport(Report.findById(updated._id));

    // After commit: audit + notify the submitter (FSR-REP-006, FSR-REP-014).
    // Neither can undo the decision.
    audit(decision === "rejected" ? "report.reject" : "report.approve", req, updated._id, { reason, version: updated.version })
      .catch((e) => console.error("[reports audit]", e));
    await notifyReviewed(populated, decision === "rejected" ? "rejected" : "approved", reason);
    res.json(present(populated, req));
  } catch (err) {
    sendFailure(res, err);
  }
};

// Approval: Super Admin only (Administrators are refused), not the submitter,
// Pending only, and only with explicit confirmation.
router.patch("/:id/approve", requireSuperAdmin, (req, res) => {
  if (req.body?.confirmed !== true) {
    return res.status(400).json({ message: "Approval must be confirmed." });
  }
  return review(req, res, "approved");
});

// Rejection (FSR-REP-006): Super Admin only, distinct from the submitter,
// Pending only, with a mandatory reason. The submitter is notified after commit.
router.patch("/:id/reject", requireSuperAdmin, (req, res) => review(req, res, "rejected"));

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports/:id : report details (FSR-REP-009)
   Same scope as the list, so a report outside the caller's scope is
   indistinguishable from one that does not exist.
   ──────────────────────────────────────────────────────────────────────────── */
router.get("/:id", async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid report id." });
    const report = await populateReport(Report.findOne({ _id: req.params.id, ...scopeFilter(req) }));
    if (!report) return res.status(404).json({ message: "Report not found." });
    res.json(present(report, req));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports/:id/history : who did what to this report (NFSR-REP-009)
   Same scope as the report itself, so staff see the history of their own
   reports (initiator, reviewer, corrections, withdrawal) and nobody sees another
   person's. Read-only: audit records cannot be edited.
   ──────────────────────────────────────────────────────────────────────────── */
router.get("/:id/history", async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid report id." });
    const visible = await Report.exists({ _id: req.params.id, ...scopeFilter(req) });
    if (!visible) return res.status(404).json({ message: "Report not found." });
    const rows = await AuditLog.find({ entityId: req.params.id }).sort({ createdAt: 1, _id: 1 }).populate("actor", "firstName surname");
    res.json(rows.map(auditEntry));
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   GET /reports/:id/files/:storedName : download one verified attachment
   (FSR-REP-009) Needs the Report access permission (router-wide) and the report
   must be in the caller's scope. Only "clean" files can be fetched; pending-scan,
   infected and unverified files return 404. Every download is audit-logged
   BEFORE the file is sent; if the log cannot be written, nothing is sent.
   ──────────────────────────────────────────────────────────────────────────── */
router.get("/:id/files/:storedName", async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid report id." });
    const storedName = path.basename(req.params.storedName);
    const report = await Report.findOne({
      _id: req.params.id,
      ...scopeFilter(req),
      attachments: { $elemMatch: { storedName, scanStatus: "clean" } },
    });
    if (!report) return res.status(404).json({ message: "File not found." });

    const meta = report.attachments.find((a) => a.storedName === storedName && a.scanStatus === "clean");
    const filePath = path.join(UPLOAD_DIR, path.basename(meta.storedName));
    if (!fs.existsSync(filePath)) return res.status(404).json({ message: "File is missing on the server." });

    await audit("report.attachment.download", req, report._id, {
      fileName: meta.name, storedName: meta.storedName, reportArchived: !!report.archived,
    });

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type(meta.mimetype || "application/octet-stream");
    res.download(filePath, meta.name || storedName);
  } catch (err) {
    sendFailure(res, err);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   ARCHIVE AND EXCEPTIONAL DELETION (FSR-REP-010)
   Normal use never deletes: Approved / Rejected / Withdrawn reports are archived
   automatically after 90 days (jobs/archiveReports.js) or by a Super Admin here.
   Permanent deletion is a two-person, Super Admin only exception.
   ──────────────────────────────────────────────────────────────────────────── */

// Loads the report for a Super Admin action or answers 400/404.
const loadForAdminAction = async (req, res) => {
  if (!isObjectId(req.params.id)) { res.status(400).json({ message: "Invalid report id." }); return null; }
  const report = await Report.findById(req.params.id);
  if (!report) { res.status(404).json({ message: "Report not found." }); return null; }
  return report;
};

const respond = async (req, res, id, status = 200) =>
  res.status(status).json(present(await populateReport(Report.findById(id)), req));

// Manual archive. Pending reports are still live work, so they cannot be archived.
router.patch("/:id/archive", requireSuperAdmin, async (req, res) => {
  try {
    const report = await loadForAdminAction(req, res);
    if (!report) return;
    if (report.archived) return res.status(409).json({ message: "The report is already archived." });
    if (!TERMINAL_STATUSES.includes(report.status)) {
      return res.status(409).json({ message: "Only Approved, Rejected or Withdrawn reports can be archived." });
    }
    const updated = await Report.findOneAndUpdate(
      { _id: report._id, status: { $in: TERMINAL_STATUSES }, archived: { $ne: true } },
      { $set: { archived: true, archivedAt: new Date(), archivedBy: req.userId } },
      { new: true }
    );
    if (!updated) return res.status(409).json({ message: "The report changed. Reload and try again." });
    await audit("report.archive", req, updated._id, { automatic: false });
    await respond(req, res, updated._id);
  } catch (err) {
    sendFailure(res, err);
  }
});

// Legal hold: while active, permanent deletion is refused.
router.patch("/:id/legal-hold", requireSuperAdmin, async (req, res) => {
  try {
    if (typeof req.body?.active !== "boolean") return res.status(400).json({ message: "`active` must be true or false." });
    const report = await loadForAdminAction(req, res);
    if (!report) return;
    let reason = "";
    if (req.body.active) {
      const checked = validateReason(req.body.reason, "A legal-hold reason");
      if (checked.error) return res.status(400).json({ message: checked.error });
      reason = checked.value;
    }
    report.legalHold = req.body.active
      ? { active: true, reason, setBy: req.userId, setAt: new Date() }
      : { active: false, reason: "", setBy: null, setAt: null };
    await report.save();
    await audit(req.body.active ? "report.legalhold.set" : "report.legalhold.release", req, report._id, { reason });
    await respond(req, res, report._id);
  } catch (err) {
    sendFailure(res, err);
  }
});

// Tax/accounting evidence is retained longer than operational reports.
router.patch("/:id/retention-class", requireSuperAdmin, async (req, res) => {
  try {
    const value = req.body?.retentionClass;
    if (!["operational", "tax_accounting"].includes(value)) {
      return res.status(400).json({ message: "retentionClass must be operational or tax_accounting." });
    }
    const report = await loadForAdminAction(req, res);
    if (!report) return;
    if (report.deletion?.status === "requested") {
      return res.status(409).json({ message: "Cancel the pending deletion request before changing the retention class." });
    }
    const previous = report.retentionClass;
    report.retentionClass = value;
    await report.save();
    await audit("report.retention.class", req, report._id, { from: previous, to: value });
    await respond(req, res, report._id);
  } catch (err) {
    sendFailure(res, err);
  }
});

// Step 1: a Super Admin requests permanent deletion. Refused unless the report is
// archived, past its retention period, not on hold and not live.
router.post("/:id/deletion-request", requireSuperAdmin, async (req, res) => {
  try {
    const checked = validateReason(req.body?.reason, "A deletion reason");
    if (checked.error) return res.status(400).json({ message: checked.error });
    const report = await loadForAdminAction(req, res);
    if (!report) return;
    if (report.deletion?.status === "requested") {
      return res.status(409).json({ message: "A deletion request is already waiting for approval." });
    }
    const blockers = deletionBlockers(report);
    if (blockers.length) return res.status(409).json({ message: blockers.join(" "), blockers });

    const updated = await Report.findOneAndUpdate(
      { _id: report._id, archived: true, status: { $in: TERMINAL_STATUSES }, "legalHold.active": { $ne: true }, "deletion.status": { $ne: "requested" } },
      { $set: { deletion: { status: "requested", requestedBy: req.userId, requestedAt: new Date(), reason: checked.value } } },
      { new: true }
    );
    if (!updated) return res.status(409).json({ message: "The report changed. Reload and try again." });
    await audit("report.delete.request", req, updated._id, { reason: checked.value });
    await respond(req, res, updated._id, 201);
  } catch (err) {
    sendFailure(res, err);
  }
});

// Step 2: a DIFFERENT Super Admin approves. All checks run again (a hold may have
// been placed meanwhile). Approval removes the report and its files; the audit
// history is kept.
router.post("/:id/deletion-approve", requireSuperAdmin, async (req, res) => {
  try {
    const report = await loadForAdminAction(req, res);
    if (!report) return;
    if (report.deletion?.status !== "requested") {
      return res.status(409).json({ message: "No deletion request is waiting for approval." });
    }
    if (String(report.deletion.requestedBy) === String(req.userId)) {
      return res.status(403).json({ message: "A different Super Admin must approve the deletion." });
    }
    const blockers = deletionBlockers(report);
    if (blockers.length) return res.status(409).json({ message: blockers.join(" "), blockers });

    // Claim the request atomically so two approvals cannot both delete.
    const claimed = await Report.findOneAndUpdate(
      {
        _id: report._id, archived: true, "legalHold.active": { $ne: true },
        "deletion.status": "requested", "deletion.requestedBy": { $ne: req.userId },
      },
      { $set: { "deletion.status": "none" } },
      { new: false }
    );
    if (!claimed) return res.status(409).json({ message: "The report changed. Reload and try again." });

    const files = (claimed.attachments || []).map((a) => ({ name: a.name, storedName: a.storedName }));
    try {
      // Audit first: if this fails the report is put back and nothing is lost.
      await audit("report.delete.approve", req, claimed._id, {
        requestedBy: claimed.deletion.requestedBy, requestReason: claimed.deletion.reason,
        retentionClass: claimed.retentionClass, client: claimed.client, submitter: claimed.user, files,
      });
      await Report.deleteOne({ _id: claimed._id });
    } catch (err) {
      await Report.updateOne({ _id: claimed._id }, { $set: { deletion: claimed.deletion } });
      throw err;
    }
    const notRemoved = await removeFiles(files.map((f) => path.join(UPLOAD_DIR, path.basename(f.storedName))));
    if (notRemoved.length) {
      // The record is gone but some files are still on disk: say so, and keep a
      // record of exactly which ones need manual clean-up (NFSR-REP-004).
      await audit("report.delete.files_failed", req, claimed._id, { files: notRemoved })
        .catch((e) => console.error("[reports audit]", e));
      return res.status(200).json({
        partial: true,
        filesNotRemoved: notRemoved.map((f) => f.file),
        message: `The report was permanently deleted, but ${notRemoved.length} of its ${files.length} file(s) could not be removed and need manual clean-up. The audit history is kept.`,
      });
    }
    res.json({ message: "Report and its files were permanently deleted. The audit history is kept." });
  } catch (err) {
    sendFailure(res, err);
  }
});

router.post("/:id/deletion-cancel", requireSuperAdmin, async (req, res) => {
  try {
    const report = await loadForAdminAction(req, res);
    if (!report) return;
    if (report.deletion?.status !== "requested") return res.status(409).json({ message: "No deletion request to cancel." });
    report.deletion = { status: "none", requestedBy: null, requestedAt: null, reason: "" };
    await report.save();
    await audit("report.delete.cancel", req, report._id);
    await respond(req, res, report._id);
  } catch (err) {
    sendFailure(res, err);
  }
});

export default router;

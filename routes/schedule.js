import express from "express";
import mongoose from "mongoose";
import Schedule, { TITLE_MIN, TITLE_MAX, TEXT_MAX, REASON_MIN, TERMINAL_STATUSES } from "../models/Schedule.js";
import ScheduleCorrection from "../models/ScheduleCorrection.js";
import ScheduleHistory from "../models/ScheduleHistory.js";
import ScheduleAudit from "../models/ScheduleAudit.js";
import ScheduleCancellation from "../models/ScheduleCancellation.js";
import Notification from "../models/Notification.js";
import User from "../models/User.js";
import { verifyToken } from "../middleware/auth.js";
import { isObjectIdString } from "../utils/normalize.js";
import { archiveOldSchedules } from "../jobs/archiveSchedules.js";
import ScheduleSettings, { ARCHIVE_DAYS_MIN, ARCHIVE_DAYS_MAX } from "../models/ScheduleSettings.js";
import { getArchiveDays, archiveCutoff, activeFilter, archivedFilter } from "../utils/scheduleSettings.js";
import { notify, notifyMany, nameOf, ELIGIBLE } from "../utils/notify.js";
import { businessTodayKey, parseDateKey, endOfBusinessDay, BUSINESS_TIMEZONE } from "../utils/businessTime.js";
import { getCalendar, dayStatus, validateCalendarInput, saveCalendar } from "../utils/businessCalendar.js";
import ScheduleExportLog from "../models/ScheduleExportLog.js";
import { effectiveDeadlineHistory, computeTimeliness, timelinessOf } from "../utils/scheduleRules.js";
import { buildHistory } from "../utils/scheduleHistory.js";
import {
  checkTitle, readOptionalText, checkDue, checkReason, normTitle, dueKeyOf, versionOf,
  isPlainObject, forbiddenCorrectionFields,
} from "../utils/scheduleValidation.js";
import { Abort, runAtomic } from "../utils/atomic.js";
import { recordAudit } from "../utils/audit.js";
import { enqueue, deliver } from "../utils/outbox.js";
import { hydratePeople } from "../utils/schedulePeople.js";
import { faultInjectionEnabled, armFault, currentFault } from "../utils/faultInjection.js";

const router = express.Router();
const PAGE_SIZES = [10, 25, 50, 100];
const noonUtc = (key) => new Date(`${key}T12:00:00.000Z`);

// ── who is calling ───────────────────────────────────────────────────────────
// Every route needs a valid login. The caller is re-read from the database so a
// person who was deactivated (or never approved) loses access straight away,
// whatever their old token says. Role checks use this fresh role.
const loadActor = async (req, res, next) => {
  try {
    const user = await User.findById(req.userId).select("role isApproved isActive email firstName surname permissions scheduleScope");
    if (!user || !user.isApproved || user.isActive === false) {
      return res.status(403).json({ message: "Access denied." });
    }
    req.actor = {
      id: String(user._id), role: user.role, email: user.email, name: nameOf(user),
      permissions: Array.isArray(user.permissions) ? user.permissions : [],
      scope: (user.scheduleScope ?? []).map(String),
    };
    next();
  } catch (err) {
    console.error("[schedules loadActor]", err);
    res.status(500).json({ message: "Server error." });
  }
};

const isAdminRole = (a) => a.role === "administrator" || a.role === "superadmin";
const adminOnly = (req, res, next) =>
  isAdminRole(req.actor) ? next() : res.status(403).json({ message: "Admin access required." });
const superAdminOnly = (req, res, next) =>
  req.actor.role === "superadmin" ? next() : res.status(403).json({ message: "Super admin access required." });

// FSR-SCH-024 / 025: explicit, separately granted permissions. A Super Admin has
// both by default; everyone else (Admins and staff included) needs the grant.
// Read fresh from the database on every request, never from the old token.
export const PERM_IMPORT = "schedule:import";
export const PERM_EXPORT = "schedule:export";
const canImport = (a) => a.role === "superadmin" || a.permissions.includes(PERM_IMPORT);
// Admins can always export; staff only with the explicit permission.
const canExport = (a) => isAdminRole(a) || a.permissions.includes(PERM_EXPORT);
const importerOnly = (req, res, next) =>
  canImport(req.actor) ? next() : res.status(403).json({ message: "You do not have permission to import tasks." });

router.use(verifyToken, loadActor);

// ── shared pieces ────────────────────────────────────────────────────────────
// ELIGIBLE (approved AND not deactivated, FSR-SCH-003) comes from utils/notify.js.

const populateSchedule = (query) =>
  query
    .populate("assignedTo", "firstName surname isActive")
    .populate("createdBy", "firstName surname")
    .populate("completedBy", "firstName surname")
    .populate("submission.by", "firstName surname")
    .populate("cancelledBy", "firstName surname")
    .populate("cancellationRequestedBy", "firstName surname")
    .populate("replacesSchedule", "title status")
    .populate("deadlineHistory.setBy", "firstName surname");

// FSR-SCH-006 / 007: add the DERIVED flags. None of these is stored.
//   overdue  - Pending and past the deadline (end of the due day, business tz)
//   dueToday - Pending and due on the current business date
const toClient = (doc, now = new Date()) => {
  const o = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const key = dueKeyOf(o.dueDate);
  const deadline = o.deadlineAt ?? endOfBusinessDay(key); // older rows have no deadlineAt
  const pending = o.status === "pending";
  o.deadlineAt = deadline;
  o.overdue = pending && now.getTime() > new Date(deadline).getTime();
  o.dueToday = pending && key === businessTodayKey(now);
  o.awaitingApproval = pending && !!o.awaitingApproval;
  o.version = versionOf(o); // send this back as baseVersion when proposing a correction

  // FSR-SCH-013: original and revised deadlines, and timeliness judged from the
  // accepted submission time (never the approval time). Submission, approval and
  // days late are separate fields so the UI can show them separately.
  const history = effectiveDeadlineHistory(o);
  o.deadlineHistory = history;
  o.originalDeadlineAt = history[0].deadlineAt;
  o.originalDueDate = history[0].dueDate;
  o.deadlineRevised = history.length > 1;
  o.timeliness = timelinessOf(o);
  // FSR-SCH-028: the person is deactivated but the task is still Pending, so an
  // Admin needs to reassign or cancel it.
  o.assigneeInactive = pending && o.assignedTo?.isActive === false;
  return o;
};

const loadOne = async (id) => {
  const doc = await populateSchedule(Schedule.findById(id));
  return doc ? toClient(doc) : null;
};

// Field validators (checkTitle, readOptionalText, checkDue, checkReason) live in
// utils/scheduleValidation.js so they can be tested without a database.
const checkAssignee = async (v, session = null) => {
  if (!isObjectIdString(v)) return { error: "Choose a valid person to assign this to." };
  const u = await User.findOne({ _id: v, ...ELIGIBLE }).select("_id").session(session);
  return u ? { value: String(u._id) } : { error: "The person you picked could not be found, is not approved, or has been deactivated." };
};

// ── warnings that need an explicit "yes" (FSR-SCH-005, FSR-SCH-031) ───────────
// Nothing here blocks for good: the server answers 409 { needsConfirmation,
// warnings } and the request only goes through when it is sent again with the
// matching confirm flag. The due date is NEVER moved automatically.
const findDuplicates = async ({ title, assignedTo, dueKey, excludeId = null, session = null }) => {
  const rows = await Schedule.find({
    status: "pending", assignedTo,
    dueDate: { $gte: new Date(`${dueKey}T00:00:00.000Z`), $lte: new Date(`${dueKey}T23:59:59.999Z`) },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).select("title").session(session);
  const key = normTitle(title);
  return rows.filter((r) => normTitle(r.title) === key);
};

const collectWarnings = async ({ title, assignedTo, dueKey, excludeId, checkDuplicate, checkDay, confirmDuplicate, confirmNonWorkingDay }) => {
  const out = [];
  if (checkDuplicate && !confirmDuplicate) {
    const dups = await findDuplicates({ title, assignedTo, dueKey, excludeId });
    if (dups.length) {
      out.push({ type: "duplicate", message: `A Pending task named "${title}" for this person on ${dueKey} already exists. Continue anyway?` });
    }
  }
  if (checkDay && !confirmNonWorkingDay) {
    const st = dayStatus(dueKey);
    if (!st.working) out.push({ type: "nonWorkingDay", message: `${dueKey} is ${st.reason}. The date will not be moved automatically. Keep this due date?` });
  }
  return out;
};

const needConfirm = (res, warnings) =>
  res.status(409).json({ needsConfirmation: true, warnings, message: warnings.map((w) => w.message).join(" ") });

// ── reviewers + notifications ────────────────────────────────────────────────
// Only Super Admins review completions and corrections.
const canReviewCompletion = (actor) => actor.role === "superadmin";

// FSR-SCH-011: who may review a completion. Only a Super Admin, and never the
// task's assignee (or the person who made the submission). Every other active
// Super Admin is eligible, so a designated backup Super Admin can review when
// the usual reviewer is the assignee or is away, under exactly the same rule.
const reviewBarredFor = (task, actorId) =>
  String(task.assignedTo?._id ?? task.assignedTo) === String(actorId) ||
  (task.submission?.by && String(task.submission.by?._id ?? task.submission.by) === String(actorId));

// Eligible reviewers for a completion: every active Super Admin except the
// assignee and the person who submitted it.
const reviewerIds = async (...excludeIds) => {
  const barred = new Set(excludeIds.filter(Boolean).map(String));
  const supers = await User.find({ role: "superadmin", ...ELIGIBLE }).select("_id");
  return supers.map((u) => String(u._id)).filter((id) => !barred.has(id));
};

// ── atomic save (FSR-SCH-035, NFSR-SCH-001, NFSR-SCH-004) ─────────────────────
// utils/atomic.js commits the task update, its history / audit rows and its outbox
// messages together or not at all, inside a time budget. This wrapper turns a
// deliberate Abort into the HTTP answer it carries and returns undefined; any other
// error is thrown so the route's catch reports "nothing was saved".
const atomic = async (res, work, onAbort) => {
  try {
    return await runAtomic(work);
  } catch (err) {
    if (err instanceof Abort) {
      if (onAbort) await onAbort(err).catch((e) => console.error("[schedules onAbort]", e));
      res.status(err.status).json(err.body);
      return undefined;
    }
    throw err;
  }
};
const so = (session) => (session ? { session } : {});
// People who must hear about a saved change. Delivered after the commit; a delivery
// failure never undoes the save (utils/outbox.js).
const actorRef = (req) => ({ id: req.actor.id, name: req.actor.name });
// Raw restore used only by the no-transaction fallback, to put a task back exactly
// as it was (this has to bypass the terminal-record guard on purpose).
const rawRestore = (id, fields) => () => Schedule.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { $set: fields });

// notify() and nameOf() live in utils/notify.js; changes that are saved atomically use
// the outbox instead (utils/outbox.js). Messages are sent only after the change they
// report has been saved (FSR-SCH-026).

// ── GET /schedules/config ────────────────────────────────────────────────────
router.get("/config", async (req, res) => {
  try {
    res.json({
      timezone: BUSINESS_TIMEZONE, today: businessTodayKey(),
      titleMin: TITLE_MIN, titleMax: TITLE_MAX, textMax: TEXT_MAX, reasonMin: REASON_MIN,
      role: req.actor.role,
      canReview: canReviewCompletion(req.actor), // Super Admins only
      canImport: canImport(req.actor), canExport: canExport(req.actor),
      calendar: getCalendar(),
      canRequestCancellation: req.actor.role === "superadmin",
      archiveAfterDays: await getArchiveDays(),
      canConfigure: req.actor.role === "superadmin",
    });
  } catch (err) {
    console.error("[schedules GET /config]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── PATCH /schedules/settings  { archiveAfterDays } (FSR-SCH-022) ────────────
// Super Admins only. Days after a task is Completed or Cancelled before it moves
// to the archive view. Nothing is deleted; the archive keeps full history.
router.patch("/settings", superAdminOnly, async (req, res) => {
  try {
    const n = req.body?.archiveAfterDays;
    if (!Number.isInteger(n) || n < ARCHIVE_DAYS_MIN || n > ARCHIVE_DAYS_MAX) {
      return res.status(400).json({ message: `Enter a whole number of days from ${ARCHIVE_DAYS_MIN} to ${ARCHIVE_DAYS_MAX}.` });
    }
    await ScheduleSettings.findOneAndUpdate(
      { key: "schedule" }, { $set: { archiveAfterDays: n, updatedBy: req.actor.id } }, { upsert: true, new: true }
    );
    await archiveOldSchedules().catch((err) => console.error("[schedules settings archive]", err));
    res.json({ archiveAfterDays: n });
  } catch (err) {
    console.error("[schedules PATCH /settings]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/assignees -people a task can be assigned to ───────────────
// Admins and Super Admins: everyone eligible. An importer who is not an admin:
// only the eligible people inside their own import scope (FSR-SCH-025).
router.get("/assignees", async (req, res) => {
  try {
    let filter = ELIGIBLE;
    if (!isAdminRole(req.actor)) {
      if (!canImport(req.actor)) return res.status(403).json({ message: "Access denied." });
      filter = { ...ELIGIBLE, _id: { $in: [req.actor.id, ...req.actor.scope] } };
    }
    const users = await User.find(filter).select("firstName surname email role").sort({ firstName: 1, surname: 1 });
    res.json(users);
  } catch (err) {
    console.error("[schedules GET /assignees]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── Business calendar (FSR-SCH-031) ──────────────────────────────────────────
// GET: any signed-in person. PUT: Super Admins only. The values are shared by
// every rule below (non-working-day warnings, end-of-day alerts, the timezone).
router.get("/calendar", (req, res) => res.json({ ...getCalendar(), today: businessTodayKey() }));

router.put("/calendar", superAdminOnly, async (req, res) => {
  try {
    const v = validateCalendarInput(req.body);
    if (v.errors) return res.status(400).json({ message: Object.values(v.errors)[0], errors: v.errors });
    res.json({ ...(await saveCalendar(v.value, req.actor.id)), today: businessTodayKey() });
  } catch (err) {
    console.error("[schedules PUT /calendar]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── PUT /schedules/access/:userId -who an importer may assign to (FSR-SCH-025) ─
// Super Admins only. Body { scope: [userId, ...] }. The import PERMISSION itself
// is granted through the normal permissions screen as "schedule:import".
router.put("/access/:userId", superAdminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.userId)) return res.status(400).json({ message: "Invalid user id." });
    const scope = req.body?.scope;
    if (!Array.isArray(scope) || !scope.every(isObjectIdString)) return res.status(400).json({ message: "scope must be a list of user ids." });
    const unique = [...new Set(scope)];
    const found = await User.countDocuments({ _id: { $in: unique }, ...ELIGIBLE });
    if (found !== unique.length) return res.status(400).json({ message: "Every person in the scope must be approved and active." });
    const user = await User.findByIdAndUpdate(req.params.userId, { $set: { scheduleScope: unique } }, { new: true }).select("scheduleScope");
    if (!user) return res.status(404).json({ message: "User not found." });
    res.json({ scope: user.scheduleScope });
  } catch (err) {
    console.error("[schedules PUT /access/:userId]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/export -CSV of authorized tasks (FSR-SCH-024) ─────────────
// ?from=YYYY-MM-DD&to=YYYY-MM-DD&status=all|pending|overdue|completed|cancelled
// The date range is on the DUE date. Active and archived tasks are both included.
// Admins and Super Admins get every task; staff need the explicit permission and
// only ever get tasks assigned to them. Every export and refusal is logged.
const EXPORT_STATUSES = ["all", "pending", "overdue", "completed", "cancelled"];
const EXPORT_MAX_ROWS = 10000;
const csvCell = (v) => {
  let t = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; // stop spreadsheet formulas from running
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const nameCell = (u) => (u ? `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() : "");

router.get("/export", async (req, res) => {
  let started = false;
  try {
    const scope = isAdminRole(req.actor) ? "all" : "own";
    const logBase = { user: req.actor.id, role: req.actor.role, scope };
    if (!canExport(req.actor)) {
      await ScheduleExportLog.create({ ...logBase, result: "denied" }).catch((e) => console.error("[schedules export log]", e));
      return res.status(403).json({ message: "You do not have permission to export tasks." });
    }

    const qs = (k) => (Array.isArray(req.query[k]) || (req.query[k] !== undefined && typeof req.query[k] !== "string") ? null : req.query[k]);
    if ([qs("status"), qs("from"), qs("to")].some((v) => v === null)) return res.status(400).json({ message: "Filters must be plain text values." });
    const status = qs("status") ? qs("status") : "all";
    if (!EXPORT_STATUSES.includes(status)) return res.status(400).json({ message: `status must be one of: ${EXPORT_STATUSES.join(", ")}.` });
    const from = req.query.from ? parseDateKey(String(req.query.from)) : "";
    const to = req.query.to ? parseDateKey(String(req.query.to)) : "";
    if (req.query.from && !from) return res.status(400).json({ message: "From date must be a valid date (YYYY-MM-DD)." });
    if (req.query.to && !to) return res.status(400).json({ message: "To date must be a valid date (YYYY-MM-DD)." });
    if (from && to && from > to) return res.status(400).json({ message: "From date cannot be after the To date." });

    const q = scope === "own" ? { assignedTo: new mongoose.Types.ObjectId(req.actor.id) } : {};
    if (from || to) {
      q.dueDate = {};
      if (from) q.dueDate.$gte = new Date(`${from}T00:00:00.000Z`);
      if (to) q.dueDate.$lte = new Date(`${to}T23:59:59.999Z`);
    }
    if (status === "overdue") {
      q.status = "pending";
      q.$or = [{ deadlineAt: { $lt: new Date() } }, { deadlineAt: null, dueDate: { $lt: new Date(`${businessTodayKey()}T00:00:00.000Z`) } }];
    } else if (status !== "all") q.status = status;

    const total = await Schedule.countDocuments(q);
    if (total > EXPORT_MAX_ROWS) return res.status(413).json({ message: `This would export ${total} tasks. The limit is ${EXPORT_MAX_ROWS}. Narrow the date range or status.` });

    // People are looked up ONCE for the whole export (not once per row).
    const [a, c, d] = await Promise.all([
      Schedule.distinct("assignedTo", q), Schedule.distinct("createdBy", q), Schedule.distinct("completedBy", q),
    ]);
    const ids = [...new Set([...a, ...c, ...d].filter(Boolean).map(String))];
    const people = new Map((await User.find({ _id: { $in: ids } }).select("firstName surname email").lean()).map((u) => [String(u._id), u]));
    const who = (id) => (id ? people.get(String(id)) ?? null : null);

    const now = new Date();
    // "Archived" follows the SAME rule as the archive view (FSR-SCH-022 / 023): a
    // Completed or Cancelled task older than the archive period, whether or not
    // the archive job has stamped it yet.
    const archiveDays = await getArchiveDays();
    const cutoff = archiveCutoff(archiveDays);
    const archivedInfo = (r) => {
      if (r.archivedAt) return { yes: true, at: r.archivedAt };
      const closed = r.status === "completed" ? r.completedAt : r.status === "cancelled" ? r.cancelledAt : null;
      if (closed && new Date(closed) < cutoff) return { yes: true, at: new Date(new Date(closed).getTime() + archiveDays * 86400000) };
      return { yes: false, at: null };
    };
    const header = ["ID", "Title", "Description", "Assigned To", "Assignee Email", "Due Date", "Status", "Overdue", "Awaiting Approval",
      "Created By", "Created At", "Completed At", "Completed By", "Archived", "Archived At"];

    // Log first: if the log cannot be written, nothing is handed over.
    await ScheduleExportLog.create({ ...logBase, result: "exported", from, to, status, rowCount: total });

    // NFSR-SCH-006: the download BEGINS as soon as the header is sent; rows follow in
    // batches from a database cursor, so 10,000 tasks never sit in memory at once.
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="schedules_${from || "start"}_${to || "end"}_${status}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    res.write("\uFEFF" + header.map(csvCell).join(",") + "\r\n");
    started = true;

    const cursor = Schedule.find(q).sort({ dueDate: 1, _id: 1 }).lean().cursor({ batchSize: 500 });
    let buf = [];
    const flush = () => { if (buf.length) { res.write(buf.join("")); buf = []; } };
    for await (const r of cursor) {
      const t = toClient(r, now);
      const ai = archivedInfo(r);
      buf.push([
        r._id, r.title, r.description, nameCell(who(r.assignedTo)), who(r.assignedTo)?.email ?? "", dueKeyOf(r.dueDate), r.status,
        t.overdue ? "Yes" : "No", t.awaitingApproval ? "Yes" : "No", nameCell(who(r.createdBy)), r.createdAt?.toISOString() ?? "",
        r.completedAt?.toISOString() ?? "", nameCell(who(r.completedBy)), ai.yes ? "Yes" : "No", ai.at?.toISOString() ?? "",
      ].map(csvCell).join(",") + "\r\n");
      if (buf.length >= 250) flush();
    }
    flush();
    res.end();
  } catch (err) {
    console.error("[schedules GET /export]", err);
    // Once the download has started a JSON error would be glued onto the file, so
    // the connection is cut instead: the browser shows a FAILED download, never a
    // short file that looks complete.
    if (started) return res.destroy(err);
    res.status(500).json({ message: "The export could not be created. Nothing was downloaded." });
  }
});

// ── Notification inbox (FSR-SCH-029) ─────────────────────────────────────────
// GET /schedules/notifications -> { items, unreadCount }
// The caller's own notifications, newest first, with a persisted read flag.
// Access is checked again on EVERY read: if the person can no longer open the
// related task (for example it was reassigned away from them) the task details
// and link are removed, so nothing out of scope is disclosed.
router.get("/notifications", async (req, res) => {
  try {
    const rows = await Notification.find({ recipient: req.actor.id }).sort({ createdAt: -1, _id: -1 }).limit(100);
    const ids = [...new Set(rows.map((r) => r.schedule && String(r.schedule)).filter(Boolean))];
    const tasks = ids.length ? await Schedule.find({ _id: { $in: ids } }).select("assignedTo") : [];
    const assigneeOf = new Map(tasks.map((t) => [String(t._id), String(t.assignedTo)]));
    const admin = isAdminRole(req.actor);

    const items = rows.map((r) => {
      const assignee = r.schedule ? assigneeOf.get(String(r.schedule)) : undefined;
      const allowed = !r.schedule || (assignee !== undefined && (admin || assignee === req.actor.id));
      const base = { _id: r._id, type: r.type, event: r.event, ...(r.event === "store_low_stock" ? { allocationId: r.dedupeKey.split(":").at(-1) } : {}), createdAt: r.createdAt, read: !!r.readAt, readAt: r.readAt };
      if (allowed) return { ...base, title: r.title, message: r.message, link: r.link, restricted: false };
      if (r.public) return { ...base, title: r.title, message: r.message, link: "", restricted: true };
      return {
        ...base, title: "Task update",
        message: "This update is about a task you no longer have access to.", link: "", restricted: true,
      };
    });
    const unreadCount = await Notification.countDocuments({ recipient: req.actor.id, readAt: null });
    res.json({ items, unreadCount });
  } catch (err) {
    console.error("[schedules GET /notifications]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// PATCH /schedules/notifications/read-all -> mark everything of mine as read.
router.patch("/notifications/read-all", async (req, res) => {
  try {
    await Notification.updateMany({ recipient: req.actor.id, readAt: null }, { $set: { readAt: new Date() } });
    res.json({ unreadCount: 0 });
  } catch (err) {
    console.error("[schedules PATCH /notifications/read-all]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// PATCH /schedules/notifications/:nid/read -> mark one of MY notifications read.
// Someone else's notification looks the same as a missing one (404).
router.patch("/notifications/:nid/read", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.nid)) return res.status(400).json({ message: "Invalid notification id." });
    const mine = await Notification.exists({ _id: req.params.nid, recipient: req.actor.id });
    if (!mine) return res.status(404).json({ message: "Notification not found." });
    await Notification.updateOne({ _id: req.params.nid, recipient: req.actor.id, readAt: null }, { $set: { readAt: new Date() } });
    const unreadCount = await Notification.countDocuments({ recipient: req.actor.id, readAt: null });
    res.json({ unreadCount });
  } catch (err) {
    console.error("[schedules PATCH /notifications/:nid/read]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/corrections -corrections, newest first ────────────────────
// ?status=proposed and/or ?schedule=<id>. Admins and Super Admins only.
router.get("/corrections", adminOnly, async (req, res) => {
  try {
    const q = {};
    if (typeof req.query.status === "string") q.status = req.query.status;
    if (req.query.schedule !== undefined) {
      if (!isObjectIdString(req.query.schedule)) return res.status(400).json({ message: "Invalid schedule id." });
      q.schedule = req.query.schedule;
    }
    const rows = await ScheduleCorrection.find(q)
      .sort({ createdAt: -1 }).limit(200)
      .populate("proposedBy", "firstName surname")
      .populate("reviewedBy", "firstName surname")
      .populate("schedule", "title");
    res.json(rows);
  } catch (err) {
    console.error("[schedules GET /corrections]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/cancellations -cancellation requests, newest first ────────
// ?status=proposed and/or ?schedule=<id>. Admins and Super Admins only.
router.get("/cancellations", adminOnly, async (req, res) => {
  try {
    const q = {};
    if (typeof req.query.status === "string") q.status = req.query.status;
    if (req.query.schedule !== undefined) {
      if (!isObjectIdString(req.query.schedule)) return res.status(400).json({ message: "Invalid schedule id." });
      q.schedule = req.query.schedule;
    }
    const rows = await ScheduleCancellation.find(q)
      .sort({ createdAt: -1 }).limit(200)
      .populate("requestedBy", "firstName surname")
      .populate("reviewedBy", "firstName surname")
      .populate("schedule", "title");
    res.json(rows);
  } catch (err) {
    console.error("[schedules GET /cancellations]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules -the active list ──────────────────────────────────────────
// FSR-SCH-008: Admins and Super Admins see every active task; any other
// approved person sees ONLY the tasks assigned to them. Active = every pending
// task, plus completed/cancelled ones for 21 days. The cutoff is applied on
// every request, so rows leave on time even if the cleanup job is late.
router.get("/", async (req, res) => {
  try {
    const cutoff = archiveCutoff(await getArchiveDays());
    const active = activeFilter(cutoff);
    const filter = isAdminRole(req.actor) ? active : { $and: [active, { assignedTo: req.actor.id }] };
    // NFSR-SCH-003: plain (lean) rows and one batched people lookup keep the first
    // page fast. Search and tab changes then happen in the browser on this list.
    // Same order the page uses (FSR-SCH-017): due date, creation time, id.
    const raw = await Schedule.find(filter).sort({ dueDate: 1, createdAt: 1, _id: 1 }).lean();
    const rows = await hydratePeople(raw);
    const now = new Date();
    res.json(rows.map((r) => toClient(r, now)));
  } catch (err) {
    console.error("[schedules GET /]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/archive -the read-only archive (FSR-SCH-023) ──────────────
// Completed and Cancelled tasks older than the archive period, with full
// history. Admins and Super Admins search every task; anyone else gets ONLY
// their own archived tasks (the assignee filter is ignored for them, so another
// person's history can't be reached by any query).
// Query: q, status (completed|cancelled), assignee (admins), from, to (due-date
// range, YYYY-MM-DD), page (1-based), limit (10|25|50|100).
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
router.get("/archive", async (req, res) => {
  try {
    const admin = isAdminRole(req.actor);
    const cutoff = archiveCutoff(await getArchiveDays());
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = PAGE_SIZES.includes(parseInt(req.query.limit, 10)) ? parseInt(req.query.limit, 10) : PAGE_SIZES[0];

    const and = [archivedFilter(cutoff)];
    if (!admin) and.push({ assignedTo: new mongoose.Types.ObjectId(req.actor.id) });
    else if (req.query.assignee) {
      if (!isObjectIdString(req.query.assignee)) return res.status(400).json({ message: "Invalid assignee." });
      and.push({ assignedTo: new mongoose.Types.ObjectId(req.query.assignee) });
    }
    if (req.query.status !== undefined && req.query.status !== "") {
      if (!["completed", "cancelled"].includes(req.query.status)) return res.status(400).json({ message: "Status must be completed or cancelled." });
      and.push({ status: req.query.status });
    }
    const from = req.query.from ? parseDateKey(req.query.from) : null;
    const to = req.query.to ? parseDateKey(req.query.to) : null;
    if ((req.query.from && !from) || (req.query.to && !to)) return res.status(400).json({ message: "Dates must be YYYY-MM-DD." });
    if (from && to && from > to) return res.status(400).json({ message: "The 'from' date is after the 'to' date." });
    if (from) and.push({ dueDate: { $gte: noonUtc(from) } });
    if (to) and.push({ dueDate: { $lte: noonUtc(to) } });

    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    if (q) {
      const re = new RegExp(escapeRe(q), "i");
      const people = await User.find({ $or: [{ firstName: re }, { surname: re }] }).select("_id");
      and.push({ $or: [{ title: re }, { description: re }, { assignedTo: { $in: people.map((u) => u._id) } }] });
    }

    const [out] = await Schedule.aggregate([
      { $match: { $and: and } },
      { $addFields: { transitionAt: { $ifNull: ["$completedAt", "$cancelledAt"] } } },
      { $sort: { transitionAt: -1, _id: 1 } }, // latest transition first, id breaks ties
      { $facet: { rows: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: "n" }] } },
    ]);
    const rows = await Schedule.populate(out.rows, [
      { path: "assignedTo", select: "firstName surname isActive", model: "User" },
      { path: "createdBy", select: "firstName surname", model: "User" },
      { path: "completedBy", select: "firstName surname", model: "User" },
      { path: "cancelledBy", select: "firstName surname", model: "User" },
      { path: "submission.by", select: "firstName surname", model: "User" },
      { path: "submissionLog.submittedBy", select: "firstName surname", model: "User" },
      { path: "submissionLog.rejectedBy", select: "firstName surname", model: "User" },
    ]);

    // Complete history: Admins also get every correction proposed for these tasks.
    let byTask = {};
    if (admin && rows.length) {
      const corrs = await ScheduleCorrection.find({ schedule: { $in: rows.map((r) => r._id) } })
        .sort({ createdAt: 1 }).populate("proposedBy", "firstName surname").populate("reviewedBy", "firstName surname").lean();
      corrs.forEach((c) => { (byTask[String(c.schedule)] ??= []).push(c); });
    }
    const now = new Date();
    res.json({
      items: rows.map((r) => ({ ...toClient(r, now), ...(admin ? { corrections: byTask[String(r._id)] ?? [] } : {}) })),
      total: out.total[0]?.n ?? 0, page, limit, archiveAfterDays: await getArchiveDays(),
    });
  } catch (err) {
    console.error("[schedules GET /archive]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/:id -one task ─────────────────────────────────────────────
// Used by notification links. Admins can open any task; everyone else only a
// task assigned to them. Someone else's task is denied (403).
router.get("/:id", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    const task = await loadOne(req.params.id);
    if (!task) return res.status(404).json({ message: "Schedule not found." });
    const assignee = String(task.assignedTo?._id ?? task.assignedTo);
    if (!isAdminRole(req.actor) && assignee !== req.actor.id) {
      return res.status(403).json({ message: "You do not have access to this task." });
    }
    res.json(task);
  } catch (err) {
    console.error("[schedules GET /:id]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/:id/history -the task's full history (FSR-SCH-016) ────────
// Creator, created time, assignee, due date, every change (with who proposed it,
// who approved it and why), every submission, the completion or cancellation
// with actors and timestamps, and any replacement tasks. Same access as the
// task itself: admins any task, everyone else only their own.
router.get("/:id/history", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    const task = await loadOne(req.params.id);
    if (!task) return res.status(404).json({ message: "Schedule not found." });
    const assignee = String(task.assignedTo?._id ?? task.assignedTo);
    if (!isAdminRole(req.actor) && assignee !== req.actor.id) {
      return res.status(403).json({ message: "You do not have access to this task." });
    }

    const admin = isAdminRole(req.actor);
    const [corrections, cancellations, replacements, applied, audit] = await Promise.all([
      ScheduleCorrection.find({ schedule: task._id }).sort({ createdAt: 1 })
        .populate("proposedBy", "firstName surname").populate("reviewedBy", "firstName surname").lean(),
      ScheduleCancellation.find({ schedule: task._id }).sort({ createdAt: 1 })
        .populate("requestedBy", "firstName surname").populate("reviewedBy", "firstName surname").lean(),
      Schedule.find({ replacesSchedule: task._id }).sort({ createdAt: 1 })
        .select("title createdAt createdBy assignedTo")
        .populate("createdBy", "firstName surname").populate("assignedTo", "firstName surname").lean(),
      // FSR-SCH-034: one row per SUCCESSFUL correction, written in the same atomic save.
      ScheduleHistory.find({ schedule: task._id }).sort({ at: -1, _id: -1 }).lean(),
      // NFSR-SCH-009: the permanent audit trail. Admins and Super Admins only, and it
      // stays available after the task is archived.
      admin ? ScheduleAudit.find({ schedule: task._id }).sort({ at: 1, _id: 1 }).lean() : [],
    ]);

    // Names for people who appear only as ids (the assignee inside a correction,
    // or the person who made an earlier submission).
    const ids = new Set();
    for (const c of corrections) {
      for (const side of [c.before, c.after]) if (side?.assignedTo) ids.add(String(side.assignedTo));
    }
    for (const l of task.submissionLog ?? []) {
      if (l.submittedBy) ids.add(String(l.submittedBy));
      if (l.rejectedBy) ids.add(String(l.rejectedBy));
    }
    const users = await User.find({ _id: { $in: [...ids] } }).select("firstName surname").lean();
    const names = Object.fromEntries(users.map((u) => [String(u._id), nameOf(u)]));

    res.json({
      schedule: { _id: task._id, title: task.title, status: task.status },
      deadlineHistory: task.deadlineHistory,
      timeliness: task.timeliness,
      events: buildHistory({ task, corrections, cancellations, replacements, names }),
      // Newest first; previous and updated values of every changed field, with the
      // assignee names as they were at the time (admins only: staff see the events).
      corrections: admin ? applied : undefined,
      audit: admin ? audit : undefined,
    });
  } catch (err) {
    console.error("[schedules GET /:id/history]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── POST /schedules -create a schedule (FSR-SCH-001) ─────────────────────────
// Admins and Super Admins only. Body: { title, description?, assignedTo, dueDate,
// replacesSchedule? }. replacesSchedule links a NEW task to a Completed or
// Cancelled one (FSR-SCH-015); the original is not touched.
// Anything else in the body (status, createdBy, completedAt...) is ignored.
// The task, its audit row (with the ORIGINAL deadline, NFSR-SCH-009) and the
// assignee's notification are saved as one unit.
router.post("/", adminOnly, async (req, res) => {
  try {
    if (!isPlainObject(req.body)) return res.status(400).json({ message: "Send the task as a JSON object." });
    const { title, description, assignedTo, dueDate, replacesSchedule } = req.body;

    const t = checkTitle(title);
    if (t.error) return res.status(400).json({ message: t.error });
    const d = readOptionalText(description, TEXT_MAX, "Description");
    if (d.error) return res.status(400).json({ message: d.error });
    const a = await checkAssignee(assignedTo);
    if (a.error) return res.status(400).json({ message: a.error });
    const due = checkDue(dueDate);
    if (due.error) return res.status(400).json({ message: due.error });

    let replaces = null;
    if (replacesSchedule !== undefined && replacesSchedule !== null && replacesSchedule !== "") {
      if (!isObjectIdString(replacesSchedule)) return res.status(400).json({ message: "Choose a valid task to replace." });
      const original = await Schedule.findById(replacesSchedule).select("status");
      if (!original) return res.status(400).json({ message: "The task you want to replace could not be found." });
      if (!TERMINAL_STATUSES.includes(original.status)) {
        return res.status(400).json({ message: "Only a Completed or Cancelled task can have a replacement. A Pending task can be corrected instead." });
      }
      replaces = original._id;
    }

    // Duplicate and non-working-day warnings: nothing is created until the
    // person explicitly confirms (confirmDuplicate / confirmNonWorkingDay).
    const warnings = await collectWarnings({
      title: t.value, assignedTo: a.value, dueKey: due.value, checkDuplicate: true, checkDay: true,
      confirmDuplicate: req.body.confirmDuplicate === true, confirmNonWorkingDay: req.body.confirmNonWorkingDay === true,
    });
    if (warnings.length) return needConfirm(res, warnings);

    const now = new Date();
    const deadlineAt = endOfBusinessDay(due.value);
    const assigneeUser = await User.findById(a.value).select("firstName surname");

    const out = await atomic(res, async (session, undo, ctx) => {
      await ctx.step("task_update");
      const [created] = await Schedule.create([{
        title: t.value,
        description: d.value,
        assignedTo: a.value,
        dueDate: noonUtc(due.value),
        deadlineAt,
        // FSR-SCH-013: the first entry is the original deadline.
        deadlineHistory: [{ dueDate: noonUtc(due.value), deadlineAt, effectiveFrom: now, setBy: req.actor.id, reason: "Original deadline" }],
        replacesSchedule: replaces,
        createdBy: req.actor.id,
      }], so(session));
      if (undo) undo.push(() => Schedule.collection.deleteOne({ _id: created._id }));

      await recordAudit({
        schedule: created._id, event: "task_created", actor: actorRef(req),
        details: {
          title: created.title, assignee: { id: a.value, name: nameOf(assigneeUser) },
          dueDate: due.value, originalDeadlineAt: deadlineAt, replaces: replaces ? String(replaces) : null,
        },
      }, { session, undo, step: ctx.step });

      // FSR-SCH-026: tell the assignee, once the task is saved.
      const outboxId = await enqueue([{
        recipients: [a.value],
        payload: {
          event: "task_assigned", dedupeKey: created._id, scheduleId: created._id,
          title: "New task assigned to you",
          message: `${req.actor.name} assigned you "${created.title}", due ${due.value}.`,
        },
      }], { session, undo, step: ctx.step });
      return { id: created._id, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.status(201).json(await loadOne(out.id));
  } catch (err) {
    console.error("[schedules POST /]", err);
    res.status(500).json({ message: "The task could not be saved. Nothing was created. Please try again." });
  }
});

// ── POST /schedules/bulk -import tasks from a file (FSR-SCH-025) ─────────────
// Body { items: [{ title, description?, assignedTo, dueDate }], dryRun?, confirmNonWorkingDay? }
// Only people with the Schedule import permission (Super Admins always). Up to
// 500 rows. dryRun:true only checks and reports every row. A real import checks
// every row again and saves ALL of them in one atomic batch, or none: a single
// bad row, duplicate or out-of-scope assignee rejects the whole batch. Rows are
// stamped with the importer and a batch id. No second approval is needed.
// NFSR-SCH-005: 500 rows are validated with a handful of queries, inserted with one
// insertMany, and their audit rows and notifications are also written in bulk.
const IMPORT_MAX_ROWS = 500;

const validateBatch = async (items, actor, session = null) => {
  const rows = items.map((_, index) => ({ index, errors: [], duplicate: false, nonWorking: null }));
  const clean = [];
  const ids = new Set();
  items.forEach((it, i) => {
    const row = rows[i];
    if (!isPlainObject(it)) { row.errors.push("This row is not a valid task."); clean[i] = {}; return; }
    const t = checkTitle(it.title); if (t.error) row.errors.push(t.error);
    const d = readOptionalText(it.description, TEXT_MAX, "Description"); if (d.error) row.errors.push(d.error);
    const due = checkDue(it.dueDate); if (due.error) row.errors.push(due.error);
    if (!isObjectIdString(it.assignedTo)) row.errors.push("Choose a valid person to assign this to.");
    else ids.add(it.assignedTo);
    clean[i] = { title: t.value, description: d.value ?? "", dueKey: due.value, assignedTo: it.assignedTo };
  });

  // Active, approved staff only, and only inside the importer's scope.
  const eligible = new Set(
    (await User.find({ _id: { $in: [...ids] }, ...ELIGIBLE }).select("_id").session(session)).map((u) => String(u._id))
  );
  const scope = isAdminRole(actor) ? null : new Set([actor.id, ...actor.scope]);
  rows.forEach((row, i) => {
    const id = clean[i].assignedTo;
    if (!isObjectIdString(id)) return;
    if (!eligible.has(id)) row.errors.push("That person could not be found, is not approved, or has been deactivated.");
    else if (scope && !scope.has(id)) row.errors.push("That person is outside the staff you are allowed to assign to.");
  });

  // Duplicates: a Pending task with the same normalized title, person and date,
  // already saved or earlier in this same file. Always rejected.
  const good = rows.filter((r) => !r.errors.length).map((r) => clean[r.index]);
  if (good.length) {
    const days = good.map((g) => g.dueKey).sort();
    const existing = await Schedule.find({
      status: "pending", assignedTo: { $in: [...new Set(good.map((g) => g.assignedTo))] },
      dueDate: { $gte: new Date(`${days[0]}T00:00:00.000Z`), $lte: new Date(`${days[days.length - 1]}T23:59:59.999Z`) },
    }).select("title assignedTo dueDate").session(session).lean();
    const keyOf = (title, who, day) => [normTitle(title), String(who), day].join("|");
    const seen = new Set(existing.map((e) => keyOf(e.title, e.assignedTo, dueKeyOf(e.dueDate))));
    rows.forEach((row) => {
      if (row.errors.length) return;
      const c = clean[row.index];
      const k = keyOf(c.title, c.assignedTo, c.dueKey);
      if (seen.has(k)) row.duplicate = true; else seen.add(k);
      const st = dayStatus(c.dueKey);
      if (!st.working) row.nonWorking = st.reason;
    });
  }
  return { rows, clean };
};

router.post("/bulk", importerOnly, async (req, res) => {
  try {
    if (!isPlainObject(req.body)) return res.status(400).json({ message: "Send the import as a JSON object." });
    const { items, dryRun, confirmNonWorkingDay } = req.body;
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ message: "Send at least one row to import." });
    if (items.length > IMPORT_MAX_ROWS) return res.status(400).json({ message: `An import can have at most ${IMPORT_MAX_ROWS} rows (you sent ${items.length}).` });

    if (dryRun === true) {
      const { rows } = await validateBatch(items, req.actor);
      return res.json({ rows });
    }

    const batchId = new mongoose.Types.ObjectId();
    const out = await atomic(res, async (session, undo, ctx) => {
      const { rows, clean } = await validateBatch(items, req.actor, session);
      const bad = rows.filter((r) => r.errors.length || r.duplicate);
      if (bad.length) {
        throw new Abort(422, { message: `Import rejected: ${bad.length} row${bad.length === 1 ? "" : "s"} with errors or duplicates. Nothing was saved.`, rows });
      }
      const offDays = rows.filter((r) => r.nonWorking);
      if (offDays.length && confirmNonWorkingDay !== true) {
        const warning = { type: "nonWorkingDay", message: `${offDays.length} task${offDays.length === 1 ? " has a" : "s have"} due date${offDays.length === 1 ? "" : "s"} on a non-working day or holiday. Dates will not be moved automatically. Import them with these dates?` };
        throw new Abort(409, { needsConfirmation: true, warnings: [warning], message: warning.message, rows });
      }
      const nowAt = new Date();
      const docs = clean.map((c) => ({
        title: c.title, description: c.description, assignedTo: c.assignedTo,
        dueDate: noonUtc(c.dueKey), deadlineAt: endOfBusinessDay(c.dueKey),
        // FSR-SCH-013: the first entry is the original deadline.
        deadlineHistory: [{ dueDate: noonUtc(c.dueKey), deadlineAt: endOfBusinessDay(c.dueKey), effectiveFrom: nowAt, setBy: req.actor.id, reason: "Original deadline (import)" }],
        createdBy: req.actor.id, importedBy: req.actor.id, importBatchId: batchId,
      }));
      await ctx.step("task_update");
      if (undo) undo.push(() => Schedule.deleteMany({ importBatchId: batchId })); // standalone fallback
      const inserted = await Schedule.insertMany(docs, session ? { session } : {});

      await recordAudit(inserted.map((r, i) => ({
        schedule: r._id, event: "task_created", actor: actorRef(req),
        details: { title: r.title, assignee: { id: String(r.assignedTo) }, dueDate: clean[i].dueKey, originalDeadlineAt: r.deadlineAt, importBatchId: String(batchId) },
      })), { session, undo, step: ctx.step });

      // FSR-SCH-026: each assignee is told about their new task(s), in one write.
      const outboxId = await enqueue(inserted.map((r) => ({
        recipients: [r.assignedTo],
        payload: {
          event: "task_assigned", dedupeKey: r._id, scheduleId: r._id,
          title: "New task assigned to you", message: `${req.actor.name} assigned you "${r.title}", due ${dueKeyOf(r.dueDate)}.`,
        },
      })), { session, undo, step: ctx.step });
      return { outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);

    const saved = await hydratePeople(await Schedule.find({ importBatchId: batchId }).sort({ dueDate: 1, createdAt: 1, _id: 1 }).lean());
    const now = new Date();
    res.status(201).json({ created: saved.map((r) => toClient(r, now)), count: saved.length, batchId });
  } catch (err) {
    console.error("[schedules POST /bulk]", err);
    res.status(500).json({ message: "The import could not be saved, so nothing was imported. Please try again." });
  }
});

// ── Completion: submit → approve / send back (FSR-SCH-010, FSR-SCH-012) ──────
// Every transition below is ONE atomic save: the task change, its audit row and its
// notification messages are committed together (NFSR-SCH-001), inside a time budget
// so the answer is "committed" or "failed" within seconds (NFSR-SCH-004).

// A confirmation that is missing is an Abort, so it can be raised from inside the save.
const requireConfirmed = (req, what) => {
  if (req.body?.confirmed !== true) throw new Abort(400, { message: `Please confirm to ${what}.`, confirmationRequired: true });
};

// PATCH /schedules/:id/submit-completion  { note? }
// Only the assignee. The task stays Pending and gets the "awaiting approval"
// flag; reviewers are notified once.
router.patch("/:id/submit-completion", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    const note = readOptionalText(req.body?.note, TEXT_MAX, "Note");
    if (note.error) return res.status(400).json({ message: note.error });

    const out = await atomic(res, async (session, undo, ctx) => {
      const existing = await Schedule.findById(req.params.id, null, so(session)).select("assignedTo status title dueDate deadlineAt updatedAt");
      if (!existing) throw new Abort(404, { message: "Schedule not found." });
      if (String(existing.assignedTo) !== req.actor.id) {
        throw new Abort(403, { message: "Only the person this task is assigned to can submit it as complete." });
      }

      // FSR-SCH-013: the submission time is the server's clock at the moment it is
      // accepted, and it is stored with the deadline that applies right now. Any
      // later deadline change or a slow approval can't change whether it was on time.
      // Resubmitting after a return is a new submission with its own time.
      const submissionId = new mongoose.Types.ObjectId();
      const at = new Date();
      const deadlineAt = existing.deadlineAt ?? endOfBusinessDay(dueKeyOf(existing.dueDate));
      await ctx.step("task_update");
      const updated = await Schedule.findOneAndUpdate(
        // dueDate is pinned: if a due-date change lands between the read and this write, retry
        { _id: req.params.id, status: "pending", assignedTo: req.actor.id, awaitingApproval: { $ne: true }, dueDate: existing.dueDate },
        { $set: { awaitingApproval: true, submission: { sid: submissionId, by: req.actor.id, at, dueDate: existing.dueDate, deadlineAt, note: note.value } } },
        { new: true, ...so(session) }
      );
      if (!updated) {
        throw new Abort(409, { message: "This task can't be submitted: it is already awaiting approval, is no longer pending, or its due date just changed. Reload and try again." });
      }
      if (undo) undo.push(rawRestore(updated._id, { awaitingApproval: false, submission: null, updatedAt: existing.updatedAt }));

      // NFSR-SCH-009: the accepted submission timestamp, and the deadline it was judged against.
      await recordAudit({
        schedule: updated._id, event: "completion_submitted", actor: actorRef(req),
        details: { submissionId: String(submissionId), submittedAt: at, deadlineAt, dueDate: dueKeyOf(existing.dueDate), note: note.value },
      }, { session, undo, step: ctx.step });

      const outboxId = await enqueue([{
        recipients: await reviewerIds(req.actor.id),
        payload: {
          event: "completion_submitted", dedupeKey: submissionId, scheduleId: updated._id,
          title: "Task completion awaiting approval", message: `${req.actor.name} submitted "${updated.title}" as complete.`,
        },
      }], { session, undo, step: ctx.step });
      return { id: updated._id, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.json(await loadOne(out.id));
  } catch (err) {
    console.error("[schedules PATCH /:id/submit-completion]", err);
    res.status(500).json({ message: "The submission could not be saved, so nothing changed. Please try again." });
  }
});

// PATCH /schedules/:id/approve-completion  { confirmed: true }
// FSR-SCH-011: a Super Admin completes the task. Never the assignee or the
// person who submitted it, and an Admin without the Super Admin role can't.
// One conditional update (it only matches the exact submission still waiting), so
// the first approval wins and can't be overwritten (NFSR-SCH-001).
router.patch("/:id/approve-completion", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    if (!canReviewCompletion(req.actor)) return res.status(403).json({ message: "Only a Super Admin can approve completion." });

    const out = await atomic(res, async (session, undo, ctx) => {
      const task = await Schedule.findById(req.params.id, null, so(session));
      if (!task) throw new Abort(404, { message: "Schedule not found." });
      if (task.status === "completed") throw new Abort(409, { message: "This schedule is already completed." });
      if (task.status !== "pending" || !task.awaitingApproval || !task.submission) {
        throw new Abort(409, { message: "This task has no completion awaiting approval." });
      }
      if (reviewBarredFor(task, req.actor.id)) {
        throw new Abort(403, { message: "You cannot approve a task assigned to you. A different Super Admin must review it." });
      }
      requireConfirmed(req, "approve this completion");

      // FSR-SCH-013: judged by when staff submitted, against the deadline that
      // applied then. The approval time is recorded next to it, not used in it.
      const approvedAt = new Date();
      const sub = task.submission;
      const deadlineEntry = sub.deadlineAt
        ? { deadlineAt: sub.deadlineAt, dueDate: sub.dueDate ?? task.dueDate }
        : timelinessOf(task.toObject());
      const timeliness = computeTimeliness({
        submittedAt: sub.at,
        deadlineAt: deadlineEntry.deadlineAt,
        dueDate: deadlineEntry.dueDate instanceof Date ? deadlineEntry.dueDate.toISOString().slice(0, 10) : deadlineEntry.dueDate,
        approvedAt,
      });

      await ctx.step("task_update");
      const updated = await Schedule.findOneAndUpdate(
        { _id: task._id, status: "pending", awaitingApproval: true, "submission.sid": task.submission.sid },
        {
          $set: {
            status: "completed", awaitingApproval: false,
            completedAt: approvedAt, completedBy: req.actor.id, completionNote: task.submission.note || "",
            completionTimeliness: timeliness,
          },
        },
        { new: true, ...so(session) }
      );
      if (!updated) throw new Abort(409, { message: "This schedule was already decided by someone else." });
      if (undo) undo.push(rawRestore(task._id, {
        status: "pending", awaitingApproval: true, completedAt: null, completedBy: null, completionNote: "", completionTimeliness: null,
        updatedAt: task.updatedAt,
      }));

      // A cancellation request or correction that was still open can no longer apply.
      await ctx.step("claim");
      await ScheduleCancellation.updateMany(
        { schedule: task._id, status: "proposed" },
        { $set: { status: "stale", staleReason: "the task was completed first." } }, so(session)
      );
      await ScheduleCorrection.updateMany(
        { schedule: task._id, status: "proposed" },
        { $set: { status: "stale", staleReason: "the task was completed first." } }, so(session)
      );
      if (undo) undo.push(async () => {
        await ScheduleCancellation.updateMany({ schedule: task._id, staleReason: "the task was completed first." }, { $set: { status: "proposed", staleReason: "" } });
        await ScheduleCorrection.updateMany({ schedule: task._id, staleReason: "the task was completed first." }, { $set: { status: "proposed", staleReason: "" } });
      });

      // NFSR-SCH-009: approval, with the accepted submission timestamp and the deadline it was judged by.
      await recordAudit({
        schedule: task._id, event: "completion_approved", actor: actorRef(req), reason: task.submission.note || "",
        details: {
          submissionId: String(sub.sid), submittedAt: sub.at, approvedAt, deadlineAt: timeliness.deadlineAt, dueDate: timeliness.dueDate,
          onTime: timeliness.onTime, daysLate: timeliness.daysLate, submittedBy: String(sub.by),
        },
      }, { session, undo, step: ctx.step });

      // FSR-SCH-026: the assignee, and the creator too (a person who is both gets one).
      const outboxId = await enqueue([
        { recipients: [task.assignedTo], payload: { event: "completion_approved", dedupeKey: sub.sid, scheduleId: task._id, title: "Task completion approved", message: `Your completion of "${task.title}" was approved.` } },
        { recipients: [task.createdBy], payload: { event: "completion_approved", dedupeKey: sub.sid, scheduleId: task._id, title: "Task completed", message: `"${task.title}" was completed.` } },
      ], { session, undo, step: ctx.step });
      return { id: updated._id, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.json(await loadOne(out.id));
  } catch (err) {
    console.error("[schedules PATCH /:id/approve-completion]", err);
    res.status(500).json({ message: "The approval could not be saved, so the task is unchanged. Please try again." });
  }
});

// PATCH /schedules/:id/reject-completion  { reason }  -return it for correction.
// FSR-SCH-011: same reviewers as approval, and a 3-500 character reason is
// required. The task stays Pending, the assignee is notified with the reason,
// and the submission is kept in submissionLog (and in the audit trail).
router.patch("/:id/reject-completion", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    if (!canReviewCompletion(req.actor)) return res.status(403).json({ message: "Only a Super Admin can return a completion for correction." });
    const reason = checkReason(req.body?.reason);
    if (reason.error) return res.status(400).json({ message: reason.error, errors: { reason: reason.error } });

    const out = await atomic(res, async (session, undo, ctx) => {
      const task = await Schedule.findById(req.params.id, null, so(session));
      if (!task) throw new Abort(404, { message: "Schedule not found." });
      if (task.status !== "pending" || !task.awaitingApproval || !task.submission) {
        throw new Abort(409, { message: "This task has no completion awaiting approval." });
      }
      if (reviewBarredFor(task, req.actor.id)) {
        throw new Abort(403, { message: "You cannot review a task assigned to you. A different Super Admin must review it." });
      }

      const sub = task.submission;
      const rejectedAt = new Date();
      await ctx.step("task_update");
      const updated = await Schedule.findOneAndUpdate(
        { _id: task._id, status: "pending", awaitingApproval: true, "submission.sid": sub.sid },
        {
          $set: { awaitingApproval: false, submission: null },
          $push: {
            submissionLog: {
              submissionId: sub.sid, submittedBy: sub.by, submittedAt: sub.at, note: sub.note,
              rejectedBy: req.actor.id, rejectedAt, reason: reason.value,
            },
          },
        },
        { new: true, ...so(session) }
      );
      if (!updated) throw new Abort(409, { message: "This submission was already decided by someone else." });
      if (undo) undo.push(rawRestore(task._id, { awaitingApproval: true, submission: sub.toObject(), submissionLog: task.toObject().submissionLog ?? [], updatedAt: task.updatedAt }));

      await recordAudit({
        schedule: task._id, event: "completion_returned", actor: actorRef(req), reason: reason.value,
        details: { submissionId: String(sub.sid), submittedAt: sub.at, submittedBy: String(sub.by), returnedAt: rejectedAt },
      }, { session, undo, step: ctx.step });

      const outboxId = await enqueue([{
        recipients: [task.assignedTo],
        payload: {
          event: "completion_rejected", dedupeKey: sub.sid, scheduleId: task._id,
          title: "Task completion sent back", message: `Your completion of "${task.title}" was returned for correction. Reason: ${reason.value}`,
        },
      }], { session, undo, step: ctx.step });
      return { id: updated._id, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.json(await loadOne(out.id));
  } catch (err) {
    console.error("[schedules PATCH /:id/reject-completion]", err);
    res.status(500).json({ message: "The return could not be saved, so the task is unchanged. Please try again." });
  }
});

// ── Corrections (FSR-SCH-009) ────────────────────────────────────────────────
// POST /schedules/:id/corrections  { reason, baseVersion, title?, description?, dueDate?, assignedTo? }
// An Admin or Super Admin proposes an edit and/or reassignment of a PENDING
// task. Nothing changes yet: a different Super Admin has to approve it.
// NFSR-SCH-008: the body may carry ONLY those fields (plus the confirm flags);
// status, creator, completion and archive fields are refused with a message, and
// every value must be the right plain type.
router.post("/:id/corrections", adminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    if (!isPlainObject(req.body)) return res.status(400).json({ message: "Send the correction as a JSON object." });
    const body = req.body;

    const notAllowed = forbiddenCorrectionFields(body);
    if (notAllowed.length) {
      const errors = Object.fromEntries(notAllowed.map((f) => [f, "This field cannot be set here."]));
      return res.status(400).json({ message: `These fields cannot be set in a correction: ${notAllowed.join(", ")}.`, errors });
    }

    const errors = {}; // field name -> message (FSR-SCH-032: field-level messages)
    const reason = checkReason(body.reason);
    if (reason.error) errors.reason = reason.error;

    // FSR-SCH-035: the task must still be the version the person opened.
    if (body.baseVersion === undefined || body.baseVersion === null) {
      return res.status(400).json({ message: "The task version is missing. Reload the task and try again." });
    }
    if (typeof body.baseVersion !== "number" || !Number.isFinite(body.baseVersion)) {
      return res.status(400).json({ message: "The task version must be a number. Reload the task and try again." });
    }
    const baseVersion = body.baseVersion;

    const out = await atomic(res, async (session, undo, ctx) => {
      const task = await Schedule.findById(req.params.id, null, so(session));
      if (!task) throw new Abort(404, { message: "Schedule not found." });
      if (task.status !== "pending" || task.archivedAt) {
        throw new Abort(409, { message: "Only Pending tasks can be corrected. Completed and Cancelled tasks cannot be edited or reassigned." });
      }
      if (baseVersion !== versionOf(task)) {
        throw new Abort(409, {
          conflict: true, version: versionOf(task),
          message: "This task was changed after you opened it. Reload it to see the latest values, then make your correction again.",
        });
      }

      const before = {};
      const after = {};
      const currentDue = dueKeyOf(task.dueDate);

      if (body.title !== undefined) {
        const v = checkTitle(body.title);
        if (v.error) errors.title = v.error;
        else if (v.value !== task.title) { before.title = task.title; after.title = v.value; }
      }
      if (body.description !== undefined) {
        const v = readOptionalText(body.description, TEXT_MAX, "Description");
        if (v.error) errors.description = v.error;
        else if (v.value !== (task.description || "")) { before.description = task.description || ""; after.description = v.value; }
      }
      if (body.dueDate !== undefined) {
        const key = typeof body.dueDate === "string" ? parseDateKey(body.dueDate) : null;
        if (!key) errors.dueDate = "Enter a valid due date (YYYY-MM-DD).";
        // An unchanged due date is never re-checked, so a task that is already
        // past due can still have its other fields edited.
        else if (key !== currentDue) {
          const v = checkDue(key);
          if (v.error) errors.dueDate = v.error;
          else { before.dueDate = currentDue; after.dueDate = v.value; }
        }
      }
      if (body.assignedTo !== undefined) {
        // FSR-SCH-033: the current assignee is not a valid new assignee.
        if (isObjectIdString(body.assignedTo) && body.assignedTo === String(task.assignedTo)) {
          errors.assignedTo = "This task is already assigned to that person. Pick someone else.";
        } else {
          const v = await checkAssignee(body.assignedTo, session);
          if (v.error) errors.assignedTo = v.error;
          else { before.assignedTo = String(task.assignedTo); after.assignedTo = v.value; }
        }
      }

      if (Object.keys(errors).length) throw new Abort(400, { message: Object.values(errors)[0], errors });

      const changed = Object.keys(after);
      if (changed.length) {
        // FSR-SCH-005 / 031: warn about a duplicate or a non-working-day deadline.
        const warnings = await collectWarnings({
          title: after.title ?? task.title, assignedTo: after.assignedTo ?? String(task.assignedTo),
          dueKey: after.dueDate ?? currentDue, excludeId: task._id,
          checkDuplicate: ["title", "assignedTo", "dueDate"].some((k) => k in after), checkDay: "dueDate" in after,
          confirmDuplicate: body.confirmDuplicate === true, confirmNonWorkingDay: body.confirmNonWorkingDay === true,
        });
        if (warnings.length) throw new Abort(409, { needsConfirmation: true, warnings, message: warnings.map((w) => w.message).join(" ") });
      }
      if (!changed.length) throw new Abort(400, { message: "Nothing would change. Edit at least one field or pick a different person." });

      const kinds = [];
      if (changed.some((k) => k !== "assignedTo")) kinds.push("edit");
      if (changed.includes("assignedTo")) kinds.push("reassign");

      await ctx.step("claim");
      let correction;
      try {
        [correction] = await ScheduleCorrection.create([{
          schedule: task._id, proposedBy: req.actor.id, reason: reason.value, kinds, before, after, baseVersion,
          confirmedDuplicate: body.confirmDuplicate === true, confirmedNonWorkingDay: body.confirmNonWorkingDay === true,
        }], so(session));
      } catch (err) {
        if (err?.code === 11000) throw new Abort(409, { message: "This task already has a correction waiting for approval." });
        throw err;
      }
      if (undo) undo.push(() => ScheduleCorrection.deleteOne({ _id: correction._id }));

      await recordAudit({
        schedule: task._id, event: "correction_proposed", actor: actorRef(req), reason: reason.value,
        details: { correctionId: String(correction._id), kinds, before, after, baseVersion },
      }, { session, undo, step: ctx.step });

      const supers = await User.find({ role: "superadmin", ...ELIGIBLE }).select("_id");
      const outboxId = await enqueue([{
        recipients: supers.map((u) => u._id).filter((id) => String(id) !== req.actor.id),
        payload: {
          event: "correction_requested", dedupeKey: correction._id, scheduleId: task._id,
          title: "Task correction awaiting approval", message: `${req.actor.name} proposed a change to "${task.title}": ${reason.value}`,
        },
      }], { session, undo, step: ctx.step });
      return { correction, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.status(201).json(out.correction);
  } catch (err) {
    console.error("[schedules POST /:id/corrections]", err);
    res.status(500).json({ message: "The correction could not be saved, so nothing was sent. Please try again." });
  }
});

const markStale = (id, why) =>
  ScheduleCorrection.updateOne({ _id: id, status: { $in: ["proposed", "approved"] } }, { $set: { status: "stale", staleReason: why } });

// PATCH /schedules/:id/corrections/:cid/approve
// A Super Admin who is NOT the proposer (and, NFSR-SCH-008, not the person the task
// is assigned to or being assigned to - the review must be independent).
// Everything is checked again against the task as it is now: still Pending, still
// the SAME VERSION the proposer opened, values unchanged, assignee still eligible,
// date not past. If anything moved, the correction is marked stale and the task is
// left exactly as it was.
// The task update, the history row, the audit rows and the outbox messages commit
// as one unit (NFSR-SCH-001). The people are notified AFTER the commit, and a
// failure to notify never undoes the saved correction.
router.patch("/:id/corrections/:cid/approve", superAdminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id) || !isObjectIdString(req.params.cid)) {
      return res.status(400).json({ message: "Invalid id." });
    }

    const result = await atomic(res, async (session, undo, ctx) => {
      const reg = (fn) => { if (undo) undo.push(fn); };
      const stale = (why) =>
        new Abort(409, { message: `This correction is out of date and was not applied: ${why}`, stale: true, why });

      const corr = await ScheduleCorrection.findOne({ _id: req.params.cid, schedule: req.params.id }, null, so(session));
      if (!corr) throw new Abort(404, { message: "Correction not found." });
      if (corr.status !== "proposed") throw new Abort(409, { message: `This correction is already ${corr.status}.` });
      if (String(corr.proposedBy) === req.actor.id) {
        throw new Abort(403, { message: "You cannot approve your own correction. A different Super Admin must approve it." });
      }

      const task = await Schedule.findById(req.params.id, null, so(session));
      if (!task) throw new Abort(404, { message: "Schedule not found." });
      if (task.status !== "pending") throw stale("the task is no longer Pending.");
      if (String(task.assignedTo) === req.actor.id || corr.after?.assignedTo === req.actor.id) {
        throw new Abort(403, { message: "You cannot approve a change to a task assigned to you, or that would assign it to you. A different Super Admin must approve it." });
      }
      if (versionOf(task) !== corr.baseVersion) throw stale("the task was changed after this correction was proposed.");

      const { before, after } = corr;
      if (after.title !== undefined) {
        if (task.title !== before.title) throw stale("the title changed since this was proposed.");
        const v = checkTitle(after.title); if (v.error) throw stale(v.error);
      }
      if (after.description !== undefined) {
        if ((task.description || "") !== (before.description || "")) throw stale("the description changed since this was proposed.");
        const v = readOptionalText(after.description, TEXT_MAX, "Description"); if (v.error) throw stale(v.error);
      }
      if (after.dueDate !== undefined) {
        if (dueKeyOf(task.dueDate) !== before.dueDate) throw stale("the due date changed since this was proposed.");
        const v = checkDue(after.dueDate); if (v.error) throw stale(v.error);
      }
      if (after.assignedTo !== undefined) {
        if (String(task.assignedTo) !== before.assignedTo) throw stale("the assignee changed since this was proposed.");
        const v = await checkAssignee(after.assignedTo, session); if (v.error) throw stale(v.error); // eligibility, re-checked now
      }

      // Warnings must have been confirmed by the proposer (FSR-SCH-005 / 031).
      // Checked again now, because other tasks and the calendar may have moved.
      if (["title", "assignedTo", "dueDate"].some((k) => after[k] !== undefined) && !corr.confirmedDuplicate) {
        const dups = await findDuplicates({
          title: after.title ?? task.title, assignedTo: after.assignedTo ?? String(task.assignedTo),
          dueKey: after.dueDate ?? dueKeyOf(task.dueDate), excludeId: task._id, session,
        });
        if (dups.length) throw stale("a matching Pending task now exists and the duplicate was not confirmed.");
      }
      if (after.dueDate !== undefined && !corr.confirmedNonWorkingDay) {
        const st = dayStatus(after.dueDate);
        if (!st.working) throw stale(`the new due date is ${st.reason} and was not confirmed.`);
      }

      // 1. Claim the correction, so two reviewers can't both apply it.
      await ctx.step("claim");
      const historyId = new mongoose.Types.ObjectId();
      const claimed = await ScheduleCorrection.findOneAndUpdate(
        { _id: corr._id, status: "proposed" },
        { $set: { status: "approved", reviewedBy: req.actor.id, reviewedAt: new Date(), historyId } },
        { new: true, ...so(session) }
      );
      if (!claimed) throw new Abort(409, { message: "This correction was already decided by someone else." });
      reg(() => ScheduleCorrection.updateOne({ _id: corr._id, status: "approved" }, { $set: { status: "proposed", reviewedBy: null, reviewedAt: null, historyId: null } }));

      // 2. Update the task. The match pins the exact version we just validated,
      //    so a concurrent change makes this find nothing instead of overwriting.
      const set = {};
      const restore = {};
      const match = { _id: task._id, status: "pending", updatedAt: task.updatedAt ?? { $exists: false } };
      const push = {};
      const update = { $set: set };
      if (after.title !== undefined) { set.title = after.title; restore.title = task.title; }
      if (after.description !== undefined) { set.description = after.description; restore.description = task.description ?? ""; }
      let revisedDeadline = null;
      if (after.dueDate !== undefined) {
        set.dueDate = noonUtc(after.dueDate);
        set.deadlineAt = endOfBusinessDay(after.dueDate);
        restore.dueDate = task.dueDate; restore.deadlineAt = task.deadlineAt;
        // FSR-SCH-013: keep the original deadline and add the revised one. A task
        // made before deadline history existed has its current deadline saved first.
        const revised = {
          dueDate: set.dueDate, deadlineAt: set.deadlineAt, effectiveFrom: new Date(),
          setBy: req.actor.id, reason: corr.reason, correction: corr._id,
        };
        const oldHistory = task.toObject().deadlineHistory ?? [];
        const effective = effectiveDeadlineHistory(task.toObject());
        if (oldHistory.length) push.deadlineHistory = revised;
        else set.deadlineHistory = [...effective, revised];
        restore.deadlineHistory = oldHistory;
        revisedDeadline = {
          originalDeadlineAt: effective[0].deadlineAt, originalDueDate: dueKeyOf(effective[0].dueDate),
          previousDeadlineAt: task.deadlineAt ?? effective[effective.length - 1].deadlineAt, previousDueDate: before.dueDate,
          revisedDeadlineAt: set.deadlineAt, revisedDueDate: after.dueDate,
        };
      }
      let pushedLog = null;
      let clearedSubmission = null;
      if (after.assignedTo !== undefined) {
        set.assignedTo = after.assignedTo;
        restore.assignedTo = task.assignedTo;
        // FSR-SCH-033: a reassignment clears "Awaiting approval"; the earlier
        // submission stays in the task's submission history.
        if (task.awaitingApproval && task.submission) {
          const sub = task.submission;
          set.awaitingApproval = false;
          set.submission = null;
          restore.awaitingApproval = true; restore.submission = sub;
          clearedSubmission = sub;
          pushedLog = {
            submissionId: sub.sid, submittedBy: sub.by, submittedAt: sub.at, note: sub.note,
            rejectedBy: null, rejectedAt: new Date(), reason: "Task was reassigned to another person.",
          };
          push.submissionLog = pushedLog;
        }
      }
      if (Object.keys(push).length) update.$push = push;
      await ctx.step("task_update");
      const applied = await Schedule.findOneAndUpdate(match, update, { new: true, ...so(session) });
      if (!applied) throw stale("the task changed while it was being approved.");
      reg(() => Schedule.updateOne(
        { _id: task._id, updatedAt: applied.updatedAt },
        {
          $set: { ...restore, updatedAt: task.updatedAt },
          ...(pushedLog ? { $pull: { submissionLog: { submissionId: pushedLog.submissionId, reason: pushedLog.reason } } } : {}),
        },
        { timestamps: false }
      ));

      // 3. History row (FSR-SCH-034): who, when, why, and old -> new for every changed field.
      const nameQ = (id) => User.findById(id).select("firstName surname").session(session ?? null);
      const [oldU, newU, actorU] = await Promise.all([
        nameQ(task.assignedTo), nameQ(applied.assignedTo), nameQ(corr.proposedBy),
      ]);
      const reassigned = after.assignedTo !== undefined;
      const changes = Object.keys(after).map((field) => ({
        field, from: before[field], to: after[field],
        fromLabel: field === "assignedTo" ? nameOf(oldU) : "", toLabel: field === "assignedTo" ? nameOf(newU) : "",
      }));
      const when = new Date();
      await ctx.step("history");
      reg(() => ScheduleHistory.collection.deleteOne({ _id: historyId })); // fallback only; bypasses the append-only guard on purpose
      await ScheduleHistory.create([{
        _id: historyId, schedule: task._id, correction: corr._id, kinds: corr.kinds,
        actedBy: { id: corr.proposedBy, name: nameOf(actorU) },
        approvedBy: { id: req.actor.id, name: req.actor.name },
        reason: corr.reason, proposedAt: corr.createdAt, at: when, changes,
        previousAssignee: reassigned ? { id: task.assignedTo, name: nameOf(oldU) } : null,
        newAssignee: reassigned ? { id: applied.assignedTo, name: nameOf(newU) } : null,
      }], so(session));

      // 4. Audit rows (NFSR-SCH-009): the applied correction with its original and
      //    revised deadline, and the submission it cleared (if any).
      const auditRows = [{
        schedule: task._id, event: "correction_applied", actor: actorRef(req), reason: corr.reason, at: when,
        details: {
          correctionId: String(corr._id), historyId: String(historyId), kinds: corr.kinds, before, after,
          proposedBy: { id: String(corr.proposedBy), name: nameOf(actorU) },
          ...(revisedDeadline ? { deadline: revisedDeadline } : {}),
          ...(reassigned ? { previousAssignee: { id: String(task.assignedTo), name: nameOf(oldU) }, newAssignee: { id: String(applied.assignedTo), name: nameOf(newU) } } : {}),
        },
      }];
      if (clearedSubmission) {
        auditRows.push({
          schedule: task._id, event: "submission_cleared", actor: actorRef(req), reason: "Task was reassigned to another person.", at: when,
          details: { submissionId: String(clearedSubmission.sid), submittedAt: clearedSubmission.at, submittedBy: String(clearedSubmission.by) },
        });
      }
      await recordAudit(auditRows, { session, undo, step: ctx.step });

      // 5. Messages go to the outbox in the same save. The previous assignee has
      //    lost access, so their message carries no task details (FSR-SCH-029).
      const oldId = String(task.assignedTo);
      const newId = String(applied.assignedTo);
      const outboxId = await enqueue([{
        recipients: [...new Set([oldId, newId])],
        payload: {
          event: "correction_applied", dedupeKey: corr._id, scheduleId: task._id,
          title: (id) => (!reassigned ? "Task updated" : id === oldId ? "Task reassigned" : "Task assigned to you"),
          message: (id) => {
            if (!reassigned) return `"${applied.title}" was updated. Reason: ${corr.reason}`;
            if (id === oldId) return "A task that was assigned to you has been reassigned. You no longer have access to it.";
            return `"${applied.title}" was reassigned to you from ${nameOf(oldU)}. Reason: ${corr.reason}`;
          },
          public: (id) => reassigned && id === oldId,
        },
      }], { session, undo, step: ctx.step });

      return { applied, claimed, outboxId };
    }, async (err) => {
      // The correction is out of date: record that, and leave the task exactly as it was.
      if (err.body?.stale) await markStale(req.params.cid, err.body.why);
    });
    if (!result) return;
    // After the commit. A failure here is retried by the scheduler and never touches the saved correction.
    await deliver(result.outboxId);
    res.json({ schedule: await loadOne(result.applied._id), correction: result.claimed });
  } catch (err) {
    console.error("[schedules PATCH corrections approve]", err);
    res.status(500).json({ message: "The correction could not be saved, so nothing was changed. Please try again." });
  }
});

// PATCH /schedules/:id/corrections/:cid/reject  { note? }
// A Super Admin turns the proposal down. The task is left exactly as it was.
router.patch("/:id/corrections/:cid/reject", superAdminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id) || !isObjectIdString(req.params.cid)) {
      return res.status(400).json({ message: "Invalid id." });
    }
    const note = readOptionalText(req.body?.note, TEXT_MAX, "Note");
    if (note.error) return res.status(400).json({ message: note.error });

    const out = await atomic(res, async (session, undo, ctx) => {
      await ctx.step("claim");
      const claimed = await ScheduleCorrection.findOneAndUpdate(
        { _id: req.params.cid, schedule: req.params.id, status: "proposed" },
        { $set: { status: "rejected", reviewedBy: req.actor.id, reviewedAt: new Date(), reviewNote: note.value } },
        { new: true, ...so(session) }
      );
      if (!claimed) {
        const exists = await ScheduleCorrection.exists({ _id: req.params.cid, schedule: req.params.id }).session(session ?? null);
        throw exists
          ? new Abort(409, { message: "This correction was already decided." })
          : new Abort(404, { message: "Correction not found." });
      }
      if (undo) undo.push(() => ScheduleCorrection.updateOne({ _id: claimed._id }, { $set: { status: "proposed", reviewedBy: null, reviewedAt: null, reviewNote: "" } }));
      const task = await Schedule.findById(req.params.id, null, so(session)).select("title");

      await recordAudit({
        schedule: claimed.schedule, event: "correction_rejected", actor: actorRef(req), reason: note.value,
        details: { correctionId: String(claimed._id), proposedBy: String(claimed.proposedBy), before: claimed.before, after: claimed.after },
      }, { session, undo, step: ctx.step });

      const outboxId = await enqueue([{
        recipients: [claimed.proposedBy],
        payload: {
          event: "correction_rejected", dedupeKey: claimed._id, scheduleId: claimed.schedule,
          title: "Task correction rejected", message: `Your proposed change to "${task?.title ?? "a task"}" was rejected.`,
        },
      }], { session, undo, step: ctx.step });
      return { claimed, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.json(out.claimed);
  } catch (err) {
    console.error("[schedules PATCH corrections reject]", err);
    res.status(500).json({ message: "The decision could not be saved, so nothing changed. Please try again." });
  }
});

// ── Cancellation: request → second Super Admin approves (FSR-SCH-014) ────────
// Only a Pending task (including one awaiting approval) can be cancelled. Any
// submission is kept on the task. Cancelling needs two different Super Admins.

// POST /schedules/:id/cancellation  { reason, confirmed: true }
router.post("/:id/cancellation", superAdminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    const reason = checkReason(req.body?.reason);
    if (reason.error) return res.status(400).json({ message: reason.error, errors: { reason: reason.error } });

    const out = await atomic(res, async (session, undo, ctx) => {
      requireConfirmed(req, "request this cancellation");
      const task = await Schedule.findById(req.params.id, null, so(session));
      if (!task) throw new Abort(404, { message: "Schedule not found." });
      if (task.status !== "pending") {
        throw new Abort(409, { message: "Only Pending tasks can be cancelled. Completed and Cancelled tasks are final." });
      }

      await ctx.step("claim");
      let request;
      try {
        [request] = await ScheduleCancellation.create([{ schedule: task._id, requestedBy: req.actor.id, reason: reason.value }], so(session));
      } catch (err) {
        if (err?.code === 11000) throw new Abort(409, { message: "This task already has a cancellation request waiting for approval." });
        throw err;
      }
      if (undo) undo.push(() => ScheduleCancellation.deleteOne({ _id: request._id }));

      await recordAudit({
        schedule: task._id, event: "cancellation_requested", actor: actorRef(req), reason: reason.value,
        details: { cancellationId: String(request._id) },
      }, { session, undo, step: ctx.step });

      const outboxId = await enqueue([{
        recipients: await reviewerIds(req.actor.id),
        payload: {
          event: "cancellation_requested", dedupeKey: request._id, scheduleId: task._id,
          title: "Task cancellation awaiting approval", message: `${req.actor.name} asked to cancel "${task.title}": ${reason.value}`,
        },
      }], { session, undo, step: ctx.step });
      return { request, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.status(201).json(out.request);
  } catch (err) {
    console.error("[schedules POST /:id/cancellation]", err);
    res.status(500).json({ message: "The request could not be saved, so nothing was sent. Please try again." });
  }
});

// PATCH /schedules/:id/cancellation/:cid/approve  { confirmed: true }
// A Super Admin who is NOT the requester (and not the task's assignee, NFSR-SCH-008).
// Checked again against the task as it is now; if it is no longer Pending the
// request is marked stale. Claim, cancel, audit and messages are one atomic save, so
// a failure half-way can never leave a request "approved" for a task that is still
// Pending (NFSR-SCH-001).
router.patch("/:id/cancellation/:cid/approve", superAdminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id) || !isObjectIdString(req.params.cid)) {
      return res.status(400).json({ message: "Invalid id." });
    }
    const out = await atomic(res, async (session, undo, ctx) => {
      const request = await ScheduleCancellation.findOne({ _id: req.params.cid, schedule: req.params.id }, null, so(session));
      if (!request) throw new Abort(404, { message: "Cancellation request not found." });
      if (request.status !== "proposed") throw new Abort(409, { message: `This cancellation request is already ${request.status}.` });
      if (String(request.requestedBy) === req.actor.id) {
        throw new Abort(403, { message: "You cannot approve your own cancellation request. A different Super Admin must approve it." });
      }
      requireConfirmed(req, "approve this cancellation");

      const task = await Schedule.findById(req.params.id, null, so(session));
      if (!task) throw new Abort(404, { message: "Schedule not found." });
      const staleAbort = (why) => new Abort(409, { message: `This cancellation request is out of date and was not applied: ${why}`, stale: true, why });
      if (task.status !== "pending") throw staleAbort("the task is no longer Pending.");
      if (String(task.assignedTo) === req.actor.id) {
        throw new Abort(403, { message: "You cannot approve the cancellation of a task assigned to you. A different Super Admin must approve it." });
      }

      // Claim the request first, so two reviewers can't both apply it.
      await ctx.step("claim");
      const reviewedAt = new Date();
      const claimed = await ScheduleCancellation.findOneAndUpdate(
        { _id: request._id, status: "proposed" },
        { $set: { status: "approved", reviewedBy: req.actor.id, reviewedAt } },
        { new: true, ...so(session) }
      );
      if (!claimed) throw new Abort(409, { message: "This cancellation request was already decided by someone else." });
      if (undo) undo.push(() => ScheduleCancellation.updateOne({ _id: request._id }, { $set: { status: "proposed", reviewedBy: null, reviewedAt: null } }));

      // Only a still-Pending task matches, so a completion approved in the meantime wins.
      // The submission (if any) is deliberately left in place.
      await ctx.step("task_update");
      const updated = await Schedule.findOneAndUpdate(
        { _id: task._id, status: "pending" },
        {
          $set: {
            status: "cancelled", awaitingApproval: false,
            cancelledAt: claimed.reviewedAt, cancelledBy: req.actor.id,
            cancellationReason: request.reason, cancellationRequestedBy: request.requestedBy,
          },
        },
        { new: true, ...so(session) }
      );
      if (!updated) throw staleAbort("the task changed while it was being approved.");
      if (undo) undo.push(rawRestore(task._id, {
        status: "pending", awaitingApproval: !!task.awaitingApproval, cancelledAt: null, cancelledBy: null,
        cancellationReason: "", cancellationRequestedBy: null, updatedAt: task.updatedAt,
      }));

      // A correction that was still open can no longer apply.
      await ScheduleCorrection.updateMany(
        { schedule: task._id, status: "proposed" },
        { $set: { status: "stale", staleReason: "the task was cancelled." } }, so(session)
      );
      if (undo) undo.push(() => ScheduleCorrection.updateMany({ schedule: task._id, staleReason: "the task was cancelled." }, { $set: { status: "proposed", staleReason: "" } }));

      await recordAudit({
        schedule: task._id, event: "cancellation_approved", actor: actorRef(req), reason: request.reason, at: claimed.reviewedAt,
        details: {
          cancellationId: String(request._id), requestedBy: String(request.requestedBy),
          hadSubmission: !!(task.awaitingApproval && task.submission),
        },
      }, { session, undo, step: ctx.step });

      // Tell the assigned staff, the task's creator and the Super Admin who asked.
      // FSR-SCH-026: anyone who is also the assignee or the requester already has one.
      const submissionKept = task.awaitingApproval && task.submission ? " Your submission has been kept on the record." : "";
      const outboxId = await enqueue([
        { recipients: [task.assignedTo], payload: { event: "cancellation_approved", dedupeKey: request._id, scheduleId: task._id, title: "Task cancelled", message: `"${task.title}" was cancelled. Reason: ${request.reason}${submissionKept}` } },
        { recipients: [task.createdBy].filter((id) => ![String(task.assignedTo), String(request.requestedBy)].includes(String(id))), payload: { event: "cancellation_approved_creator", dedupeKey: request._id, scheduleId: task._id, title: "Task cancelled", message: `"${task.title}" was cancelled. Reason: ${request.reason}` } },
        { recipients: [request.requestedBy].filter((id) => String(id) !== String(task.assignedTo)), payload: { event: "cancellation_approved_requester", dedupeKey: request._id, scheduleId: task._id, title: "Cancellation approved", message: `Your request to cancel "${task.title}" was approved.` } },
      ], { session, undo, step: ctx.step });
      return { id: updated._id, claimed, outboxId };
    }, async (err) => {
      if (err.body?.stale) {
        await ScheduleCancellation.updateOne({ _id: req.params.cid, status: { $in: ["proposed", "approved"] } }, { $set: { status: "stale", staleReason: err.body.why } });
      }
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.json({ schedule: await loadOne(out.id), cancellation: out.claimed });
  } catch (err) {
    console.error("[schedules PATCH cancellation approve]", err);
    res.status(500).json({ message: "The cancellation could not be saved, so the task is unchanged. Please try again." });
  }
});

// PATCH /schedules/:id/cancellation/:cid/reject  { note? }
// A Super Admin turns the request down. The task is left exactly as it was.
router.patch("/:id/cancellation/:cid/reject", superAdminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id) || !isObjectIdString(req.params.cid)) {
      return res.status(400).json({ message: "Invalid id." });
    }
    const note = readOptionalText(req.body?.note, TEXT_MAX, "Note");
    if (note.error) return res.status(400).json({ message: note.error });

    const out = await atomic(res, async (session, undo, ctx) => {
      await ctx.step("claim");
      const claimed = await ScheduleCancellation.findOneAndUpdate(
        { _id: req.params.cid, schedule: req.params.id, status: "proposed" },
        { $set: { status: "rejected", reviewedBy: req.actor.id, reviewedAt: new Date(), reviewNote: note.value } },
        { new: true, ...so(session) }
      );
      if (!claimed) {
        const exists = await ScheduleCancellation.exists({ _id: req.params.cid, schedule: req.params.id }).session(session ?? null);
        throw exists
          ? new Abort(409, { message: "This cancellation request was already decided." })
          : new Abort(404, { message: "Cancellation request not found." });
      }
      if (undo) undo.push(() => ScheduleCancellation.updateOne({ _id: claimed._id }, { $set: { status: "proposed", reviewedBy: null, reviewedAt: null, reviewNote: "" } }));
      const task = await Schedule.findById(req.params.id, null, so(session)).select("title");

      await recordAudit({
        schedule: claimed.schedule, event: "cancellation_rejected", actor: actorRef(req), reason: note.value,
        details: { cancellationId: String(claimed._id), requestedBy: String(claimed.requestedBy) },
      }, { session, undo, step: ctx.step });

      const outboxId = String(claimed.requestedBy) !== req.actor.id
        ? await enqueue([{
          recipients: [claimed.requestedBy],
          payload: {
            event: "cancellation_rejected", dedupeKey: claimed._id, scheduleId: claimed.schedule,
            title: "Cancellation request rejected", message: `Your request to cancel "${task?.title ?? "a task"}" was rejected.`,
          },
        }], { session, undo, step: ctx.step })
        : null;
      return { claimed, outboxId };
    });
    if (!out) return;
    await deliver(out.outboxId);
    res.json(out.claimed);
  } catch (err) {
    console.error("[schedules PATCH cancellation reject]", err);
    res.status(500).json({ message: "The decision could not be saved, so nothing changed. Please try again." });
  }
});

// ── test-only fault injection (NFSR-SCH-001) ─────────────────────────────────
// Exists ONLY when the server is started with SCHEDULE_FAULT_INJECTION=1 (the
// integration tests do; nothing else should). PUT { step, times? } makes the next
// write at that step fail; PUT { step: null } clears it.
if (faultInjectionEnabled) {
  router.put("/__fault", superAdminOnly, (req, res) => {
    armFault(req.body?.step ?? null, Number.isInteger(req.body?.times) ? req.body.times : 1);
    res.json({ armed: currentFault() });
  });
}

export default router;

import express from "express";
import mongoose from "mongoose";
import Schedule, { TITLE_MIN, TITLE_MAX, TEXT_MAX, REASON_MIN } from "../models/Schedule.js";
import ScheduleCorrection from "../models/ScheduleCorrection.js";
import Notification from "../models/Notification.js";
import User from "../models/User.js";
import { verifyToken } from "../middleware/auth.js";
import { isObjectIdString } from "../utils/normalize.js";
import { COMPLETED_RETENTION_DAYS } from "../jobs/archiveSchedules.js";
import { businessTodayKey, parseDateKey, endOfBusinessDay, BUSINESS_TIMEZONE } from "../utils/businessTime.js";

const router = express.Router();
const DAY_MS = 24 * 60 * 60 * 1000;
const noonUtc = (key) => new Date(`${key}T12:00:00.000Z`);

// ── who is calling ───────────────────────────────────────────────────────────
// Every route needs a valid login. The caller is re-read from the database so a
// person who was deactivated (or never approved) loses access straight away,
// whatever their old token says. Role checks use this fresh role.
const loadActor = async (req, res, next) => {
  try {
    const user = await User.findById(req.userId).select("role isApproved isActive email firstName surname");
    if (!user || !user.isApproved || user.isActive === false) {
      return res.status(403).json({ message: "Access denied." });
    }
    req.actor = { id: String(user._id), role: user.role, email: user.email };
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

router.use(verifyToken, loadActor);

// ── shared pieces ────────────────────────────────────────────────────────────
// Eligible assignee = approved AND not deactivated (FSR-SCH-003).
const ELIGIBLE = { isApproved: true, isActive: { $ne: false } };

const populateSchedule = (query) =>
  query
    .populate("assignedTo", "firstName surname")
    .populate("createdBy", "firstName surname")
    .populate("completedBy", "firstName surname")
    .populate("submission.by", "firstName surname");

const dueKeyOf = (due) => new Date(due).toISOString().slice(0, 10);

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
  return o;
};

const loadOne = async (id) => {
  const doc = await populateSchedule(Schedule.findById(id));
  return doc ? toClient(doc) : null;
};

// Field validators, shared by create and by corrections (FSR-SCH-002/003/004).
const checkTitle = (v) => {
  const t = typeof v === "string" ? v.trim() : "";
  return t.length < TITLE_MIN || t.length > TITLE_MAX
    ? { error: `Title must be ${TITLE_MIN} to ${TITLE_MAX} characters.` }
    : { value: t };
};
const readOptionalText = (value, max, label) => {
  if (value === undefined || value === null) return { value: "" };
  if (typeof value !== "string") return { error: `${label} must be text.` };
  const clean = value.trim();
  return clean.length > max ? { error: `${label} must be ${max} characters or less.` } : { value: clean };
};
const checkAssignee = async (v) => {
  if (!isObjectIdString(v)) return { error: "Choose a valid person to assign this to." };
  const u = await User.findOne({ _id: v, ...ELIGIBLE }).select("_id");
  return u ? { value: String(u._id) } : { error: "The person you picked could not be found, is not approved, or has been deactivated." };
};
const checkDue = (v) => {
  const key = parseDateKey(v);
  if (!key) return { error: "Enter a valid due date (YYYY-MM-DD)." };
  if (key < businessTodayKey()) return { error: "Due date cannot be in the past." };
  return { value: key };
};
const checkReason = (v) => {
  const t = typeof v === "string" ? v.trim() : "";
  return t.length < REASON_MIN || t.length > TEXT_MAX
    ? { error: `A reason of ${REASON_MIN} to ${TEXT_MAX} characters is required.` }
    : { value: t };
};

// ── reviewers + notifications ────────────────────────────────────────────────
// Only Super Admins review completions and corrections.
const canReviewCompletion = (actor) => actor.role === "superadmin";

// Eligible reviewers for a completion: every active Super Admin except the
// person who submitted it.
const reviewerIds = async (excludeId) => {
  const supers = await User.find({ role: "superadmin", ...ELIGIBLE }).select("_id");
  return supers.map((u) => String(u._id)).filter((id) => id !== String(excludeId));
};

// Writes one notification per recipient. The unique index drops repeats, so
// retrying (or a double submit) never notifies anyone twice. A notification
// failure is logged and never fails the request that caused it.
const notify = async (recipients, { event, dedupeKey, scheduleId, title, message }) => {
  const unique = [...new Set(recipients.map(String))];
  if (!unique.length) return;
  const docs = unique.map((recipient) => ({
    recipient, event, dedupeKey: String(dedupeKey), schedule: scheduleId,
    title, message, link: `/schedule?task=${scheduleId}`,
  }));
  try {
    await Notification.insertMany(docs, { ordered: false });
  } catch (err) {
    const dupOnly = err?.code === 11000 || (err?.writeErrors?.length && err.writeErrors.every((w) => w.code === 11000 || w.err?.code === 11000));
    if (!dupOnly) console.error("[schedules notify]", err);
  }
};

const nameOf = (u) => (u ? `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() : "someone");

// ── GET /schedules/config ────────────────────────────────────────────────────
router.get("/config", (req, res) => {
  try {
    res.json({
      timezone: BUSINESS_TIMEZONE, today: businessTodayKey(),
      titleMin: TITLE_MIN, titleMax: TITLE_MAX, textMax: TEXT_MAX, reasonMin: REASON_MIN,
      role: req.actor.role,
      canReview: canReviewCompletion(req.actor), // Super Admins only
    });
  } catch (err) {
    console.error("[schedules GET /config]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/assignees -people a task can be assigned to ───────────────
router.get("/assignees", adminOnly, async (req, res) => {
  try {
    const users = await User.find(ELIGIBLE).select("firstName surname email role").sort({ firstName: 1, surname: 1 });
    res.json(users);
  } catch (err) {
    console.error("[schedules GET /assignees]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── GET /schedules/notifications -the caller's own schedule notifications ────
router.get("/notifications", async (req, res) => {
  try {
    const rows = await Notification.find({ recipient: req.actor.id }).sort({ createdAt: -1 }).limit(100);
    res.json(rows);
  } catch (err) {
    console.error("[schedules GET /notifications]", err);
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

// ── GET /schedules -the active list ──────────────────────────────────────────
// FSR-SCH-008: Admins and Super Admins see every active task; any other
// approved person sees ONLY the tasks assigned to them. Active = every pending
// task, plus completed/cancelled ones for 21 days. The cutoff is applied on
// every request, so rows leave on time even if the cleanup job is late.
router.get("/", async (req, res) => {
  try {
    const cutoff = new Date(Date.now() - COMPLETED_RETENTION_DAYS * DAY_MS);
    const active = {
      $or: [
        { status: "pending" },
        { status: "completed", archivedAt: null, completedAt: { $gte: cutoff } },
        { status: "cancelled", archivedAt: null, cancelledAt: { $gte: cutoff } },
      ],
    };
    const filter = isAdminRole(req.actor) ? active : { $and: [active, { assignedTo: req.actor.id }] };
    const rows = await populateSchedule(Schedule.find(filter).sort({ dueDate: 1 }));
    const now = new Date();
    res.json(rows.map((r) => toClient(r, now)));
  } catch (err) {
    console.error("[schedules GET /]", err);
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

// ── POST /schedules -create a schedule (FSR-SCH-001) ─────────────────────────
// Admins and Super Admins only. Body: { title, description?, assignedTo, dueDate }.
// Anything else in the body (status, createdBy, completedAt...) is ignored.
router.post("/", adminOnly, async (req, res) => {
  try {
    const { title, description, assignedTo, dueDate } = req.body ?? {};

    const t = checkTitle(title);
    if (t.error) return res.status(400).json({ message: t.error });
    const d = readOptionalText(description, TEXT_MAX, "Description");
    if (d.error) return res.status(400).json({ message: d.error });
    const a = await checkAssignee(assignedTo);
    if (a.error) return res.status(400).json({ message: a.error });
    const due = checkDue(dueDate);
    if (due.error) return res.status(400).json({ message: due.error });

    const created = await Schedule.create({
      title: t.value,
      description: d.value,
      assignedTo: a.value,
      dueDate: noonUtc(due.value),
      deadlineAt: endOfBusinessDay(due.value),
      createdBy: req.actor.id,
    });
    res.status(201).json(await loadOne(created._id));
  } catch (err) {
    console.error("[schedules POST /]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── Completion: submit → approve / send back (FSR-SCH-010, FSR-SCH-012) ──────

// PATCH /schedules/:id/submit-completion  { note? }
// Only the assignee. The task stays Pending and gets the "awaiting approval"
// flag; reviewers are notified once.
router.patch("/:id/submit-completion", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    const note = readOptionalText(req.body?.note, TEXT_MAX, "Note");
    if (note.error) return res.status(400).json({ message: note.error });

    const existing = await Schedule.findById(req.params.id).select("assignedTo status title");
    if (!existing) return res.status(404).json({ message: "Schedule not found." });
    if (String(existing.assignedTo) !== req.actor.id) {
      return res.status(403).json({ message: "Only the person this task is assigned to can submit it as complete." });
    }

    const submissionId = new mongoose.Types.ObjectId();
    const updated = await Schedule.findOneAndUpdate(
      { _id: req.params.id, status: "pending", assignedTo: req.actor.id, awaitingApproval: { $ne: true } },
      { $set: { awaitingApproval: true, submission: { sid: submissionId, by: req.actor.id, at: new Date(), note: note.value } } },
      { new: true }
    );
    if (!updated) {
      return res.status(409).json({ message: "This task can't be submitted: it is already awaiting approval or is no longer pending." });
    }

    const me = await User.findById(req.actor.id).select("firstName surname");
    await notify(await reviewerIds(req.actor.id), {
      event: "completion_submitted", dedupeKey: submissionId, scheduleId: updated._id,
      title: "Task completion awaiting approval",
      message: `${nameOf(me)} submitted "${updated.title}" as complete.`,
    });

    res.json(await loadOne(updated._id));
  } catch (err) {
    console.error("[schedules PATCH /:id/submit-completion]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// PATCH /schedules/:id/approve-completion  -a reviewer completes the task.
// Super Admins only; never the person who submitted it.
// One atomic update, so the first approval wins and can't be overwritten.
router.patch("/:id/approve-completion", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    if (!canReviewCompletion(req.actor)) return res.status(403).json({ message: "Only a reviewer can approve completion." });

    const task = await Schedule.findById(req.params.id);
    if (!task) return res.status(404).json({ message: "Schedule not found." });
    if (task.status === "completed") return res.status(409).json({ message: "This schedule is already completed." });
    if (task.status !== "pending" || !task.awaitingApproval || !task.submission) {
      return res.status(409).json({ message: "This task has no completion awaiting approval." });
    }
    if (String(task.submission.by) === req.actor.id) {
      return res.status(403).json({ message: "You cannot approve a completion you submitted." });
    }

    const updated = await Schedule.findOneAndUpdate(
      { _id: task._id, status: "pending", awaitingApproval: true, "submission.sid": task.submission.sid },
      {
        $set: {
          status: "completed", awaitingApproval: false,
          completedAt: new Date(), completedBy: req.actor.id, completionNote: task.submission.note || "",
        },
      },
      { new: true }
    );
    if (!updated) return res.status(409).json({ message: "This schedule was already decided by someone else." });

    await notify([task.assignedTo], {
      event: "completion_approved", dedupeKey: task.submission.sid, scheduleId: task._id,
      title: "Task completion approved", message: `Your completion of "${task.title}" was approved.`,
    });
    res.json(await loadOne(updated._id));
  } catch (err) {
    console.error("[schedules PATCH /:id/approve-completion]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// PATCH /schedules/:id/reject-completion  { reason? }  -send it back.
// The task returns to plain Pending; the submission is kept in submissionLog.
router.patch("/:id/reject-completion", async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });
    if (!canReviewCompletion(req.actor)) return res.status(403).json({ message: "Only a reviewer can send a completion back." });
    const reason = readOptionalText(req.body?.reason, TEXT_MAX, "Reason");
    if (reason.error) return res.status(400).json({ message: reason.error });

    const task = await Schedule.findById(req.params.id);
    if (!task) return res.status(404).json({ message: "Schedule not found." });
    if (task.status !== "pending" || !task.awaitingApproval || !task.submission) {
      return res.status(409).json({ message: "This task has no completion awaiting approval." });
    }
    if (String(task.submission.by) === req.actor.id) {
      return res.status(403).json({ message: "You cannot review a completion you submitted." });
    }

    const sub = task.submission;
    const updated = await Schedule.findOneAndUpdate(
      { _id: task._id, status: "pending", awaitingApproval: true, "submission.sid": sub.sid },
      {
        $set: { awaitingApproval: false, submission: null },
        $push: {
          submissionLog: {
            submissionId: sub.sid, submittedBy: sub.by, submittedAt: sub.at, note: sub.note,
            rejectedBy: req.actor.id, rejectedAt: new Date(), reason: reason.value,
          },
        },
      },
      { new: true }
    );
    if (!updated) return res.status(409).json({ message: "This submission was already decided by someone else." });

    await notify([task.assignedTo], {
      event: "completion_rejected", dedupeKey: sub.sid, scheduleId: task._id,
      title: "Task completion sent back",
      message: `Your completion of "${task.title}" was sent back${reason.value ? `: ${reason.value}` : "."}`,
    });
    res.json(await loadOne(updated._id));
  } catch (err) {
    console.error("[schedules PATCH /:id/reject-completion]", err);
    res.status(500).json({ message: "Server error." });
  }
});

// ── Corrections (FSR-SCH-009) ────────────────────────────────────────────────
const EDITABLE = ["title", "description", "dueDate", "assignedTo"];

// POST /schedules/:id/corrections  { reason, title?, description?, dueDate?, assignedTo? }
// An Admin or Super Admin proposes an edit and/or reassignment of a PENDING
// task. Nothing changes yet: a different Super Admin has to approve it.
router.post("/:id/corrections", adminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id)) return res.status(400).json({ message: "Invalid schedule id." });

    const body = req.body ?? {};
    const errors = {}; // field name -> message (FSR-SCH-032: field-level messages)

    const reason = checkReason(body.reason);
    if (reason.error) errors.reason = reason.error;

    const task = await Schedule.findById(req.params.id);
    if (!task) return res.status(404).json({ message: "Schedule not found." });
    if (task.status !== "pending") {
      return res.status(409).json({ message: "Only Pending tasks can be corrected. Completed and Cancelled tasks cannot be edited or reassigned." });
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
      const key = parseDateKey(body.dueDate);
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
        const v = await checkAssignee(body.assignedTo);
        if (v.error) errors.assignedTo = v.error;
        else { before.assignedTo = String(task.assignedTo); after.assignedTo = v.value; }
      }
    }

    if (Object.keys(errors).length) {
      return res.status(400).json({ message: Object.values(errors)[0], errors });
    }

    const changed = Object.keys(after);
    if (!changed.length) return res.status(400).json({ message: "Nothing would change. Edit at least one field or pick a different person." });

    const kinds = [];
    if (changed.some((k) => k !== "assignedTo")) kinds.push("edit");
    if (changed.includes("assignedTo")) kinds.push("reassign");

    let correction;
    try {
      correction = await ScheduleCorrection.create({
        schedule: task._id, proposedBy: req.actor.id, reason: reason.value, kinds, before, after,
      });
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ message: "This task already has a correction waiting for approval." });
      throw err;
    }

    const me = await User.findById(req.actor.id).select("firstName surname");
    const supers = await User.find({ role: "superadmin", ...ELIGIBLE }).select("_id");
    await notify(supers.map((u) => u._id).filter((id) => String(id) !== req.actor.id), {
      event: "correction_requested", dedupeKey: correction._id, scheduleId: task._id,
      title: "Task correction awaiting approval",
      message: `${nameOf(me)} proposed a change to "${task.title}": ${reason.value}`,
    });

    res.status(201).json(correction);
  } catch (err) {
    console.error("[schedules POST /:id/corrections]", err);
    res.status(500).json({ message: "Server error." });
  }
});

const markStale = (id, why) =>
  ScheduleCorrection.updateOne({ _id: id, status: { $in: ["proposed", "approved"] } }, { $set: { status: "stale", staleReason: why } });

// PATCH /schedules/:id/corrections/:cid/approve
// A Super Admin who is NOT the proposer. The proposal is checked again against
// the task as it is now (still Pending, values unchanged, assignee still
// eligible, date not past). If anything moved, it is marked stale and the task
// is left as it was.
router.patch("/:id/corrections/:cid/approve", superAdminOnly, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.id) || !isObjectIdString(req.params.cid)) {
      return res.status(400).json({ message: "Invalid id." });
    }
    const corr = await ScheduleCorrection.findOne({ _id: req.params.cid, schedule: req.params.id });
    if (!corr) return res.status(404).json({ message: "Correction not found." });
    if (corr.status !== "proposed") return res.status(409).json({ message: `This correction is already ${corr.status}.` });
    if (String(corr.proposedBy) === req.actor.id) {
      return res.status(403).json({ message: "You cannot approve your own correction. A different Super Admin must approve it." });
    }

    const task = await Schedule.findById(req.params.id);
    if (!task) return res.status(404).json({ message: "Schedule not found." });

    const stale = async (why) => {
      await markStale(corr._id, why);
      return res.status(409).json({ message: `This correction is out of date and was not applied: ${why}`, stale: true });
    };

    if (task.status !== "pending") return stale("the task is no longer Pending.");

    const { before, after } = corr;
    if (after.title !== undefined) {
      if (task.title !== before.title) return stale("the title changed since this was proposed.");
      const v = checkTitle(after.title); if (v.error) return stale(v.error);
    }
    if (after.description !== undefined) {
      if ((task.description || "") !== (before.description || "")) return stale("the description changed since this was proposed.");
      const v = readOptionalText(after.description, TEXT_MAX, "Description"); if (v.error) return stale(v.error);
    }
    if (after.dueDate !== undefined) {
      if (dueKeyOf(task.dueDate) !== before.dueDate) return stale("the due date changed since this was proposed.");
      const v = checkDue(after.dueDate); if (v.error) return stale(v.error);
    }
    if (after.assignedTo !== undefined) {
      if (String(task.assignedTo) !== before.assignedTo) return stale("the assignee changed since this was proposed.");
      const v = await checkAssignee(after.assignedTo); if (v.error) return stale(v.error);
    }

    // Claim the correction first, so two reviewers can't both apply it.
    const claimed = await ScheduleCorrection.findOneAndUpdate(
      { _id: corr._id, status: "proposed" },
      { $set: { status: "approved", reviewedBy: req.actor.id, reviewedAt: new Date() } },
      { new: true }
    );
    if (!claimed) return res.status(409).json({ message: "This correction was already decided by someone else." });

    const set = {};
    // Pin the submission state we just read, so a completion decided in the
    // meantime makes this correction stale instead of being overwritten.
    const match = { _id: task._id, status: "pending" };
    if (task.awaitingApproval && task.submission) {
      match.awaitingApproval = true;
      match["submission.sid"] = task.submission.sid;
    } else {
      match.awaitingApproval = { $ne: true };
    }
    const update = { $set: set };
    if (after.title !== undefined) { set.title = after.title; match.title = before.title; }
    if (after.description !== undefined) {
      set.description = after.description;
      match.description = before.description ? before.description : { $in: ["", null] };
    }
    if (after.dueDate !== undefined) {
      set.dueDate = noonUtc(after.dueDate);
      set.deadlineAt = endOfBusinessDay(after.dueDate);
      match.dueDate = { $gte: new Date(`${before.dueDate}T00:00:00.000Z`), $lte: new Date(`${before.dueDate}T23:59:59.999Z`) };
    }
    if (after.assignedTo !== undefined) {
      set.assignedTo = after.assignedTo;
      match.assignedTo = before.assignedTo;
      // FSR-SCH-033: a reassignment clears "Awaiting approval", and the earlier
      // submission is kept in the task's history.
      if (task.awaitingApproval && task.submission) {
        const sub = task.submission;
        set.awaitingApproval = false;
        set.submission = null;
        update.$push = {
          submissionLog: {
            submissionId: sub.sid, submittedBy: sub.by, submittedAt: sub.at, note: sub.note,
            rejectedBy: null, rejectedAt: new Date(), reason: "Task was reassigned to another person.",
          },
        };
      }
    }

    const applied = await Schedule.findOneAndUpdate(match, update, { new: true });
    if (!applied) {
      await markStale(corr._id, "the task changed while it was being approved.");
      return res.status(409).json({ message: "The task changed while approving, so the correction was not applied.", stale: true });
    }

    // Tell everyone the change touches: the assignee for an edit; the old and
    // the new assignee for a reassignment.
    const affected = [before.assignedTo ?? String(task.assignedTo), after.assignedTo ?? String(task.assignedTo)];
    const reassigned = after.assignedTo !== undefined;
    const [oldU, newU] = await Promise.all([
      User.findById(before.assignedTo ?? task.assignedTo).select("firstName surname"),
      User.findById(after.assignedTo ?? task.assignedTo).select("firstName surname"),
    ]);
    const titleFor = (id) => {
      if (!reassigned) return "Task updated";
      return id === before.assignedTo ? "Task reassigned" : "Task assigned to you";
    };
    const msgFor = (id) => {
      if (!reassigned) return `"${applied.title}" was updated. Reason: ${corr.reason}`;
      if (id === before.assignedTo) return `"${task.title}" was reassigned from you to ${nameOf(newU)}. Reason: ${corr.reason}`;
      return `"${applied.title}" was reassigned to you from ${nameOf(oldU)}. Reason: ${corr.reason}`;
    };
    for (const id of [...new Set(affected)]) {
      await notify([id], {
        event: "correction_applied", dedupeKey: corr._id, scheduleId: task._id,
        title: titleFor(id), message: msgFor(id),
      });
    }

    res.json({ schedule: await loadOne(applied._id), correction: claimed });
  } catch (err) {
    console.error("[schedules PATCH corrections approve]", err);
    res.status(500).json({ message: "Server error." });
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

    const claimed = await ScheduleCorrection.findOneAndUpdate(
      { _id: req.params.cid, schedule: req.params.id, status: "proposed" },
      { $set: { status: "rejected", reviewedBy: req.actor.id, reviewedAt: new Date(), reviewNote: note.value } },
      { new: true }
    );
    if (!claimed) {
      const exists = await ScheduleCorrection.exists({ _id: req.params.cid, schedule: req.params.id });
      return exists
        ? res.status(409).json({ message: "This correction was already decided." })
        : res.status(404).json({ message: "Correction not found." });
    }
    const task = await Schedule.findById(req.params.id).select("title");
    await notify([claimed.proposedBy], {
      event: "correction_rejected", dedupeKey: claimed._id, scheduleId: claimed.schedule,
      title: "Task correction rejected", message: `Your proposed change to "${task?.title ?? "a task"}" was rejected.`,
    });
    res.json(claimed);
  } catch (err) {
    console.error("[schedules PATCH corrections reject]", err);
    res.status(500).json({ message: "Server error." });
  }
});

export default router;

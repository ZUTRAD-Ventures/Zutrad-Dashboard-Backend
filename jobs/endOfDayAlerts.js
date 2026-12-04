import Schedule from "../models/Schedule.js";
import User from "../models/User.js";
import { notify } from "../utils/notify.js";
import { businessClock } from "../utils/businessTime.js";
import { getCalendar, dayStatus, toMinutes } from "../utils/businessCalendar.js";

// ── End-of-day warning (FSR-SCH-030) ─────────────────────────────────────────
// On a configured working day, in the business timezone:
//   at (working-day end minus the lead time), default 16:30
//       -> assignees with a Pending task due TODAY get a reminder;
//   at working-day end, default 17:00
//       -> Admins and Super Admins are told about tasks due today that are still Pending.
//          A task that is only waiting for completion approval is NOT blamed on
//          the assignee: the alert goes to the Super Admin reviewers instead.
// Nothing here changes a task, so nothing becomes Overdue early: Overdue still
// starts only after the end of the due day. Every notification is an upsert keyed
// on (person, event, task + day), so the job can run every minute, restart, or
// run late without ever alerting anyone twice.
const MINUTE_MS = 60 * 1000;
const ELIGIBLE = { isApproved: true, isActive: { $ne: false } };

// Which alert window the clock is in: "none" | "reminder" | "closing".
export const alertPhase = (clock, calendar = getCalendar()) => {
  if (!dayStatus(clock.dateKey, calendar).working) return "none"; // holiday or non-working day
  const end = toMinutes(calendar.workdayEnd);
  if (end === null) return "none";
  if (clock.minutes >= end) return "closing";
  if (clock.minutes >= end - calendar.reminderLeadMinutes) return "reminder";
  return "none";
};

const nameOf = (u) => (u ? `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() : "someone");

export const runEndOfDayAlerts = async (now = new Date()) => {
  const clock = businessClock(now);
  const phase = alertPhase(clock);
  if (phase === "none") return { phase, sent: 0 };

  const { dateKey } = clock;
  const due = await Schedule.find({
    status: "pending",
    dueDate: { $gte: new Date(`${dateKey}T00:00:00.000Z`), $lte: new Date(`${dateKey}T23:59:59.999Z`) },
  }).select("title assignedTo awaitingApproval submission deadlineAt").populate("assignedTo", "firstName surname");
  if (!due.length) return { phase, sent: 0 };

  let sent = 0;
  const waiting = (t) => t.awaitingApproval && t.submission;
  // NFSR-SCH-007: one alert per task + deadline version + day (+ recipient, via the
  // notification's unique index).
  const keyOf = (t) => `${t._id}:${t.deadlineAt ? new Date(t.deadlineAt).getTime() : 0}:${dateKey}`;

  // 30 minutes before the end: remind the assignee. Tasks already submitted for
  // approval are skipped, the assignee has done their part.
  for (const t of due.filter((x) => !waiting(x))) {
    await notify([t.assignedTo._id], {
      event: "eod_reminder", dedupeKey: keyOf(t), scheduleId: t._id,
      title: "Task due today", message: `"${t.title}" is due today and is still Pending. Please finish or submit it before the end of the working day.`,
    });
    sent += 1;
  }

  if (phase === "closing") {
    const staff = await User.find({ role: { $in: ["administrator", "superadmin"] }, ...ELIGIBLE }).select("_id role");
    const adminIds = staff.map((u) => String(u._id));
    const superIds = staff.filter((u) => u.role === "superadmin").map((u) => String(u._id));

    for (const t of due.filter((x) => !waiting(x))) {
      await notify(adminIds, {
        event: "eod_alert", dedupeKey: keyOf(t), scheduleId: t._id,
        title: "Task still pending at end of day",
        message: `"${t.title}" (${nameOf(t.assignedTo)}) was due today and is still Pending.`,
      });
      sent += 1;
    }
    for (const t of due.filter(waiting)) {
      // Eligible reviewers: Super Admins, but never the assignee or whoever submitted it.
      const reviewers = superIds.filter((id) => id !== String(t.submission.by) && id !== String(t.assignedTo?._id ?? t.assignedTo));
      await notify(reviewers, {
        event: "eod_review", dedupeKey: keyOf(t), scheduleId: t._id,
        title: "Completion waiting for your approval",
        message: `"${t.title}" was due today and its completion is waiting for approval.`,
      });
      sent += 1;
    }
  }
  return { phase, sent };
};

// Runs once at startup and then every minute. A late or restarted server still
// sends what is due for today, and the dedupe key stops repeats.
export const startEndOfDayAlerts = () => {
  const run = async () => {
    try {
      await runEndOfDayAlerts();
    } catch (err) {
      console.error("[schedules] end-of-day alerts failed:", err.message);
    }
  };
  run();
  const timer = setInterval(run, MINUTE_MS);
  timer.unref?.();
};

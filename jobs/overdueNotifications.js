import Schedule from "../models/Schedule.js";
import Notification from "../models/Notification.js";
import User from "../models/User.js";
import { notify, adminIds, ELIGIBLE } from "../utils/notify.js";

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// FSR-SCH-027 + NFSR-SCH-007. A Pending task past its deadline notifies its
// CURRENT assignee and the Admins, then once a week while it stays Pending.
//
// The job is evaluated at least once a minute and keeps NO state of its own: what
// to send is worked out from the task as it is right now, and the notification's
// unique index decides what was already sent. So a retry, a restart, a second
// instance or a run that starts late can neither miss nor repeat a reminder.
//
//   dedupe key = task + deadline version + reminder cycle   (and the recipient is
//                the third part of the unique index)
//     - deadline version: the deadline's timestamp. A due-date correction makes a
//       new version, so reminders start again for the new deadline only.
//     - reminder cycle: whole weeks since the deadline (0 = the first alert), so
//       every weekly reminder has its own key.
//     - recipient: after a reassignment the new assignee gets the current reminder
//       and the previous assignee gets nothing more (only the current assignee is
//       ever a recipient).
//
//  - Nothing is sent while a completion is awaiting approval (the review side is
//    escalated to reviewers under NFSR-GEN-048, which is not implemented here), so
//    staff are not repeatedly told a task is overdue while it waits for a reviewer.
//  - Completed and Cancelled tasks are not Pending, so they stop on their own.
//  - Delivery errors are not swallowed: that task is simply tried again on the next
//    run, a minute later.
export const reminderCycle = (deadlineAt, now) =>
  Math.max(0, Math.floor((new Date(now).getTime() - new Date(deadlineAt).getTime()) / WEEK_MS));

export const overdueKey = (task, now) =>
  `${task._id}:${new Date(task.deadlineAt).getTime()}:${reminderCycle(task.deadlineAt, now)}`;

export const notifyOverdueTasks = async (now = new Date()) => {
  const tasks = await Schedule.find({
    status: "pending", awaitingApproval: { $ne: true }, deadlineAt: { $lt: now },
  }).select("title assignedTo dueDate deadlineAt").lean();
  if (!tasks.length) return 0;

  const admins = await adminIds();
  const assigneeIds = [...new Set(tasks.map((t) => String(t.assignedTo)))];
  const activeAssignees = new Set(
    (await User.find({ _id: { $in: assigneeIds }, ...ELIGIBLE }).select("_id").lean()).map((u) => String(u._id))
  );

  // One query for everything already sent in this cycle, so a quiet minute costs
  // one find, not one write per overdue task.
  const keys = tasks.map((t) => overdueKey(t, now));
  const already = await Notification.find({ event: "task_overdue", dedupeKey: { $in: keys } }).select("recipient dedupeKey").lean();
  const have = new Set(already.map((n) => `${n.dedupeKey}|${n.recipient}`));

  let sent = 0;
  for (const t of tasks) {
    const key = overdueKey(t, now);
    const cycle = reminderCycle(t.deadlineAt, now);
    const everyone = [...new Set([...admins, ...(activeAssignees.has(String(t.assignedTo)) ? [String(t.assignedTo)] : [])])];
    const missing = everyone.filter((id) => !have.has(`${key}|${id}`));
    if (!missing.length) continue;

    const due = new Date(t.dueDate).toISOString().slice(0, 10);
    try {
      await notify(missing, {
        event: "task_overdue", dedupeKey: key, scheduleId: t._id,
        title: cycle === 0 ? "Task overdue" : "Task still overdue",
        message: cycle === 0
          ? `"${t.title}" was due on ${due} and is now overdue.`
          : `"${t.title}" (due ${due}) is still overdue.`,
      }, { strict: true });
      sent++;
    } catch (err) {
      console.error(`[schedules] overdue alert for task ${t._id} failed, will retry next run:`, err.message);
    }
  }
  return sent;
};

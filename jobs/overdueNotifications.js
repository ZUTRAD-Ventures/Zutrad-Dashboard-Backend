import Schedule from "../models/Schedule.js";
import User from "../models/User.js";
import { notify, adminIds, ELIGIBLE } from "../utils/notify.js";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// FSR-SCH-027. A Pending task past its deadline notifies its assignee and the
// Admins on the next scheduler run, then once a week while it stays Pending.
//  - One alert per deadline version and recipient: a correction that moves the
//    due date creates a new deadline version, which starts again.
//  - Nothing is sent while a completion is awaiting approval (that case is
//    escalated to reviewers under NFSR-GEN-048, which is not implemented here).
//  - Completed and Cancelled tasks are not Pending, so they stop on their own.
// The notification's unique index (recipient + event + key) makes a repeated or
// parallel run harmless. The task's `overdueNotice` only remembers the schedule.
export const notifyOverdueTasks = async (now = new Date()) => {
  const tasks = await Schedule.find({
    status: "pending", awaitingApproval: { $ne: true }, deadlineAt: { $lt: now },
  });
  if (!tasks.length) return 0;

  const admins = await adminIds();
  const assigneeIds = [...new Set(tasks.map((t) => String(t.assignedTo)))];
  const activeAssignees = new Set(
    (await User.find({ _id: { $in: assigneeIds }, ...ELIGIBLE }).select("_id")).map((u) => String(u._id))
  );

  let sent = 0;
  for (const t of tasks) {
    const version = t.deadlineAt.getTime();
    const n = t.overdueNotice;
    const sameVersion = n?.forDeadline && n.forDeadline.getTime() === version;

    let weeks = 0;
    if (sameVersion) {
      weeks = Math.floor((now.getTime() - n.firstAt.getTime()) / WEEK_MS);
      if (weeks <= n.weeks) continue; // no new weekly reminder due yet
    }

    const due = t.dueDate.toISOString().slice(0, 10);
    const recipients = [...admins, ...(activeAssignees.has(String(t.assignedTo)) ? [String(t.assignedTo)] : [])];
    await notify(recipients, {
      event: "task_overdue", dedupeKey: `${version}:${weeks}`, scheduleId: t._id,
      title: weeks === 0 ? "Task overdue" : "Task still overdue",
      message: weeks === 0
        ? `"${t.title}" was due on ${due} and is now overdue.`
        : `"${t.title}" (due ${due}) is still overdue.`,
    });

    await Schedule.updateOne(
      { _id: t._id, status: "pending" },
      { $set: { overdueNotice: { forDeadline: t.deadlineAt, firstAt: sameVersion ? n.firstAt : now, weeks } } },
      // Bookkeeping only: it must not move the task's version (updatedAt), or every
      // open correction would be rejected as "changed after it was opened" (FSR-SCH-035).
      { timestamps: false }
    );
    sent++;
  }
  return sent;
};

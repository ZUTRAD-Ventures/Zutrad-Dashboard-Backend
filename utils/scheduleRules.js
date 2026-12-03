// Pure rules for the Schedule feature (no database access), so they can be
// tested on their own.
import { businessDateKeyOf, calendarDaysBetween, endOfBusinessDay } from "./businessTime.js";

const keyOf = (d) => new Date(d).toISOString().slice(0, 10); // dueDate is stored as 12:00 UTC of the day

// FSR-SCH-013: every deadline a task has had, oldest first. Tasks made before
// deadline history existed have one synthetic entry (their current deadline);
// scripts/migrate-schedule-deadline-history.js writes the real ones.
export const effectiveDeadlineHistory = (task) => {
  const stored = Array.isArray(task.deadlineHistory) ? task.deadlineHistory : [];
  if (stored.length) return stored;
  return [{
    dueDate: task.dueDate,
    deadlineAt: task.deadlineAt ?? endOfBusinessDay(keyOf(task.dueDate)),
    effectiveFrom: task.createdAt ?? task.dueDate,
    setBy: task.createdBy ?? null,
    reason: "Original deadline",
  }];
};

// The deadline entry that applied at an instant: the latest one that had taken
// effect by then (or the original, for an instant before the first entry).
export const deadlineInForce = (history, at) => {
  const t = new Date(at).getTime();
  let hit = history[0];
  for (const e of history) if (new Date(e.effectiveFrom).getTime() <= t) hit = e;
  return hit;
};

// FSR-SCH-013: judge a completion by the accepted STAFF submission time against
// the deadline that applied at that moment. The approval time is carried along
// for display but never affects the result.
//   onTime   - submittedAt <= deadline
//   daysLate - calendar days (business timezone) from the due day to the day it
//              was submitted; 0 when on time
export const computeTimeliness = ({ submittedAt, deadlineAt, dueDate, approvedAt = null }) => {
  const sub = new Date(submittedAt);
  const deadline = new Date(deadlineAt);
  const onTime = sub.getTime() <= deadline.getTime();
  const dueKey = typeof dueDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(dueDate) ? dueDate.slice(0, 10) : keyOf(dueDate ?? deadlineAt);
  const daysLate = onTime ? 0 : Math.max(1, calendarDaysBetween(dueKey, businessDateKeyOf(sub)));
  return { submittedAt: sub, approvedAt: approvedAt ? new Date(approvedAt) : null, deadlineAt: deadline, dueDate: dueKey, onTime, daysLate };
};

// Timeliness of a plain task object, for display. Prefers the value written at
// approval; otherwise works it out from the retained submission.
export const timelinessOf = (task) => {
  const history = effectiveDeadlineHistory(task);
  if (task.status === "completed" && task.completionTimeliness) {
    const t = task.completionTimeliness;
    return { ...t, approvedAt: t.approvedAt ?? task.completedAt ?? null };
  }
  const sub = task.submission;
  if (sub?.at) {
    const entry = sub.deadlineAt
      ? { deadlineAt: sub.deadlineAt, dueDate: sub.dueDate ?? keyOf(sub.deadlineAt) }
      : deadlineInForce(history, sub.at);
    return computeTimeliness({
      submittedAt: sub.at, deadlineAt: entry.deadlineAt, dueDate: keyOf(entry.dueDate),
      approvedAt: task.status === "completed" ? task.completedAt : null,
    });
  }
  if (task.status === "completed" && task.completedAt) {
    // completed before submissions existed: the completion time is all there is
    const entry = deadlineInForce(history, task.completedAt);
    return computeTimeliness({
      submittedAt: task.completedAt, deadlineAt: entry.deadlineAt, dueDate: keyOf(entry.dueDate), approvedAt: task.completedAt,
    });
  }
  return null;
};

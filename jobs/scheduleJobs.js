import { runArchiveJob, archiveJobDue } from "./archiveSchedules.js";
import { notifyOverdueTasks } from "./overdueNotifications.js";
import { retryDue } from "../utils/outbox.js";

const MINUTE_MS = 60 * 1000;

// One scheduler tick, every minute (NFSR-SCH-007: due and overdue reminders are
// evaluated at least once per minute). Each step is independent, so one failing
// step never stops the others. A tick that is still running when the next one is
// due makes the next one wait.
//   1. retry notifications whose delivery failed after a save  (NFSR-SCH-001)
//   2. overdue reminders                                       (NFSR-SCH-007)
//   3. archive, when it is due: at least hourly, retried 5 minutes after a failure
//      (NFSR-SCH-002; the archive VIEW does not depend on this job running)
// The end-of-day alerts have their own minute timer (jobs/endOfDayAlerts.js).
let ticking = false;

export const runScheduleTick = async (now = new Date()) => {
  if (ticking) return { skipped: true };
  ticking = true;
  const out = { retried: 0, overdue: 0, archived: 0 };
  try {
    try { out.retried = await retryDue(now); } catch (err) { console.error("[schedules] outbox retry failed:", err.message); }
    try { out.overdue = await notifyOverdueTasks(now); } catch (err) { console.error("[schedules] overdue job failed:", err.message); }
    try {
      if (await archiveJobDue(now)) {
        const r = await runArchiveJob(now);
        out.archived = r.count;
        if (r.count) console.log(`[schedules] archived ${r.count} task(s)`);
      }
    } catch (err) { console.error("[schedules] archive scheduling failed:", err.message); }
    if (out.overdue) console.log(`[schedules] overdue alerts sent for ${out.overdue} task(s)`);
  } finally {
    ticking = false;
  }
  return out;
};

// Runs once at startup (so a restart catches up at once), then every minute.
export const startScheduleJobs = () => {
  runScheduleTick();
  const timer = setInterval(() => runScheduleTick(), MINUTE_MS);
  timer.unref?.();
};

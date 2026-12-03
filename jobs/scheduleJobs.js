import { archiveOldSchedules } from "./archiveSchedules.js";
import { notifyOverdueTasks } from "./overdueNotifications.js";

const HOUR_MS = 60 * 60 * 1000;

// Runs once at startup, then every hour. No extra package needed.
export const startScheduleJobs = () => {
  const run = async () => {
    try {
      const archived = await archiveOldSchedules();
      if (archived) console.log(`[schedules] archived ${archived} task(s)`);
    } catch (err) {
      console.error("[schedules] archive job failed:", err.message);
    }
    try {
      const alerted = await notifyOverdueTasks();
      if (alerted) console.log(`[schedules] overdue alerts sent for ${alerted} task(s)`);
    } catch (err) {
      console.error("[schedules] overdue job failed:", err.message);
    }
  };
  run();
  const timer = setInterval(run, HOUR_MS);
  timer.unref?.();
};

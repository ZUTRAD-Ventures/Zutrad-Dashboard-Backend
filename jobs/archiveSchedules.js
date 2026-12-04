import Schedule from "../models/Schedule.js";
import ScheduleSettings, { DEFAULT_ARCHIVE_DAYS } from "../models/ScheduleSettings.js";
import { getArchiveDays, archiveCutoff, archivedFilter } from "../utils/scheduleSettings.js";

export const COMPLETED_RETENTION_DAYS = DEFAULT_ARCHIVE_DAYS; // the default; Super Admins can change it

// NFSR-SCH-002: the archive job runs at least every hour (the requirement is "at
// least daily, and the transition recorded within 24 hours of eligibility"), and a
// failed run is retried after a few minutes instead of waiting for the next hour.
export const ARCHIVE_INTERVAL_MS = 60 * 60 * 1000;
export const ARCHIVE_RETRY_MS = 5 * 60 * 1000;

// FSR-SCH-022. Moves Completed and Cancelled tasks to the archive view once
// they are older than the configured period (default 21 days after the
// transition). NOTHING IS DELETED: the rows keep their full history.
// What happens to archived records at the end of their retention period is
// governed by NFSR-GEN-014 and is not implemented here.
//
// `archivedAt` is an audit stamp. Which tasks count as archived is decided from
// the transition date on every request (utils/scheduleSettings.js), so even if
// this job is late, stopped or failing, a task still leaves the main list exactly
// at the cutoff (NFSR-SCH-002). If the period is made longer, tasks that fall back
// inside it lose the stamp again.
//
// Safe to run any number of times, concurrently or after a crash half-way: it only
// ever sets or clears the stamp, one filter at a time, so it can never lose or
// duplicate a task.
export const archiveOldSchedules = async () => {
  const days = await getArchiveDays();
  const cutoff = archiveCutoff(days);
  const stamped = await Schedule.updateMany(
    { archivedAt: null, ...archivedFilter(cutoff) },
    { $set: { archivedAt: new Date() } }
  );
  await Schedule.updateMany(
    { archivedAt: { $ne: null }, $nor: [archivedFilter(cutoff)] },
    { $set: { archivedAt: null } }
  );
  return stamped.modifiedCount;
};

let running = false; // one run at a time inside this process

// Runs the archive step and records how it went, so a stopped or failing job shows
// up in ScheduleSettings (archiveLast*) and in the log. Never throws.
export const runArchiveJob = async (now = new Date()) => {
  if (running) return { ok: true, skipped: true, count: 0 };
  running = true;
  try {
    const count = await archiveOldSchedules();
    await ScheduleSettings.findOneAndUpdate(
      { key: "schedule" },
      { $set: { archiveLastRunAt: now, archiveLastSuccessAt: now, archiveLastStatus: "ok", archiveLastError: "", archiveLastCount: count } },
      { upsert: true }
    ).catch((e) => console.error("[schedules] could not record archive run:", e.message));
    return { ok: true, count };
  } catch (err) {
    console.error("[schedules] archive job failed:", err.message);
    await ScheduleSettings.findOneAndUpdate(
      { key: "schedule" },
      { $set: { archiveLastRunAt: now, archiveLastStatus: "failed", archiveLastError: String(err.message).slice(0, 500) } },
      { upsert: true }
    ).catch(() => {});
    return { ok: false, count: 0, error: err.message };
  } finally {
    running = false;
  }
};

// Is it time to run again? Never run, last run failed (retry soon), or the last
// success is more than an interval old.
export const archiveJobDue = async (now = new Date()) => {
  const s = await ScheduleSettings.findOne({ key: "schedule" }).select("archiveLastRunAt archiveLastSuccessAt archiveLastStatus").lean();
  if (!s?.archiveLastRunAt) return true;
  if (s.archiveLastStatus === "failed") return now.getTime() - new Date(s.archiveLastRunAt).getTime() >= ARCHIVE_RETRY_MS;
  return now.getTime() - new Date(s.archiveLastSuccessAt ?? 0).getTime() >= ARCHIVE_INTERVAL_MS;
};

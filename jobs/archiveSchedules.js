import Schedule from "../models/Schedule.js";
import { DEFAULT_ARCHIVE_DAYS } from "../models/ScheduleSettings.js";
import { getArchiveDays, archiveCutoff, archivedFilter } from "../utils/scheduleSettings.js";

export const COMPLETED_RETENTION_DAYS = DEFAULT_ARCHIVE_DAYS; // the default; Super Admins can change it

// FSR-SCH-022. Moves Completed and Cancelled tasks to the archive view once
// they are older than the configured period (default 21 days after the
// transition). NOTHING IS DELETED: the rows keep their full history.
// What happens to archived records at the end of their retention period is
// governed by NFSR-GEN-014 and is not implemented here.
//
// `archivedAt` is an audit stamp. Which tasks count as archived is decided from
// the transition date on every request, so a changed setting takes effect at
// once. If the period is made longer, tasks that fall back inside it lose the
// stamp again. Safe to run any number of times.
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

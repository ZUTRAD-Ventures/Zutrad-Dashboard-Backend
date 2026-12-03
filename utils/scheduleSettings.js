import ScheduleSettings, { DEFAULT_ARCHIVE_DAYS } from "../models/ScheduleSettings.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Current archive period in days (default 21).
export const getArchiveDays = async () => {
  const row = await ScheduleSettings.findOne({ key: "schedule" }).select("archiveAfterDays").lean();
  return Number.isFinite(row?.archiveAfterDays) ? row.archiveAfterDays : DEFAULT_ARCHIVE_DAYS;
};

export const archiveCutoff = (days, now = Date.now()) => new Date(now - days * DAY_MS);

// "Active" and "archived" are worked out from the transition date on every
// request, so they always follow the current setting. Nothing is ever deleted.
export const activeFilter = (cutoff) => ({
  $or: [
    { status: "pending" },
    { status: "completed", completedAt: { $gt: cutoff } },
    { status: "cancelled", cancelledAt: { $gt: cutoff } },
  ],
});
export const archivedFilter = (cutoff) => ({
  $or: [
    { status: "completed", completedAt: { $lte: cutoff } },
    { status: "cancelled", cancelledAt: { $lte: cutoff } },
  ],
});

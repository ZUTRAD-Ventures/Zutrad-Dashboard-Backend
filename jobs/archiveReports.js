import Report from "../models/Report.js";
import AuditLog from "../models/AuditLog.js";
import { ARCHIVE_AFTER_DAYS, TERMINAL_STATUSES } from "../utils/reportRetention.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// Archives Approved / Rejected / Withdrawn reports 90 calendar days after they
// became terminal (FSR-REP-010). Files are NOT deleted; the report stays
// retrievable, read-only, within its authorized scope. Safe to run repeatedly.
export const archiveOldReports = async (now = new Date()) => {
  const cutoff = new Date(now.getTime() - ARCHIVE_AFTER_DAYS * DAY_MS);
  const base = { status: { $in: TERMINAL_STATUSES }, archived: { $ne: true } };
  // Reports saved before `closedAt` existed use their last update instead.
  const due = await Report.find({
    ...base,
    $or: [{ closedAt: { $lte: cutoff } }, { closedAt: null, updatedAt: { $lte: cutoff } }],
  }).select("_id");
  if (!due.length) return 0;

  const ids = due.map((r) => r._id);
  const res = await Report.updateMany(
    { _id: { $in: ids }, ...base },
    { $set: { archived: true, archivedAt: now, archivedBy: null } }
  );
  await AuditLog.insertMany(
    ids.map((id) => ({ action: "report.archive", entityId: String(id), actor: null, details: { automatic: true, afterDays: ARCHIVE_AFTER_DAYS } }))
  );
  return res.modifiedCount;
};

export const startReportArchiver = () => {
  const run = async () => {
    try {
      const count = await archiveOldReports();
      if (count) console.log(`[reports] archived ${count} report(s)`);
    } catch (err) {
      console.error("[reports] archive job failed:", err.message);
    }
  };
  run();
  const timer = setInterval(run, HOUR_MS);
  timer.unref?.();
};

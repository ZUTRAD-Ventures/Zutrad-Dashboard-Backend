// Retention rules for reports (FSR-REP-010 / NFSR-GEN-014).
//
// NFSR-GEN-014 itself was not part of the material provided, so the periods
// below are DEFAULTS and can be overridden with environment variables. Confirm
// them against the approved schedule before go-live.
//   operational:     2 years after the report reached a terminal status
//   tax_accounting:  6 years after the report reached a terminal status
const DAY_MS = 24 * 60 * 60 * 1000;

export const ARCHIVE_AFTER_DAYS = 90;
export const TERMINAL_STATUSES = ["approved", "rejected", "withdrawn"];

const days = (envKey, fallback) => {
  const n = Number(process.env[envKey]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const retentionDays = (retentionClass) =>
  retentionClass === "tax_accounting"
    ? days("REPORT_RETENTION_TAX_DAYS", 6 * 365)
    : days("REPORT_RETENTION_OPERATIONAL_DAYS", 2 * 365);

// Reports that carry an invoice, PO or waybill number are treated as tax /
// accounting evidence (the longer period is the safe side to err on). A Super
// Admin can change the class afterwards.
export const classifyReport = ({ invoiceNumber, poNumber, waybillNumber } = {}) =>
  [invoiceNumber, poNumber, waybillNumber].some((v) => String(v ?? "").trim() !== "")
    ? "tax_accounting"
    : "operational";

// When the report became terminal. Reports saved before `closedAt` existed fall
// back to their last live review, then to their last update.
export const terminalSince = (report) => {
  if (report.closedAt) return new Date(report.closedAt);
  const reviews = (report.reviews || []).filter((r) => !r.invalidated && r.reviewedAt);
  if (reviews.length) return new Date(Math.max(...reviews.map((r) => new Date(r.reviewedAt).getTime())));
  return report.updatedAt ? new Date(report.updatedAt) : null;
};

export const retentionEndsAt = (report) => {
  const since = terminalSince(report);
  return since ? new Date(since.getTime() + retentionDays(report.retentionClass) * DAY_MS) : null;
};

// Reasons a report may NOT be permanently deleted right now. Empty = allowed.
export const deletionBlockers = (report, now = new Date()) => {
  const blockers = [];
  if (!TERMINAL_STATUSES.includes(report.status)) blockers.push("The report is still active (Pending); it has a live dependency.");
  if (!report.archived) blockers.push("The report must be archived before it can be permanently deleted.");
  if (report.legalHold?.active) blockers.push("The report is under legal hold.");
  const ends = retentionEndsAt(report);
  if (!ends) blockers.push("The retention period cannot be determined.");
  else if (ends > now) {
    blockers.push(`The retention period (${report.retentionClass === "tax_accounting" ? "tax/accounting" : "operational"}) runs until ${ends.toISOString().slice(0, 10)}.`);
  }
  return blockers;
};

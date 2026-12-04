// Pure input checks for the Schedule feature (no database access), shared by the
// routes and testable on their own (NFSR-SCH-008, NFSR-SCH-011).
//
// Every check refuses anything that is not the expected plain type, with a clear
// message, BEFORE the value is used in a query or saved: a JSON body can carry
// objects, arrays and numbers where text is expected (including MongoDB operator
// objects like {"$ne": null}).
import { TITLE_MIN, TITLE_MAX, TEXT_MAX, REASON_MIN } from "../models/Schedule.js";
import { parseDateKey, businessTodayKey } from "./businessTime.js";

export const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const checkTitle = (v) => {
  if (typeof v !== "string") return { error: "Title must be text." };
  const t = v.trim();
  return t.length < TITLE_MIN || t.length > TITLE_MAX
    ? { error: `Title must be ${TITLE_MIN} to ${TITLE_MAX} characters.` }
    : { value: t };
};

export const readOptionalText = (value, max, label) => {
  if (value === undefined || value === null) return { value: "" };
  if (typeof value !== "string") return { error: `${label} must be text.` };
  const clean = value.trim();
  return clean.length > max ? { error: `${label} must be ${max} characters or less.` } : { value: clean };
};

export const checkDue = (v) => {
  if (typeof v !== "string") return { error: "Enter a valid due date (YYYY-MM-DD)." };
  const key = parseDateKey(v);
  if (!key) return { error: "Enter a valid due date (YYYY-MM-DD)." };
  if (key < businessTodayKey()) return { error: "Due date cannot be in the past." };
  return { value: key };
};

export const checkReason = (v) => {
  if (typeof v !== "string") return { error: `A reason of ${REASON_MIN} to ${TEXT_MAX} characters is required.` };
  const t = v.trim();
  return t.length < REASON_MIN || t.length > TEXT_MAX
    ? { error: `A reason of ${REASON_MIN} to ${TEXT_MAX} characters is required.` }
    : { value: t };
};

// NFSR-SCH-008: an edit request may carry ONLY these. Anything else (status,
// createdBy, completedAt, archivedAt, ...) is refused with a message, so a client
// can never believe it set one. The flags are plain booleans for the warnings.
export const CORRECTION_FIELDS = ["title", "description", "dueDate", "assignedTo"];
export const CORRECTION_META = ["reason", "baseVersion", "confirmDuplicate", "confirmNonWorkingDay"];
export const forbiddenCorrectionFields = (body) =>
  Object.keys(body ?? {}).filter((k) => !CORRECTION_FIELDS.includes(k) && !CORRECTION_META.includes(k));

export const normTitle = (t) => String(t ?? "").trim().toLowerCase().replace(/\s+/g, " ");
export const dueKeyOf = (due) => new Date(due).toISOString().slice(0, 10);

// FSR-SCH-035: a task's version is its last-change time in ms.
export const versionOf = (doc) => new Date(doc.updatedAt ?? doc.createdAt ?? 0).getTime();

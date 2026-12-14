import Notification from "../models/Notification.js";
import User from "../models/User.js";

// Eligible person = approved AND not deactivated (FSR-SCH-003).
export const ELIGIBLE = { isApproved: true, isActive: { $ne: false } };

// Every active Admin and Super Admin.
export const adminIds = async () => {
  const rows = await User.find({ role: { $in: ["administrator", "superadmin"] }, ...ELIGIBLE }).select("_id");
  return rows.map((u) => String(u._id));
};

const pick = (v, id) => (typeof v === "function" ? v(id) : v);

// Turns one event into one fully written message per recipient. title / message /
// public may be functions of the recipient id, for events where people need
// different wording or the previous assignee must not see task details
// (FSR-SCH-029).
export const buildItems = (recipients, payload) => {
  const unique = [...new Set((recipients ?? []).filter(Boolean).map(String))];
  const { event, dedupeKey, scheduleId = null, link, type = "schedule" } = payload;
  return unique.map((recipient) => ({
    recipient, event, dedupeKey: String(dedupeKey), schedule: scheduleId,
    title: pick(payload.title, recipient), message: pick(payload.message, recipient), type,
    type: payload.type ?? "schedule", recipient, event, dedupeKey: String(dedupeKey), schedule: scheduleId,
    title: pick(payload.title, recipient), message: pick(payload.message, recipient),
    link: link ?? (scheduleId ? `/schedule?task=${scheduleId}` : "/schedule"),
    public: !!pick(payload.public, recipient),
  }));
};

// Each write is an upsert keyed on (recipient, event, dedupeKey), so retrying, a
// double submit, or two scheduler instances never notify anyone twice.
export const opsFor = (items) =>
  items.map((it) => ({
    updateOne: {
      filter: { recipient: it.recipient, event: it.event, dedupeKey: String(it.dedupeKey) },
      update: {
        $setOnInsert: {
          type: it.type ?? "schedule", schedule: it.schedule ?? null, title: it.title, message: it.message,
          link: it.link || (it.schedule ? `/schedule?task=${it.schedule}` : "/schedule"),
          public: !!it.public, readAt: null,
        },
      },
      upsert: true,
    },
  }));

const isDuplicateOnly = (err) =>
  err?.code === 11000 || (err?.writeErrors?.length && err.writeErrors.every((w) => w.code === 11000 || w.err?.code === 11000));

// Writes the items. A duplicate is success (it was already recorded).
// strict: any other error is thrown, so the caller can retry. Otherwise it is logged.
// Returns true when every item is recorded.
export const writeItems = async (items, { session = null, strict = false } = {}) => {
  if (!items.length) return true;
  try {
    await Notification.bulkWrite(opsFor(items), { ordered: false, ...(session ? { session } : {}) });
    return true;
  } catch (err) {
    if (isDuplicateOnly(err)) return true;
    if (strict) throw err;
    console.error("[schedules notify]", err);
    return false;
  }
};

// Writes one notification per recipient (FSR-SCH-026). Call it only AFTER the
// change it reports has been saved.
//   default : a failure is logged and never fails the request that caused it.
//   strict  : errors are thrown (used by the reminder jobs so a failed delivery is
//             retried on the next run, NFSR-SCH-007).
export const notify = async (recipients, payload, { session = null, strict = false } = {}) => {
  const items = buildItems(recipients, payload);
  if (!items.length) return true;
  return writeItems(items, { session, strict });
};

// Many different events in ONE database call (an import of 500 tasks must not make
// 500 round trips, NFSR-SCH-005). entries: [{ recipients, payload }].
export const notifyMany = async (entries, opts = {}) => {
  const items = entries.flatMap((e) => buildItems(e.recipients, e.payload));
  return writeItems(items, opts);
};

export const nameOf = (u) => (u ? `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() || "someone" : "someone");

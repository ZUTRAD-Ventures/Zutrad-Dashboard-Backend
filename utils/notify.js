import Notification from "../models/Notification.js";
import User from "../models/User.js";

// Eligible person = approved AND not deactivated (FSR-SCH-003).
export const ELIGIBLE = { isApproved: true, isActive: { $ne: false } };

// Every active Admin and Super Admin.
export const adminIds = async () => {
  const rows = await User.find({ role: { $in: ["administrator", "superadmin"] }, ...ELIGIBLE }).select("_id");
  return rows.map((u) => String(u._id));
};

// Writes one notification per recipient (FSR-SCH-026). Each write is an upsert
// keyed on (recipient, event, dedupeKey), so retrying, a double submit, or two
// scheduler instances never notify anyone twice. Call it only AFTER the change
// it reports has been saved (or, with a session, inside the same transaction).
//   title / message / public may be a function of the recipient id, for events
//   where people need different wording or the previous assignee must not see
//   task details (FSR-SCH-029).
//   default : a failure is logged and never fails the request that caused it.
//   strict  : errors are thrown (used inside an atomic save, FSR-SCH-035).
export const notify = async (recipients, payload, { session = null, strict = false } = {}) => {
  const unique = [...new Set((recipients ?? []).filter(Boolean).map(String))];
  if (!unique.length) return;
  const { event, dedupeKey, scheduleId = null, link } = payload;
  const pick = (v, id) => (typeof v === "function" ? v(id) : v);
  const ops = unique.map((recipient) => ({
    updateOne: {
      filter: { recipient, event, dedupeKey: String(dedupeKey) },
      update: {
        $setOnInsert: {
          type: "schedule", schedule: scheduleId,
          title: pick(payload.title, recipient), message: pick(payload.message, recipient),
          link: link ?? (scheduleId ? `/schedule?task=${scheduleId}` : "/schedule"),
          public: !!pick(payload.public, recipient), readAt: null,
        },
      },
      upsert: true,
    },
  }));
  try {
    await Notification.bulkWrite(ops, { ordered: false, ...(session ? { session } : {}) });
  } catch (err) {
    const dupOnly = err?.code === 11000 || (err?.writeErrors?.length && err.writeErrors.every((w) => w.code === 11000 || w.err?.code === 11000));
    if (strict && !dupOnly) throw err;
    if (!dupOnly) console.error("[schedules notify]", err);
  }
};

export const nameOf = (u) => (u ? `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() || "someone" : "someone");

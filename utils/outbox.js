import PendingNotification, { OUTBOX_MAX_ATTEMPTS } from "../models/PendingNotification.js";
import { buildItems, writeItems } from "./notify.js";
import { maybeFail } from "./faultInjection.js";

// NFSR-SCH-001: notifications for a saved change travel through an outbox.
//
//   1. enqueue()  - inside the atomic save. Rolled back together with the change.
//   2. deliver()  - right after the save has committed. Never throws. A failure
//                   leaves the row pending; the saved change stays exactly as saved.
//   3. retryDue() - run every minute by the scheduler. Backs off, then gives up
//                   loudly (status "failed" + console.error) after the last attempt.
const BACKOFF_MS = [5000, 30000, 120000, 600000, 1800000, 3600000, 21600000, 86400000];
const backoff = (attempts) => BACKOFF_MS[Math.min(Math.max(attempts - 1, 0), BACKOFF_MS.length - 1)];

// entries: [{ recipients, payload }]  (same shape as notifyMany)
export const enqueue = async (entries, { session = null, undo = null, step = () => {} } = {}) => {
  const items = entries.flatMap((e) => buildItems(e.recipients, e.payload));
  if (!items.length) return null;
  await step("outbox");
  const [doc] = await PendingNotification.create([{ items }], session ? { session } : {});
  if (undo) undo.push(() => PendingNotification.deleteOne({ _id: doc._id }));
  return doc._id;
};

export const deliver = async (id) => {
  if (!id) return true;
  try {
    const row = await PendingNotification.findOneAndUpdate(
      { _id: id, status: "pending" }, { $inc: { attempts: 1 } }, { new: true }
    );
    if (!row) return true; // already delivered (or not ours)
    try {
      maybeFail("notify_delivery"); // test-only fault injection
      await writeItems(row.items.map((i) => i.toObject()), { strict: true });
      await PendingNotification.updateOne({ _id: row._id }, { $set: { status: "delivered", deliveredAt: new Date(), lastError: "" } });
      return true;
    } catch (err) {
      const giveUp = row.attempts >= OUTBOX_MAX_ATTEMPTS;
      await PendingNotification.updateOne({ _id: row._id }, {
        $set: { status: giveUp ? "failed" : "pending", lastError: String(err?.message ?? err).slice(0, 500), nextAttemptAt: new Date(Date.now() + backoff(row.attempts)) },
      });
      console.error(`[schedules outbox] delivery ${giveUp ? "FAILED permanently" : "failed, will retry"} (attempt ${row.attempts}):`, err?.message ?? err);
      return false;
    }
  } catch (err) {
    console.error("[schedules outbox]", err?.message ?? err);
    return false;
  }
};

export const retryDue = async (now = new Date(), limit = 200) => {
  const due = await PendingNotification.find({ status: "pending", nextAttemptAt: { $lte: now } }).sort({ nextAttemptAt: 1 }).limit(limit).select("_id");
  let delivered = 0;
  for (const row of due) if (await deliver(row._id)) delivered += 1;
  return delivered;
};

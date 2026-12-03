// One-off migration (FSR-SCH-013): tasks used to keep only their CURRENT
// deadline. They now keep every deadline they have had, so the original and the
// revised ones can be shown. Run once after deploying:
//
//   node scripts/migrate-schedule-deadline-history.js
//
// For each task without a deadlineHistory, the history is rebuilt from what was
// recorded: the original deadline is the due date the earliest approved
// correction replaced (or the current due date if it never changed), followed by
// one entry per approved due-date correction. Nothing already recorded is
// changed; only the new deadlineHistory field is added. Safe to run more than once.
import dotenv from "dotenv";
import connectDB from "../config/db.js";
import mongoose from "mongoose";
import { endOfBusinessDay } from "../utils/businessTime.js";

dotenv.config();

const noonUtc = (key) => new Date(`${key}T12:00:00.000Z`);
const keyOf = (d) => new Date(d).toISOString().slice(0, 10);

const main = async () => {
  try {
    await connectDB();
    // Native collections on purpose: this adds a field to Completed/Cancelled
    // tasks too, which the model's guards (rightly) refuse for normal code.
    const schedules = mongoose.connection.collection("schedules");
    const corrections = mongoose.connection.collection("schedulecorrections");

    const todo = await schedules.find({ $or: [{ deadlineHistory: { $exists: false } }, { deadlineHistory: { $size: 0 } }] }).toArray();
    console.log(`Tasks without a deadline history: ${todo.length}`);

    let withRevisions = 0;
    for (const task of todo) {
      const revs = (await corrections
        .find({ schedule: task._id, status: "approved", "after.dueDate": { $exists: true } })
        .sort({ reviewedAt: 1 })
        .toArray());

      const originalKey = revs.length ? revs[0].before.dueDate : keyOf(task.dueDate);
      const entries = [{
        dueDate: noonUtc(originalKey), deadlineAt: endOfBusinessDay(originalKey),
        effectiveFrom: task.createdAt ?? task.dueDate, setBy: task.createdBy ?? null, reason: "Original deadline", correction: null,
      }];
      for (const c of revs) {
        entries.push({
          dueDate: noonUtc(c.after.dueDate), deadlineAt: endOfBusinessDay(c.after.dueDate),
          effectiveFrom: c.reviewedAt ?? c.updatedAt, setBy: c.reviewedBy ?? null, reason: c.reason ?? "", correction: c._id,
        });
      }
      if (revs.length) withRevisions++;
      await schedules.updateOne({ _id: task._id }, { $set: { deadlineHistory: entries } });
    }
    console.log(`Done. ${todo.length} task(s) updated, ${withRevisions} of them had their deadline changed.`);
  } catch (err) {
    console.error("Migration failed:", err.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

main();

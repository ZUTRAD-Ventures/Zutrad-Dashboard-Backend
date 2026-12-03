import mongoose from "mongoose";

// ── BusinessCalendar (FSR-SCH-031) ────────────────────────────────────────────
// One shared row (key "default") that every Schedule rule reads: working days,
// holidays, timezone and the working-day hours. Only a Super Admin writes it.
const HolidaySchema = new mongoose.Schema(
  { date: { type: String, required: true }, name: { type: String, required: true, trim: true, maxlength: 80 } },
  { _id: false }
);

const BusinessCalendarSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    timezone: { type: String, default: "Africa/Lagos" },
    workingDays: { type: [Number], default: [1, 2, 3, 4, 5] }, // 0 = Sunday ... 6 = Saturday
    workdayStart: { type: String, default: "09:00" },
    workdayEnd: { type: String, default: "17:00" },
    reminderLeadMinutes: { type: Number, default: 30 }, // assignee reminder = end minus this
    holidays: { type: [HolidaySchema], default: [] },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

export default mongoose.model("BusinessCalendar", BusinessCalendarSchema);

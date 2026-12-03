import mongoose from "mongoose";

// Single settings row for the Schedule feature (FSR-SCH-022). Only Super Admins
// may change it.
export const DEFAULT_ARCHIVE_DAYS = 21;
export const ARCHIVE_DAYS_MIN = 1;
export const ARCHIVE_DAYS_MAX = 3650;

const ScheduleSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "schedule", unique: true },
    // Days after a task is Completed or Cancelled before it moves to the archive view.
    archiveAfterDays: { type: Number, default: DEFAULT_ARCHIVE_DAYS, min: ARCHIVE_DAYS_MIN, max: ARCHIVE_DAYS_MAX },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

export default mongoose.model("ScheduleSettings", ScheduleSettingsSchema);

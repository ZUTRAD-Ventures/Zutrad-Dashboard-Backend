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

    // NFSR-SCH-002: how the archive job is doing, so a job that has stopped (or keeps
    // failing) is visible instead of silent. Written by jobs/archiveSchedules.js only.
    archiveLastRunAt: { type: Date, default: null },
    archiveLastSuccessAt: { type: Date, default: null },
    archiveLastStatus: { type: String, enum: ["", "ok", "failed"], default: "" },
    archiveLastError: { type: String, default: "" },
    archiveLastCount: { type: Number, default: 0 },
  },
  { timestamps: true }
);

export default mongoose.model("ScheduleSettings", ScheduleSettingsSchema);

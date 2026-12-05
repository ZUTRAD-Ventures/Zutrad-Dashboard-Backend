import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";

const UserSchema = new mongoose.Schema({
  firstName:    { type: String, required: true, trim: true },
  surname:      { type: String, required: true, trim: true },
  email:        { type: String, required: true, unique: true, lowercase: true },
  passwordHash: { type: String, required: true },
  role: {
    type: String,
    enum: ["superadmin", "administrator", "engineer", "management"],
    default: "engineer",
  },
  permissions:   { type: [String], default: [] },
  isFirstLogin:  { type: Boolean, default: true },
  isApproved:    { type: Boolean, default: false }, // ← ties into your pending signups flow
  // FSR-SCH-025: staff this person may assign tasks to when importing (set by a
  // Super Admin). Empty = themselves only. Admins and Super Admins are not limited.
  scheduleScope: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  // false = deactivated: kept for history but cannot be assigned new tasks.
  isActive:      { type: Boolean, default: true },

  // ── per-user settings ──────────────────────────────────────────────
  // Mirrors the fields owned by useSettingsPage on the frontend.
  // Kept as a nested object (rather than top-level fields) so it can be
  // returned/replaced as a single unit and doesn't crowd the main
  // user document.
  settings: {
    notifMaintenance: { type: Boolean, default: true },
    notifReports:     { type: Boolean, default: true },
    notifSupply:      { type: Boolean, default: false },
    notifLowStock:    { type: Boolean, default: true },
    sessionTimeout:   { type: String, default: "30" },
    dateFormat:       { type: String, default: "DD/MM/YYYY" },
  },
}, { timestamps: true });

// Never return the hash over the wire
UserSchema.methods.toSafeObject = function () {
  const { passwordHash, __v, ...safe } = this.toObject();
  return safe; // includes isApproved, isFirstLogin, role, permissions, settings, etc.
};

// Short reference number (US-0001) shown in the Users table.
UserSchema.plugin(refNumberPlugin, { name: "user", prefix: "US" });

export default mongoose.model("User", UserSchema);
import mongoose from "mongoose";

// Machine master data (FSR-STO-028, 054-056). The _id is the STABLE machine ID
// every record points at (FSR-STO-021): renaming or deactivating a category never
// rewrites a historical reference. A renamed category keeps its old name as an
// alias, so stored names, import files and client machines still resolve.
const aliasSchema = new mongoose.Schema({
  value: { type: String, required: true, trim: true, maxlength: 100 },
  key: { type: String, required: true },
}, { _id: false });

const machineCategorySchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
  nameKey: { type: String, required: true },
  // FSR-STO-054: two to four capital letters, unique across ALL categories (active or not).
  prefix: { type: String, required: true, match: /^[A-Z]{2,4}$/ },
  aliases: { type: [aliasSchema], default: [] },
  // Every name and alias key, for the cross-category uniqueness index.
  labelKeys: { type: [String], default: [] },
  isActive: { type: Boolean, default: true },
  deactivatedAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true });

machineCategorySchema.index({ prefix: 1 }, { unique: true, name: "uniq_machine_prefix" });
machineCategorySchema.index({ labelKeys: 1 }, { unique: true, name: "uniq_machine_label" });

export default mongoose.models.MachineCategory || mongoose.model("MachineCategory", machineCategorySchema);

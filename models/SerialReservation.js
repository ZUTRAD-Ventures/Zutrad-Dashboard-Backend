import mongoose from "mongoose";
import immutableRecords from "../utils/immutableRecords.js";

// Every serial ever issued or kept by the system has exactly one row here, and
// rows are never changed or removed. That is what makes a serial permanent:
//   - FSR-STO-040: _id is the serial, so two saves can never hold the same one
//     (a second insert fails on the primary key, whatever else goes wrong).
//   - FSR-STO-046: deleting or archiving a Store record leaves its reservation
//     behind, so the number is never handed out again.
// (A database administrator can still edit this collection directly; give the
// application user insert/find rights only if that must be prevented.)
const schema = new mongoose.Schema(
  {
    _id: { type: String, required: true },                 // "MC-0042"
    prefix: { type: String, required: true, index: true },
    seq: { type: Number, required: true, min: 1 },
    // generated = issued by the server, import = kept from an import row,
    // migration = legacy record renumbered by scripts/migrate-store-serials.js
    source: { type: String, enum: ["generated", "import", "migration"], required: true },
    // what the serial was issued to (so reports can tell parts from consumables)
    itemType: { type: String, default: "part" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
schema.index({ prefix: 1, seq: 1 }, { unique: true });
schema.plugin(immutableRecords, { name: "Serial reservation" });

export default mongoose.models.SerialReservation || mongoose.model("SerialReservation", schema);

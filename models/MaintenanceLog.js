import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";

const maintenanceLogSchema = new mongoose.Schema(
  {
    message: { type: String, required: true },
    machine: {
      type: String,
      required: true,
      enum: ["MACSA ID", "SAVEMA", "SOJET", "BESTCODE", "HITACHI", "EIDOS", "MARKEM IMARJE"],
    },
    machineSerialNumber: { type: String, trim: true },
    machineId: { type: String, trim: true },
    maintenanceDay: { type: Date, required: true },
    isDone: { type: Boolean, default: false },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    client: { type: mongoose.Schema.Types.ObjectId, ref: "Client", required: true },
  },
  { timestamps: true }
);

// Short reference number (MT-0001).
maintenanceLogSchema.plugin(refNumberPlugin, { name: "maintenance", prefix: "MT" });

const MaintenanceLog = mongoose.models.MaintenanceLog || mongoose.model("MaintenanceLog", maintenanceLogSchema);

export default MaintenanceLog;
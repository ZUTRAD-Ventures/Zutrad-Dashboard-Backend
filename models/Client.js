import mongoose from "mongoose";
import { refNumberPlugin } from "../utils/refNumber.js";
import { MACHINE_TYPES, canonicalMachine, isActiveMachineName } from "../utils/machineCatalog.js";

const MachineSchema = new mongoose.Schema({
  serialNumber: { type: String, required: true },
  // The Client Machines page sends "Macsa ID", "Savema", "BestCode"... while older
  // records may hold "MACSA ID". Any casing is accepted when saving and the same
  // canonical form as the Store page is returned when reading.
  machine: {
    type: String,
    required: true,
    set: canonicalMachine,
    get: canonicalMachine,
    validate: {
      validator: (v) => isActiveMachineName(v),
      message: (props) => `${props.value} is not a valid machine type. Use one of: ${MACHINE_TYPES.join(", ")}.`,
    },
  },
  lineInstalled: { type: Number },
  installedDate: { type: Date },
  maintenanceCycle: { type: Number },
  lastMaintenanceDate: { type: Date },
  usageStatus: { type: String },
}, { toJSON: { getters: true } });

const ClientSchema = new mongoose.Schema(
  {
    companyName: { type: String, required: true, trim: true },
    address: { type: String, trim: true },
    // Existing clients remain active unless explicitly deactivated. Store
    // allocations may only target clients whose isActive flag is not false.
    // FSR-SUP-003: only an active client can receive a supply. Records created
    // before this field existed count as active (the check is `!== false`).
    isActive: { type: Boolean, default: true },
    machines: { type: [MachineSchema], default: [] },
  },
  { timestamps: true, toJSON: { getters: true } }
);

// Short, human-friendly number (CL-0001) shown in the UI instead of the long Mongo _id.
ClientSchema.plugin(refNumberPlugin, { name: "client", prefix: "CL" });

const Client = mongoose.models.Client || mongoose.model("Client", ClientSchema);
export default Client;
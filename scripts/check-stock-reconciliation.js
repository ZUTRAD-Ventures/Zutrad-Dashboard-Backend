// NFSR-STO-001: node scripts/check-stock-reconciliation.js   (exit 1 when any discrepancy is found; read-only)
import mongoose from "mongoose";
import dotenv from "dotenv";
import { reconcileStock } from "../services/reconciliation.js";

dotenv.config();
await mongoose.connect(process.env.MONGO_URI);
const r = await reconcileStock();
console.log(r.ok ? `Stock reconciles (${r.checkedAllocations} allocations).` : r.discrepancies.map((x) => `[${x.code}] ${x.message}`).join("\n"));
await mongoose.disconnect();
process.exit(r.ok ? 0 : 1);

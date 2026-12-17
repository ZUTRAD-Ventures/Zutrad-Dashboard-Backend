import "dotenv/config";
import express from "express";
import cors from "cors";
import { prepareIndexes } from "./utils/startupIndexes.js";
import { applyDbConstraints } from "./utils/dbConstraints.js";
import connectDB from "./config/db.js";
import authRoutes from "./routes/auth.js";
import clientRoutes from "./routes/client.js";
import maintenanceRoutes from "./routes/maintenance.js";
import storeRoutes from "./routes/store.js";
import reportRoutes from "./routes/report.js";
import supplyRoutes from "./routes/supply.js";
import calendarRoutes from "./routes/calendar.js";
import scheduleRoutes from "./routes/schedule.js";
import { startSupplyJobs } from "./jobs/supplyJobs.js";
import { startScheduleJobs } from "./jobs/scheduleJobs.js";
import { startEndOfDayAlerts } from "./jobs/endOfDayAlerts.js";
import { startReportArchiver } from "./jobs/archiveReports.js";
import { corsOptions, httpsRequired, requireHttps, securityHeaders, trustProxySetting } from "./utils/security.js";
import { loadCalendar } from "./utils/businessCalendar.js";
import BusinessCalendar from "./models/BusinessCalendar.js";
import ScheduleExportLog from "./models/ScheduleExportLog.js";
import ScheduleHistory from "./models/ScheduleHistory.js";
import ScheduleCorrection from "./models/ScheduleCorrection.js";
import ScheduleCancellation from "./models/ScheduleCancellation.js";
import ScheduleSettings from "./models/ScheduleSettings.js";
import Notification from "./models/Notification.js";
import ScheduleAudit from "./models/ScheduleAudit.js";
import PendingNotification from "./models/PendingNotification.js";
import StockAllocation from "./models/StockAllocation.js";
import StockMovement from "./models/StockMovement.js";
import StockOperationRequest from "./models/StockOperationRequest.js";
import StockItemHistory from "./models/StockItemHistory.js";
import StoreItem from "./models/StoreItem.js";
import SupplyLedger from "./models/SupplyLedger.js";
import SerialReservation from "./models/SerialReservation.js";
import Counter from "./models/Counter.js";
import MachineCategory from "./models/MachineCategory.js";
import StoreSettings from "./models/StoreSettings.js";
import PartAssignment from "./models/PartAssignment.js";
import StoreImportBatch from "./models/StoreImportBatch.js";
import MigrationException from "./models/MigrationException.js";
import { ensureMachineCategories } from "./services/machineCategories.js";
import { ensureSerialCounters } from "./services/serialAllocator.js";
import mongoose from "mongoose";
import Supply from "./models/Supply.js";
import SupplyApproval from "./models/SupplyApproval.js";
import Obligation from "./models/Obligation.js";
import AccountingPeriod from "./models/AccountingPeriod.js";
import "./services/supply/index.js"; // registers every kind of Supply request

// Make sure the collections and indexes exist up front: MongoDB transactions
// (used for atomic corrections and imports) cannot create collections on older servers.
const SCHEDULE_MODELS = [ScheduleHistory, ScheduleCorrection, ScheduleCancellation, ScheduleSettings, Notification, BusinessCalendar, ScheduleExportLog, ScheduleAudit, PendingNotification];
// Both modules share StockMovement and SupplyLedger: initialize each only once.
import {initializeSerialMigrationGate} from "./services/migration.js";
import SupplyImportBatch from "./models/SupplyImportBatch.js";
import SupplyReminderSettings from "./models/SupplyReminderSettings.js";
const STOCK_MODELS = [StoreItem, StockAllocation, StockMovement, StockOperationRequest, StockItemHistory, SupplyLedger, SerialReservation, Counter, MachineCategory, StoreSettings, PartAssignment, StoreImportBatch, MigrationException, SupplyReminderSettings, SupplyImportBatch, Supply, SupplyApproval, Obligation, AccountingPeriod];

async function start() {
  await connectDB();
  await prepareIndexes({ scheduleModels: SCHEDULE_MODELS, stockModels: STOCK_MODELS });
  if (process.env.STORE_DB_VALIDATORS !== "0") await applyDbConstraints(mongoose.connection.db); // NFSR-STO-002 (set STORE_DB_VALIDATORS=0 to skip)
  await ensureMachineCategories();
  await ensureSerialCounters();
  await initializeSerialMigrationGate();
  // NFSR-SCH-001: Schedule saves are atomic only on a replica set (or Atlas). Say so
  // loudly instead of silently falling back to the slower undo-based path.
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== "isdbgrid") {
      console.warn("[schedules/store] WARNING: MongoDB is not a replica set. Schedule corrections, stock transfers/adjustments/receipts, and Supply borrowing use multi-document atomic workflows; a replica set (a one-node replica set is fine) is required in production for crash-safe atomicity.");
    }
  } catch { /* not worth stopping the server for */ }
  await loadCalendar();
  startSupplyJobs();
  startScheduleJobs();
  startEndOfDayAlerts();
  startReportArchiver();
  app.listen(process.env.PORT || 5000, () =>
    console.log(`Server running on port ${process.env.PORT || 5000}`)
  );
}
const app = express();
app.disable("x-powered-by");
// Behind a TLS-terminating proxy (nginx, a load balancer, Render, ...) set
// TRUST_PROXY=1 so req.secure reflects the visitor's real connection.
app.set("trust proxy", trustProxySetting());
// NFSR-REP-003: plain-HTTP calls are refused in production, and every response
// carries no-store / nosniff style headers.
const enforceHttps = httpsRequired();
app.use(requireHttps(enforceHttps));
app.use(securityHeaders);
if (process.env.NODE_ENV === "production" && !process.env.CORS_ORIGINS) {
  console.warn("[security] CORS_ORIGINS is not set: any website can call this API from a browser. Set it to your front-end address.");
}
app.use(cors(corsOptions()));
// 1mb so a 500-row store import fits in one request
app.use(express.json({ limit: "1mb" }));
app.use("/auth", authRoutes);
app.use("/clients", clientRoutes);
app.use("/maintenance", maintenanceRoutes);
app.use("/store", storeRoutes);
app.use("/reports", reportRoutes);
app.use("/supply", supplyRoutes);
app.use("/calendar", calendarRoutes);
app.use("/schedules", scheduleRoutes);
// Do not accept requests until required collections, indexes and master data exist.
start().catch((error) => {
  console.error("[startup]", error.message);
  process.exit(1);
});

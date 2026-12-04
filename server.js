import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import connectDB from "./config/db.js";
import authRoutes from "./routes/auth.js";
import clientRoutes from "./routes/client.js";
import maintenanceRoutes from "./routes/maintenance.js";
import storeRoutes from "./routes/store.js";
import reportRoutes from "./routes/report.js";
import supplyRoutes from "./routes/supply.js";
import calendarRoutes from "./routes/calendar.js";
import scheduleRoutes from "./routes/schedule.js";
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
dotenv.config();
// Make sure the collections and indexes exist up front: MongoDB transactions
// (used for atomic corrections and imports) cannot create collections on older servers.
const SCHEDULE_MODELS = [ScheduleHistory, ScheduleCorrection, ScheduleCancellation, ScheduleSettings, Notification, BusinessCalendar, ScheduleExportLog];
connectDB()
  .then(() =>
    Promise.all(SCHEDULE_MODELS.map((m) => m.createCollection().catch(() => {}).then(() => m.syncIndexes().catch((e) => console.error("[indexes]", e.message)))))
  )
  .then(loadCalendar) // the shared business calendar (timezone, working days, holidays)
  .then(() => {
    startScheduleJobs(); // archive + overdue alerts (hourly)
    startEndOfDayAlerts(); // 16:30 / 17:00 style alerts (every minute, deduplicated)
    startReportArchiver(); // archives Approved / Rejected / Withdrawn reports after 90 days (was never started before)
  });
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
app.listen(process.env.PORT || 5000, () =>
  console.log(`Server running on port ${process.env.PORT || 5000}`)
);

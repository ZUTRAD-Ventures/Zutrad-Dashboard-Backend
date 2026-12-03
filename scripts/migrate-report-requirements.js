// One-off migration for the Report requirements (FSR-REP-001..010).
//   1. Grants the new "reportSubmit" permission to every user who already holds
//      "reports", so people who could submit before still can.
//   2. Backfills status metadata on existing reports (version, archived, reviews).
//   3. Backfills closedAt (start of the 90-day archive clock and retention
//      period) and the retention class of existing reports.
//   4. Scans attachments saved before malware scanning existed. Only files that
//      scan clean become available; the rest stay hidden ("unverified").
//
// Usage:  CLAMAV_HOST=... node scripts/migrate-report-requirements.js
// Safe to run more than once.
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import dotenv from "dotenv";
import connectDB from "../config/db.js";
import User from "../models/User.js";
import Report from "../models/Report.js";
import { scanFile, isScannerConfigured } from "../utils/malwareScan.js";
import { classifyReport, terminalSince, TERMINAL_STATUSES } from "../utils/reportRetention.js";

dotenv.config();
const UPLOAD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../uploads/reports");

const main = async () => {
  await connectDB();

  const granted = await User.updateMany(
    { permissions: "reports", role: { $ne: "superadmin" } },
    { $addToSet: { permissions: "reportSubmit" } }
  );
  console.log(`reportSubmit granted to ${granted.modifiedCount} user(s).`);

  await Report.updateMany({ version: { $exists: false } }, { $set: { version: 1 } });
  await Report.updateMany({ archived: { $exists: false } }, { $set: { archived: false } });
  await Report.updateMany({ reviews: { $exists: false } }, { $set: { reviews: [] } });
  for (const key of ["lineNumber", "invoiceNumber", "poNumber", "waybillNumber"]) {
    await Report.updateMany({ [key]: { $exists: false } }, { $set: { [key]: "" } });
  }
  // Raw collection access: Mongoose would show schema defaults for fields that
  // are really missing. Only missing values are filled, so re-running is safe.
  let closedFilled = 0, classed = 0;
  for (const r of await Report.collection.find({ status: { $in: TERMINAL_STATUSES }, closedAt: null }).toArray()) {
    await Report.collection.updateOne({ _id: r._id }, { $set: { closedAt: terminalSince(r) } });
    closedFilled++;
  }
  for (const r of await Report.collection.find({ retentionClass: { $exists: false } }).toArray()) {
    await Report.collection.updateOne({ _id: r._id }, { $set: { retentionClass: classifyReport(r) } });
    classed++;
  }
  console.log(`Report metadata backfilled (closedAt: ${closedFilled}, retention class: ${classed}).`);

  if (!isScannerConfigured()) {
    console.log("CLAMAV_HOST is not set: legacy attachments stay unverified (hidden) until you re-run with a scanner.");
    return;
  }

  let clean = 0, blocked = 0;
  const reports = await Report.find({ "attachments.scanStatus": { $ne: "clean" } });
  for (const report of reports) {
    for (const att of report.attachments) {
      if (att.scanStatus === "clean") continue;
      try {
        const verdict = await scanFile(path.join(UPLOAD_DIR, path.basename(att.storedName)));
        if (verdict.status === "clean") {
          att.scanStatus = "clean"; att.scannedAt = new Date(); clean++;
        } else { blocked++; console.warn(`Unsafe: report ${report._id} / ${att.storedName} (${verdict.signature})`); }
      } catch (e) { blocked++; console.warn(`Not verified: ${att.storedName} (${e.message})`); }
    }
    await report.save();
  }
  console.log(`Legacy attachments: ${clean} verified clean, ${blocked} left unavailable.`);
};

main()
  .then(() => mongoose.disconnect().then(() => process.exit(0)))
  .catch((err) => { console.error(err); process.exit(1); });

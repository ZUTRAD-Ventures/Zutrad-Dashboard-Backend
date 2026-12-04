// Usage:  npm run check:reports
// Reads every report and the upload folder and lists problems: attachment files
// that are missing, files nothing refers to, and records that do not agree with
// themselves (NFSR-REP-004). It only READS; it never changes or deletes anything.
// Exit code 0 = clean, 1 = problems found, 2 = the check could not run.
import "dotenv/config";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import connectDB from "../config/db.js";
import Report from "../models/Report.js";
import Client from "../models/Client.js";
import { checkReportIntegrity } from "../utils/reportIntegrity.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, "../../uploads/reports");

try {
  await connectDB();
  const result = await checkReportIntegrity({ Report, Client, uploadDir: UPLOAD_DIR });
  console.log(`Checked ${result.checkedReports} reports and ${result.checkedFiles} stored files.`);
  if (!result.issueCount) {
    console.log("No integrity problems found.");
  } else {
    console.log(`${result.issueCount} problem(s):`, result.summary);
    for (const i of result.issues) console.log(`- [${i.type}] ${i.reportId ?? "-"} ${i.detail}`);
  }
  await mongoose.disconnect();
  process.exit(result.issueCount ? 1 : 0);
} catch (err) {
  console.error("Integrity check could not run:", err.message);
  process.exit(2);
}

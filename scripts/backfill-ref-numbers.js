// Gives a refNo to records created before refNo existed, oldest first, so the
// numbers follow the order the records were made. Safe to re-run: records that
// already have a refNo are skipped.
//
//   node scripts/backfill-ref-numbers.js              fill in missing numbers only
//   node scripts/backfill-ref-numbers.js --renumber   wipe and renumber EVERYTHING
//                                                     from 0001 (use once, e.g. after
//                                                     changing the prefix format)
import "dotenv/config";
import mongoose from "mongoose";
import Counter from "../models/Counter.js";
import Report from "../models/Report.js";
import Client from "../models/Client.js";
import Supply from "../models/Supply.js";
import StoreItem from "../models/StoreItem.js";
import User from "../models/User.js";
import MaintenanceLog from "../models/MaintenanceLog.js";
import Schedule from "../models/Schedule.js";
import CalendarEvent from "../models/calendarevents.js";
import { nextRef } from "../utils/refNumber.js";

const TARGETS = [
  { model: Report, name: "report", prefix: "RP" },
  { model: Client, name: "client", prefix: "CL" },
  { model: Supply, name: "supply", prefix: "SP" },
  { model: StoreItem, name: "store", prefix: "ST" },
  { model: User, name: "user", prefix: "US" },
  { model: MaintenanceLog, name: "maintenance", prefix: "MT" },
  { model: Schedule, name: "schedule", prefix: "SC" },
  { model: CalendarEvent, name: "calendar", prefix: "CE" },
];

const renumber = process.argv.includes("--renumber");

await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI || "mongodb://127.0.0.1:27017/zutrad");

for (const { model, name, prefix } of TARGETS) {
  let filter = { $or: [{ refNo: { $exists: false } }, { refNo: null }, { refNo: "" }] };
  if (renumber) {
    await model.collection.updateMany({}, { $unset: { refNo: "" } });
    await Counter.deleteOne({ _id: name });
    filter = {};
  }
  const missing = await model.find(filter).sort({ createdAt: 1, _id: 1 }).select("_id").lean();
  for (const { _id } of missing) {
    // collection.updateOne skips validation hooks and the `immutable` guard
    await model.collection.updateOne({ _id }, { $set: { refNo: await nextRef(name, prefix) } });
  }
  console.log(`${name}: ${missing.length} numbered`);
}

await mongoose.disconnect();

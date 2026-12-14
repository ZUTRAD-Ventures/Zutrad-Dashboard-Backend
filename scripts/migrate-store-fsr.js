// One-time migration for the FSR-STO update (serial sequences, legacy
// classification, machine ids). Safe to run more than once.
//
//   node scripts/migrate-store-fsr.js            # PREVIEW: prints what would happen, changes nothing
//   node scripts/migrate-store-fsr.js --apply    # does it
//
// What --apply does (see services/migration.js):
//   * seeds every serial sequence from the highest serial that already exists;
//   * registers canonical legacy serials as permanently reserved;
//   * NEVER renumbers anything: malformed / duplicate / prefix-mismatched serials
//     are listed in the exception queue and BLOCK new registrations until a Super
//     Admin resolves them (Store settings -> Legacy data review);
//   * parts without proof of a deliberate Main/Spare choice are quarantined for
//     Super Admin classification; consumables lose the meaningless default;
//   * back-fills the stable machine id and the creating user.
// Take a database backup first.
import dotenv from "dotenv";
import mongoose from "mongoose";
import connectDB from "../config/db.js";
import { ensureMachineCategories } from "../services/machineCategories.js";
import { applyMigration, previewMigration } from "../services/migration.js";

dotenv.config();
const APPLY = process.argv.includes("--apply");

await connectDB();
await ensureMachineCategories();
const preview = await previewMigration();
console.log(JSON.stringify(preview, null, 2));
if (!APPLY) {
  console.log("\nPreview only. Re-run with --apply to make these changes.");
} else {
  console.log("\nApplying...\n", JSON.stringify(await applyMigration({}), null, 2));
}
await mongoose.disconnect();

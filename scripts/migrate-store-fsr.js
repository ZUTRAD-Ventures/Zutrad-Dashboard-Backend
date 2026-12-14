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
import { ensureMachineCategories,refreshCatalog } from "../services/machineCategories.js";
import { applyMigration, previewMigration } from "../services/migration.js";

dotenv.config();
const APPLY = process.argv.includes("--apply");

try{
 if(APPLY){
  if(process.env.CONFIRM_BACKUP_AND_MAINTENANCE!=='yes')throw new Error('Apply requires a verified backup and maintenance window: CONFIRM_BACKUP_AND_MAINTENANCE=yes.');
  await connectDB();await ensureMachineCategories();
 }else{
  const uri=process.env.CUTOVER_READONLY_URI||process.env.MONGODB_URI||process.env.MONGO_URI;
  if(!uri)throw new Error('Provide a read-only database URI.');
  await mongoose.connect(uri,{autoIndex:false,autoCreate:false});await refreshCatalog();
 }
 console.log(JSON.stringify(await previewMigration(),null,2));
 if(APPLY)console.log(JSON.stringify(await applyMigration({}),null,2));
 else console.log('Preview only. No data modified.');
}catch(e){console.error(e.message);process.exitCode=1;}finally{await mongoose.disconnect();}

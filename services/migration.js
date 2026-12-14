// One-time legacy-data migration (FSR-STO-051 serials, FSR-STO-057 classification).
//
// Principles taken from the requirements:
//   * legacy serials are PRESERVED, never renumbered;
//   * malformed / duplicate / mismatched values are REPORTED, not guessed;
//   * the preview changes nothing;
//   * new registrations stay blocked while any serial discrepancy is open.
// Safe to run more than once (idempotent).
import {runStockAtomic} from "../utils/atomic.js";
import AuditLog from "../models/AuditLog.js";
import StoreItem from "../models/StoreItem.js";
import StockMovement from "../models/StockMovement.js";
import StockItemHistory from "../models/StockItemHistory.js";
import SerialReservation from "../models/SerialReservation.js";
import Counter from "../models/Counter.js";
import MigrationException from "../models/MigrationException.js";
import StoreSettings from "../models/StoreSettings.js";
import { counterNameFor, parseSerial, prefixForMachine } from "../utils/serialFormat.js";
import { resolveMachine } from "../utils/machineCatalog.js";
import { getSettings, toObjectIdOrUndefined } from "./storeCore.js";

const upper = (s) => String(s ?? "").trim().toUpperCase();

// Pure part: classify every item's serial. Returns seeds + discrepancies.
export const analyseSerials = (items) => {
  const seeds = {};
  const discrepancies = [];
  const groups = new Map();
  for (const item of items) {
    const key = upper(item.serialNumber);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const item of items) {
    const serial = String(item.serialNumber ?? "");
    const parsed = parseSerial(serial);
    const expected = prefixForMachine(item.machine);
    const dup = groups.get(upper(serial)).length > 1;
    if (dup) discrepancies.push({ itemId: item._id, serial, code: "DUPLICATE_SERIAL", reason: `Serial "${serial}" is held by ${groups.get(upper(serial)).length} records.` });
    if (!parsed) {
      discrepancies.push({ itemId: item._id, serial, code: "MALFORMED_SERIAL", reason: `Serial "${serial}" is not PREFIX-NNNN. It is kept as it is.` });
      continue;
    }
    if (!expected) discrepancies.push({itemId:item._id,serial,code:"MACHINE_UNKNOWN",reason:`Machine type ${item.machine} has no known serial prefix.`});
    if (expected && parsed.prefix !== expected) {
      discrepancies.push({ itemId: item._id, serial, code: "PREFIX_MISMATCH", reason: `Serial "${serial}" has prefix ${parsed.prefix}, but the record's machine (${item.machine}) uses ${expected}.` });
    }
    seeds[parsed.prefix] = Math.max(seeds[parsed.prefix] ?? 0, parsed.seq); // highest existing, even for a mismatched one: its number is taken
  }
  return { seeds, discrepancies };
};

// Pure part: which legacy parts have no trustworthy Main/Spare value?
export const analyseClassification = (items, historyByItem) => {
  const confirmed = [];
  const uncertain = [];
  const cleanConsumables = [];
  for (const item of items) {
    if (item.itemType === "Consumable") { if (item.classification) cleanConsumables.push(item); continue; }
    if (item.classificationStatus === "confirmed" && ["Main","Spare"].includes(item.classification)) continue; // explicitly classified
    if (item.classificationStatus === "pending_review") { uncertain.push(item); continue; }
    const evidence = historyByItem.get(String(item._id));
    if (["Main","Spare"].includes(item.classification) && evidence && evidence.changedBy) confirmed.push({ item, evidence });
    else uncertain.push(item);
  }
  return { confirmed, uncertain, cleanConsumables };
};

const loadHistory = async (session=null) => {
  const rows = await StockItemHistory.find({ action: "metadata_updated", changedFields: "classification" }).sort({ createdAt: 1 }).session(session).lean();
  const map = new Map();
  for (const r of rows) map.set(String(r.item), r); // latest explicit edit wins
  return map;
};

export async function previewMigration() {
  const items = await StoreItem.find({}).select("+quantity serialNumber machine itemType classification classificationStatus machineCategory createdBy").lean();
  const serial = analyseSerials(items);
  for(const r of await SerialReservation.find({}).select("prefix seq").lean()) if(Number.isSafeInteger(r.seq)&&r.seq>0)serial.seeds[r.prefix]=Math.max(serial.seeds[r.prefix]??0,r.seq);
  const counters = Object.fromEntries((await Counter.find({ _id: /^serial:/ }).lean()).map((c) => [c._id.slice(7), c.seq]));
  const cls = analyseClassification(items, await loadHistory());
  const openExisting = await MigrationException.countDocuments({ kind:"serial", status: "open" });
  return {
    items: items.length,
    serialSeeds: Object.fromEntries(Object.entries(serial.seeds).map(([p, n]) => [p, { highestExisting: n, currentCounter: counters[p] ?? 0, willBecome: Math.max(n, counters[p] ?? 0), nextSerial: `${p}-${String(Math.max(n, counters[p] ?? 0) + 1).padStart(4, "0")}` }])),
    serialDiscrepancies: serial.discrepancies,
    classification: { confirmedFromHistory: cls.confirmed.length, quarantined: cls.uncertain.length, consumablesToClear: cls.cleanConsumables.length },
    openExceptionsAlready: openExisting,
    issuanceWillBeBlocked: serial.discrepancies.length > 0 || openExisting > 0,
  };
}

export const refreshIssuanceBlock = async (session=null) => {
  const open = await MigrationException.countDocuments({ kind: "serial", status: "open" }).session(session);
  await StoreSettings.updateOne({ _id: "store" }, { $set: { serialIssuanceBlocked: open > 0 } }, { upsert: true,session });
  return open > 0;
};

// Safe metadata-only migration on the already reconciled allocation schema.
// It never moves stock, changes historical serials, or guesses ownership.
export async function applyMigration({ userId = null } = {}) {
 return runStockAtomic(async(session,_undo,ctx)=>{
  // Write the settings row first, serial issuance checks this same row.
  await StoreSettings.updateOne({_id:'store'},{$set:{serialIssuanceBlocked:true}},{session,upsert:true});
  const items=await StoreItem.find({}).select("serialNumber machine itemType classification classificationStatus machineCategory createdBy isActive").session(session).lean();
  const serial=analyseSerials(items);
  const reservations=await SerialReservation.find({}).select('_id prefix seq').session(session).lean();
  const reserved=new Set(reservations.map(r=>r._id));
  for(const r of reservations)if(Number.isSafeInteger(r.seq)&&r.seq>0)serial.seeds[r.prefix]=Math.max(serial.seeds[r.prefix]??0,r.seq);
  for(const [prefix,highest] of Object.entries(serial.seeds)){
   await ctx.step('serial-seed');await Counter.updateOne({_id:counterNameFor(prefix)},{$max:{seq:highest}},{session,upsert:true});
  }
  let added=0;
  for(const item of items){
   await ctx.step('serial-reserve');
   const parsed=parseSerial(String(item.serialNumber));
   if(parsed&&!reserved.has(parsed.serial)){
    await SerialReservation.create([{_id:parsed.serial,prefix:parsed.prefix,seq:parsed.seq,source:'migration',itemType:String(item.itemType??'Part').toLowerCase()}],{session});reserved.add(parsed.serial);added++;
   }
   const set={};if(!item.machineCategory){const id=toObjectIdOrUndefined(resolveMachine(item.machine)?.id);if(id)set.machineCategory=id;}
   if(!item.createdBy){const opening=await StockMovement.findOne({item:item._id,createdBy:{$ne:null}}).sort({createdAt:1}).select('createdBy').session(session).lean();if(opening?.createdBy)set.createdBy=opening.createdBy;}
   if(Object.keys(set).length)await StoreItem.collection.updateOne({_id:item._id},{$set:set},{session});
  }
  for(const d of serial.discrepancies){
   await ctx.step('serial-exception');
   await MigrationException.updateOne({kind:'serial',item:d.itemId,code:d.code},{$setOnInsert:{status:'open',details:{serial:d.serial,reason:d.reason}}},{session,upsert:true});
  }
  const cls=analyseClassification(items,await loadHistory(session));
  for(const {item,evidence} of cls.confirmed){
   await ctx.step('classification-confirmed');await StoreItem.collection.updateOne({_id:item._id},{$set:{classificationStatus:'confirmed',classificationReview:{by:evidence.changedBy,at:evidence.createdAt,evidence:'Explicit recorded metadata edit (item history).'}}},{session});
  }
  for(const item of cls.uncertain){
   await ctx.step('classification-review');
   await MigrationException.updateOne({kind:'classification',item:item._id,code:'CLASSIFICATION_UNCERTAIN'},{$setOnInsert:{status:'open',details:{legacyValue:item.classification??null,reason:'No evidence of a deliberate Main or Spare choice.'}}},{session,upsert:true});
   await StoreItem.collection.updateOne({_id:item._id},{$set:{classificationStatus:'pending_review'},$unset:{classification:''}},{session});
  }
  if(cls.cleanConsumables.length)await StoreItem.collection.updateMany({_id:{$in:cls.cleanConsumables.map(i=>i._id)}},{$unset:{classification:'',classificationStatus:''}},{session});
  const blocked=(await MigrationException.countDocuments({kind:'serial',status:'open'}).session(session))>0;
  await StoreSettings.updateOne({_id:'store'},{$set:{serialIssuanceBlocked:blocked,'serialMigration.completedAt':new Date(),'serialMigration.completedBy':userId,'serialMigration.seeded':serial.seeds}},{session});
  const result={seeded:serial.seeds,reserved:added,serialDiscrepancies:serial.discrepancies.length,quarantined:cls.uncertain.length,confirmed:cls.confirmed.length,issuanceBlocked:blocked};
  await AuditLog.create([{action:'store.metadata_migration',entity:'store',entityId:'metadata-migration',actor:userId,details:result}],{session});
  return result;
 },{budgetMs:45000});
}
// Fresh empty installations require no historical migration. Existing systems
// cannot issue new serials until counters and exception queue have been seeded.
export async function initializeSerialMigrationGate(){
 const settings=await getSettings();
 if(settings.serialMigration?.completedAt)return;
 if(await StoreItem.exists({}))await StoreSettings.updateOne({_id:'store'},{$set:{serialIssuanceBlocked:true}});
 else await StoreSettings.updateOne({_id:'store'},{$set:{serialIssuanceBlocked:false,'serialMigration.completedAt':new Date(),'serialMigration.seeded':{}}});
}

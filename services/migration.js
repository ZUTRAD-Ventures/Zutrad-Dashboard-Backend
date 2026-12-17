// One-time legacy-data migration (FSR-STO-051 serials, FSR-STO-057 classification).
//
// Principles taken from the requirements:
//   * legacy serials are PRESERVED, never renumbered;
//   * malformed / duplicate / mismatched values are REPORTED, not guessed;
//   * the preview changes nothing;
//   * new registrations stay blocked while any serial discrepancy is open.
// Safe to run more than once: a repeat run changes nothing (NFSR-STO-011).
import {runStockAtomic} from "../utils/atomic.js";
import AuditLog from "../models/AuditLog.js";
import StoreItem from "../models/StoreItem.js";
import StockMovement from "../models/StockMovement.js";
import StockItemHistory from "../models/StockItemHistory.js";
import MigrationException from "../models/MigrationException.js";
import StoreSettings from "../models/StoreSettings.js";
import { parseSerial, prefixForMachine } from "../utils/serialFormat.js";
import { raiseSequence, readCounters, readReservations, reserveMissing } from "./serialAllocator.js";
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

// ── shared plan (NFSR-STO-011 / 012) ─────────────────────────────────────────
// ONE read-only function works out everything the migration would change. The
// dry-run (previewMigration) reports it and applyMigration executes exactly it, so
// the preview can never disagree with the apply, and a second run finds an empty
// plan and writes nothing at all.
const exKey = (kind, item, code) => `${kind}|${String(item)}|${code}`;
const highWater = (rows) => {
  const out = {};
  for (const r of rows) if (Number.isSafeInteger(r.seq) && r.seq > 0) out[r.prefix] = Math.max(out[r.prefix] ?? 0, r.seq);
  return out;
};

export async function buildMigrationPlan(session = null) {
  const q = (query) => (session ? query.session(session) : query);
  const items = await q(StoreItem.find({}).select("serialNumber machine itemType classification classificationStatus machineCategory createdBy isActive").lean());
  const serial = analyseSerials(items);
  const reservations = await readReservations({ session });
  const reserved = new Set(reservations.map((r) => r._id));
  const counters = await readCounters({ session });

  // high-water marks by prefix: what the records hold, what the reservations hold, and the merged value
  const inRecords = { ...serial.seeds };
  const inReservations = highWater(reservations);
  const highest = { ...inRecords };
  for (const [p, n] of Object.entries(inReservations)) highest[p] = Math.max(highest[p] ?? 0, n);
  const seedRaises = Object.entries(highest).filter(([p, n]) => (counters[p] ?? 0) < n).map(([prefix, to]) => ({ prefix, from: counters[prefix] ?? 0, to }));

  // canonical serials with no permanent reservation yet; duplicates are reserved once
  const seen = new Set(reserved);
  const reservationsToAdd = [];
  const itemFixes = [];
  for (const item of items) {
    const parsed = parseSerial(String(item.serialNumber));
    if (parsed && !seen.has(parsed.serial)) {
      seen.add(parsed.serial);
      reservationsToAdd.push({ serial: parsed.serial, source: "migration", itemType: String(item.itemType ?? "Part").toLowerCase() });
    }
    const set = {};
    if (!item.machineCategory) { const id = toObjectIdOrUndefined(resolveMachine(item.machine)?.id); if (id) set.machineCategory = id; }
    if (!item.createdBy) {
      const opening = await q(StockMovement.findOne({ item: item._id, createdBy: { $ne: null } }).sort({ createdAt: 1 }).select("createdBy").lean());
      if (opening?.createdBy) set.createdBy = opening.createdBy;
    }
    if (Object.keys(set).length) itemFixes.push({ itemId: item._id, set });
  }

  const existing = await q(MigrationException.find({}).select("kind item code status").lean());
  const existingKeys = new Set(existing.map((e) => exKey(e.kind, e.item, e.code)));
  const openSerialNow = existing.filter((e) => e.kind === "serial" && e.status === "open").length;
  const serialExceptionsToCreate = serial.discrepancies.filter((d) => !existingKeys.has(exKey("serial", d.itemId, d.code)));

  const cls = analyseClassification(items, await loadHistory(session));
  // an item already pending_review with its classification cleared needs no write
  const quarantineWrites = cls.uncertain.filter((i) => i.classificationStatus !== "pending_review" || i.classification);
  const classificationExceptionsToCreate = cls.uncertain.filter((i) => !existingKeys.has(exKey("classification", i._id, "CLASSIFICATION_UNCERTAIN")));

  const settings = (await q(StoreSettings.findById("store").lean())) ?? {}; // read-only: getSettings() would create the row
  const blockedAfter = openSerialNow + serialExceptionsToCreate.length > 0;
  const completed = Boolean(settings.serialMigration?.completedAt);
  const blockMismatch = Boolean(settings.serialIssuanceBlocked) !== blockedAfter;
  const writeCounts = {
    sequenceRaises: seedRaises.length, reservationsToAdd: reservationsToAdd.length, itemFixes: itemFixes.length,
    serialExceptionsToCreate: serialExceptionsToCreate.length, classificationExceptionsToCreate: classificationExceptionsToCreate.length,
    classificationConfirmations: cls.confirmed.length, classificationQuarantines: quarantineWrites.length,
    consumablesToClear: cls.cleanConsumables.length, settingsUpdate: (!completed || blockMismatch) ? 1 : 0,
  };
  const hasWork = Object.values(writeCounts).some((n) => n > 0);
  return {
    items, serial, cls, inRecords, inReservations, highest, counters, seedRaises, reservationsToAdd, itemFixes,
    serialExceptionsToCreate, classificationExceptionsToCreate, quarantineWrites, openSerialNow, blockedAfter,
    completed, writeCounts, hasWork, existing,
  };
}

const nextOf = (p, n) => `${p}-${String(n + 1).padStart(4, "0")}`;

// NFSR-STO-012: reads only. Reports malformed/duplicate serials, legacy prefix
// mismatches, the highest serial per prefix (records, reservations, counter) and the
// unresolved conflicts, plus exactly what apply would write. Changes nothing.
export async function previewMigration() {
  const plan = await buildMigrationPlan(null);
  const { serial, cls } = plan;
  const prefixes = new Set([...Object.keys(plan.highest), ...Object.keys(plan.counters)]);
  const highWaterMarks = Object.fromEntries([...prefixes].sort().map((p) => {
    const counter = plan.counters[p] ?? 0;
    const highest = plan.highest[p] ?? 0;
    return [p, { inRecords: plan.inRecords[p] ?? 0, inReservations: plan.inReservations[p] ?? 0, highest, currentCounter: counter, willBecome: Math.max(highest, counter), nextSerial: nextOf(p, Math.max(highest, counter)) }];
  }));
  const byCode = (code) => serial.discrepancies.filter((d) => d.code === code);
  const unresolved = plan.existing.filter((e) => e.status === "open");
  const unresolvedDetails = unresolved.length ? await MigrationException.find({ status: "open" }).select("kind item code details").lean() : [];
  return {
    // — original fields (kept: the admin dialog and existing tests read these) —
    items: plan.items.length,
    serialSeeds: Object.fromEntries(Object.entries(plan.highest).map(([p, n]) => [p, { highestExisting: n, currentCounter: plan.counters[p] ?? 0, willBecome: Math.max(n, plan.counters[p] ?? 0), nextSerial: nextOf(p, Math.max(n, plan.counters[p] ?? 0)) }])),
    serialDiscrepancies: serial.discrepancies,
    classification: { confirmedFromHistory: cls.confirmed.length, quarantined: cls.uncertain.length, consumablesToClear: cls.cleanConsumables.length },
    openExceptionsAlready: plan.existing.filter((e) => e.kind === "serial" && e.status === "open").length,
    issuanceWillBeBlocked: plan.blockedAfter,
    // — NFSR-STO-012 additions —
    dryRun: true,
    alreadyApplied: plan.completed && !plan.hasWork,
    summary: { malformed: byCode("MALFORMED_SERIAL").length, duplicate: byCode("DUPLICATE_SERIAL").length, legacyPrefixMismatch: byCode("PREFIX_MISMATCH").length, machineUnknown: byCode("MACHINE_UNKNOWN").length },
    malformedSerials: byCode("MALFORMED_SERIAL"),
    duplicateSerials: byCode("DUPLICATE_SERIAL"),
    legacyPrefixMismatches: byCode("PREFIX_MISMATCH"),
    highWaterMarks,
    unresolvedConflicts: { count: unresolved.length, items: unresolvedDetails.map((e) => ({ kind: e.kind, itemId: e.item, code: e.code, details: e.details })) },
    gaps: { counterBehindRecords: plan.seedRaises, serialsWithoutReservation: plan.reservationsToAdd.map((r) => r.serial) },
    plannedWrites: plan.writeCounts,
  };
}

export const refreshIssuanceBlock = async (session=null) => {
  const open = await MigrationException.countDocuments({ kind: "serial", status: "open" }).session(session);
  await StoreSettings.updateOne({ _id: "store" }, { $set: { serialIssuanceBlocked: open > 0 } }, { upsert: true,session });
  return open > 0;
};

// Safe metadata-only migration on the already reconciled allocation schema.
// It never moves stock, changes historical serials, or guesses ownership.
// NFSR-STO-011: idempotent in the strict sense. A run that finds nothing to change
// performs ZERO writes (no timestamp, no audit row, no status rewrite) and says so
// with `changed:false`. Sequence seeding only ever raises (`$max`).
export async function applyMigration({ userId = null } = {}) {
 return runStockAtomic(async(session,_undo,ctx)=>{
  const plan=await buildMigrationPlan(session);
  const {serial,cls}=plan;
  const result={seeded:serial.seeds,reserved:plan.reservationsToAdd.length,serialDiscrepancies:serial.discrepancies.length,quarantined:cls.uncertain.length,confirmed:cls.confirmed.length,issuanceBlocked:plan.blockedAfter,changed:plan.hasWork,writes:plan.writeCounts};
  if(!plan.hasWork)return {...result,reserved:0,alreadyApplied:true};
  // Write the settings row first, serial issuance checks this same row.
  await StoreSettings.updateOne({_id:'store'},{$set:{serialIssuanceBlocked:true}},{session,upsert:true});
  for(const {prefix,to} of plan.seedRaises){await ctx.step('serial-seed');await raiseSequence(prefix,to,{session});}
  await ctx.step('serial-reserve');await reserveMissing(plan.reservationsToAdd,{session});
  for(const {itemId,set} of plan.itemFixes){await ctx.step('serial-reserve');await StoreItem.collection.updateOne({_id:itemId},{$set:set},{session});}
  for(const d of plan.serialExceptionsToCreate){
   await ctx.step('serial-exception');
   await MigrationException.updateOne({kind:'serial',item:d.itemId,code:d.code},{$setOnInsert:{status:'open',details:{serial:d.serial,reason:d.reason}}},{session,upsert:true});
  }
  for(const {item,evidence} of cls.confirmed){
   await ctx.step('classification-confirmed');await StoreItem.collection.updateOne({_id:item._id},{$set:{classificationStatus:'confirmed',classificationReview:{by:evidence.changedBy,at:evidence.createdAt,evidence:'Explicit recorded metadata edit (item history).'}}},{session});
  }
  for(const item of plan.classificationExceptionsToCreate){
   await ctx.step('classification-review');
   await MigrationException.updateOne({kind:'classification',item:item._id,code:'CLASSIFICATION_UNCERTAIN'},{$setOnInsert:{status:'open',details:{legacyValue:item.classification??null,reason:'No evidence of a deliberate Main or Spare choice.'}}},{session,upsert:true});
  }
  for(const item of plan.quarantineWrites){
   await ctx.step('classification-review');
   await StoreItem.collection.updateOne({_id:item._id},{$set:{classificationStatus:'pending_review'},$unset:{classification:''}},{session});
  }
  if(cls.cleanConsumables.length)await StoreItem.collection.updateMany({_id:{$in:cls.cleanConsumables.map(i=>i._id)}},{$unset:{classification:'',classificationStatus:''}},{session});
  const blocked=(await MigrationException.countDocuments({kind:'serial',status:'open'}).session(session))>0;
  const stamp={serialIssuanceBlocked:blocked,'serialMigration.seeded':plan.highest};
  if(!plan.completed){stamp['serialMigration.completedAt']=new Date();stamp['serialMigration.completedBy']=userId;}
  await StoreSettings.updateOne({_id:'store'},{$set:stamp},{session});
  const final={...result,issuanceBlocked:blocked,seeded:plan.highest};
  await AuditLog.create([{action:'store.metadata_migration',entity:'store',entityId:'metadata-migration',actor:userId,details:final}],{session});
  return final;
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

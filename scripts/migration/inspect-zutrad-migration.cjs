// Read-only, restricted to the restored local test database.
// Run from the backend root:  node scripts/migration/inspect-zutrad-migration.cjs
// Output: scripts/migration/output/zutrad_migration_details.json
const mongoose = require('mongoose');
const fs = require('node:fs');
const path = require('node:path');
const OUT_DIR = path.join(__dirname, 'output');
const uri = 'mongodb://127.0.0.1:27017/zutrad_migration_test';
const key = v => v == null ? null : String(v);
const norm = v => String(v ?? '').trim().toUpperCase();
const shape = v => v === undefined ? 'missing' : v === null ? 'null' : typeof v;
const validDate = v => v != null && !Number.isNaN(new Date(v).getTime());
const amount = v => typeof v === 'number' && Number.isFinite(v) ? v : shape(v);
const type = v => v == null ? shape(v) : ['part','consumable'].includes(String(v).toLowerCase()) ? String(v) : 'unrecognized';
const status = v => v == null ? shape(v) : ['posted','pending_approval','reversed','rejected','withdrawn','expired','pending'].includes(v) ? v : 'unrecognized';
async function main() {
  const client = new mongoose.mongo.MongoClient(uri, {serverSelectionTimeoutMS: 5000});
  try {
    await client.connect();
    const db = client.db();
    if (db.databaseName !== 'zutrad_migration_test') throw Error('Wrong database');
    const names = new Set((await db.listCollections({}, {nameOnly:true}).toArray()).map(c=>c.name));
    const read = n => names.has(n) ? db.collection(n).find({}).sort({_id:1}).toArray() : Promise.resolve([]);
    const [items,supplies,ledger,clients,allocations,assignments,legacyAssignments,obligations,movements,approvals] = await Promise.all(['storeitems','supplies','supplyledgers','clients','stockallocations','partassignments','machineassignments','obligations','stockmovements','supplyapprovals'].map(read));
    const alias = (list,prefix) => new Map(list.map((v,i)=>[key(v._id), `${prefix}${i+1}`]));
    const iMap=alias(items,'I'), sMap=alias(supplies,'S'), cMap=alias(clients,'C');
    const ref=(map,v)=>v==null?null:map.get(key(v))??'unmatched';
    const owner=v=>v===undefined?'missing':v===null?'general':ref(cMap,v);
    const matches=v=>norm(v)?items.filter(i=>norm(i.serialNumber)===norm(v)).map(i=>iMap.get(key(i._id))):[];
    const hello=await db.admin().command({hello:1});
    const report={database:db.databaseName, replicaSet:Boolean(hello.setName), counts:{items:items.length,supplies:supplies.length,ledger:ledger.length,clients:clients.length,allocations:allocations.length,assignments:assignments.length,legacyAssignments:legacyAssignments.length,obligations:obligations.length,movements:movements.length,approvals:approvals.length},
      items:items.map(i=>({item:ref(iMap,i._id),itemType:type(i.itemType),owner:owner(i.client),quantity:amount(i.quantity),classification:['Main','Spare','main','spare'].includes(i.classification)?i.classification:shape(i.classification),serialPresent:!!norm(i.serialNumber),serialMatches:matches(i.serialNumber),stockCodePresent:!!i.stockCode,partNumberPresent:!!i.partNumber,fields:Object.keys(i).sort()})),
      supplies:supplies.map(s=>({supply:ref(sMap,s._id),item:ref(iMap,s.storeItem),serialMatches:matches(s.serialNumber),recipient:ref(cMap,s.client),takenFrom:owner(s.takenFrom),quantity:amount(s.quantity),status:status(s.status),hasAllocation:!!s.storeAllocation,hasMachineAssignment:!!s.machineAssignment,lineCount:s.lines?.length??0,hasSupplyDate:validDate(s.supplyDate),hasCreatedAt:validDate(s.createdAt),hasDescription:!!s.goodsSupplied,fields:Object.keys(s).sort()})),
      ledger:ledger.map((l,i)=>({event:`L${i+1}`,type:['borrowed_out','settled','reversed','settlement_reversed','write_off'].includes(l.type)?l.type:'unrecognized',qtyChange:amount(l.qtyChange),owner:ref(cMap,l.client),serialMatches:matches(l.serialNumber),relatedSupply:ref(sMap,l.relatedSupply),hasObligation:!!l.obligation,hasMachineAssignment:!!l.machineAssignment,hasCreatedAt:validDate(l.createdAt),fields:Object.keys(l).sort()}))};
    fs.mkdirSync(OUT_DIR,{recursive:true});
    fs.writeFileSync(path.join(OUT_DIR,'zutrad_migration_details.json'),JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify({database:report.database,replicaSet:report.replicaSet,counts:report.counts,output:'scripts/migration/output/zutrad_migration_details.json'},null,2));
  } finally { await client.close(); }
}
main().catch(e=>{console.error('Inspection failed:',e.name,e.code??'');process.exitCode=1;});

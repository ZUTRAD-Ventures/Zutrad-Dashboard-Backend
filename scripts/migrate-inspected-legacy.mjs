// Only operates on the isolated replica-set test copy on port 27018.
// Preview by default; --apply requires explicit confirmation and a fresh backup.
import mongoose from 'mongoose';
import {planLegacyMigration} from '../utils/legacyMigrationPlan.js';
import {assessCutover} from '../utils/migrationPreflight.js';
import {legacyCutoverBlockers} from '../utils/startupCutoverGuard.js';
const uri='mongodb://127.0.0.1:27018/zutrad_migration_test?replicaSet=zutradTest';
const apply=process.argv.includes('--apply');
const client=new mongoose.mongo.MongoClient(uri,{serverSelectionTimeoutMS:7000});
const names={items:'storeitems',supplies:'supplies',ledger:'supplyledgers',clients:'clients',users:'users',allocations:'stockallocations',assignments:'partassignments',legacyAssignments:'machineassignments',obligations:'obligations',movements:'stockmovements',approvals:'supplyapprovals',counters:'counters'};
try{
 await client.connect();const db=client.db();const hello=await db.admin().command({hello:1});
 if(db.databaseName!=='zutrad_migration_test'||hello.setName!=='zutradTest'||!hello.isWritablePrimary)throw Error('Wrong database or replica set; no writes made.');
 const load=async session=>{const data={};for(const [k,n] of Object.entries(names))data[k]=await db.collection(n).find({},{session}).sort({_id:1}).toArray();return data;};
 const report=async()=>{const data=await load();const cols=new Set((await db.listCollections({}, {nameOnly:true}).toArray()).map(c=>c.name));const indexes={};for(const n of ['stockmovements','supplyledgers'])indexes[n]=cols.has(n)?await db.collection(n).indexes():[];return assessCutover({...data,indexes,counter:data.counters.find(c=>c._id==='stockmovement')?.seq??0});};
 const initial=await report();if(initial.ready){console.log(JSON.stringify({alreadyReady:true,assessment:initial},null,2));}else{
 const id=()=>new mongoose.Types.ObjectId();const preview=planLegacyMigration(await load(),id);console.log(JSON.stringify({mode:apply?'apply':'preview',summary:preview.summary},null,2));
 if(apply){
  if(process.env.CONFIRM_LEGACY_MIGRATION!=='yes')throw Error('Set CONFIRM_LEGACY_MIGRATION=yes only after reviewing preview.');
  const cols=new Set((await db.listCollections({}, {nameOnly:true}).toArray()).map(c=>c.name));
  for(const n of ['stockallocations','obligations','stockmovements','auditlogs'])if(!cols.has(n))await db.createCollection(n);
  // The old unique seq index would reject multiple opening movements (no seq).
  // Create the replacement first; never drop an unrecognized index.
  const moves=db.collection('stockmovements');await moves.createIndex({seq:1},{name:'uniq_supply_movement_seq',unique:true,partialFilterExpression:{seq:{$type:'number'}}});
  const old=(await moves.indexes()).find(i=>i.name==='seq_1'&&i.unique&&i.key?.seq===1&&Object.keys(i.key).length===1&&!i.sparse&&!i.partialFilterExpression);
  if(old)await moves.dropIndex(old.name);
  const session=client.startSession();try{await session.withTransaction(async()=>{
   const p=planLegacyMigration(await load(session),id);const opts={session};
   const insert=async(n,rows)=>{if(rows.length)await db.collection(n).insertMany(rows,opts);};
   const patch=async(n,rows)=>{for(const r of rows){const u={$set:r.set};if(r.unset)u.$unset=r.unset;const out=await db.collection(n).updateOne({_id:r._id},u,opts);if(out.matchedCount!==1)throw Error('Legacy record changed.');}};
   await insert('stockallocations',p.allocations);await insert('stockmovements',p.movements);await insert('obligations',p.obligations);
   await patch('storeitems',p.items);await patch('supplies',p.supplies);await patch('supplyledgers',p.ledger);
   for(const c of p.counters)await db.collection('counters').updateOne({_id:c._id},{$max:{seq:c.seq}},{...opts,upsert:true});
   await db.collection('auditlogs').insertOne({action:'migration.unified_legacy',entity:'store',entityId:'legacy-cutover-009',details:p.summary,createdAt:new Date(),updatedAt:new Date()},opts);
   // Check all balance and debt invariants inside the transaction before commit.
   const after=await load(session);const check=assessCutover({...after,counter:after.counters.find(c=>c._id==='stockmovement')?.seq??0});
   if(!check.ready)throw Error('Post-migration reconciliation failed: '+check.issues.map(i=>i.code).join(', '));
  });}finally{await session.endSession();}
  const assessment=await report(),blockers=await legacyCutoverBlockers(db);console.log(JSON.stringify({assessment,blockers},null,2));if(!assessment.ready||blockers.length)process.exitCode=1;
 }
 }
}catch(e){console.error('Migration stopped:',e.message);process.exitCode=1;}finally{await client.close();}

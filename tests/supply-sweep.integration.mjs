// NFSR-SUP-003 / 020 against a real MongoDB: abandoned staging is removed, orphaned evidence is swept after the grace period,
// anything referenced by the database is kept, and a failing DB check removes nothing (fail-safe). Uses temp directories only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import mongoose from 'mongoose';
if(!process.env.MONGO_TEST_URI)throw new Error('Set MONGO_TEST_URI to a disposable replica set.');
const u=new URL(process.env.MONGO_TEST_URI);u.pathname='/zutrad_supply_sweep_test';
await mongoose.connect(u.toString());await mongoose.connection.dropDatabase();
const {sweepSupplyFiles}=await import('../services/supply/orphanSweep.js');
const Supply=(await import('../models/Supply.js')).default,Approval=(await import('../models/SupplyApproval.js')).default;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'sweep-')),staging=path.join(root,'staging'),finalDir=path.join(root,'final');
fs.mkdirSync(staging);fs.mkdirSync(finalDir);
const H=3600*1000,key=()=>randomUUID()+'.pdf';
const put=(dir,name,ageH)=>{const p=path.join(dir,name);fs.writeFileSync(p,'%PDF-1.4');const t=new Date(Date.now()-ageH*H);fs.utimesSync(p,t,t);return name;};
const has=(dir,n)=>fs.existsSync(path.join(dir,n));
let passed=0;const test=async(n,f)=>{try{await f();passed++;console.log('  ✓',n);}catch(e){console.error('  ✗',n,'\n   ',e.message);process.exitCode=1;}};
const stOld=put(staging,key(),8),stNew=put(staging,key(),1);
const importDirOld=path.join(staging,'import-old');fs.mkdirSync(importDirOld);fs.writeFileSync(path.join(importDirOld,'x'),'1');const t=new Date(Date.now()-30*H);fs.utimesSync(importDirOld,t,t);
const refSupply=put(finalDir,key(),48),refApproval=put(finalDir,key(),48),orphanOld=put(finalDir,key(),8),orphanNew=put(finalDir,key(),1),foreign=put(finalDir,'name with spaces.txt',48),legacyRef=put(finalDir,'1699999999-proof.pdf',48),legacyOrphan=put(finalDir,'1699999998-old.pdf',48);
await Supply.collection.insertOne({attachments:[{storedName:refSupply},{storedName:legacyRef}]});
await Approval.collection.insertOne({evidence:[{storedName:refApproval,removedAt:new Date()}]}); // removed-but-retained evidence still counts
await test('fail-safe: when the database check errors, nothing is removed',async()=>{
  const r=await sweepSupplyFiles({stagingRoot:staging,finalDir},{isReferenced:async()=>{throw new Error('db down');},log:()=>{}}).catch(e=>({error:e.message}));
  for(const n of [refSupply,refApproval,orphanOld,orphanNew,foreign,legacyRef,legacyOrphan])assert.ok(has(finalDir,n),'kept '+n);
});
await test('abandoned staging (> 6 h) and stale import work dirs are removed; fresh staging is kept',async()=>{
  const r=await sweepSupplyFiles({stagingRoot:staging,finalDir},{log:()=>{}});
  assert.equal(has(staging,stOld),false);assert.equal(has(staging,stNew),true);assert.equal(fs.existsSync(importDirOld),false);
});
await test('orphaned evidence older than the grace period is removed; referenced, fresh and foreign files are kept',async()=>{
  assert.equal(has(finalDir,orphanOld),false,'old orphan swept');
  assert.equal(has(finalDir,orphanNew),true,'young orphan inside grace');
  assert.equal(has(finalDir,refSupply),true,'referenced by a Supply');
  assert.equal(has(finalDir,refApproval),true,'referenced by an approval (retained evidence)');
  assert.equal(has(finalDir,foreign),true,'names with unexpected characters are never touched');
  assert.equal(has(finalDir,legacyRef),true,'legacy-named file still referenced by a Supply is kept');
  assert.equal(has(finalDir,legacyOrphan),false,'legacy-named file nobody references is swept after the grace period');
});
await test('everything old (24 h) is gone after one more pass once references are dropped',async()=>{
  const t2=new Date(Date.now()-25*H);fs.utimesSync(path.join(staging,stNew),t2,t2);
  await sweepSupplyFiles({stagingRoot:staging,finalDir},{log:()=>{}});assert.equal(has(staging,stNew),false,'staging never survives 24 h');
});
fs.rmSync(root,{recursive:true,force:true});console.log(`\n${passed} passed`);await mongoose.disconnect();process.exit(process.exitCode||0);

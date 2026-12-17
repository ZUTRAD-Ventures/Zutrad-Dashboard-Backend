// NFSR-SUP-006 (server side, real HTTP): cancellation cleanup + 100 MB transfer on a 10 Mbps uplink.
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/x_test?replicaSet=rs0 node tests/supply-upload-transfer.integration.mjs
//   UPLOAD_MBPS=10 (default), BIG_BYTES=100000000 (default); SKIP_TIMED=1 skips the ~90 s timed test.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {startHarness} from './helpers/harness.mjs';
import {seedStock,allocationQty} from './helpers/seedStock.mjs';
import {startFakeClamd} from './helpers/fakeClamd.mjs';
if(!process.env.MONGO_TEST_URI)throw new Error('Set MONGO_TEST_URI to a disposable replica set.');
const MBPS=Number(process.env.UPLOAD_MBPS||10),BIG=Number(process.env.BIG_BYTES||100_000_000),LIMIT_S=180;
// KNOWN_ISSUES #36: the server prints one "[supply-stages] ..." line per upload (which stage took how long)
process.env.SUPPLY_STAGE_LOG='1';if(!process.env.HARNESS_LOG)process.env.HARNESS_LOG='1';
const clam=await startFakeClamd();
const h=await startHarness({dbName:'zutrad_supply_upload_test',port:5131,env:clam.env,users:{sa1:'superadmin',sa2:'superadmin',admin:'administrator'}});
const {U,T,BASE,test,dayKey}=h;
const load=async n=>(await import(`../models/${n}.js`)).default;
const [Client,Supply,Approval]=await Promise.all(['Client','Supply','SupplyApproval'].map(load));
await h.User.updateMany({_id:{$in:[U.admin._id]}},{$set:{permissions:['supply','store']}});
const B=await Client.create({companyName:'Borrower'});
const gen=await seedStock({serialNumber:'SVM-0001',partNumber:'PN-1',description:'Head',quantity:20});
const line={storeItemId:String(gen.item._id),storeAllocationId:String(gen.allocation._id),sourceKind:'general_stock',quantity:2};
const ROOT=path.resolve(import.meta.dirname,'../../uploads');
const dirs=[path.join(ROOT,'supply-staging'),path.join(ROOT,'supply')];
const listing=()=>dirs.flatMap(d=>fs.existsSync(d)?fs.readdirSync(d).filter(f=>!f.startsWith('.')).map(f=>path.join(path.basename(d),f)):[]).sort();
const baseline=listing();
// CP033 diagnostic: how much of the file has the SERVER actually received (size of the staged file)? Test-only, read-only.
const stagedMax=()=>{try{const d=dirs[0];if(!fs.existsSync(d))return 0;return Math.max(0,...fs.readdirSync(d).filter(f=>!f.startsWith('.')).map(f=>{try{return fs.statSync(path.join(d,f)).size}catch{return 0}}))}catch{return 0}};
const fieldsFor=key=>({clientId:String(B._id),supplyDate:dayKey(0),lines:[line],idempotencyKey:key});

// Multipart upload over a raw socket so the test controls pacing (like a slow uplink) and can drop the connection (like xhr.abort()).
const PRELUDE=Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n'),EOF=Buffer.from('\n%%EOF');
const rawUpload=async({fileBytes,mbps=0,abortAfter=0,key})=>{
  const boundary='----zutrad'+Math.random().toString(16).slice(2);
  let head='';for(const[k,v]of Object.entries(fieldsFor(key)))head+=`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${typeof v==='string'?v:JSON.stringify(v)}\r\n`;
  head+=`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="proof.pdf"\r\nContent-Type: application/pdf\r\n\r\n`;
  const headB=Buffer.from(head),tailB=Buffer.from(`\r\n--${boundary}--\r\n`);
  const total=headB.length+fileBytes+tailB.length;
  const req=http.request(BASE+'/supply',{method:'POST',headers:{Authorization:`Bearer ${T.admin}`,'Content-Type':`multipart/form-data; boundary=${boundary}`,'Content-Length':total}});
  const done=new Promise(res=>{let buf='';req.on('response',r=>{r.on('data',d=>buf+=d);r.on('end',()=>res({status:r.statusCode,body:buf,tResponse:Date.now()}));});req.on('error',()=>res({status:0,body:'',tResponse:Date.now()}));});
  const rate=mbps?mbps*125000:Infinity,t0=Date.now(),zero=Buffer.alloc(64*1024);
  let sent=0;const send=async b=>{if(!req.write(b))await once(req,'drain');sent+=b.length;if(rate!==Infinity){const wait=t0+sent/rate*1000-Date.now();if(wait>5)await sleep(wait);}};
  await send(headB);await send(PRELUDE);
  let left=fileBytes-PRELUDE.length-EOF.length;
  while(left>0){const n=Math.min(left,zero.length);await send(n===zero.length?zero:zero.subarray(0,n));left-=n;
    if(abortAfter&&sent>=abortAfter){await sleep(300);req.destroy();return {aborted:true,sent,ms:Date.now()-t0};}}
  await send(EOF);
  const flushed=once(req,'finish');req.end(tailB);await flushed;const tSent=Date.now();
  const stagedAtFinish=stagedMax();let fullAfterMs=null;const poll=setInterval(()=>{if(fullAfterMs===null&&stagedMax()>=fileBytes)fullAfterMs=Date.now()-tSent;},200);
  const res=await done;clearInterval(poll);return {...res,sent:total,uploadMs:tSent-t0,scanMs:res.tResponse-tSent,stagedAtFinish,fullAfterMs,fileBytes};
};

await test('006: cancelling mid-upload leaves no staged/evidence file and no DB change; a retry then succeeds',async()=>{
  const before=listing(),stockBefore=await allocationQty('SVM-0001','general');
  const r=await rawUpload({fileBytes:30*1024*1024,abortAfter:8*1024*1024,key:'cancel-001'});
  assert.equal(r.aborted,true);
  await sleep(2500); // let the server notice the closed connection
  assert.deepEqual(listing(),before,'aborted upload must leave nothing behind');
  assert.equal(await Supply.countDocuments({}),0);assert.equal(await Approval.countDocuments({}),0);
  assert.equal(await allocationQty('SVM-0001','general'),stockBefore);
  const retry=await rawUpload({fileBytes:20_000,key:'cancel-001'}); // same idempotency key: nothing was recorded by the cancelled attempt
  assert.equal(retry.status,201,retry.body);
  assert.equal(await Approval.countDocuments({}),1);
});
await test('006: three cancellations in a row (one before any file byte) leave nothing behind',async()=>{
  const before=listing();
  for(const [i,after] of [[1,1],[2,2*1024*1024],[3,5*1024*1024]]){const r=await rawUpload({fileBytes:20*1024*1024,abortAfter:after,key:'cancel-x'+i});assert.equal(r.aborted,true);}
  await sleep(2500);assert.deepEqual(listing(),before);
});
if(!process.env.SKIP_TIMED)await test(`006: ${BIG/1e6} MB over a ${MBPS} Mbps uplink: transfer <= ${LIMIT_S} s, scan/processing reported separately`,async()=>{
  const before=listing();
  const r=await rawUpload({fileBytes:BIG,mbps:MBPS,key:'big-001'});
  console.log(`    transfer ${(r.uploadMs/1000).toFixed(1)} s (${(BIG*8/1e6/(r.uploadMs/1000)).toFixed(2)} Mbps effective) | server scan+processing after last byte ${(r.scanMs/1000).toFixed(1)} s | HTTP ${r.status}`);
  console.log(`    server had received ${(100*r.stagedAtFinish/r.fileBytes).toFixed(0)}% of the file when the client finished writing; every byte had arrived ${r.fullAfterMs===null?'before the first check (or file already moved)':'+'+(r.fullAfterMs/1000).toFixed(1)+' s after'}`);
  assert.ok(r.uploadMs/1000<=LIMIT_S,`transfer took ${r.uploadMs/1000} s`);
  assert.equal(r.status,201,r.body.slice(0,300));
  const approval=await Approval.findOne({}).sort({createdAt:-1}).lean();
  assert.ok(JSON.stringify(approval).includes('proof.pdf'),'the 100 MB evidence file is attached to the request');
  assert.equal(listing().length-before.length,1,'exactly one evidence file stored (staging emptied after promotion)');
});
// remove evidence files this test created, so repeated runs do not fill the disk (a 100 MB file per run)
for(const f of listing().filter(f=>!baseline.includes(f)))fs.rmSync(path.join(ROOT,f),{force:true});
await h.finish();

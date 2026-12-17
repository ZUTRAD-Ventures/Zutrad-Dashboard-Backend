// NFSR-SUP-017 over real HTTP: one import per user at a time (409 IMPORT_IN_PROGRESS), released afterwards, other users unaffected.
import assert from 'node:assert/strict';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {startHarness} from './helpers/harness.mjs';
import {startFakeClamd} from './helpers/fakeClamd.mjs';
if(!process.env.MONGO_TEST_URI)throw new Error('Set MONGO_TEST_URI to a disposable replica set.');
const clam=await startFakeClamd();
const h=await startHarness({dbName:'zutrad_supply_lock_test',port:5132,env:clam.env,users:{sa1:'superadmin',admin:'administrator',admin2:'administrator'}});
const {U,T,BASE,test}=h;
await h.User.updateMany({_id:{$in:[U.admin._id,U.admin2._id]}},{$set:{permissions:['supply','store','supply:import']}});
const HEAD='Entry Key,Recipient,Supply Date,Item Type,Serial or Stock Code,Quantity,Taken From,Source,Justification,Attachment File Names,Impact Assessment,Backdate Reason\n';
const csv=HEAD+'k1,Nobody,2026-01-01,part,X-1,1,general_stock,,,,,\n';
const fd=(batch)=>{const b=new FormData();b.append('sheet',new Blob([csv],{type:'text/csv'}),'import.csv');b.append('batchId',randomUUID());b.append('acknowledged','false');return b;};
const preview=async(who,batch)=>{const r=await fetch(BASE+'/supply/import/preview',{method:'POST',headers:{Authorization:`Bearer ${T[who]}`},body:fd(batch)});return {status:r.status,body:await r.json().catch(()=>({}))};};
// a first import that is still uploading (slow client) while holding the lock
const slow=(who,batch)=>new Promise(async(resolve)=>{
  const bd='----lock'+Date.now(),pre=`--${bd}\r\nContent-Disposition: form-data; name="batchId"\r\n\r\n${randomUUID()}\r\n--${bd}\r\nContent-Disposition: form-data; name="sheet"; filename="import.csv"\r\nContent-Type: text/csv\r\n\r\n`;
  const first=Buffer.from(pre+csv.slice(0,40)),rest=Buffer.from(csv.slice(40)+`\r\n--${bd}--\r\n`);
  const req=http.request(BASE+'/supply/import/preview',{method:'POST',headers:{Authorization:`Bearer ${T[who]}`,'Content-Type':`multipart/form-data; boundary=${bd}`,'Content-Length':first.length+rest.length}});
  let buf='';req.on('response',r=>{r.on('data',d=>buf+=d);r.on('end',()=>resolve({status:r.statusCode,body:buf}));});
  req.write(first);resolve.release=()=>req.end(rest);resolve.hold=resolve;
  slow.release=()=>req.end(rest);slow.started=true;
});
await test('017: a second import by the same user while one is running is refused with 409 IMPORT_IN_PROGRESS',async()=>{
  const firstDone=slow('admin','lock-a');await sleep(800);
  const second=await preview('admin','lock-b');
  assert.equal(second.status,409,JSON.stringify(second.body));assert.equal(second.body.code,'IMPORT_IN_PROGRESS');
  const other=await preview('admin2','lock-c'); // a different user is not blocked
  assert.notEqual(other.status,409,JSON.stringify(other.body));
  slow.release();const first=await firstDone;assert.equal(first.status,200,first.body.slice(0,200));
});
await test('017: the lock is released when the import ends, so the same user can import again',async()=>{
  const again=await preview('admin','lock-d');assert.equal(again.status,200,JSON.stringify(again.body).slice(0,200));
});
await test('017: the lock is released when the client drops the connection mid-upload',async()=>{
  const bd='----drop',req=http.request(BASE+'/supply/import/preview',{method:'POST',headers:{Authorization:`Bearer ${T.admin}`,'Content-Type':`multipart/form-data; boundary=${bd}`,'Content-Length':100000}});
  req.on('error',()=>{});req.write(`--${bd}\r\nContent-Disposition: form-data; name="batchId"\r\n\r\nlock-e\r\n`);
  await sleep(600);assert.equal((await preview('admin','lock-f')).status,409);
  req.destroy();await sleep(1500);
  const after=await preview('admin','lock-g');assert.equal(after.status,200,JSON.stringify(after.body).slice(0,200));
});
await h.finish();

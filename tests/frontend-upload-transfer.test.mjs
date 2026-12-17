// NFSR-SUP-006 (client side): progress, cancellation and separate scan phase of frontend/src/utils/uploadTransfer.js.
// Run: node --test tests/frontend-upload-transfer.test.mjs   (no browser; XMLHttpRequest is faked)
import test from 'node:test';
import assert from 'node:assert/strict';
import {frontendModule} from './helpers/frontendPath.mjs';
const {PHASE,canCancel,UploadCancelledError,formatBytes,formatDuration,progressSnapshot,hasFileParts,fileSummary,createTransfer,sendRequest}=await frontendModule('utils/uploadTransfer.js');

class FakeXHR{
  static last=null;
  constructor(){FakeXHR.last=this;this.upload={};this.headers={};this.aborted=false;this.status=0;this.responseText='';}
  open(m,u){this.method=m;this.url=u;} setRequestHeader(k,v){this.headers[k]=v;} send(b){this.body=b;}
  abort(){this.aborted=true;this.onabort?.();}
  // helpers that play the browser's role
  progress(loaded,total){this.upload.onprogress?.({lengthComputable:true,loaded,total});}
  sent(){this.upload.onload?.();}
  reply(status,text){this.status=status;this.responseText=text;this.onload?.();}
}
const withFile=(bytes=1000)=>{const f=new FormData();f.append('note','x');f.append('files',new Blob([new Uint8Array(bytes)],{type:'application/pdf'}),'a.pdf');return f;};
const clock=()=>{let t=1000;return {now:()=>t,tick:ms=>{t+=ms;}};};

test('progressSnapshot: percent, speed and time left',()=>{
  const s=progressSnapshot({loaded:25,total:100,startedAt:0,now:5000});
  assert.equal(s.percent,25);assert.equal(s.bytesPerSec,5);assert.equal(s.etaSec,15);
  assert.deepEqual(progressSnapshot({loaded:0,total:0,startedAt:0,now:1000}),{percent:0,bytesPerSec:0,etaSec:null});
  assert.equal(progressSnapshot({loaded:500,total:100,startedAt:0,now:2000}).percent,100); // never above 100
  assert.equal(progressSnapshot({loaded:10,total:100,startedAt:0,now:100}).etaSec,null);   // too early to estimate
});
test('formatters',()=>{
  assert.equal(formatBytes(512),'512 B');assert.equal(formatBytes(1536),'1.5 KB');
  assert.equal(formatBytes(100*1024*1024),'100 MB');assert.equal(formatBytes(NaN),'-');
  assert.equal(formatDuration(0.2),'1 s');assert.equal(formatDuration(75),'1 min 15 s');assert.equal(formatDuration(120),'2 min');assert.equal(formatDuration(null),'');
});
test('hasFileParts / fileSummary only count files',()=>{
  const plain=new FormData();plain.append('a','b');
  assert.equal(hasFileParts(plain),false);assert.equal(hasFileParts(undefined),false);assert.equal(hasFileParts('{"a":1}'),false);
  assert.equal(hasFileParts(withFile()),true);assert.deepEqual(fileSummary(withFile(2048)),{count:1,bytes:2048});
});
test('no files -> plain fetch, transfer untouched',async()=>{
  const real=globalThis.fetch;let called=null;globalThis.fetch=async(u,o)=>{called={u,o};return {ok:true,status:200};};
  try{
    const t=createTransfer();const f=new FormData();f.append('a','b');
    const r=await sendRequest('/x',{method:'POST',headers:{A:'1'},body:f,transfer:t},{XMLHttpRequest:FakeXHR});
    assert.equal(r.status,200);assert.equal(called.u,'/x');assert.equal(t.getState().phase,PHASE.IDLE);
  }finally{globalThis.fetch=real;}
});
test('files -> uploading, then separate scanning phase, then done',async()=>{
  const t=createTransfer(),c=clock(),seen=[];t.subscribe(s=>seen.push(s.phase));
  const p=sendRequest('/supply',{method:'POST',headers:{Authorization:'Bearer t'},body:withFile(1000),transfer:t},{XMLHttpRequest:FakeXHR,now:c.now});
  const x=FakeXHR.last;
  assert.equal(x.method,'POST');assert.equal(x.headers.Authorization,'Bearer t');
  assert.equal('Content-Type' in x.headers,false,'multipart boundary must be left to the browser');
  assert.equal(t.getState().phase,PHASE.UPLOADING);assert.equal(t.getState().fileCount,1);assert.equal(t.getState().total,1000);
  c.tick(2000);x.progress(400,1000);
  assert.equal(t.getState().percent,40);assert.equal(t.getState().phase,PHASE.UPLOADING);
  x.sent();
  assert.equal(t.getState().phase,PHASE.SCANNING,'bytes sent but server not finished = scan phase, not upload');
  assert.equal(t.getState().percent,100);
  x.reply(201,'{"ok":true}');
  const r=await p;
  assert.equal(r.ok,true);assert.deepEqual(await r.json(),{ok:true});
  assert.equal(t.getState().phase,PHASE.DONE);assert.equal(t.getState().httpStatus,201);
  assert.ok(seen.indexOf(PHASE.UPLOADING)<seen.indexOf(PHASE.SCANNING)&&seen.indexOf(PHASE.SCANNING)<seen.indexOf(PHASE.DONE));
});
test('cancel mid-upload aborts the request and rejects with UPLOAD_CANCELLED',async()=>{
  const t=createTransfer();
  const p=sendRequest('/supply',{method:'POST',body:withFile(),transfer:t},{XMLHttpRequest:FakeXHR});
  FakeXHR.last.progress(100,1000);
  t.cancel();
  await assert.rejects(p,e=>e instanceof UploadCancelledError&&e.code==='UPLOAD_CANCELLED');
  assert.equal(FakeXHR.last.aborted,true);assert.equal(t.getState().phase,PHASE.CANCELLED);
  t.cancel(); // second cancel is harmless
});
test('cancel is NOT honoured while the server is scanning (it already has every byte and will act)',async()=>{
  const t=createTransfer();const p=sendRequest('/s',{method:'POST',body:withFile(),transfer:t},{XMLHttpRequest:FakeXHR});
  FakeXHR.last.sent();assert.equal(t.getState().phase,PHASE.SCANNING);assert.equal(canCancel(t.getState()),false);
  t.cancel();assert.equal(FakeXHR.last.aborted,false);assert.equal(t.getState().phase,PHASE.SCANNING);
  FakeXHR.last.reply(201,'{}');assert.equal((await p).status,201);
});
test('canCancel is true only while uploading',()=>{
  assert.equal(canCancel({phase:PHASE.UPLOADING}),true);
  for(const ph of [PHASE.IDLE,PHASE.SCANNING,PHASE.DONE,PHASE.FAILED,PHASE.CANCELLED])assert.equal(canCancel({phase:ph}),false);
});
test('cancel after completion does nothing',async()=>{
  const t=createTransfer();const p=sendRequest('/s',{method:'POST',body:withFile(),transfer:t},{XMLHttpRequest:FakeXHR});
  FakeXHR.last.sent();FakeXHR.last.reply(200,'{}');await p;t.cancel();
  assert.equal(FakeXHR.last.aborted,false);assert.equal(t.getState().phase,PHASE.DONE);
});
test('network failure -> failed phase and a plain-language error',async()=>{
  const t=createTransfer();const p=sendRequest('/s',{method:'POST',body:withFile(),transfer:t},{XMLHttpRequest:FakeXHR});
  FakeXHR.last.onerror();
  await assert.rejects(p,/connection was lost/i);assert.equal(t.getState().phase,PHASE.FAILED);
});
test('server refusal (422) resolves with ok=false so callers keep their own error handling',async()=>{
  const t=createTransfer();const p=sendRequest('/s',{method:'POST',body:withFile(),transfer:t},{XMLHttpRequest:FakeXHR});
  FakeXHR.last.sent();FakeXHR.last.reply(422,'{"message":"File rejected"}');
  const r=await p;assert.equal(r.ok,false);assert.equal(r.status,422);assert.equal((await r.json()).message,'File rejected');
  assert.equal(t.getState().httpStatus,422);
});
test('reset returns the holder to idle; a new attempt starts clean',async()=>{
  const t=createTransfer();const p=sendRequest('/s',{method:'POST',body:withFile(),transfer:t},{XMLHttpRequest:FakeXHR});
  t.cancel();await assert.rejects(p);t.reset();assert.equal(t.getState().phase,PHASE.IDLE);
  const p2=sendRequest('/s',{method:'POST',body:withFile(),transfer:t},{XMLHttpRequest:FakeXHR});
  assert.equal(t.getState().phase,PHASE.UPLOADING);assert.equal(t.getState().loaded,0);FakeXHR.last.sent();FakeXHR.last.reply(200,'{}');await p2;
});

test('CP024 Firefox: a final progress event with every byte sent starts the scanning phase before upload.onload fires',async()=>{
  const t=createTransfer();const p=sendRequest('/s',{method:'POST',body:withFile(1000),transfer:t},{XMLHttpRequest:FakeXHR});
  FakeXHR.last.progress(500,1000);assert.equal(t.getState().phase,PHASE.UPLOADING);assert.equal(canCancel(t.getState()),true);
  FakeXHR.last.progress(1000,1000);assert.equal(t.getState().phase,PHASE.SCANNING);assert.equal(canCancel(t.getState()),false);
  t.cancel();assert.equal(FakeXHR.last.aborted,false);
  FakeXHR.last.progress(600,1000);assert.equal(t.getState().phase,PHASE.SCANNING,'a stray late progress event must not move back to uploading');
  FakeXHR.last.sent();assert.equal(t.getState().phase,PHASE.SCANNING);
  FakeXHR.last.reply(201,'{}');assert.equal((await p).status,201);assert.equal(t.getState().phase,PHASE.DONE);
});

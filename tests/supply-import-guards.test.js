// NFSR-SUP-016 (500 MB package limit while streaming, documented message), 017 (one import per user).
// Real Express + multer over HTTP; no MongoDB needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import {importStorage,IMPORT_TOO_LARGE_TEXT,IMPORT_PACKAGE_LIMIT} from '../services/supply/importStorage.js';
import {acquireImportLock,mongoLockRepo,IN_PROGRESS_TEXT} from '../services/supply/importLock.js';

// ---------- 017 ----------
const memRepo=()=>{const m=new Map();return {m,
  async tryAcquire(id,token,expiresAt,now){const cur=m.get(String(id));if(cur&&cur.expiresAt>now)return false;m.set(String(id),{token,expiresAt});return true;},
  async release(id,token){if(m.get(String(id))?.token===token)m.delete(String(id));}};};
test('NFSR-SUP-017: second concurrent import for the same user is rejected with 409 IMPORT_IN_PROGRESS',async()=>{
  const repo=memRepo(),a=await acquireImportLock(repo,'u1');
  await assert.rejects(acquireImportLock(repo,'u1'),e=>e.status===409&&e.body.code==='IMPORT_IN_PROGRESS'&&e.body.message===IN_PROGRESS_TEXT);
  const other=await acquireImportLock(repo,'u2');assert.ok(other.token,'other users are independent');
  await a.release();await a.release();   // idempotent
  assert.ok((await acquireImportLock(repo,'u1')).token,'lock is reusable after release');
});
test('NFSR-SUP-017: an expired (crashed) lock can be taken over; a stale holder cannot release the new lock',async()=>{
  const repo=memRepo(),old=await acquireImportLock(repo,'u1',{ttlMs:10,now:new Date(Date.now()-1000)});
  const fresh=await acquireImportLock(repo,'u1');await old.release();
  await assert.rejects(acquireImportLock(repo,'u1'),/already running/);assert.ok(fresh.token);
});
test('NFSR-SUP-017: Mongo repository maps a duplicate-key collision to "lock held" and rethrows other errors',async()=>{
  const docs=new Map(),Model={collection:{
    async findOneAndUpdate(filter,update){const cur=docs.get(String(filter._id));if(cur&&cur.expiresAt>filter.expiresAt.$lte){const e=new Error('dup');e.code=11000;throw e;}docs.set(String(filter._id),update.$set);},
    async deleteOne(f){if(docs.get(String(f._id))?.token===f.token)docs.delete(String(f._id));}}};
  const repo=mongoLockRepo(Model);const l=await acquireImportLock(repo,'u1');
  await assert.rejects(acquireImportLock(repo,'u1'),{status:409});await l.release();assert.ok(await acquireImportLock(repo,'u1'));
  await assert.rejects(mongoLockRepo({collection:{findOneAndUpdate:async()=>{throw new Error('boom');}}}).tryAcquire('x','t',new Date(),new Date()),/boom/);
});
// ---------- 016 ----------
const server=async(limit)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'imp-test-')),app=express();
  app.post('/up',(req,res)=>multer({storage:importStorage({dir,limit})}).fields([{name:'sheet',maxCount:1},{name:'attachments',maxCount:20}])(req,res,err=>{
    if(err)return res.status(err.code==='IMPORT_TOO_LARGE'?413:400).json({code:err.code,message:err.message});
    res.json({sizes:Object.values(req.files).flat().map(f=>f.size)});}));
  const srv=await new Promise(r=>{const s=app.listen(0,()=>r(s));});
  return {dir,url:`http://127.0.0.1:${srv.address().port}/up`,close:()=>new Promise(r=>srv.close(r))};
};
const form=parts=>{const f=new FormData();for(const [field,bytes,name] of parts)f.append(field,new Blob([Buffer.alloc(bytes,1)]),name);return f;};
test('NFSR-SUP-016: package at the limit is accepted and streamed to the private dir',async()=>{
  const s=await server(1024*1024);try{
    const r=await fetch(s.url,{method:'POST',body:form([['sheet',1000,'s.csv'],['attachments',1024*1024-1000,'a.pdf']])});
    assert.equal(r.status,200);assert.deepEqual((await r.json()).sizes,[1000,1024*1024-1000]);assert.equal((await fs.readdir(s.dir)).length,2);
  }finally{await s.close();}});
test('NFSR-SUP-016: package above the limit is rejected with the documented message and nothing is left on disk',async()=>{
  const s=await server(1024*1024);try{
    const r=await fetch(s.url,{method:'POST',body:form([['sheet',1000,'s.csv'],['attachments',700*1024,'a.pdf'],['attachments',700*1024,'b.pdf']])});
    assert.equal(r.status,413);const b=await r.json();assert.equal(b.code,'IMPORT_TOO_LARGE');assert.equal(b.message,IMPORT_TOO_LARGE_TEXT);
    await new Promise(r=>setTimeout(r,100));assert.deepEqual(await fs.readdir(s.dir),[],'partial files are removed');
  }finally{await s.close();}});
test('NFSR-SUP-016: documented limit is 500 MB and the message names it',()=>{assert.equal(IMPORT_PACKAGE_LIMIT,500*1024*1024);assert.match(IMPORT_TOO_LARGE_TEXT,/500 MB/);});

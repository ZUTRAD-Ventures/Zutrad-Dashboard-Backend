// NFSR-SUP-002 (generated keys), 003 (staging/promotion, no accessible orphan), 020 (staging purge < 24 h).
// Runs without MongoDB: the reference check is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {storageKey,isStorageKey,promote,sweep,STAGING_MAX_AGE_MS,ORPHAN_GRACE_MS,HOUR} from '../services/supply/stagingStore.js';

const mk=async()=>{const root=await fs.mkdtemp(path.join(os.tmpdir(),'stg-test-'));const stagingRoot=path.join(root,'staging'),finalDir=path.join(root,'final');await fs.mkdir(stagingRoot);await fs.mkdir(finalDir);return {root,stagingRoot,finalDir};};
const age=async(p,ms)=>{const t=new Date(Date.now()-ms);await fs.utimes(p,t,t);};
const exists=p=>fs.access(p).then(()=>true,()=>false);

test('NFSR-SUP-002: storage key is generated; client name/extension cannot influence it',()=>{
  const a=storageKey('../../etc/passwd.pdf'),b=storageKey('x.PDF');
  assert.match(a,/^[0-9a-f-]{36}\.pdf$/);assert.match(b,/^[0-9a-f-]{36}\.pdf$/);assert.notEqual(a,b);
  assert.match(storageKey('evil.exe'),/^[0-9a-f-]{36}$/,'non-allowlisted extension is dropped');
  assert.match(storageKey('photo.JPEG'),/\.jpg$/);
  assert.ok(isStorageKey(a));assert.ok(!isStorageKey('../a.pdf'));assert.ok(!isStorageKey('1700000000-123.pdf'));
});
test('NFSR-SUP-003: promote moves a staged file into the evidence dir and updates the file object',async()=>{
  const {stagingRoot,finalDir}=await mk();const filename=storageKey('a.pdf'),p=path.join(stagingRoot,filename);await fs.writeFile(p,'x');
  const f={filename,path:p};await promote(f,finalDir);
  assert.equal(f.path,path.join(finalDir,filename));assert.ok(await exists(f.path));assert.ok(!(await exists(p)));
});
test('NFSR-SUP-003: promote refuses an unsafe storage key',async()=>{
  const {stagingRoot,finalDir}=await mk();await assert.rejects(promote({filename:'../x.pdf',path:path.join(stagingRoot,'x')},finalDir),/Unsafe/);
});
test('NFSR-SUP-020: staging older than the limit (and import work dirs) are purged; recent are kept; limit < 24 h',async()=>{
  assert.ok(STAGING_MAX_AGE_MS<24*HOUR);
  const {stagingRoot}=await mk();
  const oldFile=path.join(stagingRoot,'old'),newFile=path.join(stagingRoot,'new'),oldDir=path.join(stagingRoot,'import-abc');
  await fs.writeFile(oldFile,'x');await fs.writeFile(newFile,'x');await fs.mkdir(oldDir);await fs.writeFile(path.join(oldDir,'sheet'),'x');
  await age(oldFile,STAGING_MAX_AGE_MS+HOUR);await age(oldDir,STAGING_MAX_AGE_MS+HOUR);
  const r=await sweep({stagingRoot,finalDir:null,isReferenced:null});
  assert.equal(r.stagingRemoved,2);assert.ok(!(await exists(oldFile)));assert.ok(!(await exists(oldDir)));assert.ok(await exists(newFile));
});
test('NFSR-SUP-003/020: unreferenced evidence-dir files past grace are removed; referenced and fresh ones kept',async()=>{
  const {stagingRoot,finalDir}=await mk();
  const orphan=storageKey('o.pdf'),kept=storageKey('k.pdf'),fresh=storageKey('f.pdf');
  for(const n of [orphan,kept,fresh])await fs.writeFile(path.join(finalDir,n),'x');
  await age(path.join(finalDir,orphan),ORPHAN_GRACE_MS+HOUR);await age(path.join(finalDir,kept),ORPHAN_GRACE_MS+HOUR);
  const r=await sweep({stagingRoot,finalDir,isReferenced:async n=>n===kept});
  assert.equal(r.orphansRemoved,1);assert.ok(!(await exists(path.join(finalDir,orphan))));assert.ok(await exists(path.join(finalDir,kept)));assert.ok(await exists(path.join(finalDir,fresh)));
});
test('NFSR-SUP-003: a reference-check failure never deletes the file (fail safe)',async()=>{
  const {stagingRoot,finalDir}=await mk();const n=storageKey('o.pdf');await fs.writeFile(path.join(finalDir,n),'x');await age(path.join(finalDir,n),ORPHAN_GRACE_MS+HOUR);
  const r=await sweep({stagingRoot,finalDir,isReferenced:async()=>{throw new Error('db down');}});
  assert.equal(r.orphansRemoved,0);assert.equal(r.errors,1);assert.ok(await exists(path.join(finalDir,n)));
});
test('sweep tolerates missing directories',async()=>{
  const r=await sweep({stagingRoot:'/nonexistent-zz/a',finalDir:'/nonexistent-zz/b',isReferenced:async()=>false});assert.deepEqual(r,{stagingRemoved:0,orphansRemoved:0,errors:0});
});

// NFSR-SUP-011/012/013/014 over real HTTP: hostile ZIPs sent to the import endpoints are refused and leave nothing behind.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {startHarness} from './helpers/harness.mjs';
import {startFakeClamd} from './helpers/fakeClamd.mjs';
if(!process.env.MONGO_TEST_URI)throw new Error('Set MONGO_TEST_URI to a disposable replica set.');
const clam=await startFakeClamd();
const h=await startHarness({dbName:'zutrad_supply_archive_test',port:5133,env:clam.env,users:{sa1:'superadmin',admin:'administrator'}});
const {U,T,BASE,test}=h;
await h.User.updateMany({_id:U.admin._id},{$set:{permissions:['supply','store','supply:import']}});
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'zip-'));
// build fixtures with Python's zipfile (the same library family the server-side reader uses)
execFileSync('python3',['-c',`
import zipfile,struct,sys
d=sys.argv[1]
PDF=b'%PDF-1.4\\n1 0 obj<<>>endobj\\ntrailer<<>>\\n%%EOF'
def z(name,fn):
    with zipfile.ZipFile(d+'/'+name,'w',zipfile.ZIP_DEFLATED) as f: fn(f)
z('good.zip',lambda f:f.writestr('proof.pdf',PDF))
z('traversal.zip',lambda f:f.writestr('../evil.txt',b'x'))
z('absolute.zip',lambda f:f.writestr('/tmp/evil-abs.txt',b'x'))
z('subdir.zip',lambda f:f.writestr('sub/a.pdf',PDF))
def sym(f):
    i=zipfile.ZipInfo('link.pdf');i.external_attr=(0o120777<<16);f.writestr(i,'/etc/passwd')
z('symlink.zip',sym)
def dev(f):
    i=zipfile.ZipInfo('dev.pdf');i.external_attr=(0o020666<<16);f.writestr(i,b'')
z('device.zip',dev)
z('bomb.zip',lambda f:f.writestr('big.pdf',PDF+b'\\0'*(40*1024*1024)))
z('nested-ext.zip',lambda f:f.writestr('inner.zip',b'PK\\x03\\x04'+b'\\0'*20))
inner=d+'/inner.zip'
with zipfile.ZipFile(inner,'w') as f:f.writestr('a.txt',b'hello')
z('nested-disguised.zip',lambda f:f.writestr('looks-fine.pdf',open(inner,'rb').read()))
z('too-many.zip',lambda f:[f.writestr('f%d.pdf'%n,PDF) for n in range(501)])
z('enc.zip',lambda f:f.writestr('secret.pdf',PDF))
b=bytearray(open(d+'/enc.zip','rb').read());k=b.rfind(b'PK\\x01\\x02');b[k+8]|=1;open(d+'/enc.zip','wb').write(b)
`,tmp]);
const ROOT=path.resolve(import.meta.dirname,'../../uploads');
const walk=d=>fs.existsSync(d)?fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?[path.join(d,e.name),...walk(path.join(d,e.name))]:[path.join(d,e.name)]):[];
const snapshot=()=>walk(ROOT).map(p=>path.relative(ROOT,p)).sort();
const HEAD='Entry Key,Recipient,Supply Date,Item Type,Serial or Stock Code,Quantity,Taken From,Source,Justification,Attachment File Names,Impact Assessment,Backdate Reason\n';
const send=async(zipName,phase='preview')=>{const b=new FormData();b.append('sheet',new Blob([HEAD+'k1,Nobody,2026-01-01,part,X-1,1,general_stock,,,,,\n'],{type:'text/csv'}),'import.csv');
  b.append('attachments',new Blob([fs.readFileSync(path.join(tmp,zipName))],{type:'application/zip'}),zipName);b.append('batchId',randomUUID());b.append('acknowledged','false');
  const r=await fetch(`${BASE}/supply/import/${phase}`,{method:'POST',headers:{Authorization:`Bearer ${T.admin}`},body:b});return {status:r.status,body:await r.json().catch(()=>({}))};};
let before;
await test('control: a flat ZIP with one PDF is accepted',async()=>{const r=await send('good.zip');assert.equal(r.status,200,JSON.stringify(r.body).slice(0,300));});
before=snapshot(); // what a legitimate preview keeps; hostile uploads must add nothing to it
const hostile={'traversal.zip':'011 ../ path','absolute.zip':'011 absolute path','subdir.zip':'011 sub-folder (must be flat)','symlink.zip':'012 symlink','device.zip':'012 device entry','enc.zip':'012 encrypted','nested-ext.zip':'013 nested archive by extension','nested-disguised.zip':'013 archive disguised as .pdf','bomb.zip':'014 40 MB zero bomb (ratio > 100:1)','too-many.zip':'500-file limit'};
for(const [zipName,label] of Object.entries(hostile)){
  await test(`hostile ZIP refused over HTTP, nothing left behind: ${label}`,async()=>{
    for(const phase of ['preview','confirm']){const r=await send(zipName,phase);
      assert.ok(r.status>=400&&r.status<500,`${phase}: expected 4xx, got ${r.status} ${JSON.stringify(r.body).slice(0,200)}`);
      assert.ok(String(r.body.message||'').length>3,'a readable refusal message is returned');}
    await sleep(1500); // the server removes its work directory right after the response is sent
    {const now=snapshot();assert.deepEqual(now.filter(f=>!before.includes(f)),[],'no extracted/staged file may remain');}
    assert.equal(fs.existsSync('/tmp/evil-abs.txt'),false);assert.equal(fs.existsSync(path.resolve(ROOT,'../evil.txt')),false);assert.equal(fs.existsSync(path.resolve(ROOT,'evil.txt')),false);
  });
}
fs.rmSync(tmp,{recursive:true,force:true});
await h.finish();

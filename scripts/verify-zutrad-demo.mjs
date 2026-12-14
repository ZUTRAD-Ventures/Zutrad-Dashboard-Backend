// Local-only HTTP acceptance probe. Reads fixture IDs from the seed report and checks
// authenticated API identities before allowing optional test transitions.
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
const {mongo}=mongoose;
const uri='mongodb://127.0.0.1:27018/zutrad_seed_test?replicaSet=zutradTest&directConnection=true';
const api='http://127.0.0.1:5000';
const password=process.env.ZUTRAD_SEED_PASSWORD;
const mutate=process.argv.includes('--exercise');
if(!password)throw Error('Set ZUTRAD_SEED_PASSWORD first.');
if(process.argv.slice(2).some(x=>x!=='--exercise'))throw Error('Unsupported argument.');
const fixtures=JSON.parse(await fs.readFile('zutrad_seed_report.json','utf8'));
const dbClient=new mongo.MongoClient(uri,{serverSelectionTimeoutMS:5000});
const tests=[];const tokens=new Map();
const id=x=>String(x?._id??x?.id??x);
async function http(method,path,role,body){
  const headers={};if(role)headers.Authorization=`Bearer ${tokens.get(role)}`;
  if(body!==undefined)headers['Content-Type']='application/json';
  const r=await fetch(api+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  const text=await r.text();let data;try{data=JSON.parse(text);}catch{data=text;}
  return {status:r.status,data};
}
function expected(r,status){assert.equal(r.status,status,typeof r.data==='object'?r.data?.message??JSON.stringify(r.data):String(r.data).slice(0,200));return r.data;}
async function test(name,fn){try{await fn();tests.push({name,result:'PASS'});console.log('PASS',name);}catch(e){tests.push({name,result:'FAIL',error:e.message});console.error('FAIL',name,e.message);}}
const get=(path,role)=>http('GET',path,role);
const patch=(path,role,body)=>http('PATCH',path,role,body);
const post=(path,role,body)=>http('POST',path,role,body);
const byName=(arr,name)=>{const row=arr.find(x=>x.name===name);assert.ok(row,`Missing fixture ${name}`);return row;};
const summary=()=>({passed:tests.filter(t=>t.result==='PASS').length,failed:tests.filter(t=>t.result==='FAIL').length,tests,mode:mutate?'exercise':'read-and-denial checks'});
try{
 await dbClient.connect();const db=dbClient.db('zutrad_seed_test');
 const marker=await db.collection('_demo_seed').findOne({_id:'zutrad_demo_seed_v010',status:'complete'});
 if(!marker||fixtures.database!=='zutrad_seed_test')throw Error('Complete demo seed is required.');
 for(const account of fixtures.accounts){
   const key=account.email==='second-superadmin@example.test'?'second':account.role;
   const login=expected(await http('POST','/auth/login',null,{email:account.email,password}),200);
   assert.equal(id(login.user),account.id,'Backend is not connected to the exact seeded database; aborting.');
   assert.equal(login.user.role,account.role);assert.ok(login.token);tokens.set(key,login.token);
   tests.push({name:`Login and seeded identity: ${key}`,result:'PASS'});
 }
 for(const role of ['superadmin','administrator','engineer','management']){
   await test(`${role}: current profile`,async()=>expected(await get('/auth/me',role),200));
   await test(`${role}: Report page`,async()=>{const rows=expected(await get('/reports',role),200);assert.ok(Array.isArray(rows)&&rows.length>0);if(['engineer','management'].includes(role)){const own=fixtures.accounts.find(a=>a.role===role).id;assert.ok(rows.every(r=>id(r.user)===own));}});
   await test(`${role}: Schedule page`,async()=>{const rows=expected(await get('/schedules',role),200);assert.ok(Array.isArray(rows)&&rows.length>0);});
   await test(`${role}: Store read scope`,async()=>{const r=await get('/store/list',role);expected(r,role==='engineer'?403:200);if(role!=='engineer')assert.ok(r.data.rows.length>0);});
   await test(`${role}: Supply read scope`,async()=>{const r=await get('/supply/history?status=all',role);expected(r,role==='engineer'?403:200);if(role!=='engineer')assert.ok(r.data.entries.length>0);});
 }
 for(const path of ['/reports','/schedules','/store/list','/supply/history'])await test(`Unauthenticated ${path} denied`,async()=>expected(await get(path),401));
 for(const status of ['pending','approved','rejected','withdrawn','archived'])await test(`Report filter ${status}`,async()=>assert.ok(expected(await get(`/reports?status=${status}`,'superadmin'),200).length));
 await test('Schedule archive contains records',async()=>{const r=expected(await get('/schedules/archive','superadmin'),200);assert.ok((r.rows??r.items??r.tasks??r.schedules??r.results??[]).length>0 || r.total>0 || (Array.isArray(r)&&r.length>0));});
 await test('Archived Store records',async()=>assert.ok(expected(await get('/store/list?status=archived','superadmin'),200).rows.length));
 for(const status of ['pending_approval','rejected','withdrawn','expired','posted'])await test(`Supply history ${status}`,async()=>assert.ok(expected(await get(`/supply/history?status=${status}`,'superadmin'),200).entries.length));
 await test('Store export Admin allowed',async()=>expected(await get('/store/export','administrator'),200));
 await test('Store export Engineer denied',async()=>expected(await get('/store/export','engineer'),403));
 await test('Supply JSON export allowed',async()=>expected(await get('/supply/export?format=json&status=all','administrator'),200));
 await test('Supply CSV export allowed',async()=>expected(await get('/supply/export?format=csv&status=all','superadmin'),200));
 await test('Report export Super Admin allowed',async()=>expected(await get('/reports/export','superadmin'),200));
 await test('Schedule export Admin allowed',async()=>expected(await get('/schedules/export','administrator'),200));
 const pending=byName(fixtures.reports,'Pending engineer report');const task=byName(fixtures.schedules,'Upcoming maintenance');const supply=byName(fixtures.supplies,'pending');
 await test('Admin cannot approve report',async()=>expected(await patch(`/reports/${pending.id}/approve`,'administrator',{version:1,confirmed:true}),403));
 await test('Management cannot complete engineer task',async()=>expected(await patch(`/schedules/${task.id}/submit-completion`,'management',{note:'Unauthorized test'}),403));
 await test('Management cannot approve own supply',async()=>expected(await post(`/supply/approvals/${supply.approval}/approve`,'management',{}),403));
 await test('Engineer cannot create Store item',async()=>expected(await post('/store','engineer',{}),403));
 const cancellation=await db.collection('schedulecancellations').findOne({status:'proposed'});
 if(cancellation)await test('Super Admin cannot approve own cancellation',async()=>expected(await patch(`/schedules/${cancellation.schedule}/cancellation/${cancellation._id}/approve`,'superadmin',{confirmed:true}),403));
 if(mutate){
   // Only after exact fixture identity checks above; these exercises change the demo.
   await test('Report: stale version denied, approval succeeds, duplicate denied',async()=>{
     expected(await patch(`/reports/${pending.id}/approve`,'superadmin',{version:999,confirmed:true}),409);
     const r=expected(await patch(`/reports/${pending.id}/approve`,'superadmin',{version:1,confirmed:true}),200);assert.equal(r.status,'approved');
     expected(await patch(`/reports/${pending.id}/approve`,'superadmin',{version:1,confirmed:true}),409);
   });
   await test('Schedule: submit, approve, repeat completion denied',async()=>{
     expected(await patch(`/schedules/${task.id}/submit-completion`,'engineer',{note:'Demo completion'}),200);
     expected(await patch(`/schedules/${task.id}/approve-completion`,'administrator',{confirmed:true}),403);
     expected(await patch(`/schedules/${task.id}/approve-completion`,'superadmin',{confirmed:true}),200);
     expected(await patch(`/schedules/${task.id}/approve-completion`,'superadmin',{confirmed:true}),409);
     assert.equal((await db.collection('schedules').findOne({_id:new mongoose.Types.ObjectId(task.id)})).status,'completed');
   });
   await test('Store: adjustment approved by different admin; balance and movement reconcile',async()=>{
     const row=byName(fixtures.store,'Healthy General Stock part');const _id=new mongoose.Types.ObjectId(row.allocation);
     const before=await db.collection('stockallocations').findOne({_id});
     const req=expected(await post('/store/requests','administrator',{type:'adjustment',allocationId:row.allocation,delta:2,reason:'Demo physical count',evidenceDescription:'Synthetic inventory count'}),201);
     expected(await patch(`/store/requests/${id(req)}/approve`,'administrator',{}),403);
     expected(await patch(`/store/requests/${id(req)}/approve`,'superadmin',{}),200);
     const after=await db.collection('stockallocations').findOne({_id});assert.equal(after.quantity,before.quantity+2);
     assert.ok(await db.collection('stockmovements').findOne({operationRequest:new mongoose.Types.ObjectId(id(req)),quantityChange:2}));
   });
   await test('Supply: pending approved and deducts exactly once',async()=>{
     const row=byName(fixtures.store,'Healthy General Stock part');const _id=new mongoose.Types.ObjectId(row.allocation);
     const before=await db.collection('stockallocations').findOne({_id});
     expected(await post(`/supply/approvals/${supply.approval}/approve`,'superadmin',{}),200);
     expected(await post(`/supply/approvals/${supply.approval}/approve`,'superadmin',{}),409);
     assert.equal((await db.collection('stockallocations').findOne({_id})).quantity,before.quantity-2);
   });
   if(cancellation&&tokens.has('second'))await test('Second Super Admin independently approves cancellation',async()=>expected(await patch(`/schedules/${cancellation.schedule}/cancellation/${cancellation._id}/approve`,'second',{confirmed:true}),200));
 }
} catch(e){tests.push({name:'Setup / identity guard',result:'FAIL',error:e.message});console.error(e.message);}
finally{await dbClient.close();const result=summary();await fs.writeFile('zutrad_demo_acceptance.json',JSON.stringify(result,null,2));console.log(JSON.stringify({passed:result.passed,failed:result.failed,report:'zutrad_demo_acceptance.json'},null,2));if(result.failed)process.exitCode=1;}

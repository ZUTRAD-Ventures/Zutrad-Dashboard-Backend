import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canChangeSpecialGrants, isProtectedGrant } from '../utils/permissionGrants.js';
import { buildItems, opsFor } from '../utils/notificationPayload.js';
import { prepareIndexes } from '../utils/startupIndexes.js';
import { canonicalMachine, isActiveMachineName, loadCatalog, seedCatalog } from '../utils/machineCatalog.js';

const grants = ['schedule:import','schedule:export','supply:import','supply:export','store:import','store:export','reportExport'];
test('Admin cannot add or remove any protected module grant; Super Admin can', () => {
  for (const g of grants) {
    assert.equal(isProtectedGrant(g), true);
    for (const [a,b] of [[[],[g]],[[g],[]]]) {
      assert.equal(canChangeSpecialGrants('administrator',a,b), false, g);
      assert.equal(canChangeSpecialGrants('superadmin',a,b), true, g);
    }
  }
});
test('ordinary page permission edits preserve existing protected grants; order is irrelevant', () => {
  assert.equal(canChangeSpecialGrants('administrator',grants,[...grants].reverse().concat('store')),true);
  assert.equal(canChangeSpecialGrants('administrator',undefined,['store']),true);
  assert.equal(canChangeSpecialGrants('engineer',[],[]),false);
  assert.equal(isProtectedGrant('supply:future'),true);
});
test('delimiter text cannot disguise adding or removing protected grants', () => {
  assert.equal(canChangeSpecialGrants('administrator',['schedule:import','supply:export'],['schedule:import|supply:export']),false);
});
test('auth route invokes policy and uses role/permissions compare-and-set (source wiring)', () => {
  const source = readFileSync(new URL('../routes/auth.js',import.meta.url),'utf8');
  assert.match(source,/router\.patch\("\/users\/:id\/permissions", verifyToken, requireAdmin/);
  assert.match(source,/canChangeSpecialGrants\(req\.userRole, target\.permissions, permissions\)/);
  assert.match(source,/findOneAndUpdate\(\s*\{ _id: target\._id, role: target\.role, permissions:/);
  assert.match(source,/if \(!user\) return res\.status\(409\)/);
});
test('notification type, deduplication and recipient-specific text survive payload merge', () => {
  for (const type of ['store','supply','low_stock','schedule','report']) {
    const items = buildItems(['a','b','a',null],{type,event:'event',dedupeKey:42,title:id=>`For ${id}`,message:'m',link:'/custom',public:id=>id==='b'});
    assert.equal(items.length,2); assert.deepEqual(items.map(x=>x.type),[type,type]);
    assert.equal(items[0].title,'For a'); assert.equal(items[1].public,true);
    const ops = opsFor(items); assert.deepEqual(ops[0].updateOne.filter,{recipient:'a',event:'event',dedupeKey:'42'});
    assert.equal(ops[0].updateOne.update.$setOnInsert.type,type);
    assert.equal(ops[0].updateOne.update.$setOnInsert.link,'/custom');
    assert.equal(ops[0].updateOne.upsert,true);
  }
});
test('schedule default and links remain backward compatible', () => {
  for(const type of [undefined,null]) {
    const [item] = buildItems(['a'],{type,event:'x',dedupeKey:'1',scheduleId:'s',title:'t',message:'m'});
    assert.equal(item.type,'schedule'); assert.equal(item.link,'/schedule?task=s');
  }
  assert.deepEqual(buildItems([],{}),[]);
});
const model = (name, calls, error) => ({modelName:name,async createCollection(){calls.push(`${name}:collection`); if(error)throw error;},async syncIndexes(){calls.push(`${name}:sync`);},async createIndexes(){calls.push(`${name}:add`);}});
test('startup creates shared stock indexes additively, once, and preserves schedule sync', async () => {
  const calls=[]; const s=model('Schedule',calls); const a=model('StockMovement',calls);const b=model('SupplyLedger',calls,{code:48});
  await prepareIndexes({scheduleModels:[s],stockModels:[a,b,a]});
  assert.deepEqual(calls,['Schedule:collection','Schedule:sync','StockMovement:collection','StockMovement:add','SupplyLedger:collection','SupplyLedger:add']);
});
test('startup rejects collection or index failure instead of pretending ready', async () => {
  const calls=[]; const err=new Error('no permission');
  await assert.rejects(prepareIndexes({scheduleModels:[],stockModels:[model('bad',calls,err)]}),/no permission/);
  const bad=model('bad-index',calls);bad.createIndexes=async()=>{throw Error('index conflict');};
  await assert.rejects(prepareIndexes({scheduleModels:[],stockModels:[bad]}),/index conflict/);
});
test('server waits for startup, retains both jobs and eight route mounts (source wiring)',()=>{
  const s=readFileSync(new URL('../server.js',import.meta.url),'utf8');
  for(const name of ['startSupplyJobs','startScheduleJobs','startEndOfDayAlerts','startReportArchiver'])assert.match(s,new RegExp(`\\b${name}\\(\\)`));
  for(const p of ['auth','clients','maintenance','store','reports','supply','calendar','schedules'])assert.ok(s.includes(`app.use("/${p}",`));
  assert.ok(s.indexOf('await prepareIndexes(')<s.indexOf('await ensureMachineCategories()'));
  assert.ok(s.indexOf('await ensureMachineCategories()')<s.indexOf('await ensureSerialCounters()'));
  assert.ok(s.indexOf('await loadCalendar()')<s.indexOf('app.listen('));
  assert.equal((s.match(/import StockMovement from/g)||[]).length,1);
  assert.equal((s.match(/import SupplyLedger from/g)||[]).length,1);
});
test('machine aliases remain compatible and live category changes are reflected',()=>{
  assert.equal(canonicalMachine('MARKEM IMARJE'),'Markem-Imaje');
  assert.equal(canonicalMachine('HITACHI'),'Hitachi');
  try {loadCatalog([{id:'x',name:'New Machine',prefix:'NM',aliases:['old'],isActive:true},{id:'y',name:'Retired',prefix:'RT',isActive:false}]);assert.equal(canonicalMachine('old'),'New Machine');assert.equal(isActiveMachineName('old'),true);assert.equal(isActiveMachineName('Retired'),false);}finally{seedCatalog();}
});
test('merged manifest retains both branches scripts and exact locked dependencies',()=>{
  const read = path=>JSON.parse(readFileSync(new URL(path,import.meta.url),'utf8'));
  const pkg=read('../package.json'), lock=read('../package-lock.json');
  assert.deepEqual(pkg.dependencies,lock.packages[''].dependencies);
  assert.deepEqual(pkg.devDependencies,lock.packages[''].devDependencies);
  for(const s of ['test:supply','test:supply:machine','test:supply:additional','migrate:supply','check:supply','register:machine-parts','test:store','test:store:integration','test:store:audit','trace','migrate:store-fsr','test:schedule','migrate:reports'])assert.ok(pkg.scripts[s],s);
  assert.equal(lock.packages['node_modules/fflate'].version,pkg.dependencies.fflate); // CP050: follows the exact pin (CP043 updated fflate 0.8.2 -> 0.8.4 for security)
});

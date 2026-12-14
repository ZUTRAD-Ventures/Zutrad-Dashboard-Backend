import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {historyScope,canReadEntry,effectiveLineStatus,filteredHistory,fullMatchingEntries,csvHistory} from '../services/supply/history.js';
import {legacyCutoverBlockers,assertStartupCutover} from '../utils/startupCutoverGuard.js';
const read=p=>readFileSync(new URL(`../${p}`,import.meta.url),'utf8');
const staff={id:'u',role:'engineer',permissions:['supply']};
const admin={id:'a',role:'administrator',permissions:['supply']};
const superadmin={id:'s',role:'superadmin',permissions:[]};
const pending={_id:'p',user:'u',status:'pending_approval',lines:[{_id:'l1',status:'pending',itemType:'part'}]};
const posted={_id:'e',user:'u',status:'posted',lines:[{_id:'l2',status:'posted',itemType:'part'},{_id:'l3',status:'reversed',itemType:'consumable'}]};
test('staff own requests and distinct reviewer scope',()=>{
 assert.deepEqual(historyScope(staff),{user:'u'});assert.deepEqual(historyScope(superadmin),{});
 assert.deepEqual(historyScope(admin).$or.at(-1),{user:'a'});
 assert.equal(canReadEntry(staff,pending),true);assert.equal(canReadEntry(admin,pending),false);assert.equal(canReadEntry(superadmin,pending),true);
 assert.equal(canReadEntry(admin,posted),true);assert.equal(canReadEntry({...staff,id:'x'},posted),false);
});
test('unposted and posted history do not mix, line status stays accurate',()=>{
 assert.equal(effectiveLineStatus(pending,pending.lines[0]),'pending_approval');
 assert.deepEqual(filteredHistory([pending,posted],{status:'unposted'}).map(e=>e._id),['p']);
 assert.deepEqual(filteredHistory([pending,posted],{status:'posted,reversed'}).map(e=>e._id),['e']);
 assert.deepEqual(filteredHistory([pending,posted],{status:'reversed'})[0].lines.map(l=>l._id),['l3']);
 assert.match(csvHistory([pending]),/"pending_approval"/);
});
test('JSON keeps all lines for matching entry but CSV line filter stays narrow',()=>{
 assert.equal(fullMatchingEntries([pending,posted],{status:'reversed'})[0].lines.length,2);
 assert.equal(filteredHistory([pending,posted],{status:'reversed'})[0].lines.length,1);
});
const fakeDb=({documents={},indexes={}}={})=>({listCollections:()=>({toArray:async()=>[...new Set([...Object.keys(documents),...Object.keys(indexes)])].map(name=>({name}))}),collection:name=>({findOne:async()=>documents[name]??null,indexes:async()=>indexes[name]??[]})});
test('fresh database allowed, legacy balances blocked before model startup',async()=>{
 assert.deepEqual(await legacyCutoverBlockers(fakeDb()),[]);
 await assert.rejects(()=>assertStartupCutover(fakeDb({documents:{storeitems:{_id:1},machineassignments:{_id:2}}})),/legacy catalog balance.*legacy machine assignments/);
 assert.ok(read('config/db.js').indexOf('await assertStartupCutover')<read('config/db.js').indexOf('await mongoose.connect'));
});
test('legacy indexes and missing allocation provenance are blocked',async()=>{
 const blockers=await legacyCutoverBlockers(fakeDb({documents:{stockmovements:{_id:1},obligations:{_id:2}},indexes:{stockmovements:[{name:'old',unique:true,key:{seq:1}}],supplyledgers:[{name:'uniq_borrow_obligation_per_supply'}]}}));
 assert.deepEqual(blockers,['unreconciled stock movement','unreconciled obligation','legacy movement sequence index','legacy borrow index']);
});
test('stock atomic wrapper cannot use standalone undo fallback (source wiring)',()=>{
 assert.match(read('utils/atomic.js'),/if \(requireTransaction\) throw new Abort\(503/);
 for(const p of ['routes/store.js','routes/storeAssign.js','services/importService.js','services/supply/lifecycle.js','routes/supply.js'])assert.match(read(p),/runStockAtomic as runAtomic/);
});
test('Store low-stock CAS compares actual observed balance and details scope (source wiring)',()=>{
 assert.match(read('services/lowStockService.js'),/quantity: allocation.quantity, "lowStock.flagged"/);
 assert.match(read('routes/store.js'),/StockMovement.findOne\(\{ item: item._id, allocation:\{\$in:rows.map/);
});
import {sameCatalogItem} from '../utils/supplyRules.js';
test('repayment uses catalog identity even without manufacturer part number',()=>{
 assert.equal(sameCatalogItem({_id:'a',partNumber:''},{_id:'a',partNumber:''}),true);
 assert.equal(sameCatalogItem({_id:'a',partNumber:'M1'},{_id:'b',partNumber:'M1'}),false);
 assert.equal(sameCatalogItem({},{}),false);
 assert.match(read('services/supply/handlers/repayment.js'),/sameCatalogItem\(item,creditItem\)/);
 assert.match(read('routes/supply.js'),/sameCatalogItem\(s,owedRows.get/);
});

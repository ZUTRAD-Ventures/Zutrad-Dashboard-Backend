import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {assertAllocationIdentity,assertMachineIdentity,balanceFilter,requireStockTransaction,approvedMovement,changeAssignedBalance,changeAvailableBalance} from '../services/supply/allocationContract.js';
import {movementProblems} from '../utils/movementContract.js';
import {lowStockTransition,thresholdFor,isLowStock} from '../utils/lowStock.js';
const ctx={session:{inTransaction:()=>true},actor:{id:'approver',role:'superadmin'},initiatedBy:'requester',postedAt:new Date('2026-12-14T10:00:00Z')};
const item={_id:'item',itemType:'Part',classification:'Main',classificationStatus:'confirmed',serialNumber:'SV-0001',machine:'Savema'};
const allocation={_id:'allocation',item:'item',ownerType:'client',ownerId:'client',ownerKey:'client:client',quantity:10,assignedQuantity:6};
const client={_id:'client'},machine={_id:'machine',machine:'Savema',serialNumber:'SN1'},assignment={_id:'assignment',item:'item',allocation:'allocation',client:'client',machineId:'machine',quantity:4};
const code=c=>e=>e.body?.code===c;
const read=p=>readFileSync(new URL(`../${p}`,import.meta.url),'utf8');
test('active transaction mandatory; no standalone or undo posting',()=>{
  for(const c of [{},{session:{}},{session:{inTransaction:()=>false}},{...ctx,undo:[]}])assert.throws(()=>requireStockTransaction(c),code('TRANSACTION_REQUIRED'));
  assert.doesNotThrow(()=>requireStockTransaction(ctx));
});
test('allocation identity, owner and catalog quarantine validated',()=>{
  assert.doesNotThrow(()=>assertAllocationIdentity(allocation,item,'item'));
  for(const [a,i,expected,c] of [[allocation,item,'other','ALLOCATION_MISMATCH'],[{...allocation,ownerKey:'general'},item,'item','ALLOCATION_OWNER_MISMATCH'],[allocation,{...item,isActive:false},'item','ITEM_INACTIVE'],[allocation,{...item,supersededBy:'other'},'item','ITEM_INACTIVE'],[allocation,{...item,classificationStatus:'pending_review'},'item','PART_QUARANTINED'],[allocation,{...item,classification:null},'item','PART_QUARANTINED']])assert.throws(()=>assertAllocationIdentity(a,i,expected),code(c));
});
test('conditional balance filters prevent overdraft and overflow',()=>{
  assert.deepEqual(balanceFilter('a','quantity',-4),{_id:'a',quantity:{$gte:4,$lte:Number.MAX_SAFE_INTEGER}});
  assert.equal(balanceFilter('a','assignedQuantity',4).assignedQuantity.$lte,Number.MAX_SAFE_INTEGER-4);
  for(const q of [0,1.2,Infinity,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>balanceFilter('a','quantity',q),code('INVALID_QUANTITY'));
});
test('available debit and credit use only the selected allocation',async()=>{
  for(const delta of [-3,2]){const n=await changeAvailableBalance(ctx,{allocation,delta,updateAllocation:async(filter,d)=>{assert.equal(filter._id,allocation._id);assert.equal(d,delta);return {quantity:allocation.quantity+d};}});assert.equal(n,10+delta);}
  await assert.rejects(changeAvailableBalance(ctx,{allocation,delta:-11,updateAllocation:async()=>null}),code('INSUFFICIENT_STOCK'));
});
test('machine identity verifies owner, catalog, machine, assigned total',()=>{
  assert.doesNotThrow(()=>assertMachineIdentity(assignment,allocation,item,client,machine));
  for(const [a,b,i,c,m] of [[{...assignment,allocation:'other'},allocation,item,client,machine],[assignment,allocation,item,{...client,isActive:false},machine],[assignment,allocation,{...item,itemType:'Consumable'},client,machine],[assignment,allocation,item,client,{...machine,machine:'Other'}]])assert.throws(()=>assertMachineIdentity(a,b,i,c,m),code('MACHINE_CHANGED'));
  assert.throws(()=>assertMachineIdentity(assignment,{...allocation,assignedQuantity:3},item,client,machine),code('ASSIGNMENT_BALANCE_MISMATCH'));
});
test('machine change touches assignment and allocation assigned total, never available',async()=>{
  const calls=[];const n=await changeAssignedBalance(ctx,{assignment,allocation,delta:-2,updateAssignment:async(f,d)=>{calls.push([f,d]);return {quantity:2};},updateAllocation:async(f,d)=>{calls.push([f,d]);return {assignedQuantity:4};}});
  assert.equal(n,2);assert.deepEqual(calls,[[balanceFilter('assignment','quantity',-2),-2],[balanceFilter('allocation','assignedQuantity',-2),-2]]);
});
test('failed assignment does not touch allocation; failed aggregate throws for transaction rollback',async()=>{
  await assert.rejects(changeAssignedBalance(ctx,{assignment,allocation,delta:-5,updateAssignment:async()=>null,updateAllocation:async()=>assert.fail('must not update')}),code('INSUFFICIENT_MACHINE_STOCK'));
  await assert.rejects(changeAssignedBalance(ctx,{assignment,allocation,delta:-2,updateAssignment:async()=>({quantity:2}),updateAllocation:async()=>null}),code('ASSIGNMENT_BALANCE_MISMATCH'));
});
const params={allocation,item,delta:-2,kind:'supply_out',approval:'approval',supply:'supply',line:'line',balance:8,seq:1};
test('available movement contains canonical and Supply provenance, correct arithmetic',()=>{
  const doc=approvedMovement(ctx,params);assert.deepEqual(movementProblems(doc),{});assert.equal(doc.balanceBefore,10);assert.equal(doc.balanceScope,'available');assert.equal(doc.allocation,'allocation');assert.equal(doc.relatedSupply,'supply');assert.equal(doc.postedAt,ctx.postedAt);
});
test('machine movement records per-assignment balances and owning machine',()=>{
  const doc=approvedMovement(ctx,{...params,assignment,machine,balance:2});assert.deepEqual(movementProblems(doc),{});assert.equal(doc.balanceBefore,4);assert.equal(doc.balanceScope,'assigned');assert.equal(doc.assignment,'assignment');assert.equal(doc.machine.client,'client');
});
test('movement rejects self-approval, non-superadmin and invalid provenance',()=>{
  assert.throws(()=>approvedMovement({...ctx,initiatedBy:'approver'},params),code('SELF_APPROVAL'));
  assert.throws(()=>approvedMovement({...ctx,actor:{id:'a',role:'administrator'}},params),code('SUPER_ADMIN_REQUIRED'));
  assert.throws(()=>approvedMovement(ctx,{...params,approval:null}),code('INVALID_MOVEMENT'));
});
test('shared threshold triggers once until recovery and supports separate item types',()=>{
  const settings={partLowStockThreshold:3,consumableLowStockThreshold:5};assert.equal(thresholdFor('Part',settings),3);assert.equal(thresholdFor('Consumable',settings),5);
  assert.equal(lowStockTransition(false,isLowStock(3,3)),'enter');assert.equal(lowStockTransition(true,isLowStock(2,3)),'none');assert.equal(lowStockTransition(true,isLowStock(4,3)),'recover');
});
test('source wiring persists allocation provenance and disallows legacy writers (static)',()=>{
  const s=read('services/supply/handlers/supply.js');assert.match(s,/storeAllocation: allocation\._id/);assert.match(s,/allocationId: line\.storeAllocation/);assert.equal((s.match(/sourceAllocation: line\.storeAllocation/g)||[]).length,2);assert.doesNotMatch(s,/item\.client/);
  const stock=read('services/supply/stock.js');assert.doesNotMatch(stock,/StoreItem\.findOneAndUpdate/);assert.doesNotMatch(stock,/recordManualMovement/);
  const m=read('services/supply/machine.js');assert.doesNotMatch(m,/MachineAssignment\.findOneAndUpdate/);assert.match(m,/PartAssignment\.findOneAndUpdate/);assert.match(m,/\$inc:\{assignedQuantity:n\}/);
  assert.match(read('services/supply/lifecycle.js'),/if \(decision === "approve"\) requireStockTransaction\(ctx\)/);
  assert.match(read('services/supply/lowStock.js'),/balanceScope:'available'/);assert.match(read('services/supply/lowStock.js'),/lowStock\.flagged/);
});
import { stockIdentityKey, stockLineErrors } from '../utils/supplyRules.js';
test('mixed catalog casing does not change repayment item identity',()=>{
  assert.equal(stockIdentityKey({itemType:'Consumable',machinePart:'Ink X',machine:'Savema'}),stockIdentityKey({itemType:'consumable',goodsSupplied:' ink x ',machine:'SAVEMA'}));
  assert.equal(stockIdentityKey({itemType:'Part',partNumber:' pn-1 '}),'P|PN-1');
  assert.equal(stockIdentityKey({itemType:'unknown',partNumber:'pn-1'}),'');
});
test('stock checks keep two allocations for one catalog item independent',()=>{
  const lines=[{storeItem:'a1',quantity:4},{storeItem:'a2',quantity:3}];
  const balances=new Map([['a1',{quantity:5,serialNumber:'SV-0001'}],['a2',{quantity:2,serialNumber:'SV-0001'}]]);
  const errors=stockLineErrors(lines,balances);assert.equal(errors.length,1);assert.equal(errors[0].line,1);
});
test('invalid legacy balance is not silently treated as usable stock',()=>{
  for(const patch of [{quantity:-1},{quantity:1.5},{assignedQuantity:undefined}])assert.throws(()=>assertAllocationIdentity({...allocation,...patch},item,'item'),code('INVALID_ALLOCATION_BALANCE'));
});

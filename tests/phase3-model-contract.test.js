import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {movementProblems,SUPPLY_MOVEMENT_TYPES,MOVEMENT_KINDS} from '../utils/movementContract.js';
import {itemTypeOf} from '../models/itemTypes.js';
const store = {item:'item',allocation:'allocation',ownerType:'general',ownerId:null,movementType:'opening',balanceBefore:0,quantityChange:5,balanceAfter:5};
const supply = { ...store, ownerType:'client',ownerId:'client',movementType:'supply_issue',kind:'supply_out',storeItem:'item',serialNumber:'SV-0001',seq:1,balanceBefore:5,quantityChange:-2,delta:-2,balanceAfter:3,postedAt:new Date(),approval:'approval',initiatedBy:'user1',approvedBy:'user2',supply:'entry',relatedSupply:'entry',supplyLine:'line' };
test('normal Store movements keep allocation contract without Supply sequence',()=>assert.deepEqual(movementProblems(store),{}));
test('zero opening balance is allowed',()=>assert.deepEqual(movementProblems({...store,quantityChange:0,balanceAfter:0}),{}));
test('movement arithmetic, safe integers, negative balances and owners are checked',()=>{
  for(const [patch,key] of [[{balanceAfter:4},'balanceAfter'],[{quantityChange:0.5},'quantityChange'],[{balanceBefore:-1},'balanceBefore'],[{quantityChange:Number.MAX_SAFE_INTEGER+1},'quantityChange'],[{ownerId:'client'},'ownerId'],[{ownerType:'client'},'ownerId']]) assert.ok(movementProblems({...store,...patch})[key]);
});
test('approved Supply issue uses canonical allocation and linked legacy audit fields',()=>assert.deepEqual(movementProblems(supply),{}));
test('every Supply kind has a valid canonical mapping and signed balance',()=>{
  for(const [kind,movementType] of Object.entries(SUPPLY_MOVEMENT_TYPES)){
    const delta=kind.endsWith('_out')?-2:2;
    assert.deepEqual(movementProblems({...supply,kind,movementType,quantityChange:delta,delta,balanceAfter:5+delta,obligation:'obligation'}),{},kind);
    assert.ok(movementProblems({...supply,kind,movementType,quantityChange:-delta,delta:-delta,balanceAfter:5-delta,obligation:'obligation'}).quantityChange,kind);
  }
});
test('old unsafe direct Store edits and unapproved Supply issues cannot be new movements',()=>{
  assert.ok(MOVEMENT_KINDS.includes('manual_adjustment'));
  assert.ok(movementProblems({...store,kind:'manual_adjustment'}).kind);
  const errors=movementProblems({...store,movementType:'supply_issue'});
  assert.ok(errors.approval); assert.ok(errors.kind);
});
test('new approved movement refuses self approval, missing IDs and divergent aliases',()=>{
  for(const [patch,key] of [[{approvedBy:'user1'},'approvedBy'],[{approval:null},'approval'],[{allocation:null},'allocation'],[{seq:0},'seq'],[{delta:-3},'delta'],[{storeItem:'different'},'storeItem'],[{supplyLine:null},'supplyLine'],[{relatedSupply:'other'},'supplyLine'],[{movementType:'receipt'},'kind']]) assert.ok(movementProblems({...supply,...patch})[key],key);
});
test('repayment requires obligation; machine posting requires canonical assignment and machine identity',()=>{
  assert.ok(movementProblems({...supply,kind:'repayment_transfer_out',movementType:'repayment_transfer_out'}).obligation);
  assert.ok(movementProblems({...supply,machineAssignment:'machine-assignment'}).machineAssignment);
  assert.ok(movementProblems({...supply,balanceScope:'assigned'}).assignment);
  assert.deepEqual(movementProblems({...supply,balanceScope:'assigned',machineAssignment:'pa',assignment:'pa',machine:{machineId:'machine'}}),{});
});
test('Store item type capitalization is adapted at the Supply snapshot boundary',()=>{
  for(const [a,b] of [['Part','part'],['Consumable','consumable'],[' CONSUMABLE ','consumable'],[null,'part'],['other','other']])assert.equal(itemTypeOf(a),b);
});
const read=p=>readFileSync(new URL(`../${p}`,import.meta.url),'utf8');
test('model wiring preserves both movement audit and idempotency contracts (source check)',()=>{
  const src=read('models/StockMovement.js');
  for(const field of ['item','allocation','ownerType','quantityChange','balanceBefore','balanceAfter','seq','kind','storeItem','supplyLine','obligation','approval','initiatedBy','approvedBy','machineAssignment'])assert.match(src,new RegExp(`\\b${field}:`));
  assert.match(src,/movementProblems\(this\)/); assert.match(src,/immutableRecords\(stockMovementSchema/);
  assert.match(src,/uniq_supply_movement_seq/);assert.match(src,/uniq_request_allocation_movement/);assert.match(src,/uniq_receipt_reference/);
  assert.match(src,/supply: 1, supplyLine: 1, kind: 1/);
});
test('catalog balances and ownership are migration-only; one authoritative machine register (source check)',()=>{
  const src=read('models/StoreItem.js'); assert.match(src,/immutableStoreFields = \["quantity", "client"/);assert.match(src,/this\.isNew && this\.quantity !== undefined/);
  assert.match(read('models/PartAssignment.js'),/ownerUser:.*ref: "User"/);
  assert.match(read('models/MachineAssignment.js'),/autoIndex: false, autoCreate: false/);
  assert.match(read('routes/client.js'),/PartAssignment\.exists\(filter\) \|\| await MachineAssignment\.exists\(filter\)/);
  assert.doesNotMatch(read('server.js'),/import MachineAssignment/);
});
test('Supply contracts retain historical fields and use new allocation and per-line debt links (source check)',()=>{
  const s=read('models/Supply.js'),l=read('models/SupplyLedger.js'),o=read('models/Obligation.js');
  assert.match(s,/storeAllocation:.*ref: "StockAllocation"/); assert.match(s,/"storeItem", "storeAllocation", "takenFrom"/); assert.match(s,/New supplies must await independent approval/);
  for(const src of [s,l,o])assert.match(src,/ref: "PartAssignment"/);
  assert.match(l,/uniq_borrow_obligation_per_line/);assert.doesNotMatch(l,/name: "uniq_borrow_obligation_per_supply"/);assert.match(l,/plugin\(immutableRecords/);
  assert.match(o,/sourceAllocation:.*ref: "StockAllocation"/);
});

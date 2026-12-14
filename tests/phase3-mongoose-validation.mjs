// Run only after npm ci. No connection to MongoDB is required; explicit refNo
// avoids the reference-counter hook. These real model tests are NOT claimed run in 004.
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import StockMovement from '../models/StockMovement.js';
import StoreItem from '../models/StoreItem.js';
import Supply from '../models/Supply.js';
import SupplyLedger from '../models/SupplyLedger.js';
import Obligation from '../models/Obligation.js';
import PartAssignment from '../models/PartAssignment.js';
import MachineAssignment from '../models/MachineAssignment.js';
import { seedCatalog } from '../utils/machineCatalog.js';
const id=()=>new mongoose.Types.ObjectId();
const item=id(), allocation=id(), client=id(), requester=id(), reviewer=id(), approval=id(), entry=id(), line=id(), obligation=id();
const movement={item,allocation,ownerType:'client',ownerId:client,movementType:'supply_issue',kind:'supply_out',storeItem:item,serialNumber:'SV-0001',seq:1,balanceBefore:4,balanceAfter:3,quantityChange:-1,delta:-1,postedAt:new Date(),approval,initiatedBy:requester,approvedBy:reviewer,supply:entry,relatedSupply:entry,supplyLine:line};
test('actual movement model accepts canonical issue and refuses self approval',async()=>{
  const m=new StockMovement(movement); await m.validate(); assert.equal(String(m.createdBy),String(requester)); assert.equal(+m.effectiveAt,+m.postedAt);
  await assert.rejects(new StockMovement({...movement,approvedBy:requester}).validate(),/different approver/);
});
test('actual catalog model refuses old quantity on new item',async()=>{
  seedCatalog();
  const doc=new StoreItem({refNo:'ST-0001',itemType:'Part',stockCode:'test-stock',serialNumber:'SV-0001',machine:'Savema',machinePart:'Head',classification:'Main',quantity:2});
  await assert.rejects(doc.validate(),err=>Boolean(err.errors?.quantity));
});
test('actual supply validates pending lines with allocation and rejects missing allocation',async()=>{
  const base={refNo:'SP-0001',client,user:requester,supplyDate:new Date(),lines:[{storeItem:item,storeAllocation:allocation,sourceKind:'own_allocation',serialNumber:'SV-0001',goodsSupplied:'Head',quantity:1}]};
  await new Supply(base).validate();
  await assert.rejects(new Supply({...base,lines:[{...base.lines[0],storeAllocation:undefined}]}).validate(),err=>Boolean(err.errors?.['lines.0.storeAllocation']));
});
test('actual ledger and obligation validate canonical references and debt bounds',async()=>{
  const l={client,serialNumber:'SV-0001',qtyChange:-1,type:'borrowed_out',relatedSupply:entry,relatedLine:line,sourceAllocation:allocation,obligation,approval,createdBy:requester};
  await new SupplyLedger(l).validate(); await assert.rejects(new SupplyLedger({...l,qtyChange:1}).validate(),/increase debt/);
  const o={refNo:'OB-0001',sourceClient:client,sourceItem:item,sourceAllocation:allocation,serialNumber:'SV-0001',quantity:1,outstanding:1,originSupply:entry,originLine:line,originApproval:approval};
  await new Obligation(o).validate(); await assert.rejects(new Obligation({...o,outstanding:2}).validate(),/Outstanding cannot exceed/);
});
test('machine references use PartAssignment; legacy model refuses creation',async()=>{
  assert.equal(Supply.schema.path('lines').schema.path('machineAssignment').options.ref,'PartAssignment');
  assert.equal(Obligation.schema.path('machineAssignment').options.ref,'PartAssignment');
  const machineId=id(); await new PartAssignment({item,allocation,client,machineId,machineSerial:'M1',quantity:1,ownerUser:requester}).validate();
  await assert.rejects(new MachineAssignment({client,machineId,storeItem:item,ownerUser:requester,quantity:1}).validate(),/Use PartAssignment/);
});

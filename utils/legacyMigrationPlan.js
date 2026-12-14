import {HISTORY_MODE} from './legacyHistory.js';
const key=v=>String(v??'');
const norm=v=>key(v).trim().toUpperCase();
const validQty=v=>Number.isSafeInteger(v)&&v>=0;
const ensure=(ok,message)=>{if(!ok)throw Error(message);};
const date=v=>v instanceof Date&&!Number.isNaN(+v);
// This planner is intentionally specific to the inspected pre-allocation snapshot.
// It rejects other shapes rather than guessing how to reconstruct balances.
export function planLegacyMigration(data,newId,at=new Date()){
 const {items,supplies,ledger,clients,users,allocations,assignments,legacyAssignments,obligations,movements,approvals,counters=[]}=data;
 ensure(items.length===11&&supplies.length===9&&ledger.length===1&&clients.length===3,'Unexpected legacy counts; stop and review a fresh inspection.');
 ensure([allocations,assignments,legacyAssignments,obligations,movements,approvals].every(x=>x.length===0),'Unified data already exists; never replay opening balances.');
 const cs=new Set(clients.map(c=>key(c._id))),us=new Set(users.map(u=>key(u._id))),byItem=new Map(),serials=new Set();
 const result={items:[],allocations:[],movements:[],supplies:[],ledger:[],obligations:[],counters:[],summary:{}};
 let total=0,missingOwners=0;
 for(const i of items){
  ensure(!i.itemType&&!i.classification&&validQty(i.quantity)&&norm(i.serialNumber)&&norm(i.partNumber)&&key(i.machine)&&key(i.machinePart),'Unexpected item fields; manual identity review needed.');
  ensure(!serials.has(norm(i.serialNumber)),'Ambiguous serial; stop.');serials.add(norm(i.serialNumber));
  ensure(i.client==null||cs.has(key(i.client)),'Unknown stock owner.');if(i.client===undefined)missingOwners++;
  const ownerId=i.client??null,ownerType=ownerId?'client':'general',ownerKey=ownerId?`client:${key(ownerId)}`:'general';
  const a={_id:newId(),item:i._id,ownerId,ownerType,ownerKey,quantity:i.quantity,assignedQuantity:0,lowStock:{flagged:false,since:null},createdAt:at,updatedAt:at};
  result.allocations.push(a);byItem.set(key(i._id),{item:i,allocation:a});total+=i.quantity;
  result.movements.push({_id:newId(),item:i._id,allocation:a._id,ownerId,ownerType,movementType:'migration_opening',balanceScope:'available',quantityChange:i.quantity,balanceBefore:0,balanceAfter:i.quantity,reason:'Opening balance from reviewed legacy Store snapshot; no historical replay',effectiveAt:at,createdAt:at,systemCreated:true});
  result.items.push({_id:i._id,set:{itemType:'Part',isActive:i.isActive??true,classificationStatus:'pending_review'},unset:{quantity:'',client:''}});
 }
 ensure(total===74&&missingOwners===9,'Stock snapshot differs from inspected 74 units / 9 implicit owners.');
 const supplyById=new Map();
 for(const s of supplies){
  ensure(!s.status&&!s.approval&&!s.lines?.length&&validQty(s.quantity)&&s.quantity>0&&cs.has(key(s.client))&&us.has(key(s.user))&&date(s.supplyDate)&&date(s.createdAt)&&typeof s.goodsSupplied==='string'&&s.goodsSupplied.trim(),'Unexpected historical supply shape.');
  ensure(s.takenFrom==null||cs.has(key(s.takenFrom)),'Unknown historical owner.');
  const explicit=s.storeItem?byItem.get(key(s.storeItem)):null;
  ensure(!s.storeItem||explicit,'Missing referenced catalog item.');
  const matches=norm(s.serialNumber)?items.filter(i=>norm(i.serialNumber)===norm(s.serialNumber)):[];
  ensure(!explicit||!matches.length||key(matches[0]._id)===key(explicit.item._id),'Conflicting historical serial and item link.');
  const sourceKind=s.takenFrom===null?'general_stock':s.takenFrom!==undefined?(key(s.takenFrom)===key(s.client)?'own_allocation':'other_client'):'legacy_unknown';
  const mark={mode:HISTORY_MODE,migratedAt:at,sourceKind,reason:'Pre-approval history; original stock movement not available. Do not replay or reverse automatically.'};
  const change={_id:s._id,set:{status:'posted',supplyDateKey:new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Lagos',year:'numeric',month:'2-digit',day:'2-digit'}).format(s.supplyDate),legacyCutover:mark}};
  supplyById.set(key(s._id),{s,change,explicit});result.supplies.push(change);
 }
 const l=ledger[0],related=supplyById.get(key(l.relatedSupply));
 ensure(l.type==='borrowed_out'&&l.qtyChange===-2&&!l.obligation&&related&&related.explicit&&date(l.createdAt)&&us.has(key(l.createdBy)),'Borrow event cannot be linked safely.');
 const {s,change,explicit:{item,allocation}}=related;
 ensure(s.quantity===2&&s.takenFrom&&key(s.takenFrom)===key(l.client)&&key(allocation.ownerId)===key(l.client)&&key(s.client)!==key(l.client),'Borrow owner, recipient or quantity mismatch.');
 ensure(!norm(l.partNumber)||norm(l.partNumber)===norm(item.partNumber),'Debt part number conflicts with catalog.');
 ensure(!norm(l.serialNumber)||norm(l.serialNumber)===norm(item.serialNumber),'Debt serial conflicts with catalog.');
 const counter=counters.find(c=>c._id==='obligation');ensure(!counter||validQty(counter.seq),'Invalid obligation counter.');
 const seq=(counter?.seq??0)+1,obId=newId();
 result.obligations.push({_id:obId,refNo:`OB-${String(seq).padStart(4,'0')}`,sourceClient:l.client,borrowerClient:s.client,sourceItem:item._id,sourceAllocation:allocation._id,serialNumber:norm(item.serialNumber),itemType:'part',partNumber:item.partNumber,goodsSupplied:l.goodsSupplied??s.goodsSupplied,quantity:2,outstanding:2,status:'open',originalBorrowAt:l.createdAt,originSupply:s._id,originLine:s._id,legacy:true,createdAt:at,updatedAt:at});
 result.counters.push({_id:'obligation',seq});change.set.legacyCutover.obligation=obId;
 result.ledger.push({_id:l._id,set:{serialNumber:norm(item.serialNumber),sourceAllocation:allocation._id,obligation:obId,relatedLine:s._id,legacyCutover:{mode:HISTORY_MODE,migratedAt:at}}});
 result.summary={items:items.length,availableUnits:total,implicitGeneralOwners:missingOwners,allocations:result.allocations.length,openingMovements:result.movements.length,historicalSupplies:supplies.length,unknownSources:result.supplies.filter(x=>x.set.legacyCutover.sourceKind==='legacy_unknown').length,openObligations:1,outstandingUnits:2,classificationReview:items.length};
 return result;
}

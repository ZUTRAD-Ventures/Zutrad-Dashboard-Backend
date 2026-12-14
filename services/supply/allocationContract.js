// Shared, dependency-free checks for Supply allocation writers.
import {canonicalReceipt} from '../../utils/receiptIdentity.js';
import { fail, approverProblem } from '../../utils/supplyRules.js';
import { itemTypeOf, ITEM_TYPES } from '../../models/itemTypes.js';
import { SUPPLY_MOVEMENT_TYPES, movementProblems } from '../../utils/movementContract.js';
export const sameId = (a,b) => String(a ?? '') === String(b ?? '');
export function requireStockTransaction(ctx) {
  if (!ctx.session?.inTransaction?.() || ctx.undo) throw fail(503,'TRANSACTION_REQUIRED','Supply posting requires an active MongoDB transaction.');
}
export function assertAllocationIdentity(allocation,item,expectedItem) {
  if (!allocation || !item || !sameId(allocation.item,item._id) || (expectedItem && !sameId(expectedItem,item._id))) throw fail(409,'ALLOCATION_MISMATCH','The source allocation or item no longer matches.');
  if (item.isActive === false || item.supersededBy) throw fail(409,'ITEM_INACTIVE','Archived or superseded stock cannot be used.');
  const type=itemTypeOf(item.itemType);
  if (!Object.hasOwn(ITEM_TYPES,type)) throw fail(409,'INVALID_ITEM_TYPE','Unknown catalog item type.');
  if (type==='part' && (!['Main','Spare'].includes(item.classification) || item.classificationStatus!=='confirmed')) throw fail(409,'PART_QUARANTINED','Part classification must be confirmed before stock operations.');
  if (!Number.isSafeInteger(allocation.quantity) || allocation.quantity<0 || !Number.isSafeInteger(allocation.assignedQuantity) || allocation.assignedQuantity<0) throw fail(409,'INVALID_ALLOCATION_BALANCE','Allocation balance requires reconciliation.');
  if (allocation.ownerType==='general' ? allocation.ownerId != null || allocation.ownerKey!=='general' : allocation.ownerType!=='client' || !allocation.ownerId || allocation.ownerKey!==`client:${allocation.ownerId}`) throw fail(409,'ALLOCATION_OWNER_MISMATCH','Allocation ownership is inconsistent.');
}
export function balanceFilter(id,field,delta) {
  if (!Number.isSafeInteger(delta) || delta===0) throw fail(422,'INVALID_QUANTITY','Movement must be a nonzero whole number.');
  return {_id:id,[field]:{$gte:delta<0?-delta:0,$lte:delta>0?Number.MAX_SAFE_INTEGER-delta:Number.MAX_SAFE_INTEGER}};
}
export function assertMachineIdentity(assignment,allocation,item,client,machine) {
  if (!assignment || !client || !machine || client.isActive===false || allocation.ownerType!=='client' || !sameId(allocation.ownerId,client._id) || !sameId(assignment.client,client._id) || !sameId(assignment.allocation,allocation._id) || !sameId(assignment.item,item._id) || !sameId(assignment.machineId,machine._id) || itemTypeOf(item.itemType)!=='part' || String(machine.machine??'').toLowerCase()!==String(item.machine??'').toLowerCase()) throw fail(409,'MACHINE_CHANGED','Machine assignment, allocation or owner no longer matches.');
  if (!Number.isSafeInteger(assignment.quantity) || assignment.quantity<0 || !Number.isSafeInteger(allocation.assignedQuantity) || allocation.assignedQuantity<assignment.quantity) throw fail(409,'ASSIGNMENT_BALANCE_MISMATCH','Machine stock exceeds its allocation assigned balance.');
}
export async function changeAvailableBalance(ctx,{allocation,delta,updateAllocation}) {
  requireStockTransaction(ctx);
  const updated=await updateAllocation(balanceFilter(allocation._id,'quantity',delta),delta);
  if(!updated) throw fail(409,'INSUFFICIENT_STOCK','Available stock is insufficient or changed.',{available:allocation.quantity});
  return updated.quantity;
}
export function approvedMovement(ctx,{allocation,item,assignment,machine,delta,kind,approval,supply,line,obligation,effectiveDate='',balance,seq,pairId,sourceAllocation,destinationAllocation,receiptReference,reversesMovement}) {
  const problem=approverProblem({requestedBy:ctx.initiatedBy,actorId:ctx.actor?.id,actorRole:ctx.actor?.role});
  if(problem) throw problem;
  const doc={item:item._id,allocation:allocation._id,ownerType:allocation.ownerType,ownerId:allocation.ownerId??null,movementType:SUPPLY_MOVEMENT_TYPES[kind],balanceScope:assignment?'assigned':'available',quantityChange:delta,balanceBefore:balance-delta,balanceAfter:balance,seq,kind,storeItem:item._id,serialNumber:item.serialNumber,delta,postedAt:ctx.postedAt,effectiveDate,approval,initiatedBy:ctx.initiatedBy,approvedBy:ctx.actor.id,supply:supply??null,relatedSupply:supply??null,supplyLine:line??null,obligation:obligation??null,...(assignment?{assignment:assignment._id,machineAssignment:assignment._id,machine:{machineId:machine._id,serial:machine.serialNumber,client:assignment.client}}:{}),...(pairId?{pairId}:{}),...(sourceAllocation?{sourceAllocation}:{}),...(destinationAllocation?{destinationAllocation}:{}),...(receiptReference?{supplyReceiptReference:receiptReference,receiptReference:canonicalReceipt(receiptReference)}:{}),...(reversesMovement?{reversesMovement}:{})};
  const errors=movementProblems(doc);
  if(!doc.movementType || Object.keys(errors).length) throw fail(409,'INVALID_MOVEMENT','Invalid approved movement contract.',{errors});
  return doc;
}
// A repository-backed primitive, tested independently of Mongoose. Both writes
// participate in the caller transaction; any failure must abort that transaction.
export async function changeAssignedBalance(ctx,{assignment,allocation,delta,updateAssignment,updateAllocation}) {
  requireStockTransaction(ctx);
  const updated=await updateAssignment(balanceFilter(assignment._id,'quantity',delta),delta);
  if(!updated) throw fail(409,'INSUFFICIENT_MACHINE_STOCK','Assigned stock is insufficient or changed.');
  const total=await updateAllocation(balanceFilter(allocation._id,'assignedQuantity',delta),delta);
  if(!total || total.assignedQuantity<updated.quantity) throw fail(409,'ASSIGNMENT_BALANCE_MISMATCH','Allocation assigned balance is inconsistent.');
  return updated.quantity;
}

import PartAssignment from '../../models/PartAssignment.js';
import StockAllocation from '../../models/StockAllocation.js';
import Client from '../../models/Client.js';
import User from '../../models/User.js';
import { inSession, so, loadAllocationSource } from './context.js';
import { fail } from '../../utils/supplyRules.js';
import { isObjectIdString } from '../../utils/normalize.js';
import {isMachineActive} from "../../utils/assignmentRules.js";
import { ELIGIBLE } from '../../utils/notify.js';
import { requireStockTransaction, assertMachineIdentity, changeAssignedBalance, sameId } from './allocationContract.js';
export const loadMachineSource = async (ctx,id,{ownerRequired=false,allocationId=null,itemId=null}={}) => {
  if(!isObjectIdString(String(id??''))) throw fail(422,'MACHINE_PART_REQUIRED','Choose an assigned machine part.');
  const assignment=await inSession(PartAssignment.findById(id),ctx);
  if(!assignment) throw fail(409,'MACHINE_PART_MISSING','The machine part assignment no longer exists.');
  if(allocationId&&!sameId(allocationId,assignment.allocation)) throw fail(409,'ALLOCATION_MISMATCH','Machine allocation changed.');
  const {allocation,item}=await loadAllocationSource(ctx,assignment.allocation,itemId??assignment.item);
  const client=await inSession(Client.findById(assignment.client),ctx);
  const machine=client?.machines?.id(assignment.machineId);
  assertMachineIdentity(assignment,allocation,item,client,machine);
  if(ownerRequired&&!isMachineActive(machine,client))throw fail(409,"MACHINE_INACTIVE","Inactive machines cannot be borrowing sources.");
  if(ownerRequired && !await inSession(User.exists({_id:assignment.ownerUser,...ELIGIBLE}),ctx)) throw fail(409,'MACHINE_OWNER_REQUIRED','Configure an active, approved notification contact for this machine before borrowing.');
  return {assignment,allocation,client,machine,item};
};
export const requireMachineTransaction=requireStockTransaction;
export const moveMachineQuantity=async(ctx,id,delta,{allocationId,itemId}={})=>{
  requireStockTransaction(ctx);
  const source=await loadMachineSource(ctx,id,{allocationId,itemId});
  const {assignment,allocation}=source;
  const balance=await changeAssignedBalance(ctx,{assignment,allocation,delta,
    updateAssignment:(filter,n)=>PartAssignment.findOneAndUpdate({...filter,allocation:allocation._id,item:source.item._id},{$inc:{quantity:n},$set:{updatedBy:ctx.actor.id}},{new:true,...so(ctx)}),
    updateAllocation:(filter,n)=>StockAllocation.findOneAndUpdate(filter,{$inc:{assignedQuantity:n}},{new:true,...so(ctx)}),
  });
  return {...source,balance};
};

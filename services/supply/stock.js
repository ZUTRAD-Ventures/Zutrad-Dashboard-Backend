import { moveMachineQuantity } from './machine.js';
import StockAllocation from '../../models/StockAllocation.js';
import StockMovement from '../../models/StockMovement.js';
import Counter from '../../models/Counter.js';
import { fail, approverProblem } from '../../utils/supplyRules.js';
import { insertOne, so, loadAllocationSource } from './context.js';
import { requireStockTransaction, changeAvailableBalance, approvedMovement } from './allocationContract.js';
// Sequence gaps after rollback are allowed; reserve outside the stock transaction.
const nextSeq=async()=> (await Counter.findOneAndUpdate({_id:'stockmovement'},{$inc:{seq:1}},{new:true,upsert:true})).seq;
export const moveStock=async(ctx,{allocationId,itemId,machineAssignment=null,delta,kind,approval,supply=null,line=null,obligation=null,effectiveDate='',pairId,sourceAllocation,destinationAllocation,receiptReference,reversesMovement})=>{
  requireStockTransaction(ctx);
  const problem=approverProblem({requestedBy:ctx.initiatedBy,actorId:ctx.actor?.id,actorRole:ctx.actor?.role});
  if(problem) throw problem;
  if(!allocationId||!itemId) throw fail(422,'ALLOCATION_REQUIRED','Both allocation and catalog identity are required.');
  await ctx.step('stock');
  let source,balance;
  if(machineAssignment){
    source=await moveMachineQuantity(ctx,machineAssignment,delta,{allocationId,itemId});
    balance=source.balance;
  } else {
    source=await loadAllocationSource(ctx,allocationId,itemId);
    balance=await changeAvailableBalance(ctx,{allocation:source.allocation,delta,
      updateAllocation:(filter,n)=>StockAllocation.findOneAndUpdate({...filter,item:source.item._id},{$inc:{quantity:n}},{new:true,...so(ctx)})});
  }
  return insertOne(StockMovement,approvedMovement(ctx,{...source,delta,kind,approval,supply,line,obligation,effectiveDate,balance,seq:await nextSeq(),pairId,sourceAllocation,destinationAllocation,receiptReference,reversesMovement}),ctx);
};

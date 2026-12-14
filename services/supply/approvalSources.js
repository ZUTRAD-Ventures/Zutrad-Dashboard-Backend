import Supply from '../../models/Supply.js';
import Obligation from '../../models/Obligation.js';
import SupplyLedger from '../../models/SupplyLedger.js';
import { inSession } from './context.js';
// Capture the source identity at each decision so later edits or deletion of a
// rejected supply cannot remove its approval history from the ledger.
export async function approvalSources(ctx, approval) {
  const {kind,subject,payload}=approval;
  const fromLine=(s,l)=>({client:l.takenFrom??l.sourceOwner??s.client,borrowerClient:s.client,sourceAllocation:l.storeAllocation,machineAssignment:l.machineAssignment,sourceMachineSerial:l.sourceMachineSerial,serialNumber:l.serialNumber,stockCode:l.stockCode,partNumber:l.partNumber,goodsSupplied:l.goodsSupplied,supply:s._id,line:l._id,obligation:l.obligation});
  const fromOb=o=>({client:o.sourceClient,borrowerClient:o.borrowerClient,sourceAllocation:o.sourceAllocation,machineAssignment:o.machineAssignment,sourceMachineSerial:o.sourceMachineSerial,serialNumber:o.serialNumber,stockCode:o.stockCode,partNumber:o.partNumber,goodsSupplied:o.goodsSupplied,supply:o.originSupply,line:o.originLine,obligation:o._id});
  if(kind==='supply'||kind==='supply_reversal'||kind==='bulk_reversal'){
    const selections=kind==='bulk_reversal'?payload.items:[{supplyId:subject,lineIds:kind==='supply_reversal'?payload.lineIds:null}];
    const ids=selections.map(s=>s.supplyId);
    const rows=await inSession(Supply.find({_id:{$in:ids}}).lean(),ctx);
    const byId=new Map(rows.map(s=>[String(s._id),s]));
    return selections.flatMap(i=>{const s=byId.get(String(i.supplyId));return s?(s.lines??[]).filter(l=>!i.lineIds||i.lineIds.map(String).includes(String(l._id))).map(l=>fromLine(s,l)):[];});
  }
  let id=subject;
  if(kind==='settlement_reversal') id=(await inSession(SupplyLedger.findById(subject).lean(),ctx))?.obligation;
  const ob=id?await inSession(Obligation.findById(id).lean(),ctx):null;
  return ob?[fromOb(ob)]:[];
}

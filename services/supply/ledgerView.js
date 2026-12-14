import mongoose from 'mongoose';
import SupplyApproval from "../../models/SupplyApproval.js";
import SupplyLedger from '../../models/SupplyLedger.js';
import AuditLog from '../../models/AuditLog.js';
import Obligation from '../../models/Obligation.js';
import StoreItem from '../../models/StoreItem.js';
import { fail } from '../../utils/supplyRules.js';
import { isObjectIdString, exactCI } from '../../utils/normalize.js';
const types=['borrowed_out','settled','reversed','settlement_reversed','write_off'];
const date=(v,end=false)=>{if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v)))throw fail(422,'INVALID_DATE','Use YYYY-MM-DD.');return new Date(Date.parse(`${v}T00:00:00+01:00`)+(end?86400000:0));};
const oid=(v)=>{if(!isObjectIdString(v))throw fail(422,'INVALID_ID','Invalid filter ID.');return new mongoose.Types.ObjectId(v);};
export async function ledgerView(q,actor) {
  if(actor?.role!=='superadmin'&&!(actor?.role==='administrator'&&actor.permissions?.some(p=>p==='supply'||p==='store')))throw fail(403,'LEDGER_FORBIDDEN','Authorized Store or Supply administrator required.');
  const match={}, sources={};
  if(q.client){match.client=oid(q.client);sources.client=match.client;}
  if(q.machineAssignment){match.machineAssignment=oid(q.machineAssignment);sources.machineAssignment=match.machineAssignment;}
  if(q.machine){match.sourceMachineSerial=exactCI(String(q.machine).slice(0,200));sources.sourceMachineSerial=match.sourceMachineSerial;}
  if(q.part){
    const code=String(q.part).trim().slice(0,200), re=exactCI(code);
    const storeIds=await StoreItem.find({$or:[{stockCode:re},{serialNumber:re},{partNumber:re}]}).distinct('_id');
    const obs=await Obligation.find({$or:[{stockCode:re},{serialNumber:re},{partNumber:re},{sourceItem:{$in:storeIds}}]}).distinct('_id');
    match.$or=[{serialNumber:re},{obligation:{$in:obs}}];sources.$or=[{serialNumber:re},{stockCode:re},{partNumber:re},{obligation:{$in:obs}}];
  }
  const times={};if(q.from)times.$gte=date(q.from);if(q.to)times.$lt=date(q.to,true);
  if(times.$gte&&times.$lt&&times.$gte>=times.$lt)throw fail(422,'INVALID_DATE_RANGE','Invalid date range.');
  if(Object.keys(times).length)match.createdAt=times;
  const type=q.type??'all';
  if(!['all','approval',...types].includes(type))throw fail(422,'INVALID_TYPE','Unknown ledger event type.');
  if(types.includes(type))match.type=type;
  const page=Number(q.page??1),limit=Number(q.limit??100);
  if(!Number.isSafeInteger(page)||page<1||page>10000||!Number.isSafeInteger(limit)||limit<1||limit>200)throw fail(422,'INVALID_PAGE','Invalid page or limit.');
  const auditFilter={entity:'supply',action:/^supply\.(supply|supply_reversal|repayment|settlement_reversal|write_off|bulk_reversal)\.(request|approve|reject|withdraw|expire|item)$/};
  if(actor.role!=='superadmin'){
    const visible=await SupplyApproval.find({$or:[{status:'approved'},{requestedBy:actor.id}]}).distinct('_id');
    auditFilter['details.approval']={$in:visible};
  }
  if(Object.keys(sources).length)auditFilter['details.ledgerSources']={$elemMatch:sources};
  if(Object.keys(times).length)auditFilter.createdAt=times;
  const offset=(page-1)*limit;
  const [movements,approvals]=await Promise.all([
    type==='approval'?[]:SupplyLedger.find(match).sort({createdAt:-1,_id:-1}).skip(offset).limit(limit+1).populate('createdBy','firstName surname').populate('client','companyName').populate('approval','refNo status kind requestedBy decidedBy decidedAt decisionNote reason').populate('obligation','stockCode partNumber borrowerClient').lean(),
    !['all','approval'].includes(type)?[]:AuditLog.find(auditFilter).sort({createdAt:-1,_id:-1}).skip(offset).limit(limit+1).populate('actor','firstName surname').lean()
  ]);
  return {movements:movements.slice(0,limit),approvals:approvals.slice(0,limit),hasMore:movements.length>limit||approvals.length>limit,page};
}

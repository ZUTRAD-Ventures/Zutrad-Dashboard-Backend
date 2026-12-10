import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import Supply from '../../models/Supply.js';
import SupplyApproval from '../../models/SupplyApproval.js';
import SupplyImportBatch from '../../models/SupplyImportBatch.js';
import StoreItem from '../../models/StoreItem.js';
import MachineAssignment from '../../models/MachineAssignment.js';
import {findClient} from './context.js';
import {supplyHandler} from './handlers/supply.js';
import {enforceLimits,inspectAttachment} from './attachments.js';
import {submitRequest,withdrawRequest} from './index.js';
import {notifyApprovers} from './notify.js';
import {fail,REQUEST_KINDS} from '../../utils/supplyRules.js';
import {exactCI} from '../../utils/normalize.js';
const reader=fileURLToPath(new URL('../../scripts/supply-import-reader.py',import.meta.url));
const exec=promisify(execFile);
const run=async(...args)=>{try{return JSON.parse((await exec(process.env.PYTHON_BIN||'python3',[reader,...args],{timeout:30000,maxBuffer:8*1024*1024})).stdout);}catch(e){throw fail(422,'IMPORT_FILE',String(e.stderr||e.message).slice(0,500));}};
const lower=s=>String(s??'').trim().toLowerCase();
const fileNames=r=>String(r['attachment file names']??'').split(';').map(x=>x.trim()).filter(Boolean);
export const signature=lines=>lines.map(l=>`${l.storeItem}|${l.machineAssignment??''}|${l.quantity}`).sort().join(';');
const error=(entry,row,field,reason)=>({entry,row,field,reason});
export async function validateImport(sheet,attachments,temp,actor){
  const rows=await run('read',sheet.path,sheet.originalname);if(!rows.length)throw fail(422,'EMPTY_IMPORT','No data rows.');
  const zip=attachments.filter(f=>/\.zip$/i.test(f.originalname));if(zip.length&&(zip.length!==1||attachments.length!==1))throw fail(422,'ZIP_MIXED','Select individual files or one ZIP, not both.');
  const files=zip.length?await run('unpack',zip[0].path,temp):attachments;
  const fileMap=new Map(),fileErrors=[],badNames=new Set(),referenced=new Set(rows.flatMap(r=>fileNames(r).map(lower)));
  for(const f of files){const name=lower(f.originalname);if(fileMap.has(name)){badNames.add(name);fileErrors.push(error('',null,f.originalname,'Duplicate attachment name.'));continue;}fileMap.set(name,f);if(!referenced.has(name)){badNames.add(name);fileErrors.push(error('',null,f.originalname,'Unreferenced attachment.'));continue;}try{await inspectAttachment(f);}catch(e){badNames.add(name);fileErrors.push(error('',null,f.originalname,e.message));}}
  const groups=new Map();for(const r of rows){const k=r['entry key']||`(missing key row ${r.row})`;if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
  const entries=[];
  for(const [key,rs] of groups){const first=rs[0],errors=[],lines=[];let recipient;
    try{recipient=await findClient(first.recipient,{});}catch{};
    for(const r of rs){const add=(f,m)=>errors.push(error(key,r.row,f,m));if(!r['entry key'])add('Entry Key','Required.');if(!recipient)add('Recipient','Unknown recipient.');if(lower(r.recipient)!==lower(first.recipient))add('Recipient','Recipient differs within Entry Key.');if(r['supply date']!==first['supply date'])add('Supply Date','Date differs within Entry Key.');
      const source=lower(r.source).replace(/ /g,'_'),type=lower(r['item type']);if(!['part','consumable'].includes(type))add('Item Type','Choose part or consumable.');if(!['general_stock','own_allocation','other_client','machine'].includes(source))add('Source','Choose general_stock, own_allocation, other_client or machine.');
      let line={itemType:type,sourceKind:source,quantity:r.quantity,transferNote:r.justification,impactAssessment:r['impact assessment']};
      if(source==='machine'){line.machineAssignmentId=r['taken from'];const code=r['serial or stock code'];if(!/^[a-f0-9]{24}$/i.test(line.machineAssignmentId??''))add('Taken From','Valid machine assignment ID required.');else{const assignment=await MachineAssignment.findById(line.machineAssignmentId).populate('storeItem').lean();const item=assignment?.storeItem;if(!item)add('Taken From','Unknown machine assignment.');else if(!code||![item.serialNumber,item.refNo].some(v=>v&&lower(v)===lower(code)))add('Serial or Stock Code','Item does not match the machine assignment.');else line.storeItemId=String(item._id);}}else{const code=r['serial or stock code'];if(!code)add('Serial or Stock Code','Required.');else{const found=await StoreItem.find({$or:[{serialNumber:exactCI(code)},{refNo:exactCI(code)}]}).limit(2).lean();if(found.length!==1)add('Serial or Stock Code','Unknown or ambiguous item.');else line.storeItemId=String(found[0]._id);}if(source==='other_client'){const owner=await findClient(r['taken from'],{});if(!owner)add('Taken From','Unknown source client.');else line.takenFromClientId=String(owner._id);}}
      for(const name of fileNames(r)){if(!fileMap.has(lower(name)))add('Attachment File Names',`Missing file: ${name}`);else if(badNames.has(lower(name)))add('Attachment File Names',`Invalid file: ${name}`);}
      lines.push(line);
    }
    const selected=[...new Set(rs.flatMap(r=>fileNames(r).map(lower)))].map(n=>fileMap.get(n)).filter(Boolean);
    try{enforceLimits(selected);}catch(e){errors.push(error(key,first.row,'Attachment File Names',e.message));}
    const input={clientId:recipient?String(recipient._id):first.recipient,supplyDate:first['supply date'],backdateReason:first['backdate reason'],lines,imported:true};let warning=false;
    if(!errors.length){try{const plan=await supplyHandler.submit({actor,preview:true},input,selected);const candidates=await Supply.find({client:recipient._id,supplyDateKey:plan.date.key,status:'posted'}).select('lines').lean();warning=candidates.some(e=>signature(e.lines)===signature(plan.lines));}catch(e){const lineErrors=e.body?.lineErrors;if(lineErrors?.length)for(const le of lineErrors)errors.push(error(key,rs[le.line]?.row??first.row,'Line',le.message));else errors.push(error(key,first.row,'Entry',e.message));}}
    entries.push({key,rows:rs.map(r=>r.row),input,files:selected,errors,warning});
  }
  return {entries,fileErrors};
}
export const publicPreview=p=>({fileErrors:p.fileErrors,entries:p.entries.map(e=>({key:e.key,rows:e.rows,errors:e.errors,warning:e.warning,attachments:e.files.map(f=>f.originalname)})),errors:[...p.fileErrors,...p.entries.flatMap(e=>e.errors)]});
export async function batchReport(batch){const entries=await Promise.all(batch.entries.map(async e=>{if(!e.approvalId)return e;const a=await SupplyApproval.findById(e.approvalId).lean();return {...e,status:({pending:'Awaiting approval',approved:'Posted',rejected:'Rejected',withdrawn:'Cancelled'})[a?.status]??e.status,entryId:a?.status==='approved'?a.subject:null,attachments:a?.status==='approved'?(e.attachments==='Staged'?'Attached':e.attachments):['withdrawn','rejected'].includes(a?.status)?'Not finalized / inaccessible':e.attachments,reason:a?.decisionNote||e.reason};}));const counts={};for(const e of entries){const k=e.status;counts[k]??={entries:0,lines:0};counts[k].entries++;counts[k].lines+=e.rows.length;}return {batchId:batch.batchId,status:batch.status,entries,counts,errors:batch.errors};}
export async function confirmImport(p,batchId,actor,ack,uploadDir){
  if(typeof batchId!=='string'||!/^[a-zA-Z0-9_-]{8,80}$/.test(batchId))throw fail(422,'BATCH_ID','A valid batch ID is required.');
  let batch=await SupplyImportBatch.findOne({actor:actor.id,batchId});if(batch)return batchReport(batch);
  if(p.entries.some(e=>e.warning&&!e.errors.length)&&ack!==true)throw fail(409,'DUPLICATE_WARNING','Acknowledge near-duplicate warnings before confirming.');
  if(p.fileErrors.length)throw fail(422,'ATTACHMENT_ERRORS','Resolve attachment file errors before confirming.');
  try{batch=await SupplyImportBatch.create({actor:actor.id,batchId,entries:p.entries.map(e=>({key:e.key,rows:e.rows,status:'Skipped',attachments:'None',reason:'Not yet processed'})),errors:p.entries.flatMap(e=>e.errors)});}catch(e){if(e.code===11000)return batchReport(await SupplyImportBatch.findOne({actor:actor.id,batchId}));throw e;}
  for(const [index,e] of p.entries.entries()){let result={key:e.key,rows:e.rows,status:'Failed',attachments:'failed'},copied=[];
    if(e.errors.length){result.reason=e.errors.map(x=>x.reason).join('; ');}else{try{for(const f of e.files){const filename=randomUUID()+path.extname(f.originalname).toLowerCase();const dest=path.join(uploadDir,filename);await fs.copyFile(f.path,dest);copied.push({...f,filename,path:dest});}const idem='import:'+createHash('sha256').update(`${batchId}\0${e.key}`).digest('hex');const {approval,replayed}=await submitRequest(REQUEST_KINDS.SUPPLY,{...e.input,idempotencyKey:idem,importBatch:batchId},actor,copied);if(replayed)await Promise.all(copied.map(f=>fs.unlink(f.path).catch(()=>{})));copied=[];result={...result,status:'Awaiting approval',approvalId:approval._id,entryId:approval.subject,attachments:e.files.length?'Staged':'None'};if(!replayed)try{await notifyApprovers(approval);}catch(err){console.error('Import approval notification failed',err.message);}}catch(err){await Promise.all(copied.map(f=>fs.unlink(f.path).catch(()=>{})));result.reason=err.message;batch.errors.push(error(e.key,e.rows[0],'Entry',err.message));}}
    batch.entries[index]=result;batch.markModified("entries");await batch.save();
  }
  batch.status='complete';await batch.save();return batchReport(batch);
}
export async function cancelImport(batch,actor){if(batch.status!=="complete")throw fail(409,"IMPORT_PROCESSING","Batch is still processing; refresh the report.");for(const e of batch.entries){if(!e.approvalId)continue;const a=await SupplyApproval.findById(e.approvalId);if(a?.status==='pending')try{await withdrawRequest(a._id,'Import cancelled',actor);}catch(err){if(err.body?.code!=='ALREADY_DECIDED')throw err;}}return batchReport(batch);}

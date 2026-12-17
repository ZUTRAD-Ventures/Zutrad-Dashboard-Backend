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
import PartAssignment from '../../models/PartAssignment.js';
import StockAllocation from '../../models/StockAllocation.js';
import {findClient} from './context.js';
import {prefetchImportLookups} from './importLookups.js';
import {createDuplicateProbe} from './duplicateWarnings.js';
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
export const signature=lines=>lines.map(l=>`${l.storeAllocation}|${l.machineAssignment??''}|${l.quantity}`).sort().join(';');
const error=(entry,row,field,reason)=>({entry,row,field,reason});
export async function validateImport(sheet,attachments,temp,actor){
  const rows=await run('read',sheet.path,sheet.originalname);if(!rows.length)throw fail(422,'EMPTY_IMPORT','No data rows.');
  const zip=attachments.filter(f=>/\.zip$/i.test(f.originalname));if(zip.length&&(zip.length!==1||attachments.length!==1))throw fail(422,'ZIP_MIXED','Select individual files or one ZIP, not both.');
  const files=zip.length?await run('unpack',zip[0].path,temp):attachments;
  const fileMap=new Map(),fileErrors=[],badNames=new Set(),referenced=new Set(rows.flatMap(r=>fileNames(r).map(lower)));
  for(const f of files){const name=lower(f.originalname);if(fileMap.has(name)){badNames.add(name);fileErrors.push(error('',null,f.originalname,'Duplicate attachment name.'));continue;}fileMap.set(name,f);if(!referenced.has(name)){badNames.add(name);fileErrors.push(error('',null,f.originalname,'Unreferenced attachment.'));continue;}try{await inspectAttachment(f);}catch(e){badNames.add(name);fileErrors.push(error('',null,f.originalname,e.message));}}
  const groups=new Map();for(const r of rows){const k=r['entry key']||`(missing key row ${r.row})`;if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
  const entries=[];
  const dupProbe=createDuplicateProbe(signature);
  const L=await prefetchImportLookups(rows); // NFSR-SUP-018: batched lookups instead of per-row queries
  for(const [key,rs] of groups){const first=rs[0],errors=[],lines=[];let recipient;
    try{recipient=L.client(first.recipient);}catch{};
    for(const r of rs){const add=(f,m)=>errors.push(error(key,r.row,f,m));if(!r['entry key'])add('Entry Key','Required.');if(!recipient)add('Recipient','Unknown recipient.');if(lower(r.recipient)!==lower(first.recipient))add('Recipient','Recipient differs within Entry Key.');if(r['supply date']!==first['supply date'])add('Supply Date','Date differs within Entry Key.');
      const source=lower(r.source).replace(/ /g,'_'),type=lower(r['item type']);if(!['part','consumable'].includes(type))add('Item Type','Choose part or consumable.');if(!['general_stock','own_allocation','other_client','machine'].includes(source))add('Source','Choose general_stock, own_allocation, other_client or machine.');
      let line={itemType:type,sourceKind:source,quantity:r.quantity,transferNote:r.justification,impactAssessment:r['impact assessment']};
      const code=r['serial or stock code'];
      if(source==='machine'){
        line.machineAssignmentId=r['taken from'];
        if(!/^[a-f0-9]{24}$/i.test(line.machineAssignmentId??''))add('Taken From','Valid machine assignment ID required.');
        else {const assignment=L.assignment(line.machineAssignmentId);const item=assignment?.item;if(!item)add('Taken From','Unknown machine assignment.');else if(!code||![item.serialNumber,item.stockCode].some(v=>v&&lower(v)===lower(code)))add('Serial or Stock Code','Item does not match machine assignment.');else {line.storeItemId=String(item._id);line.storeAllocationId=String(assignment.allocation);}}
      }else{
        let owner=null;
        if(source==='own_allocation')owner=recipient;
        if(source==='other_client'){owner=L.client(r['taken from']);if(!owner)add('Taken From','Unknown source client.');else line.takenFromClientId=String(owner._id);}
        if(!code)add('Serial or Stock Code','Required.');
        else {const found=L.items(code);if(found.length!==1)add('Serial or Stock Code','Unknown or ambiguous item.');else {line.storeItemId=String(found[0]._id);if(source==='general_stock'||owner){const a=L.allocations(found[0]._id,owner?'client':'general',owner?._id??null);if(a.length!==1)add('Taken From','No unique allocation for this item and owner.');else line.storeAllocationId=String(a[0]._id);}}}
      }
      for(const name of fileNames(r)){if(!fileMap.has(lower(name)))add('Attachment File Names',`Missing file: ${name}`);else if(badNames.has(lower(name)))add('Attachment File Names',`Invalid file: ${name}`);}
      lines.push(line);
    }
    const selected=[...new Set(rs.flatMap(r=>fileNames(r).map(lower)))].map(n=>fileMap.get(n)).filter(Boolean);
    try{enforceLimits(selected);}catch(e){errors.push(error(key,first.row,'Attachment File Names',e.message));}
    const input={clientId:recipient?String(recipient._id):first.recipient,supplyDate:first['supply date'],backdateReason:first['backdate reason'],lines,imported:true};const entryRef={key,rows:rs.map(r=>r.row),input,files:selected,errors,warning:false};
    if(!errors.length){try{const plan=await supplyHandler.submit({actor,preview:true},input,selected);dupProbe.add(entryRef,recipient._id,plan.date.key,plan.lines);}catch(e){const lineErrors=e.body?.lineErrors;if(lineErrors?.length)for(const le of lineErrors)errors.push(error(key,rs[le.line]?.row??first.row,'Line',le.message));else errors.push(error(key,first.row,'Entry',e.message));}}
    entries.push(entryRef);
  }
  await dupProbe.resolve(); // NFSR-SUP-018: one batched duplicate check instead of one query per entry
  return {entries,fileErrors};
}
export const publicPreview=p=>({fileErrors:p.fileErrors,entries:p.entries.map(e=>({key:e.key,rows:e.rows,errors:e.errors,warning:e.warning,attachments:e.files.map(f=>f.originalname)})),errors:[...p.fileErrors,...p.entries.flatMap(e=>e.errors)]});
// Import progress is durable; no worker may create entries after cancellation.
const leaseMs=120000;
const idemKey=(batchId,key)=>'import:'+createHash('sha256').update(`${batchId}\0${key}`).digest('hex');
const pendingResult=e=>({key:e.key,rows:e.rows,status:'Unprocessed',attachments:'None',reason:'Not yet processed'});
const liveStatus=batch=>batch.status==='processing'&&(!batch.leaseUntil||+new Date(batch.leaseUntil)<=Date.now())?'interrupted':batch.status;
export async function batchReport(batch){
 const entries=await Promise.all(batch.entries.map(async e=>{
  if(!e.approvalId)return e;
  const a=await SupplyApproval.findById(e.approvalId).lean();
  return {...e,status:({pending:'Awaiting approval',approved:'Posted',rejected:'Rejected',withdrawn:'Cancelled',expired:'Expired'})[a?.status]??e.status,entryId:a?.status==='approved'?a.subject:null,attachments:a?.status==='approved'?(e.attachments==='Staged'?'Attached':e.attachments):['withdrawn','rejected','expired'].includes(a?.status)?'Not finalized / inaccessible':e.attachments,reason:a?.decisionNote||e.reason};
 }));
 const counts={};for(const e of entries){const k=e.status;counts[k]??={entries:0,lines:0};counts[k].entries++;counts[k].lines+=e.rows.length;}
 return {batchId:batch.batchId,status:liveStatus(batch),entries,counts,errors:batch.errors};
}
export async function confirmImport(p,batchId,actor,ack,uploadDir,digest){
 if(typeof batchId!=='string'||!/^[a-zA-Z0-9_-]{8,80}$/.test(batchId))throw fail(422,'BATCH_ID','A valid batch ID is required.');
 if(p.entries.some(e=>e.warning&&!e.errors.length)&&ack!==true)throw fail(409,'DUPLICATE_WARNING','Acknowledge near-duplicate warnings before confirming.');
 if(p.fileErrors.length)throw fail(422,'ATTACHMENT_ERRORS','Resolve attachment file errors before confirming.');
 const token=randomUUID(),now=new Date(),leaseUntil=new Date(+now+leaseMs);
 let batch=await SupplyImportBatch.findOne({actor:actor.id,batchId});
 if(batch){
  if(batch.digest&&batch.digest!==digest)throw fail(409,'BATCH_PAYLOAD_CHANGED','Batch ID belongs to different files. Use a new batch ID.');
  if(batch.status!=='processing'||liveStatus(batch)==='processing')return batchReport(batch);
  if(!batch.digest)throw fail(409,'LEGACY_BATCH_INTERRUPTED','Cancel this old batch and start a new batch for unposted entries.');
  // Lease CAS prevents two resumptions; same file digest keeps entry indexes stable.
  batch=await SupplyImportBatch.findOneAndUpdate({_id:batch._id,status:'processing',digest,leaseUntil:{$lte:now}},{$set:{leaseToken:token,leaseUntil}},{new:true});
  if(!batch)return batchReport(await SupplyImportBatch.findOne({actor:actor.id,batchId}));
 }else{
  try{batch=await SupplyImportBatch.create({actor:actor.id,batchId,digest,leaseToken:token,leaseUntil,entries:p.entries.map(pendingResult),errors:p.entries.flatMap(e=>e.errors)});}
  catch(e){if(e.code===11000)return batchReport(await SupplyImportBatch.findOne({actor:actor.id,batchId}));throw e;}
 }
 const claim={_id:batch._id,status:'processing',leaseToken:token};
 for(const [index,e] of p.entries.entries()){
  const prior=batch.entries[index];
  if(!prior||prior.key!==e.key)throw fail(409,'BATCH_PAYLOAD_CHANGED','Entry keys differ from the original batch.');
  if(prior.approvalId||!['Unprocessed','Skipped'].includes(prior.status))continue;
  const renewed=await SupplyImportBatch.updateOne({...claim,leaseUntil:{$gt:new Date()}},{$set:{leaseUntil:new Date(Date.now()+leaseMs)}});
  if(!renewed.matchedCount)break;
  let result={key:e.key,rows:e.rows,status:'Failed',attachments:'None'},copied=[];
  const idem=idemKey(batchId,e.key);
  if(e.errors.length){result.reason=e.errors.map(x=>x.reason).join('; ');}
  else try{
   // Recover an older commit before copying files. New commits record progress atomically.
   const old=await SupplyApproval.findOne({requestedBy:actor.id,idempotencyKey:idem}).lean();
   if(old){result={...result,status:'Awaiting approval',approvalId:old._id,entryId:old.subject,attachments:old.evidence?.length?'Staged':'None'};}
   else{
    for(const f of e.files){const filename=randomUUID()+path.extname(f.originalname).toLowerCase();const dest=path.join(uploadDir,filename);const staged=await SupplyImportBatch.updateOne(claim,{$addToSet:{stagedFiles:filename}});if(!staged.matchedCount)throw fail(409,"IMPORT_NOT_ACTIVE","Import cancelled.");await fs.copyFile(f.path,dest);copied.push({...f,filename,path:dest});}
    const base={key:e.key,rows:e.rows,attachments:e.files.length?'Staged':'None',reason:''};
    const {approval,replayed}=await submitRequest(REQUEST_KINDS.SUPPLY,{...e.input,idempotencyKey:idem,importBatch:batchId},actor,copied,{batch:batch._id,token,index,result:base});
    if(replayed)await Promise.all(copied.map(f=>fs.unlink(f.path).catch(()=>{})));
    copied=[];result={...base,status:'Awaiting approval',approvalId:approval._id,entryId:approval.subject};
    if(!replayed)try{await notifyApprovers(approval);}catch(err){console.error('Import approval notification failed',err.message);}
   }
  }catch(err){
   // An uncertain commit is never treated as a definite failure; do not delete
   // files referenced by a committed approval. A retry reconciles by idempotency key.
   let committed;try{committed=await SupplyApproval.findOne({requestedBy:actor.id,idempotencyKey:idem}).lean();}catch{throw err;}
   const kept=new Set((committed?.evidence??[]).map(x=>x.storedName));
   if(committed || (err.body && err.status<500)) await Promise.all(copied.filter(f=>!kept.has(f.filename)).map(f=>fs.unlink(f.path).catch(()=>{})));
   if(committed){result={...result,status:'Awaiting approval',approvalId:committed._id,entryId:committed.subject,attachments:committed.evidence?.length?'Staged':'None'};}
   else if(err.body?.code==='IMPORT_NOT_ACTIVE')break;
   else if(!err.body||err.status>=500)throw err; // leave unprocessed for retry, not final failure
   else result.reason=err.message;
  }
  const field=`entries.${index}`;
  const update={$set:{[field]:result}};
  if(result.status==='Failed'&&!e.errors.length)update.$push={errors:error(e.key,e.rows[0],'Entry',result.reason)};
  const saved=await SupplyImportBatch.updateOne(claim,update);if(!saved.matchedCount)break;
 }
 await SupplyImportBatch.updateOne({...claim,entries:{$not:{$elemMatch:{status:{$in:['Unprocessed','Skipped']}}}}},{$set:{status:'complete'},$unset:{leaseToken:'',leaseUntil:''}});
 return batchReport(await SupplyImportBatch.findById(batch._id));
}
// Track file names before copying. Terminal batches can safely discard unused
// staged bytes, but never touch posted or held evidence. The metadata stays.
const evidenceDir=fileURLToPath(new URL('../../../uploads/supply/',import.meta.url));
export async function cleanupImportFiles(batch,dir=evidenceDir){
 if(!batch||!['cancelled','complete'].includes(batch.status))return;
 for(const filename of batch.stagedFiles??[]){
  if(path.basename(filename)!==filename)continue;
  const approval=await SupplyApproval.findOne({'evidence.storedName':filename}).select('status kind subject').lean();
  const entry=await Supply.findOne({'attachments.storedName':filename}).select('status evidenceHold attachments').lean();
  const withdrawn=approval?.status==='withdrawn'&&entry?.status==='withdrawn'&&!entry.evidenceHold&&!entry.attachments.some(x=>x.storedName===filename&&x.legalHold);
  if((approval||entry)&&!(batch.status==='cancelled'&&withdrawn)){if(approval?.status!=='pending')await SupplyImportBatch.updateOne({_id:batch._id},{$pull:{stagedFiles:filename}},{timestamps:false});continue;}
  try{await fs.unlink(path.join(dir,filename));}catch(err){if(err.code!=='ENOENT'){console.error('Import cleanup failed',err.message);continue;}}
  // Keep the manifest of staged names until the lease/copy grace period passes.
  if(Date.now()-+new Date(batch.updatedAt)>leaseMs*2)await SupplyImportBatch.updateOne({_id:batch._id},{$pull:{stagedFiles:filename}},{timestamps:false});
 }
}
export async function cleanupTerminalImports(){
 const cursor=SupplyImportBatch.find({status:{$in:['cancelled','complete']},'stagedFiles.0':{$exists:true}}).cursor();
 for await(const batch of cursor)await cleanupImportFiles(batch);
}
export async function cancelImport(batch,actor){
 // First fence the worker and any new posting; then cancel pending entries. A
 // retry can finish a cancellation interrupted mid-loop. Already posted remain.
 await SupplyImportBatch.updateOne({_id:batch._id,actor:actor.id,status:{$in:['processing','complete','cancelling']}},{$set:{status:'cancelling'},$unset:{leaseToken:'',leaseUntil:''}});
 const fresh=await SupplyImportBatch.findById(batch._id);if(fresh.status==='cancelled'){await cleanupImportFiles(fresh);return batchReport(fresh);}
 const supplies=await Supply.find({user:actor.id,importBatch:batch.batchId}).select('approval').lean();
 const ids=[...new Set([...fresh.entries.map(e=>e.approvalId),...supplies.map(e=>e.approval)].filter(Boolean).map(String))];
 for(const id of ids){const a=await SupplyApproval.findById(id);if(a?.status==='pending')try{await withdrawRequest(a._id,'Import cancelled',actor);}catch(err){if(err.body?.code!=='ALREADY_DECIDED')throw err;}}
 // Old interrupted batches may have created an approval before saving progress.
 for(const [index,e] of fresh.entries.entries()){
  const a=e.approvalId?null:await SupplyApproval.findOne({requestedBy:actor.id,idempotencyKey:idemKey(batch.batchId,e.key)}).lean();
  if(a?.status==='pending')try{await withdrawRequest(a._id,'Import cancelled',actor);}catch(err){if(err.body?.code!=='ALREADY_DECIDED')throw err;}
  if(a)await SupplyImportBatch.updateOne({_id:fresh._id,status:'cancelling'},{$set:{[`entries.${index}.approvalId`]:a._id,[`entries.${index}.entryId`]:a.subject,[`entries.${index}.status`]:'Awaiting approval'}});
  else if(!e.approvalId&&['Unprocessed','Skipped'].includes(e.status))await SupplyImportBatch.updateOne({_id:fresh._id,status:'cancelling'},{$set:{[`entries.${index}.status`]:'Cancelled',[`entries.${index}.reason`]:'Cancelled before submission'}});
 }
 await SupplyImportBatch.updateOne({_id:fresh._id,status:'cancelling'},{$set:{status:'cancelled'}});
 const final=await SupplyImportBatch.findById(fresh._id);await cleanupImportFiles(final);return batchReport(final);
}

import fs from 'node:fs/promises';
import path from 'node:path';
import {verifyFileContent,MAX_FILES,MAX_FILE_BYTES,MAX_TOTAL_BYTES} from '../../utils/fileVerification.js';
import {scanFile} from '../../utils/malwareScan.js';
import {fail} from '../../utils/supplyRules.js';
// One wording for every attachment limit, whichever layer notices it first (multer while
// receiving, enforceLimits after) - FSR-SUP-026: "all limits and format errors stated consistently".
export const LIMIT_TEXT={
  FILE_COUNT:'Maximum 10 files per entry.',
  FILE_SIZE:'Files must be nonempty and at most 100 MB each.',
  FILE_TOTAL:'Maximum 250 MB of attachments per entry.',
};
export function enforceLimits(files){
  if(files.length>MAX_FILES)throw fail(422,'FILE_COUNT',LIMIT_TEXT.FILE_COUNT);
  if(files.some(f=>!Number.isSafeInteger(f.size)||f.size<1||f.size>MAX_FILE_BYTES))throw fail(422,'FILE_SIZE',LIMIT_TEXT.FILE_SIZE);
  if(files.reduce((n,f)=>n+f.size,0)>MAX_TOTAL_BYTES)throw fail(422,'FILE_TOTAL',LIMIT_TEXT.FILE_TOTAL);
}
// Translates an error raised by multer (the 11th file arrives as LIMIT_UNEXPECTED_FILE on the
// "files" field, which used to be reported as a wrong field name) into the shared wording.
// Returns { status, body } or null when the error is not one of multer's limits.
export function uploadErrorBody(err,fieldName='files'){
  switch(err?.code){
    case 'LIMIT_FILE_SIZE':return {status:422,body:{code:'FILE_SIZE',message:LIMIT_TEXT.FILE_SIZE}};
    case 'LIMIT_FILE_COUNT':return {status:422,body:{code:'FILE_COUNT',message:LIMIT_TEXT.FILE_COUNT}};
    case 'LIMIT_UNEXPECTED_FILE':
      return err.field===fieldName
        ?{status:422,body:{code:'FILE_COUNT',message:LIMIT_TEXT.FILE_COUNT}}
        :{status:400,body:{code:'UPLOAD_FIELD',message:`Unexpected file field. Use the field name "${fieldName}".`}};
    default:return null;
  }
}
// FSR-SUP-028 / 003: a backdated supply (more than 30 days old) is only accepted with source
// evidence, so the last visible file of such an entry is required evidence and cannot be hidden.
// Evidence on hold is never removable. Returns an error body or null.
export function removalBlocker(entry,file){
  if(entry?.evidenceHold||file?.legalHold)return {code:'EVIDENCE_HELD',message:'Attachment is on evidence hold.'};
  const visible=(entry?.attachments??[]).filter(f=>!f.removedAt);
  if(entry?.backdateReason&&visible.length===1&&visible[0].storedName===file?.storedName)
    return {code:'EVIDENCE_REQUIRED',message:'This is the only source evidence for a supply dated more than 30 days back. Add the replacement evidence first, then remove this file.'};
  return null;
}
export async function inspectAttachment(file,timer){
  const result=await verifyFileContent(file.path,file.originalname);
  timer?.mark('content-check');
  if(!result.ok)throw fail(422,'FILE_REJECTED',result.reason);
  file.mimetype=result.mime;
  let scan;try{scan=await scanFile(file.path);}catch{throw fail(503,'SCAN_FAILED',`Unable to scan ${file.originalname}; no file was accepted.`);}
  timer?.mark('malware-scan');
  if(scan.status!=='clean')throw fail(422,'FILE_INFECTED',`${file.originalname} failed the malware check.`);
  file.scanStatus='clean';return file;
}
export const attachmentOf=f=>({name:f.originalname,storedName:f.filename,mimetype:f.mimetype,size:f.size,scanStatus:f.scanStatus??'pending'});
export async function assertClean(files,dir){for(const f of files){if(f.scanStatus!=='clean'||!f.storedName||path.basename(f.storedName)!==f.storedName)throw fail(409,'SCAN_REQUIRED','All attachments must have a clean scan before posting.');try{await fs.access(path.join(dir,f.storedName));}catch{throw fail(409,'FILE_MISSING','An attachment is missing. Submit the entry again.');}}}

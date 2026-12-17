// Private upload staging for Supply (NFSR-SUP-002, 003, 015, 020).
//
// Lifecycle: multer streams into STAGING_ROOT (never served, never routed) -> content verification and
// malware scan -> promote() renames a verified file into the evidence directory -> the supply/approval
// transaction records the reference. Files are only ever *served* when a database record references them
// (download routes check the record first), so a promoted-but-uncommitted file is inaccessible, and sweep()
// removes it. Dependency-free (fs only) so it is unit-testable without MongoDB.
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {typeForExtension} from '../../utils/fileVerification.js';

const CANONICAL_EXT={pdf:'.pdf',png:'.png',jpeg:'.jpg',docx:'.docx',xlsx:'.xlsx'};
export const HOUR=3600*1000;
// Staging older than this is purged by sweep(); must stay below the 24 h limit of NFSR-SUP-020 (gap G6).
export const STAGING_MAX_AGE_MS=Number(process.env.SUPPLY_STAGING_MAX_AGE_HOURS||6)*HOUR;
// An evidence-dir file that no record references is an orphan once it is older than this grace period.
export const ORPHAN_GRACE_MS=Number(process.env.SUPPLY_ORPHAN_GRACE_HOURS||6)*HOUR;

// Generated, unguessable storage key. Only an allowlisted canonical extension is ever carried over, so the
// client's file name can neither choose nor influence the stored name (NFSR-SUP-002).
export const storageKey=originalname=>{
  const type=typeForExtension(originalname);
  return randomUUID()+(type?CANONICAL_EXT[type]:'');
};
export const isStorageKey=name=>typeof name==='string'&&path.basename(name)===name&&/^[0-9a-f-]{36}(\.[a-z]{3,4})?$/.test(name);

export async function ensureDirs(...dirs){for(const d of dirs)await fs.mkdir(d,{recursive:true,mode:0o700});}
export const makeImportDir=root=>fs.mkdtemp(path.join(root,'import-'));
export const removeDir=dir=>fs.rm(dir,{recursive:true,force:true});

// Moves a verified staged file into the evidence directory (same volume -> atomic rename; falls back to
// copy+unlink across volumes). Updates the multer file object in place.
export async function promote(file,finalDir){
  const name=path.basename(file.filename??'');
  if(!name||name!==file.filename)throw new Error('Unsafe storage key.');
  const dest=path.join(finalDir,name);
  try{await fs.rename(file.path,dest);}
  catch(e){if(e.code!=='EXDEV')throw e;await fs.copyFile(file.path,dest,fs.constants.COPYFILE_EXCL);await fs.unlink(file.path);}
  file.path=dest;file.destination=finalDir;return file;
}

const ageOf=async p=>{const s=await fs.stat(p);return {age:Date.now()-s.mtimeMs,isDir:s.isDirectory()};};

// Durable cleanup (survives restarts because it works from the file system's own state, not timers).
//  * stagingRoot: every entry older than stagingMaxAgeMs is removed (abandoned/cancelled/crashed uploads and
//    import work directories).
//  * finalDir: files older than orphanGraceMs that isReferenced(name) says no record uses are removed.
export async function sweep({stagingRoot,finalDir,isReferenced,stagingMaxAgeMs=STAGING_MAX_AGE_MS,orphanGraceMs=ORPHAN_GRACE_MS,log=()=>{}}){
  const result={stagingRemoved:0,orphansRemoved:0,errors:0};
  const list=async d=>{try{return await fs.readdir(d);}catch(e){if(e.code==='ENOENT')return[];throw e;}};
  for(const name of await list(stagingRoot)){
    if(name.startsWith('.'))continue;const p=path.join(stagingRoot,name);
    try{const {age}=await ageOf(p);if(age>stagingMaxAgeMs){await fs.rm(p,{recursive:true,force:true});result.stagingRemoved++;}}
    catch(e){if(e.code!=='ENOENT'){result.errors++;log('staging',name,e.message);}}
  }
  if(finalDir&&isReferenced)for(const name of await list(finalDir)){
    if(name.startsWith('.')||!isStorageKey(name)&&!/^[\w.-]+$/.test(name))continue;
    const p=path.join(finalDir,name);
    try{const {age,isDir}=await ageOf(p);if(isDir||age<=orphanGraceMs)continue;
      if(!(await isReferenced(name))){await fs.unlink(p);result.orphansRemoved++;}}
    catch(e){if(e.code!=='ENOENT'){result.errors++;log('orphan',name,e.message);}}
  }
  return result;
}

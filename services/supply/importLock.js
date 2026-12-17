// Only one import per user at a time (NFSR-SUP-017). Repository-injected so it is testable without MongoDB.
import {randomUUID} from 'node:crypto';
import {fail} from '../../utils/supplyRules.js';
export const IMPORT_LOCK_TTL_MS=30*60*1000;
export const IN_PROGRESS_TEXT='Another import is already running for your account. Wait for it to finish, then try again.';
// Mongo repository: the upsert only matches an expired lock; a live lock makes the insert collide (E11000).
export const mongoLockRepo=Model=>({
  async tryAcquire(id,token,expiresAt,now){
    try{await Model.collection.findOneAndUpdate({_id:id,expiresAt:{$lte:now}},{$set:{token,expiresAt}},{upsert:true});return true;}
    catch(e){if(e?.code===11000)return false;throw e;}
  },
  async release(id,token){await Model.collection.deleteOne({_id:id,token});},
});
export async function acquireImportLock(repo,userId,{ttlMs=IMPORT_LOCK_TTL_MS,now=new Date()}={}){
  const token=randomUUID();
  if(!(await repo.tryAcquire(userId,token,new Date(+now+ttlMs),now)))throw fail(409,'IMPORT_IN_PROGRESS',IN_PROGRESS_TEXT);
  let released=false;
  return {token,release:async()=>{if(released)return;released=true;try{await repo.release(userId,token);}catch(e){console.error('[import lock release]',e.message);}}};
}

// MongoDB-backed wiring of stagingStore.sweep (NFSR-SUP-003, 020). A file is "referenced" when any attachment,
// approval evidence entry (incl. removed/held evidence, which is retained) or a live import batch names it.
import Supply from '../../models/Supply.js';
import SupplyApproval from '../../models/SupplyApproval.js';
import SupplyImportBatch from '../../models/SupplyImportBatch.js';
import {sweep} from './stagingStore.js';
export const isReferenced=async name=>{
  if(await Supply.exists({'attachments.storedName':name}))return true;
  if(await SupplyApproval.exists({'evidence.storedName':name}))return true;
  return !!(await SupplyImportBatch.exists({stagedFiles:name,status:{$in:['processing','cancelling']}}));
};
export const sweepSupplyFiles=(dirs,opts={})=>sweep({...dirs,isReferenced,log:(k,n,m)=>console.error(`[supply sweep ${k}]`,n,m),...opts});

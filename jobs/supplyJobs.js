import {cleanupTerminalImports} from '../services/supply/imports.js';
import {expireRequests} from '../services/supply/lifecycle.js';
import { remindObligations } from '../services/supply/reminders.js';
import { processQueuedBatches } from '../services/supply/handlers/bulkReversal.js';
let running=false;
export async function runSupplyTick(now=new Date()) {
  if(running)return;
  running=true;
  try {
    try {await expireRequests(now);} catch(e){console.error("[supply expiry]",e.message);}
    try {await cleanupTerminalImports();} catch(e){console.error("[import cleanup]",e.message);}
    try {await remindObligations(now);} catch(e){console.error('[supply reminders]',e.message);}
    try {await processQueuedBatches();} catch(e){console.error('[supply batches]',e.message);}
  } finally {running=false;}
}
export function startSupplyJobs(){runSupplyTick();const t=setInterval(runSupplyTick,60000);t.unref?.();}

import { remindObligations } from '../services/supply/reminders.js';
import { processQueuedBatches } from '../services/supply/handlers/bulkReversal.js';
let running=false;
export async function runSupplyTick(now=new Date()) {
  if(running)return;
  running=true;
  try {
    try {await remindObligations(now);} catch(e){console.error('[supply reminders]',e.message);}
    try {await processQueuedBatches();} catch(e){console.error('[supply batches]',e.message);}
  } finally {running=false;}
}
export function startSupplyJobs(){runSupplyTick();const t=setInterval(runSupplyTick,60000);t.unref?.();}

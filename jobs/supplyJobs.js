import {cleanupTerminalImports} from '../services/supply/imports.js';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {sweepSupplyFiles} from '../services/supply/orphanSweep.js';
import {expireRequests} from '../services/supply/lifecycle.js';
import { remindObligations } from '../services/supply/reminders.js';
import { processQueuedBatches } from '../services/supply/handlers/bulkReversal.js';
let running=false;
const uploads=new URL('../../uploads/',import.meta.url);
const sweepDirs={stagingRoot:path.join(fileURLToPath(uploads),'supply-staging'),finalDir:path.join(fileURLToPath(uploads),'supply')};
let lastSweep=0;const SWEEP_EVERY_MS=10*60*1000;
export async function runSupplyTick(now=new Date()) {
  if(running)return;
  running=true;
  try {
    try {await expireRequests(now);} catch(e){console.error("[supply expiry]",e.message);}
    if(+now-lastSweep>=SWEEP_EVERY_MS){lastSweep=+now;try{const r=await sweepSupplyFiles(sweepDirs);if(r.stagingRemoved||r.orphansRemoved)console.log('[supply sweep]',JSON.stringify(r));}catch(e){console.error('[supply sweep]',e.message);}}
    try {await cleanupTerminalImports();} catch(e){console.error("[import cleanup]",e.message);}
    try {await remindObligations(now);} catch(e){console.error('[supply reminders]',e.message);}
    try {await processQueuedBatches();} catch(e){console.error('[supply batches]',e.message);}
  } finally {running=false;}
}
export function startSupplyJobs(){runSupplyTick();const t=setInterval(runSupplyTick,60000);t.unref?.();}

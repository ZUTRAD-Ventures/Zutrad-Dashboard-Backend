// Run only against a disposable, restored copy with a read-only DB user.
// Does not load Mongoose models or trigger index creation; never changes data.
import mongoose from 'mongoose';
import {assessCutover} from '../utils/migrationPreflight.js';
const uri=process.env.CUTOVER_READONLY_URI;
if(!uri||process.env.CONFIRM_DISPOSABLE_COPY!=='yes'){console.error('Set CUTOVER_READONLY_URI and CONFIRM_DISPOSABLE_COPY=yes for a disposable restored copy.');process.exit(2);}
try{
  await mongoose.connect(uri,{autoCreate:false,autoIndex:false});
  const db=mongoose.connection.db;
  const names=new Set((await db.listCollections({}, {nameOnly:true}).toArray()).map(c=>c.name));
  const read=async n=>names.has(n)?db.collection(n).find({}).toArray():[];
  const index=async n=>names.has(n)?db.collection(n).indexes():[];
  const [items,allocations,assignments,legacyAssignments,supplies,obligations,ledger,movements,approvals,counters,stockmovements,supplyledgers]=await Promise.all(['storeitems','stockallocations','partassignments','machineassignments','supplies','obligations','supplyledgers','stockmovements','supplyapprovals','counters'].map(read).concat([index('stockmovements'),index('supplyledgers')]));
  const result=assessCutover({items,allocations,assignments,legacyAssignments,supplies,obligations,ledger,movements,approvals,counter:counters.find(c=>c._id==='stockmovement')?.seq??0,indexes:{stockmovements,supplyledgers}});
  console.log(JSON.stringify(result,null,2));process.exitCode=result.ready?0:1;
}catch(e){console.error('Cutover read failed:',e.name,e.code??'');process.exitCode=2;}finally{await mongoose.disconnect();}

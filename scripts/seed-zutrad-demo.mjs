// Synthetic, disposable data only. Never reads .env or touches the original database.
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import User from '../models/User.js';
import Client from '../models/Client.js';
import Report from '../models/Report.js';
import Schedule from '../models/Schedule.js';
import ScheduleAudit from '../models/ScheduleAudit.js';
import ScheduleCorrection from '../models/ScheduleCorrection.js';
import ScheduleCancellation from '../models/ScheduleCancellation.js';
import StoreItem from '../models/StoreItem.js';
import StockAllocation from '../models/StockAllocation.js';
import StockMovement from '../models/StockMovement.js';
import StockOperationRequest from '../models/StockOperationRequest.js';
import PartAssignment from '../models/PartAssignment.js';
import StockItemHistory from '../models/StockItemHistory.js';
import Supply from '../models/Supply.js';
import SupplyApproval from '../models/SupplyApproval.js';
import Obligation from '../models/Obligation.js';
import SupplyLedger from '../models/SupplyLedger.js';
import Notification from '../models/Notification.js';
import AccountingPeriod from '../models/AccountingPeriod.js';
import {ensureMachineCategories} from '../services/machineCategories.js';
import {ensureSerialCounters} from '../utils/serial.js';
import {initializeSerialMigrationGate} from '../services/migration.js';
import {createInventoryItem} from '../services/itemCreation.js';
import {runStockAtomic} from '../utils/atomic.js';
import {submitRequest, decideRequest, withdrawRequest} from '../services/supply/index.js';
import {expireRequests} from '../services/supply/lifecycle.js';
import {todayKey} from '../utils/supplyRules.js';
import {assertStartupCutover} from '../utils/startupCutoverGuard.js';

const URI='mongodb://127.0.0.1:27018/zutrad_seed_test?replicaSet=zutradTest&directConnection=true';
const DB='zutrad_seed_test';
const password=process.env.ZUTRAD_SEED_PASSWORD;
const args=new Set(process.argv.slice(2));
if([...args].some(a=>!['--reset-demo','--second-superadmin'].includes(a))) throw Error('Unsupported argument.');
if(process.env.NODE_ENV==='production') throw Error('Demo seed is not for production.');
if(!password||password.length<8) throw Error('Set ZUTRAD_SEED_PASSWORD to your local test password (minimum 8 characters).');
// Optional: ZUTRAD_DEMO_EMAILS_JSON={"superadmin":"..","administrator":"..","engineer":"..","management":".."}
// lets each developer choose their own demo login emails. Roles not given keep the defaults below.
let emailOverrides={};
try{emailOverrides=JSON.parse(process.env.ZUTRAD_DEMO_EMAILS_JSON||'{}');}catch{throw Error('ZUTRAD_DEMO_EMAILS_JSON is not valid JSON.');}
const emailFor=(role,fallback)=>{
  const e=emailOverrides[role]; if(e===undefined)return fallback;
  if(typeof e!=='string'||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim()))throw Error(`Invalid demo email for ${role}.`);
  return e.trim().toLowerCase();
};
const marker='zutrad_demo_seed_v010';
const second=args.has('--second-superadmin');
const manifest={database:DB,accounts:[],reports:[],schedules:[],store:[],supplies:[],checks:[],limitations:[]};
const id=x=>String(x._id??x);
const actor=u=>({id:id(u),role:u.role,permissions:u.permissions});
const day=86400000;
const now=new Date();
const ago=n=>new Date(+now-n*day);
const dateKey=n=>todayKey(ago(n));
const due=n=>new Date(dateKey(n)+'T12:00:00.000Z');
const deadline=n=>new Date(dateKey(n)+'T22:59:59.999Z'); // Lagos end of day
const check=(label,condition)=>{assert.ok(condition,label);manifest.checks.push(label);};
const log=(label)=>console.log('[seed]',label);

async function main(){
  // Native probe precedes Mongoose auto-creation. Refuse any populated database without our marker.
  const probe=new mongoose.mongo.MongoClient(URI,{serverSelectionTimeoutMS:6000});
  try {
    await probe.connect(); const db=probe.db(DB); const h=await db.admin().command({hello:1});
    if(h.setName!=='zutradTest'||!h.isWritablePrimary)throw Error('Test replica set is not ready. Run the initialization script first.');
    const names=(await db.listCollections({}, {nameOnly:true}).toArray()).map(c=>c.name);
    if(names.length){
      const owned=names.includes('_demo_seed')&&await db.collection('_demo_seed').findOne({_id:marker});
      if(!owned||!args.has('--reset-demo'))throw Error('Seed database is not empty. No changes made. Only a previous marked demo can be reset with --reset-demo.');
      await db.dropDatabase();
    }
    await db.collection('_demo_seed').insertOne({_id:marker,status:'building',startedAt:now});
  }finally{await probe.close();}
  await mongoose.connect(URI,{serverSelectionTimeoutMS:6000});
  // Explicitly initialize all imported models before transactions run.
  for(const model of Object.values(mongoose.models)) await model.init();
  await ensureMachineCategories(); await ensureSerialCounters(); await initializeSerialMigrationGate();
  const specs=[
    [emailFor('superadmin','superadmin@example.test'),'Super','Admin','superadmin',[]],
    [emailFor('administrator','administrator@example.test'),'Demo','Admin','administrator',['store','supply','maintenance','reports','reportSubmit','reportExport','store:import','store:export','supply:import','supply:export','schedule:import','schedule:export']],
    [emailFor('engineer','engineer@example.test'),'Demo','Engineer','engineer',['reports','maintenance','reportSubmit','schedule:export']],
    [emailFor('management','management@example.test'),'Demo','Management','management',['reports','supply','reportSubmit','supply:export']],
  ];
  if(second)specs.push(['second-superadmin@example.test','Second','Reviewer','superadmin',[]]);
  if(new Set(specs.map(x=>x[0])).size!==specs.length)throw Error('Each demo account needs a different email address.');
  const users=[];
  for(const [email,firstName,surname,role,permissions] of specs){
    const user=await User.create({email,firstName,surname,role,permissions,passwordHash:await bcrypt.hash(password,10),isApproved:true,isActive:true,isFirstLogin:false,settings:{notifSupply:true}});
    users.push(user); manifest.accounts.push({email,role,id:id(user),permissions});
    check(`Password hash verifies for ${role}`,await bcrypt.compare(password,user.passwordHash));
  }
  const [sa,admin,eng,mgmt,sa2]=users; const a=actor(admin),s=actor(sa),e=actor(eng),m=actor(mgmt);
  const clients=[];
  for(const [companyName,isActive] of [['Demo Alpha Packaging',true],['Demo Beta Foods',true],['Demo Gamma Logistics',true],['Demo Inactive Client',false]]){
    clients.push(await Client.create({companyName,address:'Synthetic test address',isActive,machines:[{serialNumber:`DEMO-${clients.length+1}-M1`,machine:'Macsa ID',lineInstalled:1,usageStatus:'Active'},{serialNumber:`DEMO-${clients.length+1}-M2`,machine:'Hitachi',lineInstalled:2,usageStatus:'Active'}]}));
  }
  const [c1,c2,c3]=clients; manifest.clients=clients.map(x=>({id:id(x),name:x.companyName}));
  log('Accounts and clients');
  // Report fixtures are schema-validated snapshots, not fabricated API test passes.
  async function report(name,user,status,extra={}){
    const closed=status==='pending'?null:(extra.closedAt??ago(1));
    const review=['approved','rejected'].includes(status)?[{version:extra.version??1,decision:status,reviewer:sa._id,reviewedAt:closed,reason:status==='rejected'?'Demo evidence needs clarification':''}]:[];
    const doc=await Report.create({reportDetails:`DEMO | ${name}`,lineNumber:'1',client:c1._id,user:user._id,status,closedAt:closed,createdAt:ago(3),reviews:review,...(status==='rejected'?{rejectionReason:'Demo evidence needs clarification'}:{}),...(status==='withdrawn'?{withdrawal:{at:closed,by:user._id,reason:'Demo withdrawn by owner'}}:{}),...extra});
    manifest.reports.push({name,id:id(doc),status,archived:doc.archived});return doc;
  }
  const pending=await report('Pending engineer report',eng,'pending');
  await report('Pending management report',mgmt,'pending');
  await report('Approved report',eng,'approved',{invoiceNumber:'DEMO-INV-001'});
  const rejected=await report('Rejected report',eng,'rejected');
  await report('Withdrawn report',mgmt,'withdrawn');
  await report('Corrected version awaiting review',eng,'pending',{version:2,revisions:[{version:1,reportDetails:'DEMO | Initial version',lineNumber:'2',changedAt:ago(1),changedBy:eng._id}]});
  await report('Resubmission of rejected report',eng,'pending',{resubmissionOf:rejected._id});
  await report('Archived approved report',admin,'approved',{createdAt:ago(150),closedAt:ago(120),archived:true,archivedAt:ago(30),archivedBy:sa._id});
  await report('Archived legal hold',mgmt,'rejected',{createdAt:ago(180),closedAt:ago(150),archived:true,archivedAt:ago(60),legalHold:{active:true,reason:'Synthetic evidence hold',setBy:sa._id,setAt:ago(40)}});
  await report('Archived tax record',admin,'approved',{retentionClass:'tax_accounting',createdAt:ago(300),closedAt:ago(250),archived:true,archivedAt:ago(160)});
  await report('Deletion request awaiting independent review',admin,'approved',{createdAt:ago(3100),closedAt:ago(3000),archived:true,archivedAt:ago(2900),deletion:{status:'requested',requestedBy:sa._id,requestedAt:ago(1),reason:'Synthetic retention period complete'}});
  // Schedule snapshots: retain real submission/deadline semantics and related audit records.
  async function schedule(name,user,n,extra={}){
    const d=due(n),dl=deadline(n),created=extra.createdAt??ago(Math.max(n+2,5));
    const doc=await Schedule.create({title:`DEMO | ${name}`,description:'Synthetic test task',assignedTo:user._id,createdBy:admin._id,dueDate:d,deadlineAt:dl,deadlineHistory:[{dueDate:d,deadlineAt:dl,effectiveFrom:created,setBy:admin._id,reason:'Original deadline'}],createdAt:created,...extra});
    await ScheduleAudit.create({schedule:doc._id,event:'task_created',actor:{id:admin._id,name:'Demo Admin'},at:created,details:{dueDate:d,deadlineAt:dl}});
    if(doc.submission)await ScheduleAudit.create({schedule:doc._id,event:'completion_submitted',actor:{id:user._id,name:user.firstName+' '+user.surname},at:doc.submission.at,details:{submissionId:doc.submission.sid}});
    if(doc.status==='completed')await ScheduleAudit.create({schedule:doc._id,event:'completion_approved',actor:{id:sa._id,name:'Super Admin'},at:doc.completedAt,details:{timeliness:doc.completionTimeliness}});
    manifest.schedules.push({name,id:id(doc),status:doc.status,awaitingApproval:doc.awaitingApproval});return doc;
  }
  const task=await schedule('Upcoming maintenance',eng,-5);
  await schedule('Due today',mgmt,0);await schedule('Overdue task',eng,3);
  const sub=(user,n,at)=>({sid:new mongoose.Types.ObjectId(),by:user._id,at,dueDate:due(n),deadlineAt:deadline(n),note:'Demo work completed'});
  await schedule('Awaiting completion approval',eng,0,{awaitingApproval:true,submission:sub(eng,0,now)});
  await schedule('Completion returned',eng,-2,{submissionLog:[{submissionId:new mongoose.Types.ObjectId(),submittedBy:eng._id,submittedAt:ago(1),note:'First attempt',rejectedBy:sa._id,rejectedAt:now,reason:'Demo missing evidence'}]});
  async function complete(name,n,late,archived=false){const at=late?new Date(+deadline(n)+day):new Date(+deadline(n)-day);const approved=new Date(+at+3600000);return schedule(name,eng,n,{status:'completed',submission:sub(eng,n,at),completedAt:approved,completedBy:sa._id,completionNote:'Demo accepted',completionTimeliness:{submittedAt:at,approvedAt:approved,deadlineAt:deadline(n),dueDate:dateKey(n),onTime:!late,daysLate:late?1:0},...(archived?{archivedAt:ago(5),createdAt:ago(n+5)}:{})});}
  const completed=await complete('Completed on time',2,false);await complete('Completed late',3,true);await complete('Archived completed task',35,false,true);
  await schedule('Replacement task',mgmt,-4,{replacesSchedule:completed._id});
  const correction=await schedule('Correction proposed',eng,-6);
  await ScheduleCorrection.create({schedule:correction._id,proposedBy:admin._id,reason:'Demo deadline change',kinds:['edit'],before:{title:correction.title},after:{title:'DEMO | Corrected task'},baseVersion:+correction.updatedAt});
  const cancel=await schedule('Cancellation proposed',eng,-7);
  await ScheduleCancellation.create({schedule:cancel._id,requestedBy:sa._id,reason:'Demo cancellation request'});
  if(sa2){const c=await schedule('Cancelled task',mgmt,2,{status:'cancelled',cancelledAt:ago(1),cancelledBy:sa2._id,cancellationRequestedBy:sa._id,cancellationReason:'Demo two-person cancellation'});await ScheduleCancellation.create({schedule:c._id,requestedBy:sa._id,reason:'Demo two-person cancellation',status:'approved',reviewedBy:sa2._id,reviewedAt:ago(1)});}
  else manifest.limitations.push('Cancelled Schedule and second-Super-Admin approvals require --second-superadmin. Cancellation request is present.');
  log('Report and Schedule fixtures');
  // Real stock registration: serial counters, reservation, allocation, movement and history.
  async function stock(code,name,quantity,{owner=null,machine='Macsa ID',type='Part',classification='Main',assignment}={}){
    const body={itemType:type,stockCode:`DEMO-${code}`,description:`DEMO | ${name}`,machine,quantity,...(type==='Part'?{classification,partNumber:`PN-${code}`}:{ }),...(owner?{ownerId:id(owner)}:{}),...(assignment?{assignment}: {})};
    const result=await runStockAtomic((session,undo,ctx)=>createInventoryItem(body,sa._id,session,undo,ctx),{budgetMs:30000});
    const allocation=await StockAllocation.findById(result.allocationIds[0]);const item=await StoreItem.findById(allocation.item);
    manifest.store.push({name,code:body.stockCode,item:id(item),allocation:id(allocation),serial:item.serialNumber});return {item,allocation};
  }
  const normal=await stock('NORMAL','Healthy General Stock part',80);
  const low=await stock('LOW','Low stock spare',1,{classification:'Spare'});
  const zero=await stock('ZERO','Out of stock',0,{classification:'Spare',machine:'Hitachi'});
  const cons=await stock('INK','Ink consumable',35,{type:'Consumable',machine:'Hitachi'});
  await stock('LOW-INK','Low consumable stock',4,{type:'Consumable'});
  const own=await stock('OWN','Client-owned main part',24,{owner:c1});
  const borrowed=await stock('BORROW','Client-owned borrowable spare',30,{owner:c2,classification:'Spare'});
  const assigned=await stock('ASSIGNED','Machine assigned main part',20,{owner:c2,assignment:{machineId:id(c2.machines[0]),quantity:8}});
  const assignment=await PartAssignment.findOne({allocation:assigned.allocation._id});
  await PartAssignment.updateOne({_id:assignment._id},{$set:{ownerUser:eng._id}});
  const archived=await stock('ARCHIVED','Archived zero stock item',0,{machine:'BestCode'});
  await StoreItem.updateOne({_id:archived.item._id},{$set:{isActive:false,archivedAt:ago(1),archivedBy:sa._id,archiveReason:'Synthetic zero-stock archive'}});
  await StockItemHistory.create({item:archived.item._id,action:'archived',before:{isActive:true},after:{isActive:false},changedFields:['isActive'],changedBy:sa._id});
  for(const machine of ['Savema','Sojet','EIDOS','Markem-Imaje'])await stock(machine.replace(/\W/g,''),`${machine} spare`,12,{machine,classification:'Spare'});
  // Create a second allocation for the same catalog identity (20 opening units, real movements when repaid).
  const generalBorrow=await StockAllocation.create({item:borrowed.item._id,ownerType:'general',ownerKey:'general',quantity:20,assignedQuantity:0});
  await StockMovement.create({item:borrowed.item._id,allocation:generalBorrow._id,ownerType:'general',movementType:'opening',quantityChange:20,balanceBefore:0,balanceAfter:20,reason:'Demo second allocation',createdBy:sa._id});
  for(const status of ['Pending','Rejected'])await StockOperationRequest.create({type:'adjustment',item:normal.item._id,allocation:normal.allocation._id,quantity:2,reason:`Demo ${status.toLowerCase()} adjustment`,status,requestedBy:admin._id,...(status==='Rejected'?{reviewedBy:sa._id,reviewedAt:ago(1),rejectionReason:'Demo insufficient evidence'}:{})});
  log('Store fixtures and real opening transactions');
  // Supply requests go through actual application handlers; approvals post real movements/debt.
  const line=(x,quantity,extra={})=>({storeItemId:id(x.item),storeAllocationId:id(x.allocation),quantity,...extra});
  async function request(name,recipient,lines,who=a,decision){
    const {approval}=await submitRequest('supply',{clientId:id(recipient),supplyDate:todayKey(),lines,idempotencyKey:`demo-${name}`},who);
    if(decision==='approve'||decision==='reject')await decideRequest(id(approval),decision,'Synthetic review decision',s);
    if(decision==='withdraw')await withdrawRequest(id(approval),'Demo requester withdrew',who);
    if(decision==='expire'){await SupplyApproval.updateOne({_id:approval._id},{$set:{expiresAt:ago(1)}});await expireRequests();}
    const doc=await Supply.findById(approval.subject);manifest.supplies.push({name,id:id(doc),approval:id(approval),status:doc.status});return doc;
  }
  await request('pending',c1,[line(normal,2)],m);
  await request('rejected',c1,[line(normal,2)],a,'reject');
  await request('withdrawn',c1,[line(cons,2)],m,'withdraw');
  await request('expired',c1,[line(cons,1)],a,'expire');
  const posted=await request('general multi-line posted',c1,[line(normal,5),line(cons,3)],a,'approve');
  await request('own allocation posted',c1,[line(own,3)],a,'approve');
  const borrowLine=q=>line(borrowed,q,{takenFromClientId:id(c2),transferNote:'Demo temporary cross-client borrowing'});
  const b1=await request('open borrowing',c3,[borrowLine(5)],a,'approve');
  const b2=await request('partially repaid borrowing',c3,[borrowLine(4)],a,'approve');
  const b3=await request('fully repaid borrowing',c3,[borrowLine(3)],a,'approve');
  await request('machine borrowing',c3,[line(assigned,2,{sourceKind:'machine',machineAssignmentId:id(assignment),transferNote:'Demo machine borrowing',impactAssessment:'Demo temporary spare coverage'})],a,'approve');
  const repay=async(doc,qty,decision)=>{const ob=doc.lines[0].obligation;const {approval}=await submitRequest('repayment',{obligationId:id(ob),quantity:qty,sourceKind:'general_stock',sourceAllocationId:id(generalBorrow),note:'Demo internal repayment'},a);if(decision)await decideRequest(id(approval),'approve','Demo repayment approved',s);return approval;};
  await repay(b2,1,true);await repay(b3,3,true);await repay(b1,1,false);
  // Reversal requires evidence and a second Super Admin. No fake evidence is inserted.
  manifest.limitations.push('Supply reversal/write-off/external receipt and attachment tests require uploading actual synthetic evidence through the app. No fake attachment metadata or approvals created.');
  // Synthetic accounting periods entirely in the past, never blocking current postings.
  await AccountingPeriod.create({startKey:dateKey(70),endKey:dateKey(60),status:'closed',closedAt:ago(59),closedBy:sa._id,note:'Demo closed period'});
  await AccountingPeriod.create({startKey:dateKey(100),endKey:dateKey(90),status:'locked',closedAt:ago(89),closedBy:sa._id,lockedBy:sa._id,lockedAt:ago(88),note:'Demo locked period'});
  for(const [user,event,readAt] of [[eng,'demo_unread',null],[mgmt,'demo_read',ago(1)]])await Notification.create({recipient:user._id,event,dedupeKey:event,type:'schedule',schedule:task._id,title:'Demo notification',message:'Synthetic notification state',link:'/schedule',public:true,readAt});
  log('Supply workflow execution and data checks');
  // Reconcile every available allocation and assigned machine, and debt ledger sums.
  for(const al of await StockAllocation.find().lean()){
    const movements=await StockMovement.find({allocation:al._id,balanceScope:'available'}).lean();
    check(`Allocation ${id(al)} available movement sum`,movements.reduce((n,x)=>n+x.quantityChange,0)===al.quantity);
    const machines=await PartAssignment.find({allocation:al._id}).lean();
    check(`Allocation ${id(al)} assignment sum`,machines.reduce((n,x)=>n+x.quantity,0)===al.assignedQuantity);
  }
  for(const ob of await Obligation.find().lean()){
    const rows=await SupplyLedger.find({obligation:ob._id}).lean();check(`Obligation ${id(ob)} debt balance`,-rows.reduce((n,x)=>n+x.qtyChange,0)===ob.outstanding);
  }
  check('Four requested roles exist',users.length===(second?5:4));
  for(const status of ['pending_approval','rejected','withdrawn','expired','posted'])check(`Supply status ${status}`,await Supply.exists({status}));
  check('Open and settled obligations exist',await Obligation.exists({status:'open'})&&await Obligation.exists({status:'settled'}));
  await assertStartupCutover(mongoose.connection.db);manifest.checks.push('Startup cutover guard passed');
  manifest.counts={users:await User.countDocuments(),clients:await Client.countDocuments(),reports:await Report.countDocuments(),schedules:await Schedule.countDocuments(),items:await StoreItem.countDocuments(),allocations:await StockAllocation.countDocuments(),assignments:await PartAssignment.countDocuments(),movements:await StockMovement.countDocuments(),supplies:await Supply.countDocuments(),approvals:await SupplyApproval.countDocuments(),obligations:await Obligation.countDocuments(),ledger:await SupplyLedger.countDocuments()};
  await mongoose.connection.db.collection('_demo_seed').updateOne({_id:marker},{$set:{status:'complete',completedAt:new Date(),counts:manifest.counts}});
  await fs.writeFile('zutrad_seed_report.json',JSON.stringify(manifest,null,2));
  console.log(JSON.stringify({database:DB,counts:manifest.counts,checks:manifest.checks.length,report:'zutrad_seed_report.json'},null,2));
}
main().catch(err=>{console.error('Seed stopped:',err.body??err.message);console.error('The original database was not modified. To retry a marked partial demo, use --reset-demo.');process.exitCode=1;}).finally(()=>mongoose.disconnect());

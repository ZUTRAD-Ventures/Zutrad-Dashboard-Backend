// Run with MONGO_TEST_URI pointing to a disposable transaction-enabled server.
import assert from 'node:assert/strict';
import {startHarness} from './helpers/harness.mjs';
if(!process.env.MONGO_TEST_URI)throw new Error('Set MONGO_TEST_URI to a disposable replica set.');
const h=await startHarness({dbName:'zutrad_supply_additional_test',port:5123,users:{sa1:'superadmin',sa2:'superadmin',admin:'administrator',staff:'engineer',owner:'engineer',borrower:'engineer',outsider:'engineer'}});
const {U,T,BASE,call,test,mongoose,dayKey}=h;
const load=async n=>(await import(`../models/${n}.js`)).default;
const [Client,StoreItem,Assignment,Obligation,Ledger,Supply,Approval,Movement]=await Promise.all(['Client','StoreItem','MachineAssignment','Obligation','SupplyLedger','Supply','SupplyApproval','StockMovement'].map(load));
const {processBatch}=await import('../services/supply/handlers/bulkReversal.js');
const {remindObligations}=await import('../services/supply/reminders.js');
await h.User.updateMany({_id:{$in:[U.admin._id,U.staff._id]}},{$set:{permissions:['supply','store']}});
const A=await Client.create({companyName:'Lender',machines:[{serialNumber:'M-1',machine:'Savema'}]});
const B=await Client.create({companyName:'Borrower'});
const item=async(serialNumber,client=null)=>StoreItem.create({serialNumber,client,machinePart:'Head',machine:'Savema',partNumber:'PN-1',quantity:20});
const stock=await item('G'),other=await item('A',A._id),assigned=await Assignment.create({client:A._id,machineId:A.machines[0]._id,storeItem:stock._id,ownerUser:U.owner._id,quantity:10});
const normal={storeItemId:String(stock._id),sourceKind:'general_stock',quantity:2};
const borrowed={storeItemId:String(other._id),sourceKind:'other_client',takenFromClientId:String(A._id),transferNote:'Urgent need',quantity:5};
const machine={machineAssignmentId:String(assigned._id),sourceKind:'machine',transferNote:'Urgent need',impactAssessment:'Machine offline',quantity:1};
const row=(line,key)=>({clientId:String(B._id),supplyDate:dayKey(0),lines:[line],idempotencyKey:key});
const good=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r.body));return r.body;};
const form=async(who,path,fields,evidence=true)=>{const body=new FormData();for(const[k,v]of Object.entries(fields))body.append(k,typeof v==='string'?v:JSON.stringify(v));if(evidence)body.append('files',new Blob(['%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF'],{type:'application/pdf'}),'proof.pdf');const r=await fetch(BASE+path,{method:'POST',headers:{Authorization:`Bearer ${T[who]}`},body});return {status:r.status,body:await r.json()};};
const decide=(who,id)=>call(who,'POST',`/supply/approvals/${id}/approve`,{});
const add=async(who,line,key)=>good(await call(who,'POST','/supply',row(line,key)),201);
let ob,borrowEntry;
// The P1 batch replaces the old JSON row endpoint with a preview-bound grouped import.
const headers='Entry Key,Recipient,Supply Date,Item Type,Serial or Stock Code,Quantity,Taken From,Source,Justification,Attachment File Names,Impact Assessment,Backdate Reason';
const sheet=(rows)=>headers+'\n'+rows.map(r=>r.join(',')).join('\n');
const importCall=async(who,phase,batchId,csv,previewToken='',ack=false)=>{const body=new FormData();body.append('sheet',new Blob([csv],{type:'text/csv'}),'import.csv');body.append('batchId',batchId);body.append('acknowledged',String(ack));if(previewToken)body.append('previewToken',previewToken);const r=await fetch(BASE+'/supply/import/'+phase,{method:'POST',headers:{Authorization:`Bearer ${T[who]}`},body});return {status:r.status,body:await r.json()};};
const importedRow=(key,code,qty,taken,source,note='',impact='')=>[key,String(B._id),dayKey(0),'part',code,qty,taken,source,note,'',impact,''];
await test('075 / 065–080: explicit grants, grouped preview, independent approval and replay',async()=>{
 const csv=sheet([importedRow('A','G',2,'','general_stock'),importedRow('B','A',5,String(A._id),'other_client','Urgent need')]);
 assert.equal((await importCall('staff','preview','staff-001',csv)).status,403);
 await h.User.updateMany({_id:{$in:[U.admin._id,U.staff._id]}},{$addToSet:{permissions:'supply:import'}});
 const staff=good(await importCall('staff','preview','staff-001',csv),200);assert.equal(staff.entries[0].errors.length,0);assert.ok(staff.entries[1].errors.length);
 assert.equal((await importCall('admin','confirm','admin-001',csv)).status,409);
 const preview=good(await importCall('admin','preview','admin-001',csv),200);assert.equal(preview.errors.length,0);assert.equal((await StoreItem.findById(other._id)).quantity,20);
 const r=good(await importCall('admin','confirm','admin-001',csv,preview.previewToken),200);assert.equal(r.counts['Awaiting approval'].entries,2);
 const repeated=good(await importCall('admin','confirm','admin-001',csv,preview.previewToken),200);assert.equal(repeated.entries.length,2);
 const id=r.entries.find(e=>e.key==='B').approvalId;assert.equal((await StoreItem.findById(other._id)).quantity,20);good(await decide('sa2',id),200);borrowEntry=(await Approval.findById(id)).subject;ob=await Obligation.findOne({originSupply:borrowEntry});assert.equal(ob.outstanding,5);assert.equal((await StoreItem.findById(other._id)).quantity,15);
 assert.equal(await h.Notification.countDocuments({recipient:U.admin._id,event:'supply_borrow_posted',dedupeKey:String(borrowEntry)}),1);
 const cancelled=good(await call('admin','POST','/supply/import/admin-001/cancel',{}),200);assert.equal(cancelled.counts.Posted.entries,1);assert.equal(cancelled.counts.Cancelled.entries,1);
});
await test('087 / 013: evidence and separate approval required; write-off reduces debt without receipts',async()=>{
 const before=await Movement.countDocuments({});const fields={obligationId:String(ob._id),quantity:2,stockTreatment:'debt_only',authorityType:'lender_consent',authorityReference:'Letter A',recoveryEvidence:'Recovery attempts A',financialReferenceApplicable:false,reason:'Documented loss'};
 assert.equal((await form('sa1','/supply/owed/write-off',fields,false)).status,422);assert.equal((await form('sa1','/supply/owed/write-off',{...fields,authorityReference:''})).status,422);
 assert.equal((await form('sa1','/supply/owed/write-off',{...fields,quantity:6})).status,409);
 const req=good(await form('sa1','/supply/owed/write-off',fields),201);assert.equal((await Obligation.findById(ob._id)).outstanding,5);assert.equal((await decide('sa1',req.approval._id)).status,403);good(await decide('sa2',req.approval._id),200);
 assert.equal((await Obligation.findById(ob._id)).outstanding,3);assert.equal(await Movement.countDocuments({}),before);assert.equal((await StoreItem.findById(other._id)).quantity,15);assert.equal(await Ledger.countDocuments({obligation:ob._id,type:'write_off',qtyChange:2}),1);
 const list=good(await call('admin','GET','/supply/obligations?status=all'),200);assert.equal(list.find(x=>x.id===String(ob._id)).settlementStatus,'Partially Settled');
});
await test('010 / 014: detailed owed and immutable, filtered ledger',async()=>{
 const list=good(await call('admin','GET','/supply/owed?detail=obligations'),200);assert.equal(list.find(x=>x.id===String(ob._id)).owed,3);
 assert.equal((await call('staff','GET','/supply/ledger')).status,403);
 const r=good(await call('admin','GET',`/supply/ledger?client=${A._id}&part=PN-1&type=write_off`),200);assert.equal(r.movements.length,1);assert.equal(r.movements[0].qtyChange,2);
 await assert.rejects(Ledger.updateOne({_id:r.movements[0]._id},{$set:{qtyChange:99}}),/permanent/);
 const approvals=good(await call('admin','GET',`/supply/ledger?client=${A._id}&type=approval`),200);assert.ok(approvals.approvals.some(a=>a.action==='supply.write_off.approve'));
});
await test('015: configured reminders, day boundaries, no duplicates or unauthorized contacts',async()=>{
 const settings={overdueDays:14,intervalDays:7,designatedSuperAdmin:String(U.sa2._id),borrowerContacts:[{client:String(B._id),user:String(U.borrower._id)}]};
 assert.equal((await call('admin','PUT','/supply/reminder-settings',settings)).status,403);good(await call('sa1','PUT','/supply/reminder-settings',settings),200);
 const start=new Date(ob.originalBorrowAt??ob.createdAt),at=d=>new Date(start.getTime()+d*86400000),count=(event,recipient,day)=>h.Notification.countDocuments({event,recipient,dedupeKey:`${ob._id}:${day}`});
 await remindObligations(at(13));assert.equal(await count('obligation_overdue',U.admin._id,14),0);
 for(const d of [14,14,21,28,30])await remindObligations(at(d));for(const d of [14,21,28])assert.equal(await count('obligation_overdue',U.admin._id,d),1);
 assert.equal(await count('obligation_escalation',U.borrower._id,30),1);assert.equal(await count('obligation_escalation',U.outsider._id,30),0);assert.equal(await count('obligation_escalation',U.sa2._id,30),1);
});
await test('019: approved batch independently rechecks items; failed item unchanged and successful item restored',async()=>{
 const a=await add('sa1',normal,'batch-a'),b=await add('sa1',normal,'batch-b');good(await decide('sa2',a.approval._id),200);good(await decide('sa2',b.approval._id),200);
 const items=[a,b].map(r=>({supplyId:r.supply._id,lineId:r.supply.lines[0]._id}));const fields={items,reasonType:'returned_goods',reason:'Returned items',restoreStock:true,confirmed:true};
 const preview=good(await call('sa1','POST','/supply/bulk-reversals/preview',fields),200);assert.ok(preview.items.every(x=>x.eligible));
 const batch=good(await form('sa1','/supply/bulk-reversals',fields),201);assert.equal((await Supply.findById(a.supply._id)).status,'posted');assert.equal((await decide('sa1',batch.approval._id)).status,403);
 // Competing pending individual request blocks one item after preview.
 good(await form('sa1',`/supply/${b.supply._id}/reversals`,{lineIds:[b.supply.lines[0]._id],reasonType:'returned_goods',reason:'Competing request',confirmed:true,restoreStock:true}),201);
 const before=(await StoreItem.findById(stock._id)).quantity;good(await decide('sa2',batch.approval._id),200);await processBatch(batch.approval._id);await processBatch(batch.approval._id);
 const final=await Approval.findById(batch.approval._id);assert.deepEqual(final.result.items.map(i=>i.status),['succeeded','failed']);assert.equal((await Supply.findById(a.supply._id)).status,'reversed');assert.equal((await Supply.findById(b.supply._id)).status,'posted');assert.equal((await StoreItem.findById(stock._id)).quantity,before+2);
});
await h.finish();

import SupplyLedger from "../../models/SupplyLedger.js";
import Obligation from '../../models/Obligation.js';
import SupplyReminderSettings from '../../models/SupplyReminderSettings.js';
import User from '../../models/User.js';
import Client from '../../models/Client.js';
import Notification from '../../models/Notification.js';
import { ELIGIBLE, notify } from '../../utils/notify.js';
import { todayKey, fail } from '../../utils/supplyRules.js';
import { calendarDaysBetween } from '../../utils/businessTime.js';
import { dueEvents } from '../../utils/supplyObligationRules.js';
import { runStockAtomic as runAtomic } from '../../utils/atomic.js';
import { audit, so } from './context.js';
import { isObjectIdString } from '../../utils/normalize.js';
export const getReminderSettings=async()=>await SupplyReminderSettings.findById('supply').lean() ?? {overdueDays:14,intervalDays:7,designatedSuperAdmin:null,borrowerContacts:[]};
export async function updateReminderSettings(input, actor) {
  if(actor.role!=='superadmin') throw fail(403,'SUPER_ADMIN_REQUIRED','Super Admin required.');
  const {overdueDays,intervalDays,designatedSuperAdmin,borrowerContacts}=input;
  if (![overdueDays,intervalDays].every(n=>Number.isSafeInteger(n)&&n>=1&&n<=3650)) throw fail(422,'INVALID_INTERVAL','Threshold and interval must be whole days from 1 to 3650.');
  if (designatedSuperAdmin && (!isObjectIdString(designatedSuperAdmin)||!await User.exists({_id:designatedSuperAdmin,role:'superadmin',...ELIGIBLE}))) throw fail(422,'INVALID_CONTACT','Designated Super Admin must be an active approved Super Admin.');
  if (!Array.isArray(borrowerContacts)||borrowerContacts.length>5000) throw fail(422,'INVALID_CONTACTS','Provide a contact mapping array (maximum 5000).');
  const seen=new Set();
  for(const c of borrowerContacts){
    if(!isObjectIdString(c.client)||!isObjectIdString(c.user)||seen.has(c.client)||!await Client.exists({_id:c.client})||!await User.exists({_id:c.user,...ELIGIBLE})) throw fail(422,'INVALID_CONTACT','Each client needs one explicitly authorized active contact, with valid IDs.');
    seen.add(c.client);
  }
  return runAtomic(async(session,undo,c)=>{
    if(!session) throw fail(503,'TRANSACTION_REQUIRED','Settings changes require database transactions.');
    const ctx={session,undo,step:c.step,actor};
    const before=await SupplyReminderSettings.findById('supply').session(session).lean();
    const after=await SupplyReminderSettings.findOneAndUpdate({_id:'supply'},{$set:{overdueDays,intervalDays,designatedSuperAdmin:designatedSuperAdmin||null,borrowerContacts}},{upsert:true,new:true,runValidators:true,...so(ctx)});
    await audit(ctx,'supply.reminders.configure','supply',{before,after:after.toObject()});
    return after;
  });
}
// Day-30 escalation goes to the designated Super Admin and the borrower's contact. When no valid
// designated Super Admin is configured it falls back to every active Super Admin, so an unconfigured
// system still escalates (it used to reach nobody). Absent or inactive borrower contacts are skipped.
export const escalationRecipients=({designated,designatedId,superAdminIds=[],contact,contactActive})=>[
  ...(designated&&designatedId?[designatedId]:superAdminIds),
  ...(contact&&contactActive?[contact]:[]),
];
export async function remindObligations(now=new Date()) {
  const config=await getReminderSettings();
  const admins=await User.find({role:{$in:['administrator','superadmin']},...ELIGIBLE}).select('_id role').lean();
  const superAdminIds=admins.filter(u=>u.role==='superadmin').map(u=>u._id);
  const designated=config.designatedSuperAdmin && await User.exists({_id:config.designatedSuperAdmin,role:'superadmin',...ELIGIBLE});
  const map=new Map((config.borrowerContacts??[]).map(c=>[String(c.client),c.user]));
  const active=new Set((await User.find({_id:{$in:[...map.values()]},...ELIGIBLE}).select('_id').lean()).map(u=>String(u._id)));
  const today=todayKey(now);
  for await(const ob of Obligation.find({status:'open',outstanding:{$gt:0}}).lean().cursor()) {
    let original=ob.originalBorrowAt??(!ob.legacy?ob.createdAt:null);
    if(!original && ob.originSupply){const rows=await SupplyLedger.find({relatedSupply:ob.originSupply,client:ob.sourceClient,serialNumber:ob.serialNumber,type:"borrowed_out"}).limit(2).lean();if(rows.length===1)original=rows[0].createdAt;}
    if(!original)continue; // historical age needs reconciliation, never use migration date
    const age=calendarDaysBetween(todayKey(new Date(original)),today);
    for(const e of dueEvents(age,config.overdueDays,config.intervalDays)) {
      const contact=map.get(String(ob.borrowerClient));
      const recipients=e.event==='obligation_overdue'?admins.map(u=>u._id):escalationRecipients({designated,designatedId:config.designatedSuperAdmin,superAdminIds,contact,contactActive:contact&&active.has(String(contact))});
      // No arbitrary fallback for absent or unauthorized contacts. Escalation is
      // retried when the administrator supplies the missing explicit mapping.
      if(!recipients.length) continue;
      const dedupeKey=`${ob._id}:${e.day}`;
      const already=await Notification.find({recipient:{$in:recipients},event:e.event,dedupeKey}).distinct('recipient');
      const remaining=recipients.filter(r=>!already.some(a=>String(a)===String(r)));
      if(!remaining.length)continue;
      await runAtomic(async(session,undo,c)=>{
        if(!session)throw fail(503,'TRANSACTION_REQUIRED','Obligation reminder delivery requires transactions.');
        const ctx={session,undo,step:c.step,actor:{id:null}};
        // Serialize against repayments, reversals and write-offs without changing movement dates.
        const active=await Obligation.updateOne({_id:ob._id,status:'open',outstanding:{$gt:0}},{$set:{reminderCheckedAt:now}},{...so(ctx),timestamps:false});
        if(!active.matchedCount)return;
        await notify(remaining,{type:'supply',event:e.event,dedupeKey,title:e.event==='obligation_escalation'?'Obligation resolution required':'Overdue stock obligation',message:`Obligation ${ob.refNo ?? ob._id} requires review. Contact the authorized Supply team to agree a resolution.`,link:'/supply',public:false},{session,strict:true});
      },{budgetMs:5000});
    }
  }
}

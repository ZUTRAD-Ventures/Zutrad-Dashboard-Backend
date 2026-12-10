import User from '../../models/User.js';
import StoreItem from '../../models/StoreItem.js';
import StockMovement from '../../models/StockMovement.js';
import {inSession} from './context.js';
import {ELIGIBLE} from '../../utils/notify.js';
import {enqueue} from '../../utils/outbox.js';
import {lowStockThreshold} from '../../models/itemTypes.js';
// One final balance per allocation and posting, not per line. The Store uses
// the same item-type threshold (legacy rule: <=2 for both types).
export async function lowStockNotices(ctx,ids,eventId){
  const movements=await inSession(StockMovement.find({_id:{$in:ids},machineAssignment:null}).sort({seq:1}).lean(),ctx);
  const final=new Map();for(const m of movements)final.set(String(m.storeItem),m);
  const items=await inSession(StoreItem.find({_id:{$in:[...final.keys()]}}).lean(),ctx);
  const recipients=(await inSession(User.find({...ELIGIBLE,role:{$in:['administrator','superadmin']},'settings.notifLowStock':{$ne:false}}).select('_id'),ctx)).map(u=>String(u._id));
  return items.filter(i=>i.quantity<=lowStockThreshold(i.itemType)).map(i=>({recipients,payload:{type:'supply',event:'store_low_stock',dedupeKey:`${eventId}:${i._id}`,title:'Low stock',message:`${i.machinePart} (${i.serialNumber}) has ${i.quantity} remaining.`,link:'/store',public:false}}));
}
export const enqueueLowStock=async(ctx,ids,eventId)=>enqueue(await lowStockNotices(ctx,ids,eventId),ctx);

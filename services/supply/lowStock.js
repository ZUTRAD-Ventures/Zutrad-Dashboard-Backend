import User from '../../models/User.js';
import StoreItem from '../../models/StoreItem.js';
import StockAllocation from '../../models/StockAllocation.js';
import StockMovement from '../../models/StockMovement.js';
import StoreSettings from '../../models/StoreSettings.js';
import {inSession,so} from './context.js';
import {ELIGIBLE} from '../../utils/notify.js';
import {enqueue} from '../../utils/outbox.js';
import {thresholdFor,isLowStock,lowStockTransition} from '../../utils/lowStock.js';
import {requireStockTransaction} from './allocationContract.js';
import {itemTypeOf} from '../../models/itemTypes.js';
// Use the shared Store thresholds and persisted crossing flag. Update inside the
// posting transaction; outbox delivery happens only after approval commits.
export async function lowStockNotices(ctx,ids,eventId){
  requireStockTransaction(ctx);
  const movements=await inSession(StockMovement.find({_id:{$in:ids},balanceScope:'available'}).lean(),ctx);
  const unique=[...new Set(movements.map(m=>String(m.allocation)))];
  const settings=await inSession(StoreSettings.findById('store').lean(),ctx)??{};
  const notices=[];
  for(const id of unique){
    const a=await inSession(StockAllocation.findById(id).lean(),ctx);
    if(!a)continue;
    const item=await inSession(StoreItem.findById(a.item).lean(),ctx);
    if(!item)continue;
    const threshold=thresholdFor(itemTypeOf(item.itemType)==='consumable'?'Consumable':'Part',settings);
    const transition=lowStockTransition(Boolean(a.lowStock?.flagged),isLowStock(a.quantity,threshold));
    if(transition==='none')continue;
    const entering=transition==='enter';
    const updated=await StockAllocation.findOneAndUpdate({_id:a._id,quantity:a.quantity,'lowStock.flagged':entering?{$ne:true}:true},{$set:{'lowStock.flagged':entering,'lowStock.since':entering?ctx.postedAt:null}},{new:true,timestamps:false,...so(ctx)});
    if(!updated||!entering)continue;
    const recipients=(await inSession(User.find({...ELIGIBLE,role:{$in:['administrator','superadmin']},'settings.notifLowStock':{$ne:false}}).select('_id'),ctx)).map(u=>String(u._id));
    notices.push({recipients,payload:{type:'store',event:'store_low_stock',dedupeKey:`${eventId}:${id}`,title:'Low stock',message:`${item.machinePart} (${item.serialNumber}) has ${a.quantity} remaining (threshold ${threshold}).`,link:'/store',public:false}});
  }
  return notices;
}
export const enqueueLowStock=async(ctx,ids,eventId)=>enqueue(await lowStockNotices(ctx,ids,eventId),ctx);

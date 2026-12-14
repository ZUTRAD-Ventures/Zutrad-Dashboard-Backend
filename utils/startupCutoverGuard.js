import {isHistoricalFlat} from './legacyHistory.js';
// Read-only, lightweight guard before Mongoose connects and creates indexes.
// A successful guard is NOT a migration or a full reconciliation. Run the
// standalone cutover assessment on a restored copy before deploying old data.
export async function legacyCutoverBlockers(db) {
  const names = new Set((await db.listCollections({}, {nameOnly:true}).toArray()).map(c=>c.name));
  const checks = [
    ['storeitems', {$or:[{quantity:{$exists:true}},{client:{$ne:null}},{itemType:{$nin:['Part','Consumable']}}]}, 'legacy catalog balance or item type'],
    ['machineassignments', {}, 'legacy machine assignments'],
    ['stockallocations', {$or:[{item:null},{ownerKey:null},{assignedQuantity:{$exists:false}}]}, 'incomplete stock allocation'],
    ['stockmovements', {$or:[{allocation:null},{quantityChange:{$exists:false}},{balanceBefore:{$exists:false}}]}, 'unreconciled stock movement'],
    ['obligations', {sourceAllocation:null}, 'unreconciled obligation'],
    ['supplyledgers', {$or:[{sourceAllocation:null},{obligation:null}]}, 'unreconciled debt event'],
  ];
  const blockers=[];
  for (const [collection, filter, label] of checks) {
    if(names.has(collection) && await db.collection(collection).findOne(filter,{projection:{_id:1}})) blockers.push(label);
  }
  if(names.has('supplies')) {
    const suspects = await db.collection('supplies').find({$or:[{'lines.0':{$exists:false}},{lines:{$elemMatch:{$or:[{storeAllocation:null},{storeItem:null}]}}}]}).toArray();
    if(suspects.some(s=>!isHistoricalFlat(s))) blockers.push('unreconciled supply line');
  }
  if(names.has('stockmovements') && (await db.collection('stockmovements').indexes()).some(i=>i.unique&&i.key?.seq===1&&Object.keys(i.key).length===1&&!i.sparse&&!i.partialFilterExpression)) blockers.push('legacy movement sequence index');
  if(names.has('supplyledgers') && (await db.collection('supplyledgers').indexes()).some(i=>i.name==='uniq_borrow_obligation_per_supply')) blockers.push('legacy borrow index');
  return blockers;
}
export async function assertStartupCutover(db) {
  const blockers=await legacyCutoverBlockers(db);
  if(blockers.length) throw new Error(`Unified cutover required before startup: ${blockers.join('; ')}. Run the read-only cutover assessment against a restored copy.`);
}

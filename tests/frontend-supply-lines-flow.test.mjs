// NFSR-SUP-021 (logic only): a new line inherits the previous line's type/source; study stopwatch format.
// The 3-minute target itself needs the moderated user study (see _development/USER_STUDY_PROTOCOL_021.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import {frontendModule} from './helpers/frontendPath.mjs';
const {newLine,nextLine,formatElapsed,MAX_LINES,lineProblems}=await frontendModule('scenes/supply/supply.lines.js');
test('first line has the defaults (Parts, General Stock)',()=>{const l=nextLine([]);assert.equal(l.itemType,'part');assert.equal(l.sourceKind,'general_stock');assert.equal(l.storeItemId,'');assert.equal(l.quantity,'');});
test('a new line copies item type, source and machine but never item/quantity/notes',()=>{
  const prev=newLine({itemType:'consumable',sourceKind:'machine',machineId:'m1',storeItemId:'s1',quantity:'3',transferNote:'why',impactAssessment:'x'});
  const n=nextLine([newLine(),prev]);
  assert.deepEqual([n.itemType,n.sourceKind,n.machineId],['consumable','machine','m1']);
  assert.deepEqual([n.storeItemId,n.quantity,n.transferNote,n.impactAssessment],['','','','']);
  assert.notEqual(n.key,prev.key);
});
test('five lines from one source need no source/type changes; validation still demands item and quantity',()=>{
  let lines=[newLine()];for(let i=0;i<4;i++)lines=[...lines,nextLine(lines)];
  assert.equal(lines.length,5);assert.ok(lines.length<=MAX_LINES);
  assert.ok(lines.every(l=>l.sourceKind==='general_stock'&&l.itemType==='part'));
  assert.equal(Object.keys(lineProblems(lines,[])).length,5);
});
test('formatElapsed',()=>{assert.equal(formatElapsed(161000),'2 min 41 s');assert.equal(formatElapsed(0),'0 min 0 s');assert.equal(formatElapsed(-5),'0 min 0 s');});

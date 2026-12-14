import test from 'node:test';
import assert from 'node:assert/strict';
import { dueEvents, obligationStatus } from '../utils/supplyObligationRules.js';
const reminder=day=>({event:'obligation_overdue',day});
const escalation={event:'obligation_escalation',day:30};
for(const [age,expected] of [[13,[]],[14,[reminder(14)]],[21,[reminder(21)]],[28,[reminder(28)]],[30,[reminder(28),escalation]],[35,[reminder(35),escalation]]]) test(`default reminder age ${age}`,()=>assert.deepEqual(dueEvents(age),expected));
test('configured intervals and catch-up',()=>assert.deepEqual(dueEvents(19,10,4),[reminder(18)]));
test('status is a projection of outstanding units, not physical receipts',()=>{
  assert.equal(obligationStatus({quantity:5,outstanding:5,status:'open'}),'Outstanding');
  assert.equal(obligationStatus({quantity:5,outstanding:3,status:'open'}),'Partially Settled');
  assert.equal(obligationStatus({quantity:5,outstanding:0,status:'settled'}),'Settled');
  assert.equal(obligationStatus({quantity:5,outstanding:0,status:'reversed'}),'Reversed');
});

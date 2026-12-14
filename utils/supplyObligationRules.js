export const obligationStatus = (ob) => ob.status==='reversed' ? 'Reversed' : ob.outstanding===0 ? 'Settled' : ob.outstanding<ob.quantity ? 'Partially Settled' : 'Outstanding';
// Return the most recent due reminder after an outage, and a separate escalation.
// Key by age day so repeated ticks and configuration changes cannot duplicate it.
export function dueEvents(age, overdue=14, interval=7) {
  if (!Number.isSafeInteger(age) || age<0) return [];
  const events=[];
  if(age>=overdue) events.push({event:'obligation_overdue',day:overdue+Math.floor((age-overdue)/interval)*interval});
  if(age>=30) events.push({event:'obligation_escalation',day:30});
  return events;
}

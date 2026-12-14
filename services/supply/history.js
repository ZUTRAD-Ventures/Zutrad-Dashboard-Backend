// Shared authorization and line filters for history and export. Staff scope is
// deliberately own-record only until management approves a client-scope matrix.
export const mayReadSupply = a => a.role === 'superadmin' || a.permissions?.includes('supply');
export const wideScope = a => a.role === 'superadmin' || (a.role === 'administrator' && mayReadSupply(a));
export const mayExport = a => mayReadSupply(a) && (wideScope(a) || a.permissions?.includes('supply:export'));
export const mayImport = a => mayReadSupply(a) && (a.role === 'superadmin' || a.permissions?.includes('supply:import'));
export const postedScope = a => ({ ...(wideScope(a) ? {} : {user:a.id}), $or:[{status:{$in:['posted','reversed']}},{status:{$exists:false}}] });
// Historical posted records and non-posted requests have different visibility.
// An Admin may see posted module records, but another user's unposted requests
// are reserved for the eligible Super Admin reviewers.
export const historyScope = a => !mayReadSupply(a) ? {_id:{$in:[]}} : a.role === 'superadmin' ? {} : wideScope(a)
  ? {$or:[{status:{$in:['posted','reversed']}},{status:{$exists:false}},{user:a.id}]}
  : {user:a.id};
export const effectiveLineStatus = (e,l) => (e.status??'posted') === 'posted' ? (l.status==='reversed'?'reversed':'posted') : e.status;
export const matchesHistoryStatus = (e,l,status) => {
  const actual=effectiveLineStatus(e,l);
  if (!status || status==='all') return true;
  if (status==='unposted') return !['posted','reversed'].includes(actual);
  return status.split(',').includes(actual);
};
export const canReadEntry = (a,e) => mayReadSupply(a) && (wideScope(a) || String(e.user?._id??e.user)===String(a.id)) && (['posted','reversed',undefined].includes(e.status) || a.role==='superadmin' || String(e.user?._id??e.user)===String(a.id));
const norm = v => String(v??'').trim().toLowerCase();
export function matchingLines(entry,q={}) {
  const date=String(entry.supplyDateKey||entry.supplyDate||'').slice(0,10);
  if(q.recipient && q.recipient!=='all' && String(entry.client?._id??entry.client?.id??entry.client)!==q.recipient) return [];
  if(q.from && date<q.from || q.to && date>q.to) return [];
  if(q.entryStatus && q.entryStatus!=='all' && entry.displayStatus!==q.entryStatus) return [];
  return (entry.lines??[]).filter(l=>{
    const text=[l.goodsSupplied,l.stockCode,l.serialNumber,l.partNumber,entry.client?.companyName,`${entry.user?.firstName??""} ${entry.user?.surname??""}`,l.sourceMachineSerial,l.takenFrom?.companyName].map(norm).join(' ');
    return (!q.search||text.includes(norm(q.search))) && (!q.itemType||q.itemType==='all'||l.itemType===q.itemType) && (!q.source||q.source==='all'||l.sourceKind===q.source) && matchesHistoryStatus(entry,l,q.status);
  });
}
export function filteredHistory(entries,q){return entries.flatMap(e=>{const lines=matchingLines(e,q);return lines.length?[{...e,lines}]:[];});}
export function csvHistory(entries,scope="Authorized supply history"){
  const heads=['Entry ID','Reference','Line ID','Item type','Status','Entry status','Goods','Stock code','Part number','Serial','Quantity','Recipient','Source','Supply date','Actor','Approval ID','Approval status','Reviewer','Posting time','Attachment count','Scope'];
  const cell=v=>{const s=String(v??'');return '"'+(/^[\s]*[=+\-@\t\r]/.test(s)?"'"+s:s).replace(/"/g,'""')+'"';};
  const name=u=>u?`${u.firstName??''} ${u.surname??''}`.trim():'';
  const rows=entries.flatMap(e=>e.lines.map(l=>[e._id,e.refNo,l._id,l.itemType,effectiveLineStatus(e,l),e.displayStatus,l.goodsSupplied,l.stockCode,l.partNumber,l.serialNumber,l.quantity,e.client?.companyName,l.sourceKind,e.supplyDateKey||e.supplyDate,name(e.user),e.approval?._id??e.approval,e.approval?.status,name(e.approval?.decidedBy),e.postedAt,e.attachments?.length??0,scope]));
  return [heads,...rows].map(r=>r.map(cell).join(',')).join('\r\n');
}
// GET /supply without ?status keeps the answer older screens (Dashboard, Profile, Notifications)
// were built on: entries that are Posted. Reversed entries come back only when asked for
// (status=all, used by the Supply page, or an explicit filter). Entries saved before approvals
// existed have no status and count as posted.
export const legacyDefaultEntries = (entries, query = {}) =>
  query.status === undefined ? entries.filter(e => (e.status ?? 'posted') === 'posted') : entries;
// JSON exports preserve full entries, even when a line filter selected them.
export const fullMatchingEntries = (entries,q) => entries.filter(e=>matchingLines(e,q).length>0);

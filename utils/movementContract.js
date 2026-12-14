// Shared Store/Supply movement contract. Store's allocation fields are canonical;
// Supply's kind/seq/approval fields are required provenance for approved postings.
export const SUPPLY_MOVEMENT_TYPES = Object.freeze({
  supply_out: 'supply_issue',
  supply_reversal_in: 'supply_reversal_in',
  repayment_receipt_in: 'repayment_receipt_in',
  repayment_transfer_out: 'repayment_transfer_out',
  repayment_transfer_in: 'repayment_transfer_in',
  settlement_reversal_out: 'settlement_reversal_out',
  settlement_reversal_in: 'settlement_reversal_in',
});
export const MOVEMENT_KINDS = Object.freeze([...Object.keys(SUPPLY_MOVEMENT_TYPES), 'manual_adjustment']);
const same = (a,b) => String(a ?? '') === String(b ?? '');
const supplyTypes = new Set(Object.values(SUPPLY_MOVEMENT_TYPES));
export function movementProblems(row) {
  const errors = {};
  for (const field of ['quantityChange','balanceBefore','balanceAfter']) {
    if (!Number.isSafeInteger(row[field])) errors[field] = 'Movement quantities must be safe integers.';
  }
  if (row.balanceBefore < 0) errors.balanceBefore = 'Balance cannot be negative.';
  if (row.balanceAfter < 0 || row.balanceBefore + row.quantityChange !== row.balanceAfter) errors.balanceAfter = 'Movement balanceAfter must equal balanceBefore plus quantityChange and be nonnegative.';
  if (row.ownerType === 'general' && row.ownerId != null) errors.ownerId = 'General stock cannot reference a client.';
  if (row.ownerType === 'client' && !row.ownerId) errors.ownerId = 'Client stock requires an owner.';
  if (row.kind === 'manual_adjustment') errors.kind = 'Legacy direct edits are read-only; use an approved Store adjustment.';
  if (row.kind || supplyTypes.has(row.movementType)) {
    if (!Object.hasOwn(SUPPLY_MOVEMENT_TYPES, row.kind) || SUPPLY_MOVEMENT_TYPES[row.kind] !== row.movementType) errors.kind = 'Supply kind must match its canonical movement type.';
    for (const f of ['item','allocation','storeItem','serialNumber','postedAt','approval','initiatedBy','approvedBy']) if (!row[f]) errors[f] = 'Approved Supply movement requires this field.';
    if (!Number.isSafeInteger(row.seq) || row.seq < 1) errors.seq = 'Supply sequence must be a positive safe integer.';
    if (!same(row.item,row.storeItem)) errors.storeItem = 'Supply catalog identity must match item.';
    if (row.delta !== row.quantityChange) errors.delta = 'Supply delta must equal quantityChange.';
    if (row.initiatedBy && row.approvedBy && same(row.initiatedBy,row.approvedBy)) errors.approvedBy = 'Supply posting requires a different approver.';
    if (row.kind === 'supply_out' || row.kind === 'supply_reversal_in') {
      if (!row.supply || !row.supplyLine || !same(row.supply,row.relatedSupply)) errors.supplyLine = 'Supply movement must identify its entry and line.';
    } else if (!row.obligation) errors.obligation = 'Repayment and settlement reversal require an obligation.';
    const debit = row.kind?.endsWith('_out');
    if (debit ? !(row.quantityChange < 0) : !(row.quantityChange > 0)) errors.quantityChange = 'Movement sign must match the Supply kind.';
    if (row.machineAssignment && (row.balanceScope !== 'assigned' || !same(row.machineAssignment,row.assignment))) errors.machineAssignment = 'Machine Supply must link the canonical assigned-stock movement.';
    if (row.balanceScope === 'assigned' && (!row.machineAssignment || !row.machine?.machineId)) errors.assignment = 'Assigned Supply requires the machine assignment and machine identity.';
  }
  return errors;
}

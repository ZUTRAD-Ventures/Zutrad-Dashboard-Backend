// A narrow exception for archived pre-approval flat entries, not new supplies.
export const HISTORY_MODE = 'legacy-flat-history-v1';
export const isHistoricalFlat = s => s?.legacyCutover?.mode === HISTORY_MODE &&
  s.legacyCutover.migratedAt instanceof Date && !Number.isNaN(+s.legacyCutover.migratedAt) &&
  s.status === 'posted' && !s.approval && !s.lines?.length &&
  !!s.client && !!s.user && typeof s.goodsSupplied === 'string' && !!s.goodsSupplied.trim() &&
  Number.isSafeInteger(s.quantity) && s.quantity > 0 && s.supplyDate instanceof Date && !Number.isNaN(+s.supplyDate);

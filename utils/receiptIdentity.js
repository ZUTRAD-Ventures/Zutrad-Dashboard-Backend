import {normalizeSerial, exactCI} from './normalize.js';
// A receipt reference identifies a physical receipt line, not an invoice header.
// Trim, upper-case AND collapse internal whitespace runs, so " grn  77 " and "GRN 77" are one receipt line (NFSR-SUP-001/FSR-SUP-012 duplicate check).
export const canonicalReceipt = value => normalizeSerial(value).replace(/\s+/g,' ');
export const receiptLookup = value => ({$or:[{receiptReference:canonicalReceipt(value)},{receiptReference:exactCI(value)},{supplyReceiptReference:exactCI(value)}]});

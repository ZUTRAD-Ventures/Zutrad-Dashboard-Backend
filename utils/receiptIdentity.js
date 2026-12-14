import {normalizeSerial, exactCI} from './normalize.js';
// A receipt reference identifies a physical receipt line, not an invoice header.
export const canonicalReceipt = value => normalizeSerial(value);
export const receiptLookup = value => ({$or:[{receiptReference:canonicalReceipt(value)},{receiptReference:exactCI(value)},{supplyReceiptReference:exactCI(value)}]});

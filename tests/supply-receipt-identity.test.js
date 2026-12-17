import test from 'node:test';
import assert from 'node:assert/strict';
import {canonicalReceipt,receiptLookup} from '../utils/receiptIdentity.js';
test('receipt identity ignores case, outer and repeated inner whitespace (found by supply-fsr FSR-SUP-012)',()=>{
  assert.equal(canonicalReceipt(' grn  77 '),'GRN 77');
  assert.equal(canonicalReceipt('GRN\t77'),'GRN 77');
  assert.equal(canonicalReceipt(' grn  77 '),canonicalReceipt('GRN 77'));
  assert.equal(canonicalReceipt(' inv-12/01 '),'INV-12/01');
  assert.notEqual(canonicalReceipt('INV-12/01'),canonicalReceipt('INV-12/02'));
  assert.equal(receiptLookup('GRN 77').$or[0].receiptReference,'GRN 77');
});

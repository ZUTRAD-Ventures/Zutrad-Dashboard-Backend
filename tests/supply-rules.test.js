// Unit tests for the pure Supply rules (no database). FSR-SUP ids are in the names.
import test from "node:test";
import assert from "node:assert/strict";
import {
  classifySupplyDate, checkText, parseQuantity, isSamePart, approverProblem, sumByItem, receiptKey, allocateFifo, entryStatusFromLines, todayKey,
} from "../utils/supplyRules.js";

const NOW = new Date("2026-12-07T10:00:00Z"); // 11:00 in Lagos
const key = (n) => { const d = new Date(Date.UTC(2026, 11, 7 + n)); return d.toISOString().slice(0, 10); };

test("FSR-SUP-003: today and 30 days ago need no backdate reason", () => {
  assert.deepEqual(classifySupplyDate(key(0), NOW), { ok: true, key: key(0), today: key(0), daysAgo: 0, needsBackdateEvidence: false });
  const r = classifySupplyDate(key(-30), NOW);
  assert.equal(r.ok, true); assert.equal(r.daysAgo, 30); assert.equal(r.needsBackdateEvidence, false);
});
test("FSR-SUP-003: 31 days ago needs a reason and evidence", () => {
  const r = classifySupplyDate(key(-31), NOW);
  assert.equal(r.ok, true); assert.equal(r.needsBackdateEvidence, true);
});
test("FSR-SUP-003: a future date is rejected", () => {
  const r = classifySupplyDate(key(1), NOW);
  assert.equal(r.ok, false); assert.equal(r.code, "FUTURE_DATE");
});
test("FSR-SUP-003: 'today' is the Africa/Lagos day, not the UTC day", () => {
  const lateUtc = new Date("2026-12-07T23:30:00Z"); // already 00:30 on 8 December in Lagos
  assert.equal(todayKey(lateUtc), "2026-12-08");
  assert.equal(classifySupplyDate("2026-12-08", lateUtc).ok, true);
  assert.equal(classifySupplyDate("2026-12-09", lateUtc).code, "FUTURE_DATE");
  const earlyUtc = new Date("2026-12-07T22:59:00Z"); // 23:59 on 7 December in Lagos
  assert.equal(classifySupplyDate("2026-12-08", earlyUtc).code, "FUTURE_DATE");
});
test("FSR-SUP-003: only a plain YYYY-MM-DD date is accepted", () => {
  for (const bad of ["", "2026-13-01", "2026-02-30", "07/12/2026", "2026-12-07T23:30:00Z", 20261207, null, {}, []]) {
    assert.equal(classifySupplyDate(bad, NOW).ok, false, String(JSON.stringify(bad)));
  }
});
test("FSR-SUP-003/006/016: reasons are 3 to 500 characters of plain text", () => {
  assert.equal(checkText("ab", "Reason").ok, false);
  assert.equal(checkText("abc", "Reason").ok, true);
  assert.equal(checkText("x".repeat(500), "Reason").ok, true);
  assert.equal(checkText("x".repeat(501), "Reason").ok, false);
  assert.equal(checkText("   ab   ", "Reason").ok, false, "length is measured after trimming");
  for (const bad of [undefined, null, 123, { $ne: "" }, ["abc"]]) assert.equal(checkText(bad, "Reason").ok, false);
});
test("FSR-SUP-011: quantities are positive whole numbers", () => {
  assert.equal(parseQuantity(3), 3); assert.equal(parseQuantity("3"), 3);
  for (const bad of [0, -1, 1.5, "1.5", "", "abc", null, undefined, NaN, Infinity, {}, [], 1e12]) assert.equal(parseQuantity(bad), null, String(bad));
});
test("FSR-SUP-005/006/011/016/017: only a different Super Admin may decide", () => {
  assert.equal(approverProblem({ requestedBy: "a", actorId: "b", actorRole: "superadmin" }), null);
  assert.equal(approverProblem({ requestedBy: "a", actorId: "a", actorRole: "superadmin" }).body.code, "SELF_APPROVAL");
  assert.equal(approverProblem({ requestedBy: "a", actorId: "b", actorRole: "administrator" }).body.code, "SUPER_ADMIN_REQUIRED");
});
test("FSR-SUP-004: lines for the same store row are added together", () => {
  const m = sumByItem([{ storeItem: "x", quantity: 2 }, { storeItem: "y", quantity: 1 }, { storeItem: "x", quantity: 3 }]);
  assert.equal(m.get("x"), 5); assert.equal(m.get("y"), 1);
});
test("FSR-SUP-011: part identity for internal repayments needs a matching part number", () => {
  assert.equal(isSamePart({ partNumber: "pr-1 " }, { partNumber: "PR-1" }), true);
  assert.equal(isSamePart({ partNumber: "" }, { partNumber: "" }), false);
  assert.equal(isSamePart({ partNumber: "A" }, { partNumber: "B" }), false);
});
test("FSR-SUP-012: receipt keys ignore case and spacing but not the part", () => {
  assert.equal(receiptKey(" rc  001 ", "i1"), receiptKey("RC 001", "i1"));
  assert.notEqual(receiptKey("RC 001", "i1"), receiptKey("RC 001", "i2"));
});
test("FSR-SUP-007: legacy settlements are applied to the oldest borrow first", () => {
  const out = allocateFifo([{ id: 1, quantity: 3 }, { id: 2, quantity: 4 }], 5);
  assert.deepEqual(out.map((o) => o.outstanding), [0, 2]);
});
test("FSR-SUP-016: an entry is Reversed only when every line is", () => {
  assert.equal(entryStatusFromLines([{ status: "reversed" }, { status: "posted" }]), "posted");
  assert.equal(entryStatusFromLines([{ status: "reversed" }, { status: "reversed" }]), "reversed");
});

// ── rules added when the lines / consumables update was merged (FSR-SUP-018, 033, 035, 036, 039) ──
import { stockLineErrors, stockIdentityKey } from "../utils/supplyRules.js";
import { isProtectedPath, LINE_STATE_FIELDS } from "../models/Supply.js";
import { ITEM_TYPES, itemTypeOf } from "../models/itemTypes.js";

test("FSR-SUP-039: lines on one store row are summed and EACH failing line gets its own error", () => {
  const items = new Map([["a", { quantity: 10, serialNumber: "S1" }]]);
  const line = (quantity, storeItem = "a") => ({ storeItem, quantity });
  assert.deepEqual(stockLineErrors([line(6), line(6)], items).map((e) => e.line), [0, 1]);
  assert.equal(stockLineErrors([line(5), line(5)], items).length, 0);
  assert.deepEqual(stockLineErrors([line(6), line(1, "gone"), line(6)], items).map((e) => [e.line, e.code]), [[0, "INSUFFICIENT_STOCK"], [1, "PART_NOT_FOUND"], [2, "INSUFFICIENT_STOCK"]]);
});

test("FSR-SUP-035: only parts carry a part number; a new kind of item is one entry in itemTypes.js", () => {
  assert.equal(ITEM_TYPES.part.hasPartNumber, true);
  assert.equal(ITEM_TYPES.consumable.hasPartNumber, false);
  assert.equal(itemTypeOf(undefined), "part", "records saved before item types existed are parts");
});

test("repayment matching: parts by part number, consumables by description + machine, never an empty key", () => {
  assert.equal(stockIdentityKey({ partNumber: " pn-1 " }), stockIdentityKey({ partNumber: "PN-1", itemType: "part" }));
  assert.equal(stockIdentityKey({ partNumber: "" }), "", "a part without a part number cannot be matched");
  assert.equal(stockIdentityKey({ itemType: "consumable", machinePart: "Ink X", machine: "Savema" }), stockIdentityKey({ itemType: "consumable", goodsSupplied: " ink  x ", machine: "SAVEMA" }));
  assert.notEqual(stockIdentityKey({ itemType: "consumable", machinePart: "Ink X", machine: "Savema" }), stockIdentityKey({ itemType: "consumable", machinePart: "Ink X", machine: "Sojet" }));
  assert.equal(isSamePart({ itemType: "consumable", machinePart: "Ink X" }, { partNumber: "Ink X" }), false, "a part and a consumable are never the same stock");
});

test("FSR-SUP-018: identity paths are locked; only state paths may change after creation", () => {
  for (const p of ["client", "supplyDate", "supplyDateKey", "attachments", "lines", "lines.0", "lines.0.quantity", "lines.2.serialNumber", "lines.0.itemType", "lines.0.partNumber", "goodsSupplied", "quantity", "takenFrom"]) {
    assert.equal(isProtectedPath(p), true, p);
  }
  for (const p of ["status", "postedAt", "approval", "replacedBy", "replacementActive", ...LINE_STATE_FIELDS.map((f) => `lines.1.${f}`)]) {
    assert.equal(isProtectedPath(p), false, p);
  }
});

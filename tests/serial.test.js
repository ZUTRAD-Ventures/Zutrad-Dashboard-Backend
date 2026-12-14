import test from "node:test";
import assert from "node:assert/strict";
import {
  allocateSerialSequence, checkSerialForMachine, formatSerial, isCanonicalSerial, parseSerial, prefixForMachine, SerialError,
} from "../utils/serialFormat.js";
import { MACHINE_REGISTRY, MACHINE_TYPES } from "../config/machineTypes.js";

// ── FSR-STO-037 format ─────────────────────────────────────────────────────
test("serials are zero-padded to four digits", () => {
  assert.equal(formatSerial("MC", 1), "MC-0001");
  assert.equal(formatSerial("MC", 42), "MC-0042");
  assert.equal(formatSerial("MC", 9999), "MC-9999");
});
test("the record after MC-9999 receives MC-10000 (no extra padding, no overflow)", () => {
  assert.equal(formatSerial("MC", 10000), "MC-10000");
  assert.equal(formatSerial("SVM", 123456), "SVM-123456");
});
test("sequence numbers below 1 or not whole are refused", () => {
  for (const bad of [0, -1, 1.5, NaN, "7", Number.MAX_SAFE_INTEGER + 2]) assert.throws(() => formatSerial("MC", bad), SerialError);
});
test("parseSerial accepts only the canonical form", () => {
  assert.deepEqual(parseSerial("MC-0042"), { prefix: "MC", seq: 42, serial: "MC-0042" });
  assert.equal(parseSerial("MC-10000").seq, 10000);
  for (const bad of ["MC-42", "MC-00042", "MC-0000", "mc-0042", "MC0042", "XX-0001", "MC-0042 ", "MC-", "MC-12a4", "", null, undefined, 42, "MC-" + "9".repeat(16)]) {
    assert.equal(parseSerial(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
  assert.equal(isCanonicalSerial("BC-0001"), true);
});

// ── FSR-STO-038 prefixes ───────────────────────────────────────────────────
test("each machine type maps to its own prefix", () => {
  const expected = { "Macsa ID": "MC", BestCode: "BC", Sojet: "SJ", Savema: "SVM", HITACHI: "HT", EIDOS: "ED", "MARKEM IMARJE": "MI" };
  for (const [machine, prefix] of Object.entries(expected)) assert.equal(prefixForMachine(machine), prefix);
  assert.equal(prefixForMachine("macsa id"), "MC"); // any casing
  assert.equal(prefixForMachine("Unknown"), null);
  assert.equal(new Set(MACHINE_REGISTRY.map((m) => m.prefix)).size, MACHINE_TYPES.length); // no two machines share a prefix
});

// ── FSR-STO-047 import retention ───────────────────────────────────────────
test("an imported serial is kept when it matches the format and the machine prefix", () => {
  assert.equal(checkSerialForMachine("MC-0120", "Macsa ID"), "MC-0120");
  assert.equal(checkSerialForMachine(" mc-0120 ", "Macsa ID"), "MC-0120"); // trimmed + upper-cased, same value
});
test("an imported serial with the wrong prefix or format is refused with a reason", () => {
  assert.throws(() => checkSerialForMachine("BC-0120", "Macsa ID"), (e) => e.code === "SERIAL_PREFIX_MISMATCH");
  assert.throws(() => checkSerialForMachine("MC-120", "Macsa ID"), (e) => e.code === "SERIAL_FORMAT");
  assert.throws(() => checkSerialForMachine("SN-1001", "Macsa ID"), (e) => e.code === "SERIAL_FORMAT");
  assert.throws(() => checkSerialForMachine("MC-0120", "Nope"), (e) => e.code === "SERIAL_MACHINE_UNKNOWN");
});

// ── FSR-STO-039/040/046 allocation ─────────────────────────────────────────
// A tiny in-memory stand-in for the atomic counter and the reservation table.
const fakeStore = (start = 0, taken = []) => {
  let seq = start;
  const used = new Set(taken);
  return {
    claimBlock: async (n) => { seq += n; return seq; },
    findTaken: async (list) => list.filter((s) => used.has(s)),
    issue: (list) => list.forEach((s) => used.add(s)),
    get seq() { return seq; },
  };
};

test("with the Macsa sequence at 41 the next Macsa serial is MC-0042 and Savema is untouched", async () => {
  const macsa = fakeStore(41);
  const savema = fakeStore(7);
  const [next] = await allocateSerialSequence({ prefix: "MC", count: 1, ...macsa });
  assert.equal(next, "MC-0042");
  assert.equal(savema.seq, 7);
});
test("parts and consumables share one sequence per prefix (same counter, no gaps)", async () => {
  const macsa = fakeStore(41);
  const a = await allocateSerialSequence({ prefix: "MC", count: 1, ...macsa }); // a part
  const b = await allocateSerialSequence({ prefix: "MC", count: 1, ...macsa }); // a consumable
  assert.deepEqual([a[0], b[0]], ["MC-0042", "MC-0043"]);
});
test("simultaneous saves never receive the same serial", async () => {
  const store = fakeStore(0);
  const results = await Promise.all(Array.from({ length: 50 }, () => allocateSerialSequence({ prefix: "BC", count: 1, ...store })));
  const serials = results.flat();
  assert.equal(new Set(serials).size, 50);
});
test("a block allocation is consecutive and in order", async () => {
  const store = fakeStore(9998);
  const serials = await allocateSerialSequence({ prefix: "MC", count: 3, ...store });
  assert.deepEqual(serials, ["MC-9999", "MC-10000", "MC-10001"]);
});
test("serials already in use (imported, or kept after the record was archived/deleted) are never reissued", async () => {
  const store = fakeStore(41, ["MC-0042", "MC-0044"]);
  const serials = await allocateSerialSequence({ prefix: "MC", count: 3, ...store });
  assert.deepEqual(serials, ["MC-0043", "MC-0045", "MC-0046"]);
});
test("allocation gives up with a clear error instead of looping forever", async () => {
  const everything = { claimBlock: async () => 100, findTaken: async (l) => l };
  await assert.rejects(allocateSerialSequence({ prefix: "MC", count: 1, ...everything }), (e) => e.code === "SERIAL_ALLOCATION_FAILED");
});
test("count must be a positive whole number", async () => {
  await assert.rejects(allocateSerialSequence({ prefix: "MC", count: 0, ...fakeStore() }), SerialError);
});

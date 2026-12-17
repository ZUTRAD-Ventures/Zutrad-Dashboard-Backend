import test from "node:test";
import assert from "node:assert/strict";
import { createDuplicateProbe } from "../services/supply/duplicateWarnings.js";

const signature = (lines) => lines.map((l) => `${l.storeAllocation}|${l.machineAssignment ?? ""}|${l.quantity}`).sort().join(";");
const L = (a, q = 1) => [{ storeAllocation: a, quantity: q }];

test("500 entries -> at most 3 queries (chunk 200), same warning rule as before", async () => {
  const calls = [];
  const store = { find: async (pairs) => { calls.push(pairs.length); return [{ client: "c7", supplyDateKey: "2026-12-01", lines: L("a7") }]; } };
  const probe = createDuplicateProbe(signature, store);
  const entries = [];
  for (let i = 0; i < 500; i++) { const e = { warning: false }; entries.push(e); probe.add(e, `c${i}`, "2026-12-01", L(`a${i}`)); }
  await probe.resolve();
  assert.equal(probe.stats.queries, 3);
  assert.equal(entries.filter((e) => e.warning).length, 1);
  assert.equal(entries[7].warning, true);
});

test("same client/date but different lines or quantity -> no warning; no probes -> no query", async () => {
  const store = { find: async () => [{ client: "c1", supplyDateKey: "d", lines: L("a", 2) }] };
  const probe = createDuplicateProbe(signature, store);
  const e1 = { warning: true }, e2 = { warning: false };
  probe.add(e1, "c1", "d", L("a", 1)); probe.add(e2, "c1", "d", L("a", 2));
  await probe.resolve();
  assert.equal(e1.warning, false); assert.equal(e2.warning, true);
  const empty = createDuplicateProbe(signature, { find: async () => { throw new Error("must not query"); } });
  await empty.resolve(); assert.equal(empty.stats.queries, 0);
});

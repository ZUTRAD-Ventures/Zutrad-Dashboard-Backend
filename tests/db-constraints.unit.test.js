// NFSR-STO-002 shape tests (no database). The DB behaviour is in tests/nfsr-sto-constraints.integration.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { buildValidators, applyDbConstraints } from "../utils/dbConstraints.js";

test("validators cover every stock balance field", () => {
  const v = buildValidators();
  assert.deepEqual(Object.keys(v).sort(), ["partassignments", "serialreservations", "stockallocations", "stockmovements", "storeitems"]);
  for (const f of ["quantity", "assignedQuantity"]) assert.equal(v.stockallocations.properties[f].minimum, 0);
  assert.equal(v.stockallocations.properties.quantity.multipleOf, 1);
  assert.equal(v.stockmovements.properties.balanceAfter.minimum, 0);
  assert.equal(v.stockmovements.properties.quantityChange.minimum, undefined, "signed change may be negative");
});
test("applyDbConstraints issues collMod (moderate, error) per collection and creates missing ones", async () => {
  const calls = [], created = [];
  const db = { listCollections: () => ({ toArray: async () => [] }), createCollection: async (n) => created.push(n), command: async (c) => calls.push(c) };
  const applied = await applyDbConstraints(db);
  assert.equal(applied.length, 5); assert.equal(created.length, 5);
  assert.ok(calls.every((c) => c.validationLevel === "moderate" && c.validationAction === "error" && c.validator.$jsonSchema));
});

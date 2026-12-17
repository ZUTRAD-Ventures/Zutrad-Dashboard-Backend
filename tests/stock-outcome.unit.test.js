// NFSR-STO-006 unit tests (no database): node --test tests/stock-outcome.unit.test.js
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { OUTCOMES, withOutcome, failedBody, OUTCOME_TEXT } from "../utils/stockOutcome.js";

test("only 'committed' reports committed:true", () => {
  for (const o of Object.values(OUTCOMES)) assert.equal(withOutcome({ status: "x" }, o).committed, o === "committed");
});
test("failure bodies say nothing was committed and keep the message", () => {
  const b = failedBody("boom", { code: "X" });
  assert.deepEqual([b.outcome, b.committed, b.message, b.code], ["failed", false, "boom", "X"]);
});
test("every outcome has distinct screen text and pending text says no stock changed", () => {
  assert.equal(new Set(Object.values(OUTCOME_TEXT)).size, 4);
  assert.match(OUTCOME_TEXT.pending_review, /no stock has changed/i);
});
test("routes answer with the right outcome (source check)", () => {
  const s = fs.readFileSync(new URL("../routes/store.js", import.meta.url), "utf8");
  assert.match(s, /withOutcome\(await StockOperationRequest\.create[\s\S]*?PENDING_REVIEW/);
  assert.match(s, /withOutcome\(result, OUTCOMES\.COMMITTED\)/);
  assert.match(s, /withOutcome\(updated, OUTCOMES\.REJECTED\)/);
  assert.match(s, /outcome: OUTCOMES\.FAILED/);
  // success is sent only after the atomic block returned
  assert.ok(s.indexOf("}, { budgetMs: 15000 });") < s.indexOf("withOutcome(result, OUTCOMES.COMMITTED)"));
});

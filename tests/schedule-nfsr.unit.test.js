// NFSR-SCH-011 Maintainability and testability.
// Fast tests that need NO database: input validation (NFSR-SCH-008), the
// append-only guard (NFSR-SCH-009), reminder keys (NFSR-SCH-007), the time budget
// (NFSR-SCH-004) and a check that every NFSR-SCH requirement is covered by a test
// whose name carries its id.
//   node --test tests/schedule-nfsr.unit.test.js
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";

const here = path.dirname(fileURLToPath(import.meta.url));
const V = await import("../utils/scheduleValidation.js");
const { reminderCycle, overdueKey, WEEK_MS } = await import("../jobs/overdueNotifications.js");
const { default: immutableRecords, ImmutableRecordError } = await import("../utils/immutableRecords.js");
const { buildItems, opsFor } = await import("../utils/notify.js");
const { armFault, maybeFail } = await import("../utils/faultInjection.js");

test("NFSR-SCH-008: validators refuse anything that is not plain text, with a clear message", () => {
  for (const bad of [{ $ne: null }, 5, ["abc"], null, undefined, true]) {
    assert.match(V.checkTitle(bad).error, /must be text/i);
    assert.ok(V.checkDue(bad).error);
    assert.ok(V.checkReason(bad).error);
  }
  assert.match(V.readOptionalText({ a: 1 }, 10, "Description").error, /Description must be text/);
  assert.equal(V.readOptionalText(undefined, 10, "D").value, "");
  assert.equal(V.checkTitle("  Hello there ").value, "Hello there");
  assert.ok(V.checkTitle("ab").error); assert.ok(V.checkTitle("x".repeat(500)).error);
  assert.ok(V.checkDue("2001-01-01").error, "past dates refused");
  assert.ok(V.checkDue("2030-02-31").error, "impossible dates refused");
  assert.ok(V.checkReason("no").error);
});

test("NFSR-SCH-008: only title, description, due date and assignee (plus the reason/version/confirm flags) are accepted in a correction", () => {
  assert.deepEqual(V.forbiddenCorrectionFields({ title: "x", reason: "r", baseVersion: 1, confirmDuplicate: true, confirmNonWorkingDay: true, description: "d", dueDate: "x", assignedTo: "y" }), []);
  assert.deepEqual(V.forbiddenCorrectionFields({ title: "x", status: "completed", createdBy: "1", completedAt: "now", archivedAt: "x" }).sort(), ["archivedAt", "completedAt", "createdBy", "status"]);
  assert.equal(V.isPlainObject([]), false); assert.equal(V.isPlainObject(null), false); assert.equal(V.isPlainObject({}), true);
});

test("NFSR-SCH-009: append-only plugin refuses every kind of update and delete", async () => {
  const s = new mongoose.Schema({ a: String });
  s.plugin(immutableRecords, { name: "Test" });
  const M = mongoose.model("ImmutableUnitTest", s);
  const doc = new M({ a: "x" }); doc.isNew = false;
  for (const op of [() => M.updateOne({}, { a: "y" }), () => M.deleteMany({}), () => M.findOneAndUpdate({}, { a: "y" }), () => M.replaceOne({}, { a: "y" }),
    () => M.findOneAndDelete({}), () => doc.save(), () => doc.deleteOne(), () => M.bulkWrite([{ deleteOne: { filter: {} } }])]) {
    await assert.rejects(op(), ImmutableRecordError);
  }
});

test("NFSR-SCH-007: reminder cycles and keys are deterministic - one per task, deadline version and week", () => {
  const dl = new Date("2026-03-01T22:59:59Z");
  const at = (days) => new Date(dl.getTime() + days * 86400000);
  assert.equal(reminderCycle(dl, dl), 0);
  assert.equal(reminderCycle(dl, at(6.99)), 0); assert.equal(reminderCycle(dl, at(7)), 1); assert.equal(reminderCycle(dl, at(15)), 2);
  assert.equal(reminderCycle(dl, at(-1)), 0, "never negative");
  const a = { _id: "aaa", deadlineAt: dl }, b = { _id: "bbb", deadlineAt: dl }, a2 = { _id: "aaa", deadlineAt: at(2) };
  assert.notEqual(overdueKey(a, at(1)), overdueKey(b, at(1)), "different tasks, same deadline: different keys");
  assert.notEqual(overdueKey(a, at(1)), overdueKey(a, at(8)), "weekly cycles differ");
  assert.notEqual(overdueKey(a, at(3)), overdueKey(a2, at(3)), "a new deadline version differs");
  assert.equal(overdueKey(a, at(1)), overdueKey(a, at(2)), "same cycle, same key");
  assert.equal(WEEK_MS, 604800000);
});

test("NFSR-SCH-007: notifications are built once per recipient and written as idempotent upserts", () => {
  const items = buildItems(["1", "1", "2", null], { event: "e", dedupeKey: "k", scheduleId: "s", title: (id) => `t${id}`, message: "m" });
  assert.equal(items.length, 2); assert.equal(items[0].title, "t1");
  const ops = opsFor(items);
  assert.ok(ops.every((o) => o.updateOne.upsert === true && o.updateOne.filter.dedupeKey === "k"));
});

test("NFSR-SCH-001: fault injection is inert unless explicitly enabled", () => {
  armFault("claim");
  assert.doesNotThrow(() => maybeFail("claim"), "disabled in this process, so it never fires");
});

test("NFSR-SCH-004: every Schedule transition runs inside the atomic helper with a time budget", () => {
  const routes = fs.readFileSync(path.join(here, "../routes/schedule.js"), "utf8");
  const atomic = fs.readFileSync(path.join(here, "../utils/atomic.js"), "utf8");
  assert.match(atomic, /TRANSITION_BUDGET_MS/); assert.match(atomic, /maxCommitTimeMS/);
  for (const route of ["submit-completion", "approve-completion", "reject-completion", "corrections/:cid/approve", "corrections/:cid/reject", "cancellation/:cid/approve", "cancellation/:cid/reject", "/:id/cancellation\"", "/:id/corrections\""]) {
    const at = routes.indexOf(route);
    assert.ok(at > 0, route);
    assert.ok(routes.slice(at, at + 4500).includes("await atomic("), `${route} saves through atomic()`);
  }
});

// NFSR-SCH-011: every requirement has at least one test that names it.
test("NFSR-SCH-011: every NFSR-SCH requirement (001-011) is covered by a named test, and the traceability document lists them", () => {
  const files = fs.readdirSync(here).filter((f) => /\.(mjs|js)$/.test(f));
  const text = files.map((f) => fs.readFileSync(path.join(here, f), "utf8")).join("\n");
  const doc = fs.readFileSync(path.join(here, "../docs/NFSR-SCH-traceability.md"), "utf8");
  for (let i = 1; i <= 11; i++) {
    const id = `NFSR-SCH-${String(i).padStart(3, "0")}`;
    // NFSR-SCH-010 (accessibility) is a front-end requirement; its checks live in the
    // front-end project (a11y-checks/) and the document points to them.
    if (id !== "NFSR-SCH-010") assert.ok(text.includes(`${id}:`), `${id} has a test`);
    else assert.ok(doc.includes("a11y-checks/axe.check.mjs") && doc.includes("a11y-checks/contrast.check.mjs"));
    assert.ok(doc.includes(id), `${id} is in docs/NFSR-SCH-traceability.md`);
  }
  // the earlier FSR suites must still be present (regression)
  assert.ok(files.includes("schedule-fsr.integration.mjs") && files.includes("schedule-merged.integration.mjs"));
});

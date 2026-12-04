// NFSR-SCH-003 page speed, NFSR-SCH-004 transition feedback, NFSR-SCH-005 import,
// NFSR-SCH-006 export. Sizes are deliberately above the stated limits.
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_nfsr_perf_test", port: 5113 });
const { U, Schedule, ScheduleAudit, Notification, call, newTask, propose, submit, approve, sendBack, approveCorr, requestCancel, approveCancel, test, dayKey, p95, BASE, T, mongoose } = h;
const ms = () => Number(process.hrtime.bigint() / 1000000n);
const timed = async (fn) => { const t = ms(); const r = await fn(); return { r, ms: ms() - t }; };

const seed = async (n, extra = (i) => ({})) => {
  const staff = [U.e1._id, U.e2._id, U.e3._id];
  const docs = Array.from({ length: n }, (_, i) => {
    const due = new Date(Date.now() + ((i % 60) - 10) * 86400000);
    const d = new Date(due.toISOString().slice(0, 10) + "T12:00:00Z");
    return { title: `Seed task ${i}`, description: "Seeded for the performance test. ".repeat(3), assignedTo: staff[i % 3], dueDate: d, deadlineAt: new Date(d.getTime() + 11 * 3600000),
      createdBy: U.admin._id, status: "pending", awaitingApproval: false, archivedAt: null, submission: null, submissionLog: [],
      createdAt: new Date(), updatedAt: new Date(), deadlineHistory: [{ dueDate: d, deadlineAt: d, effectiveFrom: new Date(), setBy: U.admin._id, reason: "Original deadline" }], ...extra(i) };
  });
  for (let i = 0; i < docs.length; i += 2000) await Schedule.collection.insertMany(docs.slice(i, i + 2000));
};

console.log("NFSR-SCH-003 Page performance");

await test("NFSR-SCH-003: first Schedule page loads in under 2 s (p95) with 5,000 Pending tasks; search/tab data in under 1 s", async () => {
  await seed(5000);
  await seed(1500, (i) => ({ status: "completed", completedAt: new Date(Date.now() - 60 * 86400000), completedBy: U.sa1._id }));
  await call("admin", "GET", "/schedules"); // warm-up (connection, plan cache)
  for (const who of ["admin", "e1"]) {
    const xs = [];
    for (let i = 0; i < 25; i++) { const t = await timed(() => call(who, "GET", "/schedules")); assert.equal(t.r.status, 200); xs.push(t.ms); }
    const rowsNow = (await call(who, "GET", "/schedules")).body.length;
    console.log(`     GET /schedules as ${who}: p95 ${p95(xs)} ms (${rowsNow} rows)`);
    assert.ok(rowsNow >= (who === "admin" ? 5000 : 1600), `the seeded tasks must really be listed (${rowsNow})`);
    assert.ok(p95(xs) < 2000, `p95 ${p95(xs)} ms`);
  }
  assert.ok((await call("admin", "GET", "/schedules/archive?q=Seed&limit=50")).body.total >= 1500, "archive search really finds the archived seed");
  const ys = [];
  for (let i = 0; i < 25; i++) { const t = await timed(() => call("admin", "GET", `/schedules/archive?q=Seed&limit=50&page=${1 + (i % 5)}`)); assert.equal(t.r.status, 200); ys.push(t.ms); }
  console.log(`     GET /schedules/archive search: p95 ${p95(ys)} ms`);
  assert.ok(p95(ys) < 1000, `archive search p95 ${p95(ys)} ms`);
  const cfg = []; for (let i = 0; i < 25; i++) cfg.push((await timed(() => call("admin", "GET", "/schedules/config"))).ms);
  assert.ok(p95(cfg) < 1000);
});

await test("NFSR-SCH-003: the list is returned with the same people and flags as before (lean path)", async () => {
  const t = await newTask("e2");
  const rows = (await call("admin", "GET", "/schedules")).body;
  const row = rows.find((r) => r._id === t._id);
  assert.equal(row.assignedTo.firstName, "E2"); assert.equal(row.createdBy.firstName, "Admin"); assert.equal(row.overdue, false); assert.ok(row.version > 0);
  assert.ok(row.deadlineHistory.length >= 1 && row.deadlineHistory[0].setBy.firstName === "Admin");
});

console.log("NFSR-SCH-004 Transition feedback");

await test("NFSR-SCH-004: every transition answers committed-or-failed in under 2 s (p95) and the result is visible straight away", async () => {
  const xs = [];
  const rec = async (p) => { const t = await timed(() => p); xs.push(t.ms); return t.r; };
  for (let i = 0; i < 12; i++) {
    const t = await newTask("e1", dayKey(6));
    assert.equal((await rec(submit("e1", t._id))).status, 200);
    assert.equal((await rec(sendBack("sa1", t._id))).status, 200);
    assert.equal((await rec(submit("e1", t._id))).status, 200);
    assert.equal((await rec(approve("sa1", t._id))).status, 200);
    const t2 = await newTask("e1");
    const c = await propose("admin", t2._id, { reason: "speed test", title: `Speed ${i}`, assignedTo: String(U.e2._id) });
    assert.equal((await rec(approveCorr("sa1", t2._id, c.body._id))).status, 200);
    const seen = (await call("admin", "GET", "/schedules")).body.find((r) => r._id === t2._id);
    assert.equal(seen.title, `Speed ${i}`, "the saved correction shows on the list at once");
    const t3 = await newTask("e1");
    const cr = await rec(requestCancel("sa1", t3._id));
    assert.equal((await rec(approveCancel("sa2", t3._id, cr.body._id))).status, 200);
  }
  console.log(`     ${xs.length} transitions: p95 ${p95(xs)} ms, max ${Math.max(...xs)} ms`);
  assert.ok(p95(xs) < 2000, `p95 ${p95(xs)} ms`);
});

await test("NFSR-SCH-004: pending review and committed are different answers (a proposal is not a change)", async () => {
  const t = await newTask("e1");
  const c = await propose("admin", t._id, { reason: "pending first", title: "Not yet" });
  assert.equal(c.status, 201); assert.equal(c.body.status, "proposed");
  assert.notEqual((await call("admin", "GET", `/schedules/${t._id}`)).body.title, "Not yet");
  const done = await approveCorr("sa1", t._id, c.body._id);
  assert.equal(done.body.correction.status, "approved"); assert.equal(done.body.schedule.title, "Not yet");
});

console.log("NFSR-SCH-005 Import");

await test("NFSR-SCH-005: 500 tasks are validated and saved in under 30 s, atomically, with audit rows and notifications", async () => {
  const items = Array.from({ length: 500 }, (_, i) => ({ title: `Imported ${i}`, description: "x".repeat(200), assignedTo: String([U.e1, U.e2, U.e3][i % 3]._id), dueDate: dayKey(10 + (i % 20)) }));
  const dry = await timed(() => call("sa1", "POST", "/schedules/bulk", { items, dryRun: true }));
  assert.equal(dry.r.status, 200); assert.equal(dry.r.body.rows.length, 500);
  const real = await timed(() => call("sa1", "POST", "/schedules/bulk", { items, confirmNonWorkingDay: true }));
  console.log(`     dry run ${dry.ms} ms, import ${real.ms} ms`);
  assert.equal(real.r.status, 201, JSON.stringify(real.r.body).slice(0, 300));
  assert.ok(dry.ms + real.ms < 30000);
  assert.equal(real.r.body.count, 500);
  assert.equal(await Schedule.countDocuments({ importBatchId: real.r.body.batchId }), 500);
  assert.equal(await ScheduleAudit.countDocuments({ event: "task_created", "details.importBatchId": real.r.body.batchId }), 500);
  assert.equal(await Notification.countDocuments({ event: "task_assigned", title: "New task assigned to you", message: /Imported \d+/ }), 500);
  // one bad row among 500 saves nothing
  const bad = items.map((x, i) => ({ ...x, title: `Second ${i}` })); bad[250].assignedTo = "nope";
  const before = await Schedule.countDocuments();
  const r = await call("sa1", "POST", "/schedules/bulk", { items: bad, confirmNonWorkingDay: true });
  assert.equal(r.status, 422); assert.equal(await Schedule.countDocuments(), before);
});

console.log("NFSR-SCH-006 Export");

await test("NFSR-SCH-006: a 10,000-task export begins downloading within 10 s, streams, and is complete", async () => {
  await Schedule.collection.deleteMany({}); // the export cap is 10,000 rows, so test exactly that
  await seed(10000, (i) => ({ title: `Export row ${i}, with "quotes" and, commas` }));
  const total = await Schedule.countDocuments();
  const started = ms();
  const r = await fetch(`${BASE}/schedules/export?status=all`, { headers: { Authorization: `Bearer ${T.sa1}` } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/csv/);
  assert.match(r.headers.get("content-disposition"), /attachment/);
  const reader = r.body.getReader();
  const first = await reader.read();
  const toFirstByte = ms() - started;
  let bytes = first.value.length; const chunks = [first.value];
  for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.length; chunks.push(value); }
  const totalMs = ms() - started;
  console.log(`     first byte ${toFirstByte} ms, complete ${totalMs} ms, ${(bytes / 1048576).toFixed(1)} MB, ${chunks.length} chunks, ${total} tasks`);
  assert.ok(toFirstByte < 10000); assert.ok(chunks.length > 5, "streamed in pieces, not one buffer");
  const text = Buffer.concat(chunks).toString("utf8");
  const lines = text.trimEnd().split("\r\n");
  assert.equal(lines.length, total + 1, "header + one line per task");
  assert.ok(text.includes('"Export row 9999, with ""quotes"" and, commas"'));
  assert.equal((await mongoose.connection.db.collection("scheduleexportlogs").countDocuments({ result: "exported", rowCount: total })), 1, "logged before the file was handed over");
});

await h.finish();

// NFSR-SCH-001 State integrity, NFSR-SCH-002 Archive reliability,
// NFSR-SCH-007 Reminder reliability, and the time budget behind NFSR-SCH-004.
//
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/schedule-nfsr-reliability.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_nfsr_reliability_test", port: 5111 });
const { U, Schedule, Notification, ScheduleCorrection, ScheduleCancellation, ScheduleHistory, ScheduleAudit, PendingNotification, ScheduleSettings,
  call, newTask, propose, submit, approve, sendBack, approveCorr, requestCancel, approveCancel, arm, oid, pastTask, test, dayKey, mongoose } = h;
const { retryDue } = await import("../utils/outbox.js");
const { runAtomic, Abort } = await import("../utils/atomic.js");
const { notifyOverdueTasks, overdueKey } = await import("../jobs/overdueNotifications.js");
const { runArchiveJob, archiveJobDue, ARCHIVE_INTERVAL_MS } = await import("../jobs/archiveSchedules.js");
const { runScheduleTick } = await import("../jobs/scheduleJobs.js");

const snapshot = async (id) => ({
  task: await Schedule.findById(id).lean(),
  history: await ScheduleHistory.countDocuments({ schedule: id }),
  audit: (await ScheduleAudit.find({ schedule: id }).lean()).map((a) => a.event),
  outbox: await PendingNotification.countDocuments({ "items.schedule": oid(id) }),
  notes: await Notification.countDocuments({ schedule: oid(id), event: "correction_applied" }),
});

console.log("NFSR-SCH-001 State integrity");

await test("NFSR-SCH-001: 50 conflicting requests keep one valid terminal state and a consistent history", async () => {
  const t = await newTask("e1");
  assert.equal((await submit("e1", t._id)).status, 200);
  const cancel = await requestCancel("sa1", t._id);
  assert.equal(cancel.status, 201);
  const corr = await propose("admin", t._id, { reason: "reassign during the race", title: "Raced title", assignedTo: String(U.e2._id) });
  assert.equal(corr.status, 201, JSON.stringify(corr.body));

  const jobs = [];
  for (let i = 0; i < 12; i++) jobs.push(["approve", approve(i % 2 ? "sa2" : "sa3", t._id)]);
  for (let i = 0; i < 12; i++) jobs.push(["cancel", approveCancel(i % 2 ? "sa2" : "sa3", t._id, cancel.body._id)]);
  for (let i = 0; i < 12; i++) jobs.push(["correct", approveCorr(i % 2 ? "sa2" : "sa3", t._id, corr.body._id)]);
  for (let i = 0; i < 7; i++) jobs.push(["return", sendBack(i % 2 ? "sa2" : "sa3", t._id, "sending it back")]);
  for (let i = 0; i < 7; i++) jobs.push(["submit", submit("e1", t._id, "again")]);
  assert.equal(jobs.length, 50);
  const results = await Promise.all(jobs.map(async ([kind, p]) => ({ kind, ...(await p) })));

  assert.ok(results.every((r) => [200, 201, 400, 403, 409, 503].includes(r.status)), "no server errors: " + JSON.stringify(results.filter((r) => r.status >= 500 && r.status !== 503).map((r) => r.body)));
  const ok = (kind) => results.filter((r) => r.kind === kind && r.status === 200).length;
  const task = await Schedule.findById(t._id).lean();
  assert.ok(["pending", "completed", "cancelled"].includes(task.status));
  assert.ok(!(task.completedAt && task.cancelledAt), "never both completed and cancelled");
  assert.ok(ok("approve") + ok("cancel") <= 1, "at most one terminal transition succeeds");
  if (task.status === "completed") { assert.equal(ok("approve"), 1); assert.ok(task.completedAt && task.completedBy && !task.cancelledAt); }
  if (task.status === "cancelled") { assert.equal(ok("cancel"), 1); assert.ok(task.cancelledAt && task.cancelledBy && !task.completedAt); }
  if (task.status === "pending") { assert.equal(ok("approve") + ok("cancel"), 0); }

  // history and audit tell the same story as the task
  const audit = (await ScheduleAudit.find({ schedule: t._id }).lean()).map((a) => a.event);
  const count = (e) => audit.filter((x) => x === e).length;
  assert.equal(count("completion_approved"), ok("approve"));
  assert.equal(count("cancellation_approved"), ok("cancel"));
  assert.equal(count("correction_applied"), ok("correct"));
  assert.equal(await ScheduleHistory.countDocuments({ schedule: t._id }), ok("correct"), "one history row per successful correction");
  assert.equal(count("completion_returned"), ok("return"));
  assert.equal(count("completion_submitted"), 1 + ok("submit"));
  assert.equal(await Schedule.countDocuments({ _id: t._id }), 1);
  if (ok("correct")) { assert.equal(String(task.assignedTo), String(U.e2._id)); assert.equal(task.title, "Raced title"); }
  else { assert.equal(String(task.assignedTo), String(U.e1._id)); }
  const approvedRows = await ScheduleCorrection.countDocuments({ schedule: t._id, status: "approved" });
  assert.equal(approvedRows, ok("correct"));
  const approvedCancel = await ScheduleCancellation.countDocuments({ schedule: t._id, status: "approved" });
  assert.equal(approvedCancel, ok("cancel"), "a cancellation request is only 'approved' when the task really was cancelled");
});

await test("NFSR-SCH-001: a completion and a correction racing for the same task never both win", async () => {
  for (let round = 0; round < 6; round++) {
    const t = await newTask("e1");
    await submit("e1", t._id);
    const corr = await propose("admin", t._id, { reason: "race round " + round, assignedTo: String(U.e2._id) });
    const [a, c] = await Promise.all([approve("sa2", t._id), approveCorr("sa3", t._id, corr.body._id)]);
    const task = await Schedule.findById(t._id).lean();
    if (a.status === 200) { assert.equal(task.status, "completed"); assert.equal(String(task.assignedTo), String(U.e1._id), "completion kept the original assignee"); assert.notEqual(c.status, 200); }
    else { assert.equal(task.status, "pending"); }
    if (c.status === 200) assert.equal(String(task.assignedTo), String(U.e2._id));
    assert.ok(!(a.status === 200 && c.status === 200));
  }
});

const STEPS = ["claim", "task_update", "history", "audit", "outbox", "commit"];
for (const step of STEPS) {
  await test(`NFSR-SCH-001: a failure at step "${step}" of a correction leaves no partial task, history, audit or notification record`, async () => {
    const t = await newTask("e1", dayKey(7));
    const before = await snapshot(t._id);
    const c = await propose("admin", t._id, { reason: `fault at ${step}`, title: `Edited at ${step}`, assignedTo: String(U.e2._id), dueDate: dayKey(9) });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const mid = await snapshot(t._id);
    assert.equal((await arm(step)).status, 200);
    const r = await approveCorr("sa1", t._id, c.body._id);
    await arm(null);
    assert.ok(r.status >= 500 || r.status === 503, `a failed correction is reported as failed (got ${r.status})`);
    assert.notEqual(r.status, 200);
    assert.match(r.body.message, /nothing was changed|nothing was saved|not saved/i);

    const after = await snapshot(t._id);
    assert.equal(String(after.task.assignedTo), String(U.e1._id), "assignee unchanged");
    assert.equal(after.task.title, before.task.title, "title unchanged");
    assert.equal(after.task.dueDate.getTime(), before.task.dueDate.getTime(), "due date unchanged");
    assert.equal(after.task.updatedAt.getTime(), mid.task.updatedAt.getTime(), "task version unchanged");
    assert.equal(after.history, 0, "no history row");
    assert.deepEqual(after.audit, mid.audit, "no audit row beyond the proposal");
    assert.equal(after.outbox, mid.outbox, "no half-written notification");
    assert.equal(after.notes, 0, "no notification");
    assert.equal((await ScheduleCorrection.findById(c.body._id)).status, "proposed", "the proposal is still open");

    // and it can simply be tried again
    const again = await approveCorr("sa1", t._id, c.body._id);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    const done = await snapshot(t._id);
    assert.equal(String(done.task.assignedTo), String(U.e2._id));
    assert.equal(done.history, 1);
    assert.equal(await Schedule.countDocuments({ title: `Edited at ${step}` }), 1, "exactly one task record");
  });
}

await test("NFSR-SCH-001: a failed completion or cancellation approval also changes nothing", async () => {
  for (const step of ["task_update", "claim", "audit", "outbox", "commit"]) {
    const t = await newTask("e1");
    await submit("e1", t._id);
    const cr = await requestCancel("sa1", t._id);
    const before = await snapshot(t._id);
    await arm(step);
    const a = await approve("sa2", t._id);
    await arm(step);
    const c = await approveCancel("sa2", t._id, cr.body._id);
    await arm(null);
    assert.ok(a.status >= 500 && c.status >= 500, `${step}: ${a.status}/${c.status}`);
    const after = await snapshot(t._id);
    assert.equal(after.task.status, "pending"); assert.equal(after.task.awaitingApproval, true);
    assert.equal(after.task.completedAt ?? null, null); assert.equal(after.task.cancelledAt ?? null, null);
    assert.deepEqual(after.audit, before.audit);
    assert.equal((await ScheduleCancellation.findById(cr.body._id)).status, "proposed", `${step}: the request must not stay 'approved' for a task that is still Pending`);
  }
});

await test("NFSR-SCH-001: a notification delivery failure does not roll back the saved correction, and is retried", async () => {
  const t = await newTask("e1");
  const c = await propose("admin", t._id, { reason: "notify will fail", assignedTo: String(U.e2._id) });
  await arm("notify_delivery", 3);
  const r = await approveCorr("sa1", t._id, c.body._id);
  await arm(null);
  assert.equal(r.status, 200, "the correction succeeded");
  const s = await snapshot(t._id);
  assert.equal(String(s.task.assignedTo), String(U.e2._id));
  assert.equal(s.history, 1); assert.ok(s.audit.includes("correction_applied"));
  assert.equal(s.notes, 0, "nothing delivered yet");
  const pending = await PendingNotification.findOne({ "items.schedule": oid(t._id), "items.event": "correction_applied" });
  assert.equal(pending.status, "pending"); assert.ok(pending.attempts >= 1); assert.ok(pending.lastError);
  // the scheduler retries it (later, once the back-off has passed)
  assert.equal(await retryDue(new Date(Date.now() + 3600 * 1000)), 1);
  assert.equal((await PendingNotification.findById(pending._id)).status, "delivered");
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "correction_applied" }), 2, "new and previous assignee, once each");
  assert.equal(await retryDue(new Date(Date.now() + 7200 * 1000)), 0, "a retry is idempotent");
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "correction_applied" }), 2);
});

await test("NFSR-SCH-001: a delivery that keeps failing is marked failed and logged, never lost silently", async () => {
  const t = await newTask("e1");
  const c = await propose("admin", t._id, { reason: "always failing", title: "Edited, delivery down" });
  await arm("notify_delivery", 1); // the first delivery (inside the server) fails ...
  assert.equal((await approveCorr("sa1", t._id, c.body._id)).status, 200);
  await arm(null);
  const orig = Notification.bulkWrite; // ... and so does every retry (this process runs the retries)
  Notification.bulkWrite = async () => { throw new Error("delivery outage"); };
  let when = Date.now();
  for (let i = 0; i < 9; i++) { when += 30 * 3600 * 1000; await retryDue(new Date(when)); }
  Notification.bulkWrite = orig;
  const row = await PendingNotification.findOne({ "items.schedule": oid(t._id), "items.event": "correction_applied" });
  assert.equal(row.status, "failed"); assert.ok(row.attempts >= 8);
});

await test("NFSR-SCH-001: a saved correction survives a restart with one task record and only the new assignee", async () => {
  const t = await newTask("e1");
  const c = await propose("admin", t._id, { reason: "survive the restart", title: "Restart-proof", assignedTo: String(U.e2._id) });
  assert.equal((await approveCorr("sa1", t._id, c.body._id)).status, 200);
  await h.restart();
  const read = await call("e2", "GET", `/schedules/${t._id}`);
  assert.equal(read.status, 200); assert.equal(read.body.title, "Restart-proof");
  assert.equal(String(read.body.assignedTo._id), String(U.e2._id));
  assert.equal((await call("e1", "GET", `/schedules/${t._id}`)).status, 403, "the previous assignee no longer has access");
  assert.equal(await Schedule.countDocuments({ title: "Restart-proof" }), 1);
  assert.equal(await ScheduleHistory.countDocuments({ schedule: t._id }), 1);
});

await test("NFSR-SCH-004: work that outlives its time budget is rolled back and reported as failed", async () => {
  const marker = new mongoose.Types.ObjectId();
  const slow = runAtomic(async (session, undo, ctx) => {
    await PendingNotification.create([{ items: [{ recipient: U.e1._id, event: "budget_test", dedupeKey: String(marker), title: "x", message: "y" }] }], session ? { session } : {});
    if (undo) undo.push(() => PendingNotification.deleteMany({ "items.dedupeKey": String(marker) }));
    await new Promise((r) => setTimeout(r, 400));
    await ctx.step("after_slow_step");
  }, { budgetMs: 80 });
  await assert.rejects(slow, (e) => e instanceof Abort && e.status === 503 && e.body.timedOut === true);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await PendingNotification.countDocuments({ "items.dedupeKey": String(marker) }), 0, "nothing was saved");
});

console.log("NFSR-SCH-002 Archive reliability");

await test("NFSR-SCH-002: archive transition is recorded within 24 hours of eligibility; the main list excludes at the cutoff even if the job is late", async () => {
  const eligibleSince = (mins) => new Date(Date.now() - 21 * 86400000 - mins * 60000);
  const a = await newTask("e1"), b = await newTask("e1");
  await Schedule.collection.updateOne({ _id: oid(a._id) }, { $set: { status: "completed", completedAt: eligibleSince(30), completedBy: U.sa1._id } });
  await Schedule.collection.updateOne({ _id: oid(b._id) }, { $set: { status: "cancelled", cancelledAt: eligibleSince(10), cancelledBy: U.sa1._id } });
  const list = (await call("admin", "GET", "/schedules")).body.map((x) => x._id);
  assert.ok(!list.includes(a._id) && !list.includes(b._id), "left the main list at the cutoff although the job has not run");
  assert.equal((await Schedule.findById(a._id)).archivedAt, null, "not stamped yet");
  await ScheduleSettings.updateOne({ key: "schedule" }, { $set: { archiveLastRunAt: null } }, { upsert: true }); // forget the server's start-up run
  assert.ok(await archiveJobDue(new Date()), "the job is due");
  const run = await runArchiveJob();
  assert.equal(run.ok, true); assert.ok(run.count >= 2);
  for (const [id, mins] of [[a._id, 30], [b._id, 10]]) {
    const row = await Schedule.findById(id);
    const eligibleAt = row.status === "completed" ? row.completedAt.getTime() : row.cancelledAt.getTime();
    assert.ok(row.archivedAt.getTime() - (eligibleAt + 21 * 86400000) < 24 * 3600 * 1000, "recorded within 24 hours of eligibility");
  }
  const s = await ScheduleSettings.findOne({ key: "schedule" });
  assert.equal(s.archiveLastStatus, "ok"); assert.ok(s.archiveLastSuccessAt);
  assert.ok(!(await archiveJobDue(new Date())), "not due again straight away");
  assert.ok(await archiveJobDue(new Date(Date.now() + ARCHIVE_INTERVAL_MS + 1000)), "due again within the hour");
  const archive = (await call("admin", "GET", "/schedules/archive?limit=100")).body.items.map((x) => x._id);
  assert.ok(archive.includes(a._id) && archive.includes(b._id));
});

await test("NFSR-SCH-002: failed and duplicate runs do not lose or duplicate tasks; a failure is retried soon", async () => {
  const t = await newTask("e1");
  await Schedule.collection.updateOne({ _id: oid(t._id) }, { $set: { status: "completed", completedAt: new Date(Date.now() - 40 * 86400000), completedBy: U.sa1._id } });
  const total = await Schedule.countDocuments();
  const orig = Schedule.updateMany;
  Schedule.updateMany = async () => { throw new Error("simulated outage"); };
  const failed = await runArchiveJob();
  Schedule.updateMany = orig;
  assert.equal(failed.ok, false);
  assert.equal((await ScheduleSettings.findOne({ key: "schedule" })).archiveLastStatus, "failed");
  assert.equal(await Schedule.countDocuments(), total, "no task lost");
  assert.ok(!(await archiveJobDue(new Date())), "not retried within the same minute");
  assert.ok(await archiveJobDue(new Date(Date.now() + 6 * 60000)), "retried within minutes, not hours");
  // two runs at once (and a repeat) change nothing more than one run would
  const [r1, r2] = await Promise.all([runArchiveJob(), runArchiveJob()]);
  assert.ok(r1.ok && r2.ok);
  const stamp = (await Schedule.findById(t._id)).archivedAt;
  assert.ok(stamp);
  await runArchiveJob();
  assert.equal((await Schedule.findById(t._id)).archivedAt.getTime(), stamp.getTime(), "stamp is not rewritten");
  assert.equal(await Schedule.countDocuments(), total, "no task duplicated or lost");
});

console.log("NFSR-SCH-007 Reminder reliability");

await test("NFSR-SCH-007: the scheduler evaluates reminders at least once per minute", async () => {
  const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("../jobs/scheduleJobs.js", import.meta.url), "utf8"));
  assert.match(src, /const MINUTE_MS = 60 \* 1000/);
  assert.match(src, /setInterval\(\(\) => runScheduleTick\(\), MINUTE_MS\)/);
  const out = await runScheduleTick();
  assert.ok("overdue" in out && "retried" in out);
});

await test("NFSR-SCH-007: two tasks due the same day are BOTH reported to the same recipient (key includes the task)", async () => {
  const t1 = await pastTask("e1"), t2 = await pastTask("e1");
  await notifyOverdueTasks();
  for (const t of [t1, t2]) {
    assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue", recipient: U.e1._id }), 1);
    assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue", recipient: U.admin._id }), 1);
  }
});

await test("NFSR-SCH-007: deadline boundary - not overdue at the deadline, overdue one millisecond later", async () => {
  const t = await newTask("e2");
  const deadline = new Date(Date.now() + 5 * 3600 * 1000);
  await Schedule.collection.updateOne({ _id: oid(t._id) }, { $set: { deadlineAt: deadline } });
  await notifyOverdueTasks(deadline);
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue" }), 0);
  await notifyOverdueTasks(new Date(deadline.getTime() + 1));
  assert.ok(await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue" }) >= 2);
});

await test("NFSR-SCH-007: worker retries and parallel workers never duplicate; a failed delivery is retried on the next run", async () => {
  const t = await pastTask("e2");
  const orig = Notification.bulkWrite;
  Notification.bulkWrite = async () => { throw new Error("delivery outage"); };
  await notifyOverdueTasks(); // must not throw
  Notification.bulkWrite = orig;
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue" }), 0, "nothing delivered during the outage");
  await Promise.all([notifyOverdueTasks(), notifyOverdueTasks(), notifyOverdueTasks()]);
  const n = await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue" });
  assert.ok(n >= 2);
  await notifyOverdueTasks(); await notifyOverdueTasks();
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue" }), n, "no duplicates after more runs");
});

await test("NFSR-SCH-007: weekly reminders use separate cycle keys", async () => {
  const t = await pastTask("e3");
  await notifyOverdueTasks();
  await notifyOverdueTasks(new Date(Date.now() + 8 * 86400000));
  await notifyOverdueTasks(new Date(Date.now() + 15 * 86400000));
  const keys = [...new Set((await Notification.find({ schedule: oid(t._id), event: "task_overdue", recipient: U.e3._id })).map((x) => x.dedupeKey))];
  assert.equal(keys.length, 3, "one key per weekly cycle");
  assert.ok(keys.every((k) => k.startsWith(String(t._id) + ":")), "each key names the task and the deadline version");
});

await test("NFSR-SCH-007: after a reassignment or a due-date edit, reminders go to the CURRENT assignee and deadline version only", async () => {
  const t = await pastTask("e1");
  await notifyOverdueTasks();
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), recipient: U.e1._id, event: "task_overdue" }), 1);
  // reassign (what an approved correction does to the task)
  await Schedule.collection.updateOne({ _id: oid(t._id) }, { $set: { assignedTo: U.e2._id } });
  await notifyOverdueTasks();
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), recipient: U.e2._id, event: "task_overdue" }), 1, "the new assignee is told");
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), recipient: U.e1._id, event: "task_overdue" }), 1, "the previous assignee is not told again");
  // a new (still past) deadline is a new version: a fresh first alert
  const newer = new Date(Date.now() - 86400000);
  await Schedule.collection.updateOne({ _id: oid(t._id) }, { $set: { deadlineAt: newer } });
  await notifyOverdueTasks();
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), recipient: U.e2._id, event: "task_overdue" }), 2, "new deadline version, new alert");
  const keys = (await Notification.find({ schedule: oid(t._id), recipient: U.e2._id, event: "task_overdue" })).map((x) => x.dedupeKey);
  assert.equal(new Set(keys).size, 2);
});

await test("NFSR-SCH-007: a task waiting for review does not trigger repeated staff-overdue notices", async () => {
  const t = await pastTask("e2", { awaitingApproval: true, submission: { sid: new mongoose.Types.ObjectId(), by: U.e2._id, at: new Date(), note: "" } });
  for (const d of [0, 8, 15]) await notifyOverdueTasks(new Date(Date.now() + d * 86400000));
  assert.equal(await Notification.countDocuments({ schedule: oid(t._id), event: "task_overdue" }), 0);
});

await h.finish();

// NFSR-SCH-008 Authorization and input security, NFSR-SCH-009 Auditability.
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_nfsr_security_test", port: 5112 });
const { U, T, Schedule, Notification, ScheduleCorrection, ScheduleCancellation, ScheduleHistory, ScheduleAudit, PendingNotification,
  call, newTask, propose, submit, approve, sendBack, approveCorr, requestCancel, approveCancel, oid, test, dayKey, mongoose } = h;
const { runArchiveJob } = await import("../jobs/archiveSchedules.js");

const counts = async (id) => ({
  tasks: await Schedule.countDocuments(), corr: await ScheduleCorrection.countDocuments(), hist: await ScheduleHistory.countDocuments(),
  audit: await ScheduleAudit.countDocuments(), notes: await Notification.countDocuments(), outbox: await PendingNotification.countDocuments(),
  task: id ? JSON.stringify(await Schedule.findById(id).lean()) : "",
});
const unchanged = async (fn, id) => { const a = await counts(id); const r = await fn(); assert.deepEqual(await counts(id), a, "no task, history, audit or notification change"); return r; };

console.log("NFSR-SCH-008 Authorization and input security");

await test("NFSR-SCH-008: unauthenticated and under-privileged edit/reassign requests are rejected with no change", async () => {
  const t = await newTask("e1");
  const body = { reason: "should not work", baseVersion: 1, title: "Hacked" };
  const r1 = await unchanged(() => call(null, "POST", `/schedules/${t._id}/corrections`, body, { token: null }), t._id);
  assert.equal(r1.status, 401);
  const r2 = await unchanged(() => call(null, "POST", `/schedules/${t._id}/corrections`, body, { token: "garbage" }), t._id);
  assert.equal(r2.status, 401);
  for (const who of ["e1", "e2"]) assert.equal((await unchanged(() => call(who, "POST", `/schedules/${t._id}/corrections`, body), t._id)).status, 403);
  for (const who of ["e1", "admin"]) assert.equal((await unchanged(() => call(who, "PATCH", `/schedules/${t._id}/corrections/${new mongoose.Types.ObjectId()}/approve`, {}), t._id)).status, 403);
});

await test("NFSR-SCH-008: there is no direct edit, reassign, delete or status route (approval cannot be bypassed)", async () => {
  const t = await newTask("e1");
  for (const who of ["admin", "sa1"]) for (const [m, p, b] of [
    ["PATCH", `/schedules/${t._id}`, { title: "x", status: "completed" }], ["PUT", `/schedules/${t._id}`, { title: "x" }],
    ["DELETE", `/schedules/${t._id}`], ["PATCH", `/schedules/${t._id}/status`, { status: "cancelled" }],
    ["PATCH", `/schedules/${t._id}/assign`, { assignedTo: String(U.e2._id) }], ["PUT", `/schedules/${t._id}/history`, {}], ["DELETE", `/schedules/${t._id}/history`],
  ]) {
    const r = await unchanged(() => call(who, m, p, b), t._id);
    assert.equal(r.status, 404, `${m} ${p}`);
  }
});

await test("NFSR-SCH-008: Completed, Cancelled and archived tasks cannot be edited or reassigned", async () => {
  const done = await newTask("e1"); await submit("e1", done._id); assert.equal((await approve("sa1", done._id)).status, 200);
  const cancelled = await newTask("e1"); const cr = await requestCancel("sa1", cancelled._id); assert.equal((await approveCancel("sa2", cancelled._id, cr.body._id)).status, 200);
  const archived = await newTask("e1");
  await Schedule.collection.updateOne({ _id: oid(archived._id) }, { $set: { status: "completed", completedAt: new Date(Date.now() - 40 * 86400000), completedBy: U.sa1._id } });
  await runArchiveJob();
  for (const t of [done, cancelled, archived]) {
    const r = await unchanged(() => call("admin", "POST", `/schedules/${t._id}/corrections`, { baseVersion: 1, reason: "reopen it", title: "Reopened", assignedTo: String(U.e2._id) }), t._id);
    assert.equal(r.status, 409);
  }
});

await test("NFSR-SCH-008: status, creator, completion and archive fields in an edit request are refused", async () => {
  const t = await newTask("e1");
  const v = (await call("admin", "GET", `/schedules/${t._id}`)).body.version;
  for (const field of ["status", "createdBy", "completedAt", "completedBy", "archivedAt", "awaitingApproval", "submission", "cancelledAt", "updatedAt", "actor", "at", "proposedBy", "reviewedBy"]) {
    const r = await unchanged(() => call("admin", "POST", `/schedules/${t._id}/corrections`, { baseVersion: v, reason: "try to sneak a field", title: "Fine title", [field]: field === "status" ? "completed" : "x" }), t._id);
    assert.equal(r.status, 400, field);
    assert.ok(r.body.errors?.[field], field + " is named in the message");
  }
});

await test("NFSR-SCH-008: malformed ids and non-text values are rejected with a clear message", async () => {
  const t = await newTask("e1");
  const v = (await call("admin", "GET", `/schedules/${t._id}`)).body.version;
  const post = (body, id = t._id) => unchanged(() => call("admin", "POST", `/schedules/${id}/corrections`, body), t._id);
  assert.equal((await post({}, "not-an-id")).status, 400);
  assert.equal((await post({}, "{$ne:1}")).status, 400);
  const cases = [
    [{ baseVersion: v, reason: "valid reason", title: { $ne: null } }, /title must be text/i],
    [{ baseVersion: v, reason: "valid reason", title: 12345 }, /title must be text/i],
    [{ baseVersion: v, reason: "valid reason", title: ["a", "b"] }, /title must be text/i],
    [{ baseVersion: v, reason: "valid reason", description: { a: 1 } }, /description must be text/i],
    [{ baseVersion: v, reason: { $gt: "" }, title: "Fine title" }, /reason/i],
    [{ baseVersion: v, reason: "valid reason", dueDate: { $gt: "2000-01-01" } }, /valid due date/i],
    [{ baseVersion: v, reason: "valid reason", dueDate: 20301231 }, /valid due date/i],
    [{ baseVersion: v, reason: "valid reason", assignedTo: { $ne: null } }, /valid person/i],
    [{ baseVersion: v, reason: "valid reason", assignedTo: [String(U.e2._id)] }, /valid person/i],
    [{ baseVersion: v, reason: "valid reason", assignedTo: "123" }, /valid person/i],
    [{ baseVersion: { $gt: 0 }, reason: "valid reason", title: "Fine title" }, /version/i],
    [{ baseVersion: String(v), reason: "valid reason", title: "Fine title" }, /version/i],
    [{ baseVersion: [v], reason: "valid reason", title: "Fine title" }, /version/i],
  ];
  for (const [body, re] of cases) { const r = await post(body); assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.body.message, re, JSON.stringify(body)); }
  const arr = await unchanged(() => call("admin", "POST", `/schedules/${t._id}/corrections`, [1, 2]), t._id);
  assert.equal(arr.status, 400);
  // creating a task has the same protection
  for (const body of [{ title: { $ne: 1 }, assignedTo: String(U.e1._id), dueDate: dayKey(3) }, { title: "Valid title", assignedTo: { $ne: null }, dueDate: dayKey(3) }, { title: "Valid title", assignedTo: String(U.e1._id), dueDate: { a: 1 } }]) {
    assert.equal((await unchanged(() => call("admin", "POST", "/schedules", body))).status, 400);
  }
  // list filters
  assert.equal((await call("admin", "GET", "/schedules/archive?assignee[$ne]=x")).status, 400);
  assert.equal((await call("admin", "GET", "/schedules/export?status[$ne]=x")).status, 400);
  assert.equal((await call("admin", "GET", "/schedules/export?from[]=2020-01-01")).status, 400);
});

await test("NFSR-SCH-008: approval is independent - proposer, assignee and new assignee cannot approve; non-Super Admins cannot", async () => {
  const t = await newTask("sa3");                       // assigned to a Super Admin
  const c = await propose("admin", t._id, { reason: "independent review", title: "Independent" });
  assert.equal((await approveCorr("admin", t._id, c.body._id)).status, 403, "an Admin cannot approve");
  assert.equal((await approveCorr("sa3", t._id, c.body._id)).status, 403, "the assignee cannot approve");
  assert.equal((await ScheduleCorrection.findById(c.body._id)).status, "proposed");
  const t2 = await newTask("e1");
  const c2 = await propose("sa1", t2._id, { reason: "own proposal", title: "Mine" });
  assert.equal((await approveCorr("sa1", t2._id, c2.body._id)).status, 403, "the proposer cannot approve");
  const t3 = await newTask("e1");
  const c3 = await propose("admin", t3._id, { reason: "give it to a Super Admin", assignedTo: String(U.sa2._id) });
  assert.equal((await approveCorr("sa2", t3._id, c3.body._id)).status, 403, "the person it would be assigned to cannot approve");
  assert.equal((await approveCorr("sa1", t3._id, c3.body._id)).status, 200, "an independent Super Admin can");
  // cancellation: requester and assignee cannot approve; direct approval without a request fails
  const t4 = await newTask("sa3");
  const cr = await requestCancel("sa1", t4._id);
  assert.equal((await approveCancel("sa1", t4._id, cr.body._id)).status, 403);
  assert.equal((await approveCancel("sa3", t4._id, cr.body._id)).status, 403);
  assert.equal((await approveCancel("admin", t4._id, cr.body._id)).status, 403);
  assert.equal((await approveCancel("sa2", t4._id, new mongoose.Types.ObjectId())).status, 404);
  assert.equal((await Schedule.findById(t4._id)).status, "pending");
  assert.equal((await approveCancel("sa2", t4._id, cr.body._id)).status, 200);
});

console.log("NFSR-SCH-009 Auditability");

await test("NFSR-SCH-009: history and audit records cannot be changed or deleted by the application", async () => {
  const t = await newTask("e1");
  const c = await propose("admin", t._id, { reason: "make a history row", title: "Audited" });
  await approveCorr("sa1", t._id, c.body._id);
  const row = await ScheduleHistory.findOne({ schedule: t._id });
  const aud = await ScheduleAudit.findOne({ schedule: t._id });
  assert.ok(row && aud);
  for (const M of [ScheduleHistory, ScheduleAudit]) {
    const any = await M.findOne({ schedule: t._id });
    for (const op of [
      () => M.updateOne({ _id: any._id }, { $set: { reason: "rewritten" } }), () => M.updateMany({}, { $set: { reason: "x" } }),
      () => M.findOneAndUpdate({ _id: any._id }, { $set: { reason: "x" } }), () => M.replaceOne({ _id: any._id }, { schedule: t._id }),
      () => M.deleteOne({ _id: any._id }), () => M.deleteMany({}), () => M.findOneAndDelete({ _id: any._id }),
      async () => { any.reason = "changed"; await any.save(); }, () => any.deleteOne(),
      () => M.bulkWrite([{ updateOne: { filter: { _id: any._id }, update: { $set: { reason: "x" } } } }]),
      () => M.bulkWrite([{ deleteMany: { filter: {} } }]),
    ]) await assert.rejects(op(), /permanent|cannot be changed|cannot be deleted/i);
  }
  assert.equal((await ScheduleAudit.findById(aud._id)).reason, aud.reason);
  assert.equal(await ScheduleHistory.countDocuments({ schedule: t._id }), 1);
});

await test("NFSR-SCH-009: actor and timestamp are recorded by the server, not taken from the request", async () => {
  const t = await newTask("e1");
  const before = Date.now();
  const spoof = await call("admin", "POST", `/schedules/${t._id}/corrections`, { baseVersion: t.version, reason: "spoof attempt", title: "Spoof", actor: { id: String(U.sa1._id), name: "Boss" }, at: "2001-01-01T00:00:00Z" });
  assert.equal(spoof.status, 400);
  const c = await propose("admin", t._id, { reason: "honest proposal", title: "Honest" });
  await approveCorr("sa2", t._id, c.body._id);
  const rows = await ScheduleAudit.find({ schedule: t._id }).lean();
  for (const r of rows) { assert.ok(r.at.getTime() >= before - 2000 && r.at.getTime() <= Date.now() + 1000, `${r.event} timestamp is the server clock`); }
  const applied = rows.find((r) => r.event === "correction_applied");
  assert.equal(String(applied.actor.id), String(U.sa2._id)); assert.equal(applied.actor.name, "Sa2 T");
  assert.equal(String(rows.find((r) => r.event === "correction_proposed").actor.id), String(U.admin._id));
});

await test("NFSR-SCH-009: submission, return, approval, cancellation, original and revised deadlines are all recorded", async () => {
  // lifecycle with a return and a deadline change
  const t = await newTask("e1", dayKey(6));
  const created = (await ScheduleAudit.findOne({ schedule: t._id, event: "task_created" })).details;
  assert.ok(created.originalDeadlineAt && created.dueDate === dayKey(6));
  const c = await propose("admin", t._id, { reason: "push the deadline", dueDate: dayKey(10) });
  assert.equal((await approveCorr("sa1", t._id, c.body._id)).status, 200);
  assert.equal((await submit("e1", t._id, "first try")).status, 200);
  assert.equal((await sendBack("sa2", t._id, "missing the report")).status, 200);
  assert.equal((await submit("e1", t._id, "second try")).status, 200);
  assert.equal((await approve("sa2", t._id)).status, 200);
  const ev = (await ScheduleAudit.find({ schedule: t._id }).sort({ at: 1, _id: 1 }).lean());
  assert.deepEqual(ev.map((e) => e.event), ["task_created", "correction_proposed", "correction_applied", "completion_submitted", "completion_returned", "completion_submitted", "completion_approved"]);
  const applied = ev[2].details.deadline;
  assert.equal(applied.originalDueDate, dayKey(6)); assert.equal(applied.revisedDueDate, dayKey(10));
  assert.ok(applied.originalDeadlineAt && applied.revisedDeadlineAt && applied.previousDeadlineAt);
  assert.ok(ev[3].details.submittedAt && ev[3].details.deadlineAt, "accepted submission timestamp and the deadline it was judged by");
  assert.equal(ev[4].reason, "missing the report"); assert.equal(String(ev[4].actor.id), String(U.sa2._id));
  const ap = ev[6].details;
  assert.ok(ap.submittedAt && ap.approvedAt && ap.deadlineAt && ap.onTime === true);
  assert.equal(new Date(ap.submittedAt).getTime(), new Date(ev[5].details.submittedAt).getTime(), "approval cites the accepted (second) submission");
  // cancellation path
  const k = await newTask("e1");
  await submit("e1", k._id);
  const cr = await requestCancel("sa1", k._id, "customer withdrew");
  assert.equal((await approveCancel("sa2", k._id, cr.body._id)).status, 200);
  const ke = (await ScheduleAudit.find({ schedule: k._id }).sort({ at: 1, _id: 1 }).lean()).map((e) => e.event);
  assert.deepEqual(ke, ["task_created", "completion_submitted", "cancellation_requested", "cancellation_approved"]);
  const rej = await newTask("e1"); const cr2 = await requestCancel("sa1", rej._id);
  await call("sa2", "PATCH", `/schedules/${rej._id}/cancellation/${cr2.body._id}/reject`, { note: "no" });
  assert.ok((await ScheduleAudit.find({ schedule: rej._id })).some((e) => e.event === "cancellation_rejected"));
});

await test("NFSR-SCH-009: entry count equals successful corrections (failed, stale and rejected ones add none)", async () => {
  const t = await newTask("e1");
  let ok = 0;
  for (let i = 0; i < 3; i++) { const c = await propose("admin", t._id, { reason: `round ${i}`, title: `Round ${i} title` }); assert.equal((await approveCorr("sa1", t._id, c.body._id)).status, 200); ok++; }
  const stale = await propose("admin", t._id, { reason: "will go stale", title: "Stale one" });
  const other = await call("admin", "GET", `/schedules/${t._id}`);
  await Schedule.updateOne({ _id: t._id }, { $set: { description: "changed behind its back" } });
  assert.equal((await approveCorr("sa1", t._id, stale.body._id)).status, 409);
  const rejected = await propose("admin", t._id, { reason: "will be rejected", title: "Rejected one" });
  await call("sa2", "PATCH", `/schedules/${t._id}/corrections/${rejected.body._id}/reject`, { note: "no" });
  assert.equal(await ScheduleHistory.countDocuments({ schedule: t._id }), ok);
  const h1 = await call("admin", "GET", `/schedules/${t._id}/history`);
  assert.equal(h1.body.corrections.length, ok);
  assert.equal(h1.body.audit.filter((a) => a.event === "correction_applied").length, ok);
  assert.equal(h1.body.audit.filter((a) => a.event === "correction_rejected").length, 1);
});

await test("NFSR-SCH-009: Admins retrieve the full audit trail after the task is archived; staff do not get it", async () => {
  const t = await newTask("e1");
  await submit("e1", t._id); await approve("sa1", t._id);
  await Schedule.collection.updateOne({ _id: oid(t._id) }, { $set: { completedAt: new Date(Date.now() - 40 * 86400000) } });
  await runArchiveJob();
  assert.ok((await Schedule.findById(t._id)).archivedAt);
  const adminRead = await call("admin", "GET", `/schedules/${t._id}/history`);
  assert.equal(adminRead.status, 200);
  assert.deepEqual(adminRead.body.audit.map((a) => a.event), ["task_created", "completion_submitted", "completion_approved"]);
  const superRead = await call("sa2", "GET", `/schedules/${t._id}/history`);
  assert.equal(superRead.body.audit.length, 3);
  const staff = await call("e1", "GET", `/schedules/${t._id}/history`);
  assert.equal(staff.status, 200); assert.equal(staff.body.audit, undefined);
  assert.equal((await call("e2", "GET", `/schedules/${t._id}/history`)).status, 403);
});

await test("NFSR-SCH-009: imported tasks get audit rows with their original deadline", async () => {
  const r = await call("sa1", "POST", "/schedules/bulk", { items: [{ title: "Imported one", assignedTo: String(U.e1._id), dueDate: dayKey(8) }, { title: "Imported two", assignedTo: String(U.e2._id), dueDate: dayKey(9) }], confirmNonWorkingDay: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  for (const c of r.body.created) assert.ok((await ScheduleAudit.findOne({ schedule: c._id, event: "task_created" })).details.originalDeadlineAt);
});

await h.finish();

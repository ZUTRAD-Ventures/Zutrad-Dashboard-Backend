// Integration test for FSR-SCH-011, 013, 014, 015 and 016.
//
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/zutrad_fsr_test node tests/schedule-fsr.integration.mjs
//
// It starts the real server (server.js) on a spare port against a THROWAWAY
// database and EMPTIES that database first. It refuses to run unless the
// database name ends in "_test".
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

const URI = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/zutrad_fsr_test";
if (!/_test(\?.*)?$/.test(URI.split("/").pop())) { console.error("Refusing to run: database name must end in _test"); process.exit(2); }
const PORT = 5099, SECRET = "test-secret", BASE = `http://127.0.0.1:${PORT}`;

await mongoose.connect(URI);
await mongoose.connection.dropDatabase();
const { default: User } = await import("../models/User.js");
const { default: Schedule, TerminalRecordError } = await import("../models/Schedule.js");
const { default: Notification } = await import("../models/Notification.js");
const { businessTodayKey, calendarDaysBetween } = await import("../utils/businessTime.js");

const mk = async (firstName, role) => User.create({ firstName, surname: "T", email: `${firstName}@t.io`.toLowerCase(), passwordHash: "x", role, isApproved: true });
const U = { sa1: await mk("Sa1", "superadmin"), sa2: await mk("Sa2", "superadmin"), sa3: await mk("Sa3", "superadmin"),
  admin: await mk("Adm", "administrator"), e1: await mk("Eng1", "engineer"), e2: await mk("Eng2", "engineer") };
const tok = Object.fromEntries(Object.entries(U).map(([k, u]) => [k, jwt.sign({ id: String(u._id), role: u.role, permissions: [] }, SECRET)]));

const server = spawn("node", ["server.js"], { env: { ...process.env, PORT, MONGO_URI: URI, MONGODB_URI: URI, JWT_SECRET: SECRET }, stdio: "ignore" });
const stop = async () => { server.kill(); await mongoose.disconnect(); };
process.on("exit", () => server.kill());
for (let i = 0; i < 50; i++) { try { await fetch(`${BASE}/schedules/config`); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }

const call = async (who, method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok[who]}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const dayKey = (offset) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return businessTodayKey(d); };
const newTask = async (assignee, due = dayKey(5), extra = {}) => {
  const r = await call("admin", "POST", "/schedules", { title: "Task " + Math.random().toString(36).slice(2, 7), assignedTo: String(U[assignee]._id), dueDate: due, confirmDuplicate: true, confirmNonWorkingDay: true, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body;
};
// FSR-SCH-035: a correction carries the version of the task as the proposer opened it.
const propose = async (who, id, body) => {
  const cur = await call(who, "GET", `/schedules/${id}`);
  return call(who, "POST", `/schedules/${id}/corrections`, { baseVersion: cur.body.version, confirmDuplicate: true, confirmNonWorkingDay: true, ...body });
};
const submit = (who, id, note = "done") => call(who, "PATCH", `/schedules/${id}/submit-completion`, { note });
const approve = (who, id, confirmed = true) => call(who, "PATCH", `/schedules/${id}/approve-completion`, confirmed ? { confirmed: true } : {});
const sendBack = (who, id, reason) => call(who, "PATCH", `/schedules/${id}/reject-completion`, { reason });
const notesFor = (who, event) => Notification.find({ recipient: U[who]._id, ...(event ? { event } : {}) }).lean();

let passed = 0;
const test = async (name, fn) => { try { await fn(); passed++; console.log("  ✓", name); } catch (e) { console.error("  ✗", name, "\n   ", e.message); process.exitCode = 1; } };

console.log("FSR-SCH-011 Completion approval");
await test("Admin without Super Admin role cannot approve or return", async () => {
  const t = await newTask("e1"); await submit("e1", t._id);
  assert.equal((await approve("admin", t._id)).status, 403);
  assert.equal((await sendBack("admin", t._id, "needs work")).status, 403);
});
await test("assignee (staff) cannot approve their own task", async () => {
  const t = await newTask("e1"); await submit("e1", t._id);
  assert.equal((await approve("e1", t._id)).status, 403);
});
await test("a Super Admin who is the assignee cannot approve or return it", async () => {
  const t = await newTask("sa1"); await submit("sa1", t._id);
  assert.equal((await approve("sa1", t._id)).status, 403);
  assert.equal((await sendBack("sa1", t._id, "my own work")).status, 403);
});
await test("a Super Admin who is not the assignee (backup) can review", async () => {
  const t = await newTask("sa1"); await submit("sa1", t._id);
  const r = await approve("sa2", t._id); assert.equal(r.status, 200); assert.equal(r.body.status, "completed");
});
await test("approval needs confirmation", async () => {
  const t = await newTask("e1"); await submit("e1", t._id);
  const r = await approve("sa1", t._id, false); assert.equal(r.status, 400); assert.equal(r.body.confirmationRequired, true);
  assert.equal((await Schedule.findById(t._id)).status, "pending");
});
await test("return needs a 3-500 char reason, stays Pending, notifies assignee with the reason", async () => {
  const t = await newTask("e1"); await submit("e1", t._id);
  assert.equal((await sendBack("sa1", t._id, "")).status, 400);
  assert.equal((await sendBack("sa1", t._id, "ab")).status, 400);
  assert.equal((await sendBack("sa1", t._id, "x".repeat(501))).status, 400);
  const r = await sendBack("sa1", t._id, "Photos are missing");
  assert.equal(r.status, 200); assert.equal(r.body.status, "pending"); assert.equal(r.body.awaitingApproval, false);
  const n = (await notesFor("e1", "completion_rejected")).find((x) => String(x.schedule) === t._id);
  assert.ok(n && n.message.includes("Photos are missing"));
});

console.log("FSR-SCH-013 Completion timeliness");
await test("on-time submission approved after the deadline stays on time", async () => {
  const t = await newTask("e1", dayKey(2)); await submit("e1", t._id);
  // move the clock: the submission was yesterday morning, deadline end of yesterday; approval happens now
  const y = dayKey(-1), end = new Date(`${y}T22:59:59.999Z`);
  await mongoose.connection.collection("schedules").updateOne({ _id: new mongoose.Types.ObjectId(t._id) },
    { $set: { "submission.at": new Date(`${y}T09:00:00Z`), "submission.deadlineAt": end, "submission.dueDate": new Date(`${y}T12:00:00Z`) } });
  const r = await approve("sa1", t._id); assert.equal(r.status, 200);
  assert.equal(r.body.timeliness.onTime, true); assert.equal(r.body.timeliness.daysLate, 0);
  assert.ok(new Date(r.body.timeliness.approvedAt) > new Date(r.body.timeliness.deadlineAt), "approval is after deadline");
  assert.notEqual(r.body.timeliness.submittedAt, r.body.timeliness.approvedAt, "submission and approval time are separate");
});
await test("late submission shows calendar days late", async () => {
  const t = await newTask("e1", dayKey(2)); await submit("e1", t._id);
  const due = dayKey(-3);
  await mongoose.connection.collection("schedules").updateOne({ _id: new mongoose.Types.ObjectId(t._id) },
    { $set: { "submission.deadlineAt": new Date(`${due}T22:59:59.999Z`), "submission.dueDate": new Date(`${due}T12:00:00Z`) } });
  const r = await approve("sa1", t._id);
  assert.equal(r.body.timeliness.onTime, false);
  assert.equal(r.body.timeliness.daysLate, calendarDaysBetween(due, businessTodayKey()));
  assert.equal(r.body.timeliness.daysLate, 3);
});
await test("resubmission uses the newly accepted submission time", async () => {
  const t = await newTask("e1"); const first = await submit("e1", t._id);
  await sendBack("sa1", t._id, "redo it"); await new Promise((r) => setTimeout(r, 1100));
  const second = await submit("e1", t._id);
  assert.ok(new Date(second.body.submission.at) > new Date(first.body.submission.at));
  const raw = await Schedule.findById(t._id); assert.equal(raw.submissionLog.length, 1);
  assert.equal(raw.submissionLog[0].submittedAt.getTime(), new Date(first.body.submission.at).getTime());
});
await test("original and revised deadlines are retained; judged by the deadline at submission", async () => {
  const t = await newTask("e1", dayKey(5));
  const c = await propose("admin", t._id, { reason: "client moved it", dueDate: dayKey(9) });
  assert.equal(c.status, 201);
  assert.equal((await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {})).status, 200);
  const after = (await call("admin", "GET", `/schedules/${t._id}`)).body;
  assert.equal(after.deadlineHistory.length, 2);
  assert.equal(after.originalDueDate.slice(0, 10), dayKey(5)); assert.equal(after.dueDate.slice(0, 10), dayKey(9));
  assert.equal(after.deadlineRevised, true);
  const s = await submit("e1", t._id);
  assert.equal(s.body.submission.dueDate.slice(0, 10), dayKey(9), "snapshot is the revised deadline in force");
  // a later revision must not alter the judgement of an existing submission
  const c2 = await propose("admin", t._id, { reason: "move again", dueDate: dayKey(20) });
  await call("sa2", "PATCH", `/schedules/${t._id}/corrections/${c2.body._id}/approve`, {});
  const now = (await call("admin", "GET", `/schedules/${t._id}`)).body;
  assert.equal(now.deadlineHistory.length, 3); assert.equal(now.timeliness.dueDate, dayKey(9));
});

console.log("FSR-SCH-014 Cancellation");
await test("Admin-only request fails; Super Admin request needs a valid reason and confirmation", async () => {
  const t = await newTask("e1");
  assert.equal((await call("admin", "POST", `/schedules/${t._id}/cancellation`, { reason: "no longer needed", confirmed: true })).status, 403);
  assert.equal((await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "ab", confirmed: true })).status, 400);
  assert.equal((await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "x".repeat(501), confirmed: true })).status, 400);
  assert.equal((await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "no longer needed" })).status, 400);
  assert.equal((await Schedule.findById(t._id)).status, "pending");
});
await test("pending request leaves task Pending; self-approval and Admin approval fail; a second request is refused", async () => {
  const t = await newTask("e1");
  const q = await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "duplicate of another task", confirmed: true });
  assert.equal(q.status, 201);
  assert.equal((await Schedule.findById(t._id)).status, "pending");
  assert.equal((await call("sa1", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/approve`, { confirmed: true })).status, 403);
  assert.equal((await call("admin", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/approve`, { confirmed: true })).status, 403);
  assert.equal((await call("sa2", "POST", `/schedules/${t._id}/cancellation`, { reason: "me too", confirmed: true })).status, 409);
  assert.equal((await call("sa2", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/approve`, {})).status, 400, "needs confirmation");
  assert.equal((await Schedule.findById(t._id)).status, "pending");
});
await test("second Super Admin approves: cancelled, submission kept, staff notified, out of Pending/Overdue", async () => {
  const t = await newTask("e1", dayKey(5)); await submit("e1", t._id, "all done");
  const q = await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "work is no longer required", confirmed: true });
  const a = await call("sa2", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/approve`, { confirmed: true });
  assert.equal(a.status, 200); assert.equal(a.body.schedule.status, "cancelled");
  assert.equal(a.body.schedule.submission.note, "all done", "submission retained");
  assert.equal(a.body.schedule.awaitingApproval, false); assert.equal(a.body.schedule.overdue, false);
  assert.equal(String(a.body.schedule.cancelledBy._id), String(U.sa2._id));
  assert.equal(String(a.body.schedule.cancellationRequestedBy._id), String(U.sa1._id));
  assert.ok((await notesFor("e1", "cancellation_approved")).some((n) => String(n.schedule) === t._id));
  const list = (await call("admin", "GET", "/schedules")).body.find((x) => x._id === t._id);
  assert.equal(list.status, "cancelled");
});
await test("cannot cancel a Completed task, or complete a Cancelled one; completion wins over an open request", async () => {
  const done = await newTask("e1"); await submit("e1", done._id); await approve("sa1", done._id);
  assert.equal((await call("sa1", "POST", `/schedules/${done._id}/cancellation`, { reason: "too late now", confirmed: true })).status, 409);
  const t = await newTask("e1"); await submit("e1", t._id);
  const q = await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "going to cancel", confirmed: true });
  await approve("sa2", t._id);
  const a = await call("sa3", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/approve`, { confirmed: true });
  assert.equal(a.status, 409);
  assert.equal((await Schedule.findById(t._id)).status, "completed");
});
await test("rejected request leaves the task untouched", async () => {
  const t = await newTask("e1");
  const q = await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "maybe cancel", confirmed: true });
  assert.equal((await call("sa2", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/reject`, { note: "keep it" })).status, 200);
  assert.equal((await Schedule.findById(t._id)).status, "pending");
});

console.log("FSR-SCH-015 Terminal records");
await test("Completed and Cancelled tasks cannot be hard-deleted or reopened (data layer)", async () => {
  const done = await newTask("e1"); await submit("e1", done._id); await approve("sa1", done._id);
  const canc = await newTask("e1"); const q = await call("sa1", "POST", `/schedules/${canc._id}/cancellation`, { reason: "not needed any more", confirmed: true });
  await call("sa2", "PATCH", `/schedules/${canc._id}/cancellation/${q.body._id}/approve`, { confirmed: true });
  for (const id of [done._id, canc._id]) {
    await assert.rejects(() => Schedule.deleteOne({ _id: id }), TerminalRecordError);
    await assert.rejects(() => Schedule.findByIdAndDelete(id), TerminalRecordError);
    await assert.rejects(() => Schedule.deleteMany({}), TerminalRecordError);
    await assert.rejects(() => Schedule.updateOne({ _id: id }, { $set: { status: "pending" } }), TerminalRecordError);
    await assert.rejects(() => Schedule.findByIdAndUpdate(id, { status: "pending" }), TerminalRecordError);
    await assert.rejects(async () => { const d = await Schedule.findById(id); await d.deleteOne(); }, TerminalRecordError);
    await assert.rejects(async () => { const d = await Schedule.findById(id); d.status = "pending"; await d.save(); }, TerminalRecordError);
    await assert.rejects(async () => { const d = await Schedule.findById(id); d.title = "edited"; await d.save(); }, TerminalRecordError);
    const r = await Schedule.updateOne({ _id: id }, { $set: { title: "edited" } }); assert.equal(r.modifiedCount, 0, "edit does not land");
    const r2 = await Schedule.updateOne({ _id: id }, { $set: { status: "cancelled" } }); assert.equal(r2.modifiedCount, 0, "no second transition");
    assert.equal((await Schedule.updateOne({ _id: id }, { $set: { archivedAt: new Date() } })).modifiedCount, 1, "archiving still works");
  }
  const pend = await newTask("e1"); await Schedule.deleteOne({ _id: pend._id }); assert.equal(await Schedule.findById(pend._id), null, "Pending tasks are unaffected");
});
await test("terminal tasks refuse corrections, submissions and new cancellations over the API", async () => {
  const done = await newTask("e1"); await submit("e1", done._id); await approve("sa1", done._id);
  assert.equal((await propose("admin", done._id, { reason: "reopen it", title: "New title" })).status, 409);
  assert.equal((await submit("e1", done._id)).status, 409);
  assert.equal((await sendBack("sa2", done._id, "reopening")).status, 409);
});
await test("a linked replacement can be created for a Completed or Cancelled task only; original untouched", async () => {
  const done = await newTask("e1"); await submit("e1", done._id); await approve("sa1", done._id);
  const before = JSON.stringify(await Schedule.findById(done._id).lean());
  const rep = await call("admin", "POST", "/schedules", { title: "Redo the job", assignedTo: String(U.e2._id), dueDate: dayKey(4), replacesSchedule: done._id, confirmDuplicate: true, confirmNonWorkingDay: true });
  assert.equal(rep.status, 201); assert.equal(String(rep.body.replacesSchedule._id), done._id);
  assert.equal(JSON.stringify(await Schedule.findById(done._id).lean()), before, "original unchanged");
  const pend = await newTask("e1");
  assert.equal((await call("admin", "POST", "/schedules", { title: "Nope", assignedTo: String(U.e2._id), dueDate: dayKey(4), replacesSchedule: pend._id })).status, 400);
  assert.equal((await call("admin", "POST", "/schedules", { title: "Nope", assignedTo: String(U.e2._id), dueDate: dayKey(4), replacesSchedule: "zzz" })).status, 400);
});

console.log("FSR-SCH-016 Task history");
await test("history lists every transition with actors, timestamps and reasons", async () => {
  const t = await newTask("e1", dayKey(5));
  const c = await propose("admin", t._id, { reason: "client asked for later", dueDate: dayKey(8), assignedTo: String(U.e2._id) });
  await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {});
  await submit("e2", t._id, "first try");
  await sendBack("sa2", t._id, "Missing the signed form");
  await submit("e2", t._id, "second try");
  await approve("sa2", t._id);
  await call("admin", "POST", "/schedules", { title: "Follow-up", assignedTo: String(U.e1._id), dueDate: dayKey(10), replacesSchedule: t._id, confirmDuplicate: true, confirmNonWorkingDay: true });

  const h = await call("admin", "GET", `/schedules/${t._id}/history`);
  assert.equal(h.status, 200);
  const types = h.body.events.map((e) => e.type);
  assert.deepEqual(types, ["created", "correction_proposed", "correction_applied", "completion_submitted", "completion_returned", "completion_submitted", "completion_approved", "replacement_created"]);
  const ev = Object.fromEntries(h.body.events.map((e) => [e.type, e]));
  assert.equal(ev.created.actor.name, "Adm T"); assert.equal(ev.created.details.assignee.name, "Eng1 T"); assert.equal(ev.created.details.dueDate, dayKey(5));
  assert.equal(ev.correction_proposed.reason, "client asked for later");
  assert.deepEqual(ev.correction_applied.details.changes.map((x) => [x.field, x.from, x.to]).sort(),
    [["assignedTo", "Eng1 T", "Eng2 T"], ["dueDate", dayKey(5), dayKey(8)]].sort());
  assert.equal(ev.correction_applied.actor.name, "Sa1 T");
  assert.equal(ev.completion_returned.reason, "Missing the signed form"); assert.equal(ev.completion_returned.actor.name, "Sa2 T");
  assert.equal(ev.completion_approved.actor.name, "Sa2 T");
  assert.ok(ev.completion_approved.details.submittedAt && ev.completion_approved.details.approvedAt);
  assert.ok(h.body.events.every((e) => e.at), "every event has a timestamp");
  assert.ok(h.body.events.map((e) => +new Date(e.at)).every((v, i, a) => i === 0 || a[i - 1] <= v), "in time order");
  assert.equal(h.body.deadlineHistory.length, 2);
});
await test("cancellation appears in history; access follows the task", async () => {
  const t = await newTask("e1"); await submit("e1", t._id);
  const q = await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "client withdrew the order", confirmed: true });
  await call("sa2", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/approve`, { confirmed: true });
  const h = await call("e1", "GET", `/schedules/${t._id}/history`);
  assert.equal(h.status, 200);
  assert.deepEqual(h.body.events.map((e) => e.type), ["created", "completion_submitted", "cancellation_requested", "cancellation_approved"]);
  const a = h.body.events.at(-1); assert.equal(a.actor.name, "Sa2 T"); assert.equal(a.reason, "client withdrew the order"); assert.equal(a.details.requestedBy.name, "Sa1 T");
  assert.equal((await call("e2", "GET", `/schedules/${t._id}/history`)).status, 403, "other staff cannot see it");
  assert.equal((await call("e1", "GET", `/schedules/zzz/history`)).status, 400);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
await stop();

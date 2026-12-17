// Integration test for the combined Schedule features:
//   FSR-SCH-005, 017, 022, 023, 024, 025, 026, 027, 028, 029, 030, 031, 032-035
// and the places where those features touch each other.
//
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/zutrad_merge_test node tests/schedule-merged.integration.mjs
//
// Starts the real server (server.js) against a THROWAWAY database and EMPTIES it
// first. Refuses to run unless the database name ends in "_test".
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

const URI = process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/zutrad_merge_test";
if (!/_test(\?.*)?$/.test(URI.split("/").pop())) { console.error("Refusing to run: database name must end in _test"); process.exit(2); }
const PORT = 5098, SECRET = "test-secret", BASE = `http://127.0.0.1:${PORT}`;

await mongoose.connect(URI);
await mongoose.connection.dropDatabase();
const { default: User } = await import("../models/User.js");
const { default: Schedule } = await import("../models/Schedule.js");
const { default: Notification } = await import("../models/Notification.js");
const { default: ScheduleCorrection } = await import("../models/ScheduleCorrection.js");
const { default: ScheduleHistory } = await import("../models/ScheduleHistory.js");
const { default: ScheduleExportLog } = await import("../models/ScheduleExportLog.js");
const { businessTodayKey } = await import("../utils/businessTime.js");
const { notifyOverdueTasks } = await import("../jobs/overdueNotifications.js");
const { archiveOldSchedules } = await import("../jobs/archiveSchedules.js");
const { runEndOfDayAlerts } = await import("../jobs/endOfDayAlerts.js");

const mk = async (firstName, role, extra = {}) =>
  User.create({ firstName, surname: "T", email: `${firstName}@t.io`.toLowerCase(), passwordHash: "x", role, isApproved: true, ...extra });
const U = {
  sa1: await mk("Sa1", "superadmin"), sa2: await mk("Sa2", "superadmin"),
  admin: await mk("Adm", "administrator"),
  e1: await mk("Eng1", "engineer"), e2: await mk("Eng2", "engineer"), e3: await mk("Eng3", "engineer"),
};
const tok = (u) => jwt.sign({ id: String(u._id), role: u.role, permissions: [] }, SECRET);
const T = Object.fromEntries(Object.entries(U).map(([k, u]) => [k, tok(u)]));

await mongoose.connection.createCollection("schedulehistories").catch(() => {});
const server = spawn("node", ["server.js"], { env: { ...process.env, PORT, MONGO_URI: URI, MONGODB_URI: URI, JWT_SECRET: SECRET }, stdio: "ignore" });
const stop = async () => { server.kill(); await mongoose.disconnect(); };
process.on("exit", () => server.kill());
for (let i = 0; i < 60; i++) { try { await fetch(`${BASE}/schedules/config`); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }

const call = async (who, method, path, body, raw = false) => {
  const r = await fetch(BASE + path, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${T[who]}` }, body: body ? JSON.stringify(body) : undefined });
  if (raw) return { status: r.status, text: await r.text(), headers: r.headers };
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const dayKey = (offset) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return businessTodayKey(d); };
const OK = { confirmDuplicate: true, confirmNonWorkingDay: true };
let n = 0;
const newTask = async (assignee, due = dayKey(5), extra = {}) => {
  const r = await call("admin", "POST", "/schedules", { title: `Task ${++n} ${Math.random().toString(36).slice(2, 6)}`, assignedTo: String(U[assignee]._id), dueDate: due, ...OK, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body;
};
const propose = async (who, id, body) => {
  const cur = await call(who, "GET", `/schedules/${id}`);
  return call(who, "POST", `/schedules/${id}/corrections`, { baseVersion: cur.body.version, ...OK, ...body });
};
const notes = (who, event) => Notification.find({ recipient: U[who]._id, ...(event ? { event } : {}) }).lean();
// A task that is already past its deadline (the API refuses to create one).
const pastTask = async (assignee, extra = {}) => {
  const t = await newTask(assignee);
  const past = new Date(Date.now() - 3 * 86400000);
  await Schedule.collection.updateOne({ _id: new mongoose.Types.ObjectId(t._id) }, { $set: { deadlineAt: past, dueDate: new Date(past.toISOString().slice(0, 10) + "T12:00:00Z"), ...extra } });
  return t;
};

let passed = 0;
const test = async (name, fn) => { try { await fn(); passed++; console.log("  ✓", name); } catch (e) { console.error("  ✗", name, "\n   ", e.message); process.exitCode = 1; } };

console.log("FSR-SCH-005 Duplicate warning / FSR-SCH-031 Business calendar");
await test("a duplicate Pending task needs explicit confirmation", async () => {
  const first = await newTask("e1", dayKey(6), { title: "Quarterly Review" });
  const dup = await call("admin", "POST", "/schedules", { title: "  quarterly   review ", assignedTo: String(U.e1._id), dueDate: first.dueDate.slice(0, 10), confirmNonWorkingDay: true });
  assert.equal(dup.status, 409); assert.equal(dup.body.needsConfirmation, true);
  assert.equal(await Schedule.countDocuments({ title: /quarterly/i }), 1, "nothing created without confirmation");
  assert.equal((await call("admin", "POST", "/schedules", { title: "Quarterly Review", assignedTo: String(U.e1._id), dueDate: first.dueDate.slice(0, 10), ...OK })).status, 201);
});
await test("only a Super Admin can change the calendar; holiday needs confirmation and the date is never moved", async () => {
  const cal = await call("sa1", "GET", "/schedules/calendar");
  assert.deepEqual(cal.body.workingDays, [1, 2, 3, 4, 5]); assert.equal(cal.body.workdayEnd, "17:00"); assert.equal(cal.body.timezone, "Africa/Lagos");
  const body = { ...cal.body, holidays: [{ date: dayKey(12), name: "Test Holiday" }] };
  assert.equal((await call("admin", "PUT", "/schedules/calendar", body)).status, 403);
  assert.equal((await call("sa1", "PUT", "/schedules/calendar", body)).status, 200);
  const warn = await call("admin", "POST", "/schedules", { title: "Holiday task", assignedTo: String(U.e1._id), dueDate: dayKey(12), confirmDuplicate: true });
  assert.equal(warn.status, 409); assert.equal(warn.body.warnings[0].type, "nonWorkingDay");
  const ok = await call("admin", "POST", "/schedules", { title: "Holiday task", assignedTo: String(U.e1._id), dueDate: dayKey(12), ...OK });
  assert.equal(ok.status, 201); assert.equal(ok.body.dueDate.slice(0, 10), dayKey(12), "due date not moved automatically");
});

console.log("FSR-SCH-017 / 022 / 023 Sorting, archive period, archive view");
await test("active list sorts by due date, then creation time, then id", async () => {
  const d = dayKey(40);
  const a = await newTask("e2", d, { title: "Sort A" }); const b = await newTask("e2", d, { title: "Sort B" }); const c = await newTask("e2", dayKey(39), { title: "Sort C" });
  const list = (await call("admin", "GET", "/schedules")).body.filter((t) => /^Sort /.test(t.title)).map((t) => t.title);
  assert.deepEqual(list, ["Sort C", "Sort A", "Sort B"]);
});
await test("default archive period is 21 days; only a Super Admin changes it; archive keeps history", async () => {
  assert.equal((await call("admin", "GET", "/schedules/config")).body.archiveAfterDays, 21);
  assert.equal((await call("admin", "PATCH", "/schedules/settings", { archiveAfterDays: 5 })).status, 403);
  assert.equal((await call("sa1", "PATCH", "/schedules/settings", { archiveAfterDays: 0 })).status, 400);
  // a Completed task older than 21 days is archived; a recent one is not
  const old = await newTask("e1"); const fresh = await newTask("e1");
  const longAgo = new Date(Date.now() - 30 * 86400000), recent = new Date(Date.now() - 3 * 86400000);
  await Schedule.collection.updateOne({ _id: new mongoose.Types.ObjectId(old._id) }, { $set: { status: "completed", completedAt: longAgo, completedBy: U.sa1._id } });
  await Schedule.collection.updateOne({ _id: new mongoose.Types.ObjectId(fresh._id) }, { $set: { status: "completed", completedAt: recent, completedBy: U.sa1._id } });
  const active = (await call("admin", "GET", "/schedules")).body.map((t) => t._id);
  assert.ok(!active.includes(old._id) && active.includes(fresh._id));
  await archiveOldSchedules();
  assert.ok((await Schedule.findById(old._id)).archivedAt, "old task stamped archived, not deleted");
  // changing the period moves the cutoff at once
  assert.equal((await call("sa1", "PATCH", "/schedules/settings", { archiveAfterDays: 2 })).status, 200);
  assert.ok(!(await call("admin", "GET", "/schedules")).body.map((t) => t._id).includes(fresh._id));
  assert.equal((await call("sa1", "PATCH", "/schedules/settings", { archiveAfterDays: 21 })).status, 200);
});
await test("archive: admins search everyone; staff get only their own and cannot reach another assignee", async () => {
  const mine = await newTask("e1", dayKey(7), { title: "Archive mine" }); const theirs = await newTask("e2", dayKey(7), { title: "Archive theirs" });
  const longAgo = new Date(Date.now() - 40 * 86400000);
  for (const t of [mine, theirs]) await Schedule.collection.updateOne({ _id: new mongoose.Types.ObjectId(t._id) }, { $set: { status: "completed", completedAt: longAgo, completedBy: U.sa1._id } });
  const asAdmin = (await call("admin", "GET", "/schedules/archive?q=Archive")).body;
  assert.equal(asAdmin.items.length, 2);
  const asStaff = (await call("e1", "GET", `/schedules/archive?assignee=${U.e2._id}`)).body;
  assert.deepEqual(asStaff.items.map((t) => t.title).filter((x) => /^Archive/.test(x)), ["Archive mine"]);
  assert.ok(asStaff.items.every((t) => String(t.assignedTo._id) === String(U.e1._id)), "only their own");
  assert.equal((await call("e1", "GET", `/schedules/${theirs._id}/history`)).status, 403, "another assignee's history is not reachable");
  assert.equal((await call("e1", "GET", `/schedules/${mine._id}/history`)).status, 200);
});

console.log("FSR-SCH-026 Assignment notifications");
await test("assignee is told on assignment; assignee and creator on completion; once per event", async () => {
  const t = await newTask("e1");
  assert.equal((await notes("e1", "task_assigned")).filter((x) => String(x.schedule) === t._id).length, 1);
  await call("e1", "PATCH", `/schedules/${t._id}/submit-completion`, { note: "done" });
  assert.ok((await notes("sa2", "completion_submitted")).length >= 1, "eligible reviewers told on submission");
  assert.equal((await notes("sa1", "completion_submitted")).filter((x) => String(x.schedule) === t._id).length, 1);
  const ap = await call("sa1", "PATCH", `/schedules/${t._id}/approve-completion`, { confirmed: true });
  assert.equal(ap.status, 200);
  assert.equal((await notes("e1", "completion_approved")).filter((x) => String(x.schedule) === t._id).length, 1);
  assert.equal((await notes("admin", "completion_approved")).filter((x) => String(x.schedule) === t._id).length, 1, "creator told");
});
await test("cancellation notifies assignee and creator (and the requester)", async () => {
  const t = await newTask("e3");
  const q = await call("sa1", "POST", `/schedules/${t._id}/cancellation`, { reason: "not needed any more", confirmed: true });
  assert.equal(q.status, 201);
  assert.equal((await call("sa2", "PATCH", `/schedules/${t._id}/cancellation/${q.body._id}/approve`, { confirmed: true })).status, 200);
  for (const who of ["e3", "admin", "sa1"]) assert.ok((await Notification.find({ recipient: U[who]._id, schedule: t._id, event: /cancellation_approved/ })).length >= 1, who);
});

console.log("FSR-SCH-027 Overdue notifications (and their effect on corrections)");
await test("overdue alert: one per recipient per deadline version; not while awaiting approval; weekly reminder", async () => {
  const t = await pastTask("e1");
  assert.ok(await notifyOverdueTasks() >= 1);
  const first = (await Notification.find({ schedule: t._id, event: "task_overdue" })).length;
  assert.ok(first >= 2, "assignee and admins");
  await notifyOverdueTasks(); assert.equal((await Notification.find({ schedule: t._id, event: "task_overdue" })).length, first, "no repeat on the next run");
  await notifyOverdueTasks(new Date(Date.now() + 8 * 86400000));
  assert.equal((await Notification.find({ schedule: t._id, event: "task_overdue" })).length, first * 2, "weekly reminder");
  const w = await pastTask("e2", { awaitingApproval: true, submission: { sid: new mongoose.Types.ObjectId(), by: U.e2._id, at: new Date(), note: "" } });
  await notifyOverdueTasks(); assert.equal((await Notification.find({ schedule: w._id, event: "task_overdue" })).length, 0, "review reminders are separate");
});
await test("the overdue job does not move the task version, so open corrections are not made stale", async () => {
  const t = await pastTask("e1");
  const c = await propose("admin", t._id, { reason: "fix the title", title: "Renamed while overdue" });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  await notifyOverdueTasks(new Date(Date.now() + 9 * 86400000)); // writes overdueNotice on the task
  const ap = await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {});
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
});

console.log("FSR-SCH-028 Deactivated assignees");
await test("deactivating a person with Pending tasks notifies Admins; tasks are kept and flagged", async () => {
  const t = await newTask("e3", dayKey(8));
  const r = await call("sa1", "PATCH", `/auth/users/${U.e3._id}/active`, { isActive: false });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.pendingTasks >= 1);
  assert.ok((await notes("admin", "assignee_deactivated")).length >= 1);
  const after = (await call("admin", "GET", `/schedules/${t._id}`)).body;
  assert.equal(after.status, "pending"); assert.equal(after.assigneeInactive, true);
  assert.equal((await propose("admin", t._id, { reason: "give to someone else", assignedTo: String(U.e3._id) })).status, 400, "a deactivated person is not an eligible assignee");
  await call("sa1", "PATCH", `/auth/users/${U.e3._id}/active`, { isActive: true });
});

console.log("Deactivation is enforced everywhere");
await test("a deactivated account is refused at login and on every module, immediately; reactivating restores it", async () => {
  const bcrypt = (await import("bcryptjs")).default;
  const v = await mk("Vic", "engineer", { passwordHash: await bcrypt.hash("Passw0rd!x", 4) });
  T.vic = tok(v); U.vic = v;
  const login = () => fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "vic@t.io", password: "Passw0rd!x" }) });
  assert.equal((await login()).status, 200, "active person signs in");
  assert.equal((await call("vic", "GET", "/auth/me")).status, 200);
  assert.equal((await call("sa1", "PATCH", `/auth/users/${v._id}/active`, { isActive: false })).status, 200);
  const l = await login(); const lb = await l.json();
  assert.equal(l.status, 403); assert.equal(lb.code, "ACCOUNT_DEACTIVATED");
  const wrong = await fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "vic@t.io", password: "nope" }) });
  assert.equal(wrong.status, 401, "status is not revealed without the right password");
  for (const path of ["/auth/me", "/schedules", "/clients", "/store", "/supply", "/reports", "/maintenance", "/calendar/events"]) {
    const r = await call("vic", "GET", path);
    assert.equal(r.status, 403, `${path} -> ${r.status}`); assert.equal(r.body.code, "ACCOUNT_DEACTIVATED", path);
  }
  assert.equal((await fetch(`${BASE}/clients`)).status, 401, "client list needs a login");
  assert.equal((await call("sa1", "PATCH", `/auth/users/${v._id}/active`, { isActive: true })).status, 200);
  assert.equal((await call("vic", "GET", "/clients")).status, 200, "active person still reads clients");
  assert.equal((await login()).status, 200); assert.equal((await call("vic", "GET", "/auth/me")).status, 200);
  const ghost = jwt.sign({ id: String(new mongoose.Types.ObjectId()), role: "engineer", permissions: [] }, SECRET);
  assert.equal((await fetch(`${BASE}/auth/me`, { headers: { Authorization: `Bearer ${ghost}` } })).status, 401, "deleted account");
});

console.log("FSR-SCH-029 Notification inbox");
await test("unread count, newest first, mark read persists; reassigned-away person sees no task details", async () => {
  const t = await newTask("e1", dayKey(9), { title: "Secret client task" });
  const before = (await call("e1", "GET", "/schedules/notifications")).body;
  assert.ok(before.unreadCount >= 1);
  const times = before.items.map((i) => new Date(i.createdAt).getTime()); assert.deepEqual(times, [...times].sort((a, b) => b - a));
  const mine = before.items.find((i) => i.event === "task_assigned");
  assert.equal((await call("e1", "PATCH", `/schedules/notifications/${mine._id}/read`)).status, 200);
  assert.equal((await call("e2", "PATCH", `/schedules/notifications/${mine._id}/read`)).status, 404, "someone else's notification looks missing");
  assert.equal((await call("e1", "GET", "/schedules/notifications")).body.unreadCount, before.unreadCount - 1);
  const c = await propose("admin", t._id, { reason: "e2 takes over", assignedTo: String(U.e2._id) });
  assert.equal((await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {})).status, 200);
  const inbox = (await call("e1", "GET", "/schedules/notifications")).body.items;
  assert.ok(inbox.every((i) => !JSON.stringify(i).includes("Secret client task") || !i.restricted), "no out-of-scope details");
  const restricted = inbox.filter((i) => i.restricted);
  assert.ok(restricted.length >= 1 && restricted.every((i) => !i.link), "link removed once access is lost");
  assert.ok(!restricted.some((i) => /Secret client task/.test(i.message)));
});

console.log("FSR-SCH-032 to 035 Corrections: edit, reassignment, history, integrity");
await test("stale baseVersion is refused with a conflict; self-approval fails; unapproved change has no effect", async () => {
  const t = await newTask("e1", dayKey(14));
  const cur = (await call("admin", "GET", `/schedules/${t._id}`)).body;
  const stale = await call("admin", "POST", `/schedules/${t._id}/corrections`, { baseVersion: cur.version - 1000, reason: "old copy", title: "Old edit", ...OK });
  assert.equal(stale.status, 409); assert.equal(stale.body.conflict, true);
  const c = await propose("sa1", t._id, { reason: "my own change", title: "Self approved?" });
  assert.equal((await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {})).status, 403);
  assert.equal((await Schedule.findById(t._id)).title, t.title, "unapproved change leaves the task unchanged");
});
await test("approval changes the same task, writes one history row and notifies new + previous assignee; reject writes none", async () => {
  const t = await newTask("e1", dayKey(15), { title: "Move me" });
  const c = await propose("admin", t._id, { reason: "reassign and retitle", title: "Moved", assignedTo: String(U.e2._id) });
  assert.equal(c.status, 201);
  const ap = await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {});
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  assert.equal(ap.body.schedule._id, t._id); assert.equal(await Schedule.countDocuments({ title: "Moved" }), 1, "no duplicate record");
  const rows = await ScheduleHistory.find({ schedule: t._id }).lean(); assert.equal(rows.length, 1);
  assert.equal(rows[0].previousAssignee.name, "Eng1 T"); assert.equal(rows[0].newAssignee.name, "Eng2 T");
  assert.deepEqual(rows[0].changes.map((x) => x.field).sort(), ["assignedTo", "title"]);
  assert.equal((await Notification.find({ recipient: U.e2._id, event: "correction_applied", schedule: t._id })).length, 1); assert.equal((await Notification.find({ recipient: U.e1._id, event: "correction_applied", schedule: t._id })).length, 1);
  const rej = await propose("admin", t._id, { reason: "another idea", title: "Rejected title" });
  assert.equal((await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${rej.body._id}/reject`, { note: "no" })).status, 200);
  assert.equal(await ScheduleHistory.countDocuments({ schedule: t._id }), 1, "none for rejected attempts");
  const hist = (await call("admin", "GET", `/schedules/${t._id}/history`)).body;
  assert.equal(hist.corrections.length, 1, "history endpoint carries the applied corrections");
  assert.ok(hist.events.some((e) => e.type === "correction_applied") && hist.events.some((e) => e.type === "correction_rejected"));
});
await test("a due-date correction keeps the original deadline in deadline history", async () => {
  const t = await newTask("e1", dayKey(16));
  const c = await propose("admin", t._id, { reason: "later please", dueDate: dayKey(21) });
  assert.equal((await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {})).status, 200);
  const after = (await call("admin", "GET", `/schedules/${t._id}`)).body;
  assert.equal(after.deadlineHistory.length, 2); assert.equal(after.originalDueDate.slice(0, 10), dayKey(16)); assert.equal(after.dueDate.slice(0, 10), dayKey(21));
});
await test("a task completed after the correction was proposed makes it stale, not applied", async () => {
  const t = await newTask("e1", dayKey(17));
  const c = await propose("admin", t._id, { reason: "rename", title: "Too late" });
  await call("e1", "PATCH", `/schedules/${t._id}/submit-completion`, { note: "x" });
  await call("sa2", "PATCH", `/schedules/${t._id}/approve-completion`, { confirmed: true });
  const ap = await call("sa1", "PATCH", `/schedules/${t._id}/corrections/${c.body._id}/approve`, {});
  assert.equal(ap.status, 409); assert.equal((await Schedule.findById(t._id)).title, t.title);
  assert.equal((await ScheduleCorrection.findById(c.body._id)).status, "stale");
});

console.log("FSR-SCH-024 Export");
await test("Admins export CSV and it is logged; staff need an explicit grant and only get their own tasks; denied attempts are logged", async () => {
  const r = await call("admin", "GET", `/schedules/export?from=${dayKey(-1)}&to=${dayKey(60)}&status=all`, null, true);
  assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/csv/); assert.ok(r.text.split("\r\n").length > 3);
  assert.equal((await call("e1", "GET", "/schedules/export", null, true)).status, 403);
  assert.ok(await ScheduleExportLog.countDocuments({ result: "denied", user: U.e1._id }) >= 1);
  assert.ok(await ScheduleExportLog.countDocuments({ result: "exported", user: U.admin._id }) >= 1);
  assert.equal((await call("admin", "PATCH", `/auth/users/${U.e1._id}/permissions`, { permissions: ["schedule:export"] })).status, 403, "only a Super Admin grants it");
  assert.equal((await call("sa1", "PATCH", `/auth/users/${U.e1._id}/permissions`, { permissions: ["schedule:export", "schedule:import"] })).status, 200);
  // "Archived" follows the archive period even before the hourly job has stamped the row
  const old = await newTask("e1", dayKey(8), { title: "Export old closed" });
  await Schedule.collection.updateOne({ _id: new mongoose.Types.ObjectId(old._id) }, { $set: { status: "completed", completedAt: new Date(Date.now() - 40 * 86400000), completedBy: U.sa1._id } });
  const csv = (await call("admin", "GET", "/schedules/export?status=completed", null, true)).text.split("\r\n").find((l) => l.includes("Export old closed"));
  assert.match(csv, /,Yes,\d{4}-/, "old closed task exported as archived");
  const own = await call("e1", "GET", "/schedules/export", null, true);
  assert.equal(own.status, 200);
  const dataRows = own.text.trim().split("\r\n").slice(1);
  assert.ok(dataRows.length > 0 && dataRows.every((l) => l.includes("Eng1 T")), "only their own records");
});

console.log("FSR-SCH-025 Import");
await test("authorised employee imports a scoped batch atomically; duplicates, out-of-scope people and unauthorised users are refused", async () => {
  await call("sa1", "PUT", `/schedules/access/${U.e1._id}`, { scope: [String(U.e2._id)] });
  const row = (who, title, due = dayKey(30)) => ({ title, description: "", assignedTo: String(U[who]._id), dueDate: due });
  assert.equal((await call("e2", "POST", "/schedules/bulk", { items: [row("e2", "x1")] })).status, 403, "unauthorised employee");
  assert.equal((await call("e2", "POST", "/schedules", { title: "Manual", assignedTo: String(U.e2._id), dueDate: dayKey(30) })).status, 403, "still no manual assignment");
  const bad = await call("e1", "POST", "/schedules/bulk", { items: [row("e2", "Imp ok"), row("sa1", "Imp out of scope")], confirmNonWorkingDay: true });
  assert.equal(bad.status, 422); assert.equal(await Schedule.countDocuments({ title: /^Imp / }), 0, "nothing saved");
  const dup = await call("e1", "POST", "/schedules/bulk", { items: [row("e2", "Imp dup"), row("e2", "imp  dup")], confirmNonWorkingDay: true });
  assert.equal(dup.status, 422); assert.equal(await Schedule.countDocuments({ title: /^Imp dup/i }), 0);
  const dry = await call("e1", "POST", "/schedules/bulk", { items: [row("e2", "Imp good A"), row("e2", "Imp good B")], dryRun: true });
  assert.equal(dry.status, 200); assert.equal(await Schedule.countDocuments({ title: /^Imp good/ }), 0, "preview saves nothing");
  const ok = await call("e1", "POST", "/schedules/bulk", { items: [row("e2", "Imp good A"), row("e2", "Imp good B")], confirmNonWorkingDay: true });
  assert.equal(ok.status, 201, JSON.stringify(ok.body)); assert.equal(ok.body.count, 2);
  const saved = await Schedule.find({ title: /^Imp good/ }).lean();
  assert.ok(saved.every((s) => String(s.importedBy) === String(U.e1._id) && s.importBatchId && s.deadlineHistory.length === 1));
  assert.equal((await Notification.find({ recipient: U.e2._id, event: "task_assigned", schedule: saved[0]._id })).length, 1, "assignee told");
  const big = await call("e1", "POST", "/schedules/bulk", { items: Array.from({ length: 501 }, (_, i) => row("e2", `Big ${i}`)) });
  assert.equal(big.status, 400);
});

console.log("FSR-SCH-030 End-of-day warning");
await test("16:30 reminder to assignee, 17:00 alert to Admins, review alert to eligible Super Admins; none on a non-working day", async () => {
  // Monday 7 Dec 2026, Africa/Lagos (UTC+1): 16:30 local = 15:30Z, 17:00 local = 16:00Z
  const monday = "2026-12-07";
  const pend = await newTask("e1", monday, { title: "EOD pending" }); const wait = await newTask("e2", monday, { title: "EOD waiting" });
  await Schedule.collection.updateOne({ _id: new mongoose.Types.ObjectId(wait._id) }, { $set: { awaitingApproval: true, submission: { sid: new mongoose.Types.ObjectId(), by: U.e2._id, at: new Date(), note: "" } } });
  assert.equal((await runEndOfDayAlerts(new Date("2026-12-07T15:00:00Z"))).phase, "none");
  assert.equal((await runEndOfDayAlerts(new Date("2026-12-07T15:30:00Z"))).phase, "reminder");
  assert.equal((await Notification.find({ recipient: U.e1._id, event: "eod_reminder", schedule: pend._id })).length, 1);
  assert.equal((await Notification.find({ event: "eod_reminder", schedule: wait._id })).length, 0, "no reminder for a task awaiting approval");
  await runEndOfDayAlerts(new Date("2026-12-07T15:31:00Z")); assert.equal((await Notification.find({ recipient: U.e1._id, event: "eod_reminder", schedule: pend._id })).length, 1, "once");
  assert.equal((await runEndOfDayAlerts(new Date("2026-12-07T16:00:00Z"))).phase, "closing");
  assert.equal((await Notification.find({ recipient: U.admin._id, event: "eod_alert", schedule: pend._id })).length, 1);
  assert.equal((await Notification.find({ recipient: U.admin._id, event: "eod_alert", schedule: wait._id })).length, 0, "assignee not blamed");
  assert.ok((await Notification.find({ recipient: U.sa1._id, event: "eod_review", schedule: wait._id })).length === 1, "review alert to Super Admin reviewers");
  assert.equal((await runEndOfDayAlerts(new Date("2026-12-06T16:00:00Z"))).phase, "none", "Sunday");
  const task = await Schedule.findById(pend._id); assert.equal(task.status, "pending");
  assert.ok(new Date("2026-12-07T16:00:00Z") < task.deadlineAt, "not Overdue early");
});

console.log(`\n${passed} passed`);
await stop();
process.exit(process.exitCode || 0);

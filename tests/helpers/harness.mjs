// Shared set-up for the NFSR-SCH integration tests.
//
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017/anything_test?replicaSet=rs0 node tests/<file>.integration.mjs
//
// Each test file gets its OWN throwaway database (named by the file, always ending
// in "_test"), which is EMPTIED first. The real server (server.js) is started
// against it with fault injection enabled. Use a replica-set URI to test the real
// transaction path; a standalone URI tests the undo-based fallback.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

export const startHarness = async ({ dbName, port, env: extraEnv = {}, users = null, clamd = false }) => {
  // clamd:true starts tests/helpers/fakeClamd.mjs (random port) and points the server at it, so suites that upload evidence
  // do not fail closed (503 SCAN_FAILED) on a machine without ClamAV. Suites that need the scanner address themselves
  // (e.g. a custom "decide" function) start it and pass env: clam.env instead.
  const fake = clamd ? await (await import("./fakeClamd.mjs")).startFakeClamd() : null;
  const env = { ...(fake ? fake.env : {}), ...extraEnv };
  if (!/_test$/.test(dbName)) throw new Error("test database names must end in _test");
  const base = new URL(process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/x_test");
  base.pathname = `/${dbName}`;
  const URI = base.toString();
  const SECRET = "test-secret";
  const BASE = `http://127.0.0.1:${port}`;

  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const M = {
    User: (await import("../../models/User.js")).default,
    Schedule: (await import("../../models/Schedule.js")).default,
    Notification: (await import("../../models/Notification.js")).default,
    ScheduleCorrection: (await import("../../models/ScheduleCorrection.js")).default,
    ScheduleCancellation: (await import("../../models/ScheduleCancellation.js")).default,
    ScheduleHistory: (await import("../../models/ScheduleHistory.js")).default,
    ScheduleAudit: (await import("../../models/ScheduleAudit.js")).default,
    PendingNotification: (await import("../../models/PendingNotification.js")).default,
    ScheduleSettings: (await import("../../models/ScheduleSettings.js")).default,
  };
  const time = await import("../../utils/businessTime.js");

  const mk = (firstName, role, extra = {}) =>
    M.User.create({ firstName, surname: "T", email: `${firstName}@t.io`.toLowerCase(), passwordHash: "x", role, isApproved: true, ...extra });
  const spec = users ?? { sa1: "superadmin", sa2: "superadmin", sa3: "superadmin", admin: "administrator", e1: "engineer", e2: "engineer", e3: "engineer" };
  const U = {};
  for (const [k, role] of Object.entries(spec)) U[k] = await mk(k[0].toUpperCase() + k.slice(1), role);
  const T = Object.fromEntries(Object.entries(U).map(([k, u]) => [k, jwt.sign({ id: String(u._id), role: u.role, permissions: [] }, SECRET)]));

  let server;
  const boot = async () => {
    server = spawn("node", ["server.js"], {
      env: { ...process.env, PORT: String(port), MONGO_URI: URI, MONGODB_URI: URI, JWT_SECRET: SECRET, SCHEDULE_FAULT_INJECTION: "1", ...env },
      stdio: process.env.HARNESS_LOG ? ["ignore", "inherit", "inherit"] : "ignore",
    });
    for (let i = 0; i < 80; i++) { try { await fetch(`${BASE}/schedules/config`); return; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  };
  // CP010 (Store): refuse to run if something already answers on the port, otherwise the tests would talk to that other server and its database.
  if (await fetch(`${BASE}/schedules/config`).then(() => true, () => false)) { await fake?.close(); throw new Error(`port ${port} is already in use by another server; stop it before running this test`); }
  await boot();
  process.on("exit", () => server?.kill());
  const restart = async () => { server.kill(); await new Promise((r) => setTimeout(r, 400)); await boot(); };
  const stop = async () => { server.kill(); await mongoose.disconnect(); await fake?.close(); };

  const call = async (who, method, path, body, { raw = false, token = undefined } = {}) => {
    const headers = { "Content-Type": "application/json" };
    const t = token !== undefined ? token : who ? T[who] : null;
    if (t) headers.Authorization = `Bearer ${t}`;
    const r = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (raw) return { status: r.status, text: await r.text(), headers: r.headers };
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  // CP029 safety guard: the spawned server must be on the TEST database. If a token for a user that exists in the test
  // database is rejected as "account no longer exists", the server is connected somewhere else (e.g. a MONGODB_URI in .env).
  {
    const probeUser = Object.keys(T)[0];
    const probe = await call(probeUser, "GET", "/schedules");
    if (probe.status === 401 && /no longer exists/i.test(JSON.stringify(probe.body))) {
      server.kill(); await mongoose.disconnect();
      throw new Error("ABORTED: the test server is NOT using the test database " + URI.replace(/\/\/[^@]*@/, "//***@") + " (a test user was not found). Check .env for MONGODB_URI/MONGO_URI overrides. Nothing was tested.");
    }
  }
  const dayKey = (offset) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return time.businessTodayKey(d); };
  const OK = { confirmDuplicate: true, confirmNonWorkingDay: true };
  let n = 0;
  const newTask = async (assignee, due = dayKey(5), extra = {}) => {
    const r = await call("admin", "POST", "/schedules", { title: `Task ${++n} ${Math.random().toString(36).slice(2, 6)}`, assignedTo: String(U[assignee]._id), dueDate: due, ...OK, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const propose = async (who, id, body) => {
    const cur = await call(who, "GET", `/schedules/${id}`);
    return call(who, "POST", `/schedules/${id}/corrections`, { baseVersion: cur.body.version, ...OK, ...body });
  };
  const submit = (who, id, note = "done") => call(who, "PATCH", `/schedules/${id}/submit-completion`, { note });
  const approve = (who, id) => call(who, "PATCH", `/schedules/${id}/approve-completion`, { confirmed: true });
  const sendBack = (who, id, reason = "needs more work") => call(who, "PATCH", `/schedules/${id}/reject-completion`, { reason });
  const approveCorr = (who, id, cid) => call(who, "PATCH", `/schedules/${id}/corrections/${cid}/approve`, {});
  const requestCancel = (who, id, reason = "no longer needed") => call(who, "POST", `/schedules/${id}/cancellation`, { reason, confirmed: true });
  const approveCancel = (who, id, cid) => call(who, "PATCH", `/schedules/${id}/cancellation/${cid}/approve`, { confirmed: true });
  const arm = (step, times = 1) => call("sa1", "PUT", "/schedules/__fault", { step, times });
  const oid = (v) => new mongoose.Types.ObjectId(String(v));
  // A task already past its deadline (the API refuses to create one).
  const pastTask = async (assignee, extra = {}, daysAgo = 3) => {
    const t = await newTask(assignee);
    const past = new Date(Date.now() - daysAgo * 86400000);
    await M.Schedule.collection.updateOne({ _id: oid(t._id) }, { $set: { deadlineAt: past, dueDate: new Date(past.toISOString().slice(0, 10) + "T12:00:00Z"), ...extra } });
    return t;
  };

  let passed = 0;
  const test = async (name, fn) => {
    try { await fn(); passed++; console.log("  ✓", name); }
    catch (e) { console.error("  ✗", name, "\n   ", e.stack?.split("\n").slice(0, +(process.env.STACK_LINES || 3)).join("\n    ") ?? e.message); process.exitCode = 1; }
  };
  const finish = async () => { console.log(`\n${passed} passed`); await stop(); process.exit(process.exitCode || 0); };
  const p95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]; };

  return { BASE, ...M, time, mongoose, U, T, call, dayKey, OK, newTask, propose, submit, approve, sendBack, approveCorr, requestCancel, approveCancel, arm, oid, pastTask, test, finish, restart, p95, URI, BASE };
};

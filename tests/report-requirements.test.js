import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
process.env.JWT_SECRET = "test-secret";

import User from "../models/User.js";
import Report from "../models/Report.js";
import Client from "../models/Client.js";
import AuditLog from "../models/AuditLog.js";
import reportRoutes from "../routes/report.js";
import { parseListQuery, validateReason } from "../utils/reportInput.js";
import { toCsv, csvCell } from "../utils/csv.js";
import { classifyReport, deletionBlockers, retentionEndsAt, terminalSince } from "../utils/reportRetention.js";

const DAY = 24 * 60 * 60 * 1000;

// ── pure rules ─────────────────────────────────────────────────────────
test("reasons are mandatory, trimmed and bounded", () => {
  assert.ok(validateReason("   ").error);
  assert.ok(validateReason(undefined).error);
  assert.ok(validateReason(["x"]).error);
  assert.ok(validateReason("x".repeat(1001)).error);
  assert.equal(validateReason("  bad data ").value, "bad data");
});
test("history query: defaults, valid filters, refuses operators and arrays", () => {
  assert.deepEqual(parseListQuery({}), { status: "all", q: "" });
  assert.deepEqual(parseListQuery({ status: "archived", q: " acme " }), { status: "archived", q: "acme" });
  for (const status of ["bogus", ["pending"], { $ne: "x" }]) assert.ok(parseListQuery({ status }).error);
  assert.ok(parseListQuery({ q: { $ne: "" } }).error);
  assert.ok(parseListQuery({ q: ["a", "b"] }).error);
  assert.ok(parseListQuery({ q: "x".repeat(101) }).error);
});
test("retention class: invoice/PO/waybill => tax_accounting", () => {
  assert.equal(classifyReport({ invoiceNumber: "I-1" }), "tax_accounting");
  assert.equal(classifyReport({ waybillNumber: " W " }), "tax_accounting");
  assert.equal(classifyReport({ lineNumber: "3", invoiceNumber: "  " }), "operational");
});
test("deletion blockers: live, unarchived, hold, premature, and the allowed case", () => {
  const now = new Date("2030-01-01T00:00:00Z");
  const old = new Date(now - 3000 * DAY);
  const base = { status: "approved", archived: true, closedAt: old, retentionClass: "operational", legalHold: { active: false } };
  assert.deepEqual(deletionBlockers(base, now), []);
  assert.ok(deletionBlockers({ ...base, status: "pending" }, now).length);
  assert.ok(deletionBlockers({ ...base, archived: false }, now).length);
  assert.match(deletionBlockers({ ...base, legalHold: { active: true } }, now).join(" "), /legal hold/);
  assert.match(deletionBlockers({ ...base, closedAt: new Date(now - 100 * DAY) }, now).join(" "), /retention/);
  // tax evidence outlives the operational period
  const mid = new Date(now - 3 * 365 * DAY);
  assert.deepEqual(deletionBlockers({ ...base, closedAt: mid }, now), []);
  assert.ok(deletionBlockers({ ...base, closedAt: mid, retentionClass: "tax_accounting" }, now).length);
});
test("terminalSince falls back to last live review, then updatedAt", () => {
  const r1 = new Date("2025-01-01"), r2 = new Date("2025-02-01");
  assert.deepEqual(terminalSince({ reviews: [{ reviewedAt: r1 }, { reviewedAt: r2, invalidated: true }] }), r1);
  assert.deepEqual(terminalSince({ reviews: [], updatedAt: r2 }), r2);
  assert.ok(retentionEndsAt({ closedAt: r1, retentionClass: "tax_accounting" }) > retentionEndsAt({ closedAt: r1, retentionClass: "operational" }));
});

// ── routes, with the database stubbed out ──────────────────────────────
const ids = { exporter: "f".repeat(24), staff: "a".repeat(24), admin: "b".repeat(24), sa1: "c".repeat(24), sa2: "d".repeat(24), report: "e".repeat(24) };
const users = {
  [ids.exporter]: { role: "engineer", permissions: ["reports", "reportExport"], isApproved: true },
  [ids.staff]: { role: "engineer", permissions: ["reports", "reportSubmit"], isApproved: true },
  [ids.admin]: { role: "administrator", permissions: ["reports"], isApproved: true },
  [ids.sa1]: { role: "superadmin", permissions: [], isApproved: true },
  [ids.sa2]: { role: "superadmin", permissions: [], isApproved: true },
};
const audits = [];
AuditLog.create = async (doc) => { audits.push(doc); return doc; };
Client.find = () => ({ select: () => ({ lean: async () => [] }) });
User.find = () => ({ select: () => ({ lean: async () => [] }) });
// verifyToken / loadActiveUser read the account with .select(...).lean(), so the stub must support the whole chain.
User.findById = (id) => { const row = users[id] ?? null; const q = { select: () => q, lean: () => q, then: (a, b) => Promise.resolve(row).then(a, b) }; return q; };
let stored;
const thenable = (value) => { const q = { select: () => q, populate: () => q, then: (a, b) => Promise.resolve(value).then(a, b) }; return q; };
Report.findById = () => thenable(stored);
let lastFilter;
let findResult = [];
Report.find = (f) => { lastFilter = f; const q = { sort: () => q, skip: () => q, limit: () => q, populate: () => q, select: () => q, lean: () => q, then: (a, b) => Promise.resolve(findResult).then(a, b) }; return q; };
Report.countDocuments = async () => 0;

const app = express(); app.use(express.json()); app.use("/reports", reportRoutes);
const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
test.after(() => server.close());
const call = async (who, method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/reports${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt.sign({ id: ids[who] }, "test-secret")}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const pendingReport = (submitter) => ({ _id: ids.report, user: submitter, status: "pending", archived: false, version: 1 });

test("FSR-REP-006: only a Super Admin may reject", async () => {
  stored = pendingReport(ids.staff);
  assert.equal((await call("admin", "PATCH", `/${ids.report}/reject`, { reason: "no" })).status, 403);
  assert.equal((await call("staff", "PATCH", `/${ids.report}/reject`, { reason: "no" })).status, 403);
});
test("FSR-REP-006: reason is mandatory", async () => {
  stored = pendingReport(ids.staff);
  for (const reason of [undefined, "", "   ", 5]) {
    assert.equal((await call("sa1", "PATCH", `/${ids.report}/reject`, { reason })).status, 400);
  }
});
test("FSR-REP-006: self-review and non-Pending rejections fail", async () => {
  stored = pendingReport(ids.sa1);
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/reject`, { reason: "x" })).status, 403);
  stored = { ...pendingReport(ids.staff), status: "approved" };
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/reject`, { reason: "x" })).status, 409);
  stored = { ...pendingReport(ids.staff), archived: true };
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/reject`, { reason: "x" })).status, 409);
});
test("FSR-REP-007/008: bad filters are refused; staff queries are scoped to their own reports", async () => {
  assert.equal((await call("staff", "GET", "?status=bogus")).status, 400);
  assert.equal((await call("staff", "GET", "?q[$ne]=x")).status, 400);
  assert.equal((await call("staff", "GET", "/summary?q[$ne]=x")).status, 400);
  const ok = await call("staff", "GET", "?status=archived");
  assert.equal(ok.status, 200);
  assert.deepEqual(lastFilter.$and[0].$and[0], { user: ids.staff });   // scope comes first, always ANDed
  assert.deepEqual(lastFilter.$and[1], { archived: true });
  await call("admin", "GET", "?status=pending");
  assert.deepEqual(lastFilter.$and[0].$and[0], {});                    // reviewers: all reports
  assert.deepEqual(lastFilter.$and[1], { archived: { $ne: true }, status: "pending" });
});
test("FSR-REP-010: deletion routes are Super Admin only; approver must differ", async () => {
  for (const who of ["staff", "admin"]) {
    assert.equal((await call(who, "POST", `/${ids.report}/deletion-request`, { reason: "r" })).status, 403);
    assert.equal((await call(who, "POST", `/${ids.report}/deletion-approve`)).status, 403);
    assert.equal((await call(who, "PATCH", `/${ids.report}/archive`)).status, 403);
    assert.equal((await call(who, "PATCH", `/${ids.report}/legal-hold`, { active: true, reason: "r" })).status, 403);
  }
  stored = { _id: ids.report, status: "approved", archived: true, closedAt: new Date(Date.now() - 4000 * DAY), retentionClass: "operational",
    legalHold: { active: false }, deletion: { status: "requested", requestedBy: ids.sa1, reason: "r" } };
  assert.equal((await call("sa1", "POST", `/${ids.report}/deletion-approve`)).status, 403);        // self-approval
  stored.legalHold = { active: true };
  assert.equal((await call("sa2", "POST", `/${ids.report}/deletion-approve`)).status, 409);        // held
});
test("FSR-REP-010: premature or live deletion request fails", async () => {
  stored = { _id: ids.report, status: "approved", archived: true, closedAt: new Date(), retentionClass: "operational", legalHold: { active: false }, deletion: { status: "none" } };
  const r = await call("sa1", "POST", `/${ids.report}/deletion-request`, { reason: "cleanup" });
  assert.equal(r.status, 409); assert.match(r.body.message, /retention/);
  assert.equal((await call("sa1", "POST", `/${ids.report}/deletion-request`, {})).status, 400);     // reason mandatory
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/archive`)).status, 409);                 // already archived
});

// ── FSR-REP-011 export ─────────────────────────────────────────────────
test("CSV escaping: commas, quotes, line breaks, formulas; leading zeros kept", () => {
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("two\nlines"), '"two\nlines"');
  assert.equal(csvCell("007"), "007");
  assert.equal(csvCell(""), "");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(csvCell("-5"), "-5");
  assert.equal(toCsv(["a", "b"], [["1", "x,y"]]), 'a,b\r\n1,"x,y"\r\n');
});
test("FSR-REP-011: staff export needs the explicit permission; admins and granted staff are scoped", async () => {
  assert.equal((await call("staff", "GET", "/export")).status, 403);
  assert.equal((await call("admin", "GET", "/export?status=bogus")).status, 400);
  findResult = [];
  const staffGranted = await fetch(`http://127.0.0.1:${server.address().port}/reports/export?status=pending&q=acme`, {
    headers: { Authorization: `Bearer ${jwt.sign({ id: ids.exporter }, "test-secret")}` },
  });
  assert.equal(staffGranted.status, 200);
  assert.match(staffGranted.headers.get("content-type"), /text\/csv/);
  const text = await staffGranted.text();
  assert.match(text, /^Report ID,Client,Line Number,Invoice Number,PO Number,Waybill Number/);
  assert.deepEqual(lastFilter.$and[1], { archived: { $ne: true }, status: "pending" });   // same filters as the list
  assert.deepEqual(lastFilter.$and[0].$and[0], { user: ids.exporter });                   // own records only
  assert.equal(audits.at(-1).action, "report.export");                                    // exports are logged
});

// ── FSR-REP-012 / 013 ──────────────────────────────────────────────────
test("FSR-REP-012: review needs the version; edits/withdrawals by others fail", async () => {
  stored = pendingReport(ids.staff);
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/reject`, { reason: "x" })).status, 400);                    // no version
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/reject`, { reason: "x", version: 2 })).status, 409);        // stale version
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/approve`, { confirmed: true })).status, 400);
});
test("FSR-REP-012: only Rejected reports can be resubmitted, and only by their submitter", async () => {
  const original = (status) => ({ ...pendingReport(ids.staff), status });
  const orig = Report.findOne;
  Report.findOne = async (f) => (String(f.user) === ids.staff ? original("pending") : null);
  assert.equal((await call("staff", "POST", `/${ids.report}/resubmit`, {})).status, 409);   // not rejected
  assert.equal((await call("exporter", "POST", `/${ids.report}/resubmit`, {})).status, 403); // no submit permission
  Report.findOne = async () => null;
  assert.equal((await call("staff", "POST", `/${ids.report}/resubmit`, {})).status, 404);   // someone else's / missing
  Report.findOne = orig;
});

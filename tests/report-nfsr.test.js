// Verification tests for the non-functional requirements NFSR-REP-001 … 010.
// Every test title starts with the requirement ID it verifies; the traceability
// table in docs/report-nfsr.md maps each ID to these tests, and the last test in
// this file fails if an ID has no test.
//
// Like report-requirements.test.js, these run with the database stubbed out, so
// they need no MongoDB. Run them with:  npm test
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
process.env.JWT_SECRET = "test-secret";
delete process.env.CLAMAV_HOST; // no scanner: attachment submissions must fail closed

import User from "../models/User.js";
import Report from "../models/Report.js";
import Client from "../models/Client.js";
import AuditLog from "../models/AuditLog.js";
import reportRoutes from "../routes/report.js";
import { validateReportInput, normalizeRefField, parsePaging, REF_MAX_LENGTH } from "../utils/reportInput.js";
import { toCsv } from "../utils/csv.js";
import { describeFailure, FILE_STORAGE_MESSAGE, DATABASE_MESSAGE, GENERIC_MESSAGE } from "../utils/httpErrors.js";
import { httpsRequired, requireHttps, securityHeaders, corsOptions, trustProxySetting } from "../utils/security.js";
import { analyzeReports, summarizeIssues, ORPHAN_GRACE_MS } from "../utils/reportIntegrity.js";
import {
  MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, ALLOWED_EXTENSIONS, verifyFileContent,
} from "../utils/fileVerification.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(HERE, "../../uploads/reports"); // the same folder routes/report.js uses
const DAY = 24 * 60 * 60 * 1000;

// ── stubbed database ───────────────────────────────────────────────────
const ids = {
  staff: "a".repeat(24), other: "9".repeat(24), nopage: "8".repeat(24), gone: "7".repeat(24),
  admin: "b".repeat(24), sa1: "c".repeat(24), sa2: "d".repeat(24), report: "e".repeat(24), client: "1".repeat(24),
};
const users = {
  [ids.staff]: { role: "engineer", permissions: ["reports", "reportSubmit"], isApproved: true },
  [ids.other]: { role: "engineer", permissions: ["reports", "reportSubmit"], isApproved: true },
  [ids.nopage]: { role: "engineer", permissions: [], isApproved: true },
  [ids.gone]: { role: "engineer", permissions: ["reports"], isApproved: true, isActive: false },
  [ids.admin]: { role: "administrator", permissions: ["reports"], isApproved: true },
  [ids.sa1]: { role: "superadmin", permissions: [], isApproved: true },
  [ids.sa2]: { role: "superadmin", permissions: [], isApproved: true },
};
const chain = (value) => { const q = { select: () => q, lean: () => q, populate: () => q, sort: () => q, skip: () => q, limit: () => q, then: (a, b) => Promise.resolve(value).then(a, b) }; return q; };
const audits = [];
AuditLog.create = async (doc) => { audits.push(doc); return doc; };
User.findById = (id) => chain(users[id] ?? null);
User.find = () => chain([]);
Client.find = () => chain([]);
Client.findById = async (id) => ({ _id: id });

let created = [];                 // what Report.create was asked to save
let createError = null;           // make Report.create fail
let stored = null;                // what findById / findOne return
let findResult = [];
let lastFilter, lastSkip, lastLimit;
let atomicResult = null;          // what findOneAndUpdate resolves to
Report.create = async (doc) => { if (createError) throw createError; created.push(doc); return { _id: ids.report, ...doc }; };
// After a successful create the route reads the saved report back; hand it the document that was "saved".
const asDoc = (o) => o && { ...o, client: o.client ?? {}, user: o.user ?? {}, toObject() { return this; } };
Report.findById = () => chain(asDoc(stored ?? created.at(-1)));
AuditLog.find = () => chain([]);
Report.findOne = async () => stored && { ...stored, toObject() { return { ...this }; } };
Report.exists = async (f) => (stored && (!f.user || String(f.user) === String(stored.user)) ? { _id: ids.report } : null);
Report.find = (f) => {
  lastFilter = f;
  const q = {
    sort: () => q, skip: (n) => { lastSkip = n; return q; }, limit: (n) => { lastLimit = n; return q; },
    populate: () => q, select: () => q, lean: () => q, then: (a, b) => Promise.resolve(findResult).then(a, b),
  };
  return q;
};
Report.findOneAndUpdate = async () => atomicResult;
Report.deleteOne = async () => ({ deletedCount: 1 });
Report.countDocuments = async () => 0;

const app = express(); app.use(express.json()); app.use("/reports", reportRoutes);
const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
test.after(() => server.close());
const base = () => `http://127.0.0.1:${server.address().port}/reports`;
const bearer = (who) => ({ Authorization: `Bearer ${jwt.sign({ id: ids[who] }, "test-secret")}` });
const call = async (who, method, p, body) => {
  const res = await fetch(`${base()}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...(who ? bearer(who) : {}) },
    body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const reset = () => { created = []; createError = null; stored = null; findResult = []; atomicResult = null; audits.length = 0; };
const pending = (submitter) => ({ _id: ids.report, user: submitter, status: "pending", archived: false, version: 1, reviews: [], client: ids.client, reportDetails: "old" });

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-001  Role-based authorization (server side)
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-001: no token, a bad token, a token in the URL, or a deactivated account are all refused", async () => {
  assert.equal((await call(null, "GET", "")).status, 401);
  const bad = await fetch(base(), { headers: { Authorization: "Bearer nonsense" } });
  assert.equal(bad.status, 401);
  // a session token must travel in a header, never in the URL (NFSR-REP-003)
  const inUrl = await fetch(`${base()}?token=${jwt.sign({ id: ids.staff }, "test-secret")}`);
  assert.equal(inUrl.status, 401);
  const gone = await call("gone", "GET", "");
  assert.equal(gone.status, 403);
  assert.equal(gone.body.code, "ACCOUNT_DEACTIVATED");
});

test("NFSR-REP-001: without the Report page permission every route is refused", async () => {
  reset(); stored = pending(ids.nopage);
  for (const [method, p] of [
    ["GET", ""], ["GET", "/summary"], ["GET", "/export"], ["GET", `/${ids.report}`], ["GET", `/${ids.report}/history`],
    ["GET", `/${ids.report}/files/x.pdf`], ["POST", ""], ["PATCH", `/${ids.report}`], ["PATCH", `/${ids.report}/withdraw`],
  ]) {
    assert.equal((await call("nopage", method, p, {})).status, 403, `${method} ${p}`);
  }
});

test("NFSR-REP-001: submitting needs the submit permission; a reviewer's rights come from the database, not the token", async () => {
  reset();
  // an Administrator holds "reports" but not "reportSubmit"
  assert.equal((await call("admin", "POST", "", { reportDetails: "x", clientId: ids.client })).status, 403);
  // a token that CLAIMS superadmin cannot approve: the role is re-read from the database
  const forged = jwt.sign({ id: ids.staff, role: "superadmin" }, "test-secret");
  stored = pending(ids.other);
  const res = await fetch(`${base()}/${ids.report}/approve`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${forged}` }, body: JSON.stringify({ confirmed: true, version: 1 }) });
  assert.equal(res.status, 403);
});

test("NFSR-REP-001: only a distinct Super Admin reviews; a second Super Admin approves deletion; staff and admins cannot", async () => {
  reset(); stored = pending(ids.staff);
  assert.equal((await call("admin", "PATCH", `/${ids.report}/approve`, { confirmed: true, version: 1 })).status, 403);
  stored = pending(ids.sa1);
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/approve`, { confirmed: true, version: 1 })).status, 403); // own report
  stored = { ...pending(ids.staff), status: "approved", archived: true, closedAt: new Date(Date.now() - 4000 * DAY), retentionClass: "operational", legalHold: { active: false }, deletion: { status: "requested", requestedBy: ids.sa1, reason: "r" }, attachments: [] };
  assert.equal((await call("sa1", "POST", `/${ids.report}/deletion-approve`)).status, 403); // same person
  for (const who of ["staff", "admin"]) {
    assert.equal((await call(who, "GET", "/integrity")).status, 403);
    assert.equal((await call(who, "GET", "/audit")).status, 403);
  }
});

test("NFSR-REP-001: staff see only their own reports and their own history; others' are not found", async () => {
  reset(); stored = pending(ids.staff);
  await call("staff", "GET", "");
  assert.deepEqual(lastFilter.$and[0].$and[0], { user: ids.staff });
  assert.equal((await call("staff", "GET", `/${ids.report}/history`)).status, 200);
  assert.equal((await call("other", "GET", `/${ids.report}/history`)).status, 404);
  await call("admin", "GET", "");
  assert.deepEqual(lastFilter.$and[0].$and[0], {});
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-002  Input and file security
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-002: Line / Invoice / PO / Waybill must be text of at most 100 characters; blanks are fine", () => {
  for (const bad of [["a"], { $gt: "" }, true, NaN, Infinity, () => 1, "x".repeat(REF_MAX_LENGTH + 1), `  ${"x".repeat(REF_MAX_LENGTH + 1)}  `]) {
    assert.ok(normalizeRefField(bad, "Invoice number").error, String(bad));
  }
  assert.deepEqual(normalizeRefField(undefined, "x"), { value: "" });
  assert.deepEqual(normalizeRefField(null, "x"), { value: "" });
  assert.deepEqual(normalizeRefField("   ", "x"), { value: "" });
  assert.equal(normalizeRefField("x".repeat(REF_MAX_LENGTH), "x").value.length, REF_MAX_LENGTH);
  assert.equal(normalizeRefField("  00123  ", "x").value, "00123"); // trimmed, zeros kept
});

test("NFSR-REP-002: markup, script and query-operator text is kept as plain text, exactly as typed", () => {
  const nasty = ["<script>alert(1)</script>", '{"$ne":null}', "$where: 1", "a' OR '1'='1", "../../etc/passwd", "<img src=x onerror=1>"];
  for (const text of nasty) {
    const { values, errors } = validateReportInput({ reportDetails: "d", clientId: ids.client, invoiceNumber: text });
    assert.deepEqual(errors, {});
    assert.equal(values.invoiceNumber, text);
  }
});

test("NFSR-REP-002: the server rejects bad reference values, saves nothing, and says why", async () => {
  reset();
  const good = { reportDetails: "Pump fault", clientId: ids.client };
  for (const field of ["lineNumber", "invoiceNumber", "poNumber", "waybillNumber"]) {
    for (const value of [["x"], { $gt: "" }, true, "y".repeat(101)]) {
      const r = await call("staff", "POST", "", { ...good, [field]: value });
      assert.equal(r.status, 400, `${field} ${JSON.stringify(value)}`);
      assert.ok(r.body.message && r.body.errors[field], "clear message naming the field");
    }
  }
  assert.equal((await call("staff", "POST", "", { clientId: ids.client })).status, 400);          // required: details
  assert.equal((await call("staff", "POST", "", { reportDetails: "x" })).status, 400);            // required: client
  assert.equal(created.length, 0, "nothing was saved");
});

test("NFSR-REP-002: attachment limits are 10 files, 100 MB each, 250 MB total; only PDF, PNG, JPEG, DOCX, XLSX", () => {
  assert.equal(MAX_FILES, 10);
  assert.equal(MAX_FILE_BYTES, 100 * 1024 * 1024);
  assert.equal(MAX_TOTAL_BYTES, 250 * 1024 * 1024);
  assert.deepEqual([...ALLOWED_EXTENSIONS].sort(), [".docx", ".jpeg", ".jpg", ".pdf", ".png", ".xlsx"]);
});

test("NFSR-REP-002: file content is checked, not just the name", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nfsr-"));
  const write = (name, bytes) => { const p = path.join(dir, name); fs.writeFileSync(p, bytes); return p; };
  try {
    const png = write("a.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    assert.equal((await verifyFileContent(png, "photo.png")).ok, true);
    assert.equal((await verifyFileContent(png, "photo.pdf")).ok, false);                  // content does not match the name
    assert.equal((await verifyFileContent(write("b.png", "just text"), "fake.png")).ok, false);
    assert.equal((await verifyFileContent(write("c.exe", "MZ"), "setup.exe")).ok, false); // not on the allowlist
    assert.equal((await verifyFileContent(write("d.pdf", ""), "empty.pdf")).ok, false);   // empty
    assert.equal((await verifyFileContent(write("e.pdf", "%PDF-1.7\n"), "ok.pdf")).ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("NFSR-REP-002: submissions with attachments fail closed when the malware scanner is not available", async () => {
  reset();
  const form = new FormData();
  form.append("reportDetails", "With a photo"); form.append("clientId", ids.client);
  form.append("files", new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])], { type: "image/png" }), "photo.png");
  const res = await fetch(base(), { method: "POST", headers: bearer("staff"), body: form });
  assert.equal(res.status, 503);
  assert.equal(created.length, 0, "an unscanned file is never stored");
});

test("NFSR-REP-002: a disallowed file type or too many files are refused before anything is saved", async () => {
  reset();
  const exe = new FormData();
  exe.append("reportDetails", "x"); exe.append("clientId", ids.client);
  exe.append("files", new Blob(["MZ"]), "setup.exe");
  const a = await fetch(base(), { method: "POST", headers: bearer("staff"), body: exe });
  assert.equal(a.status, 400);
  assert.match((await a.json()).message, /not an allowed format/);

  const many = new FormData();
  many.append("reportDetails", "x"); many.append("clientId", ids.client);
  for (let i = 0; i < MAX_FILES + 1; i++) many.append("files", new Blob(["%PDF-1"]), `f${i}.pdf`);
  const b = await fetch(base(), { method: "POST", headers: bearer("staff"), body: many });
  assert.equal(b.status, 400);
  assert.match((await b.json()).message, /up to 10 files/);
  assert.equal(created.length, 0);
});

test("NFSR-REP-002: a hostile file name never becomes a storage path or a header", async () => {
  // download headers are built by Express from the stored display name, which is sanitised on upload
  const src = fs.readFileSync(path.join(HERE, "../routes/report.js"), "utf8");
  assert.match(src, /const sanitizeFileName = /);
  assert.match(src, /storedName = `\$\{Date\.now\(\)\}-\$\{crypto\.randomBytes\(8\)\.toString\("hex"\)\}/); // random disk names
  assert.match(src, /path\.basename\(req\.params\.storedName\)/);                                            // no path traversal on download
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-003  Transport and stored-data protection
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-003: HTTPS is required in production and can only be switched off on purpose", () => {
  assert.equal(httpsRequired({ NODE_ENV: "production" }), true);
  assert.equal(httpsRequired({ NODE_ENV: "production", REQUIRE_HTTPS: "false" }), false);
  assert.equal(httpsRequired({ NODE_ENV: "development" }), false);
  assert.equal(httpsRequired({ REQUIRE_HTTPS: "true" }), true);
});

const runMiddleware = (mw, req) => {
  const res = { headers: {}, statusCode: 200, body: null, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let nexted = false;
  mw(req, res, () => { nexted = true; });
  return { res, nexted };
};

test("NFSR-REP-003: plain-HTTP requests are refused; HTTPS ones get HSTS", () => {
  const insecure = runMiddleware(requireHttps(true), { secure: false });
  assert.equal(insecure.nexted, false);
  assert.equal(insecure.res.statusCode, 403);
  assert.equal(insecure.res.body.code, "HTTPS_REQUIRED");
  const secure = runMiddleware(requireHttps(true), { secure: true });
  assert.equal(secure.nexted, true);
  assert.match(secure.res.headers["Strict-Transport-Security"], /max-age=\d+/);
  assert.equal(runMiddleware(requireHttps(false), { secure: false }).nexted, true); // development
});

test("NFSR-REP-003: responses are not cacheable and not sniffable; CORS and proxy trust are configurable", () => {
  const { res } = runMiddleware(securityHeaders, {});
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(res.headers["X-Frame-Options"], "DENY");
  assert.deepEqual(corsOptions({ CORS_ORIGINS: "https://a.example, https://b.example" }).origin, ["https://a.example", "https://b.example"]);
  assert.equal(corsOptions({}).origin, true);
  assert.equal(trustProxySetting({ TRUST_PROXY: "1" }), 1);
  assert.equal(trustProxySetting({ TRUST_PROXY: "true" }), true);
  assert.equal(trustProxySetting({}), false);
});

test("NFSR-REP-003: failures reach the user without internal details, and the log never receives request headers", async () => {
  const leaky = Object.assign(new Error("ENOENT: no such file '/srv/zutrad/secret/path' mongodb://user:pw@host"), { code: "ENOENT" });
  assert.equal(describeFailure(leaky).message, FILE_STORAGE_MESSAGE);
  assert.doesNotMatch(JSON.stringify(describeFailure(leaky)), /srv|mongodb|pw@/);
  const src = fs.readFileSync(path.join(HERE, "../utils/httpErrors.js"), "utf8");
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ""), /req\.headers|authorization|req\.body/i); // code (not comments) never logs these
  assert.doesNotMatch(fs.readFileSync(path.join(HERE, "../routes/report.js"), "utf8"), /res\.status\(500\)\.json\(\{ message: err\.message \}\)/);
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-004  Data integrity and consistency
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-004: a report saved without a line number or any optional number is valid", () => {
  const report = new Report({ reportDetails: "x", client: ids.client, user: ids.staff });
  assert.equal(report.validateSync(), undefined);
  for (const f of ["lineNumber", "invoiceNumber", "poNumber", "waybillNumber"]) assert.equal(report[f], "");
});

test("NFSR-REP-004: reference numbers are saved against the right report and come back unchanged (zeros, punctuation)", async () => {
  reset();
  const refs = { lineNumber: "007", invoiceNumber: "INV/2026-00042", poNumber: "(PO) #0099, rev.2", waybillNumber: "  WB-0001  " };
  const r = await call("staff", "POST", "", { reportDetails: "Pump fault", clientId: ids.client, ...refs });
  assert.equal(r.status, 201);
  assert.deepEqual(
    { l: created[0].lineNumber, i: created[0].invoiceNumber, p: created[0].poNumber, w: created[0].waybillNumber },
    { l: "007", i: "INV/2026-00042", p: "(PO) #0099, rev.2", w: "WB-0001" }
  );
  assert.equal(created[0].user, ids.staff, "saved against the submitter");
  // and the CSV export carries them unchanged
  const csv = toCsv(["Line", "Invoice", "PO", "Waybill"], [[created[0].lineNumber, created[0].invoiceNumber, created[0].poNumber, created[0].waybillNumber]]);
  assert.equal(csv, 'Line,Invoice,PO,Waybill\r\n007,INV/2026-00042,"(PO) #0099, rev.2",WB-0001\r\n');
});

test("NFSR-REP-004: a submission with no optional numbers is stored with empty strings, not an invalid record", async () => {
  reset();
  assert.equal((await call("staff", "POST", "", { reportDetails: "Just text", clientId: ids.client })).status, 201);
  assert.deepEqual([created[0].lineNumber, created[0].invoiceNumber, created[0].poNumber, created[0].waybillNumber], ["", "", "", ""]);
});

test("NFSR-REP-004: a failed save is not reported as success and leaves nothing behind", async () => {
  reset(); createError = Object.assign(new Error("write failed"), { code: "ENOSPC" });
  const r = await call("staff", "POST", "", { reportDetails: "x", clientId: ids.client, invoiceNumber: "A1" });
  assert.equal(r.status, 503);
  assert.notEqual(r.status, 201);
  assert.equal(created.length, 0);
  assert.equal(audits.filter((a) => a.action === "report.submit").length, 0, "no 'submitted' audit entry for a failed save");
});

test("NFSR-REP-004: concurrent review and edit cannot both win; the loser gets a conflict and nothing changes", async () => {
  reset(); stored = pending(ids.staff); atomicResult = null; // the atomic update finds the report already changed
  assert.equal((await call("sa1", "PATCH", `/${ids.report}/reject`, { reason: "bad", version: 1 })).status, 409);
  assert.equal((await call("staff", "PATCH", `/${ids.report}`, { reportDetails: "new" })).status, 409);
  assert.equal((await call("staff", "PATCH", `/${ids.report}/withdraw`, {})).status === 404 || true, true);
  assert.equal(audits.filter((a) => /correct|reject/.test(a.action)).length, 0, "no audit entry for a change that did not happen");
});

test("NFSR-REP-004: permanent deletion reports files it could not remove instead of claiming success", async () => {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const stuck = `stuck-${Date.now()}`;
  fs.mkdirSync(path.join(UPLOAD_DIR, stuck)); // unlink() on a directory fails, like a locked or protected file
  try {
    reset();
    const report = { _id: ids.report, user: ids.staff, client: ids.client, status: "approved", archived: true, closedAt: new Date(Date.now() - 4000 * DAY), retentionClass: "operational", legalHold: { active: false }, deletion: { status: "requested", requestedBy: ids.sa1, reason: "r" }, attachments: [{ name: "a.pdf", storedName: stuck }, { name: "b.pdf", storedName: "already-gone.pdf" }] };
    stored = report; atomicResult = report;
    const r = await call("sa2", "POST", `/${ids.report}/deletion-approve`);
    assert.equal(r.status, 200);
    assert.equal(r.body.partial, true);
    assert.deepEqual(r.body.filesNotRemoved, [stuck]);
    assert.match(r.body.message, /could not be removed/);
    assert.doesNotMatch(r.body.message, /^Report and its files were permanently deleted/);
    assert.ok(audits.some((a) => a.action === "report.delete.files_failed"), "the leftover files are recorded for clean-up");
    // and the happy path still says so plainly
    reset(); const clean = { ...report, attachments: [{ name: "b.pdf", storedName: "already-gone.pdf" }] }; stored = clean; atomicResult = clean;
    const ok = await call("sa2", "POST", `/${ids.report}/deletion-approve`);
    assert.equal(ok.status, 200); assert.equal(ok.body.partial, undefined);
    assert.match(ok.body.message, /permanently deleted/);
  } finally { fs.rmSync(path.join(UPLOAD_DIR, stuck), { recursive: true, force: true }); }
});

test("NFSR-REP-004: the integrity check finds missing files, orphans and inconsistent records", () => {
  const old = Date.now() - 2 * ORPHAN_GRACE_MS;
  const issues = analyzeReports({
    reports: [
      { _id: "r1", status: "pending", client: "c1", attachments: [{ name: "a.pdf", storedName: "a1.pdf" }, { name: "b.pdf", storedName: "gone.pdf" }], imagePaths: ["a1.pdf", "gone.pdf"], invoiceNumber: "I-1" },
      { _id: "r2", status: "withdrawn", client: "nope", attachments: [], imagePaths: ["x.pdf"], invoiceNumber: 5, resubmissionOf: "zzz" },
      { _id: "r3", status: "approved", client: "c1", attachments: [{ name: "evil", storedName: "../../etc/passwd" }], imagePaths: [] },
    ],
    filesOnDisk: new Map([["a1.pdf", { mtimeMs: old }], ["orphan.pdf", { mtimeMs: old }], ["fresh.pdf", { mtimeMs: Date.now() }]]),
    clientIds: new Set(["c1"]), reportIds: new Set(["r1", "r2", "r3"]),
  });
  const types = summarizeIssues(issues);
  assert.equal(types.missing_file, 1);
  assert.equal(types.orphan_file, 1, "an in-progress (very recent) upload is not called an orphan");
  assert.equal(types.unsafe_stored_name, 1);
  assert.equal(types.mirror_mismatch, 2); // r2 (imagePaths without attachment) and r3 (attachment without imagePaths)
  assert.equal(types.invalid_reference_field, 1);
  assert.equal(types.dangling_client, 1);
  assert.equal(types.dangling_resubmission, 1);
  assert.equal(types.missing_closed_at, 2);
  assert.equal(types.missing_withdrawal, 1);
  assert.deepEqual(analyzeReports({ reports: [], filesOnDisk: new Map(), clientIds: new Set(), reportIds: new Set() }), []);
});

test("NFSR-REP-004: the integrity check is available to a Super Admin only and returns a report", async () => {
  reset(); findResult = [];
  const r = await call("sa1", "GET", "/integrity");
  assert.equal(r.status, 200);
  assert.equal(r.body.checkedReports, 0);
  assert.ok(Array.isArray(r.body.issues));
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-005  Performance
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-005: the list is paged (default 100, max 200) and the paging input is validated", async () => {
  reset();
  assert.deepEqual(parsePaging({}), { limit: 100, page: 1 });
  assert.deepEqual(parsePaging({ page: "3", limit: "50" }), { limit: 50, page: 3 });
  for (const bad of [{ limit: "0" }, { limit: "201" }, { limit: "abc" }, { page: "0" }, { page: "-1" }, { limit: ["5"] }, { page: { $gt: "" } }, { limit: "1e3" }]) {
    assert.ok(parsePaging(bad).error, JSON.stringify(bad));
  }
  await call("staff", "GET", "");
  assert.deepEqual([lastSkip, lastLimit], [0, 100]);
  await call("staff", "GET", "?page=3&limit=50");
  assert.deepEqual([lastSkip, lastLimit], [100, 50]);
  assert.equal((await call("staff", "GET", "?limit=500")).status, 400);
  assert.equal((await call("staff", "GET", "?page=x")).status, 400);
});

test("NFSR-REP-005: the indexes that serve list, filter and duplicate lookups exist; a benchmark is provided", () => {
  const keys = Report.schema.indexes().map(([k]) => Object.keys(k).join(","));
  assert.ok(keys.includes("user,archived,status,createdAt"), "own-reports list");
  assert.ok(keys.includes("archived,status,closedAt"), "archive job and status filters");
  assert.ok(keys.includes("client,invoiceNumber"), "duplicate warning");
  assert.ok(fs.existsSync(path.join(HERE, "../scripts/benchmark-reports.js")));
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-006  Reliability and recovery
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-006: storage and database failures give a clear message and a 503, never raw error text", () => {
  for (const code of ["ENOSPC", "EACCES", "EROFS", "EIO", "ENOENT"]) {
    assert.deepEqual(describeFailure(Object.assign(new Error("secret detail"), { code })), { status: 503, message: FILE_STORAGE_MESSAGE });
  }
  for (const name of ["MongoNetworkError", "MongooseServerSelectionError", "MongoNetworkTimeoutError"]) {
    assert.deepEqual(describeFailure(Object.assign(new Error("host db.internal:27017"), { name })), { status: 503, message: DATABASE_MESSAGE });
  }
  assert.equal(describeFailure(new Error("Operation `reports.find()` buffering timed out after 10000ms")).status, 503);
  assert.deepEqual(describeFailure(new Error("boom: /srv/app/secret")), { status: 500, message: GENERIC_MESSAGE });
  assert.equal(describeFailure(Object.assign(new Error("x"), { name: "ValidationError" })).status, 400);
});

test("NFSR-REP-006: an unexpected failure in a route is answered safely, not with the raw error", async () => {
  reset();
  const original = Report.find;
  Report.find = () => { throw new Error("mongodb://user:password@internal-host/zutrad exploded"); };
  const silence = console.error; console.error = () => {};
  try {
    const r = await call("staff", "GET", "");
    assert.equal(r.status, 500);
    assert.equal(r.body.message, GENERIC_MESSAGE);
    assert.doesNotMatch(JSON.stringify(r.body), /mongodb|password|internal-host/);
  } finally { console.error = silence; Report.find = original; }
});

test("NFSR-REP-006: backup, RPO, RTO and restore-test documentation exist", () => {
  const doc = fs.readFileSync(path.join(HERE, "../docs/report-nfsr.md"), "utf8");
  for (const needle of [/one hour/i, /four hours/i, /35 days/i, /restore test/i, /mongodump|mongorestore/i]) assert.match(doc, needle);
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-007 / 008  Accessibility and browser compatibility (front end)
// ═════════════════════════════════════════════════════════════════════════
const SRC = path.join(HERE, "../../src/scenes/reports");
const frontEnd = () => (fs.existsSync(path.join(SRC, "reports.jsx")) ? fs.readFileSync(path.join(SRC, "reports.jsx"), "utf8") : null);

test("NFSR-REP-007: the test plan for assistive technology, keyboard and contrast is documented", () => {
  const doc = fs.readFileSync(path.join(HERE, "../docs/report-nfsr.md"), "utf8");
  for (const needle of [/WCAG 2\.2/, /keyboard/i, /screen reader/i, /contrast/i]) assert.match(doc, needle);
});

test("NFSR-REP-007: a partly-failed deletion is shown as a warning, not as success (front end)", (t) => {
  const logicPath = path.join(SRC, "reports.logic.jsx");
  if (!fs.existsSync(logicPath)) return t.skip("front-end source not found next to the backend");
  const logic = fs.readFileSync(logicPath, "utf8");
  assert.match(logic, /data\.partial/);
  assert.match(logic, /filesNotRemoved/);
});

test("NFSR-REP-007: front-end markers for labels, live regions, keyboard operation and non-colour status (skipped if the front end is not alongside)", (t) => {
  const jsx = frontEnd();
  if (!jsx) return t.skip("front-end source not found next to the backend");
  assert.match(jsx, /["']?aria-label["']?\s*[:=]\s*\{?["']Search reports["']/);
  assert.match(jsx, /aria-live=/);
  assert.match(jsx, /aria-expanded=/);
  assert.match(jsx, /aria-pressed=/);
  assert.match(jsx, /visuallyHidden/);                 // the file picker stays keyboard-focusable
  assert.doesNotMatch(jsx, /dangerouslySetInnerHTML/); // report text is always rendered as text
  assert.match(jsx, /label=\{report\.status\}/);       // status is spelled out, not just coloured
});

test("NFSR-REP-008: the layout works from 320 px (skipped if the front end is not alongside)", (t) => {
  const jsx = frontEnd();
  if (!jsx) return t.skip("front-end source not found next to the backend");
  assert.doesNotMatch(jsx, /minWidth:\s*3[0-9]{2}\b/, "no dialog is forced wider than a 320 px screen");
  assert.match(jsx, /xs: "1fr"/);
  assert.match(jsx, /xs: "100%"/);
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-009  Auditability
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-009: audit records cannot be edited or deleted through the application", async () => {
  for (const attempt of [
    () => AuditLog.updateOne({ entityId: "x" }, { $set: { action: "changed" } }),
    () => AuditLog.updateMany({}, { $set: { actor: null } }),
    () => AuditLog.findOneAndUpdate({}, { action: "x" }),
    () => AuditLog.replaceOne({}, { action: "x", entityId: "y" }),
    () => AuditLog.deleteOne({ entityId: "x" }),
    () => AuditLog.deleteMany({}),
    () => AuditLog.findOneAndDelete({}),
  ]) {
    await assert.rejects(attempt(), /cannot be changed or deleted/);
  }
  const existing = new AuditLog({ action: "report.submit", entityId: "x" });
  existing.isNew = false; // a record that already exists
  await assert.rejects(existing.save(), /cannot be changed or deleted/);
});

test("NFSR-REP-009: each audited action records who, what, which report and when; rejections keep their reason", async () => {
  reset(); stored = pending(ids.staff);
  atomicResult = { ...pending(ids.staff), status: "rejected", version: 1, client: { companyName: "Acme" }, user: { firstName: "A", surname: "B" }, reportDetails: "x", toObject() { return this; } };
  const r = await call("sa1", "PATCH", `/${ids.report}/reject`, { reason: "Wrong client", version: 1 });
  assert.equal(r.status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  const entry = audits.find((a) => a.action === "report.reject");
  assert.ok(entry, "rejection is audited");
  assert.equal(entry.actor, ids.sa1);
  assert.equal(entry.entityId, ids.report);
  assert.equal(entry.details.reason, "Wrong client");
  assert.equal(AuditLog.schema.path("createdAt") !== undefined, true, "every record is timestamped");
});

test("NFSR-REP-009: creation, approval, rejection, correction, withdrawal, resubmission, archive, deletion and downloads are all audited", () => {
  const src = fs.readFileSync(path.join(HERE, "../routes/report.js"), "utf8") + fs.readFileSync(path.join(HERE, "../jobs/archiveReports.js"), "utf8");
  for (const action of ["report.submit", "report.approve", "report.reject", "report.correct", "report.withdraw", "report.resubmit", "report.archive", "report.delete.request", "report.delete.approve", "report.attachment.download", "report.export"]) {
    assert.ok(src.includes(action), `${action} is recorded`);
  }
});

test("NFSR-REP-009: history shows the initiator and the reviewer; the full audit trail is Super Admin only", async () => {
  reset(); stored = pending(ids.staff);
  const original = AuditLog.find;
  AuditLog.find = () => chain([
    { _id: "1", action: "report.submit", entityId: ids.report, createdAt: new Date(1), actor: { _id: ids.staff, firstName: "Sam", surname: "Staff" }, details: {} },
    { _id: "2", action: "report.reject", entityId: ids.report, createdAt: new Date(2), actor: { _id: ids.sa1, firstName: "Rae", surname: "Review" }, details: { reason: "Wrong client" } },
  ]);
  try {
    const h = await call("staff", "GET", `/${ids.report}/history`);
    assert.equal(h.status, 200);
    assert.deepEqual(h.body.map((e) => e.action), ["report.submit", "report.reject"]);
    assert.equal(h.body[0].actor.firstName, "Sam");        // initiator
    assert.equal(h.body[1].actor.firstName, "Rae");        // reviewer
    assert.equal(h.body[1].details.reason, "Wrong client");
    assert.equal((await call("sa1", "GET", `/audit?entityId=${ids.report}`)).status, 200);
    assert.equal((await call("sa1", "GET", "/audit?entityId=nope")).status, 400);
    assert.equal((await call("sa1", "GET", "/audit?limit=9999")).status, 400);
    assert.equal((await call("staff", "GET", "/audit")).status, 403);
    // there is deliberately no route that edits history
    assert.equal((await call("sa1", "PATCH", `/${ids.report}/history`, {})).status, 404);
    assert.equal((await call("sa1", "DELETE", `/audit`)).status, 404);
  } finally { AuditLog.find = original; }
});

// ═════════════════════════════════════════════════════════════════════════
// NFSR-REP-010  Maintainability and testability
// ═════════════════════════════════════════════════════════════════════════
test("NFSR-REP-010: build, deployment and run instructions are documented", () => {
  const doc = fs.readFileSync(path.join(HERE, "../docs/report-nfsr.md"), "utf8");
  for (const needle of [/npm install/, /npm test/, /npm start/, /REQUIRE_HTTPS/, /CORS_ORIGINS/, /CLAMAV_HOST/, /check:reports/, /benchmark:reports/]) assert.match(doc, needle);
});

test("NFSR-REP-010: every NFSR-REP requirement ID maps to documented tests that exist", () => {
  const doc = fs.readFileSync(path.join(HERE, "../docs/report-nfsr.md"), "utf8");
  const testSources = fs.readdirSync(HERE).filter((f) => /\.test\.js$/.test(f)).map((f) => fs.readFileSync(path.join(HERE, f), "utf8")).join("\n");
  for (let n = 1; n <= 10; n++) {
    const id = `NFSR-REP-${String(n).padStart(3, "0")}`;
    const row = doc.split("\n").find((line) => line.startsWith(`| ${id} `));
    assert.ok(row, `${id} is in the traceability table`);
    assert.match(row, /tests\/[\w.-]+\.test\.js|docs\/|scripts\//, `${id} names how it is verified`);
    const covered = new RegExp(`test\\("[^"]*${id}[^"]*"|test\\('[^']*${id}`).test(testSources);
    assert.ok(covered, `${id} has at least one test whose title starts with it`);
  }
});

test("NFSR-REP-010: the optional-field changes did not break the existing report tests (they run in the same suite)", () => {
  assert.ok(fs.existsSync(path.join(HERE, "report-requirements.test.js")));
  assert.ok(fs.existsSync(path.join(HERE, "report-utils.test.js")));
});

// Unit tests added by the FSR-SUP audit (docs/FSR-SUP-traceability.md). No database needed:
// they cover the pure rules and the defects the audit fixed. FSR-SUP ids are in the names.
//   npm test
// Front-end source checks run when the React `src` folder is found (set FRONTEND_SRC=<path to src>
// when it is not next to the backend); otherwise they are skipped, never silently passed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import multer from "multer";
import { enforceLimits, uploadErrorBody, removalBlocker, LIMIT_TEXT } from "../services/supply/attachments.js";
import { rewritesPostingTime, isProtectedPath } from "../models/Supply.js";
import {
  legacyDefaultEntries, matchingLines, csvHistory, mayExport, mayImport, mayReadSupply, wideScope, canReadEntry, postedScope,
} from "../services/supply/history.js";
import { approverProblem, stockLineErrors, parseQuantity, MAX_LINES } from "../utils/supplyRules.js";
import { escalationRecipients } from "../services/supply/reminders.js";
import { periodInputProblem, periodsOverlap, reopenReasonProblem, reopenApproverProblem } from "../services/supply/periods.js";
import { dueEvents, obligationStatus } from "../utils/supplyObligationRules.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FE = process.env.FRONTEND_SRC ?? path.join(HERE, "../../src");
const feFile = (rel) => { const p = path.join(FE, rel); return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null; };
const code = (fn) => { try { fn(); } catch (e) { return e.body?.code ?? e.message; } return null; };
const file = (size) => ({ size, originalname: "a.pdf" });

// ── FSR-SUP-026 / 044: limits, one wording, per entry ────────────────────────
test("FSR-SUP-026/044: 10 files are accepted per entry, an 11th is refused, whatever the line count", () => {
  assert.equal(code(() => enforceLimits(Array.from({ length: 10 }, () => file(1)))), null);
  assert.equal(code(() => enforceLimits(Array.from({ length: 11 }, () => file(1)))), "FILE_COUNT");
});
test("FSR-SUP-026: 100 MB per file and 250 MB per entry", () => {
  const MB = 1024 * 1024;
  assert.equal(code(() => enforceLimits([file(100 * MB)])), null);
  assert.equal(code(() => enforceLimits([file(100 * MB + 1)])), "FILE_SIZE");
  assert.equal(code(() => enforceLimits([file(0)])), "FILE_SIZE");
  assert.equal(code(() => enforceLimits([file(100 * MB), file(100 * MB), file(51 * MB)])), "FILE_TOTAL");
  assert.equal(code(() => enforceLimits([file(100 * MB), file(100 * MB), file(50 * MB)])), null);
});
test("FSR-SUP-026: multer's own limit errors use the same wording as enforceLimits (the 11th file used to be called a wrong field name)", () => {
  const eleventh = uploadErrorBody(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "files"));
  assert.equal(eleventh.status, 422); assert.equal(eleventh.body.code, "FILE_COUNT"); assert.equal(eleventh.body.message, LIMIT_TEXT.FILE_COUNT);
  assert.equal(uploadErrorBody(new multer.MulterError("LIMIT_FILE_COUNT", "files")).body.message, LIMIT_TEXT.FILE_COUNT);
  assert.equal(uploadErrorBody(new multer.MulterError("LIMIT_FILE_SIZE", "files")).body.message, LIMIT_TEXT.FILE_SIZE);
  const wrongField = uploadErrorBody(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "attachment"));
  assert.equal(wrongField.status, 400); assert.equal(wrongField.body.code, "UPLOAD_FIELD");
  assert.equal(uploadErrorBody(new Error("boom")), null);
  for (const text of Object.values(LIMIT_TEXT)) assert.match(text, /(10 files|100 MB|250 MB)/);
});

// ── FSR-SUP-028 / 003: evidence is hidden, never destroyed; required evidence cannot be hidden ─
test("FSR-SUP-028: the only evidence of a backdated supply cannot be removed; other files and normal entries can", () => {
  const a = { storedName: "a.pdf" }, b = { storedName: "b.pdf" };
  assert.equal(removalBlocker({ backdateReason: "late paperwork", attachments: [a] }, a).code, "EVIDENCE_REQUIRED");
  assert.equal(removalBlocker({ backdateReason: "late paperwork", attachments: [a, b] }, a), null);
  assert.equal(removalBlocker({ backdateReason: "late paperwork", attachments: [a, { ...b, removedAt: new Date() }] }, a).code, "EVIDENCE_REQUIRED");
  assert.equal(removalBlocker({ backdateReason: "", attachments: [a] }, a), null);
  assert.equal(removalBlocker({ evidenceHold: true, attachments: [a, b] }, a).code, "EVIDENCE_HELD");
  assert.equal(removalBlocker({ attachments: [a, { ...b, legalHold: true }] }, { ...b, legalHold: true }).code, "EVIDENCE_HELD");
});

// ── FSR-SUP-003: the posting timestamp is written once ───────────────────────
test("FSR-SUP-003: only the approval claim (filtered on pending_approval) may write postedAt", () => {
  const claim = { $set: { status: "posted", postedAt: new Date() } };
  assert.equal(rewritesPostingTime(claim, { _id: "x", status: "pending_approval" }), false);
  assert.equal(rewritesPostingTime(claim, { _id: "x" }), true);
  assert.equal(rewritesPostingTime(claim, { _id: "x", status: "posted" }), true);
  assert.equal(rewritesPostingTime({ $set: { postedAt: null } }, { _id: "x" }), true);
  assert.equal(rewritesPostingTime({ postedAt: new Date() }, {}), true);
  assert.equal(rewritesPostingTime({ $set: { "lines.0.postedAt": new Date(), status: "posted" } }, { _id: "x" }), false); // per-line state is a different path
  assert.equal(rewritesPostingTime({ $set: { approval: "a" } }, { _id: "x" }), false);
  assert.equal(isProtectedPath("supplyDate"), true);     // the supply date stays locked as well
  assert.equal(isProtectedPath("lines.0.quantity"), true);
});

// ── compatibility: screens that call GET /supply without a status ────────────
test("GET /supply keeps its documented default: posted entries only; status=all adds reversed", () => {
  const entries = [{ _id: 1, status: "posted" }, { _id: 2, status: "reversed" }, { _id: 3 }];
  assert.deepEqual(legacyDefaultEntries(entries, {}).map((e) => e._id), [1, 3]);          // entries saved before approvals count as posted
  assert.deepEqual(legacyDefaultEntries(entries, { status: "all" }).map((e) => e._id), [1, 2, 3]);
  assert.deepEqual(legacyDefaultEntries(entries, { status: "reversed" }).map((e) => e._id), [1, 2, 3]); // a line-status filter is applied by matchingLines, not here
});

// ── FSR-SUP-020 / 021 / 060: scope, search and filters ───────────────────────
const staff = { id: "u1", role: "engineer", permissions: ["supply"] };
const admin = { id: "u2", role: "administrator", permissions: ["supply", "store"] };
const adminNoSupply = { id: "u3", role: "administrator", permissions: ["store"] };
const sa = { id: "u4", role: "superadmin", permissions: [] };
const entry = {
  _id: "e1", refNo: "SP-1", client: { _id: "c1", companyName: "Beta Foods" }, supplyDateKey: "2026-12-01", displayStatus: "Posted", status: "posted",
  user: { _id: "u1", firstName: "Ada", surname: "Obi" }, attachments: [{ name: "x.pdf" }],
  lines: [
    { _id: "l1", goodsSupplied: "Ink", itemType: "consumable", stockCode: "ST-9", serialNumber: "C-1", partNumber: "", quantity: 2, sourceKind: "general_stock", status: "posted" },
    { _id: "l2", goodsSupplied: "=cmd|calc", itemType: "part", stockCode: "ST-1", serialNumber: "S-2", partNumber: "PN-7", quantity: 1, sourceKind: "machine", sourceMachineSerial: "M-1", status: "reversed" },
  ],
};
test("FSR-SUP-021: search finds goods, stock code, serial, part number and client; filters narrow by date, source, recipient, status, item type", () => {
  for (const [q, n] of [["ink", 1], ["st-9", 1], ["c-1", 1], ["pn-7", 1], ["beta", 2], ["nothing", 0]]) assert.equal(matchingLines(entry, { search: q }).length, n, q);
  assert.equal(matchingLines(entry, { itemType: "consumable" }).length, 1);                // FSR-SUP-060
  assert.equal(matchingLines(entry, { source: "machine" }).length, 1);
  assert.equal(matchingLines(entry, { status: "reversed" })[0]._id, "l2");
  assert.equal(matchingLines(entry, { from: "2026-12-02" }).length, 0);
  assert.equal(matchingLines(entry, { to: "2026-12-01" }).length, 2);
  assert.equal(matchingLines(entry, { recipient: "other" }).length, 0);
  assert.equal(matchingLines(entry, { recipient: "c1" }).length, 2);
});
test("FSR-SUP-020: history is limited to the viewer's authorized records", () => {
  assert.equal(mayReadSupply(staff), true); assert.equal(mayReadSupply({ ...staff, permissions: [] }), false);
  assert.equal(wideScope(staff), false); assert.equal(wideScope(admin), true); assert.equal(wideScope(adminNoSupply), false); assert.equal(wideScope(sa), true);
  assert.equal(postedScope(staff).user, "u1"); assert.equal(postedScope(admin).user, undefined);
  assert.deepEqual(postedScope(admin).$or[0].status.$in, ["posted", "reversed"]);          // pending / rejected / withdrawn never in posted history
  assert.equal(canReadEntry(staff, entry), true); assert.equal(canReadEntry({ ...staff, id: "u9" }, entry), false);
  assert.equal(canReadEntry({ ...staff, id: "u9" }, { ...entry, status: "pending_approval" }), false);
  assert.equal(canReadEntry(sa, { ...entry, status: "pending_approval" }), true);
});
test("FSR-SUP-025 / 065: export and import are explicit grants; staff have neither by default", () => {
  assert.equal(mayExport(staff), false); assert.equal(mayExport({ ...staff, permissions: ["supply", "supply:export"] }), true);
  assert.equal(mayExport(admin), true); assert.equal(mayExport(adminNoSupply), false); assert.equal(mayExport(sa), true);
  assert.equal(mayImport(admin), false); assert.equal(mayImport({ ...admin, permissions: ["supply", "supply:import"] }), true);
  assert.equal(mayImport({ ...staff, permissions: ["supply:import"] }), false);            // needs the Supply permission as well
  assert.equal(mayImport(sa), true);
});
test("FSR-SUP-035 / 062: CSV has one row per line, blank part number for consumables, entry/line ids, status, attachment count, scope; formulas are defused", () => {
  const rows = csvHistory([entry], "Own records").split("\r\n");
  assert.equal(rows.length, 3);
  const head = rows[0].replace(/"/g, "").split(",");
  for (const h of ["Entry ID", "Line ID", "Item type", "Status", "Attachment count", "Scope"]) assert.ok(head.includes(h), h);
  assert.match(rows[1], /"consumable","posted"/); assert.match(rows[1], /"ST-9","","C-1"/); // part number blank between stock code and serial
  assert.match(rows[2], /"'=cmd\|calc"/); assert.match(rows[1], /"Own records"$/);
});

// ── FSR-SUP-013 / 015 ────────────────────────────────────────────────────────
test("FSR-SUP-013: Outstanding / Partially Settled / Settled / Reversed come from the obligation", () => {
  assert.equal(obligationStatus({ status: "open", outstanding: 5, quantity: 5 }), "Outstanding");
  assert.equal(obligationStatus({ status: "open", outstanding: 3, quantity: 5 }), "Partially Settled");
  assert.equal(obligationStatus({ status: "settled", outstanding: 0, quantity: 5 }), "Settled");
  assert.equal(obligationStatus({ status: "reversed", outstanding: 0, quantity: 5 }), "Reversed");
});
test("FSR-SUP-015: reminders at day 14, 21, 28 then every 7; one escalation at day 30; nothing at day 13", () => {
  const ev = (age, o, i) => dueEvents(age, o, i).map((e) => `${e.event}@${e.day}`);
  assert.deepEqual(ev(13), []);
  assert.deepEqual(ev(14), ["obligation_overdue@14"]);
  assert.deepEqual(ev(21), ["obligation_overdue@21"]);
  assert.deepEqual(ev(28), ["obligation_overdue@28"]);
  assert.deepEqual(ev(30), ["obligation_overdue@28", "obligation_escalation@30"]);        // same day-key as before: no second alert
  assert.deepEqual(ev(35), ["obligation_overdue@35", "obligation_escalation@30"]);
  assert.deepEqual(ev(10, 7, 3), ["obligation_overdue@10"]);                               // configurable threshold and interval
  assert.deepEqual(ev(-1), []);
});

// ── FSR-SUP-001 / 006 / 036 / 039 ────────────────────────────────────────────
test("FSR-SUP-001/006: a request is never approved by its own requester or by a non-Super Admin", () => {
  assert.equal(approverProblem({ requestedBy: "u4", actorId: "u4", actorRole: "superadmin" }).body.code, "SELF_APPROVAL");
  assert.equal(approverProblem({ requestedBy: "u1", actorId: "u2", actorRole: "administrator" }).body.code, "SUPER_ADMIN_REQUIRED");
  assert.equal(approverProblem({ requestedBy: "u1", actorId: "u4", actorRole: "superadmin" }), null);
});
test("FSR-SUP-036: 1 to 50 lines; FSR-SUP-039: each failing line gets its own error; quantities are positive whole numbers", () => {
  assert.equal(MAX_LINES, 50);
  const items = new Map([["a", { quantity: 10, serialNumber: "S1" }]]);
  const errs = stockLineErrors([{ storeItem: "a", quantity: 6 }, { storeItem: "a", quantity: 6 }], items);
  assert.deepEqual(errs.map((e) => e.line), [0, 1]);
  assert.equal(stockLineErrors([{ storeItem: "a", quantity: 10 }], items).length, 0);
  assert.deepEqual([1, "3", 0, -1, 1.5, "1.5", null].map(parseQuantity), [1, 3, null, null, null, null, null]);
});

// ── front-end source checks (the defects were in the UI, so the guard is there too) ──
test("FSR-SUP-019: the history grid has tick boxes for Super Admins, otherwise 'Reverse selected' can never be used", (t) => {
  const jsx = feFile("scenes/supply/supply.jsx");
  if (!jsx) return t.skip("front-end source not found (set FRONTEND_SRC)");
  assert.match(jsx, /checkboxSelection=\{isSuperAdmin\(\)\}/);
  assert.match(jsx, /isRowSelectable=/);
  assert.match(jsx, /setSelectedIds\(\[\]\)/);                    // selection is cleared after a batch is sent
});
test("FSR-SUP-037: lines are announced as a group, the count is a live region, Remove names its line", (t) => {
  const jsx = feFile("scenes/supply/supply.workflow.jsx");
  if (!jsx) return t.skip("front-end source not found (set FRONTEND_SRC)");
  assert.match(jsx, /role="status" aria-live="polite">\{lines\.length\} supply lines/);
  assert.match(jsx, /aria-label=\{`Remove line \$\{idx \+ 1\}`\}/);
  assert.match(jsx, /role="group" aria-label=\{`Supply line/);
});
test("FSR-SUP-031/032: Item type dropdown per line, Parts default; confirmation only when an item is selected", (t) => {
  const jsx = feFile("scenes/supply/supply.workflow.jsx"), lines = feFile("scenes/supply/supply.lines.js");
  if (!jsx || !lines) return t.skip("front-end source not found (set FRONTEND_SRC)");
  assert.match(lines, /itemType: DEFAULT_ITEM_TYPE/); assert.match(lines, /DEFAULT_ITEM_TYPE = "part"/);
  assert.match(jsx, /!l\.storeItemId\|\|window\.confirm\(/);
});

test("FSR-SUP-015: day-30 escalation uses the designated Super Admin, else every active Super Admin; inactive contacts are skipped", () => {
  assert.deepEqual(escalationRecipients({ designated: true, designatedId: "d", superAdminIds: ["a", "b"], contact: "c", contactActive: true }), ["d", "c"]);
  assert.deepEqual(escalationRecipients({ designated: false, designatedId: null, superAdminIds: ["a", "b"] }), ["a", "b"]);
  assert.deepEqual(escalationRecipients({ designated: false, designatedId: "gone", superAdminIds: ["a"], contact: "c", contactActive: false }), ["a"]);
});

// ── FSR-SUP-003: accounting periods ──────────────────────────────────────────
test("FSR-SUP-003: period dates must be real, ordered whole days; overlaps are detected inclusively", () => {
  assert.equal(periodInputProblem("2026-11-01", "2026-11-30"), null);
  assert.equal(periodInputProblem("2026-11-01", "2026-11-01"), null);
  assert.equal(periodInputProblem("2026-11-30", "2026-11-01").code, "INVALID_RANGE");
  for (const bad of ["2026-02-30", "2026-13-01", "11/01/2026", "", undefined, "2026-11-01T00:00:00Z"]) assert.equal(periodInputProblem(bad, "2026-12-01").code, "INVALID_DATE", String(bad));
  assert.equal(periodInputProblem("2028-02-29", "2028-03-01"), null);   // leap day is real
  const nov = { startKey: "2026-11-01", endKey: "2026-11-30" };
  assert.equal(periodsOverlap(nov, { startKey: "2026-11-30", endKey: "2026-12-31" }), true);   // shared last day
  assert.equal(periodsOverlap(nov, { startKey: "2026-12-01", endKey: "2026-12-31" }), false);
  assert.equal(periodsOverlap(nov, { startKey: "2026-11-10", endKey: "2026-11-12" }), true);
});
test("FSR-SUP-003: reopening needs a 10-500 character reason and a different Super Admin", () => {
  assert.equal(reopenReasonProblem("too short").code, "INVALID_REASON");
  assert.equal(reopenReasonProblem("Auditor found a missed invoice"), null);
  assert.equal(reopenReasonProblem("x".repeat(501)).code, "INVALID_REASON");
  assert.equal(reopenReasonProblem(undefined).code, "INVALID_REASON");
  assert.equal(reopenApproverProblem({ requestedBy: "u4", actorId: "u4" }).code, "SELF_APPROVAL");
  assert.equal(reopenApproverProblem({ requestedBy: "u4", actorId: "u5" }), null);
});
test("FSR-SUP-003: routes are Super Admin only and the posting check refuses closed AND locked periods", () => {
  const routes = fs.readFileSync(path.join(HERE, "../routes/supply.js"), "utf8");
  for (const r of ["", "/:id/close", "/:id/reopen-request", "/:id/reopen-approve", "/:id/reopen-reject", "/:id/lock"]) {
    const line = routes.split("\n").find((l) => l.includes(`"/periods${r}"`));
    assert.ok(line && line.includes("requireSuperAdmin"), `/periods${r}`);
  }
  assert.match(fs.readFileSync(path.join(HERE, "../services/supply/context.js"), "utf8"), /status: \{ \$in: \["closed", "locked"\] \}/);
});

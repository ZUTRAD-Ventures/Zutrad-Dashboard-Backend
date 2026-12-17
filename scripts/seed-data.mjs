// Zutrad data seed: Clients, Store, Supply, Reports and Schedule. NO accounts are created or requested.
//
//   node scripts/seed-data.mjs              seed everything that is missing
//   node scripts/seed-data.mjs --dry-run    show who it would use and what already exists; writes nothing
//   node scripts/seed-data.mjs --only=store,supply     (clients, store, supply, reports, schedule)
//   node scripts/seed-data.mjs --repair     re-check every record even in sections already marked complete
//   node scripts/seed-data.mjs --yes        required when the database is not on this computer
//   npm run seed:data
//
// ACCOUNTS: the seed reads the users that already exist (create them first with `node seed.js`).
//   It needs at least one Super Admin. It uses an Administrator, Engineer and Management account when they
//   exist and falls back to the Super Admin / Administrator when they do not. It never creates, edits or
//   reads passwords of users.
//
// SAFE TO RUN TWICE: every record has a fixed name (SEED | ..., SEED-... stock codes, seed-v1-... request keys)
//   and is only created when that name is not found. A finished section is also marked in the _seed_data
//   collection, so a second run skips it in one query. A lock stops two copies from running together.
//   If a run stops half way, run it again: it continues with what is missing.
//
// SUPPLY goes through the real application services (the same code the API uses), so stock, movements,
//   owed records and the ledger are correct and consistent, not hand-made. Supply reversal, write-off and
//   receipt-with-attachment records are NOT seeded because they need real uploaded evidence files.
import mongoose from "mongoose";
import dotenv from "dotenv";
import User from "../models/User.js";
import Client from "../models/Client.js";
import Report from "../models/Report.js";
import Schedule from "../models/Schedule.js";
import ScheduleAudit from "../models/ScheduleAudit.js";
import ScheduleCorrection from "../models/ScheduleCorrection.js";
import ScheduleCancellation from "../models/ScheduleCancellation.js";
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import StockOperationRequest from "../models/StockOperationRequest.js";
import StockItemHistory from "../models/StockItemHistory.js";
import PartAssignment from "../models/PartAssignment.js";
import SupplyApproval from "../models/SupplyApproval.js";
import Supply from "../models/Supply.js";
import AccountingPeriod from "../models/AccountingPeriod.js";
import { ensureMachineCategories } from "../services/machineCategories.js";
import { ensureSerialCounters } from "../services/serialAllocator.js";
import { initializeSerialMigrationGate } from "../services/migration.js";
import { createInventoryItem } from "../services/itemCreation.js";
import { runStockAtomic } from "../utils/atomic.js";
import { submitRequest, decideRequest, withdrawRequest } from "../services/supply/index.js";
import { expireRequests } from "../services/supply/lifecycle.js";
import { todayKey } from "../utils/supplyRules.js";
import { MACHINE_TYPES } from "../utils/machineCatalog.js";

dotenv.config();

// ── command line ────────────────────────────────────────────────────────────
const ALL = ["clients", "store", "supply", "reports", "schedule"];
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const only = argv.find((a) => a.startsWith("--only="))?.slice(7).split(",").map((s) => s.trim()).filter(Boolean);
const known = new Set(["--dry-run", "--repair", "--yes", "--help", "-h"]);
const bad = argv.filter((a) => !known.has(a) && !a.startsWith("--only="));
if (flag("--help") || flag("-h")) { console.log("Usage: node scripts/seed-data.mjs [--dry-run] [--repair] [--yes] [--only=clients,store,supply,reports,schedule]\nSee the comments at the top of the file."); process.exit(0); }
if (bad.length) { console.error(`Unknown option: ${bad.join(" ")}. Use --help.`); process.exit(2); }
if (only?.some((s) => !ALL.includes(s))) { console.error(`--only accepts: ${ALL.join(", ")}`); process.exit(2); }
const DRY = flag("--dry-run");
const wanted = new Set(only?.length ? only : ALL);
// supply, reports and schedule need clients; store items for supply are created on demand
if ([...wanted].some((s) => s !== "clients")) wanted.add("clients");

const URI = process.env.MONGODB_URI || process.env.MONGO_URI || "mongodb://127.0.0.1:27017/zutrad";
const where = (() => { try { const u = new URL(URI.replace(/^mongodb(\+srv)?:/, "http:")); return { host: u.hostname, db: u.pathname.replace(/^\//, "") || "(default)" }; } catch { return { host: "?", db: "?" }; } })();
const isLocal = ["localhost", "127.0.0.1", "::1"].includes(where.host);
if (process.env.NODE_ENV === "production") { console.error("Refusing to seed demo data with NODE_ENV=production."); process.exit(2); }
if (!isLocal && !flag("--yes") && !DRY) { console.error(`The database is not on this computer (${where.host}/${where.db}). Run again with --yes if you really want to add sample data there.`); process.exit(2); }

// ── small helpers ───────────────────────────────────────────────────────────
const log = (...a) => console.log("[seed]", ...a);
const id = (x) => String(x?._id ?? x);
const day = 86400000;
const now = new Date();
const ago = (n) => new Date(+now - n * day);
const dateKey = (n) => todayKey(ago(n));
const due = (n) => new Date(dateKey(n) + "T12:00:00.000Z");
const deadline = (n) => new Date(dateKey(n) + "T22:59:59.999Z"); // end of day in Lagos
const actorOf = (u) => u && ({ id: id(u), role: u.role, permissions: u.permissions ?? [] });
const stats = {}; // section -> { created, skipped, notes[] }
const S = (name) => (stats[name] ??= { created: 0, skipped: 0, notes: [] });
let current = "store"; // section that is running, so shared helpers count against the right section
const note = (section, text) => { S(section).notes.push(text); log(`note (${section}): ${text}`); };

// Create only when the fixed name is not found. `find` returns an existing doc or null.
async function once(section, find, make) {
  const existing = await find();
  if (existing) { S(section).skipped++; return { doc: existing, created: false }; }
  const doc = await make();
  S(section).created++;
  return { doc, created: true };
}

// ── locking and markers (a second copy of the seed cannot run at the same time) ──
const meta = () => mongoose.connection.db.collection("_seed_data");
async function takeLock() {
  const c = meta();
  const stale = new Date(Date.now() - 30 * 60 * 1000);
  await c.deleteOne({ _id: "lock", at: { $lt: stale } });
  try { await c.insertOne({ _id: "lock", at: new Date(), pid: process.pid }); return true; }
  catch (e) { if (e.code === 11000) return false; throw e; }
}
const releaseLock = () => meta().deleteOne({ _id: "lock", pid: process.pid }).catch(() => {});
const markerOf = (name) => meta().findOne({ _id: `section:${name}` });
const markDone = (name, counts) => meta().updateOne({ _id: `section:${name}` }, { $set: { version: 1, completedAt: new Date(), counts } }, { upsert: true });

// ── existing accounts (read only) ───────────────────────────────────────────
const usable = { isActive: { $ne: false }, isApproved: { $ne: false } };
const pickUser = (role, exclude = []) => User.findOne({ role, ...usable, _id: { $nin: exclude.filter(Boolean).map((u) => u._id) } }).sort({ createdAt: 1 });
async function resolveAccounts() {
  const sa = await pickUser("superadmin");
  if (!sa) return null;
  const sa2 = await pickUser("superadmin", [sa]);
  const admin = await pickUser("administrator");
  const eng = (await pickUser("engineer")) ?? admin ?? sa;
  const mgmt = (await pickUser("management")) ?? admin ?? sa;
  // Supply approvals re-check that the requester still has Supply permission, and a Super Admin cannot approve
  // their own request. So requesters are other accounts that already hold Supply permission (or another Super Admin).
  const supplyUsers = await User.find({ ...usable, _id: { $ne: sa._id }, $or: [{ role: "superadmin" }, { permissions: "supply" }] }).sort({ createdAt: 1 });
  supplyUsers.sort((x, y) => (x.role === "superadmin") - (y.role === "superadmin")); // prefer non-Super-Admin requesters
  return { sa, sa2, admin, eng, mgmt, requester: supplyUsers[0] ?? null, requester2: supplyUsers[1] ?? supplyUsers[0] ?? null };
}

// ── clients ─────────────────────────────────────────────────────────────────
const CLIENTS = [
  ["SEED | Alpha Packaging Ltd", true, "12 Industrial Avenue, Ikeja, Lagos"],
  ["SEED | Beta Foods Nigeria", true, "5 Factory Road, Agbara, Ogun"],
  ["SEED | Gamma Logistics", true, "Plot 8, Trans-Amadi, Port Harcourt"],
  ["SEED | Delta Beverages", true, "KM 14 Lagos-Ibadan Expressway, Ogun"],
  ["SEED | Epsilon Pharma", true, "Ilupeju Industrial Estate, Lagos"],
  ["SEED | Zeta Closed Account", false, "Old address on file"],
];
const MACHINE_PAIRS = [["Macsa ID", "Hitachi"], ["Hitachi", "Savema"], ["Macsa ID", "Sojet"], ["EIDOS", "Markem-Imaje"], ["BestCode", "Macsa ID"], ["Hitachi", "Macsa ID"]];
async function seedClients() {
  const out = [];
  for (const [i, [companyName, isActive, address]] of CLIENTS.entries()) {
    const { doc } = await once("clients", () => Client.findOne({ companyName }), () => Client.create({
      companyName, address, isActive,
      machines: MACHINE_PAIRS[i].map((machine, k) => ({ serialNumber: `SEED-C${i + 1}-M${k + 1}`, machine, lineInstalled: k + 1, usageStatus: "Active" })),
    }));
    out.push(doc);
  }
  return out;
}

// ── store ───────────────────────────────────────────────────────────────────
// get-or-create one catalogue item with its opening allocation (real serial numbers, reservations and movements)
async function stockItem(a, code, description, quantity, { owner = null, machine = "Macsa ID", type = "Part", classification = "Main", assignment } = {}) {
  const stockCode = `SEED-${code}`;
  let item = await StoreItem.findOne({ stockCode });
  if (!item) {
    const body = { itemType: type, stockCode, description: `SEED | ${description}`, machine, quantity,
      ...(type === "Part" ? { classification, partNumber: `SEED-PN-${code}` } : {}),
      ...(owner ? { ownerId: id(owner) } : {}), ...(assignment ? { assignment } : {}) };
    const result = await runStockAtomic((session, undo, ctx) => createInventoryItem(body, a.sa._id, session, undo, ctx), { budgetMs: 30000 });
    item = await StoreItem.findById((await StockAllocation.findById(result.allocationIds[0])).item);
    S(current).created++;
  } else S(current).skipped++;
  const allocation = await StockAllocation.findOne({ item: item._id, ...(owner ? { ownerType: "client", ownerId: owner._id } : { ownerType: "general" }) });
  if (!allocation) throw new Error(`Stock ${stockCode} exists but has no expected allocation. Fix or remove it, then run again.`);
  return { item, allocation };
}
const machineNames = () => MACHINE_TYPES.map((m) => (typeof m === "string" ? m : m.name ?? m.id)).filter(Boolean);

// a second (general) allocation of the borrowable item: the pool that repayments are taken from
async function generalAllocation(a, borrowed) {
  let general = await StockAllocation.findOne({ item: borrowed.item._id, ownerType: "general" });
  if (!general) {
    general = await StockAllocation.create({ item: borrowed.item._id, ownerType: "general", ownerKey: "general", quantity: 20, assignedQuantity: 0 });
    await StockMovement.create({ item: borrowed.item._id, allocation: general._id, ownerType: "general", movementType: "opening", quantityChange: 20, balanceBefore: 0, balanceAfter: 20, reason: "Seed: second allocation", createdBy: a.sa._id });
    S(current).created++;
  } else S(current).skipped++;
  return general;
}

// Borrowing a machine-assigned part needs an active, approved notification contact on that machine.
async function ensureMachineContact(a, assignment) {
  if (assignment && a.eng && !assignment.ownerUser) await PartAssignment.updateOne({ _id: assignment._id }, { $set: { ownerUser: a.eng._id } });
}

async function seedStore(a, clients) {
  const [c1, c2] = clients;
  const normal = await stockItem(a, "NORMAL", "Healthy general stock part", 80);
  await stockItem(a, "LOW", "Low stock spare", 1, { classification: "Spare" });
  await stockItem(a, "ZERO", "Out of stock spare", 0, { classification: "Spare", machine: "Hitachi" });
  await stockItem(a, "INK", "Ink consumable", 35, { type: "Consumable", machine: "Hitachi" });
  await stockItem(a, "LOW-INK", "Low consumable stock", 4, { type: "Consumable" });
  await stockItem(a, "SOLVENT", "Solvent consumable, plenty", 60, { type: "Consumable", machine: "Macsa ID" });
  await stockItem(a, "OWN", "Client-owned main part", 24, { owner: c1 });
  const borrowed = await stockItem(a, "BORROW", "Client-owned borrowable spare", 30, { owner: c2, classification: "Spare" });
  const assigned = await stockItem(a, "ASSIGNED", "Machine-assigned main part", 20, { owner: c2, machine: c2.machines[0].machine, assignment: { machineId: id(c2.machines[0]), quantity: 8 } });
  const assignment = await PartAssignment.findOne({ allocation: assigned.allocation._id });
  await ensureMachineContact(a, assignment);
  const archived = await stockItem(a, "ARCHIVED", "Archived zero-stock item", 0, { machine: "BestCode" });
  if (archived.item.isActive !== false) {
    await StoreItem.updateOne({ _id: archived.item._id }, { $set: { isActive: false, archivedAt: ago(1), archivedBy: a.sa._id, archiveReason: "Seed: zero-stock archive" } });
    await StockItemHistory.create({ item: archived.item._id, action: "archived", before: { isActive: true }, after: { isActive: false }, changedFields: ["isActive"], changedBy: a.sa._id });
  }
  // one spare per machine type known to the system, so every Store tab has data
  for (const m of machineNames()) await stockItem(a, `TYPE-${m.replace(/\W+/g, "").toUpperCase()}`, `${m} spare`, 12, { machine: m, classification: "Spare" });
  await generalAllocation(a, borrowed);
  // stock operation requests waiting for or already past review
  const requester = a.admin ?? a.sa;
  for (const status of ["Pending", "Rejected"]) {
    const reason = `Seed ${status.toLowerCase()} stock adjustment`;
    await once("store", () => StockOperationRequest.findOne({ reason }), () => StockOperationRequest.create({
      type: "adjustment", item: normal.item._id, allocation: normal.allocation._id, quantity: 2, reason, status, requestedBy: requester._id,
      ...(status === "Rejected" ? { reviewedBy: a.sa._id, reviewedAt: ago(1), rejectionReason: "Seed: insufficient justification" } : {}),
    }));
  }
}

// ── supply (real services) ──────────────────────────────────────────────────
async function seedSupply(a, clients) {
  const [c1, c2, c3, c4] = clients;
  const sa = actorOf(a.sa), req = actorOf(a.requester ?? a.sa), mgmt = actorOf(a.requester2 ?? a.sa);
  const canDecide = Boolean(a.requester);
  if (!canDecide) note("supply", "No other account holds Supply permission (and there is no second Super Admin), so requests are created by the Super Admin and left pending: a different Super Admin must approve. Give an Administrator the Supply permission or add a second Super Admin, then run again with --repair.");
  const normal = await stockItem(a, "NORMAL", "Healthy general stock part", 80);
  const cons = await stockItem(a, "INK", "Ink consumable", 35, { type: "Consumable", machine: "Hitachi" });
  const own = await stockItem(a, "OWN", "Client-owned main part", 24, { owner: c1 });
  const borrowed = await stockItem(a, "BORROW", "Client-owned borrowable spare", 30, { owner: c2, classification: "Spare" });
  const assigned = await stockItem(a, "ASSIGNED", "Machine-assigned main part", 20, { owner: c2, machine: c2.machines[0].machine, assignment: { machineId: id(c2.machines[0]), quantity: 8 } });
  const general = await generalAllocation(a, borrowed);
  const assignment = await PartAssignment.findOne({ allocation: assigned.allocation._id });
  await ensureMachineContact(a, assignment);
  const line = (x, quantity, extra = {}) => ({ storeItemId: id(x.item), storeAllocationId: id(x.allocation), quantity, ...extra });

  const request = async (name, recipient, lines, who, decision) => {
    const key = `seed-v1-${name}`;
    let approval = await SupplyApproval.findOne({ idempotencyKey: key });
    if (approval) S("supply").skipped++;
    else { approval = (await submitRequest("supply", { clientId: id(recipient), supplyDate: todayKey(), lines, idempotencyKey: key }, who)).approval; S("supply").created++; }
    if (approval.status === "pending" && decision) {
      try {
        if (decision === "approve" || decision === "reject") { if (canDecide) await decideRequest(id(approval), decision, "Seed review decision", sa); }
        else if (decision === "withdraw") await withdrawRequest(id(approval), "Seed: requester withdrew", who);
        else if (decision === "expire") {
          await SupplyApproval.updateOne({ _id: approval._id }, { $set: { expiresAt: ago(1) } });
          // the sweeper is global, so only run it when no real request is overdue
          const otherOverdue = await SupplyApproval.countDocuments({ status: "pending", expiresAt: { $lte: now }, idempotencyKey: { $not: /^seed-v1-/ } });
          if (otherOverdue === 0) await expireRequests(); else note("supply", "The 'expired' sample was set to expire, but other overdue requests exist, so the app's own sweeper will expire it later.");
        }
      } catch (e) { note("supply", `${name}: ${decision} skipped (${e.body?.code ?? e.message})`); }
    }
    return Supply.findById(approval.subject);
  };
  await request("pending", c1, [line(normal, 2)], mgmt);
  await request("rejected", c1, [line(normal, 2)], req, "reject");
  await request("withdrawn", c1, [line(cons, 2)], mgmt, "withdraw");
  await request("expired", c1, [line(cons, 1)], req, "expire");
  await request("multi-line-posted", c1, [line(normal, 5), line(cons, 3)], req, "approve");
  await request("own-allocation-posted", c1, [line(own, 3)], req, "approve");
  await request("multi-client-posted", c4, [line(normal, 4)], req, "approve");
  const borrowLine = (q) => line(borrowed, q, { takenFromClientId: id(c2), transferNote: "Seed temporary cross-client borrowing" });
  const b1 = await request("borrow-open", c3, [borrowLine(5)], req, "approve");
  const b2 = await request("borrow-partly-repaid", c3, [borrowLine(4)], req, "approve");
  const b3 = await request("borrow-fully-repaid", c3, [borrowLine(3)], req, "approve");
  if (assignment) await request("machine-borrow", c3, [line(assigned, 2, { sourceKind: "machine", machineAssignmentId: id(assignment), transferNote: "Seed machine borrowing", impactAssessment: "Seed temporary spare coverage" })], req, "approve");
  const repay = async (name, doc, qty, decide) => {
    const key = `seed-v1-repay-${name}`;
    const obligation = doc?.lines?.[0]?.obligation;
    if (!obligation) { if (doc) note("supply", `repayment ${name} skipped: the borrowing is not posted yet`); return; }
    let approval = await SupplyApproval.findOne({ idempotencyKey: key });
    if (approval) S("supply").skipped++;
    else { approval = (await submitRequest("repayment", { obligationId: id(obligation), quantity: qty, sourceKind: "general_stock", sourceAllocationId: id(general), note: "Seed internal repayment", idempotencyKey: key }, req)).approval; S("supply").created++; }
    if (decide && approval.status === "pending" && canDecide) { try { await decideRequest(id(approval), "approve", "Seed repayment approval", sa); } catch (e) { note("supply", `repayment ${name}: approval skipped (${e.body?.code ?? e.message})`); } }
  };
  await repay("partial", b2, 1, true);
  await repay("full", b3, 3, true);
  await repay("pending", b1, 1, false);
  // accounting periods entirely in the past, never in the way of current postings
  for (const [s, e, status, extra] of [[70, 60, "closed", {}], [100, 90, "locked", { lockedBy: a.sa._id, lockedAt: ago(88) }]]) {
    const startKey = dateKey(s), endKey = dateKey(e);
    await once("supply", () => AccountingPeriod.findOne({ startKey, endKey }), () => AccountingPeriod.create({ startKey, endKey, status, closedAt: ago(e - 1), closedBy: a.sa._id, note: "Seed accounting period", ...extra }));
  }
  note("supply", "Reversals, write-offs and receipts with attachments are not seeded: they need real uploaded evidence.");
}

// ── reports ─────────────────────────────────────────────────────────────────
async function seedReports(a, clients) {
  const [c1, c2, c3, c4, c5] = clients;
  const { sa, admin, eng, mgmt } = a;
  const make = async (name, user, client, status, extra = {}) => {
    const reportDetails = `SEED | ${name}`;
    const closed = status === "pending" ? null : (extra.closedAt ?? ago(1));
    const reviews = ["approved", "rejected"].includes(status) ? [{ version: extra.version ?? 1, decision: status, reviewer: sa._id, reviewedAt: closed, reason: status === "rejected" ? "Seed: evidence needs clarification" : "" }] : [];
    return once("reports", () => Report.findOne({ reportDetails }), () => Report.create({
      reportDetails, lineNumber: extra.lineNumber ?? "1", client: client._id, user: user._id, status, closedAt: closed, createdAt: ago(3), reviews,
      ...(status === "rejected" ? { rejectionReason: "Seed: evidence needs clarification" } : {}),
      ...(status === "withdrawn" ? { withdrawal: { at: closed, by: user._id, reason: "Seed: withdrawn by author" } } : {}),
      ...extra,
    }));
  };
  await make("Pending engineer report", eng, c1, "pending", { invoiceNumber: "SEED-INV-0001", poNumber: "SEED-PO-0001" });
  await make("Pending management report", mgmt, c2, "pending", { lineNumber: "2", waybillNumber: "SEED-WB-0001" });
  await make("Pending report, second client line", eng, c3, "pending", { lineNumber: "3" });
  await make("Approved report", eng, c1, "approved", { invoiceNumber: "SEED-INV-0002", poNumber: "SEED-PO-0002" });
  await make("Approved report, other client", mgmt, c4, "approved", { invoiceNumber: "SEED-INV-0003", closedAt: ago(8), createdAt: ago(10) });
  const { doc: rejected } = await make("Rejected report", eng, c2, "rejected");
  await make("Withdrawn report", mgmt, c5, "withdrawn");
  await make("Corrected version awaiting review", eng, c1, "pending", { version: 2, revisions: [{ version: 1, reportDetails: "SEED | Initial version", lineNumber: "2", changedAt: ago(1), changedBy: eng._id }] });
  await make("Resubmission of rejected report", eng, c2, "pending", { resubmissionOf: rejected._id });
  await make("Archived approved report", admin ?? sa, c1, "approved", { createdAt: ago(150), closedAt: ago(120), archived: true, archivedAt: ago(30), archivedBy: sa._id });
  await make("Archived under legal hold", mgmt, c3, "rejected", { createdAt: ago(180), closedAt: ago(150), archived: true, archivedAt: ago(60), legalHold: { active: true, reason: "Seed legal hold", setBy: sa._id, setAt: ago(40) } });
  await make("Archived tax record", admin ?? sa, c4, "approved", { retentionClass: "tax_accounting", createdAt: ago(300), closedAt: ago(250), archived: true, archivedAt: ago(160) });
  await make("Deletion requested, awaiting review", admin ?? sa, c5, "approved", { createdAt: ago(3100), closedAt: ago(3000), archived: true, archivedAt: ago(2900), deletion: { status: "requested", requestedBy: sa._id, requestedAt: ago(1), reason: "Seed: retention period complete" } });
  note("reports", "No photos or attachments are seeded (they would be fake files).");
}

// ── schedule ────────────────────────────────────────────────────────────────
async function seedSchedule(a) {
  const { sa, sa2, admin, eng, mgmt } = a;
  const creator = admin ?? sa;
  const make = async (name, user, n, extra = {}) => {
    const title = `SEED | ${name}`;
    const { doc, created } = await once("schedule", () => Schedule.findOne({ title }), async () => {
      const d = due(n), dl = deadline(n), createdAt = extra.createdAt ?? ago(Math.max(n + 2, 5));
      return Schedule.create({ title, description: "Seed task", assignedTo: user._id, createdBy: creator._id, dueDate: d, deadlineAt: dl,
        deadlineHistory: [{ dueDate: d, deadlineAt: dl, effectiveFrom: createdAt, setBy: creator._id, reason: "Original deadline" }], createdAt, ...extra });
    });
    if (created) {
      const name_ = (u) => `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() || u.email;
      await ScheduleAudit.create({ schedule: doc._id, event: "task_created", actor: { id: creator._id, name: name_(creator) }, at: doc.createdAt, details: { dueDate: doc.dueDate, deadlineAt: doc.deadlineAt } });
      if (doc.submission) await ScheduleAudit.create({ schedule: doc._id, event: "completion_submitted", actor: { id: user._id, name: name_(user) }, at: doc.submission.at, details: { submissionId: doc.submission.sid } });
      if (doc.status === "completed") await ScheduleAudit.create({ schedule: doc._id, event: "completion_approved", actor: { id: sa._id, name: name_(sa) }, at: doc.completedAt, details: { timeliness: doc.completionTimeliness } });
    }
    return doc;
  };
  const sub = (user, n, at) => ({ sid: new mongoose.Types.ObjectId(), by: user._id, at, dueDate: due(n), deadlineAt: deadline(n), note: "Seed work completed" });
  const task = await make("Upcoming maintenance", eng, -5);
  await make("Due tomorrow", mgmt, -1);
  await make("Due in two weeks", eng, -14);
  await make("Due today", mgmt, 0);
  await make("Overdue task", eng, 3);
  await make("Badly overdue task", mgmt, 12);
  await make("Awaiting completion approval", eng, 0, { awaitingApproval: true, submission: sub(eng, 0, now) });
  await make("Completion returned", eng, -2, { submissionLog: [{ submissionId: new mongoose.Types.ObjectId(), submittedBy: eng._id, submittedAt: ago(1), note: "First attempt", rejectedBy: sa._id, rejectedAt: now, reason: "Seed: missing evidence" }] });
  const complete = (name, n, late, extra = {}) => {
    const at = late ? new Date(+deadline(n) + day) : new Date(+deadline(n) - day);
    const approved = new Date(+at + 3600000);
    return make(name, eng, n, { status: "completed", submission: sub(eng, n, at), completedAt: approved, completedBy: sa._id, completionNote: "Seed accepted",
      completionTimeliness: { submittedAt: at, deadlineAt: deadline(n), onTime: !late }, ...extra });
  };
  const completed = await complete("Completed on time", 2, false);
  await complete("Completed late", 3, true);
  await complete("Archived completed task", 35, false, { archivedAt: ago(5) });
  await make("Replacement task", mgmt, -4, { replacesSchedule: completed._id });
  const correction = await make("Correction proposed", eng, -6);
  await once("schedule", () => ScheduleCorrection.findOne({ schedule: correction._id }), () => ScheduleCorrection.create({ schedule: correction._id, proposedBy: creator._id, reason: "Seed deadline change", kinds: ["edit"], before: { title: correction.title }, after: { title: "SEED | Corrected task" }, baseVersion: +correction.updatedAt }));
  const cancel = await make("Cancellation proposed", eng, -7);
  await once("schedule", () => ScheduleCancellation.findOne({ schedule: cancel._id }), () => ScheduleCancellation.create({ schedule: cancel._id, requestedBy: sa._id, reason: "Seed cancellation request" }));
  if (sa2) {
    const cancelled = await make("Cancelled task", mgmt, 2, { status: "cancelled", cancelledAt: ago(1), cancelledBy: sa2._id, cancellationRequestedBy: sa._id, cancellationReason: "Seed two-person cancellation" });
    await once("schedule", () => ScheduleCancellation.findOne({ schedule: cancelled._id }), () => ScheduleCancellation.create({ schedule: cancelled._id, requestedBy: sa._id, reason: "Seed two-person cancellation", status: "approved", reviewedBy: sa2._id, reviewedAt: ago(1) }));
  } else note("schedule", "The cancelled-task sample needs a second Super Admin; the cancellation request sample was created instead.");
  void task;
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  log(`database: ${where.host}/${where.db}${DRY ? "  (dry run, nothing will be written)" : ""}`);
  await mongoose.connect(URI, { serverSelectionTimeoutMS: 8000 });
  const a = await resolveAccounts();
  if (!a) { console.error("No active Super Admin account exists. Create your accounts first (node seed.js), then run this again. This seed never creates accounts."); process.exitCode = 1; return; }
  const label = (u) => (u ? `${u.role} (${u.email})` : "none");
  log(`using existing accounts: superadmin=${label(a.sa)} second-superadmin=${label(a.sa2)} administrator=${label(a.admin)} engineer=${label(a.eng)} management=${label(a.mgmt)} supply-requester=${label(a.requester)}`);

  if (DRY) {
    for (const name of ALL) log(`${name}: ${(await markerOf(name)) ? "already marked complete" : "not marked complete"}`);
    const counts = { clients: await Client.countDocuments({ companyName: /^SEED \| / }), stockItems: await StoreItem.countDocuments({ stockCode: /^SEED-/ }), supplyRequests: await SupplyApproval.countDocuments({ idempotencyKey: /^seed-v1-/ }),
      reports: await Report.countDocuments({ reportDetails: /^SEED \| / }), schedules: await Schedule.countDocuments({ title: /^SEED \| / }) };
    log("seed records already in the database:", JSON.stringify(counts));
    return;
  }

  if (!(await takeLock())) { console.error("Another seed run is in progress (or stopped less than 30 minutes ago). Wait, then try again."); process.exitCode = 1; return; }
  let failed = 0;
  try {
    for (const m of Object.values(mongoose.models)) await m.init();
    await ensureMachineCategories(); await ensureSerialCounters(); await initializeSerialMigrationGate();
    let clients = null;
    const getClients = async () => (clients ??= await seedClients());
    const sections = { clients: async () => { await getClients(); }, store: async () => seedStore(a, await getClients()), supply: async () => seedSupply(a, await getClients()), reports: async () => seedReports(a, await getClients()), schedule: async () => seedSchedule(a) };
    for (const name of ALL) {
      if (!wanted.has(name)) continue;
      if (!flag("--repair") && (await markerOf(name))) { log(`${name}: already seeded, skipped (use --repair to re-check)`); S(name).skipped++; continue; }
      log(`${name}: seeding...`); current = name;
      try { await sections[name](); await markDone(name, { created: S(name).created, skipped: S(name).skipped }); log(`${name}: done (created ${S(name).created}, already there ${S(name).skipped})`); }
      catch (e) { failed++; console.error(`[seed] ${name} FAILED: ${e.body ? JSON.stringify(e.body) : e.message}\n         Records created before the problem are kept. Fix the cause and run again: records that exist are skipped.`); }
    }
  } finally { await releaseLock(); }
  console.log("\nSummary");
  for (const [k, v] of Object.entries(stats)) console.log(`  ${k.padEnd(9)} created ${v.created}, already present ${v.skipped}${v.notes.length ? `\n            - ${[...new Set(v.notes)].join("\n            - ")}` : ""}`);
  if (failed) process.exitCode = 1;
}
main().catch((e) => { console.error("Seed stopped:", e.body ? JSON.stringify(e.body) : e.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());

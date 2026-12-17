// FSR-SUP-002 ... 017 against the real server and a real MongoDB.
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/supply-fsr.integration.mjs
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";
import { seedStock, addAllocation } from "./helpers/seedStock.mjs";
import { startFakeClamd } from "./helpers/fakeClamd.mjs";
const clam = await startFakeClamd();

const h = await startHarness({
  dbName: "zutrad_supply_fsr_test", port: 5120, env: clam.env,
  users: { sa1: "superadmin", sa2: "superadmin", sa3: "superadmin", admin: "administrator", sup: "engineer", plain: "engineer" },
});
const { U, T, BASE, call, dayKey, test, arm, mongoose } = h;
const Client = (await import("../models/Client.js")).default;
const StoreItem = (await import("../models/StoreItem.js")).default;
const StockAllocation = (await import("../models/StockAllocation.js")).default;
const Supply = (await import("../models/Supply.js")).default;
const SupplyApproval = (await import("../models/SupplyApproval.js")).default;
const Obligation = (await import("../models/Obligation.js")).default;
const SupplyLedger = (await import("../models/SupplyLedger.js")).default;
const StockMovement = (await import("../models/StockMovement.js")).default;
const AccountingPeriod = (await import("../models/AccountingPeriod.js")).default;
const { checkSupplyIntegrity } = await import("../utils/supplyIntegrity.js");

await h.User.updateMany({ _id: { $in: [U.admin._id, U.sup._id] } }, { permissions: ["supply", "store"] });

const A = await Client.create({ companyName: "Alpha Foods" });
const B = await Client.create({ companyName: "Beta Drinks" });
const C = await Client.create({ companyName: "Gamma Oils" });
const D = await Client.create({ companyName: "Dormant Ltd", isActive: false });
// Ported to the rebuilt Store (KNOWN_ISSUES #13): item() seeds StoreItem + StockAllocation (+ opening movement) and returns a plain
// handle { _id, serialNumber, partNumber, allocation }. Quantities live on the allocation.
const item = async (pn, qty, client = null, desc = "Printhead") => {
  const { item: it, allocation, serial } = await seedStock({ machine: "Macsa ID", partNumber: pn, description: desc, quantity: qty, client });
  return { _id: it._id, serialNumber: serial, partNumber: pn, machinePart: desc, allocation };
};
const qtyOf = async (i) => (await StockAllocation.findById(i.allocation._id).lean()).quantity;
const PDF = "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF";

// multipart helper (the supply routes accept files)
const form = async (who, method, path, fields = {}, files = 0) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) f.append(k, typeof v === "string" ? v : JSON.stringify(v));
  for (let i = 0; i < files; i++) f.append("files", new Blob([PDF], { type: "application/pdf" }), `proof${i}.pdf`);
  const r = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${T[who]}` }, body: f });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const line = (it, quantity, extra = {}) => ({ storeItemId: String(it._id), storeAllocationId: String(it.allocation._id), quantity, ...extra });
const requestSupply = (who, client, lines, extra = {}, files = 0) =>
  form(who, "POST", "/supply", { clientId: String(client._id), supplyDate: dayKey(0), lines, ...extra }, files);
const approve = (who, id, note) => call(who, "POST", `/supply/approvals/${id}/approve`, { note });
const reject = (who, id, note = "not needed") => call(who, "POST", `/supply/approvals/${id}/reject`, { note });
const postSupply = async (who, client, lines, approver = "sa2") => {
  const r = await requestSupply(who, client, lines);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await approve(approver, r.body.approval._id);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return r.body;
};
const snapshot = async () => ({
  stock: JSON.stringify(await StockAllocation.find().sort({ _id: 1 }).select("quantity assignedQuantity").lean()),
  mv: await StockMovement.countDocuments(), ob: await Obligation.countDocuments(), led: await SupplyLedger.countDocuments(),
});
const unchanged = async (fn) => { const a = await snapshot(); const r = await fn(); assert.deepEqual(await snapshot(), a, "no stock, movement, obligation or ledger change"); return r; };
const code = (r) => r.body.code;

console.log("FSR-SUP-002 Part selection");
await test("FSR-SUP-002: identity comes from the Store part; a mismatched client description is refused and a matching one is not stored", async () => {
  const it = await item("PN-2", 10, null, "Ink pump");
  const bad = await unchanged(() => requestSupply("sup", A, [line(it, 1, { goodsSupplied: "Gold bars", serialNumber: "S-OTHER" })]));
  assert.equal(bad.status, 422); assert.equal(code(bad), "IDENTITY_MISMATCH");
  const ok = await requestSupply("sup", A, [line(it, 1, { goodsSupplied: "ink PUMP" })]);
  assert.equal(ok.status, 201);
  const row = await Supply.findById(ok.body.supply._id).lean();
  assert.equal(row.lines[0].goodsSupplied, "Ink pump"); assert.equal(row.lines[0].serialNumber, it.serialNumber);
});
await test("FSR-SUP-002: the line keeps a historical snapshot after the Store part is edited", async () => {
  const it = await item("PN-2B", 5, null, "Nozzle 60");
  const s = await postSupply("sup", A, [line(it, 1)]);
  await StoreItem.updateOne({ _id: it._id }, { machinePart: "Nozzle 70 (renamed)" });
  const list = await call("sup", "GET", "/supply?status=all");
  const row = list.body.find((r) => r._id === s.supply._id);
  assert.equal(row.lines[0].goodsSupplied, "Nozzle 60");
});
await test("FSR-SUP-002: a pending request is refused at approval if the Store part changed meanwhile", async () => {
  const it = await item("PN-2C", 5);
  const r = await requestSupply("sup", A, [line(it, 1)]);
  await StoreItem.updateOne({ _id: it._id }, { machinePart: "Something else" });
  const a = await unchanged(() => approve("sa2", r.body.approval._id));
  assert.equal(a.status, 409); assert.equal(code(a), "PART_CHANGED");
});

console.log("FSR-SUP-003 Client validation");
await test("FSR-SUP-003: inactive or unknown recipient is rejected", async () => {
  const it = await item("PN-3", 10);
  assert.equal(code(await unchanged(() => requestSupply("sup", D, [line(it, 1)]))), "RECIPIENT_INACTIVE");
  const r = await form("sup", "POST", "/supply", { clientId: String(new mongoose.Types.ObjectId()), supplyDate: dayKey(0), lines: [line(it, 1)] });
  assert.equal(code(r), "CLIENT_NOT_FOUND");
});
await test("FSR-SUP-003: wrong source allocation is rejected (another client's stock without Taken From)", async () => {
  const bStock = await item("PN-3B", 4, B);
  const r = await unchanged(() => requestSupply("sup", A, [line(bStock, 1)]));
  assert.equal(code(r), "WRONG_SOURCE_OWNER");
});
await test("FSR-SUP-003: today and 30 days ago are accepted subject to approval; 31 days ago needs reason and evidence; future date rejected", async () => {
  const it = await item("PN-3C", 50);
  assert.equal((await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(0) })).status, 201);
  assert.equal((await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(-30) })).status, 201);
  const noReason = await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(-31) }, 1);
  assert.equal(code(noReason), "BACKDATE_REASON_REQUIRED");
  assert.equal(code(await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(-31), backdateReason: "ab" }, 1)), "BACKDATE_REASON_REQUIRED");
  const noEvidence = await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(-31), backdateReason: "Delivery note found late" }, 0);
  assert.equal(code(noEvidence), "EVIDENCE_REQUIRED");
  const full = await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(-31), backdateReason: "Delivery note found late" }, 1);
  assert.equal(full.status, 201, JSON.stringify(full.body));
  assert.equal(code(await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(1) })), "FUTURE_DATE");
  assert.equal(code(await requestSupply("sup", A, [line(it, 1)], { supplyDate: "2026-12-07T23:30:00Z" })), "INVALID_DATE");
});
await test("FSR-SUP-003: even a today-dated supply waits for a distinct Super Admin; posting time differs from the supply date", async () => {
  const it = await item("PN-3D", 10);
  const r = await requestSupply("sup", A, [line(it, 2)], { supplyDate: dayKey(-30) });
  assert.equal(await qtyOf(it), 10, "pending leaves stock unchanged");
  assert.equal((await approve("sa1", r.body.approval._id)).status, 200);
  const row = await Supply.findById(r.body.supply._id).lean();
  assert.equal(row.supplyDateKey, dayKey(-30));
  assert.ok(Date.now() - row.postedAt.getTime() < 60000, "posted now");
  assert.notEqual(row.postedAt.toISOString().slice(0, 10), row.supplyDateKey);
  const mv = await StockMovement.findOne({ supply: row._id }).lean();
  assert.equal(mv.effectiveDate, dayKey(-30)); assert.equal(mv.postedAt.getTime(), row.postedAt.getTime());
});
await test("FSR-SUP-003: a closed period is never posted into or rewritten; an old closed period is untouched", async () => {
  const it = await item("PN-3E", 10);
  const old = await AccountingPeriod.create({ startKey: dayKey(-90), endKey: dayKey(-61), status: "closed" });
  const r = await requestSupply("sup", A, [line(it, 1)], { supplyDate: dayKey(-40), backdateReason: "late paperwork" }, 1);
  assert.equal(r.status, 201);
  assert.equal((await approve("sa2", r.body.approval._id)).status, 200, "a supply dated inside no closed period posts today");
  const before = JSON.stringify(await AccountingPeriod.findById(old._id).lean());
  const mv = await StockMovement.findOne({ supply: r.body.supply._id }).lean();
  assert.ok(mv.postedAt > new Date(Date.now() - 60000), "the movement carries today's posting time, not the old period");
  const cur = await AccountingPeriod.create({ startKey: dayKey(-1), endKey: dayKey(1), status: "closed" });
  const r2 = await requestSupply("sup", A, [line(it, 1)]);
  const a2 = await unchanged(() => approve("sa2", r2.body.approval._id));
  assert.equal(a2.status, 409); assert.equal(code(a2), "PERIOD_CLOSED");
  assert.equal(JSON.stringify(await AccountingPeriod.findById(old._id).lean()), before);
  await AccountingPeriod.deleteMany({ _id: { $in: [old._id, cur._id] } });
});

console.log("FSR-SUP-004 Available stock");
await test("FSR-SUP-004: available stock is listed and a line above the balance is rejected (also across lines for one row)", async () => {
  const it = await item("PN-4", 5);
  const src = await call("sup", "GET", `/supply/sources?clientId=${A._id}`);
  assert.equal(src.body.find((s) => s.storeAllocationId === String(it.allocation._id)).available, 5, JSON.stringify(src.body.slice(0, 2)));
  assert.equal(code(await unchanged(() => requestSupply("sup", A, [line(it, 6)]))), "INSUFFICIENT_STOCK");
  assert.equal(code(await unchanged(() => requestSupply("sup", A, [line(it, 3), line(it, 3)]))), "DUPLICATE_LINE", "repeated item+source is refused outright (DECISIONS CP015-D1)");
  assert.equal(code(await unchanged(() => requestSupply("sup", A, [line(it, 6)]))), "INSUFFICIENT_STOCK");
  assert.equal(code(await unchanged(() => requestSupply("sup", A, [line(it, 0)]))), "INVALID_QUANTITY");
  assert.equal(code(await unchanged(() => requestSupply("sup", A, [line(it, 1.5)]))), "INVALID_QUANTITY");
});
await test("FSR-SUP-004: concurrent approvals never overdraw", async () => {
  const it = await item("PN-4B", 3);
  const reqs = [];
  for (let i = 0; i < 6; i++) { const r = await requestSupply("sup", A, [line(it, 1)]); assert.equal(r.status, 201); reqs.push(r.body.approval._id); }
  const results = await Promise.all(reqs.map((id) => approve(i0(id), id)));
  function i0() { return "sa2"; }
  assert.equal(results.filter((r) => r.status === 200).length, 3);
  assert.equal(results.filter((r) => r.status === 409 && r.body.code === "INSUFFICIENT_STOCK").length, 3);
  assert.equal(await qtyOf(it), 0);
});

console.log("FSR-SUP-005 Normal supply");
await test("FSR-SUP-005: supply of 3 from 10 leaves 7, once, with a linked movement and no debt; also from the recipient's own allocation", async () => {
  const it = await item("PN-5", 10);
  const s = await postSupply("sup", A, [line(it, 3)]);
  assert.equal(await qtyOf(it), 7);
  const mv = await StockMovement.find({ storeItem: it._id }).lean();
  assert.equal(mv.length, 1); assert.equal(mv[0].delta, -3); assert.equal(mv[0].balanceAfter, 7);
  assert.equal(String(mv[0].supply), s.supply._id); assert.equal(String(mv[0].approval), s.approval._id);
  assert.equal(await Obligation.countDocuments({ originSupply: s.supply._id }), 0);
  assert.equal(await SupplyLedger.countDocuments({ relatedSupply: s.supply._id }), 0);
  const own = await item("PN-5B", 4, A);
  await postSupply("sup", A, [line(own, 4)]);
  assert.equal(await qtyOf(own), 0);
});
await test("FSR-SUP-005: pending and rejected entries leave stock unchanged; self-approval, non-super-admin and double approval fail", async () => {
  const it = await item("PN-5C", 10);
  const r = await requestSupply("sup", A, [line(it, 3)]);
  assert.equal(await qtyOf(it), 10);
  assert.equal(code(await approve("sup", r.body.approval._id)), "SUPER_ADMIN_REQUIRED");
  assert.equal(code(await approve("admin", r.body.approval._id)), "SUPER_ADMIN_REQUIRED");
  const rej = await unchanged(() => reject("sa1", r.body.approval._id, "wrong client"));
  assert.equal(rej.status, 200); assert.equal((await Supply.findById(r.body.supply._id).lean()).status, "rejected");
  assert.equal(code(await approve("sa2", r.body.approval._id)), "ALREADY_DECIDED");
  // a Super Admin who initiates cannot approve their own supply
  const own = await requestSupply("sa1", A, [line(it, 2)]);
  assert.equal(own.status, 201);
  assert.equal(code(await unchanged(() => approve("sa1", own.body.approval._id))), "SELF_APPROVAL");
  assert.equal(code(await unchanged(() => reject("sa1", own.body.approval._id))), "SELF_APPROVAL");
  assert.equal((await approve("sa2", own.body.approval._id)).status, 200);
  assert.equal(await qtyOf(it), 8);
  const dbl = await Promise.all([approve("sa2", r.body.approval._id), approve("sa3", r.body.approval._id)]);
  assert.ok(dbl.every((x) => x.status === 409));
  assert.equal(await qtyOf(it), 8);
});
await test("FSR-SUP-005: approval revalidates the source and quantity; a failed approval stays pending and can be retried", async () => {
  const it = await item("PN-5D", 10);
  const r = await requestSupply("sup", A, [line(it, 5)]);
  await StockAllocation.updateOne({ _id: it.allocation._id }, { quantity: 2 });
  const a = await unchanged(() => approve("sa2", r.body.approval._id));
  assert.equal(a.status, 409); assert.equal(code(a), "INSUFFICIENT_STOCK");
  assert.equal((await SupplyApproval.findById(r.body.approval._id).lean()).status, "pending");
  await StockAllocation.updateOne({ _id: it.allocation._id }, { quantity: 9 });
  assert.equal((await approve("sa2", r.body.approval._id)).status, 200);
  assert.equal(await qtyOf(it), 4);
});
await test("FSR-SUP-005: a multi-line entry posts every line or none (failure injected at commit)", async () => {
  const x = await item("PN-5E", 5), y = await item("PN-5F", 5);
  const r = await requestSupply("sup", A, [line(x, 2), line(y, 3)]);
  await arm("commit", 1);
  const bad = await unchanged(() => approve("sa2", r.body.approval._id));
  assert.ok(bad.status >= 400);
  await arm("", 0);
  assert.equal((await SupplyApproval.findById(r.body.approval._id).lean()).status, "pending");
  assert.equal((await approve("sa2", r.body.approval._id)).status, 200);
  assert.equal(await qtyOf(x), 3); assert.equal(await qtyOf(y), 2);
});
await test("FSR-SUP-005: a user without the supply permission cannot request; a retry with the same idempotency key returns the first request", async () => {
  const it = await item("PN-5G", 5);
  assert.equal((await requestSupply("plain", A, [line(it, 1)])).status, 403);
  const k = "key-" + Math.random();
  const one = await requestSupply("sup", A, [line(it, 1)], { idempotencyKey: k });
  const two = await requestSupply("sup", A, [line(it, 1)], { idempotencyKey: k });
  assert.equal(one.status, 201); assert.equal(two.status, 200); assert.equal(two.body.replayed, true);
  assert.equal(two.body.approval._id, one.body.approval._id);
  assert.equal(await Supply.countDocuments({ _id: one.body.supply._id }), 1);
});

console.log("FSR-SUP-006 Cross-client supply / FSR-SUP-007 Borrow obligation");
await test("FSR-SUP-006: only admins and super admins may use Taken From; justification, ownership and different clients are enforced", async () => {
  const aStock = await item("PN-6", 5, A);
  const L = (extra) => line(aStock, 1, { takenFromClientId: String(A._id), ...extra });
  assert.equal(code(await unchanged(() => requestSupply("sup", B, [L({ transferNote: "urgent" })]))), "CROSS_CLIENT_FORBIDDEN");
  assert.equal(code(await unchanged(() => requestSupply("admin", B, [L({})]))), "JUSTIFICATION_REQUIRED");
  assert.equal(code(await unchanged(() => requestSupply("admin", B, [L({ transferNote: "ab" })]))), "JUSTIFICATION_REQUIRED");
  assert.equal(code(await unchanged(() => requestSupply("admin", B, [L({ transferNote: "x".repeat(501) })]))), "JUSTIFICATION_REQUIRED");
  assert.equal(code(await unchanged(() => requestSupply("admin", A, [L({ transferNote: "same client" })]))), "SAME_CLIENT");
  const general = await item("PN-6B", 5);
  assert.equal(code(await unchanged(() => requestSupply("admin", B, [line(general, 1, { takenFromClientId: String(A._id), transferNote: "wrong owner" })]))), "WRONG_SOURCE_OWNER");
  assert.equal(code(await unchanged(() => requestSupply("admin", B, [line(aStock, 1, { takenFromClientId: String(C._id), transferNote: "wrong owner" })]))), "WRONG_SOURCE_OWNER");
});
await test("FSR-SUP-006/007: nothing exists while awaiting approval; approval debits stock and creates the debt once; self-approval fails", async () => {
  const aStock = await item("PN-7", 5, A);
  const r = await requestSupply("admin", B, [line(aStock, 3, { takenFromClientId: String(A._id), transferNote: "Beta line was down" })]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(await Obligation.countDocuments({ sourceItem: aStock._id }), 0);
  assert.equal(await SupplyLedger.countDocuments({ serialNumber: aStock.serialNumber.toUpperCase() }), 0);
  assert.equal(await qtyOf(aStock), 5);
  const adminAsApprover = await approve("admin", r.body.approval._id);
  assert.equal(adminAsApprover.status, 403);
  const [a, b] = await Promise.all([approve("sa1", r.body.approval._id), approve("sa2", r.body.approval._id)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(await qtyOf(aStock), 2);
  const obs = await Obligation.find({ sourceItem: aStock._id }).lean();
  assert.equal(obs.length, 1); assert.equal(obs[0].quantity, 3); assert.equal(obs[0].outstanding, 3);
  assert.equal(String(obs[0].sourceClient), String(A._id)); assert.equal(String(obs[0].borrowerClient), String(B._id));
  const led = await SupplyLedger.find({ obligation: obs[0]._id }).lean();
  assert.equal(led.length, 1); assert.equal(led[0].qtyChange, -3); assert.equal(led[0].type, "borrowed_out");
  const owed = await call("admin", "GET", "/supply/owed");
  assert.equal(owed.body.find((o) => o.serialNumber === aStock.serialNumber.toUpperCase()).owed, 3);
});
await test("FSR-SUP-007: each cross-client line creates its own debt in the same save (two lines, failure at commit leaves nothing)", async () => {
  const p = await item("PN-7B", 5, A), q = await item("PN-7C", 5, A);
  const lines = [line(p, 2, { takenFromClientId: String(A._id), transferNote: "needed today" }), line(q, 1, { takenFromClientId: String(A._id), transferNote: "needed today" })];
  const r = await requestSupply("admin", B, lines);
  await arm("commit", 1);
  await unchanged(() => approve("sa2", r.body.approval._id));
  await arm("", 0);
  assert.equal((await approve("sa2", r.body.approval._id)).status, 200);
  assert.equal(await Obligation.countDocuments({ sourceItem: { $in: [p._id, q._id] } }), 2);
  assert.equal(await Obligation.countDocuments({ originSupply: r.body.supply._id }), 2);
});

// ── shared fixture for repayments ────────────────────────────────────────────
// Rebuilt rule (DECISIONS CP015-D4): repayment sources are allocations of the SAME catalog item, so extra owners of the item are allocations of `base`.
const allocOf = async (base, qty, client = null) => ({ ...base, allocation: await addAllocation({ _id: base._id }, { client, quantity: qty }) });
const borrow = async (qty = 3, stock = 10) => {
  const src = await item("PN-R", stock, A);
  const s = await postSupply("admin", B, [line(src, qty, { takenFromClientId: String(A._id), transferNote: "Beta needed it" })]);
  const ob = await Obligation.findOne({ originSupply: s.supply._id }).lean();
  return { src, s, ob };
};
const repay = (who, ob, fields, files = 0) => form(who, "POST", "/supply/owed/repay", { obligationId: String(ob._id), ...fields }, files);

console.log("FSR-SUP-011 Repayment / FSR-SUP-012 Repayment validation");
await test("FSR-SUP-011: external receipt needs a reference and a document; pending and rejected change nothing; approval adds stock once", async () => {
  const { src, ob } = await borrow(3, 10);
  const start = await qtyOf(src);
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 2, sourceKind: "external_receipt", receiptRef: "GRN-1" }, 0))), "EVIDENCE_REQUIRED");
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 2, sourceKind: "external_receipt" }, 1))), "RECEIPT_REQUIRED");
  const r = await repay("admin", ob, { quantity: 2, sourceKind: "external_receipt", receiptRef: "GRN-1" }, 1);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(await qtyOf(src), start); assert.equal((await Obligation.findById(ob._id).lean()).outstanding, 3);
  await unchanged(() => reject("sa2", r.body.approval._id, "receipt unreadable"));
  const r2 = await repay("admin", ob, { quantity: 2, sourceKind: "external_receipt", receiptRef: "GRN-1" }, 1);
  assert.equal(r2.status, 201, "a rejected request frees the receipt reference");
  assert.equal(code(await approve("admin", r2.body.approval._id)), "SUPER_ADMIN_REQUIRED");
  assert.equal((await approve("sa2", r2.body.approval._id)).status, 200);
  assert.equal(await qtyOf(src), start + 2);
  const after = await Obligation.findById(ob._id).lean();
  assert.equal(after.outstanding, 1); assert.equal(after.status, "open");
  assert.deepEqual(await checkSupplyIntegrity(), []);
});
await test("FSR-SUP-011: internal repayment from General Stock and from borrower-owned stock debits the source and credits the owed owner", async () => {
  const { src, ob } = await borrow(4, 10);
  const general = await allocOf(src, 6, null);
  const bOwn = await allocOf(src, 5, B);
  const start = await qtyOf(src);
  const r1 = await repay("sa1", ob, { quantity: 2, sourceKind: "general_stock", sourceAllocationId: String(general.allocation._id) });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  assert.equal(code(await unchanged(() => approve("sa1", r1.body.approval._id))), "SELF_APPROVAL");
  assert.equal((await approve("sa2", r1.body.approval._id)).status, 200);
  assert.equal(await qtyOf(general), 4); assert.equal(await qtyOf(src), start + 2);
  const r2 = await repay("admin", ob, { quantity: 2, sourceKind: "borrower_stock", sourceAllocationId: String(bOwn.allocation._id) });
  assert.equal((await approve("sa2", r2.body.approval._id)).status, 200);
  assert.equal(await qtyOf(bOwn), 3); assert.equal(await qtyOf(src), start + 4);
  assert.equal((await Obligation.findById(ob._id).lean()).status, "settled");
  assert.equal(await StockMovement.countDocuments({ approval: r2.body.approval._id }), 2);
  assert.deepEqual(await checkSupplyIntegrity(), []);
});
await test("FSR-SUP-011: stock held for another client, wrong source kind, a different part and non-admins are refused", async () => {
  const { src, ob } = await borrow(3, 10);
  const cStock = await allocOf(src, 5, C);
  const general = await allocOf(src, 5, null);
  const otherPart = await item("PN-OTHER", 5, null);
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 1, sourceKind: "general_stock", sourceAllocationId: String(cStock.allocation._id) }))), "SOURCE_REQUIRES_BORROW");
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 1, sourceKind: "borrower_stock", sourceAllocationId: String(general.allocation._id) }))), "SOURCE_KIND_MISMATCH");
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 1, sourceKind: "general_stock", sourceAllocationId: String(otherPart.allocation._id) }))), "PART_MISMATCH");
  assert.equal((await repay("sup", ob, { quantity: 1, sourceKind: "general_stock", sourceAllocationId: String(general.allocation._id) })).status, 403);
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 1, sourceKind: "nowhere" }))), "SOURCE_REQUIRED");
});
await test("FSR-SUP-012: above outstanding, non-positive, duplicate receipts and insufficient source stock are rejected", async () => {
  const { src, ob } = await borrow(3, 10);
  const small = await allocOf(src, 1, null);
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 4, sourceKind: "external_receipt", receiptRef: "X1" }, 1))), "EXCEEDS_OUTSTANDING");
  for (const bad of [0, -1, 1.5, "abc"]) assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: bad, sourceKind: "external_receipt", receiptRef: "X1" }, 1))), "INVALID_QUANTITY");
  assert.equal(code(await unchanged(() => repay("admin", ob, { quantity: 2, sourceKind: "general_stock", sourceAllocationId: String(small.allocation._id) }))), "INSUFFICIENT_SOURCE_STOCK");
  const first = await repay("admin", ob, { quantity: 1, sourceKind: "external_receipt", receiptRef: " grn  77 " }, 1);
  assert.equal(first.status, 201);
  const dup = await repay("admin", ob, { quantity: 1, sourceKind: "external_receipt", receiptRef: "GRN 77" }, 1);
  assert.equal(dup.status, 409); assert.equal(code(dup), "DUPLICATE_RECEIPT");
  await approve("sa2", first.body.approval._id);
  assert.equal(code(await repay("admin", ob, { quantity: 1, sourceKind: "external_receipt", receiptRef: "GRN 77" }, 1)), "DUPLICATE_RECEIPT", "still a duplicate after approval");
  assert.equal(await qtyOf(src), 8, "replenished once");
});
await test("FSR-SUP-012: concurrent repayments cannot make the debt negative or count stock twice", async () => {
  const { src, ob } = await borrow(3, 10);
  const start = await qtyOf(src);
  const a = await repay("admin", ob, { quantity: 2, sourceKind: "external_receipt", receiptRef: "C-A" }, 1);
  const b = await repay("admin", ob, { quantity: 2, sourceKind: "external_receipt", receiptRef: "C-B" }, 1);
  const res = await Promise.all([approve("sa2", a.body.approval._id), approve("sa3", b.body.approval._id)]);
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409]);
  const after = await Obligation.findById(ob._id).lean();
  assert.equal(after.outstanding, 1); assert.equal(await qtyOf(src), start + 2);
  assert.deepEqual(await checkSupplyIntegrity(), []);
});

console.log("FSR-SUP-016 Supply reversal");
const reverse = (who, supplyId, fields, files = 1) => form(who, "POST", `/supply/${supplyId}/reversals`, fields, files);
const good = { reasonType: "returned_goods", reason: "Client returned the goods", confirmed: "true", restoreStock: "true" };
await test("FSR-SUP-016: only a Super Admin can propose; reason, confirmation, evidence and choices are mandatory", async () => {
  const it = await item("PN-16", 10);
  const s = await postSupply("sup", A, [line(it, 4)]);
  assert.equal((await reverse("admin", s.supply._id, good)).status, 403);
  assert.equal(code(await unchanged(() => reverse("sa1", s.supply._id, good, 0))), "EVIDENCE_REQUIRED");
  assert.equal(code(await unchanged(() => reverse("sa1", s.supply._id, { ...good, reason: "no" }))), "REASON_REQUIRED");
  assert.equal(code(await unchanged(() => reverse("sa1", s.supply._id, { ...good, confirmed: "false" }))), "CONFIRMATION_REQUIRED");
  assert.equal(code(await unchanged(() => reverse("sa1", s.supply._id, { ...good, restoreStock: undefined }))), "RESTORE_CHOICE_REQUIRED");
  assert.equal(code(await unchanged(() => reverse("sa1", s.supply._id, { ...good, reasonType: "whim" }))), "REASON_TYPE_REQUIRED");
});
await test("FSR-SUP-016: pending or rejected reversal leaves stock unchanged; self-approval fails; approved reversal restores stock and the original stays visible as Reversed", async () => {
  const it = await item("PN-16B", 10);
  const s = await postSupply("sup", A, [line(it, 4)]);
  const r = await reverse("sa1", s.supply._id, good);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(await qtyOf(it), 6);
  assert.equal((await call("sa1", "GET", "/supply?status=all")).body.find((x) => x._id === s.supply._id).hasPendingReversal, true);
  assert.equal(code(await reverse("sa2", s.supply._id, good)), "REVERSAL_ALREADY_REQUESTED");
  assert.equal(code(await unchanged(() => approve("sa1", r.body.approval._id))), "SELF_APPROVAL");
  await unchanged(() => reject("sa2", r.body.approval._id, "evidence is not enough"));
  const r2 = await reverse("sa1", s.supply._id, good);
  assert.equal(r2.status, 201, "a rejected reversal can be requested again");
  assert.equal((await approve("sa2", r2.body.approval._id)).status, 200);
  assert.equal(await qtyOf(it), 10);
  const row = (await call("sa1", "GET", "/supply?status=all")).body.find((x) => x._id === s.supply._id);
  assert.equal(row.status, "reversed"); assert.equal(row.displayStatus, "Reversed"); assert.equal(row.lines[0].status, "reversed");
  assert.equal((await call("sa1", "GET", "/supply")).body.some((x) => x._id === s.supply._id), false, "the default list keeps showing posted entries only");
  assert.equal(code(await reverse("sa1", s.supply._id, good)), "NOTHING_TO_REVERSE");
});
await test("FSR-SUP-016: a single line can be reversed without restoring stock when the Super Admin says so", async () => {
  const x = await item("PN-16C", 10), y = await item("PN-16D", 10);
  const s = await postSupply("sup", A, [line(x, 2), line(y, 3)]);
  const lineId = (await Supply.findById(s.supply._id).lean()).lines[1]._id;
  const r = await reverse("sa1", s.supply._id, { ...good, restoreStock: "false", reasonType: "erroneous_posting", lineIds: [String(lineId)] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await approve("sa2", r.body.approval._id)).status, 200);
  assert.equal(await qtyOf(y), 7, `not restored (y=${await qtyOf(y)}, x=${await qtyOf(x)})`); assert.equal(await qtyOf(x), 8);
  const row = (await call("sa1", "GET", "/supply?status=all")).body.find((q) => q._id === s.supply._id);
  assert.equal(row.status, "posted"); assert.equal(row.displayStatus, "Partially Reversed"); assert.equal(row.quantity, 2);
  assert.equal(row.lines[1].stockRestored, false);
});

console.log("FSR-SUP-017 Dependent repayments");
const reverseSettlement = (who, ledgerId, fields = {}, files = 1) =>
  form(who, "POST", `/supply/settlements/${ledgerId}/reversals`, { reason: "Receipt was for another order", confirmed: "true", ...fields }, files);
await test("FSR-SUP-017: a borrow cannot be reversed while settlements are in force; reversing the settlement needs a second Super Admin, evidence and enough stock", async () => {
  const { src, s, ob } = await borrow(3, 10);
  const rep = await repay("admin", ob, { quantity: 2, sourceKind: "external_receipt", receiptRef: "DEP-1" }, 1);
  await approve("sa2", rep.body.approval._id);
  assert.equal(await qtyOf(src), 9);
  const blocked = await unchanged(() => reverse("sa1", s.supply._id, good));
  assert.equal(blocked.status, 409); assert.equal(code(blocked), "BORROW_HAS_SETTLEMENTS");

  const settled = (await call("sa1", "GET", `/supply/settlements?obligationId=${ob._id}`)).body[0];
  assert.equal((await reverseSettlement("admin", settled._id)).status, 403);
  assert.equal(code(await unchanged(() => reverseSettlement("sa1", settled._id, {}, 0))), "EVIDENCE_REQUIRED");
  await StockAllocation.updateOne({ _id: src.allocation._id }, { quantity: 1 });
  assert.equal(code(await unchanged(() => reverseSettlement("sa1", settled._id))), "INSUFFICIENT_STOCK");
  await StockAllocation.updateOne({ _id: src.allocation._id }, { quantity: 9 });

  const rs = await reverseSettlement("sa1", settled._id);
  assert.equal(rs.status, 201, JSON.stringify(rs.body));
  assert.equal(await qtyOf(src), 9, "pending changes nothing");
  assert.equal(code(await unchanged(() => approve("sa1", rs.body.approval._id))), "SELF_APPROVAL", "the initiator cannot approve");
  assert.equal(code(await reverseSettlement("sa3", settled._id)), "REVERSAL_ALREADY_REQUESTED");
  assert.equal((await approve("sa2", rs.body.approval._id)).status, 200);
  assert.equal(await qtyOf(src), 7, "inverse movement debits the owed owner");
  assert.equal((await Obligation.findById(ob._id).lean()).outstanding, 3);
  assert.equal(code(await reverseSettlement("sa1", settled._id)), "ALREADY_REVERSED");
  assert.deepEqual(await checkSupplyIntegrity(), []);

  // DECISIONS CP015-D6: a receipt line is a permanent identity shared by Store and Supply (unique movement index, phase 8). The old
  // suite let the reference be reused after the settlement was reversed; the rebuilt system refuses it (owner to confirm, GAPS G12).
  const again = await repay("admin", ob, { quantity: 1, sourceKind: "external_receipt", receiptRef: "DEP-1" }, 1);
  assert.equal(again.status, 409, JSON.stringify(again.body)); assert.equal(code(again), "DUPLICATE_RECEIPT");
  // and now the borrow itself can be reversed (needs approval too): debt cancelled, source stock restored
  const rb = await reverse("sa1", s.supply._id, good);
  assert.equal(rb.status, 201, JSON.stringify(rb.body));
  assert.equal((await approve("sa2", rb.body.approval._id)).status, 200);
  assert.equal(await qtyOf(src), 10);
  const ob2 = await Obligation.findById(ob._id).lean();
  assert.equal(ob2.status, "reversed"); assert.equal(ob2.outstanding, 0);
  assert.equal((await call("admin", "GET", "/supply/owed")).body.some((o) => o.serialNumber === src.serialNumber.toUpperCase()), false);
  assert.deepEqual(await checkSupplyIntegrity(), []);
});
await test("FSR-SUP-017: no orphan obligations or negative balances after the whole run", async () => {
  assert.deepEqual(await checkSupplyIntegrity(), []);
  assert.equal(await StockAllocation.countDocuments({ quantity: { $lt: 0 } }), 0);
});

console.log("Cross-cutting");
await test("append-only: stock movements and audit rows cannot be changed; deleting supply entries is disabled", async () => {
  const mv = await StockMovement.findOne().lean();
  await assert.rejects(() => StockMovement.updateOne({ _id: mv._id }, { delta: 99 }));
  await assert.rejects(() => StockMovement.deleteOne({ _id: mv._id }));
  const s = await Supply.findOne({ status: "posted" }).lean();
  const del = await call("sa1", "DELETE", `/supply/${s._id}`);
  assert.equal(del.status, 409); assert.equal(del.body.code, "DELETE_DISABLED");
  assert.equal((await call("sa1", "POST", "/supply/bulk-delete", { ids: [String(s._id)] })).status, 409);
  const AuditLog = (await import("../models/AuditLog.js")).default;
  assert.ok(await AuditLog.countDocuments({ entity: "supply" }) > 20);
});
await test("approvals queue: Super Admins see everything, others only their own requests", async () => {
  const it = await item("PN-Q", 5);
  await requestSupply("sup", A, [line(it, 1)]);
  const sa = await call("sa1", "GET", "/supply/approvals");
  const own = await call("sup", "GET", "/supply/approvals");
  const other = await call("admin", "GET", "/supply/approvals");
  assert.ok(sa.body.length >= 1 && sa.body.every((x) => x.status === "pending"));
  assert.ok(own.body.length >= 1 && own.body.every((x) => String(x.requestedBy._id) === String(U.sup._id)));
  assert.ok(other.body.every((x) => String(x.requestedBy._id) === String(U.admin._id)));
  assert.equal(sa.body[0].requestedBy.surname, "T");
});
await test("older entries (no lines, no status) still list as one posted line and keep the flat fields screens read", async () => {
  const it = await item("PN-L", 5);
  const { insertedId } = await Supply.collection.insertOne({
    goodsSupplied: "Legacy pump", serialNumber: it.serialNumber, quantity: 2, supplyDate: new Date(), client: A._id,
    storeItem: it._id, user: U.sup._id, attachments: [], createdAt: new Date(), updatedAt: new Date(),
  });
  const rows = (await call("sup", "GET", "/supply")).body;
  const row = rows.find((r) => r._id === String(insertedId));
  assert.ok(row, "listed in the default (posted) list");
  assert.equal(row.status, "posted"); assert.equal(row.quantity, 2); assert.equal(row.goodsSupplied, "Legacy pump");
  assert.equal(row.lines.length, 1); assert.equal(row.lines[0].legacy, true);
  assert.equal(code(await reverse("sa1", insertedId, good)), "LEGACY_ENTRY");
});
await h.finish();clam.close();

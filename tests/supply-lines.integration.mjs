// FSR-SUP-018, 031, 033, 035, 036, 038, 039, 041, 042, 043 on the MERGED system: the lines/consumables
// requirements running on top of the approval workflow (FSR-SUP-002 ... 017, see supply-fsr.integration.mjs).
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" npm run test:supply
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({
  dbName: "zutrad_supply_lines_test", port: 5121,
  users: { sa1: "superadmin", sa2: "superadmin", sa3: "superadmin", admin: "administrator", sup: "engineer", plain: "engineer" },
});
const { U, T, BASE, call, dayKey, test, arm, mongoose } = h;
const load = async (n) => (await import(`../models/${n}.js`)).default;
const [Supply, StoreItem, Client, StockMovement, SupplyLedger, SupplyApproval, Obligation] =
  await Promise.all(["Supply", "StoreItem", "Client", "StockMovement", "SupplyLedger", "SupplyApproval", "Obligation"].map(load));
const { checkSupplyIntegrity } = await import("../utils/supplyIntegrity.js");
await h.User.updateMany({ _id: { $in: [U.admin._id, U.sup._id] } }, { permissions: ["supply", "store"] });

const A = await Client.create({ companyName: "Alpha" });
const B = await Client.create({ companyName: "Beta" });
const stock = (serialNumber, extra = {}) =>
  StoreItem.create({ serialNumber, machinePart: `${serialNumber} desc`, machine: "Savema", quantity: 10, ...extra });
await stock("P-1", { partNumber: "PN-1" });
await stock("P-2", { partNumber: "PN-2" });
await stock("P-A", { partNumber: "PN-A", client: A._id });           // Alpha's allocation (for "Taken from")
await stock("C-1", { itemType: "consumable", partNumber: "SHOULD-GO" }); // the model drops the part number
await stock("C-2", { itemType: "consumable" });
await StoreItem.create({ serialNumber: "C-A", machinePart: "Ink X", machine: "Savema", quantity: 4, itemType: "consumable", client: A._id });

const PDF = "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF";
const submit = async (who, lines, extra = {}, files = []) => {
  const fd = new FormData();
  Object.entries({ clientId: String(B._id), supplyDate: dayKey(0), lines: JSON.stringify(lines), ...extra }).forEach(([k, v]) => fd.append(k, v));
  files.forEach((name) => fd.append("files", new Blob([PDF], { type: "application/pdf" }), name));
  const r = await fetch(`${BASE}/supply`, { method: "POST", headers: { Authorization: `Bearer ${T[who]}` }, body: fd });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const qty = async (serialNumber) => (await StoreItem.findOne({ serialNumber })).quantity;
const counts = async () => [await qty("P-1"), await qty("P-2"), await qty("C-1"), await qty("P-A"), await StockMovement.countDocuments({ kind: { $in: ["supply_out", "supply_reversal_in"] } }), await Obligation.countDocuments()];
const part = (serialNumber, quantity, extra) => ({ itemType: "part", serialNumber, quantity, ...extra });
const consumable = (serialNumber = "C-1", quantity = 1, extra) => ({ itemType: "consumable", serialNumber, quantity, ...extra });
const borrowed = (serialNumber = "P-A", quantity = 2) => part(serialNumber, quantity, { takenFromClientId: String(A._id), transferNote: "urgent job" });
const approve = (who, approvalId) => call(who, "POST", `/supply/approvals/${approvalId}/approve`, {});
const reverseFully = async (supplyId, restoreStock = "true") => {
  const f = new FormData();
  Object.entries({ reasonType: "erroneous_posting", reason: "wrong quantity", confirmed: "true", restoreStock }).forEach(([k, v]) => f.append(k, v));
  f.append("files", new Blob([PDF], { type: "application/pdf" }), "proof.pdf");
  const r = await fetch(`${BASE}/supply/${supplyId}/reversals`, { method: "POST", headers: { Authorization: `Bearer ${T.sa1}` }, body: f });
  const body = await r.json();
  assert.equal(r.status, 201, JSON.stringify(body));
  const d = await approve("sa2", body.approval._id);
  assert.equal(d.status, 200, JSON.stringify(d.body));
};

let entry; let approvalId;
console.log("FSR-SUP-031/033/035/036/038/043 lines, item types and shared data");
await test("036/038/043: three lines post as ONE entry with three line ids and one shared file", async () => {
  const r = await submit("sa1", [part("P-1", 3), borrowed(), consumable()], {}, ["note.pdf"]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  entry = r.body.supply; approvalId = r.body.approval._id;
  assert.equal(entry.status, "pending_approval");
  assert.equal(new Set(entry.lines.map((l) => l._id)).size, 3);
  assert.equal(entry.attachments.length, 1, "the file is stored once, on the entry");
  assert.equal(String(entry.client.id ?? entry.client._id), String(B._id), "recipient held once");
  assert.deepEqual(await counts(), [10, 10, 10, 10, 0, 0], "nothing moves while pending");
  assert.equal((await call("sa1", "GET", "/supply")).body.length, 0, "a pending entry is not counted in the default list");
});
await test("033/035: the consumable line snapshots serial, description and stock code, and has NO part number", async () => {
  const c = entry.lines[2];
  assert.deepEqual([c.itemType, c.serialNumber, c.goodsSupplied, c.partNumber], ["consumable", "C-1", "C-1 desc", ""]);
  assert.match(c.stockCode, /^ST-/);
  assert.equal(entry.lines[0].itemType, "part"); assert.equal(entry.lines[0].partNumber, "PN-1");
});
await test("035: a consumable never carries a part number, however it is sent", async () => {
  const bad = await submit("sa1", [consumable("C-1", 1, { partNumber: "PN-X" })]);
  assert.equal(bad.status, 422); assert.equal(bad.body.code, "IDENTITY_MISMATCH");
  assert.equal((await StoreItem.findOne({ serialNumber: "C-1" })).partNumber, "", "the Store row dropped it too");
  const all = (await call("sa1", "GET", "/supply/sources?itemType=consumable")).body;
  assert.ok(all.length >= 2 && all.every((s) => s.itemType === "consumable" && s.partNumber === ""));
  assert.ok((await call("sa1", "GET", "/supply/sources?itemType=part")).body.every((s) => s.itemType === "part"));
});
await test("031: the type chosen on a line must match the item; an unknown type is refused", async () => {
  const wrong = await submit("sa1", [{ ...consumable(), itemType: "part" }]);
  assert.equal(wrong.status, 422); assert.deepEqual(wrong.body.lineErrors.map((e) => e.line), [0]);
  const unknown = await submit("sa1", [{ ...consumable(), itemType: "gadget" }]);
  assert.equal(unknown.status, 422); assert.equal(unknown.body.lineErrors[0].code, "INVALID_ITEM_TYPE");
  assert.equal((await submit("sa1", [{ serialNumber: "C-2", quantity: 1 }])).status, 201, "no type given: the Store row decides");
});
await test("036: 1 to 50 lines; the 51st and an empty entry are refused", async () => {
  assert.equal((await submit("sa1", [])).body.code, "LINES_REQUIRED");
  const fifty = await submit("sa1", Array.from({ length: 50 }, () => part("P-2", 0.0 + 1)));
  assert.equal(fifty.status, 422, "50 x 1 of P-2 is more than its stock of 10");
  const tooMany = await submit("sa1", Array.from({ length: 51 }, () => part("P-2", 1)));
  assert.equal(tooMany.status, 422); assert.equal(tooMany.body.code, "TOO_MANY_LINES");
});
await test("039: 6 + 6 against a balance of 10 is refused, and EACH failing line shows its own error", async () => {
  const r = await submit("sa1", [part("P-1", 6), part("P-1", 6)]);
  assert.equal(r.status, 422);
  assert.deepEqual(r.body.lineErrors.map((e) => e.line), [0, 1]);
  assert.ok(r.body.lineErrors.every((e) => e.code === "INSUFFICIENT_STOCK" && e.available === 10));
  assert.equal((await submit("sa1", [part("P-1", 5), part("P-1", 5)])).status, 201, "5 + 5 fits");
  const mixed = await submit("sa1", [part("P-2", 1), part("P-1", 11), consumable("C-2", 99)]);
  assert.deepEqual(mixed.body.lineErrors.map((e) => e.line), [1, 2], "the good line is not flagged");
});

console.log("FSR-SUP-041/042 atomic posting, per-line records");
await test("041: submitter, an Admin and a non-Super-Admin cannot approve (by request or by entry)", async () => {
  assert.equal((await approve("sa1", approvalId)).status, 403);
  assert.equal((await call("sa1", "POST", `/supply/${entry._id}/approve`)).status, 403, "the entry-id route applies the same rule");
  assert.equal((await call("admin", "POST", `/supply/${entry._id}/approve`)).status, 403);
});
await test("041: a fault on ANY line posts nothing (stock, entry, movements and obligations unchanged)", async () => {
  for (const step of ["supply_line:1", "supply_line:2", "supply_owed:2", "supply_line:3", "commit"]) {
    await arm(step);
    const r = await call("sa2", "POST", `/supply/${entry._id}/approve`);
    assert.equal(r.status, 500, `${step}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(await counts(), [10, 10, 10, 10, 0, 0], step);
    assert.equal((await Supply.findById(entry._id)).status, "pending_approval", step);
    assert.equal((await SupplyApproval.findById(approvalId)).status, "pending", step);
  }
  await arm("", 0);
});
await test("042: approval makes one movement per line and one owed record per borrowed line, exactly once", async () => {
  const both = await Promise.all(["sa2", "sa3"].map((who) => call(who, "POST", `/supply/${entry._id}/approve`)));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(await counts(), [7, 10, 9, 8, 3, 1]);
  assert.equal(await SupplyLedger.countDocuments({ type: "borrowed_out" }), 1);
  const rows = (await call("sa1", "GET", "/supply")).body;
  assert.equal(rows.length, 1); assert.equal(rows[0].lines.length, 3);
  assert.equal(rows[0].quantity, 6, "flat fields are filled for older screens");
  // the database itself refuses a second stock-out for a line
  await assert.rejects(StockMovement.create({ seq: 99999, kind: "supply_out", storeItem: (await StoreItem.findOne({ serialNumber: "P-1" }))._id, serialNumber: "P-1", delta: -1, balanceAfter: 1, postedAt: new Date(), supply: entry._id, supplyLine: entry.lines[0]._id, approval: approvalId, initiatedBy: U.sa1._id, approvedBy: U.sa2._id }), /duplicate key/);
});
await test("033/035: history and every list show the consumable's serial and stock code, with a blank part number", async () => {
  const row = (await call("sa1", "GET", "/supply")).body[0];
  const c = row.lines.find((l) => l.itemType === "consumable");
  assert.deepEqual([c.serialNumber, c.partNumber], ["C-1", ""]); assert.match(c.stockCode, /^ST-/);
});

console.log("FSR-SUP-018 corrections");
await test("018: posted entries cannot be edited in place, or deleted; a replacement needs a reversed original", async () => {
  await assert.rejects(Supply.updateOne({ _id: entry._id }, { $set: { supplyDate: new Date() } }), /cannot be edited/);
  await assert.rejects(Supply.updateOne({ _id: entry._id }, { $set: { "lines.0.quantity": 99 } }), /cannot be edited/);
  await assert.rejects(Supply.updateOne({ _id: entry._id }, { $set: { "lines.0.goodsSupplied": "x" } }), /cannot be edited/);
  await assert.rejects(Supply.updateOne({ _id: entry._id }, { $push: { lines: {} } }), /cannot be edited/);
  const doc = await Supply.findById(entry._id); doc.lines[0].quantity = 99;
  await assert.rejects(doc.save(), /cannot be edited/);
  await assert.rejects(Supply.deleteOne({ _id: entry._id }), /Only rejected or withdrawn/);
  assert.equal((await call("sa1", "DELETE", `/supply/${entry._id}`)).status, 409);
  assert.equal((await call("sa1", "POST", "/supply/bulk-delete", { ids: [entry._id] })).status, 409);
  const early = await submit("sa1", [part("P-1", 1)], { replacesId: entry._id });
  assert.equal(early.status, 409); assert.equal(early.body.code, "NOT_REPLACEABLE");
  assert.deepEqual(await counts(), [7, 10, 9, 8, 3, 1]);
});
let replacement;
await test("018: reversal (second Super Admin) then a linked replacement; one live replacement at a time", async () => {
  await reverseFully(entry._id);
  assert.deepEqual(await counts(), [10, 10, 10, 10, 6, 1].map((n, i) => (i === 4 ? 6 : n)), "stock restored; movements appended, never edited");
  assert.equal((await Supply.findById(entry._id)).status, "reversed");
  assert.equal((await call("sa1", "GET", "/supply/owed")).body.length, 0, "the borrow was cancelled");

  assert.equal((await submit("admin", [part("P-1", 1)], { replacesId: entry._id })).status, 403, "only a Super Admin logs a replacement");
  const first = await submit("sa1", [part("P-1", 1)], { replacesId: entry._id });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await submit("sa1", [part("P-1", 2)], { replacesId: entry._id });
  assert.equal(second.status, 409); assert.equal(second.body.code, "REPLACEMENT_EXISTS");
  // a different Super Admin rejects it: the link is released
  assert.equal((await call("sa2", "POST", `/supply/${first.body.supply._id}/reject`, { reason: "again please" })).status, 200);
  const third = await submit("sa1", [part("P-1", 2)], { replacesId: entry._id });
  assert.equal(third.status, 201, JSON.stringify(third.body));
  assert.equal((await approve("sa3", third.body.approval._id)).status, 200);
  replacement = third.body.supply;
  const list = (await call("sa1", "GET", "/supply?view=entries")).body;
  const original = list.find((e) => e._id === entry._id);
  assert.equal(String(original.replacedBy._id ?? original.replacedBy), replacement._id, "original -> replacement");
  assert.equal(String((list.find((e) => e._id === replacement._id).replaces)._id), entry._id, "replacement -> original");
  assert.equal(original.lines[0].quantity, 3, "the original is unchanged");
  assert.equal(original.displayStatus, "Reversed");
  assert.equal((await submit("sa1", [part("P-1", 1)], { replacesId: entry._id })).status, 409, "an already replaced entry cannot be replaced again");
});

console.log("Merged behaviour: withdraw, delete, visibility, consumables in repayments, Store edits");
await test("withdraw: the requester takes back a pending request; nobody else can; the entry shows Withdrawn and may be deleted", async () => {
  const r = await submit("sup", [part("P-2", 1)]);
  assert.equal(r.status, 201);
  assert.equal((await call("admin", "POST", `/supply/${r.body.supply._id}/withdraw`)).status, 403, "only the requester");
  const w = await call("sup", "POST", `/supply/${r.body.supply._id}/withdraw`, { reason: "wrong client" });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal((await Supply.findById(r.body.supply._id)).status, "withdrawn");
  assert.equal((await SupplyApproval.findById(r.body.approval._id)).status, "withdrawn");
  assert.equal((await approve("sa2", r.body.approval._id)).status, 409, "a withdrawn request cannot be approved");
  assert.equal((await call("sup", "DELETE", `/supply/${r.body.supply._id}`)).status, 403, "deleting is Super Admin only");
  assert.equal((await call("sa1", "DELETE", `/supply/${r.body.supply._id}`)).status, 200);
  assert.equal(await Supply.exists({ _id: r.body.supply._id }), null);
  assert.ok(await SupplyApproval.exists({ _id: r.body.approval._id }), "the request stays for the audit trail");
  // a pending entry cannot be deleted; it must be withdrawn or rejected first
  const p = await submit("sup", [part("P-2", 1)]);
  assert.equal((await call("sa1", "DELETE", `/supply/${p.body.supply._id}`)).status, 409);
  assert.equal((await call("sa2", "POST", `/supply/${p.body.supply._id}/reject`)).status, 422, "a rejection needs a reason");
});
await test("visibility: everyone signed in sees posted entries; pending / rejected need the Supply permission", async () => {
  const asPlain = await call("plain", "GET", "/supply?status=all");
  assert.equal(asPlain.status, 200);
  assert.ok(asPlain.body.every((e) => e.status === "posted"), "no pending entry leaks to a user without the permission");
  const asSup = await call("sup", "GET", "/supply?status=all");
  assert.ok(asSup.body.some((e) => e.status === "pending_approval"));
});
await test("repayment of a CONSUMABLE: matched by description + machine (no part number), via General Stock", async () => {
  const r = await submit("admin", [consumable("C-A", 3, { takenFromClientId: String(A._id), transferNote: "ink ran out" })]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await approve("sa2", r.body.approval._id)).status, 200);
  const ob = (await call("admin", "GET", "/supply/obligations")).body.find((o) => o.serialNumber === "C-A");
  assert.ok(ob && ob.itemType === "consumable" && ob.partNumber === "");
  await StoreItem.create({ serialNumber: "C-GEN", machinePart: "Ink X", machine: "Savema", quantity: 5, itemType: "consumable" }); // same description + machine, General Stock
  await StoreItem.create({ serialNumber: "C-OTHER", machinePart: "Ink Y", machine: "Savema", quantity: 5, itemType: "consumable" });
  const cand = (await call("admin", "GET", "/supply/obligations")).body.find((o) => o.id === ob.id).candidates;
  assert.deepEqual(cand.map((c) => c.serialNumber), ["C-GEN"], "only the same consumable is a candidate");
  const rep = await call("admin", "POST", "/supply/owed/repay", { obligationId: ob.id, quantity: 2, sourceKind: "general_stock", sourceItemId: String(cand[0].id) });
  assert.equal(rep.status, 201, JSON.stringify(rep.body));
  assert.equal((await approve("sa3", rep.body.approval._id)).status, 200);
  assert.equal(await qty("C-GEN"), 3); assert.equal(await qty("C-A"), 3 - 3 + 2 + 1, "owed owner credited");
  const other = await StoreItem.findOne({ serialNumber: "C-OTHER" });
  const bad = await call("admin", "POST", "/supply/owed/repay", { obligationId: ob.id, quantity: 1, sourceKind: "general_stock", sourceItemId: String(other._id) });
  assert.equal(bad.status, 422); assert.equal(bad.body.code, "PART_MISMATCH");
});
await test("Store: a quantity change is one atomic step (clamped at 0) and is recorded as a movement", async () => {
  const it = await StoreItem.findOne({ serialNumber: "P-2" });
  const results = await Promise.all(Array.from({ length: 8 }, () => call("sup", "PATCH", `/store/${it._id}/quantity`, { delta: 1 })));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(await qty("P-2"), 18, "eight concurrent +1 all land (no lost update)");
  const down = await call("sup", "PATCH", `/store/${it._id}/quantity`, { delta: -100 });
  assert.equal(down.body.quantity, 0);
  const moves = await StockMovement.find({ kind: "manual_adjustment", storeItem: it._id }).sort({ seq: 1 }).lean();
  assert.equal(moves.length, 9); assert.equal(moves.at(-1).delta, -18); assert.equal(moves.at(-1).balanceAfter, 0); assert.equal(moves.at(-1).approval, null);
  await assert.rejects(StockMovement.updateOne({ _id: moves[0]._id }, { delta: 5 }), /permanent/);
  assert.equal((await call("sup", "PATCH", `/store/${it._id}/quantity`, { delta: "x" })).status, 400);
  // creating a consumable through the API drops any part number; an existing item can be switched
  const made = await call("sup", "POST", "/store", { serialNumber: "C-NEW", itemType: "consumable", partNumber: "PN-Z", machinePart: "Wipes", machine: "Savema", quantity: 4 });
  assert.equal(made.status, 201, JSON.stringify(made.body)); assert.equal(made.body.partNumber, ""); assert.equal(made.body.itemType, "consumable");
  const sw = await call("sup", "PUT", `/store/${(await StoreItem.findOne({ serialNumber: "P-1" }))._id}`, { itemType: "consumable" });
  assert.equal(sw.status, 200); assert.equal(sw.body.partNumber, "", "switching to Consumable clears the part number");
  await StoreItem.updateOne({ serialNumber: "P-1" }, { itemType: "part", partNumber: "PN-1" });
});
await test("notifications: approvers are told of a waiting request (not the requester); the requester is told the outcome", async () => {
  const Notification = await load("Notification");
  const r = await submit("sa1", [part("P-1", 1)]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const waiting = await Notification.find({ event: "supply_request_pending", dedupeKey: r.body.approval._id }).lean();
  assert.deepEqual(waiting.map((n) => String(n.recipient)).sort(), [String(U.sa2._id), String(U.sa3._id)].sort());
  assert.ok(waiting.every((n) => n.type === "supply" && n.link === "/supply"));
  await call("sa2", "POST", `/supply/approvals/${r.body.approval._id}/reject`, { note: "not today" });
  const told = await Notification.findOne({ event: "supply_request_rejected", recipient: U.sa1._id, dedupeKey: r.body.approval._id });
  assert.match(told.message, /not today/);
});
await test("client: only an administrator can deactivate a client, and an inactive client cannot receive a supply", async () => {
  assert.equal((await call("plain", "PUT", `/clients/${B._id}`, { isActive: false })).status, 403);
  assert.equal((await call("admin", "PUT", `/clients/${B._id}`, { isActive: "no" })).status, 400);
  assert.equal((await call("admin", "PUT", `/clients/${B._id}`, { isActive: false })).status, 200);
  const r = await submit("sa1", [part("P-1", 1)]);
  assert.equal(r.status, 422); assert.equal(r.body.code, "RECIPIENT_INACTIVE");
  await call("admin", "PUT", `/clients/${B._id}`, { isActive: true });
});
await test("043 / ASVS V5: an evidence file whose bytes do not match its extension, or of an unknown type, is refused and nothing is saved", async () => {
  const before = await Supply.countDocuments();
  const send = async (name, bytes) => {
    const fd = new FormData();
    fd.append("clientId", String(B._id)); fd.append("supplyDate", dayKey(0)); fd.append("lines", JSON.stringify([part("P-1", 1)]));
    fd.append("files", new Blob([bytes], { type: "application/pdf" }), name);
    const r = await fetch(`${BASE}/supply`, { method: "POST", headers: { Authorization: `Bearer ${T.sa1}` }, body: fd });
    return { status: r.status, body: await r.json() };
  };
  const fake = await send("invoice.pdf", "MZ this is really a program");
  assert.equal(fake.status, 400); assert.equal(fake.body.code, "FILE_REJECTED");
  assert.equal((await send("notes.csv", "a,b")).status, 400, "types outside the allowed list are refused");
  assert.equal((await send("ok.pdf", PDF)).status, 201);
  assert.equal(await Supply.countDocuments(), before + 1);
});
await test("data stays consistent after the whole run (integrity check)", async () => {
  const problems = await checkSupplyIntegrity();
  assert.deepEqual(problems, []);
});

await h.finish();

// Run against a disposable replica set only; harness resets its own _test database.
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";
import { seedStock, seedAssignment } from "./helpers/seedStock.mjs";
import { startFakeClamd } from "./helpers/fakeClamd.mjs";
const clam = await startFakeClamd();
if (!process.env.MONGO_TEST_URI) throw new Error("Set MONGO_TEST_URI to a disposable MongoDB replica set URI.");
const h = await startHarness({ dbName: "zutrad_supply_machine_test", port: 5122, env: clam.env, users: { sa1: "superadmin", sa2: "superadmin", admin: "administrator", staff: "engineer", owner: "engineer" } });
const { U, T, BASE, call, dayKey, test, mongoose } = h;
const load = async n => (await import(`../models/${n}.js`)).default;
const [Client, StockAllocation, PartAssignment, Supply, Obligation, Movement] = await Promise.all(["Client", "StockAllocation", "PartAssignment", "Supply", "Obligation", "StockMovement"].map(load));
const hello = await mongoose.connection.db.admin().command({ hello: 1 });
assert.ok(hello.setName || hello.msg === "isdbgrid", "Tests need a transaction-capable deployment");
await h.User.updateMany({ _id: { $in: [U.admin._id, U.staff._id] } }, { $set: { permissions: ["supply", "store"] } });
const A = await Client.create({ companyName: "Owner", machines: [{ serialNumber: "M-1", machine: "Savema" }, { serialNumber: "M-2", machine: "Savema" }] });
const B = await Client.create({ companyName: "Recipient" });
// Ported to the rebuilt Store (KNOWN_ISSUES #13): stock = StockAllocation; the machine part is the SAME catalog item as
// General Stock (so repayment can come from the warehouse), with the owner's allocation assigned to machine M-1.
const general = await seedStock({ serialNumber: "SVM-0001", partNumber: "PN-1", description: "Head", quantity: 10 });
const own = await seedStock({ serialNumber: "SVM-0002", partNumber: "PN-1", description: "Head", client: B, quantity: 10 });
const other = await seedStock({ serialNumber: "SVM-0003", partNumber: "PN-1", description: "Head", client: A, quantity: 10 });
const { assignment: assigned } = await seedAssignment({ item: general.item, client: A, machine: A.machines[0], quantity: 4, ownerUser: U.owner._id });
const machine = (quantity = 3, extra = {}) => ({ sourceKind: "machine", machineAssignmentId: String(assigned._id), storeItemId: String(general.item._id), quantity, transferNote: "Urgent replacement", impactAssessment: "Source machine offline until restored", ...extra });
const line = (s, sourceKind, quantity = 1, extra = {}) => ({ storeItemId: String(s.item._id), storeAllocationId: String(s.allocation._id), sourceKind, quantity, ...extra });
const post = async (who, path, fields, evidence = false) => {
  const fd = new FormData();
  for (const [k,v] of Object.entries(fields)) fd.append(k, typeof v === "string" ? v : JSON.stringify(v));
  if (evidence) fd.append("files", new Blob(["%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF"], {type: "application/pdf"}), "proof.pdf");
  const res = await fetch(BASE + path, { method: "POST", headers: { Authorization: `Bearer ${T[who]}` }, body: fd });
  return { status: res.status, body: await res.json() };
};
const submit = (who, lines, extra = {}) => post(who, "/supply", { clientId: String(B._id), supplyDate: dayKey(0), lines, ...extra });
const approve = (who, id) => call(who, "POST", `/supply/approvals/${id}/approve`, {});
const balance = async () => (await PartAssignment.findById(assigned._id)).quantity;
const stock = async s => (await StockAllocation.findById(s.allocation._id)).quantity;
const good = (r, status) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
let entry, ob, settlement;
await test("045/046/048: staff sources exclude other clients and machines; only actual assigned parts appear for admin", async () => {
  const url = `/supply/sources?clientId=${B._id}`;
  const staff = good(await call("staff", "GET", url), 200);
  assert.ok(staff.every(r => ["general_stock", "own_allocation"].includes(r.sourceKind)));
  const admin = good(await call("admin", "GET", url), 200);
  assert.equal(admin.filter(r => r.sourceKind === "machine").length, 1);
  assert.equal(admin.find(r => r.sourceKind === "machine").machineId, String(A.machines[0]._id));
  assert.equal((await submit("staff", [machine()])).status, 403);
  assert.equal((await submit("staff", [line(other,"other_client",1,{takenFromClientId:String(A._id),transferNote:"urgent"})])).status, 403);
});
await test("047/049/051: missing impact, short/long justification, wrong assignment and combined overdraw rejected", async () => {
  for (const l of [machine(3,{impactAssessment:""}),machine(3,{transferNote:"ab"}),machine(3,{transferNote:"x".repeat(501)}),machine(3,{machineAssignmentId:String(A.machines[1]._id)}),machine(5)]) assert.equal((await submit("admin",[l])).status,422);
  assert.equal((await submit("admin",[machine(3),machine(2)])).status,422);
  assert.equal(await balance(),4);
});
await test("052: fault during owed creation rolls back both warehouse and installed stock", async () => {
  const req=good(await submit("sa1",[line(general,"general_stock"),machine()]),201);
  const armed=await h.arm("supply_owed:2"); assert.equal(armed.status,200);
  assert.equal((await approve("sa2",req.approval._id)).status,500);
  assert.equal(await balance(),4); assert.equal(await stock(general),10);
  assert.equal(await Movement.countDocuments({supply:req.supply._id}),0);
  assert.equal(await Obligation.countDocuments({originSupply:req.supply._id}),0);
  assert.equal(await h.Notification.countDocuments({recipient:U.owner._id,event:"supply_borrow_posted"}),0);
  good(await call("sa1","POST",`/supply/approvals/${req.approval._id}/withdraw`,{}),200);
});
await test("045/047/051/052: four-source entry waits, commits once, creates machine debt and owner notification", async () => {
  const lines = [line(general,"general_stock"),line(own,"own_allocation"),line(other,"other_client",1,{takenFromClientId:String(A._id),transferNote:"urgent"}),machine()];
  const req = good(await submit("sa1",lines,{idempotencyKey:"machine-mixed"}),201); entry=req.supply;
  assert.equal(await balance(),4); assert.equal(await stock(general),10);
  assert.equal(await h.Notification.countDocuments({recipient:U.owner._id,event:"supply_borrow_posted"}),0);
  assert.equal((await approve("sa1",req.approval._id)).status,403);
  good(await approve("sa2",req.approval._id),200);
  assert.equal(await balance(),1); assert.equal(await stock(general),9); assert.equal(await stock(own),9); assert.equal(await stock(other),9);
  assert.equal(await Movement.countDocuments({supply:entry._id,machineAssignment:assigned._id,kind:"supply_out"}),1);
  const list = await Obligation.find({originSupply:entry._id,machineAssignment:assigned._id}); assert.equal(list.length,1); ob=list[0]; assert.equal(ob.outstanding,3);
  assert.equal(await h.Notification.countDocuments({recipient:U.owner._id,event:"supply_borrow_posted"}),1);
  assert.equal((await approve("sa2",req.approval._id)).status,409);
  assert.equal(await balance(),1);
});
await test("053: repayment restores assigned balance, not warehouse stock; partial debt remains", async () => {
  const req=good(await post("admin","/supply/owed/repay",{obligationId:String(ob._id),quantity:2,sourceKind:"general_stock",sourceAllocationId:String(general.allocation._id)}),201);
  const result=good(await approve("sa2",req.approval._id),200); settlement=result.approval.result.ledgerRow;
  assert.equal(await balance(),3); assert.equal(await stock(general),7);
  const current=await Obligation.findById(ob._id); assert.equal(current.outstanding,1);
  const rows=good(await call("admin","GET","/supply/obligations"),200);
  assert.equal(rows.find(r=>r.id===String(ob._id)).settlementStatus,"Partially Settled");
});
await test("057/059: reverse effective settlement first, then independently approve just the machine line", async () => {
  const reversedRepay=good(await post("sa1",`/supply/settlements/${settlement}/reversals`,{reason:"Incorrect repayment",confirmed:true},true),201);
  good(await approve("sa2",reversedRepay.approval._id),200); assert.equal(await balance(),1); assert.equal(await stock(general),9);
  const target=entry.lines.find(l=>l.sourceKind==="machine");
  const fields={lineIds:[target._id],reasonType:"returned_goods",reason:"Part returned",confirmed:true,restoreStock:true};
  assert.equal((await post("sa1",`/supply/${entry._id}/reversals`,{...fields,restoreStock:false},true)).status,422);
  const rev=good(await post("sa1",`/supply/${entry._id}/reversals`,fields,true),201);
  assert.equal(await balance(),1); assert.equal((await approve("sa1",rev.approval._id)).status,403);
  good(await approve("sa2",rev.approval._id),200);
  assert.equal(await balance(),4); assert.equal(await stock(general),9);
  const final=await Supply.findById(entry._id); assert.equal(final.status,"posted"); assert.equal(final.lines.filter(l=>l.status==="posted").length,3);
  assert.equal((await Obligation.findById(ob._id)).status,"reversed");
});
await h.finish();clam.close();

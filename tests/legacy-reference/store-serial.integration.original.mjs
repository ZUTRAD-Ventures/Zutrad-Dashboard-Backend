// FSR-STO-033, 037..047: serial numbers on the Store. Runs the real server.
//
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/store-serial.integration.mjs
//
// Use a replica-set URI to exercise the transaction path; a standalone URI
// exercises the undo-based fallback (same assertions, except that a failed save
// may leave a gap in the counter - see docs/FSR-STO-serials.md).
import assert from "node:assert/strict";
import { startHarness } from "./helpers/harness.mjs";

const h = await startHarness({ dbName: "zutrad_store_serial_test", port: 5121 });
const { call, test, finish, User, U, mongoose, arm } = h;
const StoreItem = (await import("../models/StoreItem.js")).default;
const SerialReservation = (await import("../models/SerialReservation.js")).default;
const Counter = (await import("../models/Counter.js")).default;

// give an administrator and an engineer the "store" permission so the
// "every role" checks reach the serial rule instead of stopping at 403
await User.updateMany({ _id: { $in: [U.admin._id, U.e1._id] } }, { $set: { permissions: ["store"] } });
const ROLES = ["sa1", "admin", "e1"];

const add = (who, body) => call(who, "POST", "/store", { machinePart: "Ribbon", quantity: 3, ...body });
const setCounter = (prefix, seq) => Counter.updateOne({ _id: `serial:${prefix}` }, { $set: { seq } }, { upsert: true });

console.log("FSR-STO-037 / 038 / 039 Format, prefixes, one sequence per prefix");

await test("each machine type issues serials only with its own prefix", async () => {
  const expected = { "Macsa ID": "MC", BestCode: "BC", Sojet: "SJ", Savema: "SVM", HITACHI: "HT", EIDOS: "ED", "MARKEM IMARJE": "MI" };
  for (const [machine, prefix] of Object.entries(expected)) {
    const r = await add("sa1", { machine });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.serialNumber, new RegExp(`^${prefix}-\\d{4,}$`));
  }
});

await test("the Macsa sequence at 41: next part AND next consumable get MC-0042 and MC-0043; Savema unchanged", async () => {
  await setCounter("MC", 41);
  const before = (await Counter.findById("serial:SVM").lean())?.seq;
  const part = await add("sa1", { machine: "Macsa ID", itemType: "part", partNumber: "P-1" });
  const cons = await add("sa1", { machine: "Macsa ID", itemType: "consumable" });
  assert.equal(part.body.serialNumber, "MC-0042");
  assert.equal(cons.body.serialNumber, "MC-0043");
  assert.equal((await Counter.findById("serial:SVM").lean())?.seq, before);
});

await test("the record after MC-9999 receives MC-10000", async () => {
  await setCounter("MC", 9998);
  assert.equal((await add("sa1", { machine: "Macsa ID" })).body.serialNumber, "MC-9999");
  assert.equal((await add("sa1", { machine: "Macsa ID" })).body.serialNumber, "MC-10000");
});

console.log("FSR-STO-040 Server-side generation under concurrency");

await test("20 simultaneous saves never receive the same serial and leave no gap", async () => {
  await setCounter("BC", 100);
  const results = await Promise.all(Array.from({ length: 20 }, () => add("sa1", { machine: "BestCode" })));
  const created = results.filter((r) => r.status === 201).map((r) => r.body.serialNumber);
  assert.equal(created.length, 20, JSON.stringify(results.map((r) => r.status)));
  assert.equal(new Set(created).size, 20);
  const nums = created.map((s) => Number(s.split("-")[1])).sort((a, b) => a - b);
  assert.deepEqual(nums, Array.from({ length: 20 }, (_, i) => 101 + i));
});

await test("a save that fails after the serial was issued leaves no record and no reservation", async () => {
  await setCounter("SJ", 10);
  const before = await SerialReservation.countDocuments();
  await arm("store.insert");
  const failed = await add("sa1", { machine: "Sojet" });
  assert.notEqual(failed.status, 201);
  assert.equal(await StoreItem.countDocuments({ machine: "Sojet" }), 0);
  assert.equal(await SerialReservation.countDocuments(), before);
});

console.log("FSR-STO-041 Next expected serial");

await test("GET /store/next-serial shows the serial the next save would get, and reserves nothing", async () => {
  await setCounter("ED", 6);
  const a = await call("sa1", "GET", "/store/next-serial?machine=EIDOS");
  const b = await call("sa1", "GET", "/store/next-serial?machine=eidos");
  assert.equal(a.body.serial, "ED-0007");
  assert.equal(b.body.serial, "ED-0007");
  assert.equal((await add("sa1", { machine: "EIDOS" })).body.serialNumber, "ED-0007");
  assert.equal((await call("sa1", "GET", "/store/next-serial?machine=Nope")).status, 400);
  assert.equal((await call(null, "GET", "/store/next-serial?machine=EIDOS")).status, 401);
});

console.log("FSR-STO-044 Client-submitted serial rejection");

await test("a create request containing a serial returns an error and creates nothing", async () => {
  const count = await StoreItem.countDocuments();
  for (const serialNumber of ["MC-0500", "", null, "SN-1", 5]) {
    const r = await add("sa1", { machine: "Macsa ID", serialNumber });
    assert.equal(r.status, 400, `serialNumber=${JSON.stringify(serialNumber)}`);
    assert.equal(r.body.code, "SERIAL_NOT_ALLOWED");
  }
  assert.equal(await StoreItem.countDocuments(), count);
});

console.log("FSR-STO-045 Serial immutability");

await test("an edit changing a serial is rejected for every role; nothing changes", async () => {
  const item = (await add("sa1", { machine: "HITACHI" })).body;
  for (const who of ROLES) {
    for (const field of ["serialNumber", "refNo", "machine", "itemType"]) {
      const r = await call(who, "PUT", `/store/${item._id}`, { [field]: field === "machine" ? "Savema" : field === "itemType" ? "consumable" : "HT-9999" });
      assert.equal(r.status, 400, `${who}/${field}: ${JSON.stringify(r.body)}`);
    }
  }
  const after = await StoreItem.findById(item._id).lean();
  assert.equal(after.serialNumber, item.serialNumber);
  assert.equal(after.machine, "HITACHI");
});
await test("sending the unchanged serial back with other edits is allowed; other fields still save", async () => {
  const item = (await add("sa1", { machine: "HITACHI" })).body;
  const r = await call("sa1", "PUT", `/store/${item._id}`, { serialNumber: item.serialNumber, machinePart: "Renamed", quantity: 9 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.machinePart, "Renamed");
  assert.equal(r.body.serialNumber, item.serialNumber);
});
await test("PUT ignores unknown fields instead of writing them (mass assignment)", async () => {
  const item = (await add("sa1", { machine: "HITACHI" })).body;
  const r = await call("sa1", "PUT", `/store/${item._id}`, { machinePart: "X", $set: { serialNumber: "HT-0001" }, createdAt: "2000-01-01" });
  assert.equal(r.status, 200);
  const after = await StoreItem.findById(item._id).lean();
  assert.equal(after.serialNumber, item.serialNumber);
  assert.notEqual(new Date(after.createdAt).getFullYear(), 2000);
});
await test("the model refuses a direct update of the serial, too", async () => {
  const item = (await add("sa1", { machine: "HITACHI" })).body;
  await assert.rejects(StoreItem.updateOne({ _id: item._id }, { $set: { serialNumber: "HT-9998" } }), (e) => e.code === "SERIAL_IMMUTABLE");
  await assert.rejects(StoreItem.findOneAndUpdate({ _id: item._id }, { serialNumber: "HT-9998" }), (e) => e.code === "SERIAL_IMMUTABLE");
});

console.log("FSR-STO-046 Serial non-reuse");

await test("a deleted record's serial stays reserved and is never issued again", async () => {
  await setCounter("MI", 4);
  const item = (await add("sa1", { machine: "MARKEM IMARJE" })).body; // MI-0005
  assert.equal(item.serialNumber, "MI-0005");
  assert.equal((await call("sa1", "DELETE", `/store/${item._id}`)).status, 200);
  await setCounter("MI", 4); // even if the counter were wound back, the reservation protects the number
  const next = (await add("sa1", { machine: "MARKEM IMARJE" })).body;
  assert.equal(next.serialNumber, "MI-0006");
  assert.ok(await SerialReservation.findById("MI-0005"));
});
await test("reservations cannot be edited or removed through the application", async () => {
  await assert.rejects(SerialReservation.deleteOne({ _id: "MI-0005" }));
  await assert.rejects(SerialReservation.updateOne({ _id: "MI-0005" }, { $set: { prefix: "XX" } }));
});

console.log("FSR-STO-047 Import serial retention");

const bulk = (rows) => call("sa1", "POST", "/store/bulk", { items: rows.map((r) => ({ machinePart: "Imported", quantity: 1, ...r })) });

await test("an imported MC-0120 on a Macsa row is stored as MC-0120", async () => {
  const r = await bulk([{ machine: "Macsa ID", serialNumber: "MC-0120" }]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.created[0].serialNumber, "MC-0120");
});
await test("blank import rows are numbered by the server in row order and skip an imported serial", async () => {
  await setCounter("SVM", 0);
  const r = await bulk([{ machine: "Savema" }, { machine: "Savema", serialNumber: "SVM-0002" }, { machine: "Savema" }, { machine: "Savema", itemType: "consumable" }]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.created.map((c) => c.serialNumber), ["SVM-0001", "SVM-0002", "SVM-0003", "SVM-0004"]);
});
await test("wrong prefix, wrong format, repeated or already-used serials reject the whole import", async () => {
  const count = await StoreItem.countDocuments();
  const cases = [
    [{ machine: "Macsa ID", serialNumber: "BC-0001" }, 400],
    [{ machine: "Macsa ID", serialNumber: "MC-12" }, 400],
    [{ machine: "Macsa ID", serialNumber: "SN-1001" }, 400],
    [{ machine: "Macsa ID", serialNumber: "MC-0120" }, 409], // already in use
  ];
  for (const [row, status] of cases) assert.equal((await bulk([{ machine: "Sojet" }, row])).status, status, JSON.stringify(row));
  assert.equal((await bulk([{ machine: "Macsa ID", serialNumber: "MC-7000" }, { machine: "Macsa ID", serialNumber: "mc-7000" }])).status, 400);
  assert.equal(await StoreItem.countDocuments(), count); // nothing saved
});

console.log("FSR-STO-033 Consumable identification");

await test("a consumable has no part number and is found by its serial, exactly one record", async () => {
  const bad = await add("sa1", { machine: "Macsa ID", itemType: "consumable", partNumber: "P-9" });
  assert.equal(bad.status, 400);
  const c = (await add("sa1", { machine: "Macsa ID", itemType: "consumable" })).body;
  assert.equal(c.partNumber, "");
  const found = await call("sa1", "GET", `/store?serial=${c.serialNumber.toLowerCase()}`);
  assert.equal(found.status, 200);
  assert.equal(found.body.length, 1);
  assert.equal(found.body[0]._id, c._id);
});

await finish();

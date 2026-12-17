// NFSR-SUP-004: populateHistoryRows (batched $in) must produce exactly what Mongoose populate produced.
//   MONGO_TEST_URI="mongodb://127.0.0.1:27017/x_test?replicaSet=rs0" node tests/supply-populate-equivalence.integration.mjs
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { seedStock } from "./helpers/seedStock.mjs";
const u = new URL(process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/x_test"); u.pathname = "/zutrad_populate_eq_test";
await mongoose.connect(u.toString()); await mongoose.connection.dropDatabase();
const load = async (n) => (await import(`../models/${n}.js`)).default;
const [User, Client, Supply, SupplyApproval] = await Promise.all(["User", "Client", "Supply", "SupplyApproval"].map(load));
const { _populateSupplyForTests: oldPopulate } = await import("../routes/supply.js");
const { populateHistoryRows } = await import("../services/supply/populateRows.js");

const mkU = (n) => User.create({ firstName: n, surname: "S", email: `${n}@t.io`, passwordHash: "x", role: "superadmin", isApproved: true });
const [u1, u2] = [await mkU("a"), await mkU("b")];
const [c1, c2, gone] = [await Client.create({ companyName: "One" }), await Client.create({ companyName: "Two" }), await Client.create({ companyName: "Gone" })];
const { item, allocation } = await seedStock({ quantity: 50 });
const line = (extra = {}) => ({ _id: new mongoose.Types.ObjectId(), itemType: "part", sourceKind: "general_stock", storeItem: item._id, storeAllocation: allocation._id, serialNumber: item.serialNumber, goodsSupplied: "x", quantity: 1, status: "posted", ...extra });
const ap = await SupplyApproval.collection.insertOne({ kind: "supply", status: "approved", requestedBy: u1._id, decidedBy: u2._id, decidedAt: new Date(), refNo: "AP-1", createdAt: new Date(), updatedAt: new Date() });
const base = { user: u1._id, status: "posted", supplyDate: new Date(), supplyDateKey: "2026-12-01", postedAt: new Date(), createdAt: new Date(), updatedAt: new Date() };
const first = (await Supply.collection.insertOne({ ...base, client: c1._id, refNo: "S-1", lines: [line()] })).insertedId;
const second = (await Supply.collection.insertOne({ ...base, client: c2._id, approval: ap.insertedId, replaces: first, refNo: "S-2", lines: [line({ takenFrom: c1._id, sourceKind: "other_client" }), line({ takenFrom: gone._id })] })).insertedId;
await Supply.collection.updateOne({ _id: first }, { $set: { replacedBy: second } });
await Supply.collection.insertOne({ ...base, client: new mongoose.Types.ObjectId(), user: new mongoose.Types.ObjectId(), refNo: "S-3", storeItem: new mongoose.Types.ObjectId(), lines: [] }); // dangling refs
await Supply.collection.insertOne({ ...base, client: c1._id, refNo: "S-4" }); // legacy: no lines / approval
await Client.deleteOne({ _id: gone._id }); // missing referenced client inside lines.takenFrom

const q = () => Supply.find({}).sort({ refNo: 1 });
const oldRows = await oldPopulate(q()).lean();
const newRows = await populateHistoryRows(await q().lean());
const norm = (rows) => JSON.parse(JSON.stringify(rows));
assert.equal(newRows.length, 4);
assert.deepEqual(norm(newRows), norm(oldRows));
console.log("populate equivalence: 4 rows identical (missing refs, borrowed lines, approval.decidedBy, replaces/replacedBy, legacy row)");
await mongoose.connection.dropDatabase(); await mongoose.disconnect();

// CP035: how sensitive are the approval commits (NFSR-SUP-005 / 010) to DATABASE NETWORK LATENCY?
// Puts a delaying TCP proxy between the app and the test MongoDB and counts the database commands each approval sends.
//   $env:MONGO_TEST_URI="mongodb://127.0.0.1:27018/x_test?replicaSet=zutradTest"; node scripts/benchmarks/latency-profile.mjs [rttMs ...]   (default: 0 20 60)
// Result: commands per approval, time per RTT. Use it to predict the Atlas result from your real RTT (ping your cluster host).
// The app aborts a supply approval that takes longer than SUPPLY_TRANSITION_BUDGET_MS (default 5000, services/supply/lifecycle.js).
// To MEASURE the true time this script lifts that limit and reports separately whether the real 5 s limit would have been crossed.
const REAL_LIMIT_MS = Number(process.env.SUPPLY_TRANSITION_BUDGET_MS) || 5000; process.env.SUPPLY_TRANSITION_BUDGET_MS = "600000";
import net from "node:net"; import mongoose from "mongoose";
const base = new URL(process.env.MONGO_TEST_URI || "mongodb://127.0.0.1:27017/x_test");
const rtts = process.argv.slice(2).map(Number).filter((n) => n >= 0); if (!rtts.length) rtts.push(0, 20, 60);
const delayMs = { v: 0 };
const proxy = net.createServer((c) => { const s = net.connect(Number(base.port || 27017), base.hostname); const fwd = (from, to) => from.on("data", (d) => { if (delayMs.v) setTimeout(() => to.writable && to.write(d), delayMs.v); else to.write(d); }); fwd(c, s); fwd(s, c); c.on("close", () => s.destroy()); s.on("close", () => c.destroy()); c.on("error", () => {}); s.on("error", () => {}); });
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const uri = `mongodb://127.0.0.1:${proxy.address().port}/zutrad_latency_bench_test?directConnection=true`;
await mongoose.connect(uri, { monitorCommands: true }); await mongoose.connection.dropDatabase();
let cmds = 0; mongoose.connection.getClient().on("commandStarted", (e) => { if (!/^(hello|ismaster|isMaster|endSessions|ping)$/.test(e.commandName)) cmds++; });
const load = async (n) => (await import(`../../models/${n}.js`)).default;
const [Client, User, StockAllocation] = await Promise.all(["Client", "User", "StockAllocation"].map(load));
const { seedStock } = await import("../../tests/helpers/seedStock.mjs");
const { submitRequest, decideRequest } = await import("../../services/supply/index.js");
const { REQUEST_KINDS } = await import("../../utils/supplyRules.js");
const mk = (n, role) => User.create({ firstName: n, surname: "T", email: `${n}@t.io`, passwordHash: "x", role, isApproved: true, permissions: ["supply", "supply:import", "store"] });
const req = await mk("req", "superadmin"), rev = await mk("rev", "superadmin"); const A = (u) => ({ id: String(u._id), role: u.role, permissions: u.permissions });
const client = await Client.create({ companyName: "Lat Co" }); const day = new Date().toISOString().slice(0, 10);
const allocOf = async (item) => String((await StockAllocation.findOne({ item: item._id, ownerKey: "general" }))._id);
const mkLines = async (n) => { const L = []; for (let i = 0; i < n; i++) { const it = await seedStock({ quantity: 1000 }); L.push({ itemType: "part", serialNumber: it.serial, quantity: 1, sourceKind: "general_stock", storeAllocationId: await allocOf(it.item) }); } return L; };
const approve = async (lines) => { const { approval } = await submitRequest(REQUEST_KINDS.SUPPLY, { clientId: String(client._id), supplyDate: day, lines }, A(req), []); cmds = 0; const t = performance.now(); await decideRequest(String(approval._id), "approve", "bench", A(rev)); return { ms: Math.round(performance.now() - t), cmds }; };
const one = await mkLines(1), fifty = await mkLines(50), res = [];
for (const rtt of rtts) { delayMs.v = rtt / 2;
  const a = [], b = []; for (let i = 0; i < 3; i++) a.push(await approve(one)); for (let i = 0; i < 3; i++) b.push(await approve(fifty));
  const med = (x, k) => x.map((o) => o[k]).sort((p, q) => p - q)[1];
  res.push({ rttMs: rtt, "005_1line_ms": med(a, "ms"), "005_commands": med(a, "cmds"), "010_50line_ms": med(b, "ms"), "010_commands": med(b, "cmds"), "aborts_at_5s": med(b, "ms") > REAL_LIMIT_MS ? "YES: nothing saved" : "no" }); }
console.table(res);
const r0 = res[0], rN = res[res.length - 1], dR = rN.rttMs - r0.rttMs;
if (dR > 0) { const per010 = (rN["010_50line_ms"] - r0["010_50line_ms"]) / dR, per005 = (rN["005_1line_ms"] - r0["005_1line_ms"]) / dR;
  console.log(`Time added per 1 ms of network round trip: 010 (50 lines) ${per010.toFixed(1)} ms  |  005 (1 line) ${per005.toFixed(1)} ms   (= sequential round trips)`);
  console.log(`Predicted 010 commit at 20 ms RTT: ${Math.round(r0["010_50line_ms"] + 20 * per010)} ms, at 50 ms: ${Math.round(r0["010_50line_ms"] + 50 * per010)} ms, at 100 ms: ${Math.round(r0["010_50line_ms"] + 100 * per010)} ms, at 150 ms: ${Math.round(r0["010_50line_ms"] + 150 * per010)} ms  (budget 3000 ms; add your local base time)`); }
await mongoose.connection.dropDatabase(); await mongoose.disconnect(); proxy.close(); process.exit(0);

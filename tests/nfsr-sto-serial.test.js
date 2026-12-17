// NFSR-STO-007 / 008 / 009 / 010 unit + static checks (no database needed).
//   node --test tests/nfsr-sto-serial.test.js
// The database-backed acceptance criteria (fault before commit, 100 parallel
// creations, duplicate insert, idempotent migration, dry-run) live in
// tests/nfsr-sto-serial.integration.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allocateSerialSequence, formatSerial, parseSerial } from "../utils/serialFormat.js";
import * as allocator from "../services/serialAllocator.js";
import * as shim from "../utils/serial.js";
import { loadCatalog, seedCatalog } from "../utils/machineCatalog.js";
import { prefixForMachine, allPrefixes } from "../utils/serialFormat.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", ".git", ".mongo-data", "tests", "docs", "coverage"]);
const sources = (dir = ROOT, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.(js|mjs|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
};
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");
const text = (p) => fs.readFileSync(p, "utf8");

// ── NFSR-STO-009: no other code path writes a serial ────────────────────────
test("NFSR-STO-009: only services/serialAllocator.js imports the SerialReservation model (server.js only registers its indexes)", () => {
  const importers = sources().filter((f) => /models\/SerialReservation\.js/.test(text(f))).map(rel).sort();
  assert.deepEqual(importers, ["server.js", "services/serialAllocator.js"]);
  const server = text(path.join(ROOT, "server.js"));
  assert.ok(!/SerialReservation\.(create|insertMany|updateOne|deleteOne|collection)/.test(server), "server.js must not write reservations");
});

test("NFSR-STO-009: Counter is imported only by the allocator, index registration and the NON-serial counters", () => {
  const nonSerialUsers = new Set(["server.js", "utils/refNumber.js", "services/supply/stock.js", "scripts/backfill-ref-numbers.js", "services/serialAllocator.js"]);
  const importers = sources().filter((f) => /models\/Counter\.js/.test(text(f))).map(rel);
  for (const f of importers) assert.ok(nonSerialUsers.has(f), `${f} imports models/Counter.js; serial counters may only be touched by services/serialAllocator.js`);
  for (const f of importers.filter((x) => x !== "services/serialAllocator.js" && x !== "server.js")) {
    assert.ok(!/serial:|counterNameFor|SerialReservation/.test(text(path.join(ROOT, f))), `${f} must not touch serial counters`);
  }
});

test("NFSR-STO-009: no raw-collection access to serial counters or reservations outside the allocator", () => {
  // scripts/migrate-inspected-legacy.mjs is the one-off legacy cut-over (isolated test cluster): it only raises the non-serial "obligation" counter (documented in GAPS G10).
  for (const f of sources().map(rel).filter((x) => x !== "services/serialAllocator.js" && x !== "scripts/migrate-inspected-legacy.mjs" && x !== "scripts/preview-unified-cutover.mjs")) {
    const t = text(path.join(ROOT, f));
    assert.ok(!/collection\(["'`](serialreservations|counters)["'`]\)/.test(t), `${f} uses the raw serial collections`);
    assert.ok(!/["'`]serial:["'`]|serial:\$\{/.test(t) || f === "utils/serialFormat.js", `${f} builds a "serial:<PREFIX>" counter name itself`);
  }
});

test("NFSR-STO-009: utils/serial.js is only a re-export of the allocator", () => {
  assert.ok(!/from "\.\.\/models\//.test(text(path.join(ROOT, "utils/serial.js"))));
  for (const name of Object.keys(shim)) assert.equal(shim[name], allocator[name], `${name} must be the allocator's own function`);
  for (const name of ["allocateSerials", "reserveSerials", "raiseSequence", "claimBlock", "ensureCounter", "ensureSerialCounters", "peekNextSerial", "takenAmong"]) {
    assert.equal(typeof allocator[name], "function", name);
  }
});

// ── NFSR-STO-009: rollover past 9999 + concurrent calls ─────────────────────
const fakeCounter = (start = 0) => {
  let seq = start;
  return { claimBlock: async (n) => { await new Promise((r) => setImmediate(r)); seq += n; return seq; }, get seq() { return seq; } };
};
test("NFSR-STO-009: sequence rolls over past 9999 without truncation (MC-9999 -> MC-10000)", async () => {
  const c = fakeCounter(9998);
  const out = await allocateSerialSequence({ prefix: "MC", count: 3, claimBlock: c.claimBlock, findTaken: async () => [] });
  assert.deepEqual(out, ["MC-9999", "MC-10000", "MC-10001"]);
  assert.deepEqual(parseSerial("MC-10000"), { prefix: "MC", seq: 10000, serial: "MC-10000" });
  assert.equal(parseSerial("MC-010000"), null, "an extra leading zero is not canonical");
  assert.equal(formatSerial("MC", 100000), "MC-100000");
});

test("NFSR-STO-009: 100 concurrent allocations get 100 distinct, consecutive serials; taken numbers are skipped", async () => {
  const c = fakeCounter(0);
  const taken = new Set(["MC-0010", "MC-0050"]); // imported earlier: must never be issued again
  const results = await Promise.all(Array.from({ length: 100 }, () => allocateSerialSequence({ prefix: "MC", count: 1, claimBlock: c.claimBlock, findTaken: async (l) => l.filter((s) => taken.has(s)) })));
  const flat = results.flat();
  assert.equal(new Set(flat).size, 100);
  assert.ok(!flat.includes("MC-0010") && !flat.includes("MC-0050"));
  const seqs = flat.map((s) => parseSerial(s).seq).sort((a, b) => a - b);
  // consecutive apart from exactly the two taken numbers
  const gaps = seqs.slice(1).map((n, i) => n - seqs[i] - 1).reduce((a, b) => a + b, 0);
  assert.equal(gaps, 2);
});

// ── NFSR-STO-007: sequence writes require the record's transaction ──────────
test("NFSR-STO-007: allocation, raising a sequence and claiming a block are refused without a session", async () => {
  await assert.rejects(allocator.allocateSerials("Macsa ID", 1), { code: "SERIAL_TRANSACTION_REQUIRED" });
  await assert.rejects(allocator.raiseSequence("MC", 5), { code: "SERIAL_TRANSACTION_REQUIRED" });
  await assert.rejects(allocator.claimBlock("MC", 3), { code: "SERIAL_TRANSACTION_REQUIRED" });
});

test("NFSR-STO-007: an unknown machine is rejected before anything is claimed", async () => {
  await assert.rejects(allocator.allocateSerials("No Such Machine", 1, { allowStandalone: true }), { code: "SERIAL_MACHINE_UNKNOWN" });
});

// ── NFSR-STO-010: prefixes come from master data (the live catalogue) ───────
test("NFSR-STO-010: a category added to the catalogue (master data) gets a working prefix with no code change", () => {
  try {
    loadCatalog([{ id: "cat1", name: "Brand New Printer", prefix: "BNP", aliases: ["BNP Printer"], isActive: true }]);
    assert.equal(prefixForMachine("Brand New Printer"), "BNP");
    assert.equal(prefixForMachine("bnp printer"), "BNP");
    assert.deepEqual(allPrefixes(), ["BNP"]);
    assert.equal(formatSerial("BNP", 1), "BNP-0001");
  } finally { seedCatalog(); }
  assert.equal(prefixForMachine("Brand New Printer"), null, "catalogue restored");
});

test("NFSR-STO-010: no code outside config/machineTypes.js (seed) and the catalogue hard-codes a machine-to-prefix map", () => {
  const seedNames = ["Macsa ID", "Savema", "Sojet", "BestCode", "Hitachi", "EIDOS", "Markem-Imaje"];
  const allowed = new Set(["config/machineTypes.js"]);
  for (const f of sources().map(rel).filter((x) => !allowed.has(x) && !x.startsWith("scripts/seed") && !x.startsWith("scripts/verify") && !x.startsWith("scripts/migrate") && x !== "seed.js")) {
    const t = text(path.join(ROOT, f));
    const hits = seedNames.filter((n) => new RegExp(`["'\`]${n}["'\`]\\s*:\\s*["'\`][A-Z]{2,4}["'\`]`).test(t));
    assert.equal(hits.length, 0, `${f} maps ${hits} to a prefix in code`);
  }
});

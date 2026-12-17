// One command for the whole Store regression + acceptance pass (CP014).

//   $env:MONGO_TEST_URI="mongodb://127.0.0.1:27018/x_test?replicaSet=zutradTest&directConnection=true"

//   node scripts/run-store-regression.mjs

// Runs the unit tests, then every Store integration file one after another (each uses its own _test

// database and port), and prints the tick/cross COUNT per file. The scripts' own "N passed" line hides

// failures, so this counts the marks itself. Exits 1 if any cross or any non-zero exit is found.

// Baseline recorded before the NFSR work: store-fsr + store-audit + store-audit2 = 61 pass / 11 fail

// (KNOWN_ISSUES #7). That baseline was measured WITH the harness database bug (KNOWN_ISSUES #8), so

// compare the failing test NAMES this prints with KNOWN_ISSUES #7, not just the totals.

import { spawnSync } from "node:child_process";

import fs from "node:fs";



fs.mkdirSync("store-regression-logs", { recursive: true });

const saveLog = (name, r) => fs.writeFileSync(`store-regression-logs/${name}.log`, `exit=${r.status} signal=${r.signal} error=${r.error?.message ?? ""}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);

const tail = (r, n = 8) => {
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/).filter((l) => l.trim());
  const first = lines.find((l) => /(^|\s)\w*Error\b/.test(l)); // the real message is usually the FIRST error line, long driver dumps bury it
  return [...(first ? ["FIRST ERROR: " + first] : []), ...lines.slice(-n)].map((l) => "       | " + l.slice(0, 200)).join("\n");
};



// self-check: can a child Node process be started and can its output be read at all?

const probe = spawnSync(process.execPath, ["-e", "console.log('probe-ok')"], { encoding: "utf8" });

if (!/probe-ok/.test(probe.stdout ?? "")) { console.error("Cannot start a child Node process:", probe.error?.message ?? probe.stderr); process.exit(2); }



if (!process.env.MONGO_TEST_URI || !/replicaSet=/.test(process.env.MONGO_TEST_URI)) {

  console.error("Set MONGO_TEST_URI to a replica-set URI first (see the header of this file)."); process.exit(2);

}

// The integration tests need the local replica set (port 27018). It does not survive a reboot or a closed
// terminal, so start it (or confirm it is already running) before anything else.
const mongo = spawnSync(process.execPath, ["scripts/ensure-mongo.mjs"], { encoding: "utf8", timeout: 180000 });
console.log(((mongo.stdout || "").trim().split(/\r?\n/).slice(-2).join("\n")) || "(ensure-mongo printed nothing)");
if (mongo.status !== 0) { console.error("MongoDB could not be started:\n" + tail(mongo)); process.exit(2); }

const files = ["store-fsr", "store-audit", "store-audit2", "nfsr-sto-serial", "nfsr-sto-constraints", "nfsr-sto-feedback", "nfsr-sto-reconciliation",

  "supply-fsr", "supply-additional", "supply-lines", "supply-machine"]; // supply-* also run through runAtomic/runStockAtomic, which CP011 touched

const summary = [];

let bad = false;



const unit = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "tests/store-requirements.unit.test.js", "tests/store-fsr-update.unit.test.js", "tests/serial.test.js",

  "tests/nfsr-sto-serial.test.js", "tests/stock-reconciliation.unit.test.js", "tests/db-constraints.unit.test.js", "tests/stock-outcome.unit.test.js", "tests/keyed-queue.unit.test.js", "tests/fresh-coalescer.unit.test.js"], { encoding: "utf8" });

saveLog("unit-tests", unit);

// Node prints "# pass N" (tap) or "ℹ pass N" (spec, the default since Node 23): read either.

const num = (word) => Number((unit.stdout.match(new RegExp(`^(?:#|ℹ) ${word} (\\d+)`, "m")) || [])[1] ?? NaN);

summary.push({ file: "unit tests", pass: num("pass"), fail: num("fail"), exit: unit.status, failed: [...unit.stdout.matchAll(/^(?:not ok \d+ - |\s*✖ )(.*)$/gm)].map((m) => m[1].trim()), diag: unit.status ? tail(unit) : "" });



for (const f of files) {

  const r = spawnSync(process.execPath, [`tests/${f}.integration.mjs`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });

  const out = `${r.stdout}\n${r.stderr}`;

  saveLog(f, r);

  const failed = out.split(/\r?\n/).filter((l) => /^\s*✗/.test(l)).map((l) => l.trim());

  summary.push({ file: f, pass: (out.match(/^\s*✓/gm) || []).length, fail: failed.length, exit: r.status, failed, diag: r.status && !failed.length ? tail(r) : "" });

}

for (const s of summary) {

  const flag = s.fail || s.exit ? "FAIL" : "ok  ";

  if (s.fail || s.exit) bad = true;

  console.log(`${flag} ${s.file.padEnd(26)} pass ${String(s.pass).padStart(3)}  fail ${String(s.fail).padStart(3)}  exit ${s.exit}`);

  for (const n of s.failed) console.log(`       ${n}`);

  if (s.diag) console.log(s.diag); // exit code non-zero but no failing test mark: the file crashed, show why

}

const total = summary.reduce((a, s) => ({ pass: a.pass + (s.pass || 0), fail: a.fail + (s.fail || 0) }), { pass: 0, fail: 0 });

console.log("\nFull output of every file: store-regression-logs/<name>.log");

console.log(`\nTOTAL pass ${total.pass}  fail ${total.fail}`);

fs.writeFileSync(`store-regression-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ when: new Date().toISOString(), node: process.version, summary }, null, 2));

process.exit(bad ? 1 : 0);


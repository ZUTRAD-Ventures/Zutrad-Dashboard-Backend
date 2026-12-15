// scripts/setup-local-db.mjs   ->   npm run setup:db
// One-time setup for a local demo database. Starts MongoDB, prepares the database,
// asks YOU to choose your own emails and password, and loads the demo data. Safe: it refuses to touch
// a database that already contains real data.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import mongoose from "mongoose";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const URI = "mongodb://127.0.0.1:27018/zutrad_seed_test?replicaSet=zutradTest&directConnection=true";
const DB = "zutrad_seed_test";
const node = process.execPath;
const die = (m) => { console.error(`\n[setup-db] ${m}\n`); process.exit(1); };

const ask = (q, hidden = false) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (hidden && rl.stdoutMuted) rl.output.write(/[\r\n]/.test(s) ? s : "*");
      else rl.output.write(s);
    };
    rl.question(q, (a) => { rl.close(); console.log(""); resolve(a); });
    rl.stdoutMuted = hidden;
  });

// 1. Make sure MongoDB + replica set are running.
let r = spawnSync(node, [path.join(root, "scripts", "ensure-mongo.mjs")], { stdio: "inherit", cwd: root });
if (r.status !== 0) die("Could not start MongoDB (see message above).");

// 2. Look at the database.
const client = new mongoose.mongo.MongoClient(URI, { serverSelectionTimeoutMS: 6000 });
let state = "empty"; // empty | shell | marked
try {
  await client.connect();
  const db = client.db(DB);
  const cols = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  if (cols.length) {
    const marked = cols.includes("_demo_seed") && (await db.collection("_demo_seed").countDocuments()) > 0;
    let real = 0;
    for (const c of ["users", "clients", "reports", "schedules", "supplies", "storeitems"]) {
      if (cols.includes(c)) real += await db.collection(c).countDocuments();
    }
    if (marked) state = "marked";
    else if (real === 0) state = "shell";
    else die(`This database already holds ${real} real records and is not a demo. Nothing was changed.`);
  }
} finally { await client.close(); }

// 3. Confirm before wiping anything.
let seedArgs = ["scripts/seed-zutrad-demo.mjs"];
if (state === "marked") {
  console.log("A demo database already exists. Continuing will ERASE it and create a fresh one.");
  if ((await ask("Type YES to continue: ")).trim() !== "YES") die("Cancelled. Nothing was changed.");
  seedArgs.push("--reset-demo");
} else if (state === "shell") {
  console.log("Found an empty leftover database (created by starting the backend first). It will be replaced.");
  const c2 = new mongoose.mongo.MongoClient(URI, { serverSelectionTimeoutMS: 6000 });
  try { await c2.connect(); await c2.db(DB).dropDatabase(); } finally { await c2.close(); }
}

// 4. Choose your own login emails (one per demo role).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const roles = [
  ["superadmin", "Super Admin"],
  ["administrator", "Administrator"],
  ["engineer", "Engineer"],
  ["management", "Management"],
];
console.log("Choose the login email for each demo account (each must be different).");
console.log("Tip: with Gmail you can use name+admin@gmail.com, name+engineer@gmail.com, etc.\n");
const emails = {};
for (const [key, label] of roles) {
  for (;;) {
    const e = (await ask(`${label} email: `)).trim().toLowerCase();
    if (!EMAIL_RE.test(e)) { console.log("That does not look like an email address. Try again."); continue; }
    if (Object.values(emails).includes(e)) { console.log("Already used for another account. Use a different one."); continue; }
    emails[key] = e;
    break;
  }
}

// 5. Choose one shared password for all four accounts.
let password;
for (;;) {
  password = await ask("Choose ONE password for all four accounts (8+ characters): ", true);
  const bytes = Buffer.byteLength(password, "utf8");
  if (password.length < 8 || bytes > 72 || password.trim() !== password) {
    console.log("Needs 8+ characters, max 72 bytes, and no spaces at the start or end. Try again.");
    continue;
  }
  if ((await ask("Type it again to confirm: ", true)) !== password) { console.log("They did not match. Try again."); continue; }
  break;
}

// 6. Seed.
r = spawnSync(node, seedArgs, {
  stdio: "inherit", cwd: root,
  env: { ...process.env, ZUTRAD_SEED_PASSWORD: password, ZUTRAD_DEMO_EMAILS_JSON: JSON.stringify(emails), NODE_ENV: "development" },
});
if (r.status !== 0) die("The demo seed failed (see message above).");

// 7. Show who can log in.
try {
  const rep = JSON.parse(fs.readFileSync(path.join(root, "zutrad_seed_report.json"), "utf8"));
  console.log("\nDone. Log in with any of these emails and the password you just chose:");
  for (const a of rep.accounts ?? []) console.log(`  ${a.role.padEnd(14)} ${a.email}`);
} catch { console.log("\nDone."); }
console.log("\nFrom now on just run:  npm run dev\n");

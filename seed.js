// Creates the starter accounts (one per role) with ONE shared password. Nothing personal is stored in this file,
// so it is safe to publish: everyone who clones the project runs it with their own emails.
//
//   node seed.js                       asks for the emails and the password (typing is hidden for the password)
//   node seed.js --reset-passwords     also sets the shared password on accounts that already exist
//   node seed.js --yes                 skips the "are you sure?" question
//
// Or skip the questions by setting environment variables (e.g. in your local .env, which is never committed):
//   SEED_EMAIL_SUPERADMIN, SEED_EMAIL_ADMINISTRATOR, SEED_EMAIL_ENGINEER, SEED_EMAIL_MANAGEMENT   (leave one out to skip that role)
//   SEED_PASSWORD   SEED_YES=1
// The database is the one in MONGODB_URI (.env). Existing accounts are never changed unless you pass --reset-passwords.
import mongoose from "mongoose";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import User from "./models/User.js";
import { SEED_ROLES, planAccounts, normalizeEmail, MIN_PASSWORD_LENGTH } from "./utils/seedAccounts.js";

dotenv.config();
const args = new Set(process.argv.slice(2));
if (args.has("--help") || args.has("-h")) {
  console.log(`Usage: node seed.js [--yes] [--reset-passwords]\nSee the comments at the top of seed.js for the SEED_* environment variables.`);
  process.exit(0);
}
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

// Minimal prompt that works in PowerShell/cmd/bash; hidden = do not echo what is typed.
const ask = (question, { hidden = false } = {}) => new Promise((resolve) => {
  const { stdin, stdout } = process;
  stdout.write(question);
  stdin.setRawMode(true); stdin.resume(); stdin.setEncoding("utf8");
  let buf = "";
  const onData = (chunk) => {
    for (const ch of chunk) {
      if (ch === "\r" || ch === "\n" || ch === "\u0004") { stdin.setRawMode(false); stdin.pause(); stdin.removeListener("data", onData); stdout.write("\n"); return resolve(buf); }
      if (ch === "\u0003") { stdout.write("\n"); process.exit(130); }                // Ctrl+C
      if (ch === "\u007f" || ch === "\b") { if (buf.length) { buf = buf.slice(0, -1); if (!hidden) stdout.write("\b \b"); } continue; }
      buf += ch; if (!hidden) stdout.write(ch);
    }
  };
  stdin.on("data", onData);
});

const stop = (msg, code = 1) => { console.error(`\n${msg}`); process.exit(code); };

// 1) collect the inputs: environment first, questions for whatever is missing
const emails = {};
for (const spec of SEED_ROLES) {
  const fromEnv = process.env[spec.envVar];
  if (fromEnv !== undefined) emails[spec.role] = fromEnv;
  else if (interactive) emails[spec.role] = await ask(`${spec.label} email (Enter to skip): `);
}
let password = process.env.SEED_PASSWORD;
if (password === undefined) {
  if (!interactive) stop("No terminal to ask in. Set SEED_PASSWORD (and the SEED_EMAIL_* variables) or run this in a terminal.");
  password = await ask(`Shared password for all accounts (min ${MIN_PASSWORD_LENGTH} characters): `, { hidden: true });
  if (password !== (await ask("Type the password again: ", { hidden: true }))) stop("The two passwords do not match. Nothing was changed.");
}

// 2) validate before touching the database
const { accounts, errors } = planAccounts(emails, password);
if (errors.length) stop(["Nothing was changed:", ...errors.map((e) => ` - ${e}`)].join("\n"));

// 3) connect, show where, confirm
const uri = process.env.MONGODB_URI || process.env.MONGO_URI || "mongodb://127.0.0.1:27017/zutrad";
try { await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 }); }
catch (e) { stop(`Could not connect to MongoDB (${e.message}). Is it running, and is MONGODB_URI in .env correct?`); }
console.log(`\nDatabase: ${mongoose.connection.name}  (${mongoose.connection.host}:${mongoose.connection.port})`);
console.log(accounts.map((a) => `  ${a.role.padEnd(14)} ${a.email}`).join("\n"));
if (!args.has("--yes") && process.env.SEED_YES !== "1") {
  if (!interactive) stop("Not confirmed. Add --yes (or SEED_YES=1) to run without a terminal.");
  const answer = (await ask("\nCreate these accounts in this database? (y/N): ")).trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") { await mongoose.disconnect(); stop("Cancelled. Nothing was changed.", 0); }
}

// 4) create (or, with --reset-passwords, update the password of) each account
const resetExisting = args.has("--reset-passwords");
const passwordHash = await bcrypt.hash(password, 12);
const results = [];
for (const a of accounts) {
  const existing = await User.findOne({ email: normalizeEmail(a.email) });
  if (existing) {
    if (resetExisting) { existing.passwordHash = passwordHash; await existing.save(); results.push([a.email, `already existed (${existing.role}) - password reset`]); }
    else results.push([a.email, `already exists (${existing.role}) - left unchanged`]);
    continue;
  }
  await User.create({ firstName: a.firstName, surname: a.surname, email: a.email, passwordHash, role: a.role, permissions: a.permissions, isApproved: true, isActive: true, isFirstLogin: false });
  results.push([a.email, `created as ${a.role}`]);
}
console.log("\nResult:");
for (const [email, what] of results) console.log(`  ${email}: ${what}`);
console.log("\nDone. Change the names in your profile after you log in.");
await mongoose.disconnect();

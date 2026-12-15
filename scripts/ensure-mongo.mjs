// scripts/ensure-mongo.mjs
// Runs automatically before `npm run dev` (via the "predev" script).
// Makes sure the local MongoDB replica set the backend's .env points at
// (zutradTest on 127.0.0.1:27018) is running, so 03-Start-Backend.cmd is no longer needed.

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PORT = 27018;
const REPL_SET = "zutradTest";

// Your existing data lives in a folder called "local-demo-db" (the setup scripts use it).
// Set ZUTRAD_MONGO_DBPATH to force a specific folder; otherwise it is searched for
// in this project's parent folders (and their direct sub-folders).
const findDataDir = () => {
  if (process.env.ZUTRAD_MONGO_DBPATH) return process.env.ZUTRAD_MONGO_DBPATH;
  let dir = root;
  for (let i = 0; i < 5; i++) {
    dir = path.dirname(dir);
    const direct = path.join(dir, "local-demo-db");
    if (fs.existsSync(direct)) return direct;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === "node_modules") continue;
        const nested = path.join(dir, e.name, "local-demo-db");
        if (fs.existsSync(nested)) return nested;
      }
    } catch {}
  }
  return null;
};

const LOG_PATH = path.join(root, "mongod-zutrad.log");

const portOpen = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  });

const findMongod = () => {
  if (process.env.MONGOD_PATH && fs.existsSync(process.env.MONGOD_PATH)) return process.env.MONGOD_PATH;
  const finder = process.platform === "win32" ? "where" : "which";
  const r = spawnSync(finder, ["mongod"], { encoding: "utf8" });
  if (r.status === 0) return r.stdout.split(/\r?\n/)[0].trim();
  if (process.platform === "win32") {
    const base = "C:\\Program Files\\MongoDB\\Server";
    if (fs.existsSync(base)) {
      const versions = fs.readdirSync(base).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const v of versions) {
        const p = path.join(base, v, "bin", "mongod.exe");
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
};

const waitForPort = async (port, seconds) => {
  for (let i = 0; i < seconds; i++) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
};

const fail = (msg) => { console.error(`\n[ensure-mongo] ${msg}\n`); process.exit(1); };

if (!(await portOpen(PORT))) {
  console.log(`[ensure-mongo] Nothing on port ${PORT}, starting MongoDB...`);

  const mongod = findMongod();
  if (!mongod) fail("mongod not found. Install MongoDB or set MONGOD_PATH to the full path of mongod.exe.");

  // Safety: never silently create a brand-new empty database.
  let DB_PATH = findDataDir();
  if (DB_PATH && !fs.existsSync(DB_PATH)) fail(`ZUTRAD_MONGO_DBPATH does not exist: ${DB_PATH}`);
  if (!DB_PATH) {
    // No old data folder anywhere: start a fresh local database inside the backend folder.
    DB_PATH = path.join(root, ".mongo-data");
    fs.mkdirSync(DB_PATH, { recursive: true });
    console.log(`[ensure-mongo] No existing local-demo-db found. Created a NEW empty database folder: ${DB_PATH}`);
    console.log("[ensure-mongo] One-time step: load the demo data (see the instructions that came with this update).");
  } else {
    console.log(`[ensure-mongo] Using data folder: ${DB_PATH}`);
  }

  const log = fs.openSync(LOG_PATH, "a");
  const child = spawn(
    mongod,
    ["--dbpath", DB_PATH, "--port", String(PORT), "--replSet", REPL_SET, "--bind_ip", "localhost"],
    { detached: true, stdio: ["ignore", log, log], windowsHide: true }
  );
  child.unref(); // keeps running after nodemon / VS Code terminal closes

  if (!(await waitForPort(PORT, 30))) fail(`MongoDB did not start. Check ${LOG_PATH}`);
  console.log("[ensure-mongo] MongoDB is up.");
} else {
  console.log(`[ensure-mongo] MongoDB already running on port ${PORT}.`);
}

// Idempotent: safe to run every time (handles AlreadyInitialized).
const init = spawnSync(process.execPath, [path.join(root, "scripts", "init-zutrad-test-replica.cjs")], { stdio: "inherit", cwd: root });
if (init.status !== 0) fail("Replica set initialisation failed (see message above).");

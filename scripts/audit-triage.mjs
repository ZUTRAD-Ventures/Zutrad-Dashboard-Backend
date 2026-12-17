// npm audit triage (CP018). Reads `npm audit --json` and says what to do about each finding WITHOUT changing anything.
//   node scripts/audit-triage.mjs                  runs `npm audit --json` (needs the network) and `npm audit --omit=dev --json`
//   node scripts/audit-triage.mjs --file all.json [--prod-file prod.json]     reads saved audit output instead
// Writes audit-triage.md next to package.json. Never runs `npm audit fix`: a blind `--force` can jump major versions.
// Reading guide: a finding matters most when it is (1) in a PRODUCTION dependency (not dev-only), (2) a DIRECT
// dependency we can upgrade ourselves, and (3) severity high/critical. Whether it is reachable by our code still
// needs a human look (the "via" column says what the advisory is about).
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : null; };
const runAudit = (omitDev) => {
  const r = spawnSync("npm", ["audit", ...(omitDev ? ["--omit=dev"] : []), "--json"], { encoding: "utf8", shell: process.platform === "win32", maxBuffer: 64 * 1024 * 1024 });
  try { return JSON.parse(r.stdout); } catch { throw new Error(`npm audit gave no JSON (network down?): ${(r.stderr || r.stdout || "").slice(0, 300)}`); }
};
const all = arg("--file") ? JSON.parse(fs.readFileSync(arg("--file"), "utf8")) : runAudit(false);
const prod = arg("--prod-file") ? JSON.parse(fs.readFileSync(arg("--prod-file"), "utf8")) : arg("--file") ? null : runAudit(true);
const prodNames = prod ? new Set(Object.keys(prod.vulnerabilities ?? {})) : null;

const RANK = { critical: 4, high: 3, moderate: 2, low: 1, info: 0 };
const advisoryText = (v) => [...new Set((v.via ?? []).map((x) => (typeof x === "string" ? `via ${x}` : `${x.title ?? x.name} (${x.url ?? ""})`)))].join("; ").slice(0, 160);
const fixText = (f) => f === true ? "SAFE: `npm audit fix` (in-range update)" : !f ? "NO FIX available upstream (replace the package, or accept the risk)"
  : f.isSemVerMajor ? `BREAKING: needs ${f.name}@${f.version} (major change: read its changelog, run the tests)` : `SAFE-ISH: update to ${f.name}@${f.version} (semver-compatible)`;

const rows = Object.values(all.vulnerabilities ?? {}).map((v) => ({
  name: v.name, severity: v.severity, direct: !!v.isDirect, prod: prodNames ? prodNames.has(v.name) : null, range: v.range, fix: fixText(v.fixAvailable), via: advisoryText(v),
})).sort((a, b) => (b.prod === true) - (a.prod === true) || RANK[b.severity] - RANK[a.severity] || Number(b.direct) - Number(a.direct) || a.name.localeCompare(b.name));

const meta = all.metadata?.vulnerabilities ?? {};
const lines = [`# npm audit triage`, ``, `Counts (all dependencies): ${Object.entries(meta).map(([k, v]) => `${k} ${v}`).join(", ") || "none reported"}`,
  prodNames ? `Production-only findings: ${prodNames.size}` : `Production/dev split: unknown (no --prod-file)`, ``,
  `| package | severity | in production? | direct? | fix | about |`, `|---|---|---|---|---|---|`,
  ...rows.map((r) => `| ${r.name} | ${r.severity} | ${r.prod === null ? "?" : r.prod ? "YES" : "dev only"} | ${r.direct ? "yes" : "transitive"} | ${r.fix} | ${r.via} |`), ``,
  `## Suggested order`, `1. Production + high/critical + SAFE fix: run \`npm audit fix\`, then \`node scripts/run-store-regression.mjs\`.`,
  `2. Production + BREAKING fix: upgrade that one package on its own, read the changelog, re-run the regression runner and the NFSR tests.`,
  `3. Dev-only findings: lowest priority (they never run in production); fix when convenient.`,
  `4. NO FIX available: decide per package (replace, or document why the advisory is not reachable).`, `5. Do NOT run \`npm audit fix --force\` unreviewed.`];
fs.writeFileSync("audit-triage.md", lines.join("\n") + "\n");
console.log(lines.join("\n"));

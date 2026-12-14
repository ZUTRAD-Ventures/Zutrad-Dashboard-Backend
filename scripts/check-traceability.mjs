// Mechanical traceability check for the Store requirements (STO - FSR).
//
//   node scripts/check-traceability.mjs                       # check
//   node scripts/check-traceability.mjs --frontend ../frontend # also verify frontend files + tests exist
//   node scripts/check-traceability.mjs --write-doc            # regenerate the matrix in docs/FSR-STO-update-traceability.md
//
// Fails (exit 1) when
//   * a requirement in the CSV baseline has no registry entry (or the registry has an unknown id);
//   * a file named in the registry does not exist;
//   * a requirement marked complete has no automated test whose title carries its id, e.g.
//       test("[FSR-STO-007] transfer ...")  or  ok(cond, "[FSR-STO-041] ...").
// It does NOT run the tests; it proves every requirement is wired to at least one, so a
// requirement cannot be "done" without evidence. Run the suites for the pass/fail result.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv } from "../utils/csvParse.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const frontend = opt("--frontend") ? path.resolve(opt("--frontend")) : null;

const registry = JSON.parse(fs.readFileSync(path.join(root, "docs/traceability/sto.registry.json"), "utf8"));
const grid = parseCsv(fs.readFileSync(path.join(root, registry.baseline)));
const baseline = new Map(grid.filter((r) => /^FSR-STO-\d{3}$/.test(r[0])).map((r) => [r[0], { title: r[1], priority: r[2] }]));

const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "legacy-reference" || e.name === "helpers") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(mjs|js|jsx)$/.test(e.name)) out.push(p);
  }
  return out;
};
const testFiles = [...walk(path.join(root, "tests")), ...(frontend ? walk(path.join(frontend, "frontend-smoke")) : [])];
const tests = new Map(); // id -> Set(file)
for (const file of testFiles) {
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const isTestCall = /(^|[^.\w])(test|it)\(\s*["'`]/.test(line);   // test("title", ...) but not re.test(...)
    const isOk = /(^|[^.\w])ok\(/.test(line);
    if (!isTestCall && !isOk) continue;
    // test("title", ...) -> the first string; ok(condition, "message") -> the LAST string on the line.
    const literals = [...line.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]);
    const title = (isTestCall ? literals[0] : literals[literals.length - 1]) ?? "";
    const head = title.split(/\s[-–]\s|:\s/)[0] + " " + title;
    for (const m of head.matchAll(/FSR-STO-(\d{3})((?:\s*\/\s*\d{3})*)/g)) {
      for (const n of [m[1], ...[...m[2].matchAll(/\d{3}/g)].map((x) => x[0])]) {
        const id = `FSR-STO-${n}`;
        if (!tests.has(id)) tests.set(id, new Set());
        tests.get(id).add(path.relative(frontend && file.startsWith(frontend) ? frontend : root, file));
      }
    }
  }
}

const problems = [];
for (const id of baseline.keys()) if (!registry.requirements[id]) problems.push(`${id}: in the CSV baseline but missing from the registry`);
for (const id of Object.keys(registry.requirements)) if (!baseline.has(id)) problems.push(`${id}: in the registry but not in the CSV baseline`);
for (const [id, r] of Object.entries(registry.requirements)) {
  for (const f of r.impl) if (!fs.existsSync(path.join(root, f))) problems.push(`${id}: implementation file missing: ${f}`);
  if (frontend) for (const f of r.ui) if (!fs.existsSync(path.join(frontend, "src", f)) && !fs.existsSync(path.join(frontend, "src/src", f))) problems.push(`${id}: frontend file missing: ${f}`);
  if (r.status.startsWith("complete") && !(tests.get(id)?.size)) problems.push(`${id}: marked ${r.status} but no automated test carries its id`);
  for (const l of r.limitations) if (!registry.limitations[l]) problems.push(`${id}: unknown limitation ${l}`);
}

const rows = [...baseline.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, b]) => {
  const r = registry.requirements[id];
  return { id, title: b.title, priority: b.priority, status: r?.status ?? "MISSING", impl: r?.impl ?? [], ui: r?.ui ?? [], lim: r?.limitations ?? [], tests: [...(tests.get(id) ?? [])].sort(), note: r?.note ?? "" };
});

const md = () => {
  const code = (xs) => xs.map((x) => `\`${x}\``).join("<br>");
  const lines = ["| ID | Requirement | Status | Implementation | UI | Automated tests | Limits |", "|---|---|---|---|---|---|---|"];
  for (const r of rows) lines.push(`| ${r.id.replace("FSR-STO-", "")} | ${r.title}${r.note ? ` <br><sub>${r.note}</sub>` : ""} | ${r.status === "complete" ? "Complete" : "Complete, with limits"} | ${code(r.impl) || "—"} | ${code(r.ui) || "—"} | ${code(r.tests)} | ${r.lim.join(", ") || "—"} |`);
  return lines.join("\n");
};

if (flag("--write-doc")) {
  const docPath = path.join(root, "docs/FSR-STO-update-traceability.md");
  const text = fs.readFileSync(docPath, "utf8");
  const begin = "<!-- TRACE:BEGIN -->"; const end = "<!-- TRACE:END -->";
  if (!text.includes(begin) || !text.includes(end)) { console.error("Markers not found in the document."); process.exit(2); }
  fs.writeFileSync(docPath, text.slice(0, text.indexOf(begin) + begin.length) + "\n" + md() + "\n" + text.slice(text.indexOf(end)));
  console.log("matrix written to docs/FSR-STO-update-traceability.md");
}
const by = (s) => rows.filter((r) => r.status === s).length;
console.log(`${rows.length} requirements | complete: ${by("complete")} | complete with limits: ${by("complete-with-limitation")} | missing: ${by("MISSING")}`);
console.log(`tagged tests found for ${rows.filter((r) => r.tests.length).length}/${rows.length} requirements`);
if (problems.length) { console.error("\nTRACEABILITY PROBLEMS:\n - " + problems.join("\n - ")); process.exit(1); }
console.log("traceability check passed");

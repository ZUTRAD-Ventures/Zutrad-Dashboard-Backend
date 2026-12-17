// KNOWN_ISSUES #36: is the 90 s "promote" stall the operating system / security software, not the application?
// Mimics what the supply upload does to a 100 MB evidence file: write it, read it fully (content check + scan),
// then rename it into another folder on the same volume. No server, no database.
//   node scripts/benchmarks/rename-probe.mjs <folder> [iterations=8] [sizeMB=100] [delayMs=500]
// Stops that folder after 2 slow renames (> 5 s). Run it for a folder inside your project/Documents AND for a folder
// outside your user profile (e.g. C:\zutrad-probe): a difference points at security software watching a location.
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const base = path.resolve(process.argv[2] || "rename-probe-dir");
const iterations = Number(process.argv[3]) || 8;
const sizeMB = Number(process.argv[4]) || 100;
const delayMs = process.argv[5] === undefined ? 500 : Number(process.argv[5]);
const SLOW_MS = 5000;
const a = path.join(base, "staging"), b = path.join(base, "evidence");
await fs.mkdir(a, { recursive: true }); await fs.mkdir(b, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chunk = Buffer.alloc(1024 * 1024);
const results = []; let slow = 0;
for (let i = 1; i <= iterations && slow < 2; i++) {
  const src = path.join(a, `probe-${i}.pdf`), dst = path.join(b, `probe-${i}.pdf`);
  const t0 = Date.now();
  const h = await fs.open(src, "w");
  await h.write(Buffer.from("%PDF-1.4\n"));
  for (let k = 0; k < sizeMB; k++) await h.write(chunk);
  await h.close();
  const tWrite = Date.now() - t0;
  const hash = createHash("sha256"); for await (const c of createReadStream(src)) hash.update(c);   // like content check + scan
  const tRead = Date.now() - t0 - tWrite;
  await sleep(delayMs);
  const t1 = Date.now(); await fs.rename(src, dst); const renameMs = Date.now() - t1;
  const flag = renameMs > SLOW_MS ? "  <-- SLOW" : "";
  if (renameMs > SLOW_MS) slow++;
  results.push(renameMs);
  console.log(`#${i}: write ${tWrite} ms, read ${tRead} ms, RENAME ${renameMs} ms${flag}`);
  await fs.rm(dst, { force: true });
}
await fs.rm(base, { recursive: true, force: true });
console.log(`SUMMARY folder=${base} sizeMB=${sizeMB} runs=${results.length} slow=${slow} maxRenameMs=${Math.max(...results)}`);

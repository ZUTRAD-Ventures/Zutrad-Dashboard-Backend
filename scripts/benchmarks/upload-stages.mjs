// CP031: times each server-side stage of a 100 MB evidence upload, one by one, on THIS machine (no database, no HTTP).
// Run: node scripts/benchmarks/upload-stages.mjs      (writes and deletes one ~100 MB temp file)
// Where the file goes: $env:STAGES_DIR (e.g. the project's uploads folder, to include OneDrive/antivirus effects of that folder), else the OS temp folder.
// Stages: content check, SHA-256, malware-scan client vs a LINEAR instant INSTREAM sink, scan vs tests/helpers/fakeClamd.mjs, copy, rename.
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import net from "node:net"; import { createHash } from "node:crypto";
import { verifyFileContent } from "../../utils/fileVerification.js";
import { scanFile } from "../../utils/malwareScan.js";
const base = process.env.STAGES_DIR || os.tmpdir(); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, "zutrad-stages-")); const f = path.join(dir, "big.pdf");
const w0 = performance.now();
const fd = fs.openSync(f, "w"); fs.writeSync(fd, "%PDF-1.4\n"); const z = Buffer.alloc(1 << 20); for (let i = 0; i < 95; i++) fs.writeSync(fd, z); fs.writeSync(fd, "\n%%EOF\n"); fs.closeSync(fd);
const writeSec = ((performance.now() - w0) / 1000).toFixed(2);
const MB = (fs.statSync(f).size / 1048576).toFixed(0);
const t = async (name, fn) => { const s = performance.now(); let r; try { r = await fn(); } catch (e) { r = "ERROR " + e.message; } console.log(`${name.padEnd(46)} ${((performance.now() - s) / 1000).toFixed(2).padStart(7)} s  ${typeof r === "string" ? r : JSON.stringify(r)}`.slice(0, 150)); };
console.log(`Node ${process.version}, ${process.platform}, file ${MB} MB in ${dir}`);
console.log(`0. write the file to this folder                 ${writeSec.padStart(7)} s`);
await t("1. content check (verifyFileContent)", () => verifyFileContent(f, "proof.pdf"));
await t("2. SHA-256 of the whole file", async () => { const h = createHash("sha256"); for await (const c of fs.createReadStream(f)) h.update(c); return h.digest("hex").slice(0, 12); });
const sink = net.createServer((s) => { let st = "cmd", need = 0, buf = Buffer.alloc(0); s.on("error", () => {});
  s.on("data", (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; for (;;) {
    if (st === "cmd") { if (buf.length < 10) return; buf = buf.subarray(10); st = "len"; }
    else if (st === "len") { if (buf.length < 4) return; need = buf.readUInt32BE(0); buf = buf.subarray(4); if (!need) { s.end("stream: OK\0"); return; } st = "body"; }
    else { if (buf.length < need) return; buf = buf.subarray(need); st = "len"; } } }); });
await new Promise((r) => sink.listen(0, "127.0.0.1", r));
await t("3. scan client vs instant linear sink", () => scanFile(f, { host: "127.0.0.1", port: sink.address().port }));
sink.close();
try { const { startFakeClamd } = await import("../../tests/helpers/fakeClamd.mjs"); const clam = await startFakeClamd(); Object.assign(process.env, clam.env);
  const src = fs.readFileSync(new URL("../../tests/helpers/fakeClamd.mjs", import.meta.url), "utf8");
  console.log("   fakeClamd.mjs is the " + (/Linear-time INSTREAM parser/.test(src) ? "FIXED (linear)" : "OLD (quadratic, slow) version") + " one");
  await t("4. scan vs tests/helpers/fakeClamd.mjs", () => scanFile(f)); } catch (e) { console.log("4. fakeClamd not available:", e.message); }
await t("5. copy 100 MB (staging -> evidence)", () => fs.promises.copyFile(f, f + ".copy"));
await t("6. rename (same volume)", () => fs.promises.rename(f + ".copy", f + ".moved"));
fs.rmSync(dir, { recursive: true, force: true }); process.exit(0);

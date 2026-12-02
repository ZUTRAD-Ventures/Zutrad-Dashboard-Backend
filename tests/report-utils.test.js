import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { validateReportInput } from "../utils/reportInput.js";
import { verifyFileContent } from "../utils/fileVerification.js";
import { scanFile, ScannerUnavailableError } from "../utils/malwareScan.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rep-"));
const write = (name, buf) => { const p = path.join(tmp, name); fs.writeFileSync(p, buf); return p; };

// minimal zip writer (stored entries) for docx/xlsx fixtures
const zip = (names) => {
  const locals = [], centrals = []; let offset = 0;
  for (const n of names) {
    const nb = Buffer.from(n);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(nb.length, 26);
    locals.push(lh, nb);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nb); offset += 30 + nb.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(names.length, 8); e.writeUInt16LE(names.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, e]);
};

// ── FSR-REP-002 field rules ────────────────────────────────────────────
test("optional numbers may all be omitted and save as empty", () => {
  const { values, errors } = validateReportInput({ reportDetails: "x", clientId: "abc" });
  assert.deepEqual(errors, {});
  for (const k of ["lineNumber", "invoiceNumber", "poNumber", "waybillNumber"]) assert.equal(values[k], "");
});
test("values are trimmed; 100 chars ok, 101 rejected", () => {
  let r = validateReportInput({ reportDetails: " d ", clientId: "c", invoiceNumber: "  INV-1  ", poNumber: "p".repeat(100) });
  assert.equal(r.values.invoiceNumber, "INV-1"); assert.equal(r.values.reportDetails, "d");
  r = validateReportInput({ reportDetails: "d", clientId: "c", waybillNumber: "w".repeat(101) });
  assert.ok(r.errors.waybillNumber);
  r = validateReportInput({ reportDetails: "d", clientId: "c", poNumber: " ".repeat(300) + "x" });
  assert.equal(r.errors.poNumber, undefined); // trimmed length is 1
});
test("numeric line number accepted; objects/arrays rejected", () => {
  assert.equal(validateReportInput({ reportDetails: "d", clientId: "c", lineNumber: 7 }).values.lineNumber, "7");
  assert.ok(validateReportInput({ reportDetails: "d", clientId: "c", lineNumber: { $gt: "" } }).errors.lineNumber);
  assert.ok(validateReportInput({ reportDetails: "d", clientId: "c", invoiceNumber: ["a", "b"] }).errors.invoiceNumber);
});
test("missing/invalid required values are identified", () => {
  const { errors } = validateReportInput({ reportDetails: "   " });
  assert.ok(errors.reportDetails && errors.client);
  assert.ok(validateReportInput({ reportDetails: { a: 1 }, clientId: ["x"] }).errors.client);
});
test("partial mode only checks supplied keys", () => {
  const r = validateReportInput({ poNumber: "  P1 " }, { partial: true });
  assert.deepEqual(r.errors, {}); assert.deepEqual(r.values, { poNumber: "P1" });
});

// ── FSR-REP-003 content verification ───────────────────────────────────
test("accepts real PDF/PNG/JPEG/DOCX/XLSX", async () => {
  const cases = [
    ["a.pdf", Buffer.from("%PDF-1.7\nhello")],
    ["a.png", Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.alloc(20)])],
    ["a.JPG", Buffer.from([0xff,0xd8,0xff,0xe0,0,0,0])],
    ["a.jpeg", Buffer.from([0xff,0xd8,0xff,0xe1,0,0,0])],
    ["a.docx", zip(["[Content_Types].xml", "word/document.xml"])],
    ["a.xlsx", zip(["[Content_Types].xml", "xl/workbook.xml"])],
  ];
  for (const [name, buf] of cases) {
    const r = await verifyFileContent(write("f" + name, buf), name);
    assert.equal(r.ok, true, name);
  }
});
test("rejects disallowed formats, spoofed content, macros, empty", async () => {
  const exe = write("x.exe", Buffer.from("MZ....")); 
  assert.equal((await verifyFileContent(exe, "evil.exe")).ok, false);
  assert.equal((await verifyFileContent(write("s.pdf", Buffer.from("MZ....")), "report.pdf")).ok, false);          // exe renamed .pdf
  assert.equal((await verifyFileContent(write("m.png", Buffer.from("%PDF-1.4")), "m.png")).ok, false);               // type/extension mismatch
  assert.equal((await verifyFileContent(write("z.docx", zip(["a.txt"])), "z.docx")).ok, false);                      // random zip as docx
  assert.equal((await verifyFileContent(write("x2.docx", zip(["[Content_Types].xml","xl/workbook.xml"])), "x2.docx")).ok, false); // xlsx as docx
  assert.equal((await verifyFileContent(write("mac.docx", zip(["[Content_Types].xml","word/document.xml","word/vbaProject.bin"])), "mac.docx")).ok, false);
  assert.equal((await verifyFileContent(write("e.pdf", Buffer.alloc(0)), "e.pdf")).ok, false);
  assert.equal((await verifyFileContent(write("t.txt", Buffer.from("hi")), "t.txt")).ok, false);
});

// ── malware scanner client against a fake clamd ────────────────────────
const fakeClamd = (decide) => new Promise((resolve) => {
  const srv = net.createServer((sock) => {
    const chunks = []; let got = Buffer.alloc(0);
    sock.on("data", (d) => {
      got = Buffer.concat([got, d]);
      if (!got.subarray(0, 10).equals(Buffer.from("zINSTREAM\0"))) return;
      let pos = 10, payload = [];
      while (pos + 4 <= got.length) {
        const len = got.readUInt32BE(pos); pos += 4;
        if (len === 0) { sock.end(decide(Buffer.concat(payload)) + "\0"); return; }
        if (pos + len > got.length) return; payload.push(got.subarray(pos, pos + len)); pos += len;
      }
    });
  }).listen(0, "127.0.0.1", () => resolve(srv));
});
test("scanner: clean, infected, and error replies", async () => {
  const srv = await fakeClamd((p) => p.includes("EICAR") ? "stream: Eicar-Signature FOUND" : "stream: OK");
  const opts = { host: "127.0.0.1", port: srv.address().port, timeoutMs: 3000 };
  assert.deepEqual(await scanFile(write("ok.pdf", Buffer.alloc(300000, 65)), opts), { status: "clean" });
  assert.deepEqual(await scanFile(write("bad.pdf", Buffer.from("xx EICAR xx")), opts), { status: "infected", signature: "Eicar-Signature" });
  srv.close();
  const srv2 = await fakeClamd(() => "INSTREAM size limit exceeded. ERROR");
  await assert.rejects(scanFile(write("big.pdf", Buffer.from("a")), { ...opts, port: srv2.address().port }), ScannerUnavailableError);
  srv2.close();
});
test("scanner fails closed when unconfigured or unreachable", async () => {
  const f = write("u.pdf", Buffer.from("a"));
  await assert.rejects(scanFile(f, { host: "" }), ScannerUnavailableError);
  await assert.rejects(scanFile(f, { host: "127.0.0.1", port: 1, timeoutMs: 500 }), ScannerUnavailableError);
});

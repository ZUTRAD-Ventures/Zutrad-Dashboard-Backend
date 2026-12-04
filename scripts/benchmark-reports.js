// Report performance benchmark (NFSR-REP-005).
//
//   Target: 95% of Report list, search, filter and detail requests within 2 seconds
//   Load:   10,000 reports and 50,000 attachment metadata records,
//           50 users working at the same time with a mixed workload.
//
// Usage (run against a TEST database, never production):
//   npm run benchmark:reports -- --seed                     create the data set
//   npm run benchmark:reports -- --run --token=<JWT>        run the load (BENCH_TOKEN works too)
//   npm run benchmark:reports -- --cleanup                  remove everything --seed created
//
// Options for --run:  --base=http://localhost:5000  --users=50  --duration=60  --warmup=5
// Use the token of a Super Admin or Administrator so that every report is in scope.
//
// The run prints p50 / p95 / p99, the error rate and the environment, saves them to
// benchmark-results-<date>.json (keep that file as the record), and exits with code 1
// if p95 is above 2 seconds or any request failed.
import "dotenv/config";
import fs from "fs";
import os from "os";
import { performance } from "perf_hooks";
import mongoose from "mongoose";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, "").split("=");
  return [k, v ?? true];
}));

const REPORTS = 10000;
const ATTACHMENTS = 50000;
const MARK = "[benchmark]"; // every seeded report starts with this, so cleanup is exact
const P95_LIMIT_MS = 2000;

const seed = async () => {
  const { default: connectDB } = await import("../config/db.js");
  const { default: Report } = await import("../models/Report.js");
  const { default: Client } = await import("../models/Client.js");
  const { default: User } = await import("../models/User.js");
  await connectDB();

  const submitter = await User.findOne({ role: "superadmin" }).select("_id");
  if (!submitter) throw new Error("No Super Admin exists to own the seeded reports.");
  let client = await Client.findOne({ companyName: "Benchmark Client" });
  if (!client) client = await Client.create({ companyName: "Benchmark Client" });

  const statuses = ["pending", "approved", "rejected", "withdrawn"];
  const year = 365 * 24 * 60 * 60 * 1000;
  let attachmentsLeft = ATTACHMENTS;
  for (let start = 0; start < REPORTS; start += 1000) {
    const batch = [];
    for (let i = start; i < Math.min(start + 1000, REPORTS); i++) {
      const n = Math.min(Math.ceil(attachmentsLeft / (REPORTS - i)), 10); // ~5 per report, never over 10
      attachmentsLeft -= n;
      const attachments = Array.from({ length: n }, (_, k) => ({
        name: `file-${i}-${k}.pdf`, storedName: `bench-${i}-${k}.pdf`, mimetype: "application/pdf", size: 1024, scanStatus: "clean", scannedAt: new Date(),
      }));
      const status = statuses[i % statuses.length];
      const createdAt = new Date(Date.now() - Math.floor(Math.random() * year));
      batch.push({
        reportDetails: `${MARK} Service visit ${i} pump pressure check`,
        lineNumber: String(i % 40).padStart(3, "0"), invoiceNumber: i % 3 ? `INV-${100000 + i}` : "", poNumber: i % 5 ? `PO-${i}` : "", waybillNumber: i % 7 ? `WB-${i}` : "",
        client: client._id, user: submitter._id, status, createdAt,
        closedAt: status === "pending" ? null : createdAt, attachments, imagePaths: attachments.map((a) => a.storedName),
      });
    }
    await Report.insertMany(batch, { ordered: false });
    process.stdout.write(`\rSeeded ${Math.min(start + 1000, REPORTS)} / ${REPORTS}`);
  }
  console.log(`\nDone: ${REPORTS} reports, ${ATTACHMENTS - attachmentsLeft} attachment records.`);
  await mongoose.disconnect();
};

const cleanup = async () => {
  const { default: connectDB } = await import("../config/db.js");
  const { default: Report } = await import("../models/Report.js");
  const { default: Client } = await import("../models/Client.js");
  await connectDB();
  const removed = await Report.deleteMany({ reportDetails: new RegExp(`^\\${MARK[0]}benchmark\\]`) });
  await Client.deleteOne({ companyName: "Benchmark Client" });
  console.log(`Removed ${removed.deletedCount} seeded reports.`);
  await mongoose.disconnect();
};

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0);

const run = async () => {
  const base = String(args.base || "http://localhost:5000").replace(/\/$/, "");
  const token = args.token || process.env.BENCH_TOKEN;
  if (!token || token === true) throw new Error("Pass --token=<JWT> or set BENCH_TOKEN.");
  const users = Number(args.users) || 50;
  const duration = (Number(args.duration) || 60) * 1000;
  const warmup = (Number(args.warmup) || 5) * 1000;
  const headers = { Authorization: `Bearer ${token}` };
  const get = async (p) => { const res = await fetch(`${base}${p}`, { headers }); const body = await res.json().catch(() => null); return { res, body }; };

  // find some real report ids and search words from the seeded data
  const first = await get(`/reports?limit=200`);
  if (!first.res.ok || !Array.isArray(first.body) || !first.body.length) throw new Error(`Could not read reports (HTTP ${first.res.status}). Seed first, and use an Administrator or Super Admin token.`);
  const reportIds = first.body.map((r) => r._id);
  const words = ["pump", "INV-1", "PO-2", "WB-3", "Benchmark", "pressure"];
  const pick = (a) => a[Math.floor(Math.random() * a.length)];

  // the mixed workload: list pages, status filters, searches, details
  const workload = [
    ["list", () => `/reports?page=${1 + Math.floor(Math.random() * 20)}&limit=100`],
    ["filter", () => `/reports?status=${pick(["pending", "approved", "rejected", "withdrawn", "archived"])}&limit=100`],
    ["search", () => `/reports?q=${encodeURIComponent(pick(words))}&limit=100`],
    ["summary", () => `/reports/summary`],
    ["detail", () => `/reports/${pick(reportIds)}`],
  ];

  const samples = []; // { kind, ms, ok }
  const started = performance.now();
  const stopAt = started + warmup + duration;
  const worker = async () => {
    while (performance.now() < stopAt) {
      const [kind, path] = pick(workload);
      const t0 = performance.now();
      let ok = false;
      try { const { res } = await get(path()); ok = res.ok; } catch { ok = false; }
      const ms = performance.now() - t0;
      if (t0 - started >= warmup) samples.push({ kind, ms, ok });
    }
  };
  console.log(`Running ${users} users for ${duration / 1000}s (after ${warmup / 1000}s warm-up) against ${base} …`);
  await Promise.all(Array.from({ length: users }, worker));

  const summarize = (rows) => {
    const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
    return { requests: rows.length, errors: rows.filter((r) => !r.ok).length, p50: Math.round(percentile(ms, 50)), p95: Math.round(percentile(ms, 95)), p99: Math.round(percentile(ms, 99)), max: Math.round(ms[ms.length - 1] ?? 0) };
  };
  const overall = summarize(samples);
  const perKind = Object.fromEntries(workload.map(([k]) => [k, summarize(samples.filter((s) => s.kind === k))]));
  const result = {
    when: new Date().toISOString(),
    target: { p95Ms: P95_LIMIT_MS },
    load: { users, durationSeconds: duration / 1000, reports: REPORTS, attachmentRecords: ATTACHMENTS },
    environment: { node: process.version, os: `${os.type()} ${os.release()}`, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, memoryGB: Math.round(os.totalmem() / 1e9), client: "same machine unless --base points elsewhere", base },
    overall: { ...overall, errorRatePercent: overall.requests ? +((overall.errors / overall.requests) * 100).toFixed(2) : 0, requestsPerSecond: +(overall.requests / (duration / 1000)).toFixed(1) },
    perKind,
    passed: overall.p95 <= P95_LIMIT_MS && overall.errors === 0,
  };
  const file = `benchmark-results-${new Date().toISOString().slice(0, 10)}.json`;
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log(`\n${result.passed ? "PASS" : "FAIL"}: p95 ${overall.p95} ms (limit ${P95_LIMIT_MS} ms), ${overall.errors} error(s). Saved to ${file}`);
  process.exit(result.passed ? 0 : 1);
};

try {
  if (args.seed) await seed();
  else if (args.cleanup) await cleanup();
  else if (args.run) await run();
  else console.log("Use one of: --seed | --run --token=<JWT> | --cleanup   (see the comment at the top of this file)");
} catch (err) {
  console.error("Benchmark failed:", err.message);
  process.exit(2);
}

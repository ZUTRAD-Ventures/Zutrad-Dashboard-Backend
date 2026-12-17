// KNOWN_ISSUES #36 instrumentation: stageTimer names stages, stays silent when fast, logs when slow or forced.
import test from "node:test";
import assert from "node:assert/strict";
import { stageTimer } from "../services/supply/stageTimer.js";
test("stageTimer", async (t) => {
  const clock = () => { let n = 0; return { now: () => n, tick: (ms) => { n += ms; } }; };
  await t.test("silent when fast and not forced", () => {
    const c = clock(), lines = [], tm = stageTimer("POST /x", { now: c.now, log: (l) => lines.push(l), env: {} });
    c.tick(30); tm.mark("content-check"); c.tick(20); tm.mark("malware-scan");
    assert.equal(tm.done(), null); assert.deepEqual(lines, []);
  });
  await t.test("logs the slow stage by name when total exceeds the threshold", () => {
    const c = clock(), lines = [], tm = stageTimer("POST /supply", { now: c.now, log: (l) => lines.push(l), env: {} });
    c.tick(300); tm.mark("content-check"); c.tick(90000); tm.mark("malware-scan"); c.tick(40); tm.mark("promote"); c.tick(60); tm.mark("db-commit"); c.tick(5);
    const line = tm.done();
    assert.equal(lines.length, 1);
    assert.match(line, /^\[supply-stages\] POST \/supply total=90405ms content-check=300ms malware-scan=90000ms promote=40ms db-commit=60ms respond=5ms$/);
  });
  await t.test("SUPPLY_STAGE_LOG=1 always logs; done() reports once", () => {
    const c = clock(), lines = [], tm = stageTimer("x", { now: c.now, log: (l) => lines.push(l), env: { SUPPLY_STAGE_LOG: "1" } });
    c.tick(5); assert.ok(tm.done()); assert.equal(tm.done(), null); assert.equal(lines.length, 1);
  });
});

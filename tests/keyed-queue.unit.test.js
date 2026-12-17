// NFSR-STO-008 (throughput part): the per-key queue. Pure unit test, no database.
import test from "node:test";
import assert from "node:assert/strict";
import { acquireKeys, LOCK_TIMEOUT } from "../utils/keyedQueue.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("holders of the same key run one at a time, in arrival order", async () => {
  const order = []; let active = 0, maxActive = 0;
  await Promise.all(Array.from({ length: 50 }, (_, i) => (async () => {
    const release = await acquireKeys("serial:MC");
    active++; maxActive = Math.max(maxActive, active); order.push(i);
    await sleep(1); active--; release();
  })()));
  assert.equal(maxActive, 1);
  assert.deepEqual(order, Array.from({ length: 50 }, (_, i) => i));
});

test("different keys do not wait for each other", async () => {
  const r1 = await acquireKeys("serial:A");
  const r2 = await Promise.race([acquireKeys("serial:B"), sleep(200).then(() => null)]);
  assert.ok(r2, "key B must not wait for key A");
  r1(); r2();
});

test("a waiter that times out is refused and does not block the ones behind it", async () => {
  const first = await acquireKeys("k");
  const timedOut = acquireKeys("k", 30);
  const third = acquireKeys("k", 2000);
  await assert.rejects(timedOut, (e) => e.code === LOCK_TIMEOUT);
  first();
  const r3 = await third; r3();
});

test("release is safe to call twice, and several keys are taken without deadlock", async () => {
  const a = await acquireKeys(["x", "y"]); a(); a();
  const [r1, r2] = await Promise.all([acquireKeys(["y", "x"]), acquireKeys(["x", "y"])].map(async (p, i) => { const r = await p; await sleep(2); r(); return i; }));
  assert.equal(r1 + r2, 1);
});

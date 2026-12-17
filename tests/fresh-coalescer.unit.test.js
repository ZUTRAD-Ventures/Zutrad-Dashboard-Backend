// NFSR-STO-003: the shared-load helper. Pure unit test, no database.
import test from "node:test";
import assert from "node:assert/strict";
import { createFreshCoalescer } from "../utils/freshCoalescer.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("a burst of 20 simultaneous requests costs at most two loads", async () => {
  let loads = 0;
  const get = createFreshCoalescer(async () => { loads++; await sleep(30); return { n: loads }; });
  const results = await Promise.all(Array.from({ length: 20 }, () => get()));
  assert.ok(loads <= 2, `loads: ${loads}`);
  assert.equal(results.length, 20);
});

test("FRESHNESS: every request receives data at least as new as the moment it arrived", async () => {
  let db = 0; // stands for the committed state of the database
  let loads = 0;
  const get = createFreshCoalescer(async () => { loads++; const seen = db; await sleep(15); return seen; }); // reads at the start, returns later
  const bad = [];
  const worker = async (id) => {
    for (let i = 0; i < 40; i++) {
      db += 1;                         // a write commits...
      const arrivedAt = db;            // ...then this request is made
      const got = await get();
      if (got < arrivedAt) bad.push({ id, i, arrivedAt, got });
      await sleep(Math.random() * 6);
    }
  };
  await Promise.all(Array.from({ length: 12 }, (_, id) => worker(id)));
  assert.deepEqual(bad, [], "a request was answered with a load that began before the request");
  assert.ok(loads < 12 * 40, "loads must be shared (got " + loads + " for 480 requests)");
});

test("a failed load rejects only the requests waiting on it, and the next request starts a fresh load", async () => {
  let n = 0;
  const get = createFreshCoalescer(async () => { n++; await sleep(5); if (n === 1) throw new Error("boom"); return n; });
  await assert.rejects(get(), /boom/);
  assert.equal(await get(), 2);
});

test("sequential requests each get their own load (nothing is cached)", async () => {
  let n = 0;
  const get = createFreshCoalescer(async () => ++n);
  assert.equal(await get(), 1); assert.equal(await get(), 2); assert.equal(await get(), 3);
});

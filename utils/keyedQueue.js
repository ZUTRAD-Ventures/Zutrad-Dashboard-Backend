// NFSR-STO-008: first-come-first-served queue per key (in this Node process).
//
// Why: every serial save increments one counter document inside its own database
// transaction. 100 simultaneous saves for one prefix all write that document, so
// MongoDB aborts and retries most of them (write conflicts) until their time budget
// runs out. Queueing saves for the same prefix removes the collisions; each save is
// still one ordinary all-or-nothing transaction. This only improves throughput:
// uniqueness is still guaranteed by the counter and the unique indexes, and several
// server processes stay safe because a conflict there is simply retried.
export const LOCK_TIMEOUT = "LOCK_TIMEOUT";
const tails = new Map(); // key -> promise that settles when the last queued holder releases

const acquireOne = (key, waitMs) => {
  const prev = tails.get(key) ?? Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = prev.then(() => mine);
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      prev.then(release); // keep the chain moving: give our slot straight back when it comes
      reject(Object.assign(new Error("Timed out waiting in the queue."), { code: LOCK_TIMEOUT }));
    }, Math.max(0, waitMs));
    prev.then(() => {
      if (settled) return;
      settled = true; clearTimeout(timer); resolve(release);
    });
  });
};

// Resolves to a release() function. Several keys are taken in sorted order (no deadlock).
export const acquireKeys = async (keys, waitMs = 30000) => {
  const list = [...new Set([].concat(keys ?? []).filter(Boolean))].sort();
  const deadline = Date.now() + waitMs;
  const releases = [];
  try {
    for (const key of list) releases.push(await acquireOne(key, deadline - Date.now()));
  } catch (err) { releases.forEach((r) => r()); throw err; }
  let released = false;
  return () => { if (released) return; released = true; releases.reverse().forEach((r) => r()); };
};

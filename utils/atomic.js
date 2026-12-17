import mongoose from "mongoose";
import { maybeFail } from "./faultInjection.js";

// ── atomic save + time budget (NFSR-SCH-001, NFSR-SCH-004) ────────────────────
// Everything one transition writes (the task, its history and audit rows, its
// outbox messages) is committed together or not at all. On a replica set / Atlas
// this is a real MongoDB transaction. A standalone mongod cannot run
// transactions, so there the same steps run in order and every finished step is
// undone if a later one fails (production should use a replica set).
//
// Time budget: a transition must report "committed" or "failed" quickly. The work
// gets TRANSITION_BUDGET_MS. If it is not finished by then it is rolled back and
// reported as failed; once the commit itself has started it is allowed to finish
// (bounded by maxCommitTimeMS), so a "failed" answer is never followed by a commit.
import { Abort } from "./abort.js";
import { acquireKeys } from "./keyedQueue.js";
export { Abort };

export const TRANSITION_BUDGET_MS = Number(process.env.SCHEDULE_TRANSITION_BUDGET_MS) || 1500;
const COMMIT_MS = Number(process.env.SCHEDULE_COMMIT_MS) || 400;

export const isTxUnsupported = (err) =>
  err?.code === 20 || /Transaction numbers are only allowed|replica set member or mongos|transactions are not supported/i.test(err?.message || "");

const tooSlow = () =>
  new Abort(503, { timedOut: true, message: "This took too long, so nothing was saved. Please try again." });

const makeCtx = (budgetMs) => {
  const startedAt = Date.now();
  const ctx = {
    expired: false, committing: false,
    elapsed: () => Date.now() - startedAt,
    // Call before every write step: stops early when the budget is gone and lets
    // the tests make that exact step fail.
    step: async (name) => {
      if (ctx.expired || (!ctx.committing && Date.now() - startedAt > budgetMs)) { ctx.expired = true; throw tooSlow(); }
      maybeFail(name);
    },
  };
  return ctx;
};

// `lockKey` (optional, string or array): saves with the same key wait for each other in this
// process (NFSR-STO-008), so the transaction budget below starts only when the save really begins.
export const runAtomic = async (work, { lockKey, lockWaitMs = 30000, ...options } = {}) => {
  if (!lockKey) return runAtomicNow(work, options);
  let release;
  try { release = await acquireKeys(lockKey, lockWaitMs); } catch { throw tooSlow(); }
  try { return await runAtomicNow(work, options); } finally { release(); }
};

const runAtomicNow = async (work, { budgetMs = TRANSITION_BUDGET_MS, requireTransaction = false } = {}) => {
  const ctx = makeCtx(budgetMs);
  let session;
  let timer;
  try {
    session = await mongoose.startSession();
    let out;
    const run = session.withTransaction(async () => {
      out = await work(session, null, ctx);
      await ctx.step("commit");
      ctx.committing = true;
    }, { maxCommitTimeMS: COMMIT_MS });
    run.catch(() => {}); // an abandoned run that fails late must not become an unhandled rejection
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (ctx.committing) return; // the commit is already running: let it finish
        ctx.expired = true;
        session.abortTransaction().catch(() => {});
        reject(tooSlow());
      }, budgetMs);
    });
    deadline.catch(() => {});
    await Promise.race([run, deadline]);
    return out;
  } catch (err) {
    if (!isTxUnsupported(err)) throw err;
    if (requireTransaction) throw new Abort(503, {code:"TRANSACTION_REQUIRED",message:"This operation requires a MongoDB replica set. Nothing was saved."});
  } finally {
    clearTimeout(timer);
    if (session) await session.endSession().catch(() => {});
  }
  // standalone fallback: same steps, undone one by one if a later one fails
  const undo = [];
  const fctx = makeCtx(budgetMs);
  try {
    const out = await work(null, undo, fctx);
    await fctx.step("commit"); // same last check as the transaction path: a failure here undoes everything
    return out;
  } catch (err) {
    for (const step of undo.reverse()) {
      try { await step(); } catch (e) { console.error("[schedules undo]", e); }
    }
    throw err;
  }
};

// Store/Supply financial operations must not fall back to compensating writes.
export const runStockAtomic = (work, options = {}) => runAtomic(work, {...options, requireTransaction:true});

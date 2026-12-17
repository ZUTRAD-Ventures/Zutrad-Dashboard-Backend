// NFSR-STO-006: every stock adjustment/transfer request and decision answers with an
// explicit outcome, so the screen can tell the four results apart and never shows
// "saved" for something that is only waiting for review:
//   pending_review  request stored, NO stock moved yet            (committed:false)
//   committed       decision approved; balances + movements are committed (committed:true)
//   rejected        decision rejected; nothing moved               (committed:false)
//   failed          nothing was saved / committed                  (committed:false)
// The outcome is added ONLY after the database write/commit has returned.
export const OUTCOMES = Object.freeze({ PENDING_REVIEW: "pending_review", COMMITTED: "committed", REJECTED: "rejected", FAILED: "failed" });
const plain = (doc) => (doc && typeof doc.toObject === "function" ? doc.toObject() : { ...doc });

export const withOutcome = (doc, outcome) => ({ ...plain(doc), outcome, committed: outcome === OUTCOMES.COMMITTED });
export const failedBody = (message, extra = {}) => ({ message, ...extra, outcome: OUTCOMES.FAILED, committed: false });

// What the screen should say for each outcome (kept here so server tests and client agree).
export const OUTCOME_TEXT = Object.freeze({
  pending_review: "Request submitted. It is waiting for review; no stock has changed yet.",
  committed: "Approved. The stock change is saved and the movements are posted.",
  rejected: "Rejected. No stock was changed.",
  failed: "Failed. Nothing was saved.",
});

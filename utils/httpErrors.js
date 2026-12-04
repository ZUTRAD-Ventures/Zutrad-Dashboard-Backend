// ── Safe failure responses (NFSR-REP-006, NFSR-REP-003) ─────────────────────
// Route handlers used to answer every unexpected error with err.message. That
// can leak file-system paths, database host names or query details to the
// browser, and it gave no clear message when storage was down.
//
// describeFailure() turns any error into { status, message } where the message
// is written for the user and never contains the raw error text. sendFailure()
// logs the real error on the SERVER only (never the request headers, so no
// token or password can reach the log) and sends the safe message.

// File-system error codes that mean "the disk / upload folder is not usable".
const FILE_STORAGE_CODES = new Set([
  "ENOSPC", "EACCES", "EPERM", "EROFS", "EIO", "EMFILE", "ENFILE", "ENOENT", "EDQUOT", "ENOTDIR",
]);

// Error names/messages that mean "MongoDB cannot be reached".
const DATABASE_NAMES = new Set([
  "MongoNetworkError", "MongoNetworkTimeoutError", "MongoServerSelectionError",
  "MongooseServerSelectionError", "MongoTimeoutError", "MongoNotConnectedError", "MongoPoolClearedError",
]);

export const FILE_STORAGE_MESSAGE =
  "File storage is unavailable right now, so nothing was saved. Please try again later.";
export const DATABASE_MESSAGE =
  "The database is unavailable right now, so nothing was saved. Please try again later.";
export const GENERIC_MESSAGE = "Something went wrong on the server. Please try again.";

export const describeFailure = (err) => {
  if (err && FILE_STORAGE_CODES.has(err.code)) return { status: 503, message: FILE_STORAGE_MESSAGE };
  if (err && (DATABASE_NAMES.has(err.name) || /buffering timed out|ECONNREFUSED|topology/i.test(String(err.message)))) {
    return { status: 503, message: DATABASE_MESSAGE };
  }
  if (err?.name === "ValidationError" || err?.name === "CastError") {
    return { status: 400, message: "The data sent was not valid." };
  }
  return { status: 500, message: GENERIC_MESSAGE };
};

export const sendFailure = (res, err, context = "reports") => {
  const { status, message } = describeFailure(err);
  // Only the error itself is logged: never req.headers or req.body.
  console.error(`[${context}]`, err);
  if (res.headersSent) return;
  res.status(status).json({ message });
};

// Shared normalization helpers for Store, Supply and Schedule domains.

export const normalizeSerial = (value) => String(value ?? "").trim().toUpperCase();
export const normalizePart = normalizeSerial;

// NFKC folds visually equivalent Unicode forms; case folding is represented by
// uppercase for a deterministic, locale-independent database key.
export const normalizeStockCode = (value) =>
  String(value ?? "").normalize("NFKC").trim().toUpperCase();

export const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const exactCI = (value) => new RegExp(`^${escapeRegExp(String(value).trim())}$`, "i");
export const isObjectIdString = (value) =>
  typeof value === "string" && /^[a-f0-9]{24}$/i.test(value);
export const withId = (ref) =>
  ref && typeof ref === "object" && ref._id ? { ...ref, id: ref._id } : ref ?? null;

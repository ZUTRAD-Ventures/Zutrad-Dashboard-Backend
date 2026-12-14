// Pure rules for the Supply module (FSR-SUP-002 ... 017). No database access here,
// so every rule can be unit-tested and changed in one place.
import { parseDateKey, calendarDaysBetween } from "./businessTime.js";
import { Abort } from "./abort.js";
import { itemTypeOf } from "../models/itemTypes.js";

// FSR-SUP-003 names Africa/Lagos explicitly. The Schedule business calendar's
// timezone can be changed by a Super Admin, so Supply deliberately does NOT read it.
export const SUPPLY_TIMEZONE = process.env.SUPPLY_TIMEZONE || "Africa/Lagos";
export const BACKDATE_FREE_DAYS = 30;          // FSR-SUP-003
export const TEXT_MIN = 3;                     // reasons / justifications, FSR-SUP-003/006
export const TEXT_MAX = 500;
export const MAX_LINES = 50;
export const MAX_QTY = 1_000_000_000;

export const REQUEST_KINDS = Object.freeze({
  SUPPLY: "supply",
  WRITE_OFF: "write_off",
  BULK_REVERSAL: "bulk_reversal",
  SUPPLY_REVERSAL: "supply_reversal",
  REPAYMENT: "repayment",
  SETTLEMENT_REVERSAL: "settlement_reversal",
});

export const REVERSAL_REASON_TYPES = Object.freeze(["returned_goods", "erroneous_posting"]);
export const REPAYMENT_SOURCES = Object.freeze(["external_receipt", "general_stock", "borrower_stock"]);

export const fail = (status, code, message, extra = {}) => new Abort(status, { code, message, ...extra });

export const todayKey = (now = new Date(), tz = SUPPLY_TIMEZONE) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

export const noonUtc = (key) => new Date(`${key}T12:00:00.000Z`);

// Date-only input. A full timestamp is refused on purpose: which calendar day it
// means would depend on the sender's timezone.
export const classifySupplyDate = (input, now = new Date()) => {
  const raw = typeof input === "string" ? input.trim() : "";
  const key = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? parseDateKey(raw) : null;
  if (!key) return { ok: false, code: "INVALID_DATE", message: "Enter the supply date as YYYY-MM-DD." };
  const today = todayKey(now);
  const daysAgo = calendarDaysBetween(key, today);
  if (daysAgo < 0) return { ok: false, code: "FUTURE_DATE", message: "The supply date cannot be in the future." };
  return { ok: true, key, today, daysAgo, needsBackdateEvidence: daysAgo > BACKDATE_FREE_DAYS };
};

// Plain text of 3 to 500 characters. Anything that is not a string (an object
// carrying query operators, an array) is refused, never coerced.
export const checkText = (value, label) => {
  if (typeof value !== "string") return { ok: false, message: `${label} is required (${TEXT_MIN} to ${TEXT_MAX} characters).` };
  const text = value.trim();
  if (text.length < TEXT_MIN || text.length > TEXT_MAX) {
    return { ok: false, message: `${label} must be ${TEXT_MIN} to ${TEXT_MAX} characters.` };
  }
  return { ok: true, value: text };
};
export const needText = (value, label, code = "INVALID_TEXT") => {
  const r = checkText(value, label);
  if (!r.ok) throw fail(422, code, r.message);
  return r.value;
};

// Positive whole number (FSR-SUP-011 says "positive integer"; the same rule is
// applied to supply lines so an obligation can always be cleared exactly).
export const parseQuantity = (value) => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_QTY ? n : null;
};

export const normKey = (v) => String(v ?? "").trim().toUpperCase().replace(/\s+/g, " ");

// What makes two Store rows "the same stock" for a repayment between rows.
// The Store has no catalogue, so identity is built from what a row does carry:
//   part        -> its part number (a part without one can never be matched)
//   consumable  -> its description + machine (consumables have no part number, FSR-SUP-035)
// Accepts a Store row or a line snapshot. This is the one place to change if a
// catalogue is added later.
export const stockIdentityKey = (item) => {
  const type = itemTypeOf(item?.itemType);
  if (type === "consumable") {
    const description = normKey(item.machinePart ?? item.goodsSupplied);
    return description ? `C|${description}|${normKey(item.machine)}` : "";
  }
  if (type !== "part") return "";
  const part = normKey(item?.partNumber);
  return part ? `P|${part}` : "";
};
export const isSamePart = (a, b) => {
  const key = stockIdentityKey(a);
  return key !== "" && key === stockIdentityKey(b);
};

// New unified Store rows identify a SKU by its stable catalog ID. Do not
// treat two different catalog records as interchangeable because descriptions
// or manufacturer numbers happen to match. Legacy matching remains read-only.
export const sameCatalogItem = (a,b) => Boolean(a?._id && b?._id && String(a._id)===String(b._id));

// Four-eyes rule used by every approval kind.
export const approverProblem = ({ requestedBy, actorId, actorRole }) => {
  if (actorRole !== "superadmin") return fail(403, "SUPER_ADMIN_REQUIRED", "Only a Super Admin can approve or reject this.");
  if (String(requestedBy) === String(actorId)) {
    return fail(403, "SELF_APPROVAL", "A different Super Admin must approve or reject this request.");
  }
  return null;
};

// Every line that draws on a store row whose requested total exceeds its balance gets
// its OWN error (FSR-SUP-039): two lines of 6 against a balance of 10 both fail.
// `items` maps store row id -> { quantity }. Returns [{ line, code, message, available }].
export const stockLineErrors = (lines, items) => {
  const totals = sumByItem(lines);
  return lines.flatMap((l, line) => {
    const row = items.get(String(l.storeItem));
    if (!row) return [{ line, code: "PART_NOT_FOUND", message: "This item is no longer in the Store." }];
    const wanted = totals.get(String(l.storeItem));
    return wanted > row.quantity
      ? [{ line, code: "INSUFFICIENT_STOCK", available: row.quantity,
           message: wanted === l.quantity
             ? `Only ${row.quantity} of ${row.serialNumber ?? "this item"} available.`
             : `Lines for ${row.serialNumber ?? "this item"} need ${wanted} together, but only ${row.quantity} is available.` }]
      : [];
  });
};

// Total requested per store row, so two lines for the same part cannot together
// exceed the balance.
export const sumByItem = (lines) => {
  const map = new Map();
  for (const l of lines) map.set(String(l.storeItem), (map.get(String(l.storeItem)) ?? 0) + l.quantity);
  return map;
};

export const receiptKey = (receiptRef, creditItemId) => `rcpt:${normKey(receiptRef)}:${String(creditItemId)}`;

// Settlements are allocated oldest-first to legacy borrows when old data is
// migrated (scripts/migrate-supply-approvals.js).
export const allocateFifo = (borrows, settledTotal) => {
  let left = settledTotal;
  return borrows.map((b) => {
    const used = Math.min(left, b.quantity);
    left -= used;
    return { ...b, outstanding: b.quantity - used };
  });
};

export const entryStatusFromLines = (lines) => {
  if (!lines.length) return "posted";
  return lines.every((l) => l.status === "reversed") ? "reversed" : "posted";
};

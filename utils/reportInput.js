// Input rules for the Report module (FSR-REP-002).
//
// Line / Invoice / PO / Waybill numbers are optional free text. Omitting one
// is never an error and saves it as an empty string. Provided values are
// trimmed and limited to 100 characters. Duplicates are allowed, so there is
// deliberately no uniqueness check anywhere.

export const REF_MAX_LENGTH = 100;

export const REF_FIELDS = [
  { key: "lineNumber", label: "Line number" },
  { key: "invoiceNumber", label: "Invoice number" },
  { key: "poNumber", label: "PO number" },
  { key: "waybillNumber", label: "Waybill number" },
];

// Returns { value } or { error }. Only strings and finite numbers are
// accepted, so arrays/objects (e.g. { "$gt": "" } or a repeated multipart
// field) can never reach the database.
export const normalizeRefField = (raw, label) => {
  if (raw === undefined || raw === null) return { value: "" };
  let text;
  if (typeof raw === "string") text = raw;
  else if (typeof raw === "number" && Number.isFinite(raw)) text = String(raw);
  else return { error: `${label} must be text.` };
  const value = text.trim();
  if (value.length > REF_MAX_LENGTH) {
    return { error: `${label} must be ${REF_MAX_LENGTH} characters or fewer.` };
  }
  return { value };
};

// Validates the text fields of a report.
//   partial=false (create): reportDetails and a client are required.
//   partial=true  (correction): only keys present in the body are checked.
// Returns { values, errors } where errors is { field: message }.
export const validateReportInput = (body = {}, { partial = false } = {}) => {
  const values = {};
  const errors = {};

  if (!partial || "reportDetails" in body) {
    const raw = body.reportDetails;
    if (typeof raw !== "string" || !raw.trim()) {
      errors.reportDetails = "Report details are required.";
    } else {
      values.reportDetails = raw.trim();
    }
  }

  if (!partial || "clientId" in body || "client" in body) {
    const raw = body.clientId ?? body.client;
    const ok =
      (typeof raw === "string" && raw.trim() !== "") ||
      (typeof raw === "number" && Number.isFinite(raw));
    if (!ok) errors.client = "Client is required.";
    else values.clientRaw = typeof raw === "string" ? raw.trim() : raw;
  }

  for (const { key, label } of REF_FIELDS) {
    if (partial && !(key in body)) continue;
    const result = normalizeRefField(body[key], label);
    if (result.error) errors[key] = result.error;
    else values[key] = result.value;
  }

  return { values, errors };
};

export const REASON_MAX_LENGTH = 1000;

// Rejection / deletion / legal-hold reasons: mandatory text. Returns { value } or { error }.
export const validateReason = (raw, label = "A reason") => {
  if (typeof raw !== "string" || !raw.trim()) return { error: `${label} is required.` };
  const value = raw.trim();
  if (value.length > REASON_MAX_LENGTH) return { error: `${label} must be ${REASON_MAX_LENGTH} characters or fewer.` };
  return { value };
};

// ?page= and ?limit= for the history list (NFSR-REP-005). A page is at most
// MAX_PAGE_SIZE reports, so the list stays fast with thousands of reports.
// Kept separate from parseListQuery so that function's result does not change.
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 200;
export const parsePaging = (query = {}) => {
  const whole = (raw, fallback, min, max, label) => {
    if (raw === undefined) return { value: fallback };
    if (typeof raw !== "string" || !/^\d{1,7}$/.test(raw)) return { error: `${label} must be a whole number.` };
    const n = Number(raw);
    if (n < min || n > max) return { error: `${label} must be between ${min} and ${max}.` };
    return { value: n };
  };
  const limit = whole(query.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, "Limit");
  if (limit.error) return { error: limit.error };
  const page = whole(query.page, 1, 1, 1000000, "Page");
  if (page.error) return { error: page.error };
  return { limit: limit.value, page: page.value };
};

export const STATUS_FILTERS = ["all", "pending", "approved", "rejected", "withdrawn", "archived"];
export const SEARCH_MAX_LENGTH = 100;

// Validates ?status= and ?q= for the history list. Query values arrive as
// strings, arrays or objects (?q[$ne]=x), so anything else is refused.
export const parseListQuery = (query = {}) => {
  const status = query.status === undefined ? "all" : query.status;
  if (typeof status !== "string" || !STATUS_FILTERS.includes(status)) {
    return { error: `Status must be one of: ${STATUS_FILTERS.join(", ")}.` };
  }
  let q = "";
  if (query.q !== undefined) {
    if (typeof query.q !== "string") return { error: "Search text must be text." };
    q = query.q.trim();
    if (q.length > SEARCH_MAX_LENGTH) return { error: `Search text must be ${SEARCH_MAX_LENGTH} characters or fewer.` };
  }
  return { status, q };
};

// One place for every Store tunable, so a new rule is a config change and not a
// hunt through route files. Nothing here touches the database or Express.
//
// Anything marked "DECISION" is an interpretation of an unclear requirement and
// is listed in docs/FSR-STO-update-traceability.md (section "Decisions needed").

export const ITEM_TYPES = Object.freeze(["Part", "Consumable"]);
export const PART_CLASSIFICATIONS = Object.freeze(["Main", "Spare"]); // FSR-STO-057

// ── field rules (FSR-STO-004) ────────────────────────────────────────────────
export const FIELD_LIMITS = Object.freeze({
  stockCode: { min: 3, max: 100 },
  description: { min: 3, max: 500 },
  manufacturerPartNumber: { max: 100 },
});

// ── low-stock defaults (FSR-STO-015, 072) ────────────────────────────────────
export const DEFAULT_SETTINGS = Object.freeze({
  partLowStockThreshold: 2,
  consumableLowStockThreshold: 10,
});

// ── registration with consumable lines (FSR-STO-035) ─────────────────────────
export const MAX_CONSUMABLE_LINES = 25;

// ── import limits (FSR-STO-018) ──────────────────────────────────────────────
export const IMPORT_LIMITS = Object.freeze({
  maxRows: 500,
  maxBytes: 5 * 1024 * 1024,
  formats: Object.freeze(["csv", "xlsx"]),
  // XLSX is a zip: refuse archives that expand beyond this (zip-bomb guard).
  maxUncompressedBytes: 50 * 1024 * 1024,
  previewTtlMs: 60 * 60 * 1000, // an unconfirmed preview expires after an hour
  commitBudgetMs: 45 * 1000,    // a 500-row commit is one transaction; the default 1.5 s is far too short
});

// ── list paging (FSR-STO-013) ────────────────────────────────────────────────
export const PAGE_SIZES = Object.freeze([10, 25, 50, 100]);
export const DEFAULT_PAGE_SIZE = 25;

// ── permissions ──────────────────────────────────────────────────────────────
// Capability -> who may do it. `permissions` are strings stored on the user;
// `roles` pass without one. DECISION: capabilities the requirements leave to
// "authorized users" default to the existing `store` permission; change them
// here when NFSR-GEN-001 / NFSR-GEN-028 are supplied.
export const PERMISSIONS = Object.freeze({
  STORE: "store",
  IMPORT: "store:import",   // FSR-STO-020: explicit grant only
  EXPORT: "store:export",   // FSR-STO-017: explicit grant for staff
});

export const CAPABILITIES = Object.freeze({
  register:  { permissions: ["store"] },
  assign:    { permissions: ["store"] },                                       // FSR-STO-067
  request:   { permissions: ["store"] },                                       // transfers, adjustments, corrections
  import:    { permissions: ["store:import"], superAdminImplicit: true },      // FSR-STO-020
  export:    { permissions: ["store:export"], roles: ["administrator", "superadmin"] }, // FSR-STO-017
  review:    { roles: ["administrator", "superadmin"] },                       // approve / reject requests
  configure: { roles: ["superadmin"] },                                        // thresholds, machine master data, archive, exceptions
});

// Grants only a Super Admin may add or remove (same mechanism as schedule:*).
export const SUPERADMIN_ONLY_GRANTS = Object.freeze(["store:import", "store:export"]);

// ── "active machine" (FSR-STO-063, 076) ──────────────────────────────────────
// The client machine register has no isActive flag; it has a free-text
// usageStatus ("main", "spare", "not in use"). DECISION: a machine is active
// unless its client is deactivated or its usageStatus is one of these.
export const INACTIVE_MACHINE_STATUSES = Object.freeze(["not in use", "not_in_use", "inactive", "decommissioned", "retired"]);

// What a quarantined (unclassified legacy) part may NOT do until a Super Admin
// classifies it (FSR-STO-057: "resolved before activation"). Operations are named
// "assign", "move", "transfer", "adjustment", "receipt", "supply". DECISION: all of
// them are blocked, which is the literal reading; remove a name here to relax it.
export const QUARANTINE_BLOCKS = Object.freeze(["assign", "move", "transfer", "adjustment", "receipt", "supply"]);

// DECISION (FSR-STO-063): stock with no owning client cannot be assigned.
export const ALLOW_GENERAL_STOCK_ASSIGNMENT = false;

// Super Admin passes every capability unless the rule sets superAdminImplicit:false
// (flip it on `import` if FSR-STO-020 is read as "even Super Admin needs the grant").
export const hasCapability = (user, capability) => {
  const rule = CAPABILITIES[capability];
  if (!rule || !user) return false;
  const role = user.role ?? user.userRole;
  const perms = user.permissions ?? user.userPermissions ?? [];
  if (role === "superadmin" && rule.superAdminImplicit !== false) return true;
  if (capability === "export" && !perms.includes("store")) return false;
  if (rule.roles?.includes(role)) return true;
  return (rule.permissions ?? []).some((p) => perms.includes(p));
};

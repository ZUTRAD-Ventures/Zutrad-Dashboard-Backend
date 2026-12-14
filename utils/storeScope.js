// "Authorized record scope" (FSR-STO-017, 027). The requirements restrict exports
// and history to the viewer's authorized records, but nothing defines a scope
// (NFSR-GEN-028 was not supplied). Today every user who may use the Store sees
// every Store record once granted Store or Supply access; ungranted users are denied. This is the ONE hook
// to change when a real rule exists (e.g. by machine type or client): return
// { machineCategoryIds: [...], ownerIds: [...] } for the user.
import { resolveMachine } from "./machineCatalog.js";

const unrestricted = () => ({ machineCategoryIds: null, ownerIds: null });
const denied = () => ({ machineCategoryIds: [], ownerIds: [] });
// TEST SEAM (like SCHEDULE_FAULT_INJECTION): lets the integration suite prove every
// endpoint honours a scope rule, with no rule defined by the requirements yet. It does
// nothing unless STORE_TEST_SEAMS=1, which must never be set in production.
//   STORE_SCOPE_TEST_RULE='{"roles":["engineer"],"machineCategoryNames":["Savema"]}'
const testSeamResolver = (req) => {
  if (req?.userRole !== "superadmin" && !req?.userPermissions?.some(p => p === "store" || p === "supply")) return denied();
  if (process.env.NODE_ENV === "production" || process.env.STORE_TEST_SEAMS !== "1" || !process.env.STORE_SCOPE_TEST_RULE) return unrestricted();
  try {
    const rule = JSON.parse(process.env.STORE_SCOPE_TEST_RULE);
    if (!(rule.roles ?? []).includes(req?.userRole)) return unrestricted();
    return { machineCategoryIds: rule.machineCategoryNames ? rule.machineCategoryNames.map((n) => resolveMachine(n)?.id).filter(Boolean) : null, ownerIds: rule.ownerIds ?? null };
  } catch { return denied(); }
};
let resolver = testSeamResolver;
// Replace the rule without touching any route (and let tests prove every endpoint honours it).
export const setStoreScopeResolver = (fn) => { resolver = typeof fn === "function" ? fn : testSeamResolver; };
export const resolveStoreScope = (req) => resolver(req);

export const rowInScope = (scope, row) => {
  if (scope.machineCategoryIds && !scope.machineCategoryIds.map(String).includes(String(row.machineCategory))) return false;
  if (scope.ownerIds && !scope.ownerIds.map(String).includes(String(row.ownerId ?? "general"))) return false;
  return true;
};
export const filterInScope = (scope, rows) => (scope.machineCategoryIds || scope.ownerIds ? rows.filter((r) => rowInScope(scope, r)) : rows);

import { SUPERADMIN_ONLY_GRANTS } from "../config/storePolicy.js";

// Preserve the broad Schedule and Supply namespaces from the original policy.
// Store's explicit grants are defined in storePolicy; Report uses its legacy key.
export const isProtectedGrant = (grant) => typeof grant === "string" && (
  grant.startsWith("schedule:") || grant.startsWith("supply:") ||
  grant === "reportExport" || SUPERADMIN_ONLY_GRANTS.includes(grant)
);

const protectedGrants = (permissions) => [...new Set((permissions ?? []).filter(isProtectedGrant))].sort();

export const canChangeSpecialGrants = (role, before, after) => {
  if (role === "superadmin") return true;
  if (role !== "administrator") return false;
  // Compare arrays, not a delimiter-joined string (grant text can contain '|').
  const a = protectedGrants(before);
  const b = protectedGrants(after);
  return a.length === b.length && a.every((grant, i) => grant === b[i]);
};

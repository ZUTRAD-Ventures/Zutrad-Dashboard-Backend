// Pure helpers for seed.js (no database, no I/O) so they can be unit-tested.
// Nothing personal lives here: the emails and the shared password are always supplied by whoever runs seed.js.
export const SEED_ROLES = [
  { role: "superadmin",    envVar: "SEED_EMAIL_SUPERADMIN",    label: "Super Admin",    firstName: "Super",      surname: "Admin",   permissions: [] },
  { role: "administrator", envVar: "SEED_EMAIL_ADMINISTRATOR", label: "Administrator",  firstName: "Admin",      surname: "User",
    permissions: ["store", "supply", "maintenance", "reports", "reportSubmit", "reportExport", "store:import", "store:export", "supply:import", "supply:export", "schedule:import", "schedule:export"] },
  { role: "engineer",      envVar: "SEED_EMAIL_ENGINEER",      label: "Engineer",       firstName: "Engineer",   surname: "User",
    permissions: ["reports", "maintenance", "reportSubmit", "schedule:export"] },
  { role: "management",    envVar: "SEED_EMAIL_MANAGEMENT",    label: "Management",     firstName: "Management", surname: "User",
    permissions: ["reports", "supply", "reportSubmit", "supply:export"] },
];

export const MIN_PASSWORD_LENGTH = 8;   // same rule as POST /auth/signup and /auth/change-password
export const MAX_PASSWORD_BYTES = 72;   // bcrypt silently ignores everything after 72 bytes, so refuse longer ones
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const normalizeEmail = (v) => String(v ?? "").trim().toLowerCase();

// emails: { superadmin: "...", administrator: "...", ... } (blank/missing = skip that role)
// Returns { accounts: [{role, email, firstName, surname, permissions}], errors: [string] }
export function planAccounts(emails, password) {
  const errors = [], accounts = [], seen = new Map();
  for (const spec of SEED_ROLES) {
    const email = normalizeEmail(emails?.[spec.role]);
    if (!email) continue;
    if (!EMAIL_RE.test(email)) { errors.push(`${spec.label}: "${email}" is not a valid email address.`); continue; }
    if (seen.has(email)) { errors.push(`"${email}" is used for both ${seen.get(email)} and ${spec.label}. Each account needs its own email.`); continue; }
    seen.set(email, spec.label);
    accounts.push({ role: spec.role, email, firstName: spec.firstName, surname: spec.surname, permissions: [...spec.permissions] });
  }
  if (!accounts.length && !errors.length) errors.push("Give at least one email address.");
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) errors.push(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  else if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) errors.push(`The password must be at most ${MAX_PASSWORD_BYTES} bytes.`);
  return { accounts, errors };
}

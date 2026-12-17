// seed.js helpers: validation rules for the shared-password starter accounts (no database needed).
import test from "node:test";
import assert from "node:assert/strict";
import { planAccounts, SEED_ROLES, normalizeEmail } from "../utils/seedAccounts.js";

const four = { superadmin: "Boss@Example.com ", administrator: "admin@example.com", engineer: "eng@example.com", management: "mgmt@example.com" };

test("four emails + valid password -> four accounts, emails trimmed and lower-cased, one per role", () => {
  const { accounts, errors } = planAccounts(four, "Passw0rd!");
  assert.deepEqual(errors, []);
  assert.deepEqual(accounts.map((a) => a.role), ["superadmin", "administrator", "engineer", "management"]);
  assert.equal(accounts[0].email, "boss@example.com");
  assert.deepEqual(accounts[0].permissions, []);                     // superadmin: all access by role
  assert.ok(accounts[1].permissions.includes("supply:import"));
});
test("a blank email skips that role; only one account is enough", () => {
  const { accounts, errors } = planAccounts({ superadmin: "only@example.com", administrator: "  ", engineer: "" }, "12345678");
  assert.deepEqual(errors, []); assert.deepEqual(accounts.map((a) => a.role), ["superadmin"]);
});
test("no emails at all is an error", () => assert.match(planAccounts({}, "12345678").errors[0], /at least one email/i));
test("invalid and duplicate emails are reported; duplicate is case-insensitive", () => {
  assert.match(planAccounts({ superadmin: "not-an-email" }, "12345678").errors[0], /not a valid email/);
  const dup = planAccounts({ superadmin: "a@x.com", engineer: "A@X.com" }, "12345678");
  assert.match(dup.errors[0], /used for both Super Admin and Engineer/);
});
test("password rules: min 8 characters (same as signup), max 72 bytes (bcrypt)", () => {
  assert.match(planAccounts(four, "short").errors.join(), /at least 8/);
  assert.match(planAccounts(four, undefined).errors.join(), /at least 8/);
  assert.match(planAccounts(four, "a".repeat(73)).errors.join(), /at most 72 bytes/);
  assert.deepEqual(planAccounts(four, "a".repeat(72)).errors, []);
  assert.match(planAccounts(four, "é".repeat(37)).errors.join(), /72 bytes/);   // 74 bytes
});
test("roles match the User model enum and every role has its own env variable", () => {
  assert.deepEqual(SEED_ROLES.map((r) => r.role), ["superadmin", "administrator", "engineer", "management"]);
  assert.equal(new Set(SEED_ROLES.map((r) => r.envVar)).size, 4);
  assert.equal(normalizeEmail("  A@B.com "), "a@b.com");
});
test("no personal data or default password is hard-coded in seed.js or the helper", async () => {
  const fs = await import("node:fs/promises");
  for (const f of ["../seed.js", "../utils/seedAccounts.js"]) {
    const t = await fs.readFile(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(t, /@gmail\.com|Authur|password\s*=\s*["'][^"']+["']/i, f);
  }
});

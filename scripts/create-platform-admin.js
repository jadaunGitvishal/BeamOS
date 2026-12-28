#!/usr/bin/env node
/**
 * One-time production bootstrap for the single platform_admin account.
 *
 * This NEVER touches the public /api/auth/register endpoint - it writes
 * directly to the database from the server itself. This is the correct,
 * secure way to create the very first admin account in production: no
 * public-facing form is ever involved, so there's no window where anyone
 * else could register before you do.
 *
 * Usage (run on the server, e.g. via Render Shell or locally against a
 * local copy of the DB before first deploy):
 *
 *   node scripts/create-platform-admin.js <email> <name> <password> <mobile>
 *
 * Example:
 *   node scripts/create-platform-admin.js admin@example.com admin MyS3curePass! "+91 98765 43210"
 *
 * <mobile> is required. A number typed without "+" gets the server's default
 * country code (FIELD_AUTH_DEFAULT_CC, 91 if unset). The admin signs in with the email
 * and password. The mobile number signs in only with a one-time code.
 *
 * Safe to run only once per email - it refuses to overwrite an existing
 * account. To replace an existing admin, delete their row from the
 * Platform Admin > All Users page first, then re-run this script.
 */

const path = require("path");
const crypto = require("crypto");
// Never print the arguments: they include the password and personal data.
console.log("[debug] script started");

const bcrypt = require(
  path.join(__dirname, "..", "server", "node_modules", "bcryptjs"),
);
console.log("[debug] bcrypt loaded");

const { db } = require(path.join(__dirname, "..", "server", "db", "database"));
console.log("[debug] database module loaded");

const { parseRequiredPhone } = require(path.join(__dirname, "..", "server", "lib", "user-phone"));
const { duplicateUserError } = require(path.join(__dirname, "..", "server", "lib", "user-phone"));
const { write, loggable } = require(path.join(__dirname, "..", "server", "lib", "pii-fields"));
const { where } = require(path.join(__dirname, "..", "server", "lib", "pii-read"));
const { checkPiiKeys } = require(path.join(__dirname, "..", "server", "lib", "pii-key-check"));

const [, , emailArg, nameArg, passwordArg, phoneArg] = process.argv;

async function main() {
  if (!emailArg || !nameArg || !passwordArg || !phoneArg) {
    console.error(`
Usage: node scripts/create-platform-admin.js <email> <name> <password> <mobile>

Example:
  node scripts/create-platform-admin.js admin@example.com admin MyS3curePass! "+91 98765 43210"
`);
    return 1;
  }

  const email = emailArg.trim().toLowerCase();
  const name = nameArg.trim();
  const password = passwordArg;

  if (password.length < 8) {
    console.error("Password must be at least 8 characters.");
    return 1;
  }
  const parsedPhone = parseRequiredPhone(phoneArg);
  if (parsedPhone.error) {
    console.error(`${parsedPhone.error}.`);
    return 1;
  }
  const phone = parsedPhone.phone;
  // The same check as a starting server: never write with wrong or missing PII keys.
  await checkPiiKeys(db);

  const by = where("users.email", email);
  const existing = await db
    .prepare(`SELECT id, role FROM users WHERE ${by.sql}`)
    .get(by.param);
  if (existing) {
    console.error(
      `A user with this email already exists (ID: ${existing.id}, role: ${existing.role}). Refusing to overwrite.`,
    );
    console.error(
      "If you want to replace them, delete that account from Admin > All Users first, then re-run this script.",
    );
    return 1;
  }

  const id = crypto.randomUUID();
  const passwordHash = bcrypt.hashSync(password, 10);
  const pii = write("users", { email, phone, name });
  console.log("[debug] about to insert user:", id);

  try {
    await db.prepare(
      `
    INSERT INTO users (id, ${pii.columns}, password_hash, auth_provider, role, plan_id, trial_started, trial_plan)
    VALUES (?, ${pii.marks}, ?, 'local', 'platform_admin', 'enterprise', NULL, NULL)
  `,
    ).run(id, ...pii.values, passwordHash);
  } catch (e) {
    const dup = duplicateUserError(e);
    if (dup) {
      console.error(`${dup.error}. Refusing to overwrite.`);
      return 1;
    }
    throw e;
  }

  console.log("[debug] insert complete");

  console.log(`
Platform admin created successfully.

  User ID: ${id}
  Role:    platform_admin

You can now log in at your BeamOS URL with this email and password. The mobile
number signs in only with a one-time code.

IMPORTANT: make sure DISABLE_REGISTRATION=true is set as an environment
variable on your server, so no one else can ever self-register.
`);
  return 0;
}

main()
  .then((code) => db.close().finally(() => process.exit(code)))
  .catch((e) => { console.error("FATAL:", loggable(e)); process.exit(1); });

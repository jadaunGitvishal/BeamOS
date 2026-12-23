#!/usr/bin/env node
/**
 * Turns off two-factor authentication for one account, by email, directly in the
 * database. For when the account's owner lost both the authenticator app and the
 * recovery codes AND no platform admin can sign in to do it from the Users page
 * (Admin > All Users > Two-factor > Reset).
 *
 * Usage (run on the server, with the server's environment):
 *
 *   node scripts/reset-two-factor.js <email>
 *
 * The same as the Users page reset (server/lib/two-factor-reset.js), in one
 * transaction:
 *   - removes the two-factor secret and every recovery code;
 *   - ends every session the account holds (refused on its next request);
 *   - writes the audit row (admin_totp_reset, "via: script").
 * The account can then sign in with its password alone and turn two-factor on again
 * in Settings.
 *
 * Prints nothing secret: no secret, no code, no password. Exit code 0 = reset (or
 * already off), 1 = no such account or an error.
 *
 * Open dashboard pages of the account notice at their next request; a running server
 * process is not told directly, so a live dashboard socket can stay open until it
 * reconnects.
 */

const path = require("path");

const { db } = require(path.join(__dirname, "..", "server", "db", "database"));
const { resetTwoFactor } = require(path.join(__dirname, "..", "server", "lib", "two-factor-reset"));

const [, , emailArg] = process.argv;

async function main() {
  if (!emailArg || !emailArg.includes("@")) {
    console.error(`
Usage: node scripts/reset-two-factor.js <email>

Turns off two-factor authentication for that account and ends its sessions.
`);
    return 1;
  }
  const email = emailArg.trim().toLowerCase();
  const outcome = await resetTwoFactor(db, { email }, { userId: null, via: "script" });
  if (!outcome) {
    console.error(`No account with email "${email}".`);
    return 1;
  }
  if (!outcome.changed) {
    console.log(`Two-factor authentication was already off for ${email}. Nothing changed.`);
    return 0;
  }
  console.log(`
Two-factor authentication turned off for ${email}.

  - The secret and all recovery codes were removed.
  - Every session of this account has ended.
  - Audit log: admin_totp_reset (via: script).

The account can now sign in with its password and turn two-factor on again in
Settings.
`);
  return 0;
}

main()
  .then((code) => db.close().finally(() => process.exit(code)))
  .catch((e) => {
    // The message only: an error object could carry query parameters.
    console.error("FATAL:", e && e.message ? e.message : String(e));
    db.close().finally(() => process.exit(1));
  });

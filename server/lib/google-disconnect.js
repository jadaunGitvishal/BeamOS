'use strict';

// Removes the Google account connected to a user (users.google_id), with its audit row in
// one transaction. Used by the user in Settings and by a platform admin for someone else.
//
// Refused when Google is the only way in: an account created with Google, or a password
// account that has no password. Signing in with a mobile code doesn't count as another
// way, as it can be switched off for the whole server.

const { auditInTx } = require('../services/activity');
const { pick, open } = require('./pii-read');

const googleIsOnlyWayIn = (u) => u.auth_provider === 'google' || (u.auth_provider === 'local' && !u.password_hash);

const GOOGLE_ONLY_SIGN_IN = {
  code: 'GOOGLE_ONLY_SIGN_IN',
  error: "Google is the only way to sign in to this account, so it can't be disconnected.",
};

// audit(user) -> the audit row. endSessions: also end every session the user holds.
// Returns null (no such user), { refused: true } or { user: { id, email }, changed }.
async function disconnectGoogle(db, userId, { audit, endSessions = false }) {
  return db.retryOnDeadlock(() => db.transaction(async (tx) => {
    const u = open(await tx
      .prepare(`SELECT id, ${pick('users', '', ['email'])}, auth_provider, password_hash, google_id FROM users WHERE id = ? FOR UPDATE`)
      .get(userId));
    if (!u) return null;
    const user = { id: u.id, email: u.email };
    if (!u.google_id) return { user, changed: false };
    if (googleIsOnlyWayIn(u)) return { refused: true };
    await tx.prepare('UPDATE users SET google_id = NULL, updated_at = UNIX_TIMESTAMP() WHERE id = ?').run(u.id);
    if (endSessions) await tx.prepare('UPDATE users SET sessions_valid_after = ? WHERE id = ?').run(Date.now(), u.id);
    await auditInTx(tx, audit(user));
    return { user, changed: true };
  })());
}

module.exports = { disconnectGoogle, GOOGLE_ONLY_SIGN_IN };

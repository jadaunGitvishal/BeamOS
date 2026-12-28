'use strict';

// Turns off another user's two-factor authentication: for a user who lost both the
// authenticator app and the recovery codes. Used by
//   - DELETE /api/admin/users/:id/two-factor (platform_admin only, routes/admin.js)
//   - scripts/reset-two-factor.js (on the server, when no platform admin can sign in)
//
// In ONE transaction, with the user's row locked:
//   - the secret, the replay counter and the enabled flag are cleared;
//   - every recovery code is deleted;
//   - users.sessions_valid_after is set to now (ms), so every session the user holds
//     is refused on its next request (lib/session-policy.js SESSION_ENDED);
//   - the audit row is written (auditInTx): no row, no reset.
// Nothing secret is returned or logged. The wrong-code lockout for the user is
// cleared afterwards (it lives in memory, outside the transaction).

const { auditInTx } = require('../services/activity');
const totpLockout = require('./totp-lockout');
const { pick, where: whereIs, open, nameFor } = require('./pii-read');

// where: { id } or { email }. actor: { userId (null for the script), via, ip }.
// Returns null when no such user, else { user: { id, email }, changed }.
// changed=false: two-factor was already off; nothing written, sessions kept.
async function resetTwoFactor(db, where, { userId = null, via, ip = null } = {}) {
  const outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    const by = where.id
      ? { sql: 'id = ?', param: where.id }
      : whereIs('users.email', String(where.email || '').trim().toLowerCase());
    const user = open(await tx.prepare(
      `SELECT id, ${pick('users', '', ['email'])}, totp_enabled, totp_secret_enc FROM users WHERE ${by.sql} FOR UPDATE`,
    ).get(by.param));
    if (!user) return null;
    const codes = await tx.prepare('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ?').get(user.id);
    if (!user.totp_enabled && !user.totp_secret_enc && !Number(codes.n)) {
      return { user: { id: user.id, email: user.email }, changed: false };
    }
    await tx.prepare(
      'UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = 0, sessions_valid_after = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?',
    ).run(Date.now(), user.id);
    await tx.prepare('DELETE FROM totp_recovery_codes WHERE user_id = ?').run(user.id);
    await auditInTx(tx, {
      userId,
      action: 'admin_totp_reset',
      details: `target: ${nameFor(user.email, user.id)}, was_enabled: ${!!user.totp_enabled}, sessions ended, via: ${via}`,
      ipAddress: ip,
    });
    return { user: { id: user.id, email: user.email }, changed: true };
  })());
  if (outcome && outcome.changed) totpLockout.reset(outcome.user.id);
  return outcome;
}

module.exports = { resetTwoFactor };

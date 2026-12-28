'use strict';

// Which session JWTs a user may keep using, decided the same way at every entry point:
// requireAuth, optionalAuth and sessionUser (screenshots, content files, the dashboard
// socket), and therefore /switch-workspace too, which runs behind requireAuth.
//
// Sign-in method. Every session JWT records how it was signed in (claim auth_method):
//   microsoft            Microsoft sign-in verified against SSO_TENANT_ID
//   microsoft_unverified Microsoft sign-in without SSO_TENANT_ID (Graph profile only)
//   password             email + password, with or without the TOTP step
//   google               Google sign-in
//   otp                  mobile number + one-time code
//   field_otp            the same, by a technician-only user in the field app
//                        (routes/field-auth.js)
//   recovery             scripts/reset-admin.js recovery token
// Tokens issued before the claim existed have none ("legacy").
//
// The rule. A user in an SSO-only organization (lib/sso-policy.js - platform admins
// are never SSO-only) may only use microsoft, field_otp and recovery sessions, and
// field_otp only while the user is still technician-only (lib/field-technician.js). A
// legacy token counts as field_otp, so technician sessions from before the claim keep
// working; any other legacy token is refused for an SSO-only user, who signs in again.
//
// API tokens, SCIM tokens and Entra service principals never reach this: they are
// not session JWTs.
//
// Ended sessions. users.sessions_valid_after (epoch ms) ends every session issued at
// or before it, whatever the sign-in method: set when a platform admin resets the
// user's two-factor authentication (lib/two-factor-reset.js) or password, and when
// the user changes their own password (the current session continues with a
// replacement token issued just after it). Refused with SESSION_ENDED; the change
// itself is the audit row.
//
// A refusal is audited ('auth:session_refused') at most once per session: the session
// id goes into session_refusals with INSERT IGNORE, and only the insert that adds the
// row writes the audit entry.

const crypto = require('crypto');
const { isSsoOnlyUser } = require('./sso-policy');
const { technicianOnlyRefusal } = require('./field-technician');

const AUTH_METHODS = ['microsoft', 'microsoft_unverified', 'password', 'google', 'otp', 'field_otp', 'recovery'];
const SSO_ONLY_METHODS = new Set(['microsoft', 'field_otp', 'recovery']);

const SSO_REQUIRED_SESSION = {
  code: 'SSO_REQUIRED',
  error: 'Your organization requires Microsoft sign-in. Sign in with Microsoft to continue.',
};

const SESSION_ENDED = {
  code: 'SESSION_ENDED',
  error: 'Your session has ended. Sign in again.',
};

// When the session was issued, in ms: the iat_ms claim, or for a token issued before
// that claim existed, the start of its iat second (so a same-second token counts as
// issued before a reset in that second, never after).
function issuedAtMs(decoded) {
  if (Number.isFinite(decoded.iat_ms)) return decoded.iat_ms;
  return (Number(decoded.iat) || 0) * 1000;
}

// The user's sessions_valid_after: from the row the caller already read when it
// carries the column, else one query (e.g. the socket recheck).
async function sessionsValidAfter(db, user) {
  if (user && user.sessions_valid_after !== undefined) return user.sessions_valid_after;
  const row = await db.prepare('SELECT sessions_valid_after FROM users WHERE id = ?').get(user.id);
  return row ? row.sessions_valid_after : null;
}

// The session's id: the sid claim, or for a token issued before sid existed, one
// derived from the user and the token's issue time. /switch-workspace copies it into
// the token it mints, so a session keeps one id however often it switches.
function sessionIdOf(decoded) {
  if (decoded.sid) return String(decoded.sid);
  return crypto.createHash('sha256').update(`${decoded.id}:${decoded.iat}`).digest('hex').slice(0, 32);
}

// Records the refusal once per session; true when this call wrote the row.
async function recordRefusalOnce(db, user, decoded, ip) {
  const sid = sessionIdOf(decoded);
  try {
    const now = Math.floor(Date.now() / 1000);
    // Rows are only needed while the session could still be presented.
    await db.prepare('DELETE FROM session_refusals WHERE expires_at < ?').run(now);
    const r = await db
      .prepare('INSERT IGNORE INTO session_refusals (session_id, user_id, expires_at) VALUES (?, ?, ?)')
      .run(sid, user.id, decoded.exp || now);
    const added = r && (r.affectedRows === 1 || r.changes === 1);
    if (!added) return false;
    const { logActivity } = require('../services/activity'); // lazy: avoids a require cycle
    await logActivity(
      user.id,
      'auth:session_refused',
      `SSO required (sign-in method: ${decoded.auth_method || 'unrecorded'})`,
      null,
      ip || null,
    );
    return true;
  } catch (err) {
    // The refusal stands without its audit row; never let logging decide access.
    console.warn(`[session-policy] could not record a refused session: ${err.message}`);
    return false;
  }
}

// null when the session may be used, else the 401 body (SESSION_ENDED or
// SSO_REQUIRED_SESSION).
// user: { id, role } read from the DB for this request. decoded: the verified JWT.
async function sessionRefusal(db, user, decoded, { ip = null } = {}) {
  if (decoded.recovery) return null;
  const endedAt = await sessionsValidAfter(db, user);
  if (endedAt != null && issuedAtMs(decoded) <= Number(endedAt)) return SESSION_ENDED;
  const method = decoded.auth_method || null;
  if (method === 'microsoft' || method === 'recovery') return null; // allowed everywhere, no query
  if (!(await isSsoOnlyUser(db, user))) return null;
  // A field-OTP session (or a token from before the claim) is kept only while the user
  // is still technician-only: one made org admin, or given a workspace role, since
  // signing in is an SSO-only member like any other.
  if ((method === 'field_otp' || !method) && !(await technicianOnlyRefusal(db, user))) return null;
  await recordRefusalOnce(db, user, decoded, ip);
  return SSO_REQUIRED_SESSION;
}

// Closes open dashboard sockets whose session the rule now refuses (e.g. after an
// organization turns SSO-only on). userIds: limit the check to these users.
// renew: { sid, claims } - sockets of that session take the replacement token's
// claims first, so they stay open (a user's own password change ends their other
// sessions, not this one). Returns how many were closed.
async function closeRefusedSockets(io, db, userIds = null, { renew = null } = {}) {
  if (!io) return 0;
  const only = userIds ? new Set(userIds) : null;
  let closed = 0;
  for (const socket of [...io.of('/dashboard').sockets.values()]) {
    if (!socket.sessionClaims || (only && !only.has(socket.userId))) continue;
    if (renew && socket.userId === renew.claims.id && sessionIdOf(socket.sessionClaims) === renew.sid) {
      socket.sessionClaims = renew.claims;
    }
    try {
      const refusal = await sessionRefusal(db, { id: socket.userId, role: socket.userRole }, socket.sessionClaims);
      if (refusal) {
        // disconnect() (not disconnect(true)): the namespace disconnect is sent after
        // the event, so the client receives session:ended before it is closed.
        socket.emit('session:ended', { code: refusal.code, error: refusal.error });
        socket.disconnect();
        closed++;
      }
    } catch (err) {
      console.warn(`[session-policy] socket recheck failed: ${err.message}`);
    }
  }
  return closed;
}

module.exports = {
  AUTH_METHODS,
  SSO_ONLY_METHODS,
  SSO_REQUIRED_SESSION,
  SESSION_ENDED,
  issuedAtMs,
  sessionIdOf,
  sessionRefusal,
  closeRefusedSockets,
};

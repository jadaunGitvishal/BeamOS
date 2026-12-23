'use strict';

// Short-lived signed URLs for GET /api/devices/:id/screenshot.
//
// An <img src> cannot send an Authorization header, so the device list and device
// detail responses carry a ready-made URL instead (never the session token itself):
//   /api/devices/<id>/screenshot?uid=&sid=&am=&sx=&iat=&exp=&sig=
//     uid  the user          sid  the session id (lib/session-policy.js sessionIdOf)
//     am   the session's sign-in method ('' for a token from before auth_method)
//     sx   the session's end
//     iat  when the session began, epoch ms (lib/session-policy.js issuedAtMs), so a
//          two-factor reset (users.sessions_valid_after) ends the session's links and
//          only those
//     exp  the link's end: 10 minutes, never past sx
// sig = HMAC-SHA256(key, "<deviceId>.<uid>.<sid>.<am>.<sx>.<iat>.<exp>"), key derived
// from the JWT secret with a fixed label (the session-signing key itself is never used).
//
// The link stands for the session it was issued from. On every request the route
// rebuilds that session's claims (sessionClaims) and applies the same rules as any
// session (middleware/auth sessionUserFromClaims: deactivation, forced password
// change, the session rule incl. SSO-only), then the workspace read check. So losing
// workspace access, or the session being refused, ends the link at once.
//
// Fail closed: without a usable secret (empty or the documented placeholder) URLs
// are neither minted nor accepted; callers then fall back to the header form.

const crypto = require('node:crypto');
const config = require('../config');

const TTL_SECONDS = 10 * 60;
const KEY_LABEL = 'beamos:screenshot-url:v1';
// The placeholder shown in docker-compose.example.yml. A deployment that copied it
// verbatim has a publicly known secret.
const PLACEHOLDER_SECRETS = new Set(['set-a-long-random-string']);

// opts.secret, when the key is present (even as undefined/null), overrides the
// configured secret; tests use it. Otherwise config.jwtSecret.
function secretFrom(opts) {
  return opts && Object.prototype.hasOwnProperty.call(opts, 'secret') ? opts.secret : config.jwtSecret;
}

// No argument: checks the configured secret. One argument: checks that value.
function secretUsable(...args) {
  const secret = args.length ? args[0] : config.jwtSecret;
  if (typeof secret !== 'string') return false;
  const s = secret.trim();
  return s.length > 0 && !PLACEHOLDER_SECRETS.has(s);
}

function key(secret) {
  return crypto.createHmac('sha256', secret).update(KEY_LABEL).digest();
}

function signature(secret, deviceId, f) {
  return crypto
    .createHmac('sha256', key(secret))
    .update(`${deviceId}.${f.uid}.${f.sid}.${f.am}.${f.sx}.${f.iat}.${f.exp}`)
    .digest('base64url');
}

// session: { userId, sessionId, authMethod (null for a pre-claim token), sessionExp,
// sessionIssuedAt (ms) }. Returns the signed URL, or null when signing is disabled or
// the session is incomplete.
function signScreenshotUrl(deviceId, session, opts = {}) {
  const secret = secretFrom(opts);
  const now = opts.now ?? Date.now();
  if (!secretUsable(secret) || !deviceId || !session) return null;
  const { userId, sessionId, authMethod, sessionExp, sessionIssuedAt } = session;
  if (!userId || !sessionId || !sessionExp || !Number.isFinite(sessionIssuedAt)) return null;
  const exp = Math.min(Math.floor(now / 1000) + TTL_SECONDS, Number(sessionExp));
  const f = {
    uid: String(userId), sid: String(sessionId), am: authMethod || '', sx: String(sessionExp),
    iat: String(Math.floor(sessionIssuedAt)), exp: String(exp),
  };
  const qs = new URLSearchParams({ ...f, sig: signature(secret, deviceId, f) });
  return `/api/devices/${encodeURIComponent(deviceId)}/screenshot?${qs}`;
}

// True when the query carries signature parameters at all (so the route can tell
// "no credential" from "bad signed URL").
function hasSignedParams(query) {
  return !!(query && ['sig', 'uid', 'exp', 'sid', 'am', 'sx', 'iat'].some((k) => query[k] !== undefined));
}

const NUM = /^\d{1,12}$/;
const MS = /^\d{1,15}$/;
// Returns the claims of the session the link was issued from - { id, sid,
// auth_method?, exp, iat_ms } - when the signature is valid and current, else null.
// A link without iat (minted before it was added) is refused; links last 10 minutes.
function verifyScreenshotSignature(deviceId, query, opts = {}) {
  const secret = secretFrom(opts);
  const now = opts.now ?? Date.now();
  if (!secretUsable(secret) || !query) return null;
  const { uid, sid, am, sx, iat, exp, sig } = query;
  if (![uid, sid, am, sx, iat, exp, sig].every((v) => typeof v === 'string')) return null;
  if (!uid || !sid || !NUM.test(exp) || !NUM.test(sx) || !MS.test(iat)) return null;
  const expN = Number(exp);
  const nowS = Math.floor(now / 1000);
  if (expN <= nowS || expN > nowS + TTL_SECONDS + 60) return null; // expired, or not one we minted
  if (Number(sx) <= nowS) return null; // the session itself has ended
  const expected = Buffer.from(signature(secret, deviceId, { uid, sid, am, sx, iat, exp }));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  const claims = { id: uid, sid, exp: Number(sx), iat_ms: Number(iat) };
  if (am) claims.auth_method = am;
  return claims;
}

module.exports = {
  TTL_SECONDS,
  secretUsable,
  signScreenshotUrl,
  hasSignedParams,
  verifyScreenshotSignature,
};

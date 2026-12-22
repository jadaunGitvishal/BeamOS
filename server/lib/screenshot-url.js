'use strict';

// Short-lived signed URLs for GET /api/devices/:id/screenshot.
//
// An <img src> cannot send an Authorization header, so the device list and device
// detail responses carry a ready-made URL instead:
//   /api/devices/<id>/screenshot?uid=<userId>&exp=<unix seconds>&sig=<base64url>
// sig = HMAC-SHA256(key, "<deviceId>.<userId>.<exp>"), key derived from the JWT
// secret with a fixed label (the session-signing key itself is never used here).
//
// The signature only says WHO asked and until when. The route still loads that
// user and re-runs the normal workspace read check on every request, so removing
// someone's access (or deactivating them) takes effect immediately.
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

function signature(secret, deviceId, userId, exp) {
  return crypto.createHmac('sha256', key(secret)).update(`${deviceId}.${userId}.${exp}`).digest('base64url');
}

// Returns the signed URL, or null when signing is disabled.
function signScreenshotUrl(deviceId, userId, opts = {}) {
  const secret = secretFrom(opts);
  const now = opts.now ?? Date.now();
  if (!secretUsable(secret) || !deviceId || !userId) return null;
  const exp = Math.floor(now / 1000) + TTL_SECONDS;
  const qs = new URLSearchParams({ uid: String(userId), exp: String(exp), sig: signature(secret, deviceId, userId, exp) });
  return `/api/devices/${encodeURIComponent(deviceId)}/screenshot?${qs}`;
}

// True when the query carries signature parameters at all (so the route can tell
// "no credential" from "bad signed URL").
function hasSignedParams(query) {
  return !!(query && (query.sig !== undefined || query.uid !== undefined || query.exp !== undefined));
}

// Returns the signing user's id when the signature is valid and current, else null.
function verifyScreenshotSignature(deviceId, query, opts = {}) {
  const secret = secretFrom(opts);
  const now = opts.now ?? Date.now();
  if (!secretUsable(secret) || !query) return null;
  const { uid, exp, sig } = query;
  if (typeof uid !== 'string' || typeof exp !== 'string' || typeof sig !== 'string') return null;
  if (!uid || !/^\d{1,12}$/.test(exp)) return null;
  const expN = Number(exp);
  const nowS = Math.floor(now / 1000);
  if (expN <= nowS || expN > nowS + TTL_SECONDS + 60) return null; // expired, or not one we minted
  const expected = Buffer.from(signature(secret, deviceId, uid, expN));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return uid;
}

module.exports = {
  TTL_SECONDS,
  secretUsable,
  signScreenshotUrl,
  hasSignedParams,
  verifyScreenshotSignature,
};

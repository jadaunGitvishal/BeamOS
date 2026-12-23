'use strict';

// Failed password sign-ins, counted per account, for POST /api/auth/login. Works on
// top of the per-IP request limit in server.js (10 requests a minute per address).
//
// The account key: 'u:<user id>' when the typed email or mobile number belongs to a
// user, so sign-ins by email and by mobile share one count; otherwise the normalised
// identifier itself ('e:<lower-cased email>' / 'p:<E.164 number>' / 'x:<text>'), so
// unknown identifiers are limited exactly like known ones and the response never
// tells whether an account exists.
//
// Two limits, both over a sliding 15-minute window:
//   - PAIR_LIMIT (5) failures for one account from one IP address: that address is
//     refused for that account;
//   - ACCOUNT_LIMIT (20) failures for one account from all addresses together: the
//     account is refused everywhere. One address can add at most PAIR_LIMIT failures
//     before it is refused, so locking an account out for everyone takes several
//     addresses.
// A refused attempt is not counted, so the lock ends ACCOUNT_WINDOW_MS after the
// failures that caused it. A successful sign-in clears that account's failures from
// that address (in both counts).
//
// In-memory and per server process: the counts reset when the process restarts, and
// with several processes each keeps its own. Same as the per-IP limiter and
// lib/totp-lockout.js.

const WINDOW_MS = 15 * 60 * 1000;
const PAIR_LIMIT = 5;
const ACCOUNT_LIMIT = 20;
const MAX_KEYS = 10000; // prune expired entries when a map grows past this

// account key -> [{ t, ip }]  (every failure for the account, any address)
const failures = new Map();

function recent(key, now) {
  const list = failures.get(key);
  if (!list) return [];
  const fresh = list.filter((f) => now - f.t < WINDOW_MS);
  if (fresh.length) failures.set(key, fresh);
  else failures.delete(key);
  return fresh;
}

function prune(now) {
  if (failures.size <= MAX_KEYS) return;
  for (const key of [...failures.keys()]) recent(key, now);
}

// The account key for a sign-in attempt. user: the matched users row, or null.
// identifier: { kind: 'email' | 'phone' | 'invalid', value }.
function accountKey(user, identifier) {
  if (user && user.id) return `u:${user.id}`;
  const v = String((identifier && identifier.value) || '');
  if (identifier && identifier.kind === 'email') return `e:${v.toLowerCase()}`;
  if (identifier && identifier.kind === 'phone') return `p:${v}`;
  return `x:${v.trim().toLowerCase().slice(0, 64)}`;
}

// Is this account refused from this address right now?
function isLocked(key, ip, now = Date.now()) {
  const list = recent(key, now);
  if (list.length >= ACCOUNT_LIMIT) return true;
  const fromIp = list.filter((f) => f.ip === ip).length;
  return fromIp >= PAIR_LIMIT;
}

function recordFailure(key, ip, now = Date.now()) {
  const list = recent(key, now);
  list.push({ t: now, ip });
  failures.set(key, list);
  prune(now);
}

// A successful sign-in: forget this account's failures from this address.
function recordSuccess(key, ip, now = Date.now()) {
  const rest = recent(key, now).filter((f) => f.ip !== ip);
  if (rest.length) failures.set(key, rest);
  else failures.delete(key);
}

// Tests only.
function _reset() { failures.clear(); }

module.exports = {
  WINDOW_MS,
  PAIR_LIMIT,
  ACCOUNT_LIMIT,
  accountKey,
  isLocked,
  recordFailure,
  recordSuccess,
  _reset,
};

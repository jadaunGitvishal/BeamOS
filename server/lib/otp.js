'use strict';

// One-time codes sent to a mobile number. Two purposes:
//   'login'   sign in with a verified number (POST /api/auth/otp/*, /api/field-auth/*)
//   'verify'  prove that the number on one's own account is theirs (Settings)
//
// Every request adds a row to otp_codes, also when no code is sent (unknown or
// unverified number): such a row holds a code nobody knows. So the reply, the resend
// wait, the limits and a wrong code look the same whether the number exists or not.
//
// A code belongs to the request that asked for it (its id): someone else asking for the
// same number can neither use up its tries nor see it. Rows hold keyed hashes of the
// code, the number and the address, never the values, and are deleted after a day.
// Counts live in the database, so they hold across restarts and server processes.

const crypto = require('crypto');
const config = require('../config');
const { SENDERS } = require('./otp-senders');

const CODE_MS = 5 * 60 * 1000;
const MAX_TRIES = 5;
const RESEND_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PHONE_PER_HOUR = 5;
const ADDRESS_PER_HOUR = 30;
const KEEP_MS = 24 * HOUR_MS;
const LOCK = 'otp_codes';

const isProduction = () => process.env.NODE_ENV === 'production';

// null when OTP is off or usable, else why the server must not start.
function startupProblem() {
  if (!config.otpSender) return null;
  if (!Object.hasOwn(SENDERS, config.otpSender)) {
    return `OTP_SENDER must be one of: ${Object.keys(SENDERS).join(', ')} (or unset)`;
  }
  const sender = SENDERS[config.otpSender];
  if (sender.test && isProduction()) {
    return `OTP_SENDER=${config.otpSender} is for testing only and cannot be used in production`;
  }
  return sender.problem();
}

// The active sender, or null when OTP is off. Checked on every use, not only at startup.
const activeSender = () => (config.otpSender && !startupProblem() ? SENDERS[config.otpSender] : null);
const available = () => activeSender() !== null;
const canSend = (phone) => !!activeSender()?.canSend(phone);

// Is the number on this users row (phone, phone_verified_at, phone_verified_by) verified?
// One verified with a test sender counts only while that sender is in use.
function isVerified(user) {
  if (!user || !user.phone || !user.phone_verified_at) return false;
  const by = SENDERS[user.phone_verified_by];
  return !(by && by.test) || user.phone_verified_by === config.otpSender;
}

const key = crypto.createHash('sha256').update(`${config.jwtSecret}:otp-v1`).digest();
const mac = (...parts) => crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
const phoneHash = (phone) => mac('phone', phone);
const codeHash = (id, code) => mac('code', id, code);

// Asks for a code. deliver=false: record it, send nothing (see above).
// Returns { requestId, sent } - `sent` is a promise of the delivery - or, when over a
// limit, { retryAfter } in seconds.
async function request(db, { purpose, phone, userId = null, ip, deliver }) {
  const sender = activeSender();
  const id = crypto.randomUUID();
  const code = (deliver && sender.makeCode && sender.makeCode()) || String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const now = Date.now();
  const phoneKey = phoneHash(phone);
  const ipKey = mac('ip', ip || '');

  const retryAt = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    // One request at a time, so parallel ones can't all pass the counts.
    const lock = await tx.prepare('SELECT name FROM app_locks WHERE name = ? FOR UPDATE').get(LOCK);
    if (!lock) throw new Error(`app_locks row '${LOCK}' is missing - the startup schema repair should have created it`);
    await tx.prepare('DELETE FROM otp_codes WHERE created_at < ?').run(now - KEEP_MS);
    const own = await tx
      .prepare('SELECT created_at FROM otp_codes WHERE phone_hash = ? AND purpose = ? AND created_at > ? ORDER BY created_at DESC')
      .all(phoneKey, purpose, now - HOUR_MS);
    const address = await tx
      .prepare('SELECT created_at FROM otp_codes WHERE ip_hash = ? AND created_at > ? ORDER BY created_at DESC')
      .all(ipKey, now - HOUR_MS);
    const waits = [0];
    if (own.length) waits.push(Number(own[0].created_at) + RESEND_MS);
    if (own.length >= PHONE_PER_HOUR) waits.push(Number(own[PHONE_PER_HOUR - 1].created_at) + HOUR_MS);
    if (address.length >= ADDRESS_PER_HOUR) waits.push(Number(address[ADDRESS_PER_HOUR - 1].created_at) + HOUR_MS);
    const until = Math.max(...waits);
    if (until > now) return until;
    await tx.prepare(
      `INSERT INTO otp_codes (id, purpose, phone_hash, ip_hash, user_id, code_hash, sender, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, purpose, phoneKey, ipKey, deliver ? userId : null, codeHash(id, code), config.otpSender, now + CODE_MS, now);
    return 0;
  })());
  if (retryAt) return { retryAfter: Math.ceil((retryAt - now) / 1000) };
  return { requestId: id, sent: deliver ? sender.send(phone, code) : Promise.resolve() };
}

// Checks a code. Returns { ok, userId, phoneHash, sender }; userId also for a wrong code
// (for the audit log). ok is true once per code: every step is a conditional UPDATE, so
// neither parallel guesses nor two requests with the right code get past the limits.
async function check(db, { purpose, requestId, code }) {
  const row = typeof requestId === 'string' && requestId.length <= 64
    ? await db.prepare('SELECT * FROM otp_codes WHERE id = ? AND purpose = ?').get(requestId, purpose)
    : null;
  const out = { ok: false, userId: row ? row.user_id : null };
  if (!row || row.sender !== config.otpSender) return out;
  const now = Date.now();
  const tried = await db
    .prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ? AND used_at IS NULL AND attempts < ? AND expires_at > ?')
    .run(row.id, MAX_TRIES, now);
  if (Number(tried.changes) !== 1) return out;
  const given = Buffer.from(codeHash(row.id, String(code)));
  if (!row.user_id || !crypto.timingSafeEqual(given, Buffer.from(row.code_hash))) return out;
  const used = await db.prepare('UPDATE otp_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now, row.id);
  if (Number(used.changes) !== 1) return out;
  // Earlier codes for the same number and purpose are spent as well.
  await db
    .prepare('UPDATE otp_codes SET used_at = ? WHERE phone_hash = ? AND purpose = ? AND used_at IS NULL AND created_at <= ?')
    .run(now, row.phone_hash, purpose, now);
  return { ok: true, userId: row.user_id, phoneHash: row.phone_hash, sender: row.sender };
}

module.exports = {
  CODE_MS, MAX_TRIES, RESEND_MS, PHONE_PER_HOUR, ADDRESS_PER_HOUR,
  startupProblem, available, canSend, isVerified, phoneHash, request, check,
};

'use strict';

// Mobile code sign-in in tests: the dummy sender (lib/otp-senders.js) with a random code,
// set on the in-process config. The code is made per run, never written in a test.

const crypto = require('node:crypto');
const config = require('../../config');

const CODE = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
const WRONG = CODE === '111111' ? '222222' : '111111';
const KEYS = ['otpSender', 'otpDummyCode', 'otpDummyNumbers'];

// Turns it on for `phones` (E.164); returns a function that puts the settings back.
function useDummyOtp(phones = []) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, config[k]]));
  config.otpSender = 'dummy';
  config.otpDummyCode = CODE;
  config.otpDummyNumbers = ['+15005550006', ...phones].join(',');
  return () => Object.assign(config, saved);
}
const allowNumber = (phone) => { config.otpDummyNumbers += `,${phone}`; };

const markVerified = (db, userId, by = 'dummy') =>
  db.prepare('UPDATE users SET phone_verified_at = UNIX_TIMESTAMP(), phone_verified_by = ? WHERE id = ?').run(by, userId);

// Forget the codes asked for so far, and with them the waits and limits.
const clearCodes = (db) => db.prepare('DELETE FROM otp_codes').run();

async function post(base, path, body, token) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text, headers: r.headers };
}

// Asks for a code and signs in with it. app: startInProcessApp's result.
async function otpSignIn(app, phone, { code = CODE, field = false } = {}) {
  await clearCodes(app.db);
  const [send, verify] = field
    ? ['/api/field-auth/send-otp', '/api/field-auth/verify-otp']
    : ['/api/auth/otp/send', '/api/auth/otp/verify'];
  const sent = await post(app.base, send, { phone });
  if (sent.status !== 200) return sent;
  return post(app.base, verify, { request_id: sent.body.request_id, code });
}

module.exports = { CODE, WRONG, useDummyOtp, allowNumber, markVerified, clearCodes, post, otpSignIn };

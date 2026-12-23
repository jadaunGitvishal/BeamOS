'use strict';

// Mobile numbers on user accounts (users.phone): parsing form input, and telling a
// duplicate mobile apart from a duplicate email when the users table's unique keys
// refuse an INSERT / UPDATE.
//
// Numbers are stored in one canonical E.164 form (lib/field-phone.js normalizePhone),
// the same form the password login and the field-technician OTP login look up.
// Numbers are never written to logs or audit rows in full: use lib/mask.js maskPhone.

const config = require('../config');
const { normalizePhone } = require('./field-phone');

const PHONE_REQUIRED = 'Mobile number required';
const PHONE_INVALID = 'Enter a valid mobile number';
const PHONE_IN_USE = 'That mobile number is already used by another account';
const EMAIL_IN_USE = 'A user with that email already exists';

// A country calling code from a form's selector: 1-3 digits, an optional leading "+".
// Missing -> the server default (FIELD_AUTH_DEFAULT_CC). Returns null when malformed.
function countryCodeOf(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return config.fieldAuthDefaultCC;
  const s = String(raw).trim().replace(/^\+/, '');
  return /^[1-9]\d{0,2}$/.test(s) ? s : null;
}

// Only digits, spaces, "()", "-", "." and one leading "+": normalizePhone drops any
// other character, so "98765abc43210" would otherwise pass as a number.
function looksLikePhone(raw) {
  return /^\+?[\d\s().-]+$/.test(String(raw).trim());
}

// Parses a mobile number from a request body.
//   raw: the typed number ("98765 43210", "+44 7911 123456", ...)
//   countryCode: the form's selected country code (used only when the number has no "+")
// Returns { phone } with phone a canonical E.164 string, { phone: null } when the
// field is empty, or { error } when the number or the country code is not valid.
function parsePhone(raw, countryCode) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { phone: null };
  if (typeof raw !== 'string' && typeof raw !== 'number') return { error: PHONE_INVALID };
  if (!looksLikePhone(raw)) return { error: PHONE_INVALID };
  const cc = countryCodeOf(countryCode);
  if (!cc) return { error: PHONE_INVALID };
  const phone = normalizePhone(String(raw), cc);
  return phone ? { phone } : { error: PHONE_INVALID };
}

// Same as parsePhone, but an empty field is an error (required).
function parseRequiredPhone(raw, countryCode) {
  const r = parsePhone(raw, countryCode);
  if (r.error) return r;
  return r.phone ? r : { error: PHONE_REQUIRED };
}

// Which users column a duplicate-key error is about: 'phone', 'email' or null (some
// other key, or not a duplicate-key error). Reads the KEY name only, never the value
// in the message ("Duplicate entry '<value>' for key 'users.phone'"), so an email
// that happens to contain "phone" can't mislead it.
function duplicateKeyField(err) {
  const msg = String((err && err.message) || '');
  let key = null;
  const mysql = msg.match(/for key '([^']+)'/i);
  if (mysql) key = mysql[1];
  else {
    const sqlite = msg.match(/UNIQUE constraint failed: ([\w.,\s]+)/i);
    if (sqlite) key = sqlite[1];
  }
  if (!key) return null;
  if (/phone/i.test(key)) return 'phone';
  if (/email/i.test(key)) return 'email';
  return null;
}

// The 409 body for a duplicate-key error on users, or null when it is not one of ours.
function duplicateUserError(err) {
  const field = duplicateKeyField(err);
  if (field === 'phone') return { error: PHONE_IN_USE, code: 'PHONE_IN_USE' };
  if (field === 'email') return { error: EMAIL_IN_USE, code: 'EMAIL_IN_USE' };
  return null;
}

module.exports = {
  PHONE_REQUIRED,
  PHONE_INVALID,
  PHONE_IN_USE,
  EMAIL_IN_USE,
  countryCodeOf,
  looksLikePhone,
  parsePhone,
  parseRequiredPhone,
  duplicateKeyField,
  duplicateUserError,
};

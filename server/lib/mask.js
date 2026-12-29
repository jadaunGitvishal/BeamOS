'use strict';

// Masking for values that may be recorded (audit rows, logs) but must not be stored in
// full. Pure functions, no I/O.

// A phone number as '***' + its last 3 digits ('+919876543210' -> '***210'). The fixed
// '***' hides the length and the country code; non-digits are ignored. A missing value
// ('' / null / undefined) is 'none'.
function maskPhone(p) {
  return p ? '***' + String(p).replace(/\D/g, '').slice(-3) : 'none';
}

// An email address as its first character + '***' + the domain ('ann@example.com' ->
// 'a***@example.com'). Anything without an "@" is '***'; a missing value is 'none'.
function maskEmail(e) {
  if (!e) return 'none';
  const s = String(e), at = s.lastIndexOf('@');
  return at > 0 ? `${[...s][0]}***${s.slice(at)}` : '***';
}

// Free text (a subject, an error message) with every email address in it masked.
const maskEmailsIn = (text) => String(text).replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, maskEmail);

// A request's address for a log: without the query string (a search can be a name or an email).
const pathForLog = (req) => req.originalUrl.split('?')[0].replace(/%40/g, '@').split('/').map(maskEmailsIn).join('/');

module.exports = { maskPhone, maskEmail, maskEmailsIn, pathForLog };

'use strict';

// Which values are personal data, and how they are saved (docs/encryption.md, section 4d).
// Code uses the plain names (users.email); the database has only:
//
//   <column>_enc     the value encrypted with lib/pii-crypto.js, bound to "table.column"
//   <column>_lookup  the lookup code (emails and phone numbers that are searched for)
//
// Every statement that writes one of these values goes through write(). Reading them:
// lib/pii-read.js.
//
// The columns are created by db/schema.sql. An older database also has the readable columns
// (users.email, ...): scripts/encrypt-existing-pii.js and scripts/remove-readable-pii.js
// convert it, and the server refuses to start until then (lib/pii-key-check.js).
// Sizes: 36 characters of prefix (v1, a key ID of up to 32), then base64 of 28 bytes + the
// longest value at 4 bytes per character.

const { piiCrypto } = require('./pii-crypto');
const { maskEmailsIn, maskPhone } = require('./mask');

// Shown in place of a value that can't be read (lib/pii-read.js). Never saved.
const UNAVAILABLE = '[unavailable]';

const EMAIL = 'VARCHAR(1500)';   // 255 characters -> 1434
// max: the longest value, in characters (maxBytes: in bytes). MySQL can't check it.
// required: every row has a value (NOT NULL).
// verbatim: saved whatever it is, also the text shown for an unreadable value (audit entries).
// silent: shown as no value when it can't be read (a picture's address isn't shown as text).
// number: a number for the code that saves and reads it; null when it can't be read.
const FIELDS = {
  users: {
    email: { enc: EMAIL, max: 255, lookup: 'email', unique: true, required: true },
    name: { enc: EMAIL, max: 255, required: true },
    phone: { enc: 'VARCHAR(255)', max: 32, lookup: 'phone', unique: true },   // 32 -> 244
    scim_user_name: { enc: EMAIL, max: 255 },
    avatar_url: { enc: 'VARCHAR(2800)', max: 500, silent: true },   // 500 -> 2740
  },
  workspace_invites: { email: { enc: EMAIL, max: 255, lookup: 'email', required: true } },
  team_invites: { email: { enc: EMAIL, max: 255, lookup: 'email', required: true } },
  workspaces: {
    billing_contact_email: { enc: EMAIL, max: 255 },
    billing_notes: { enc: 'MEDIUMTEXT', maxBytes: 65535 },   // -> 87,454
  },
  outage_escalations: { recipient_email: { enc: 'VARCHAR(2800)', max: 500, required: true } },
  ticket_escalations: { recipient_email: { enc: 'VARCHAR(2800)', max: 500, required: true } },
  warranty_alerts: { recipient_email: { enc: 'VARCHAR(2800)', max: 500, required: true } },
  // entry_hash is made from the original text of both (lib/activity-chain.js).
  activity_log: {
    details: { enc: 'MEDIUMTEXT', maxBytes: 65535, verbatim: true },   // -> 87,454
    ip_address: { enc: 'VARCHAR(320)', max: 45, verbatim: true },   // -> 314
  },
  // Where a technician was. The pictures themselves: lib/photo-files.js.
  field_visit_photos: {
    latitude: { enc: 'VARCHAR(255)', max: 32, number: true, silent: true },
    longitude: { enc: 'VARCHAR(255)', max: 32, number: true, silent: true },
    gps_accuracy_meters: { enc: 'VARCHAR(255)', max: 32, number: true, silent: true },
    place_name: { enc: EMAIL, max: 255 },
  },
  player_debug_logs: { ip: { enc: 'VARCHAR(320)', max: 45, verbatim: true } },
};

const encOf = (column) => `${column}_enc`;
const lookupOf = (column) => `${column}_lookup`;
const contextOf = (table, column) => `${table}.${column}`;

// [{ column, type, required }] and [{ name, column, unique }] of a table's encrypted columns.
const ascii = (type) => `${type} CHARACTER SET ascii COLLATE ascii_bin`;
function copyColumns(table) {
  return Object.entries(FIELDS[table]).flatMap(([column, f]) => [
    { column: encOf(column), type: ascii(f.enc), required: !!f.required },
    ...(f.lookup ? [{ column: lookupOf(column), type: ascii('CHAR(64)'), required: !!f.required }] : []),
  ]);
}
// A clash on a unique lookup must read as "email" or "phone": lib/user-phone.js
// duplicateKeyField goes by the key's name.
function copyIndexes(table) {
  return Object.entries(FIELDS[table]).filter(([, f]) => f.lookup).map(([column, f]) => ({
    name: `${f.unique ? 'uniq' : 'idx'}_${table}_${lookupOf(column)}`, column: lookupOf(column), unique: !!f.unique,
  }));
}

// The text of a bound value, as MySQL would store it.
// Anything that isn't text or a number is left for encrypt() to refuse.
function asText(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  return typeof value === 'string' ? value.toWellFormed() : value;
}

// The number in the text of a `number` column, or null when it isn't one.
const numberOf = (text) => (text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : null);

// A value that can't be saved: a 400 whose message can be shown. It never contains the value.
class PiiValueError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PiiValueError';
    this.code = code;
    this.status = 400;
    this.expose = true;
  }
}
function requireSavable(column, field, value) {
  if (typeof value !== 'string') return;
  if (!field.verbatim && value.trim() === UNAVAILABLE) {
    throw new PiiValueError('PII_UNAVAILABLE_TEXT', `"${UNAVAILABLE}" is shown for a value that can't be read. Enter the real value to save it.`);
  }
  const { max, maxBytes } = field;
  if (max ? value.length > max && [...value].length > max : Buffer.byteLength(value) > maxBytes) {
    throw new PiiValueError('PII_TOO_LONG', `${column} is too long (at most ${max ? `${max} characters` : `${maxBytes} bytes`})`);
  }
  if (field.number && numberOf(value) === null) throw new PiiValueError('PII_NOT_A_NUMBER', `${column} must be a number`);
}

// The columns and values for one INSERT or UPDATE:
//   const w = write('users', { email, name });
//   `INSERT INTO users (id, ${w.columns}) VALUES (?, ${w.marks})`   run(id, ...w.values)
//   `UPDATE users SET ${w.set} WHERE id = ?`                        run(...w.values, id)
// null clears a value. A value that is too long or can't be encrypted throws, and so does the
// "unavailable" text (a form that sent back what it was shown): nothing is saved.
function write(table, values, pii = piiCrypto()) {
  const out = [];
  for (const [column, given] of Object.entries(values)) {
    const field = FIELDS[table][column];
    if (!field) throw new Error(`${contextOf(table, column)} is not in lib/pii-fields.js`);
    const value = asText(given);
    requireSavable(column, field, value);
    out.push([encOf(column), pii.encrypt(value, contextOf(table, column))]);
    if (field.lookup) out.push([lookupOf(column), pii.lookup(value, field.lookup)]);
  }
  return {
    columns: out.map(([c]) => c).join(', '),
    marks: out.map(() => '?').join(', '),
    set: out.map(([c]) => `${c} = ?`).join(', '),
    values: out.map(([, v]) => v),
  };
}

// A row read with SELECT *, without the encrypted columns: they never go into a response or an export.
const COPIES = new Set(Object.keys(FIELDS).flatMap((t) => copyColumns(t).map((c) => c.column)));
const withoutCopies = (row) => Object.fromEntries(Object.entries(row).filter(([c]) => !COPIES.has(c)));

// For logs: a MySQL error's message, and the statement mysql2 attaches to it, can contain
// values that were being saved. Keeps the code and where it happened, also when another
// error wraps it (AuditUnavailableError). A request body that can't be read: the error carries
// the body, and its message quotes it. Other errors are returned unchanged.
function loggable(err) {
  if (!err || typeof err !== 'object') return err;
  if (err.body !== undefined) return `request body error ${err.type || err.status || 'unknown'}`;
  if (err.sql === undefined && err.sqlMessage === undefined) {
    const cause = loggable(err.cause);
    return cause === err.cause ? err : `${err.stack}\ncaused by: ${cause}`;
  }
  const at = String(err.stack || '').split('\n').filter((l) => /^\s+at /.test(l)).join('\n');
  return `database error ${err.code || err.errno || 'unknown'}${at ? `\n${at}` : ''}`;
}

// The same on one line, for "... failed: <reason>": also masks emails and phone numbers (a provider can quote one).
function logReason(err) {
  const l = loggable(err);
  return typeof l === 'string' ? l.split('\n')[0] : maskEmailsIn((l && l.message) || l).replace(/\+?\d[\d ()-]{6,}\d/g, maskPhone);
}

module.exports = { UNAVAILABLE, FIELDS, asText, numberOf, encOf, lookupOf, contextOf, copyColumns, copyIndexes, write, withoutCopies, loggable, logReason };

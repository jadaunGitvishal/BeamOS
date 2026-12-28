'use strict';

// Which columns hold personal data, and how their encrypted copies are written
// (docs/encryption.md, section 4d). The copies sit NEXT TO the readable values:
//
//   <column>_enc     the value encrypted with lib/pii-crypto.js, bound to "table.column"
//   <column>_lookup  the lookup code (emails and phone numbers that are searched for)
//
// Every statement that writes one of these columns goes through write(), so the value and
// its copies are always written together. Nothing reads the copies yet.
//
// The columns are created by db/schema.sql (new databases) and lib/schema-check.js
// (existing ones). Sizes: 36 characters of prefix (v1, a key ID of up to 32), then base64 of
// 28 bytes + the longest value at 4 bytes per character.

const { piiCrypto } = require('./pii-crypto');

const EMAIL = 'VARCHAR(1500)';   // 255 characters -> 1434
const FIELDS = {
  users: {
    email: { enc: EMAIL, lookup: 'email', unique: true },
    name: { enc: EMAIL },
    phone: { enc: 'VARCHAR(255)', lookup: 'phone', unique: true },   // 32 -> 244
    scim_user_name: { enc: EMAIL },
    avatar_url: { enc: 'VARCHAR(2800)' },   // 500 -> 2740
  },
  workspace_invites: { email: { enc: EMAIL, lookup: 'email' } },
  team_invites: { email: { enc: EMAIL, lookup: 'email' } },
  workspaces: {
    billing_contact_email: { enc: EMAIL },
    billing_notes: { enc: 'MEDIUMTEXT' },   // TEXT, 65,535 bytes -> 87,454
  },
  outage_escalations: { recipient_email: { enc: 'VARCHAR(2800)' } },
  ticket_escalations: { recipient_email: { enc: 'VARCHAR(2800)' } },
  warranty_alerts: { recipient_email: { enc: 'VARCHAR(2800)' } },
};

const encOf = (column) => `${column}_enc`;
const lookupOf = (column) => `${column}_lookup`;
const contextOf = (table, column) => `${table}.${column}`;

// [{ column, type }] and [{ name, column, unique }] of a table's copies, for the schema repair.
const ascii = (type) => `${type} CHARACTER SET ascii COLLATE ascii_bin NULL`;
function copyColumns(table) {
  return Object.entries(FIELDS[table]).flatMap(([column, f]) => [
    { column: encOf(column), type: ascii(f.enc) },
    ...(f.lookup ? [{ column: lookupOf(column), type: ascii('CHAR(64)') }] : []),
  ]);
}
// A clash on a unique lookup must read as "email" or "phone": lib/user-phone.js
// duplicateKeyField goes by the key's name.
function copyIndexes(table) {
  return Object.entries(FIELDS[table]).filter(([, f]) => f.lookup).map(([column, f]) => ({
    name: `${f.unique ? 'uniq' : 'idx'}_${table}_${lookupOf(column)}`, column: lookupOf(column), unique: !!f.unique,
  }));
}

// The text MySQL will store for a bound value, so that the copy is of exactly that.
// Anything that isn't text or a number is left for encrypt() to refuse.
function asText(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  return typeof value === 'string' ? value.toWellFormed() : value;
}

// The columns and values for one INSERT or UPDATE, copies included:
//   const w = write('users', { email, name });
//   `INSERT INTO users (id, ${w.columns}) VALUES (?, ${w.marks})`   run(id, ...w.values)
//   `UPDATE users SET ${w.set} WHERE id = ?`                        run(...w.values, id)
// Clearing a value (null) clears its copies. Without PII keys only the given columns are
// written, as they are. With keys, a value that can't be encrypted throws: nothing is saved.
function write(table, values, pii = piiCrypto()) {
  const out = [];
  for (const [column, given] of Object.entries(values)) {
    const field = FIELDS[table][column];
    if (!field) throw new Error(`${contextOf(table, column)} is not in lib/pii-fields.js`);
    if (!pii.configured) { out.push([column, given]); continue; }
    const value = asText(given);
    out.push([column, value], [encOf(column), pii.encrypt(value, contextOf(table, column))]);
    if (field.lookup) out.push([lookupOf(column), pii.lookup(value, field.lookup)]);
  }
  return {
    columns: out.map(([c]) => c).join(', '),
    marks: out.map(() => '?').join(', '),
    set: out.map(([c]) => `${c} = ?`).join(', '),
    values: out.map(([, v]) => v),
  };
}

// A row read with SELECT *, without the copies: they never go into a response or an export.
const COPIES = new Set(Object.keys(FIELDS).flatMap((t) => copyColumns(t).map((c) => c.column)));
const withoutCopies = (row) => Object.fromEntries(Object.entries(row).filter(([c]) => !COPIES.has(c)));

// For logs: a MySQL error's message, and the statement mysql2 attaches to it, contain the
// values that were being saved. Keeps the code and where it happened, also when another
// error wraps it (AuditUnavailableError). Other errors are returned unchanged.
function loggable(err) {
  if (!err) return err;
  if (err.sql === undefined && err.sqlMessage === undefined) {
    const cause = loggable(err.cause);
    return cause === err.cause ? err : `${err.stack}\ncaused by: ${cause}`;
  }
  const at = String(err.stack || '').split('\n').filter((l) => /^\s+at /.test(l)).join('\n');
  return `database error ${err.code || err.errno || 'unknown'}${at ? `\n${at}` : ''}`;
}

module.exports = { FIELDS, encOf, lookupOf, contextOf, copyColumns, copyIndexes, write, withoutCopies, loggable };

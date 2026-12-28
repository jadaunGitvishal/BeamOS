'use strict';

// Reading personal data (docs/encryption.md, section 4d). With PII keys set, every read goes
// through this module and uses only the encrypted copies and the lookup codes; without
// keys, the readable columns, as before. The columns are in lib/pii-fields.js.
//
//   const rows = open(await db.prepare(
//     `SELECT o.id, ${pick('users', 'u', ['name', ['email', 'owner_email']])} FROM ...`).all());
//   const by = where('users.email', email);
//   openRow('users', await db.prepare(`SELECT * FROM users WHERE ${by.sql}`).get(by.param));
//
// A copy that is missing or can't be decrypted never falls back to the readable value:
// the value becomes UNAVAILABLE, and only the table, column and row ID are logged. Code
// that can't work without the value uses needReadable() (a clear 503), text for the audit
// log uses nameFor(), and mail goes only to recipients().
//
// Build the SQL when it is needed, not when a module loads: the keys are read on first use.

const { FIELDS, encOf, lookupOf, contextOf, withoutCopies, UNAVAILABLE } = require('./pii-fields');
const { piiCrypto, PiiCryptoError } = require('./pii-crypto');

class PiiUnavailableError extends Error {
  constructor() {
    super("This account's saved details can't be read at the moment. Contact your administrator.");
    this.name = 'PiiUnavailableError';
    this.code = 'PII_UNAVAILABLE';
    this.status = 503;
    this.expose = true;
  }
}

const isBlank = (v) => v === null || v === undefined;
const isUnavailable = (v) => v === UNAVAILABLE;

// Each value once per process, so that a list opened often doesn't fill the log.
const logged = new Set();
function report(table, column, id, reason) {
  const at = `${contextOf(table, column)} ${id}`;
  if (logged.has(at)) return;
  if (logged.size >= 10000) logged.clear();
  logged.add(at);
  console.error(`[pii] ${contextOf(table, column)} of row ${id} can't be read: ${reason}`);
}

// One value from its copy. code: the stored lookup code, for a column that has one.
function reveal(pii, table, column, id, enc, code) {
  const field = FIELDS[table][column], shown = field.silent ? null : UNAVAILABLE;
  if (isBlank(enc)) {
    // A required value, or one with a lookup code, must have a copy.
    if (!field.required && isBlank(code)) return null;
    report(table, column, id, 'the encrypted copy is missing');
    return shown;
  }
  try {
    return pii.decrypt(enc, contextOf(table, column));
  } catch (e) {
    if (!(e instanceof PiiCryptoError)) throw e;
    report(table, column, id, e.code);
    return shown;
  }
}

// ---- SQL ------------------------------------------------------------------

// The columns of `table` for a SELECT list; alias '' for none. columns: 'email' or
// ['email', 'owner_email'] (AS). With keys the names say what they are, for open().
const HELPER = '_pii:';
function pick(table, alias, columns) {
  const at = alias ? `${alias}.` : '';
  const { configured } = piiCrypto();
  const out = [];
  for (const c of columns) {
    const [column, as] = Array.isArray(c) ? c : [c, c];
    const field = FIELDS[table][column];
    if (!field) throw new Error(`${contextOf(table, column)} is not in lib/pii-fields.js`);
    if (!configured) { out.push(`${at}${column}${as === column ? '' : ` AS ${as}`}`); continue; }
    const helper = (kind) => `\`${HELPER}${kind}:${alias}:${table}:${column}:${as}\``;
    out.push(`${at}${encOf(column)} AS ${helper('enc')}`);
    if (field.lookup) out.push(`${at}${lookupOf(column)} AS ${helper('code')}`);
  }
  if (configured) out.push(`${at}id AS \`${HELPER}id:${alias}\``);
  return out.join(', ');
}

// { sql, param } to find rows by an email or phone number: where('users.email', v, 'u').
// Text that can't be an email or a number finds nothing.
function where(field, value, alias = '') {
  const [table, column] = field.split('.');
  const at = alias ? `${alias}.` : '';
  const pii = piiCrypto();
  if (!pii.configured) return { sql: `${at}${column} = ?`, param: value };
  let code = null;
  try {
    code = pii.lookup(value, FIELDS[table][column].lookup);
  } catch (e) {
    if (!(e instanceof PiiCryptoError) || e.code !== 'PII_BAD_INPUT') throw e;
  }
  return { sql: `${at}${lookupOf(column)} = ?`, param: code };
}

// ---- rows -----------------------------------------------------------------

function openOne(row) {
  const keys = Object.keys(row);
  if (!keys.some((k) => k.startsWith(HELPER))) return row;
  const pii = piiCrypto(), out = {};
  for (const key of keys) {
    if (!key.startsWith(HELPER)) { out[key] = row[key]; continue; }
    const [, kind, alias, table, column, as] = key.split(':');
    if (kind !== 'enc') continue;
    const id = row[`${HELPER}id:${alias}`];
    // No such row (LEFT JOIN): every value is null.
    out[as] = isBlank(id) ? null : reveal(pii, table, column, id, row[key], row[`${HELPER}code:${alias}:${table}:${column}:${as}`]);
  }
  return out;
}

// Rows (or one row, or none) read with pick(), with the values under their own names.
function open(rows) {
  if (!rows) return rows;
  return Array.isArray(rows) ? rows.map(openOne) : openOne(rows);
}

// A row read with SELECT *: the readable values are replaced, the copies removed.
function openRow(table, row) {
  if (!row) return row;
  const pii = piiCrypto();
  if (!pii.configured) return row;
  const out = withoutCopies(row);
  for (const [column, field] of Object.entries(FIELDS[table])) {
    out[column] = reveal(pii, table, column, row.id, row[encOf(column)], field.lookup && row[lookupOf(column)]);
  }
  return out;
}

// ---- unavailable values ---------------------------------------------------

// Stops (503) when one of these values can't be read. Returns the row.
function needReadable(row, ...columns) {
  if (row && columns.some((c) => isUnavailable(row[c]))) throw new PiiUnavailableError();
  return row;
}

// The value for the audit log, or "user <id>" when it can't be read.
const nameFor = (value, id) => (isUnavailable(value) ? `user ${id}` : value);

// A user's email for an audit row. undefined when there is no such user.
async function emailForAudit(db, userId) {
  const row = open(await db.prepare(`SELECT id, ${pick('users', '', ['email'])} FROM users WHERE id = ?`).get(userId));
  return row && nameFor(row.email, row.id);
}

// The rows mail can be sent to: a readable email, each address once.
function recipients(rows) {
  const seen = new Set();
  return rows.filter(({ email }) => {
    const key = isBlank(email) || isUnavailable(email) ? '' : email.toLowerCase();
    return key && !seen.has(key) && seen.add(key);
  });
}

module.exports = {
  UNAVAILABLE, PiiUnavailableError, isUnavailable, pick, where, open, openRow, needReadable, nameFor, emailForAudit, recipients,
};

'use strict';

// Test rows with personal data. Tests give and compare plain values; the database has them
// only encrypted (lib/pii-fields.js). Works with the real MySQL `db` (await it) and with an
// in-memory better-sqlite3 stand-in (synchronous).

// Loaded on first use: the libraries load config.js, and a test may still be setting its
// environment when it loads this file.
const fields = () => require('../../lib/pii-fields');
const openRow = (...a) => require('../../lib/pii-read').openRow(...a);
const where = (...a) => require('../../lib/pii-read').where(...a);

const split = (table, row) => {
  const personal = {}, plain = {};
  for (const [c, v] of Object.entries(row)) (fields().FIELDS[table][c] ? personal : plain)[c] = v;
  return { plain, personal: fields().write(table, personal) };
};

// insertRow(db, 'users', { id, email, role, ... }): the plain names, encrypted where needed.
// A user without a name gets an empty one.
function insertRow(db, table, row) {
  const { plain, personal } = split(table, table === 'users' ? { name: '', ...row } : row);
  const columns = [...Object.keys(plain), ...(personal.columns ? [personal.columns] : [])];
  const marks = [...Object.keys(plain).map(() => '?'), ...(personal.marks ? [personal.marks] : [])];
  return db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${marks.join(', ')})`).run(...Object.values(plain), ...personal.values);
}
const insertUser = (db, row) => insertRow(db, 'users', row);

// updateUser(db, id, { phone: null }): personal data only.
function updateUser(db, id, values) {
  const w = fields().write('users', values);
  return db.prepare(`UPDATE users SET ${w.set} WHERE id = ?`).run(...w.values, id);
}

// For a test's own SQL: 'WHERE email_lookup = ?', emailCode(email).
const emailCode = (email) => where('users.email', email).param;
const phoneCode = (phone) => where('users.phone', phone).param;

// Whole users rows with the plain names. db: MySQL only.
const userById = async (db, id) => openRow('users', await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
const userByEmail = async (db, email) => {
  const by = where('users.email', email);
  return openRow('users', await db.prepare(`SELECT * FROM users WHERE ${by.sql}`).get(by.param));
};
// The rows whose email passes test(email): an encrypted email can't be found with LIKE.
const usersWhereEmail = async (db, test) => (await db.prepare('SELECT * FROM users').all()).map((r) => openRow('users', r)).filter((u) => test(u.email));

// Audit entries in ID order, whole rows with the plain details and ip_address.
//   readAudit(db, 'action = ?', ['x'], 'the details')   or a test: (details) => details.includes('y')
// Encrypted details can't be compared in SQL. A row without details never passes the test.
async function readAudit(db, sql = '1 = 1', params = [], details = null) {
  const rows = (await db.prepare(`SELECT * FROM activity_log WHERE ${sql} ORDER BY id`).all(...params)).map((r) => openRow('activity_log', r));
  if (details === null) return rows;
  return rows.filter((r) => r.details !== null && (typeof details === 'string' ? r.details === details : details(r.details)));
}

// The encrypted columns of a table, for a stand-in's CREATE TABLE.
const sqliteColumns = (table) => fields().copyColumns(table).map((c) => `${c.column} TEXT${c.required ? ' NOT NULL' : ''}${/^(email|phone)_lookup$/.test(c.column) && table === 'users' ? ' UNIQUE' : ''}`).join(', ');

module.exports = { insertRow, insertUser, updateUser, userById, userByEmail, usersWhereEmail, readAudit, sqliteColumns, openRow, emailCode, phoneCode };

'use strict';

// Fills in and checks the encrypted copies of rows that already exist (lib/pii-fields.js).
// Used by scripts/encrypt-existing-pii.js and scripts/verify-pii-copies.js, and by the
// startup check (countMissing). Only these compare the copies with the readable values.
//
// The readable value is the truth: a copy that is missing, different or unreadable is made
// again from it. Results hold counts and row IDs only, never a value.

const { FIELDS, encOf, lookupOf, contextOf } = require('./pii-fields');
const { PiiCryptoError } = require('./pii-crypto');
const { isDuplicateKeyError } = require('./outage-format');

const isBlank = (v) => v === null || v === undefined;
const columnsOf = (table) => Object.entries(FIELDS[table]).flatMap(([c, f]) => [c, encOf(c), ...(f.lookup ? [lookupOf(c)] : [])]);

// What to select for those columns. A database that no server of this version has started on
// can lack some: they read as NULL. null when the table itself isn't there.
async function selectOf(db, table) {
  const there = new Set((await db.prepare(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
  ).all(table)).map((c) => c.name));
  return there.size ? columnsOf(table).map((c) => (there.has(c) ? c : `NULL AS ${c}`)) : null;
}

// How many readable values have no encrypted copy or no lookup code, by column. Only looks
// at whether the readable column is NULL. {} when nothing is missing.
async function countMissing(db) {
  const missing = {};
  for (const [table, fields] of Object.entries(FIELDS)) {
    const sums = Object.entries(fields).map(([c, f]) => (
      `SUM(${c} IS NOT NULL AND (${encOf(c)} IS NULL${f.lookup ? ` OR ${lookupOf(c)} IS NULL` : ''})) AS ${c}`));
    const row = await db.prepare(`SELECT ${sums.join(', ')} FROM ${table}`).get();
    for (const c of Object.keys(fields)) if (Number(row[c])) missing[contextOf(table, c)] = Number(row[c]);
  }
  return missing;
}

// The lookup code, or null for a value that can't have one (an old number that isn't valid).
function lookupOrNull(pii, value, type) {
  if (isBlank(value)) return null;
  try {
    return pii.lookup(value, type);
  } catch (e) {
    if (e instanceof PiiCryptoError && e.code === 'PII_BAD_INPUT') return null;
    throw e;
  }
}

// What is wrong with a row's copies: [{ column, kind }], and `set`: the columns to write.
//   missing | different | unreadable | no_code (the value can't have a lookup code)
function inspect(pii, table, row) {
  const problems = [], set = {};
  for (const [column, field] of Object.entries(FIELDS[table])) {
    const value = isBlank(row[column]) ? null : String(row[column]);
    const enc = encOf(column);
    let kind = null;
    if (isBlank(row[enc])) kind = value === null ? null : 'missing';
    else {
      try {
        if (pii.decrypt(row[enc], contextOf(table, column)) !== value) kind = 'different';
      } catch (e) {
        if (!(e instanceof PiiCryptoError)) throw e;
        kind = 'unreadable';
      }
    }
    if (kind) {
      problems.push({ column: enc, kind });
      set[enc] = pii.encrypt(value, contextOf(table, column));
    }
    if (!field.lookup) continue;
    const lookup = lookupOf(column), stored = isBlank(row[lookup]) ? null : row[lookup];
    const code = lookupOrNull(pii, value, field.lookup);
    if (value !== null && code === null) problems.push({ column: lookup, kind: 'no_code' });
    else if (stored !== code) problems.push({ column: lookup, kind: stored === null ? 'missing' : 'different' });
    if (stored !== code) set[lookup] = code;
  }
  return { problems, set };
}

// Every row of a table in ID order, a batch at a time.
async function* batches(db, table, columns, size) {
  let last = null;
  for (;;) {
    const rows = await db.prepare(
      `SELECT id, ${columns.join(', ')} FROM ${table}${last === null ? '' : ' WHERE id > ?'} ORDER BY id LIMIT ${Number(size)}`,
    ).all(...(last === null ? [] : [last]));
    if (rows.length) yield rows;
    if (rows.length < size) return;
    last = rows[rows.length - 1].id;
  }
}

// IDs of users whose email or number gives the same code as another user's.
async function clashingUsers(db, pii, size) {
  const byCode = new Map(), clashes = new Set();
  const unique = Object.entries(FIELDS.users).filter(([, f]) => f.unique);
  for await (const rows of batches(db, 'users', await selectOf(db, 'users'), size)) {
    for (const row of rows) {
      for (const [column, field] of unique) {
        const code = lookupOrNull(pii, row[column], field.lookup);
        if (code === null) continue;
        const key = `${column}:${code}`;
        if (byCode.has(key)) clashes.add(byCode.get(key)).add(row.id);
        else byCode.set(key, row.id);
      }
    }
  }
  return clashes;
}

// apply: false counts what would be written; true writes it, one short transaction per row
// with the row locked, so a running server's own save is never overwritten with older data.
// stopped(): checked before every row. Running again continues with what is left.
async function encryptExisting(db, pii, { apply = false, batchSize = 200, stopped = () => false, onBatch = () => {} } = {}) {
  const result = { tables: {}, outerSpaces: 0, nonAscii: 0, noCode: [], clashes: await clashingUsers(db, pii, batchSize), written: 0, stopped: false };
  for (const table of Object.keys(FIELDS)) {
    const t = result.tables[table] = { rows: 0, toWrite: 0, written: 0 };
    const select = await selectOf(db, table);
    if (!select) continue;
    for await (const rows of batches(db, table, select, batchSize)) {
      for (const row of rows) {
        if (stopped()) { result.stopped = true; return result; }
        t.rows++;
        for (const [column, field] of Object.entries(FIELDS[table])) {
          if (field.lookup !== 'email' || isBlank(row[column])) continue;
          if (row[column] !== row[column].trim()) result.outerSpaces++;
          if (/[^\x00-\x7f]/.test(row[column])) result.nonAscii++;
        }
        const { problems, set } = inspect(pii, table, row);
        if (problems.some((p) => p.kind === 'no_code')) result.noCode.push(`${table} ${row.id}`);
        if (!Object.keys(set).length || (table === 'users' && result.clashes.has(row.id))) continue;
        t.toWrite++;
        if (!apply) continue;
        try {
          if (await fixRow(db, pii, table, columnsOf(table), row.id)) { t.written++; result.written++; }
        } catch (e) {
          // Someone saved the same email or number while this ran.
          if (table !== 'users' || !isDuplicateKeyError(e)) throw e;
          result.clashes.add(row.id);
        }
      }
      onBatch(table, t);
    }
  }
  return result;
}

// updated_at isn't touched: nothing about the row's data has changed.
const fixRow = (db, pii, table, columns, id) => db.retryOnDeadlock(() => db.transaction(async (tx) => {
  const row = await tx.prepare(`SELECT ${columns.join(', ')} FROM ${table} WHERE id = ? FOR UPDATE`).get(id);
  if (!row) return false;
  const names = Object.entries(inspect(pii, table, row).set);
  if (!names.length) return false;
  await tx.prepare(`UPDATE ${table} SET ${names.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...names.map(([, v]) => v), id);
  return true;
})());

// Checks every copy. problems: { "table.column": { missing: [ids], different, unreadable, no_code } }
async function verifyCopies(db, pii, { batchSize = 500 } = {}) {
  const result = { rows: 0, values: 0, bad: 0, problems: {} };
  for (const table of Object.keys(FIELDS)) {
    for await (const rows of batches(db, table, columnsOf(table), batchSize)) {
      for (const row of rows) {
        result.rows++;
        result.values += Object.keys(FIELDS[table]).filter((c) => !isBlank(row[c])).length;
        for (const { column, kind } of inspect(pii, table, row).problems) {
          const at = result.problems[contextOf(table, column)] ||= {};
          (at[kind] ||= []).push(row.id);
          result.bad++;
        }
      }
    }
  }
  return result;
}

module.exports = { countMissing, encryptExisting, verifyCopies };

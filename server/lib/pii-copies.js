'use strict';

// Converts an older database, which has personal data in readable columns (users.email, ...),
// and checks the encrypted values of any database. Used by scripts/encrypt-existing-pii.js,
// scripts/verify-pii-copies.js, scripts/remove-readable-pii.js and the startup check
// (readableColumns). Only this file still uses the readable columns.
//
// While a readable column exists, it is the truth: an encrypted value that is missing,
// different or unreadable is made again from it. A column that is gone is never touched.
// Results hold counts and row IDs only, never a value.

const { FIELDS, encOf, lookupOf, contextOf } = require('./pii-fields');
const { PiiCryptoError } = require('./pii-crypto');
const { isDuplicateKeyError } = require('./outage-format');

const isBlank = (v) => v === null || v === undefined;

// { table: Set of its columns }, for the tables with personal data that exist.
async function tableColumns(db) {
  const tables = Object.keys(FIELDS), out = {};
  const rows = await db.prepare(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tables.map(() => '?').join(', ')})`,
  ).all(...tables);
  for (const { t, c } of rows) (out[t] ||= new Set()).add(c);
  return out;
}

// { table: [columns] } still readable in this database. {} when none is.
async function readableColumns(db) {
  const there = await tableColumns(db), out = {};
  for (const [table, fields] of Object.entries(FIELDS)) {
    const left = Object.keys(fields).filter((c) => there[table] && there[table].has(c));
    if (left.length) out[table] = left;
  }
  return out;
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

// What is wrong with a row's encrypted values: [{ column, kind }], and `set`: the columns to
// write, for those with a readable column (`readable`). `values`: how many the row has.
//   missing | different | unreadable | no_code (the value can't have a lookup code)
function inspect(pii, table, row, readable) {
  const problems = [], set = {};
  let values = 0;
  for (const [column, field] of Object.entries(FIELDS[table])) {
    const enc = encOf(column), lookup = lookupOf(column);
    const fromReadable = readable.includes(column);
    const stored = isBlank(row[enc]) ? null : row[enc];
    let value = null, kind = null;
    if (stored !== null) {
      try { value = pii.decrypt(stored, contextOf(table, column)); } catch (e) {
        if (!(e instanceof PiiCryptoError)) throw e;
        kind = 'unreadable';
      }
    }
    if (fromReadable) {
      const truth = isBlank(row[column]) ? null : String(row[column]);
      if (stored === null) kind = truth === null ? null : 'missing';
      else if (!kind && value !== truth) kind = 'different';
      value = truth;
      if (kind) set[enc] = pii.encrypt(value, contextOf(table, column));
    } else if (stored === null && (field.required || (field.lookup && !isBlank(row[lookup])))) kind = 'missing';
    if (value !== null || stored !== null) values++;
    if (kind) problems.push({ column: enc, kind });
    if (!field.lookup || (!fromReadable && kind)) continue;   // nothing to compare the code with
    const now = isBlank(row[lookup]) ? null : row[lookup], code = lookupOrNull(pii, value, field.lookup);
    if (value !== null && code === null) problems.push({ column: lookup, kind: 'no_code' });
    else if (now !== code) problems.push({ column: lookup, kind: now === null ? 'missing' : 'different' });
    if (now !== code && fromReadable) set[lookup] = code;
  }
  return { problems, set, values };
}

// What to select for inspect(). A database that no server with encryption has started on lacks
// the encrypted columns: they read as NULL.
const selectOf = (table, there, columns = Object.keys(FIELDS[table])) => columns.flatMap((c) => [
  ...(there.has(c) ? [c] : []),
  ...[encOf(c), ...(FIELDS[table][c].lookup ? [lookupOf(c)] : [])].map((x) => (there.has(x) ? x : `NULL AS ${x}`)),
]);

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

// IDs of users whose readable email or number gives the same code as another user's.
async function clashingUsers(db, pii, readable, size) {
  const byCode = new Map(), clashes = new Set();
  const unique = Object.entries(FIELDS.users).filter(([c, f]) => f.unique && readable.includes(c));
  if (!unique.length) return clashes;
  for await (const rows of batches(db, 'users', unique.map(([c]) => c), size)) {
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

// Tables without readable columns are left alone (they are converted already).
// apply: false counts what would be written; true writes it, one short transaction per row
// with the row locked, so a running server's own save is never overwritten with older data.
// stopped(): checked before every row. Running again continues with what is left.
async function encryptExisting(db, pii, { apply = false, batchSize = 200, stopped = () => false, onBatch = () => {} } = {}) {
  const readable = await readableColumns(db), there = await tableColumns(db);
  const result = {
    tables: {}, outerSpaces: 0, nonAscii: 0, noCode: [], written: 0, stopped: false,
    clashes: await clashingUsers(db, pii, readable.users || [], batchSize),
  };
  for (const [table, columns] of Object.entries(readable)) {
    const t = result.tables[table] = { rows: 0, toWrite: 0, written: 0 };
    const select = selectOf(table, there[table]);
    for await (const rows of batches(db, table, select, batchSize)) {
      for (const row of rows) {
        if (stopped()) { result.stopped = true; return result; }
        t.rows++;
        for (const column of columns) {
          if (FIELDS[table][column].lookup !== 'email' || isBlank(row[column])) continue;
          if (row[column] !== row[column].trim()) result.outerSpaces++;
          if (/[^\x00-\x7f]/.test(row[column])) result.nonAscii++;
        }
        const { problems, set } = inspect(pii, table, row, columns);
        if (problems.some((p) => p.kind === 'no_code')) result.noCode.push(`${table} ${row.id}`);
        if (!Object.keys(set).length || (table === 'users' && result.clashes.has(row.id))) continue;
        t.toWrite++;
        if (!apply) continue;
        try {
          if (await fixRow(db, pii, table, select, columns, row.id)) { t.written++; result.written++; }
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
const fixRow = (db, pii, table, select, readable, id) => db.retryOnDeadlock(() => db.transaction(async (tx) => {
  const row = await tx.prepare(`SELECT ${select.join(', ')} FROM ${table} WHERE id = ? FOR UPDATE`).get(id);
  if (!row) return false;
  const names = Object.entries(inspect(pii, table, row, readable).set);
  if (!names.length) return false;
  await tx.prepare(`UPDATE ${table} SET ${names.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...names.map(([, v]) => v), id);
  return true;
})());

// Decrypts every value and works out every lookup code again from it. While a readable
// column exists, the values are also compared with it. tables: only these.
// problems: { "table.column": { missing: [ids], different, unreadable, no_code } }
async function verifyCopies(db, pii, { batchSize = 500, tables = Object.keys(FIELDS) } = {}) {
  const result = { rows: 0, values: 0, bad: 0, problems: {}, readable: await readableColumns(db) };
  const there = await tableColumns(db);
  for (const table of tables) {
    if (!there[table]) throw new Error(`the table ${table} is missing`);
    const readable = result.readable[table] || [];
    for await (const rows of batches(db, table, selectOf(table, there[table]), batchSize)) {
      for (const row of rows) {
        const { problems, values } = inspect(pii, table, row, readable);
        result.rows++;
        result.values += values;
        for (const { column, kind } of problems) {
          const at = result.problems[contextOf(table, column)] ||= {};
          (at[kind] ||= []).push(row.id);
          result.bad++;
        }
      }
    }
  }
  return result;
}

module.exports = { batches, readableColumns, encryptExisting, verifyCopies };

'use strict';

// Converts an older database, which has personal data in readable columns (users.email, ...),
// and checks the encrypted values of any database. Used by scripts/encrypt-existing-pii.js,
// scripts/verify-pii-copies.js, scripts/remove-readable-pii.js and the startup check
// (readableColumns). Only this file still uses the readable columns.
//
// While a readable column exists, it is the truth: an encrypted value that is missing,
// different or unreadable is made again from it. A column that is gone is never touched.
// Results hold counts and row IDs only, never a value. The audit log can be very large: rows
// are read in batches, and at most MAX_IDS row IDs are kept per problem.

const { FIELDS, encOf, lookupOf, contextOf, numberOf } = require('./pii-fields');
const { PiiCryptoError } = require('./pii-crypto');
const { isDuplicateKeyError } = require('./outage-format');

const MAX_IDS = 100;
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
      if (field.number && !kind && numberOf(value) === null) kind = 'unreadable';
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
// apply: false counts what would be written; true writes it with the rows locked, so a
// running server's own save is never overwritten with older data. A batch of rows is one
// short transaction; users are changed one by one, because one of them can clash.
// stopped(): checked before every batch, and before every user. Running again continues with
// what is left. onProgress(table, rows): after every batch.
async function encryptExisting(db, pii, { apply = false, batchSize = 200, stopped = () => false, onProgress = () => {} } = {}) {
  const readable = await readableColumns(db), there = await tableColumns(db);
  const result = {
    tables: {}, outerSpaces: 0, nonAscii: 0, noCode: [], written: 0, stopped: false,
    clashes: await clashingUsers(db, pii, readable.users || [], batchSize),
  };
  for (const [table, columns] of Object.entries(readable)) {
    const t = result.tables[table] = { rows: 0, toWrite: 0, written: 0 };
    const select = selectOf(table, there[table]);
    const emails = columns.filter((c) => FIELDS[table][c].lookup === 'email');
    for await (const rows of batches(db, table, select, batchSize)) {
      if (stopped()) { result.stopped = true; return result; }
      if (table !== 'users') {
        const written = apply ? await fixRows(db, pii, table, select, columns, rows.map((r) => r.id)) : 0;
        t.written += written;
        result.written += written;
      }
      for (const row of rows) {
        if (table === 'users' && stopped()) { result.stopped = true; return result; }
        t.rows++;
        for (const column of emails) {
          if (isBlank(row[column])) continue;
          if (row[column] !== row[column].trim()) result.outerSpaces++;
          if (/[^\x00-\x7f]/.test(row[column])) result.nonAscii++;
        }
        const { problems, set } = inspect(pii, table, row, columns);
        if (problems.some((p) => p.kind === 'no_code')) result.noCode.push(`${table} ${row.id}`);
        if (!Object.keys(set).length || (table === 'users' && result.clashes.has(row.id))) continue;
        t.toWrite++;
        if (!apply || table !== 'users') continue;
        try {
          const written = await fixRows(db, pii, table, select, columns, [row.id]);
          t.written += written;
          result.written += written;
        } catch (e) {
          // Someone saved the same email or number while this ran.
          if (!isDuplicateKeyError(e)) throw e;
          result.clashes.add(row.id);
        }
      }
      onProgress(table, t.rows);
    }
  }
  return result;
}

// One transaction: change(row) -> the columns to write ({} = none) for each of these rows, with
// the rows locked. Returns the number of rows written. updated_at isn't touched: nothing
// about the data has changed.
const updateRows = (db, table, select, ids, change) => db.retryOnDeadlock(() => db.transaction(async (tx) => {
  const rows = await tx.prepare(`SELECT id, ${select.join(', ')} FROM ${table} WHERE id IN (${ids.map(() => '?').join(', ')}) FOR UPDATE`).all(...ids);
  let written = 0;
  for (const row of rows) {
    const set = Object.entries(change(row));
    if (!set.length) continue;
    await tx.prepare(`UPDATE ${table} SET ${set.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...set.map(([, v]) => v), row.id);
    written++;
  }
  return written;
})());
const fixRows = (db, pii, table, select, readable, ids) => updateRows(db, table, select, ids, (row) => inspect(pii, table, row, readable).set);

// Decrypts every value and works out every lookup code again from it. While a readable
// column exists, the values are also compared with it. tables: only these.
// onProgress(table, rows): after every batch.
// problems: { "table.column": { missing: [ids], different, unreadable, no_code } }, at most
// MAX_IDS each. counts: the same with the full numbers.
async function verifyCopies(db, pii, { batchSize = 500, tables = Object.keys(FIELDS), onProgress = () => {} } = {}) {
  const result = { rows: 0, values: 0, bad: 0, problems: {}, counts: {}, readable: await readableColumns(db) };
  const there = await tableColumns(db);
  for (const table of tables) {
    if (!there[table]) throw new Error(`the table ${table} is missing`);
    const readable = result.readable[table] || [];
    let done = 0;
    for await (const rows of batches(db, table, selectOf(table, there[table]), batchSize)) {
      for (const row of rows) {
        const { problems, values } = inspect(pii, table, row, readable);
        result.rows++;
        result.values += values;
        for (const { column, kind } of problems) {
          const at = contextOf(table, column);
          const ids = (result.problems[at] ||= {})[kind] ||= [];
          if (ids.length < MAX_IDS) ids.push(row.id);
          const counts = result.counts[at] ||= {};
          counts[kind] = (counts[kind] || 0) + 1;
          result.bad++;
        }
      }
      onProgress(table, done += rows.length);
    }
  }
  return result;
}

module.exports = { MAX_IDS, batches, updateRows, readableColumns, encryptExisting, verifyCopies };

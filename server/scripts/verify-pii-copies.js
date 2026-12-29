#!/usr/bin/env node
// Checks all personal data (docs/encryption.md, section 4d): decrypts every value and works
// out every lookup code again from it. On an older database that still has the readable
// columns, it also compares every value with the readable one.
//
//   node scripts/verify-pii-copies.js
//
// Read-only. Prints counts and row IDs only. Exit code 0: every value is there and right.
// 1: something is missing, different or unreadable, or the check couldn't run.

const { MAX_IDS, verifyCopies } = require('../lib/pii-copies');
const { progress } = require('../lib/pii-maintenance');
const { loggable } = require('../lib/pii-fields');

const LABELS = { missing: 'missing', different: 'different', unreadable: 'unreadable', no_code: "missing (the value can't have a lookup code)" };

async function main() {
  const config = require('../config');
  const { db } = require('../db/database');
  try {
    const { pii } = await require('../lib/pii-key-check').requireVerifiedKeys(db);
    const r = await verifyCopies(db, pii, { onProgress: progress('checked') });
    console.log(`Database: ${config.mysqlDatabase}`);
    console.log(`Checked ${r.rows} row(s) with ${r.values} value(s).`);
    for (const [column, kinds] of Object.entries(r.problems)) {
      for (const [kind, ids] of Object.entries(kinds)) {
        const n = r.counts[column][kind];
        console.log(`${column}: ${n} ${LABELS[kind]}. Row IDs: ${ids.join(', ')}${n > MAX_IDS ? ` and ${n - MAX_IDS} more` : ''}`);
      }
    }
    if (r.bad) {
      console.error(`FAILED: ${r.bad} problem(s).`);
      return 1;
    }
    console.log('OK: every encrypted value and lookup code is right.');
    const left = Object.entries(r.readable).flatMap(([t, columns]) => columns.map((c) => `${t}.${c}`));
    if (left.length) console.log(`Still readable, compared and equal: ${left.join(', ')}. Next: scripts/remove-readable-pii.js`);
    return 0;
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => { const l = loggable(e); console.error('FAILED:', l === e ? e.message : l); process.exit(1); });
}

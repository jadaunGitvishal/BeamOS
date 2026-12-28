#!/usr/bin/env node
// Checks every encrypted copy of personal data (docs/encryption.md, section 4d): decrypts
// it, compares it with the readable value, and works out the lookup codes again.
//
//   node scripts/verify-pii-copies.js
//
// Read-only. Prints counts and row IDs only. Exit code 0: every copy is there and right.
// 1: something is missing, different or unreadable, or the check couldn't run.

const { verifyCopies } = require('../lib/pii-copies');
const { loggable } = require('../lib/pii-fields');

const LABELS = { missing: 'missing', different: 'different', unreadable: 'unreadable', no_code: "missing (the value can't have a lookup code)" };

async function main() {
  const config = require('../config');
  const { db } = require('../db/database');
  try {
    const { pii } = await require('../lib/pii-key-check').requireVerifiedKeys(db);
    const r = await verifyCopies(db, pii);
    console.log(`Database: ${config.mysqlDatabase}`);
    console.log(`Checked ${r.rows} row(s) with ${r.values} value(s).`);
    for (const [column, kinds] of Object.entries(r.problems)) {
      for (const [kind, ids] of Object.entries(kinds)) console.log(`${column}: ${ids.length} ${LABELS[kind]}. Row IDs: ${ids.join(', ')}`);
    }
    if (r.bad) {
      console.error(`FAILED: ${r.bad} problem(s).`);
      return 1;
    }
    console.log('OK: every copy is there and matches.');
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

#!/usr/bin/env node
// Writes the encrypted copies of personal data for rows saved before the PII_* keys were
// set (docs/encryption.md, section 4d). The readable values are not changed.
//
//   node scripts/encrypt-existing-pii.js           Dry run: counts only, writes nothing.
//   node scripts/encrypt-existing-pii.js --apply   Writes the missing copies.
//
// Safe while the server runs, to stop (Ctrl+C) and to run again: each row is locked while
// it is updated, and rows whose copies are right are left alone.
//
// Users whose email or mobile number means the same as another user's are skipped and
// listed by ID. Needs the PII_* settings, on a database whose server has started with them.
// Prints counts and IDs only.

const { encryptExisting } = require('../lib/pii-copies');
const { loggable } = require('../lib/pii-fields');

async function main(argv) {
  const unknown = argv.filter((a) => a !== '--apply');
  if (unknown.length) {
    console.error('Usage: node scripts/encrypt-existing-pii.js [--apply]');
    return 1;
  }
  const apply = argv.includes('--apply');
  const config = require('../config');
  const { db } = require('../db/database');
  let stop = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop = true; });
  try {
    const pii = await require('../lib/pii-key-check').requireVerifiedKeys(db);
    console.log(`Database: ${config.mysqlDatabase}`);
    console.log(apply ? 'Mode: APPLY\n' : 'Mode: dry run, nothing is written\n');
    const r = await encryptExisting(db, pii, {
      apply,
      stopped: () => stop,
      onBatch: (table, t) => { if (apply) console.log(`  ${table}: ${t.rows} row(s) checked, ${t.written} written`); },
    });
    for (const [table, t] of Object.entries(r.tables)) {
      console.log(`${table}: ${t.rows} row(s), ${t.toWrite} need copies${apply ? `, ${t.written} written` : ''}`);
    }
    console.log(`Emails with a space at the start or end: ${r.outerSpaces}`);
    console.log(`Emails with non-ASCII characters: ${r.nonAscii}`);
    console.log(`Rows with a value that can't have a lookup code: ${r.noCode.length}`);
    console.log(`Users with the same email or number as another user, skipped: ${r.clashes.size}`);
    if (apply) {
      if (r.noCode.length) console.log(`\nNo lookup code (the encrypted copy is written): ${r.noCode.join(', ')}`);
      if (r.clashes.size) console.log(`\nSkipped users, to resolve by hand: ${[...r.clashes].join(', ')}`);
    }
    if (r.stopped) {
      console.log('\nStopped before the end. Run it again to continue.');
      return 130;
    }
    console.log(apply ? '\nDone. Now run scripts/verify-pii-copies.js.' : '\nDry run complete. Run with --apply to write the copies.');
    return 0;
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => { const l = loggable(e); console.error('FAILED:', l === e ? e.message : l); process.exit(1); });
}

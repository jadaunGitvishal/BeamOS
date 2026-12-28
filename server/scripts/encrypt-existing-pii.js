#!/usr/bin/env node
// Writes the encrypted copies of personal data for rows saved before the PII_* keys were
// set (docs/encryption.md, section 4d). The readable values are not changed.
//
//   node scripts/encrypt-existing-pii.js           Dry run: counts only, writes nothing.
//   node scripts/encrypt-existing-pii.js --apply   Writes the missing copies.
//
// Run it BEFORE the server's first start with the keys: that start is refused while copies are
// missing. --apply first brings the tables up to date and records the keys, both as a
// starting server does. Nothing is recorded while some values need correcting by hand, so
// the server can still be started without the keys to correct them.
//
// Safe while a server with the same keys runs, to stop (Ctrl+C) and to run again:
// each row is locked while it is updated, and rows whose copies are right are left alone.
//
// Users whose email or mobile number means the same as another user's are listed by ID and
// never changed. Prints counts and IDs only. Exit code 0: done, nothing is missing.

const { encryptExisting } = require('../lib/pii-copies');
const { loggable } = require('../lib/pii-fields');

function listByHand({ clashes, noCode }) {
  if (noCode.length) console.log(`\nNo lookup code (not a valid email or number): ${noCode.join(', ')}`);
  if (clashes.size) console.log(`\nUsers to resolve by hand, same email or number as another user: ${[...clashes].join(', ')}`);
}

async function main(argv) {
  const unknown = argv.filter((a) => a !== '--apply');
  if (unknown.length) {
    console.error('Usage: node scripts/encrypt-existing-pii.js [--apply]');
    return 1;
  }
  const apply = argv.includes('--apply');
  const config = require('../config');
  const { db, initDb } = require('../db/database');
  const { requireVerifiedKeys, checkPiiKeys } = require('../lib/pii-key-check');
  let stop = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop = true; });
  try {
    const { pii, recorded } = await requireVerifiedKeys(db, { orNone: true });
    console.log(`Database: ${config.mysqlDatabase}`);
    console.log(apply ? 'Mode: APPLY\n' : 'Mode: dry run, nothing is written\n');
    if (apply) {
      await initDb();
      if (!recorded) {
        const { clashes, noCode } = await encryptExisting(db, pii, { stopped: () => stop });
        if (clashes.size || noCode.length) {
          listByHand({ clashes, noCode });
          console.error('\nFAILED: correct these first. No data was changed, and the keys are not recorded: the server still starts without them.');
          return 1;
        }
        if (stop) return 130;
      }
      await checkPiiKeys(db, pii, { preparing: true });
    }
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
    if (apply) listByHand(r);
    if (r.stopped) {
      console.log('\nStopped before the end. Run it again to continue.');
      return 130;
    }
    if (apply && (r.clashes.size || r.noCode.length)) {
      console.error('\nFAILED: the server refuses to start with the keys until the values above are corrected. Then run this again.');
      return 1;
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

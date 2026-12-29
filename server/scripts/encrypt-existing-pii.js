#!/usr/bin/env node
// Fills the encrypted columns of an older database from its readable ones, and makes the
// encrypted files of readable field-visit photos (docs/encryption.md, section 4d). The readable
// values and files are not changed; scripts/remove-readable-pii.js removes them.
//
//   node scripts/encrypt-existing-pii.js           Dry run: counts only, writes nothing.
//   node scripts/encrypt-existing-pii.js --apply   Writes what is missing or wrong.
//
// The server refuses to start on such a database. --apply first brings the tables up to date
// and records the keys, both as a starting server does. Nothing is recorded while some
// values need correcting by hand.
//
// Safe to stop (Ctrl+C) and to run again: rows are locked while they are updated, in small
// batches, and rows and files that are right are left alone. A file is never half-written.
//
// Users whose email or mobile number means the same as another user's are listed by ID and
// never changed. Prints counts and IDs only. Exit code 0: done, nothing is missing.

const { encryptExisting, readableColumns } = require('../lib/pii-copies');
const { encryptPhotos, listFiles } = require('../lib/photo-files');
const { loggable } = require('../lib/pii-fields');
const { progress } = require('../lib/pii-maintenance');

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
    if (!Object.keys(await readableColumns(db)).length && !(await listFiles()).readable.length) {
      console.log('There are no readable personal data columns or photo files. Nothing to do.');
      return 0;
    }
    if (apply) {
      await initDb({ preparing: true });
      if (!recorded) {
        const { clashes, noCode } = await encryptExisting(db, pii, { stopped: () => stop, onProgress: progress('looked at') });
        if (clashes.size || noCode.length) {
          listByHand({ clashes, noCode });
          console.error('\nFAILED: correct these in the database first. No data was changed, and the keys are not recorded.');
          return 1;
        }
        if (stop) return 130;
      }
      await checkPiiKeys(db, pii, { preparing: true });
    }
    const r = await encryptExisting(db, pii, {
      apply,
      stopped: () => stop,
      onProgress: progress(apply ? 'done' : 'looked at'),
    });
    for (const [table, t] of Object.entries(r.tables)) {
      console.log(`${table}: ${t.rows} row(s), ${t.toWrite} to encrypt${apply ? `, ${t.written} written` : ''}`);
    }
    console.log(`Emails with a space at the start or end: ${r.outerSpaces}`);
    console.log(`Emails with non-ASCII characters: ${r.nonAscii}`);
    console.log(`Rows with a value that can't have a lookup code: ${r.noCode.length}`);
    console.log(`Users with the same email or number as another user, skipped: ${r.clashes.size}`);
    const photos = r.stopped ? r : await encryptPhotos(db, pii, { apply, stopped: () => stop, onProgress: progress(apply ? 'done' : 'looked at') });
    if (!r.stopped) console.log(`Readable photo files: ${photos.files}, ${photos.toWrite} to encrypt${apply ? `, ${photos.written} written` : ''}`);
    if (apply) listByHand(r);
    if (photos.stopped) {
      console.log('\nStopped before the end. Run it again to continue.');
      return 130;
    }
    if (apply && (r.clashes.size || r.noCode.length)) {
      console.error('\nFAILED: correct the values above in the database, then run this again.');
      return 1;
    }
    console.log(apply ? '\nDone. Next: scripts/verify-pii-copies.js, then scripts/remove-readable-pii.js.' : '\nDry run complete. Run with --apply to write the encrypted values.');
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

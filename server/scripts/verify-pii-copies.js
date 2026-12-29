#!/usr/bin/env node
// Checks all personal data (docs/encryption.md, section 4d): decrypts every value and works
// out every lookup code again from it. On an older database that still has the readable
// columns, it also compares every value with the readable one. The same for the encrypted
// files of field-visit photos. Photos in the database without any file are listed, but are not
// a failure: nothing can be made from them.
//
//   node scripts/verify-pii-copies.js
//
// Read-only. Prints counts, row IDs and file IDs only. Exit code 0: every value is there and right.
// 1: something is missing, different or unreadable, or the check couldn't run.

const { MAX_IDS, verifyCopies } = require('../lib/pii-copies');
const { verifyPhotos } = require('../lib/photo-files');
const { progress } = require('../lib/pii-maintenance');
const { loggable } = require('../lib/pii-fields');

const LABELS = { missing: 'missing', different: 'different', unreadable: 'unreadable', no_code: "missing (the value can't have a lookup code)" };

async function main() {
  const config = require('../config');
  const { db } = require('../db/database');
  try {
    const { pii } = await require('../lib/pii-key-check').requireVerifiedKeys(db);
    const r = await verifyCopies(db, pii, { onProgress: progress('checked') });
    const photos = await verifyPhotos(db, pii, { onProgress: progress('checked') });
    console.log(`Database: ${config.mysqlDatabase}`);
    if (photos.files) console.log(`Checked ${photos.files} photo file(s).`);
    console.log(`Checked ${r.rows} row(s) with ${r.values} value(s).`);
    for (const [column, kinds] of Object.entries(r.problems)) {
      for (const [kind, ids] of Object.entries(kinds)) {
        const n = r.counts[column][kind];
        console.log(`${column}: ${n} ${LABELS[kind]}. Row IDs: ${ids.join(', ')}${n > MAX_IDS ? ` and ${n - MAX_IDS} more` : ''}`);
      }
    }
    const more = (n, ids) => (n > ids.length ? ` and ${n - ids.length} more` : '');
    for (const [kind, ids] of Object.entries(photos.problems)) console.log(`photo files: ${photos.counts[kind]} ${LABELS[kind]}. File IDs: ${ids.join(', ')}${more(photos.counts[kind], ids)}`);
    if (photos.lostCount) console.log(`WARNING: ${photos.lostCount} photo(s) in the database have no file in the folder of the settings (UPLOADS_DIR). Row IDs: ${photos.lost.join(', ')}${more(photos.lostCount, photos.lost)}`);
    if (r.bad + photos.bad) {
      console.error(`FAILED: ${r.bad + photos.bad} problem(s).`);
      return 1;
    }
    console.log('OK: every encrypted value and lookup code is right.');
    const left = Object.entries(r.readable).flatMap(([t, columns]) => columns.map((c) => `${t}.${c}`));
    if (photos.readable) left.push(`${photos.readable} photo file(s)`);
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

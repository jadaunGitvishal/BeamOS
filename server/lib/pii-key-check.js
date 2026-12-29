'use strict';

// Startup checks for personal data (docs/encryption.md, section 4d):
//
// 1. The database has no readable columns any more (refuseReadableColumns). They are never
//    removed at startup: a person runs the scripts it names.
// 2. The PII keys are the ones this database's personal data was written with. Table
//    pii_key_checks holds one known text encrypted with each key ID ever used here, and one
//    lookup code. Without this, a wrong or lost key would show only when a value can't be
//    read, or never: a wrong lookup key simply finds nothing.
//
//      all checks match  -> record keys seen for the first time, start
//      anything else     -> throw (server.js doesn't start)
//
// 3. The photo folder has no readable picture any more (refuseReadablePhotos).
//
// Runs in boot(), before the server listens. Missing settings: lib/pii-crypto.js.

const { readableColumns } = require('./pii-copies');
const { listFiles } = require('./photo-files');

const LOCK = 'pii_keys';
const CONTEXT = 'pii_key_checks.check_value';
const KNOWN_TEXT = 'beamos-pii-key-check';

const refuse = (why) => new Error(`[pii] refusing to start: ${why}. See docs/encryption.md, section 4d.`);

// Every recorded key must be present and right.
function verify(pii, rows) {
  for (const row of rows) {
    if (row.purpose === 'lookup') {
      if (row.check_value !== pii.lookupCheck()) {
        throw refuse('PII_LOOKUP_KEY is not the key the lookup codes in this database were made with. '
          + 'If the lookup key is being changed: before scripts/change-pii-lookup-key.js has finished, PII_LOOKUP_KEY must be the old key; after that, the new one. '
          + 'Set the other one of the two. Otherwise restore the right key from the secret store or its second copy');
      }
    } else if (!pii.keyIds.includes(row.key_id)) {
      throw refuse(`PII_ENCRYPTION_KEYS has no key with ID "${row.key_id}", which this database uses. Add it again. To stop using a key, retire it with scripts/reencrypt-pii.js`);
    } else {
      let text = null;
      try { text = pii.decrypt(row.check_value, CONTEXT); } catch (_) { /* text stays null */ }
      if (text !== KNOWN_TEXT) throw refuse(`the key with ID "${row.key_id}" in PII_ENCRYPTION_KEYS is not the key this database was set up with`);
    }
  }
}

// Read-only.
async function refuseReadableColumns(db) {
  const left = Object.entries(await readableColumns(db)).flatMap(([table, columns]) => columns.map((c) => `${table}.${c}`));
  if (!left.length) return;
  throw refuse(`this database still has readable personal data (columns ${left.join(', ')}). ${await steps(db)}`);
}

// Photos of field visits: lib/photo-files.js. Read-only.
async function refuseReadablePhotos(db) {
  const { readable } = await listFiles();
  if (!readable.length) return;
  throw refuse(`the folder field-visit-photos still has ${readable.length} readable photo file(s). ${await steps(db)}`);
}

async function steps(db) {
  const { name } = await db.prepare('SELECT DATABASE() AS name').get();
  return 'Stop every BeamOS server that uses it, then run in server/, in this order: '
    + '1. "node scripts/encrypt-existing-pii.js --apply"  2. "node scripts/verify-pii-copies.js"  '
    + `3. "node scripts/remove-readable-pii.js --apply --database=${name}"`;
}

// preparing: for encrypt-existing-pii.js, which works on a database with readable columns.
async function checkPiiKeys(db, pii = require('./pii-crypto').piiCrypto(), { preparing = false } = {}) {
  if (!preparing) await refuseReadableColumns(db);
  await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    // First statement, so the reads below see what another starting server committed.
    const lock = await tx.prepare('SELECT name FROM app_locks WHERE name = ? FOR UPDATE').get(LOCK);
    if (!lock) throw new Error(`app_locks row '${LOCK}' is missing - the startup schema repair should have created it`);
    const read = () => tx.prepare('SELECT purpose, key_id, check_value FROM pii_key_checks').all();

    const rows = await read();
    // Before adding anything: a server with a wrong key must not record its other keys.
    verify(pii, rows);
    const has = (purpose, keyId) => rows.some((r) => r.purpose === purpose && r.key_id === keyId);
    const add = tx.prepare('INSERT INTO pii_key_checks (purpose, key_id, check_value) VALUES (?, ?, ?)');
    for (const id of pii.keyIds) if (!has('encryption', id)) await add.run('encryption', id, pii.encryptWith(id, KNOWN_TEXT, CONTEXT));
    if (!has('lookup', '')) await add.run('lookup', '', pii.lookupCheck());
    verify(pii, await read());
  })());
  console.log(`[pii] keys verified: ${pii.keyIds.join(', ')} (active: ${pii.activeKeyId})`);
}

// Throws when a recorded key is missing or wrong. Nothing recorded is fine. Read-only.
// Returns the recorded rows.
async function requireRecordedKeys(db, pii = require('./pii-crypto').piiCrypto()) {
  const table = await db.prepare("SELECT 1 AS hit FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pii_key_checks'").get();
  const rows = table ? await db.prepare('SELECT purpose, key_id, check_value FROM pii_key_checks').all() : [];
  verify(pii, rows);
  return rows;
}

// For scripts that work on existing data: the keys are the ones already recorded here.
// With { orNone }, nothing recorded yet is fine too. Read-only.
// Returns { pii, recorded }.
async function requireVerifiedKeys(db, { pii = require('./pii-crypto').piiCrypto(), orNone = false } = {}) {
  const rows = await requireRecordedKeys(db, pii);
  if (!rows.length && orNone) return { pii, recorded: false };
  const has = (purpose, keyId) => rows.some((r) => r.purpose === purpose && r.key_id === keyId);
  if (!has('encryption', pii.activeKeyId) || !has('lookup', '')) {
    throw new Error('this database has not recorded these PII keys yet: start the server with them first (for an older database: run "node scripts/encrypt-existing-pii.js --apply")');
  }
  return { pii, recorded: true };
}

module.exports = { refuseReadableColumns, refuseReadablePhotos, checkPiiKeys, requireRecordedKeys, requireVerifiedKeys };

'use strict';

// Startup proof that the PII keys are the ones this database's personal data was written
// with. Table pii_key_checks holds one known text encrypted with each key ID ever used
// here, and one lookup code. Without this, a wrong or lost key would show only when a
// value can't be read, or never: a wrong lookup key simply finds nothing.
//
//   no settings, empty table   -> start, with a warning
//   settings, all checks match -> record keys seen for the first time, start
//   anything else              -> throw (server.js doesn't start)
//
// With keys, only the encrypted copies are read (lib/pii-read.js), so a database that still
// has values without a copy is refused too. Before anything is recorded: until it has been
// prepared (scripts/encrypt-existing-pii.js), the server can still run without keys.
//
// Runs in boot(), before the server listens.

const { countMissing } = require('./pii-copies');

const LOCK = 'pii_keys';
const CONTEXT = 'pii_key_checks.check_value';
const KNOWN_TEXT = 'beamos-pii-key-check';

const refuse = (why) => new Error(`[pii] refusing to start: ${why}. See docs/encryption.md, section 4d.`);

// Every recorded key must be present and right.
function verify(pii, rows) {
  for (const row of rows) {
    if (row.purpose === 'lookup') {
      if (row.check_value !== pii.lookupCheck()) throw refuse('PII_LOOKUP_KEY is not the key this database was set up with');
    } else if (!pii.keyIds.includes(row.key_id)) {
      throw refuse(`PII_ENCRYPTION_KEYS has no key with ID "${row.key_id}", which this database uses`);
    } else {
      let text = null;
      try { text = pii.decrypt(row.check_value, CONTEXT); } catch (_) { /* text stays null */ }
      if (text !== KNOWN_TEXT) throw refuse(`the key with ID "${row.key_id}" in PII_ENCRYPTION_KEYS is not the key this database was set up with`);
    }
  }
}

async function requireCopies(db) {
  const missing = Object.entries(await countMissing(db));
  if (!missing.length) return;
  throw refuse(`some personal data has no encrypted copy or lookup code (${missing.map(([c, n]) => `${c}: ${n}`).join(', ')}). `
    + 'Run "node scripts/encrypt-existing-pii.js --apply" in server/ with the same settings, then start again');
}

// preparing: for encrypt-existing-pii.js, which is about to write the missing copies.
async function checkPiiKeys(db, pii = require('./pii-crypto').piiCrypto(), { preparing = false } = {}) {
  await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    // First statement, so the reads below see what another starting server committed.
    const lock = await tx.prepare('SELECT name FROM app_locks WHERE name = ? FOR UPDATE').get(LOCK);
    if (!lock) throw new Error(`app_locks row '${LOCK}' is missing - the startup schema repair should have created it`);
    const read = () => tx.prepare('SELECT purpose, key_id, check_value FROM pii_key_checks').all();

    const rows = await read();
    if (!pii.configured) {
      if (rows.length) throw refuse('PII_ENCRYPTION_KEYS, PII_ACTIVE_KEY_ID and PII_LOOKUP_KEY are not set, but this database uses them');
      return;
    }
    // Before adding anything: a server with a wrong key must not record its other keys.
    verify(pii, rows);
    if (!preparing) await requireCopies(tx);
    const has = (purpose, keyId) => rows.some((r) => r.purpose === purpose && r.key_id === keyId);
    const add = tx.prepare('INSERT INTO pii_key_checks (purpose, key_id, check_value) VALUES (?, ?, ?)');
    for (const id of pii.keyIds) if (!has('encryption', id)) await add.run('encryption', id, pii.encryptWith(id, KNOWN_TEXT, CONTEXT));
    if (!has('lookup', '')) await add.run('lookup', '', pii.lookupCheck());
    verify(pii, await read());
  })());
  if (pii.configured) console.log(`[pii] keys verified: ${pii.keyIds.join(', ')} (active: ${pii.activeKeyId})`);
  else console.warn('[pii] WARNING: PII encryption is not set up (PII_ENCRYPTION_KEYS, PII_ACTIVE_KEY_ID, PII_LOOKUP_KEY). See docs/encryption.md, section 4d.');
}

// For scripts that work on existing data: the keys are set, and are the ones already recorded
// here. With { orNone }, nothing recorded yet is fine too. Read-only.
// Returns { pii, recorded }.
async function requireVerifiedKeys(db, { pii = require('./pii-crypto').piiCrypto(), orNone = false } = {}) {
  if (!pii.configured) throw new Error('PII_ENCRYPTION_KEYS, PII_ACTIVE_KEY_ID and PII_LOOKUP_KEY are not set');
  const table = await db.prepare("SELECT 1 AS hit FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pii_key_checks'").get();
  const rows = table ? await db.prepare('SELECT purpose, key_id, check_value FROM pii_key_checks').all() : [];
  verify(pii, rows);
  if (!rows.length && orNone) return { pii, recorded: false };
  const has = (purpose, keyId) => rows.some((r) => r.purpose === purpose && r.key_id === keyId);
  if (!has('encryption', pii.activeKeyId) || !has('lookup', '')) {
    throw new Error('this database has not recorded these PII keys yet: run "node scripts/encrypt-existing-pii.js --apply" or start the server with them first');
  }
  return { pii, recorded: true };
}

module.exports = { checkPiiKeys, requireVerifiedKeys };

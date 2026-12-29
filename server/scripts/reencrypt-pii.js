#!/usr/bin/env node
// Moves personal data to the active encryption key, and retires an old key
// (docs/encryption.md, section 4d, "Changing the encryption key").
//
//   node scripts/reencrypt-pii.js                             Dry run: values per key ID.
//   node scripts/reencrypt-pii.js --apply --database=<name>   Encrypts every value that is on
//                                                             another key again, with the active one.
//   node scripts/reencrypt-pii.js --retire=<keyId>            Dry run: can this key go?
//   node scripts/reencrypt-pii.js --retire=<keyId> --apply --database=<name>
//       [--backup-dir=<folder>]   default: BACKUP_DIR, else backups/ next to server/
//
// Re-encrypting is safe while servers run, when all of them have both keys. Rows are locked
// while they are changed, in small batches. Only the encrypted values change, not updated_at.
// Stop it (Ctrl+C) and run it again at any time: it continues with what is left.
//
// The encrypted files of field-visit photos are moved too, one by one; each is replaced in one
// step. The backup doesn't have them.
//
// Retiring needs every server stopped. It checks every value and photo file, and refuses while
// one still uses the key. It also refuses while photos in the database have no file: with a
// wrong UPLOADS_DIR, their files could still need the key. If the files really are lost, add
// --missing-photos=<how many>. Then the database no longer asks for that key when a server starts.
//
// Both make a backup first (scripts/backup-mysql.js). Prints counts, row IDs, file IDs and key
// IDs only. Exit code 0: done.

const { FIELDS, encOf, contextOf } = require('../lib/pii-fields');
const { PiiCryptoError, keyIdOf } = require('../lib/pii-crypto');
const { MAX_IDS, batches, updateRows, verifyCopies } = require('../lib/pii-copies');
const { countPhotosByKey, reencryptPhotos, verifyPhotos } = require('../lib/photo-files');
const { Stop, parseArgs, otherConnections, requireAlone, progress, requireRight, requirePhotosRight, locked, withDatabase, runScript } = require('../lib/pii-maintenance');

const USAGE = 'node scripts/reencrypt-pii.js [--retire=<keyId> [--missing-photos=<number>]] [--apply --database=<name> [--backup-dir=<folder>]]';
const encColumns = (table) => Object.keys(FIELDS[table]).map(encOf);

// Number of values per key ID: Map. A value without a key ID is counted under null.
async function countByKey(db) {
  const counts = new Map();
  for (const table of Object.keys(FIELDS)) {
    for (const column of encColumns(table)) {
      const rows = await db.prepare(
        `SELECT SUBSTRING_INDEX(${column}, ':', 2) AS start, COUNT(*) AS n FROM ${table} WHERE ${column} IS NOT NULL GROUP BY start`,
      ).all();
      for (const { start, n } of rows) {
        const id = keyIdOf(`${start}:`);
        counts.set(id, (counts.get(id) || 0) + Number(n));
      }
    }
  }
  return counts;
}
const show = (counts, activeKeyId, unit = 'value(s)') => [...counts].map(([id, n]) => `  ${id === null ? 'no key ID (damaged)' : id}${id === activeKeyId ? ' (active)' : ''}: ${n} ${unit}`).join('\n') || '  no values';
const showPhotos = (counts, activeKeyId, now = '') => (counts.size ? `Encrypted photo files per key ID${now}:\n${show(counts, activeKeyId, 'file(s)')}\n` : '');
const onOthers = (counts, activeKeyId) => [...counts].reduce((sum, [id, n]) => sum + (id === activeKeyId ? 0 : n), 0);

// The row's values that aren't on the active key, encrypted again: { set, bad }.
function moved(pii, table, row) {
  const set = {};
  let bad = false;
  for (const column of Object.keys(FIELDS[table])) {
    const enc = encOf(column);
    if (row[enc] === null || keyIdOf(row[enc]) === pii.activeKeyId) continue;
    try {
      set[enc] = pii.encrypt(pii.decrypt(row[enc], contextOf(table, column)), contextOf(table, column));
    } catch (e) {
      if (!(e instanceof PiiCryptoError)) throw e;
      bad = true;   // left as it is
    }
  }
  return { set, bad };
}

// One short transaction per batch, with its rows locked, so that a running server's own save
// is never lost. stopped(): checked before every batch.
// Returns { rows: written, badCount, bad: ["table id"] (at most MAX_IDS), stopped }.
async function reencrypt(db, pii, { batchSize = 200, stopped = () => false, onProgress = () => {}, onTable = () => {} } = {}) {
  const result = { rows: 0, badCount: 0, bad: [], stopped: false };
  for (const table of Object.keys(FIELDS)) {
    const columns = encColumns(table), before = result.rows;
    const isActive = (row) => columns.every((c) => row[c] === null || keyIdOf(row[c]) === pii.activeKeyId);
    let seen = 0;
    for await (const rows of batches(db, table, columns, batchSize)) {
      if (stopped()) return { ...result, stopped: true };
      const ids = rows.filter((r) => !isActive(r)).map((r) => r.id);
      if (ids.length) {
        const bad = new Set();   // a set: after a deadlock the batch runs again
        result.rows += await updateRows(db, table, columns, ids, (row) => {
          const now = moved(pii, table, row);
          if (now.bad) bad.add(`${table} ${row.id}`);
          return now.set;
        });
        result.badCount += bad.size;
        result.bad.push(...[...bad].slice(0, MAX_IDS - result.bad.length));
      }
      onProgress(table, seen += rows.length);
    }
    onTable(table, result.rows - before);
  }
  return result;
}

async function requireRetirable(db, pii, keyId) {
  if (keyId === pii.activeKeyId) throw new Stop(`"${keyId}" is the active key (PII_ACTIVE_KEY_ID). It can't be retired`);
  const recorded = (await db.prepare("SELECT key_id FROM pii_key_checks WHERE purpose = 'encryption' ORDER BY key_id").all()).map((r) => r.key_id);
  if (!recorded.includes(keyId)) throw new Stop(`this database has no key with ID "${keyId}" recorded (recorded: ${recorded.join(', ')}). If it was retired already, there is nothing left to do`);
}

// db: a single connection. Checks everything again while the tables are locked.
// missingPhotos: how many photos are known to have lost their file.
async function retire(db, pii, keyId, { backup, log = console.log, missingPhotos = 0 }) {
  await requireRetirable(db, pii, keyId);
  await requireAlone(db);
  await backup();
  log('Checking every encrypted value...');
  await locked(db, [...Object.keys(FIELDS), 'pii_key_checks'], async () => {
    await requireAlone(db);
    requireRight(await verifyCopies(db, pii, { onProgress: progress('checked', log) }));
    const left = (await countByKey(db)).get(keyId) || 0;
    const move = 'Run "node scripts/reencrypt-pii.js --apply --database=<name>" first';
    if (left) throw new Stop(`${left} value(s) still use the key "${keyId}". ${move}`);
    const photos = await verifyPhotos(db, pii, { onProgress: progress('checked', log) });
    requirePhotosRight(photos);
    const files = (await countPhotosByKey()).get(keyId) || 0;
    if (files) throw new Stop(`${files} photo file(s) still use the key "${keyId}". ${move}`);
    if (photos.lostCount !== missingPhotos) {
      throw new Stop(`${photos.lostCount} photo(s) in the database have no file in the folder of the settings. If UPLOADS_DIR or DATA_DIR is wrong, correct it: `
        + `the files may still need the key. If the files really are lost, add --missing-photos=${photos.lostCount}`);
    }
    await requireRetirable(db, pii, keyId);
    await db.prepare("DELETE FROM pii_key_checks WHERE purpose = 'encryption' AND key_id = ?").run(keyId);
  });
}

async function main(argv) {
  const args = parseArgs(argv, USAGE, ['retire', 'missing-photos']);
  const retiring = args.retire !== undefined;
  return withDatabase(args, retiring ? 'pii-key-retire' : 'pii-reencrypt', async ({ db, pool, name, stopped, backup }) => {
    const { refuseReadableColumns, refuseReadablePhotos, requireVerifiedKeys } = require('../lib/pii-key-check');
    await refuseReadableColumns(db);
    await refuseReadablePhotos(db);
    const { pii } = await requireVerifiedKeys(db);
    if (retiring) await requireRetirable(db, pii, args.retire);
    const counts = await countByKey(db), photos = await countPhotosByKey();
    console.log(`${showPhotos(photos, pii.activeKeyId)}Encrypted values per key ID:\n${show(counts, pii.activeKeyId)}`);
    const others = onOthers(counts, pii.activeKeyId), otherPhotos = onOthers(photos, pii.activeKeyId);

    if (retiring && !args.apply) {
      console.log(`\nValues that still use "${args.retire}": ${counts.get(args.retire) || 0}`);
      if (photos.size) console.log(`Photo files that still use "${args.retire}": ${photos.get(args.retire) || 0}`);
      console.log(`Other connections to this database: ${await otherConnections(db)}`);
      console.log(`\nDry run complete. All of these must be 0. Then: node scripts/reencrypt-pii.js --retire=${args.retire} --apply --database=${name}`);
      return 0;
    }
    if (retiring) {
      await retire(db, pii, args.retire, { backup, missingPhotos: Number(args['missing-photos'] || 0) });
      console.log(`\nDone. This database no longer needs the key "${args.retire}".
Next, BEFORE any server starts: remove it from PII_ENCRYPTION_KEYS on every server. A server that
still has it records it again, and then it has to be retired once more.
Keep the old key in a safe place until every backup made with it is deleted, also the one just made.`);
      return 0;
    }
    if (!args.apply) {
      console.log(`\nTo encrypt again with "${pii.activeKeyId}": ${others}`);
      if (photos.size) console.log(`Photo files to encrypt again with "${pii.activeKeyId}": ${otherPhotos}`);
      console.log(others + otherPhotos ? `\nDry run complete. Then: node scripts/reencrypt-pii.js --apply --database=${name}` : '\nDry run complete. Nothing to do.');
      return 0;
    }
    if (!others && !otherPhotos) {
      console.log('\nEvery value is on the active key. Nothing to do.');
      return 0;
    }
    // Photo files alone don't change the database.
    if (others) await backup();
    const r = await reencrypt(pool, pii, { stopped, onProgress: progress('done'), onTable: (table, n) => console.log(`  ${table}: ${n} row(s) encrypted again`) });
    if (r.stopped) {
      console.log(`\nStopped after ${r.rows} row(s). Run it again to continue.`);
      return 130;
    }
    const files = await reencryptPhotos(pii, { stopped, onProgress: progress('done') });
    if (photos.size) console.log(`  photo files: ${files.written} encrypted again`);
    if (files.stopped) {
      console.log('\nStopped. Run it again to continue.');
      return 130;
    }
    const after = await countByKey(db), photosAfter = await countPhotosByKey();
    console.log(`\n${showPhotos(photosAfter, pii.activeKeyId, ' now')}Encrypted values per key ID now:\n${show(after, pii.activeKeyId)}`);
    if (r.badCount) throw new Stop(`${r.badCount} row(s) have a value that can't be read. They were not changed: ${r.bad.join(', ')}${r.badCount > r.bad.length ? ` and ${r.badCount - r.bad.length} more` : ''}. See docs/encryption.md, section 4d, "To repair a value"`);
    if (files.badCount) throw new Stop(`${files.badCount} photo file(s) can't be read. They were not changed: ${files.bad.join(', ')}${files.badCount > files.bad.length ? ` and ${files.badCount - files.bad.length} more` : ''}. See docs/encryption.md, section 4d, "To repair a value"`);
    if (onOthers(after, pii.activeKeyId) || onOthers(photosAfter, pii.activeKeyId)) {
      throw new Stop('new values were saved with another key while this ran: a server still has the old PII_ACTIVE_KEY_ID. Change it on every server, restart them, then run this again');
    }
    console.log('\nDone. To stop using an old key: stop every server, then node scripts/reencrypt-pii.js --retire=<keyId>');
    return 0;
  });
}

if (require.main === module) runScript(main, 'Every value is still readable with the keys you have: run this again.');

module.exports = { countByKey, reencrypt, retire };

#!/usr/bin/env node
// Replaces PII_LOOKUP_KEY: makes the lookup code of every email and phone number again with a
// new key (docs/encryption.md, section 4d, "Changing the lookup key").
//
//   node scripts/change-pii-lookup-key.js                             Dry run: counts only.
//   node scripts/change-pii-lookup-key.js --apply --database=<name>
//       [--backup-dir=<folder>]   default: BACKUP_DIR, else backups/ next to server/
//
// Settings, only from the environment: the usual PII_* ones with the CURRENT PII_LOOKUP_KEY,
// and the new key in PII_NEW_LOOKUP_KEY ("generate-pii-keys.js --lookup" makes one).
//
// Needs every server stopped. Makes a backup (scripts/backup-mysql.js), checks every value,
// and changes all codes and the recorded check in one transaction: completely or not at all.
// After an interruption, run it again: it says whether the change was made.
//
// Prints counts only, never a key or a value. Exit code 0: done.

const { FIELDS, encOf, lookupOf, contextOf } = require('../lib/pii-fields');
const { piiCrypto, withNewLookupKey } = require('../lib/pii-crypto');
const { batches, verifyCopies } = require('../lib/pii-copies');
const { parseArgs, otherConnections, requireAlone, progress, requireRight, locked, withDatabase, runScript } = require('../lib/pii-maintenance');

const USAGE = 'node scripts/change-pii-lookup-key.js [--apply --database=<name> [--backup-dir=<folder>]]';
const NEXT = `Next, BEFORE any server starts: on every server, set PII_LOOKUP_KEY to the new key (the value of
PII_NEW_LOOKUP_KEY), and remove PII_NEW_LOOKUP_KEY. With the old key the server refuses to start.
Keep the old key in a safe place until every backup made with it is deleted.`;

const lookupColumns = (table) => Object.entries(FIELDS[table]).filter(([, f]) => f.lookup);
const TABLES = Object.keys(FIELDS).filter((t) => lookupColumns(t).length);
const recordedCheck = async (db) => (await db.prepare("SELECT check_value FROM pii_key_checks WHERE purpose = 'lookup'").get() || {}).check_value;

// db: a single connection. pii: the current keys, next: with the new lookup key.
// beforeCommit: for tests. Returns the number of codes.
async function changeLookupKey(db, pii, next, { backup, log = console.log, beforeCommit = async () => {} }) {
  await requireAlone(db);
  await backup();
  log('Making the lookup codes again...');
  return locked(db, [...Object.keys(FIELDS), 'pii_key_checks'], async () => {
    await requireAlone(db);
    requireRight(await verifyCopies(db, pii, { onProgress: progress('checked', log) }));
    let codes = 0;
    for (const table of TABLES) {
      const fields = lookupColumns(table);
      for await (const rows of batches(db, table, fields.map(([c]) => encOf(c)), 500)) {
        for (const row of rows) {
          const set = fields.map(([c, f]) => [lookupOf(c), next.lookup(pii.decrypt(row[encOf(c)], contextOf(table, c)), f.lookup)]).filter(([, code]) => code !== null);
          if (!set.length) continue;
          await db.prepare(`UPDATE ${table} SET ${set.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...set.map(([, code]) => code), row.id);
          codes += set.length;
        }
      }
    }
    await db.prepare("UPDATE pii_key_checks SET check_value = ?, created_at = UNIX_TIMESTAMP() WHERE purpose = 'lookup'").run(next.lookupCheck());
    log('Checking every encrypted value with the new key...');
    requireRight(await verifyCopies(db, next, { onProgress: progress('checked', log) }));
    await beforeCommit();
    return codes;
  }, { atomic: true });
}

async function main(argv) {
  const args = parseArgs(argv, USAGE);
  const pii = piiCrypto(), next = withNewLookupKey();
  return withDatabase(args, 'pii-lookup-key', async ({ db, name, backup }) => {
    const { refuseReadableColumns, requireVerifiedKeys } = require('../lib/pii-key-check');
    await refuseReadableColumns(db);
    if (await recordedCheck(db) === next.lookupCheck()) {
      console.log(`This database already uses the new lookup key. Nothing to do.\n\n${NEXT}`);
      return 0;
    }
    await requireVerifiedKeys(db);
    for (const table of TABLES) {
      const counts = await db.prepare(`SELECT ${lookupColumns(table).map(([c]) => `COUNT(${lookupOf(c)}) AS ${c}`).join(', ')} FROM ${table}`).get();
      console.log(`${table}: ${Object.entries(counts).map(([c, n]) => `${Number(n)} ${c} code(s)`).join(', ')}`);
    }
    if (!args.apply) {
      const r = await verifyCopies(db, pii, { onProgress: progress('checked') });
      console.log(`\nEncrypted values and lookup codes that are missing or wrong: ${r.bad}`);
      console.log(`Other connections to this database: ${await otherConnections(db)}`);
      console.log(`\nDry run complete. Both must be 0. Then: node scripts/change-pii-lookup-key.js --apply --database=${name}`);
      return 0;
    }
    const codes = await changeLookupKey(db, pii, next, { backup });
    console.log(`\nDone. ${codes} lookup code(s) were made again with the new key.\n\n${NEXT}`);
    return 0;
  });
}

if (require.main === module) runScript(main, 'The change was made completely or not at all: run this again to see which.');

module.exports = { changeLookupKey };

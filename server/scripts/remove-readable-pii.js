#!/usr/bin/env node
// Removes the readable personal data columns (users.email, ...) from an older database, and the
// readable field-visit photo files, so that they are left only encrypted (docs/encryption.md, 4d).
//
//   node scripts/remove-readable-pii.js                              Dry run: counts only.
//   node scripts/remove-readable-pii.js --apply --database=<name>    Removes them.
//       [--backup-dir=<folder>]   default: BACKUP_DIR, else backups/ next to server/
//
// First stop every BeamOS server and run scripts/encrypt-existing-pii.js --apply. --apply then
// stops, with nothing removed, when:
//   - <name> isn't exactly the database the settings point to
//   - the PII keys aren't the ones this database was encrypted with
//   - anything else is connected to the database
//   - one encrypted value or photo file is missing, wrong or unreadable (the full check of
//     scripts/verify-pii-copies.js)
//   - the backup (scripts/backup-mysql.js) fails
//
// Each table is checked once more while it is locked, then rebuilt into a new file by one
// statement that either happens completely or not at all. So after an interruption, run it
// again: it continues with the tables that are left. The photo files come last, one by one; each
// is compared with its encrypted file directly before it is deleted. The backup doesn't have them.
//
// Prints counts, row IDs and file IDs only. Exit code 0: done.

const { FIELDS, copyColumns } = require('../lib/pii-fields');
const { readableColumns, verifyCopies } = require('../lib/pii-copies');
const { verifyPhotos, listFiles, removeReadablePhotos } = require('../lib/photo-files');
const { Stop, parseArgs, otherConnections, requireAlone, progress, requireRight: requireNoProblems, requirePhotosRight, locked, withDatabase, runScript } = require('../lib/pii-maintenance');

const USAGE = 'node scripts/remove-readable-pii.js [--apply --database=<name> [--backup-dir=<folder>]]';

const LEFT = `Readable names, emails and phone numbers are STILL in:
  - every older database backup and dump, including the one made by this script
  - snapshots of the database, its disk or its server
  - MySQL binary logs, and the data of replicas and point-in-time recovery
Older backups of the uploads folder STILL have readable field-visit photos.
This script doesn't delete any of them. Delete them yourself when you no longer need them:
docs/encryption.md, section 4d.`;

const FIRST = 'scripts/encrypt-existing-pii.js --apply, then ';
const requireRight = (result) => requireNoProblems(result, FIRST);

// ALGORITHM=COPY writes the rows into a new table file and deletes the old one. INSTANT, the
// default for dropping a column, would leave the values in the file. The indexes on a
// dropped column go with it.
const removalSql = (table, columns) => `ALTER TABLE ${table} ${[
  ...columns.map((c) => `DROP COLUMN ${c}`),
  ...copyColumns(table).filter((c) => c.required).map((c) => `MODIFY COLUMN ${c.column} ${c.type} NOT NULL`),
].join(', ')}, ALGORITHM=COPY`;

// hooks, for tests: beforeTable(table) runs before each table is locked.
async function removeReadable(db, pii, { backup, stopped = () => false, log = console.log, beforeTable = async () => {} }) {
  await requireAlone(db);
  log('Checking every encrypted value...');
  const check = async (options) => requireRight(await verifyCopies(db, pii, { ...options, onProgress: progress('checked', log) }));
  const checkPhotos = async () => requirePhotosRight(await verifyPhotos(db, pii, { onProgress: progress('checked', log) }), FIRST);
  await check();
  await checkPhotos();
  const tables = Object.keys(await readableColumns(db));
  if (tables.length && !Number((await db.prepare('SELECT @@innodb_file_per_table AS v').get()).v)) {
    throw new Stop('innodb_file_per_table is OFF: old values would stay in the shared table file. Turn it on first');
  }
  // Photo files alone don't change the database.
  if (tables.length) await backup();
  for (const table of tables) {
    if (stopped()) throw new Stop('stopped. Run it again to continue with the tables that are left');
    await beforeTable(table);
    await requireAlone(db);
    // Locked from the check to the end of the removal: nothing can be saved in between.
    await locked(db, [table], async () => {
      await check({ tables: [table] });
      const columns = (await readableColumns(db))[table];
      await db.exec(removalSql(table, columns));
      log(`  ${table}: removed ${columns.join(', ')}`);
    });
  }
  const left = await readableColumns(db);
  if (Object.keys(left).length) throw new Stop(`readable columns are back in ${Object.keys(left).join(', ')}: an older BeamOS server must have started. Stop it and run this again`);
  if ((await listFiles()).readable.length) {
    await requireAlone(db);
    const r = await removeReadablePhotos(db, pii, { stopped, onProgress: progress('removed', log) });
    log(`  photo files: removed ${r.removed}`);
    if (r.bad.length) throw new Stop(`the encrypted file of ${r.bad[0]} is missing or wrong. Its readable file is still there. Run ${FIRST}this again`);
    if (r.stopped) throw new Stop('stopped. Run it again to continue with the photo files that are left');
  }
  log('Checking every encrypted value again...');
  await check();
  await checkPhotos();
}

async function main(argv) {
  const args = parseArgs(argv, USAGE);
  return withDatabase(args, 'pii-removal', async ({ db, name, stopped, backup }) => {
    const { pii } = await require('../lib/pii-key-check').requireVerifiedKeys(db);
    const readable = await readableColumns(db), photos = (await listFiles()).readable.length;
    if (!Object.keys(readable).length && !photos) {
      console.log(`There are no readable personal data columns or photo files. Nothing to remove.\n\n${LEFT}`);
      return 0;
    }
    for (const table of Object.keys(FIELDS)) {
      const columns = readable[table] || [];
      const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
      console.log(`${table}: ${Number(n)} row(s), ${columns.length ? `to remove: ${columns.join(', ')}` : 'done already'}`);
    }
    if (photos) console.log(`photo files to remove: ${photos}`);
    if (!args.apply) {
      const r = await verifyCopies(db, pii, { onProgress: progress('checked') });
      console.log(`\nEncrypted values and lookup codes that are missing or wrong: ${r.bad}`);
      if (photos) console.log(`Encrypted photo files that are missing or wrong: ${(await verifyPhotos(db, pii, { onProgress: progress('checked') })).bad}`);
      console.log(`Other connections to this database: ${await otherConnections(db)}`);
      console.log(`\nDry run complete. All of these must be 0. Then: node scripts/remove-readable-pii.js --apply --database=${name}`);
      return 0;
    }
    await removeReadable(db, pii, { stopped, backup });
    console.log(`\nDone. Personal data in these tables, and field-visit photos, are now only encrypted. The server can start.\n\n${LEFT}`);
    return 0;
  });
}

if (require.main === module) runScript(main, 'If a table was being changed, it is either unchanged or done: run this again.');

module.exports = { removeReadable, removalSql };

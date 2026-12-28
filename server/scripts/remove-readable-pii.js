#!/usr/bin/env node
// Removes the readable personal data columns (users.email, ...) from an older database, so
// that names, emails and phone numbers are left only encrypted (docs/encryption.md, 4d).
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
//   - one encrypted value is missing, wrong or unreadable (the full check of
//     scripts/verify-pii-copies.js)
//   - the backup (scripts/backup-mysql.js) fails
//
// Each table is checked once more while it is locked, then rebuilt into a new file by one
// statement that either happens completely or not at all. So after an interruption, run it
// again: it continues with the tables that are left.
//
// Prints counts and row IDs only. Exit code 0: done.

const fs = require('fs');
const path = require('path');
const { FIELDS, copyColumns, loggable } = require('../lib/pii-fields');
const { readableColumns, verifyCopies } = require('../lib/pii-copies');

const LEFT = `Readable names, emails and phone numbers are STILL in:
  - every older database backup and dump, including the one made by this script
  - snapshots of the database, its disk or its server
  - MySQL binary logs, and the data of replicas and point-in-time recovery
This script doesn't delete any of them. Delete them yourself when you no longer need them:
docs/encryption.md, section 4d.`;

class Stop extends Error {}

function parseArgs(argv) {
  const args = { apply: false, database: null, backupDir: null };
  for (const a of argv) {
    if (a === '--apply') args.apply = true;
    else if (a.startsWith('--database=')) args.database = a.slice('--database='.length);
    else if (a.startsWith('--backup-dir=')) args.backupDir = a.slice('--backup-dir='.length);
    else throw new Stop('Usage: node scripts/remove-readable-pii.js [--apply --database=<name> [--backup-dir=<folder>]]');
  }
  return args;
}

// Connections to this database other than this script's own. Without the PROCESS privilege
// MySQL shows only those of the same MySQL user, which includes every server with these settings.
const otherConnections = async (db) => Number((await db.prepare(
  'SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE DB = DATABASE() AND ID <> CONNECTION_ID()',
).get()).n);
async function requireAlone(db) {
  const n = await otherConnections(db);
  if (n) throw new Stop(`${n} other connection(s) to this database. Stop every BeamOS server, and close other tools that use it, then run this again`);
}

function requireRight(result) {
  if (!result.bad) return;
  const where = Object.entries(result.problems).map(([column, kinds]) => `${column}: ${Object.entries(kinds).map(([k, ids]) => `${ids.length} ${k}`).join(', ')}`);
  throw new Stop(`${result.bad} encrypted value(s) or lookup code(s) are missing or wrong (${where.join('; ')}). `
    + 'Run scripts/encrypt-existing-pii.js --apply, then scripts/verify-pii-copies.js for the row IDs');
}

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
  requireRight(await verifyCopies(db, pii));
  if (!Number((await db.prepare('SELECT @@innodb_file_per_table AS v').get()).v)) {
    throw new Stop('innodb_file_per_table is OFF: old values would stay in the shared table file. Turn it on first');
  }
  await backup();
  await db.exec('SET SESSION lock_wait_timeout = 60');
  for (const table of Object.keys(await readableColumns(db))) {
    if (stopped()) throw new Stop('stopped. Run it again to continue with the tables that are left');
    await beforeTable(table);
    await requireAlone(db);
    // Locked from the check to the end of the removal: nothing can be saved in between.
    await db.exec(`LOCK TABLES ${table} WRITE`);
    try {
      requireRight(await verifyCopies(db, pii, { tables: [table] }));
      const columns = (await readableColumns(db))[table];
      await db.exec(removalSql(table, columns));
      log(`  ${table}: removed ${columns.join(', ')}`);
    } finally {
      await db.exec('UNLOCK TABLES');
    }
  }
  const left = await readableColumns(db);
  if (Object.keys(left).length) throw new Stop(`readable columns are back in ${Object.keys(left).join(', ')}: an older BeamOS server must have started. Stop it and run this again`);
  log('Checking every encrypted value again...');
  requireRight(await verifyCopies(db, pii));
}

async function main(argv) {
  const args = parseArgs(argv);
  const config = require('../config');
  if (args.apply && args.database !== config.mysqlDatabase) {
    throw new Stop(`--apply needs the exact name of the database: --database=<name>. The settings point to "${config.mysqlDatabase}"`);
  }
  const { db: pool, connectOne } = require('../db/database');
  let stop = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop = true; });
  // One connection for everything, so that every other one is somebody else's.
  const { db, close } = await connectOne();
  try {
    const { pii } = await require('../lib/pii-key-check').requireVerifiedKeys(db);
    const { name } = await db.prepare('SELECT DATABASE() AS name').get();
    if (args.apply && args.database !== name) throw new Stop(`connected to "${name}", not to "${args.database}"`);
    console.log(`Database: ${name}`);
    console.log(args.apply ? 'Mode: APPLY\n' : 'Mode: dry run, nothing is changed\n');
    const readable = await readableColumns(db);
    if (!Object.keys(readable).length) {
      console.log(`There are no readable personal data columns. Nothing to remove.\n\n${LEFT}`);
      return 0;
    }
    for (const table of Object.keys(FIELDS)) {
      const columns = readable[table] || [];
      const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
      console.log(`${table}: ${Number(n)} row(s), ${columns.length ? `to remove: ${columns.join(', ')}` : 'done already'}`);
    }
    if (!args.apply) {
      const r = await verifyCopies(db, pii);
      console.log(`\nEncrypted values and lookup codes that are missing or wrong: ${r.bad}`);
      console.log(`Other connections to this database: ${await otherConnections(db)}`);
      console.log(`\nDry run complete. Both must be 0. Then: node scripts/remove-readable-pii.js --apply --database=${name}`);
      return 0;
    }
    await removeReadable(db, pii, {
      stopped: () => stop,
      backup: async () => {
        const dir = path.resolve(args.backupDir || process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups'));
        const file = path.join(dir, `mysql-pre-pii-removal-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.sql.gz`);
        console.log('Backing up the database...');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        await require('./backup-mysql').backupDatabase(config, file);
        console.log(`Backup: ${file}`);
      },
    });
    console.log(`\nDone. Personal data in these tables is now only encrypted. The server can start.\n\n${LEFT}`);
    return 0;
  } finally {
    await close();
    await pool.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      const l = loggable(e);
      console.error('FAILED:', l === e ? `${e.message}.${e instanceof Stop ? '' : ' If a table was being changed, it is either unchanged or done: run this again.'}` : l);
      process.exit(1);
    });
}

module.exports = { removeReadable, removalSql };

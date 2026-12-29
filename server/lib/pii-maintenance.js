'use strict';

// What the scripts that change personal data or its keys have in common
// (docs/encryption.md, section 4d): remove-readable-pii.js, reencrypt-pii.js and
// change-pii-lookup-key.js. They print counts, row IDs and key IDs only.

const fs = require('fs');
const path = require('path');
const { loggable } = require('./pii-fields');

// A reason to stop that is for the person running the script.
class Stop extends Error {}

// --apply, --database=<name>, --backup-dir=<folder>, and `extra`: names of more --name=<value> options.
function parseArgs(argv, usage, extra = []) {
  const args = { apply: false };
  for (const a of argv) {
    const m = /^--([a-z-]+)=(.*)$/s.exec(a);
    if (a === '--apply') args.apply = true;
    else if (m && ['database', 'backup-dir', ...extra].includes(m[1])) args[m[1]] = m[2];
    else throw new Stop(`Usage: ${usage}`);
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

// For the onProgress of a long run: a line at most every 5 seconds.
function progress(what, log = console.log) {
  let last = Date.now();
  return (table, rows, unit = 'row(s)') => {
    if (Date.now() - last < 5000) return;
    last = Date.now();
    log(`  ... ${table}: ${rows} ${unit} ${what}`);
  };
}

// result: from verifyCopies() (lib/pii-copies.js).
function requireRight(result, before = '') {
  if (!result.bad) return;
  const where = Object.entries(result.counts).map(([column, kinds]) => `${column}: ${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(', ')}`);
  throw new Stop(`${result.bad} encrypted value(s) or lookup code(s) are missing or wrong (${where.join('; ')}). `
    + `Run ${before}scripts/verify-pii-copies.js for the row IDs`);
}

// result: from verifyPhotos() (lib/photo-files.js).
function requirePhotosRight(result, before = '') {
  if (!result.bad) return;
  throw new Stop(`${result.bad} encrypted photo file(s) are missing or wrong (${Object.entries(result.counts).map(([k, n]) => `${n} ${k}`).join(', ')}). `
    + `Run ${before}scripts/verify-pii-copies.js for the file IDs`);
}

// Runs work() while nobody else can read or write these tables. db: a single connection.
// atomic: everything work() writes is saved together at the end, or not at all.
async function locked(db, tables, work, { atomic = false } = {}) {
  await db.exec('SET SESSION lock_wait_timeout = 60');
  // MySQL's way to have a transaction with LOCK TABLES: START TRANSACTION would unlock them.
  if (atomic) await db.exec('SET autocommit = 0');
  try {
    await db.exec(`LOCK TABLES ${tables.map((t) => `${t} WRITE`).join(', ')}`);
    const result = await work();
    if (atomic) await db.exec('COMMIT');
    return result;
  } catch (e) {
    // A broken connection has rolled back by itself: the first error is what matters.
    if (atomic) await db.exec('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await db.exec('UNLOCK TABLES').catch(() => {});
    if (atomic) await db.exec('SET autocommit = 1').catch(() => {});
  }
}

// A new dump in `dir`. The name has milliseconds, so that two runs in the same second don't
// get the same one. An existing file is never overwritten: backupDatabase() refuses.
async function backupTo(config, dir, label) {
  const [, day, time, ms] = /^(.{10})T(.{8})\.(\d+)Z$/.exec(new Date().toISOString());
  const file = path.join(dir, `mysql-pre-${label}-${day.replace(/-/g, '')}-${time.replace(/:/g, '')}-${ms}.sql.gz`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await require('../scripts/backup-mysql').backupDatabase(config, file);
  return file;
}

// Opens the database for a script and closes it again.
//   work({ db, pool, name, stopped, backup })  returns the exit code
// db: one connection, so that every other one is somebody else's. pool: the usual handle.
// stopped(): Ctrl+C was pressed. backup(): a new dump, or an error.
async function withDatabase(args, backupLabel, work) {
  const config = require('../config');
  if (args.apply && args.database !== config.mysqlDatabase) {
    throw new Stop(`--apply needs the exact name of the database: --database=<name>. The settings point to "${config.mysqlDatabase}"`);
  }
  const { db: pool, connectOne } = require('../db/database');
  let stop = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop = true; });
  const { db, close } = await connectOne();
  try {
    const { name } = await db.prepare('SELECT DATABASE() AS name').get();
    if (args.apply && args.database !== name) throw new Stop(`connected to "${name}", not to "${args.database}"`);
    console.log(`Database: ${name}`);
    console.log(args.apply ? 'Mode: APPLY\n' : 'Mode: dry run, nothing is changed\n');
    return await work({
      db, pool, name,
      stopped: () => stop,
      backup: async () => {
        const dir = path.resolve(args['backup-dir'] || process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups'));
        console.log('Backing up the database...');
        console.log(`Backup: ${await backupTo(config, dir, backupLabel)}`);
      },
    });
  } finally {
    await close();
    await pool.close();
  }
}

// main(argv) returns the exit code. again: what to add for an unexpected error.
function runScript(main, again) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      const l = loggable(e);
      console.error('FAILED:', l === e ? `${e.message.replace(/\.$/, '')}.${e instanceof Stop ? '' : ` ${again}`}` : `${l}\n${again}`);
      process.exit(1);
    });
}

module.exports = { Stop, parseArgs, otherConnections, requireAlone, progress, requireRight, requirePhotosRight, locked, backupTo, withDatabase, runScript };

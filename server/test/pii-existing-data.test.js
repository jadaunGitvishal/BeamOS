'use strict';

// An older database, with readable personal data: the server refuses it, and
// encrypt-existing-pii.js, verify-pii-copies.js and remove-readable-pii.js convert it.
// Uses its own database.

const crypto = require('node:crypto');
// Before anything that reads the settings.
process.env.MYSQL_DATABASE = `beamos_test_pii_${crypto.randomBytes(4).toString('hex')}`;
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-uploads-'));
process.env.UPLOADS_DIR = uploads;
const folder = path.join(uploads, 'field-visit-photos');
fs.mkdirSync(folder);
const { spawnSync } = require('node:child_process');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { TEST_ONLY_KEYS: KEYS } = require('./helpers/pii-test-keys');
const { makeOldSchema, shapeOf } = require('./helpers/pii-old-schema');
const { dumpText, findInDump, PII_TABLES } = require('./helpers/pii-dump');


const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const { assertSafeTestDb } = require('../lib/test-db-guard');
const { FIELDS, copyColumns, copyIndexes, write } = require('../lib/pii-fields');
const { piiCrypto, createPiiCrypto, parseSettings } = require('../lib/pii-crypto');
const { readableColumns, encryptExisting, verifyCopies } = require('../lib/pii-copies');
const { removeReadable, removalSql } = require('../scripts/remove-readable-pii');
const photoFiles = require('../lib/photo-files');
const { verifyAndRepairSchema } = require('../lib/schema-check');
const { checkPiiKeys } = require('../lib/pii-key-check');
const { openRow } = require('../lib/pii-read');
const { startServer } = require('./helpers/spawn-server');

const NAME = config.mysqlDatabase;
const pii = piiCrypto();
const PASSWORD = 'pii-test-pass-1';
const backups = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-backups-'));
const options = () => ({
  host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword,
  ...(config.mysqlSocketPath && { socketPath: config.mysqlSocketPath }), ssl: mysqlTls.mysqlSslOptions(config),
});
let admin, db;
// A connection of its own for each statement: remove-readable-pii.js refuses while another
// one is open. The pool (db) is first used after its tests.
const query = async (sql, p = []) => {
  const c = await mysql.createConnection({ ...options(), database: NAME });
  try { return (await c.query(sql, p))[0]; } finally { await c.end(); }
};
const run = (sql, ...p) => query(sql, p);
const addNew = (id) => { const w = write('users', { email: `${id}@pii.test`, name: `Name ${id}` }); return run(`INSERT INTO users (id, ${w.columns}) VALUES (?, ${w.marks})`, id, ...w.values); };
const row = async (sql, ...p) => (await query(sql, p))[0];
const addUser = (id, email, phone = null, name = `Name ${id}`) => run('INSERT INTO users (id, email, phone, name, updated_at) VALUES (?, ?, ?, ?, 1000)', id, email, phone, name);
const script = (name, args = [], env = {}) => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', name), ...args], { encoding: 'utf8', env: { ...process.env, BACKUP_DIR: backups, ...env }, timeout: 60000 });
  for (const secret of ['pii.test', 'Name ', '98765', KEYS.PII_LOOKUP_KEY, KEYS.PII_ENCRYPTION_KEYS.split(':')[1]]) assert.ok(!(r.stdout + r.stderr).includes(secret), `${name} prints a value`);
  return r;
};

const NONE = { PII_ENCRYPTION_KEYS: '', PII_ACTIVE_KEY_ID: '', PII_LOOKUP_KEY: '' };
const refused = (r, why) => { assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, why); };
const recorded = async () => (await query('SELECT * FROM pii_key_checks')).length;
const server = (expectExit = false) => startServer({ name: 'pii-old', env: KEYS, ...(expectExit && { expectExit }) });
const verified = () => { const r = script('verify-pii-copies.js'); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };
const remove = (...args) => script('remove-readable-pii.js', args);
const APPLY = ['--apply', `--database=${NAME}`];
const left = () => readableColumns({ prepare: (sql) => ({ all: (...p) => query(sql, p) }) });
let fresh;

before(async () => {
  assertSafeTestDb({ database: NAME, user: config.mysqlUser });
  admin = await mysql.createConnection(options());
  await admin.query(`CREATE DATABASE \`${NAME}\``);
  // The real server makes the new database.
  await (await server()).stop();
  fresh = await shapeOf(query);
});
after(async () => {
  if (db) await db.close();
  await admin.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await admin.end();
  for (const dir of [backups, uploads]) fs.rmSync(dir, { recursive: true, force: true });
});

test('a new database has no readable column, and requires the encrypted ones', async () => {
  assert.deepEqual(await left(), {});
  const columns = Object.fromEntries(fresh.columns.map((c) => [`${c.TABLE_NAME}.${c.COLUMN_NAME}`, c.IS_NULLABLE]));
  for (const t of Object.keys(FIELDS)) {
    for (const c of copyColumns(t)) assert.equal(columns[`${t}.${c.column}`], c.required ? 'NO' : 'YES', `${t}.${c.column}`);
  }
  for (const i of ['uniq_users_email_lookup', 'uniq_users_phone_lookup']) assert.equal(Number(fresh.indexes.find((x) => x.INDEX_NAME === i).NON_UNIQUE), 0);
});

test('an old database, the whole way: refused, encrypted, verified, removed, started, signed in', async () => {
  await makeOldSchema(query);
  await query('DROP TABLE pii_key_checks');
  await addUser('pre-1', 'pre1@pii.test', '+919876500001');
  await addUser('pre-2', ' PRE1@pii.test');
  await run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(PASSWORD, 4), 'pre-1');
  await run("INSERT INTO organizations (id, name, owner_user_id) VALUES ('org', 'O', 'pre-1')");
  await run("INSERT INTO workspaces (id, organization_id, name, billing_contact_email, billing_notes) VALUES ('ws', 'org', 'W', 'bill@pii.test', 'Call Billie')");
  await run("INSERT INTO workspace_invites (id, workspace_id, email, invited_by, expires_at) VALUES ('inv', 'ws', 'inv@pii.test', 'pre-1', 1)");
  for (const [t, columns, values] of [['outage_escalations', 'device_id, workspace_id, outage_start', "'d', 'ws', 1"], ['ticket_escalations', 'ticket_id, workspace_id', "'t', 'ws'"], ['warranty_alerts', 'device_id, workspace_id, warranty_expiry_date', "'d', 'ws', '2030-01-01'"]]) {
    await run(`INSERT INTO ${t} (${columns}, recipient_email) VALUES (${values}, 'a@pii.test, b@pii.test')`);
  }

  // The server names the scripts, in order, and changes nothing.
  const old = await shapeOf(query);
  const said = await server(true);
  assert.equal(said.code, 1);
  assert.doesNotMatch(said.output, /listening on|applySchema|pii\.test|Name |98765/);
  assert.match(said.output, new RegExp(`users\\.email, .*1\\. "node scripts/encrypt-existing-pii\\.js --apply"  2\\. "node scripts/verify-pii-copies\\.js"  3\\. "node scripts/remove-readable-pii\\.js --apply --database=${NAME}"`));
  assert.deepEqual(await shapeOf(query), old);

  // Counts first: nothing is written.
  const dry = script('encrypt-existing-pii.js');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /users: 2 row\(s\), 0 to encrypt\n[^]*skipped: 2\n/);
  assert.deepEqual(await shapeOf(query), old);

  // Two users with the same email: refused before the keys are recorded.
  const clash = script('encrypt-existing-pii.js', ['--apply']);
  assert.equal(clash.status, 1);
  assert.match(clash.stdout, /same email or number as another user: pre-1, pre-2/);
  assert.match(clash.stderr, /the keys are not recorded/);
  assert.equal(await recorded(), 0);
  refused(script('verify-pii-copies.js'), /has not recorded these PII keys yet/);
  refused(remove(...APPLY), /has not recorded these PII keys yet/);
  await run("UPDATE users SET email = 'pre2@pii.test' WHERE id = 'pre-2'");

  const applied = script('encrypt-existing-pii.js', ['--apply']);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(await recorded(), 2);
  assert.match(verified(), /Still readable, compared and equal: users\.email, .*Next: scripts\/remove-readable-pii\.js/);
  assert.match((await server(true)).output, /still has readable personal data/);

  // Dry run, then every reason to refuse. None of them removes anything.
  const counts = remove();
  assert.equal(counts.status, 0, counts.stderr);
  assert.match(counts.stdout, /users: 2 row\(s\), to remove: email, name, phone, scim_user_name, avatar_url\n[^]*missing or wrong: 0\nOther connections to this database: 0\n/);
  refused(remove('--apply'), /needs the exact name of the database/);
  for (const name of [NAME.toUpperCase(), `${NAME} `, 'beamos', '']) refused(remove('--apply', `--database=${name}`), /needs the exact name of the database/);
  refused(remove('--aply'), /Usage/);
  refused(script('remove-readable-pii.js', APPLY, NONE), /are not set\. They are required/);
  refused(script('remove-readable-pii.js', APPLY, { PII_LOOKUP_KEY: crypto.randomBytes(32).toString('hex') }), /PII_LOOKUP_KEY is not the key/);
  const other = await mysql.createConnection({ ...options(), database: NAME });
  assert.match(remove().stdout, /Other connections to this database: 1\n/);
  refused(remove(...APPLY), /1 other connection\(s\) to this database\. Stop every BeamOS server/);
  await other.end();
  await run("UPDATE users SET name = 'Name changed' WHERE id = 'pre-2'");
  refused(remove(...APPLY), /1 encrypted value\(s\) or lookup code\(s\) are missing or wrong \(users\.name_enc: 1 different\)/);
  await run("UPDATE users SET name = 'Name pre-2' WHERE id = 'pre-2'");
  refused(script('remove-readable-pii.js', [...APPLY, `--backup-dir=${path.join(backups, 'x')}`], { PATH: '', Path: '' }), /mysqldump/);
  assert.equal(Object.keys(await left()).length, PII_TABLES.length, 'nothing was removed');
  assert.deepEqual(fs.readdirSync(backups), ['x'], 'no backup was made before these refusals');

  const readable = ['pre1@pii.test', 'pre2@pii.test', 'Name pre-1', 'Name pre-2', '9876500001', 'bill@pii.test', 'Call Billie', 'inv@pii.test', 'a@pii.test', 'b@pii.test'];
  assert.equal(Object.values(findInDump(await dumpText(config), readable).found).flat().length, 14, 'the search finds them before the removal');
  const done = remove(...APPLY);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /STILL in:[^]*older database backup[^]*snapshots[^]*binary logs[^]*doesn't delete any/);
  assert.equal(fs.readdirSync(backups).filter((f) => /^mysql-pre-pii-removal-[\d-]+\.sql\.gz$/.test(f)).length, 1);
  assert.deepEqual(await shapeOf(query), fresh, 'the same tables as a new database');
  assert.deepEqual(findInDump(await dumpText(config), readable).found, {}, 'a full mysqldump has none of them');
  assert.match(verified(), /Checked \d+ row\(s\) with 11 value\(s\)\.\nOK/);

  // Again: nothing to do.
  assert.match(remove(...APPLY).stdout, /Nothing to remove/);
  assert.match(script('encrypt-existing-pii.js', ['--apply']).stdout, /Nothing to do/);

  const srv = await server();
  try {
    const post = async (body) => {
      const res = await fetch(`${srv.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const login = await post({ identifier: 'Pre1@pii.test', password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.deepEqual([login.body.user.email, login.body.user.name], ['pre1@pii.test', 'Name pre-1']);
  } finally { await srv.stop(); }
});

test('an interrupted removal: the rest is untouched, the server refuses, running it again finishes it', async () => {
  // Everything removed; put the readable columns back, with their values.
  for (const t of ['outage_escalations', 'ticket_escalations', 'warranty_alerts', 'activity_log', 'workspace_invites', 'workspaces', 'organization_members', 'organizations', 'users']) await query(`DELETE FROM ${t}`);
  await makeOldSchema(query);
  await addUser('int-1', 'int1@pii.test', '+919876500011');
  await run("INSERT INTO organizations (id, name, owner_user_id) VALUES ('org', 'O', 'int-1')");
  await run("INSERT INTO workspaces (id, organization_id, name, billing_contact_email) VALUES ('ws', 'org', 'W', 'bill@pii.test')");
  await run("INSERT INTO workspace_invites (id, workspace_id, email, invited_by, expires_at) VALUES ('inv', 'ws', 'inv@pii.test', 'int-1', 1)");
  assert.equal(script('encrypt-existing-pii.js', ['--apply']).status, 0);

  const database = require('../db/database');
  const one = await database.connectOne();
  let tables = 0;
  await assert.rejects(removeReadable(one.db, pii, {
    backup: async () => {}, log: () => {},
    beforeTable: async () => { if (++tables > 2) throw new Error('power cut'); },
  }), /power cut/);
  await one.close();
  assert.equal(Object.keys(await left()).length, PII_TABLES.length - 2);
  assert.equal((await left()).users, undefined);
  assert.match((await server(true)).output, /still has readable personal data \(columns team_invites\.email/);

  // In between, the other two scripts leave what is done alone.
  const values = await row("SELECT email_enc, name_enc, phone_enc FROM users WHERE id = 'int-1'");
  verified();
  assert.equal(script('encrypt-existing-pii.js', ['--apply']).status, 0);
  assert.deepEqual(await row("SELECT email_enc, name_enc, phone_enc FROM users WHERE id = 'int-1'"), values);

  const rest = remove(...APPLY);
  assert.equal(rest.status, 0, rest.stdout + rest.stderr);
  assert.match(rest.stdout, /users: 1 row\(s\), done already\n/);
  assert.deepEqual(await shapeOf(query), fresh);
  verified();
  for (const t of PII_TABLES) assert.match(removalSql(t, ['x']), /, ALGORITHM=COPY$/);
  for (const t of ['workspace_invites', 'workspaces', 'organizations', 'users']) await query(`DELETE FROM ${t}`);
});

test('old field-visit photos: positions and picture files, the whole way', async () => {
  const PLACE = 'Gurugram, Haryana', IP = '203.0.113.77', LAT = 28.459497, LON = -77.026638;
  const picture = (name) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`Exif ${name}`), crypto.randomBytes(500)]);
  const files = () => fs.readdirSync(folder).sort();
  const put = (name, bytes = picture(name)) => { fs.writeFileSync(path.join(folder, name), bytes); return bytes; };
  const open = (id) => photoFiles.readPhoto(pii, id);

  await makeOldSchema(query, ['field_visit_photos', 'player_debug_logs']);
  await addNew('int-9');
  await run("INSERT INTO organizations (id, name, owner_user_id) VALUES ('org', 'O', 'int-9')");
  await run("INSERT INTO workspaces (id, organization_id, name) VALUES ('ws', 'org', 'W')");
  await run("INSERT INTO devices (id, workspace_id, name) VALUES ('dev', 'ws', 'D')");
  await run("INSERT INTO field_visits (id, device_id, workspace_id, visit_type) VALUES ('fv', 'dev', 'ws', 'repair')");
  const addPhoto = (id, file) => run('INSERT INTO field_visit_photos (id, visit_id, filepath, latitude, longitude, gps_accuracy_meters, place_name) VALUES (?, ?, ?, ?, ?, ?, ?)', id, 'fv', file, LAT, LON, 8.5, PLACE);
  for (let i = 1; i <= 4; i++) await addPhoto(`ph${i}`, `old${i}.jpg`);
  await run('INSERT INTO player_debug_logs (device_id, ip) VALUES (?, ?)', 'dev', IP);
  const old = Object.fromEntries([1, 2, 3, 4].map((i) => [`ph${i}`, put(`old${i}.jpg`)]));
  old['gone.png'] = put('gone.png');   // its visit was deleted
  put('.gitkeep', Buffer.alloc(0));
  const originals = files();

  assert.match((await server(true)).output, /columns field_visit_photos\.latitude, field_visit_photos\.longitude, [^)]*player_debug_logs\.ip\)/);
  const dry = script('encrypt-existing-pii.js');
  assert.match(dry.stdout, /field_visit_photos: 4 row\(s\), 4 to encrypt\nplayer_debug_logs: 1 row\(s\), 1 to encrypt\n[^]*Readable photo files: 5, 5 to encrypt\n/);
  assert.deepEqual(files(), originals);

  // Stopped after two files, then cut off in the middle of the third.
  const database = require('../db/database');
  let one = await database.connectOne();
  let n = 0;
  assert.deepEqual(await photoFiles.encryptPhotos(one.db, pii, { apply: true, stopped: () => ++n > 2 }), { files: 2, toWrite: 2, written: 2, stopped: true });
  await one.close();
  await new Promise((r) => setTimeout(r, 200));   // script() blocks this process: let the connection close first
  assert.equal(files().length, originals.length + 2);
  put('ph2.enc.0123456789ab.tmp', Buffer.from('half'));
  fs.utimesSync(path.join(folder, 'ph2.enc.0123456789ab.tmp'), new Date(0), new Date(0));
  refused(script('verify-pii-copies.js'), /problem\(s\)/);
  refused(remove(...APPLY), /missing or wrong/);
  const applied = script('encrypt-existing-pii.js', ['--apply']);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.match(applied.stdout, /Readable photo files: 5, 3 to encrypt, 3 written\n/);
  assert.deepEqual(files(), [...originals, 'gone.png.enc', 'ph1.enc', 'ph2.enc', 'ph3.enc', 'ph4.enc'].sort());
  for (const [id, bytes] of Object.entries(old)) assert.ok((await open(id)).equals(bytes), id);
  for (const f of originals.filter((x) => x !== '.gitkeep')) assert.ok(fs.readFileSync(path.join(folder, f)).equals(old[f.replace(/^old(\d)\.jpg$/, 'ph$1')]), 'the old files are unchanged');
  assert.match(verified(), /Checked 5 photo file\(s\)\.\n[^]*Still readable, compared and equal: .*5 photo file\(s\)\. Next/);

  // Swapped, damaged, missing: found, nothing is removed, and made again.
  const at = (id) => path.join(folder, `${id}.enc`);
  const one1 = fs.readFileSync(at('ph1'));
  fs.renameSync(at('ph2'), at('ph1'));
  fs.writeFileSync(at('ph2'), one1);
  fs.truncateSync(at('ph3'), 100);
  fs.unlinkSync(at('ph4'));
  const bad = script('verify-pii-copies.js');
  refused(bad, /4 problem\(s\)/);
  assert.match(bad.stdout, /photo files: 3 unreadable\. File IDs: ph1, ph2, ph3\n/);
  assert.match(bad.stdout, /photo files: 1 missing\. File IDs: ph4\n/);
  refused(remove(...APPLY), /4 encrypted photo file\(s\) are missing or wrong \(3 unreadable, 1 missing\)/);
  for (const f of originals) assert.ok(files().includes(f));
  assert.match(script('encrypt-existing-pii.js', ['--apply']).stdout, /5, 4 to encrypt, 4 written/);

  // The columns first; then the files, stopped in between.
  one = await database.connectOne();
  let asked = 0;
  await assert.rejects(removeReadable(one.db, pii, { backup: async () => {}, log: () => {}, stopped: () => ++asked > 4 }), /photo files that are left/);
  await one.close();
  assert.deepEqual(await left(), {});
  assert.deepEqual(files().filter((f) => /\.(jpg|png)$/.test(f)), ['old2.jpg', 'old3.jpg', 'old4.jpg']);
  assert.match((await server(true)).output, /the folder field-visit-photos still has 3 readable photo file\(s\)\. Stop every BeamOS server/);
  assert.match(script('encrypt-existing-pii.js', ['--apply']).stdout, /Readable photo files: 3, 0 to encrypt, 0 written/);
  assert.match(remove().stdout, /photo files to remove: 3\n[^]*Encrypted photo files that are missing or wrong: 0\n/);
  const done = remove(...APPLY);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /photo files: removed 3\n[^]*Older backups of the uploads folder STILL have readable/);
  assert.deepEqual(files(), ['.gitkeep', 'gone.png.enc', 'ph1.enc', 'ph2.enc', 'ph3.enc', 'ph4.enc']);
  for (const [id, bytes] of Object.entries(old)) assert.ok((await open(id)).equals(bytes), id);
  for (const f of files()) assert.ok(!fs.readFileSync(path.join(folder, f)).includes('Exif'), f);
  assert.match(remove(...APPLY).stdout, /Nothing to remove/);
  assert.deepEqual(await shapeOf(query), fresh);

  const photo = openRow('field_visit_photos', await row("SELECT * FROM field_visit_photos WHERE id = 'ph1'"));
  assert.deepEqual([photo.latitude, photo.longitude, photo.gps_accuracy_meters, photo.place_name], [LAT, LON, 8.5, PLACE]);
  assert.deepEqual(findInDump(await dumpText(config), [String(LAT), String(LON), PLACE, IP]).found, {});
  // A photo without any file is a warning.
  fs.unlinkSync(at('ph4'));
  assert.match(verified(), /WARNING: 1 photo\(s\) in the database have no file [^]*Row IDs: ph4\n/);
  // An encrypted value that is no number.
  await run('UPDATE field_visit_photos SET latitude_enc = ? WHERE id = ?', pii.encrypt('north', 'field_visit_photos.latitude'), 'ph1');
  assert.match(script('verify-pii-copies.js').stdout, /field_visit_photos\.latitude_enc: 1 unreadable\. Row IDs: ph1\n/);
  await (async () => { await query('DELETE FROM player_debug_logs'); for (const t of ['field_visits', 'devices', 'workspaces', 'organizations', 'users']) await query(`DELETE FROM ${t}`); })();
  for (const f of files()) fs.unlinkSync(path.join(folder, f));
});

test('verify without readable columns: damaged, moved, missing values and wrong codes are found', async () => {
  for (const [id, phone] of [['v1', '+919876500021'], ['v2', '+919876500022'], ['v3', null], ['v4', '+919876500024'], ['v5', null]]) {
    const w = write('users', { email: `${id}@pii.test`, name: `Name ${id}`, phone });
    await run(`INSERT INTO users (id, ${w.columns}) VALUES (?, ${w.marks})`, id, ...w.values);
  }
  verified();
  await run("UPDATE users SET name_enc = email_enc WHERE id = 'v1'");
  await run("UPDATE users SET email_lookup = REPEAT('0', 64) WHERE id = 'v2'");
  await run("UPDATE users SET email_enc = CONCAT(email_enc, 'x') WHERE id = 'v3'");
  await run("UPDATE users SET phone_enc = NULL WHERE id = 'v4'");
  await run("UPDATE users SET phone_lookup = REPEAT('1', 64) WHERE id = 'v5'");
  const r = script('verify-pii-copies.js');
  refused(r, /5 problem\(s\)/);
  for (const line of ['users.name_enc: 1 unreadable. Row IDs: v1', 'users.email_lookup: 1 different. Row IDs: v2', 'users.email_enc: 1 unreadable. Row IDs: v3', 'users.phone_enc: 2 missing. Row IDs: v4, v5']) assert.ok(r.stdout.includes(line), r.stdout);
  await query('DELETE FROM users');
});

test('the longest values fit, and long key IDs too', async () => {
  const wide = createPiiCrypto(parseSettings({ encryptionKeys: `${'k'.repeat(32)}:${crypto.randomBytes(32).toString('hex')}`, activeKeyId: 'k'.repeat(32), lookupKey: KEYS.PII_LOOKUP_KEY }));
  const long = (n) => '😀'.repeat(n);
  const u = write('users', { email: long(255), name: long(255), phone: `+999${'1'.repeat(11)}`, scim_user_name: long(255), avatar_url: long(500) }, wide);
  await run(`INSERT INTO users (id, ${u.columns}) VALUES ('long', ${u.marks})`, ...u.values);
  assert.ok(wide.encrypt(long(32), 'users.phone').length <= 255);
  await run("INSERT INTO organizations (id, name, owner_user_id) VALUES ('org', 'O', 'long')");
  const w = write('workspaces', { billing_contact_email: long(255), billing_notes: 'x'.repeat(65535) }, wide);
  await run(`INSERT INTO workspaces (id, organization_id, name, ${w.columns}) VALUES ('ws', 'org', 'W', ${w.marks})`, ...w.values);
  for (const [t, extra] of [['outage_escalations', "device_id, workspace_id, outage_start) VALUES (#, 'd', 'ws', 1)"], ['ticket_escalations', "ticket_id, workspace_id) VALUES (#, 't', 'ws')"], ['warranty_alerts', "device_id, workspace_id, warranty_expiry_date) VALUES (#, 'd', 'ws', '2030-01-01')"]]) {
    const r = write(t, { recipient_email: long(500) }, wide);
    await run(`INSERT INTO ${t} (${r.columns}, ${extra.replace('#', r.marks)}`, ...r.values);
    await run(`DELETE FROM ${t}`);
  }
  for (const t of ['workspaces', 'organizations', 'users']) await run(`DELETE FROM ${t}`);
  // One more is refused, without showing the value.
  for (const [t, fields] of Object.entries(FIELDS)) {
    for (const [c, { max, maxBytes }] of Object.entries(fields)) {
      assert.throws(() => write(t, { [c]: 'x'.repeat((max || maxBytes) + 1) }), (e) => e.code === 'PII_TOO_LONG' && e.status === 400 && !e.message.includes('xx'), `${t}.${c}`);
    }
  }
});

test('the scripts refuse without keys and with other keys', async () => {
  for (const name of ['encrypt-existing-pii.js', 'verify-pii-copies.js', 'remove-readable-pii.js']) {
    refused(script(name, [], NONE), /are not set\. They are required/);
    refused(script(name, [], { PII_LOOKUP_KEY: crypto.randomBytes(32).toString('hex') }), /PII_LOOKUP_KEY is not the key/);
  }
  refused(script('migrate-sqlite-to-mysql.js', ['--yes', '--sqlite-path', __filename], NONE), /are not set\. They are required/);
  refused(script('encrypt-existing-pii.js', ['--aply']), /Usage/);
});

test('the upgrade adds the encrypted columns, also after an interruption', async () => {
  db = require('../db/database').db;
  await makeOldSchema(query);
  await addUser('old', 'old@pii.test');
  const missing = [], repair = () => verifyAndRepairSchema(db, { onMissing: (m) => missing.push(...m) });
  await repair();
  const added = await shapeOf(query);
  for (const t of Object.keys(FIELDS)) for (const c of copyColumns(t)) assert.ok(added.columns.some((x) => x.TABLE_NAME === t && x.COLUMN_NAME === c.column), `${t}.${c.column}`);
  // Columns there, indexes not: only the indexes are added.
  for (const t of Object.keys(FIELDS)) for (const i of copyIndexes(t)) await db.exec(`ALTER TABLE ${t} DROP INDEX ${i.name}`);
  await repair();
  assert.deepEqual(await shapeOf(query), added);
  assert.deepEqual(missing, []);
  assert.equal((await row("SELECT name FROM users WHERE id = 'old'")).name, 'Name old');
  await run('DELETE FROM users');
});

test('dry run, stop, resume, run again, verify', async () => {
  for (let i = 0; i < 25; i++) await addUser(`u${String(i).padStart(2, '0')}`, `u${i}@pii.test`, i % 2 ? `+9998765${String(i).padStart(7, '0')}` : null);
  await addUser('accent', 'josé@pii.test');
  await addUser('space', ' space@pii.test');
  await addUser('badphone', 'bad@pii.test', '12');
  await addUser('dup-a', 'dup@pii.test');
  await addUser('dup-b', 'dup@pii.test ');
  await addUser('tel-a', 'tel-a@pii.test', '+919876501234');
  await addUser('tel-b', 'tel-b@pii.test', '9876501234');
  await run("INSERT INTO organizations (id, name, owner_user_id) VALUES ('org', 'O', 'u00')");
  await run("INSERT INTO workspaces (id, organization_id, name, billing_contact_email, updated_at) VALUES ('ws', 'org', 'W', 'bill@pii.test', 1000)");
  await run("INSERT INTO workspace_invites (id, workspace_id, email, invited_by, expires_at) VALUES ('inv', 'ws', 'inv@pii.test', 'u00', 1)");
  await run("INSERT INTO outage_escalations (device_id, workspace_id, outage_start, recipient_email) VALUES ('d', 'ws', 1, 'a@pii.test, b@pii.test'), ('d', 'ws', 2, 'a@pii.test')");
  await checkPiiKeys(db, pii, { preparing: true });
  const copies = async () => Number((await row('SELECT COUNT(name_enc) AS n FROM users')).n);
  const readable = () => query('SELECT id, email, name, phone, updated_at FROM users ORDER BY id');
  const original = await readable();

  const dry = script('encrypt-existing-pii.js');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /users: 32 row\(s\), 28 to encrypt\n/);
  assert.match(dry.stdout, /outage_escalations: 2 row\(s\), 2 to encrypt\n/);
  assert.match(dry.stdout, /start or end: 2\n/);
  assert.match(dry.stdout, /non-ASCII characters: 1\n/);
  assert.match(dry.stdout, /can't have a lookup code: 1\n/);
  assert.match(dry.stdout, /skipped: 4\n/);
  assert.doesNotMatch(dry.stdout, /dup-a|badphone/, 'counts only');
  assert.equal(await copies(), 0);

  let checked = 0;
  const part = await encryptExisting(db, pii, { apply: true, batchSize: 4, stopped: () => ++checked > 15 });
  assert.equal(part.stopped, true);
  const done = await copies();
  assert.ok(done > 0 && done < 28, `${done} written before the stop`);

  const first = script('encrypt-existing-pii.js', ['--apply']);
  assert.equal(first.status, 1, 'some need correcting');
  assert.match(first.stderr, /correct the values above in the database, then run this again/);
  assert.match(first.stdout, new RegExp(`users: 32 row\\(s\\), ${28 - done} to encrypt, ${28 - done} written\n`));
  assert.match(first.stdout, /No lookup code \(not a valid email or number\): users badphone\n/);
  const listed = first.stdout.match(/same email or number as another user: (.*)/)[1].split(', ').sort();
  assert.deepEqual(listed, ['dup-a', 'dup-b', 'tel-a', 'tel-b']);
  assert.deepEqual(await readable(), original, 'readable values and updated_at are unchanged');
  assert.equal(await copies(), 28);
  assert.equal(Number((await row("SELECT updated_at FROM workspaces WHERE id = 'ws'")).updated_at), 1000);

  const all = await db.prepare('SELECT * FROM users ORDER BY id').all();
  const again = script('encrypt-existing-pii.js', ['--apply']);
  assert.match(again.stdout, /users: 32 row\(s\), 0 to encrypt, 0 written\n/);
  assert.deepEqual(await db.prepare('SELECT * FROM users ORDER BY id').all(), all, 'a second run changes nothing');

  const failing = script('verify-pii-copies.js');
  assert.equal(failing.status, 1);
  assert.match(failing.stdout, /users\.email_enc: 4 missing\. Row IDs: dup-a, dup-b, tel-a, tel-b/);
  assert.match(failing.stdout, /users\.phone_lookup: 1 missing \(the value can't have a lookup code\)\. Row IDs: badphone/);
  await run("DELETE FROM users WHERE id IN ('dup-b', 'tel-b', 'badphone')");
  assert.equal((await encryptExisting(db, pii, { apply: true })).written, 2);
  const ok = script('verify-pii-copies.js');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

test('verify finds changed, moved, damaged and leftover copies; the script repairs them', async () => {
  const problems = async () => (await verifyCopies(db, pii)).problems;
  assert.deepEqual(await problems(), {});
  await run("UPDATE users SET name = 'Name changed' WHERE id = 'u01'");
  await run("UPDATE users SET email_lookup = REPEAT('0', 64) WHERE id = 'u02'");
  await run("UPDATE users SET name_enc = email_enc WHERE id = 'u03'");
  await run("UPDATE users SET phone = NULL WHERE id = 'u05'");
  await run("UPDATE users SET email_enc = NULL WHERE id = 'u07'");
  assert.deepEqual(await problems(), {
    'users.name_enc': { different: ['u01'], unreadable: ['u03'] },
    'users.email_lookup': { different: ['u02'] },
    'users.phone_enc': { different: ['u05'] },
    'users.phone_lookup': { different: ['u05'] },
    'users.email_enc': { missing: ['u07'] },
  });
  assert.equal(script('verify-pii-copies.js').status, 1);
  assert.equal((await encryptExisting(db, pii, { apply: true })).written, 5);
  assert.deepEqual(await problems(), {});
});

test('an email that someone else has just used counts as a clash', async () => {
  await addUser('busy', 'busy@pii.test');
  await addUser('late', ' late@pii.test');
  // The script reads the batch, then waits for the row this transaction holds.
  let work;
  await db.transaction(async (tx) => {
    await tx.prepare("SELECT id FROM users WHERE id = 'busy' FOR UPDATE").get();
    work = encryptExisting(db, pii, { apply: true });
    await new Promise((r) => setTimeout(r, 500));
    const n = write('users', { email: 'late@pii.test', name: 'Name n' });
    await tx.prepare(`INSERT INTO users (id, email, name, ${n.columns}) VALUES ('new', 'late@pii.test', 'Name n', ${n.marks})`).run(...n.values);
  })();
  assert.deepEqual([...(await work).clashes], ['late']);
  assert.deepEqual(Object.values((await verifyCopies(db, pii)).problems).flatMap((k) => Object.values(k).flat()).filter((id) => id !== 'late'), []);
});

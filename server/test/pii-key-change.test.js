'use strict';

// scripts/reencrypt-pii.js (move to the active key, retire an old one) and
// scripts/change-pii-lookup-key.js. Uses its own database and keys made per run.

const crypto = require('node:crypto');
const key = () => crypto.randomBytes(32).toString('base64');
const K1 = key(), K2 = key(), LK1 = key(), LK2 = key(), DATA = key();
const settings = (pairs, active, lookup) => ({ PII_ENCRYPTION_KEYS: pairs, PII_ACTIVE_KEY_ID: active, PII_LOOKUP_KEY: lookup });
const OLD = settings(`k1:${K1}`, 'k1', LK1);
const ADDED = settings(`k1:${K1},k2:${K2}`, 'k1', LK1);
const BOTH = settings(`k1:${K1},k2:${K2}`, 'k2', LK1);
const NEW = settings(`k2:${K2}`, 'k2', LK1);
const NEW2 = settings(`k2:${K2}`, 'k2', LK2);
// Before anything that reads the settings.
process.env.MYSQL_DATABASE = `beamos_test_pii_${crypto.randomBytes(4).toString('hex')}`;
Object.assign(process.env, OLD, { DATA_ENCRYPTION_KEY: DATA });

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-uploads-'));
process.env.UPLOADS_DIR = uploads;
const folder = path.join(uploads, 'field-visit-photos');
fs.mkdirSync(folder);
const { execFile } = require('node:child_process');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const { assertSafeTestDb } = require('../lib/test-db-guard');
const { FIELDS, write } = require('../lib/pii-fields');
const { createPiiCrypto, parseSettings, keyIdOf, fileKeyIdOf } = require('../lib/pii-crypto');
const { verifyCopies } = require('../lib/pii-copies');
const photoFiles = require('../lib/photo-files');
const { verifyChain } = require('../lib/activity-chain');
const { countByKey, reencrypt, retire } = require('../scripts/reencrypt-pii');
const { changeLookupKey } = require('../scripts/change-pii-lookup-key');
const { backupTo } = require('../lib/pii-maintenance');
const { startServer } = require('./helpers/spawn-server');
const { insertRow } = require('./helpers/pii-rows');
const { CODE, post } = require('./helpers/otp');

const NAME = config.mysqlDatabase;
const PASSWORD = 'pii-test-pass-1';
const PHONE = '+919876500001';
const make = (e) => createPiiCrypto(parseSettings({ encryptionKeys: e.PII_ENCRYPTION_KEYS, activeKeyId: e.PII_ACTIVE_KEY_ID, lookupKey: e.PII_LOOKUP_KEY }));
const backups = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-backups-'));
const options = () => ({
  host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword,
  ...(config.mysqlSocketPath && { socketPath: config.mysqlSocketPath }), ssl: mysqlTls.mysqlSslOptions(config),
});
let admin, database;
// A connection of its own per statement: some steps refuse while another one is open. The
// pool is used only in the second test.
const query = async (sql, p = []) => {
  const c = await mysql.createConnection({ ...options(), database: NAME });
  try { return (await c.query(sql, p))[0]; } finally { await c.end(); }
};
const handle = { prepare: (sql) => ({ run: (...p) => query(sql, p), all: (...p) => query(sql, p), get: async (...p) => (await query(sql, p))[0] }) };
const TABLES = [...Object.keys(FIELDS), 'pii_key_checks'];
const everything = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await query(`SELECT * FROM ${t} ORDER BY 1, 2`)])));
const counts = async () => Object.fromEntries(await countByKey(handle));
const auditValues = async () => Number((await query('SELECT COUNT(details_enc) + COUNT(ip_address_enc) AS n FROM activity_log'))[0].n);
// The audit log has these entries, and its tamper check passes with the keys of env.
const chainValid = async (env) => { const r = await verifyChain(handle, { pii: make(env) }); assert.deepEqual([r.failures, r.checked > 0], [[], true]); };
const PHOTOS = ['ph1', 'ph2', 'ph3'];
const photoKeys = () => PHOTOS.map((id) => fileKeyIdOf(fs.readFileSync(path.join(folder, `${id}.enc`)))).join();
const photosOpen = async (env) => { for (const id of PHOTOS) assert.equal((await photoFiles.readPhoto(make(env), id)).toString(), `Picture ${id}`); };
const recorded = async () => (await query("SELECT key_id FROM pii_key_checks WHERE purpose = 'encryption' ORDER BY key_id")).map((r) => r.key_id);

const output = (text) => { for (const s of [K1, K2, LK1, LK2, DATA, 'pii.test', 'Name ', '98765']) assert.ok(!text.includes(s), 'prints a key or a value'); return text; };
// Not spawnSync: a server of this test may be running.
const script = (name, env, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [path.join(__dirname, '..', 'scripts', name), ...args], { env: { ...process.env, BACKUP_DIR: backups, ...env }, timeout: 60000 },
    (e, stdout, stderr) => { output(stdout + stderr); resolve({ status: e ? e.code : 0, stdout, stderr }); });
});
const ok = async (p) => { const r = await p; assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };
const refused = async (p, why) => { const r = await p; assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, why); };
const APPLY = ['--apply', `--database=${NAME}`];
const move = (env, ...a) => script('reencrypt-pii.js', env, ...a);
const lookup = (env, ...a) => script('change-pii-lookup-key.js', env, ...a);
const backupCount = () => fs.readdirSync(backups).filter((f) => f.endsWith('.sql.gz')).length;

const server = (env) => startServer({ name: 'pii-keys', env: { ...env, OTP_SENDER: 'dummy', OTP_DUMMY_CODE: CODE, OTP_DUMMY_NUMBERS: PHONE } });
const wontStart = async (env, why) => {
  const r = await startServer({ name: 'pii-keys', env, expectExit: true });
  assert.equal(r.code, 1);
  assert.doesNotMatch(output(r.output), /listening on/);
  assert.match(r.output, why);
};
const signIn = async (srv) => {
  const byEmail = await post(srv.base, '/api/auth/login', { identifier: 'Ann@pii.test', password: PASSWORD });
  assert.equal(byEmail.status, 200, byEmail.text);
  assert.deepEqual([byEmail.body.user.id, byEmail.body.user.email], ['ann', 'ann@pii.test']);
  await query('DELETE FROM otp_codes');
  const sent = await post(srv.base, '/api/auth/otp/send', { phone: PHONE });
  assert.equal(sent.status, 200, sent.text);
  const byCode = await post(srv.base, '/api/auth/otp/verify', { request_id: sent.body.request_id, code: CODE });
  assert.equal(byCode.status, 200, byCode.text);
  assert.deepEqual([byCode.body.user.id, byCode.body.user.phone], ['ann', PHONE]);
};
const withServer = async (env, work = signIn) => { const srv = await server(env); try { await work(srv); output(srv.output()); } finally { await srv.stop(); } };
const withOther = async (work) => { const c = await mysql.createConnection({ ...options(), database: NAME }); try { await work(); } finally { await c.end(); } };

before(async () => {
  assertSafeTestDb({ database: NAME, user: config.mysqlUser });
  admin = await mysql.createConnection(options());
  await admin.query(`CREATE DATABASE \`${NAME}\``);
  await (await server(OLD)).stop();
  database = require('../db/database');
  const add = (table, values) => insertRow(handle, table, values);
  await add('users', { id: 'ann', email: 'ann@pii.test', name: 'Name ann', phone: PHONE, avatar_url: 'https://pii.test/a.png', password_hash: bcrypt.hashSync(PASSWORD, 4), phone_verified_at: 1, phone_verified_by: 'dummy', updated_at: 1000 });
  for (let i = 0; i < 20; i++) await add('users', { id: `u${String(i).padStart(2, '0')}`, email: `u${i}@pii.test`, name: `Name ${i}`, updated_at: 1000 });
  await query("INSERT INTO organizations (id, name, owner_user_id) VALUES ('org', 'O', 'ann')");
  await add('workspaces', { id: 'ws', organization_id: 'org', name: 'W', billing_contact_email: 'bill@pii.test', billing_notes: 'Call bill@pii.test', updated_at: 1000 });
  await add('workspace_invites', { id: 'inv', workspace_id: 'ws', email: 'inv@pii.test', invited_by: 'ann', expires_at: 1 });
  await add('outage_escalations', { device_id: 'd', workspace_id: 'ws', outage_start: 1, recipient_email: 'a@pii.test, b@pii.test' });
  await query("INSERT INTO devices (id, workspace_id, name) VALUES ('d', 'ws', 'D')");
  await query("INSERT INTO field_visits (id, device_id, workspace_id, visit_type) VALUES ('fv', 'd', 'ws', 'repair')");
  for (const id of PHOTOS) {
    await add('field_visit_photos', { id, visit_id: 'fv', filepath: `${id}.jpg`, latitude: 28.5, longitude: 77.5, gps_accuracy_meters: 5, place_name: 'Gurugram' });
    await photoFiles.savePhoto(make(OLD), id, Buffer.from(`Picture ${id}`));
  }
  await add('player_debug_logs', { ip: '203.0.113.77' });
});
after(async () => {
  if (database) await database.db.close();
  await admin.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await admin.end();
  for (const dir of [backups, uploads]) fs.rmSync(dir, { recursive: true, force: true });
});

test('two backups directly after each other; an existing file is never overwritten', async (t) => {
  const dir = path.join(backups, 'twice');
  // 1 ms apart, in the same second.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 2, 3, 4, 5, 6) });
  const first = await backupTo(config, dir, 'test');
  assert.equal(path.basename(first), 'mysql-pre-test-20260102-030405-006.sql.gz');
  const content = fs.readFileSync(first);
  await assert.rejects(backupTo(config, dir, 'test'), /already exists/);
  t.mock.timers.tick(1);
  const second = await backupTo(config, dir, 'test');
  assert.deepEqual(fs.readdirSync(dir), [first, second].map((f) => path.basename(f)));
  assert.deepEqual(fs.readFileSync(first), content);
});

// ann: email, name, phone, picture. 20 users: email, name. The workspace, invite, escalation.
// 3 photos: position and place. One IP address of a player's log. Every sign-in adds audit entries: total() counts them too.
const PERSONAL = 4 + 20 * 2 + 2 + 1 + 1 + 3 * 4 + 1;
const total = async () => PERSONAL + await auditValues();
test('a full encryption key change: add, activate, re-encrypt with a server running, retire, start without it', async () => {
  // Not before a server has started with the new key.
  await refused(move(BOTH), /has not recorded these PII keys yet: start the server with them first/);
  await withServer(ADDED);
  assert.deepEqual(await recorded(), ['k1', 'k2']);
  assert.ok(await auditValues() > 0);
  await chainValid(OLD);
  assert.match(await ok(move(ADDED)), new RegExp(`k1 \\(active\\): ${await total()} value\\(s\\)\\n\\nTo encrypt again with "k1": 0\\n`));

  const srv = await server(BOTH);
  try {
    const before = await everything(), n = await total();
    assert.match(await ok(move(BOTH)), new RegExp(`k1: ${n} value\\(s\\)\\n\\nTo encrypt again with "k2": ${n}\\nPhoto files to encrypt again with "k2": 3\\n`));
    assert.equal(photoKeys(), 'k1,k1,k1');
    for (const db of [[], ['--database='], [`--database=${NAME.toUpperCase()}`], ['--database=beamos']]) await refused(move(BOTH, '--apply', ...db), /needs the exact name of the database/);
    await refused(move(BOTH, '--aply'), /Usage/);
    await refused(move({ ...BOTH, PATH: '', Path: '' }, ...APPLY), /mysqldump/);
    assert.deepEqual(await everything(), before, 'nothing was changed');
    assert.equal(backupCount(), 0);

    const done = await ok(move(BOTH, ...APPLY));
    assert.match(done, new RegExp(`Backup: .*mysql-pre-pii-reencrypt-[^]*per key ID now:\\n  k2 \\(active\\): ${n} value\\(s\\)\\n`));
    assert.equal(backupCount(), 1);
    assert.match(done, /photo files: 3 encrypted again\n\nEncrypted photo files per key ID now:\n  k2 \(active\): 3 file\(s\)\n/);
    assert.equal(photoKeys(), 'k2,k2,k2');
    await photosOpen(NEW);
    // Only the encrypted values are different.
    const now = await everything(), plain = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([c]) => !c.endsWith('_enc'))));
    for (const t of TABLES) assert.deepEqual(plain(now[t]), plain(before[t]), t);
    assert.ok(now.users.every((u) => keyIdOf(u.email_enc) === 'k2' && u.updated_at === 1000));
    await chainValid(NEW);
    assert.match(await ok(move(BOTH, ...APPLY)), /Nothing to do/);
    assert.equal(backupCount(), 1, 'no backup when there is nothing to do');
    await signIn(srv);

    await refused(move(BOTH, '--retire=k1', ...APPLY), /\d+ other connection\(s\) to this database\. Stop every BeamOS server/);
  } finally { await srv.stop(); }

  await wontStart(NEW, /no key with ID "k1", which this database uses\. Add it again/);

  // Every reason not to retire. None of them removes the check row.
  const active = [`--database=${NAME}`, '--apply'];
  await refused(move(BOTH, '--retire=k2', ...active), /"k2" is the active key/);
  await refused(move(BOTH, '--retire=k9', ...active), /no key with ID "k9" recorded \(recorded: k1, k2\)/);
  await refused(move(BOTH, '--retire=', ...active), /no key with ID ""/);
  await refused(move(BOTH, '--retire=k1', '--apply'), /needs the exact name of the database/);
  await refused(move(BOTH, '--retire=k1', '--apply', '--database=beamos'), /needs the exact name of the database/);
  await refused(move({ ...BOTH, PATH: '', Path: '' }, '--retire=k1', ...active), /mysqldump/);
  const u5 = (await query("SELECT name_enc, email_lookup FROM users WHERE id = 'u05'"))[0];
  await query("UPDATE users SET name_enc = ? WHERE id = 'u05'", [make(OLD).encrypt('Name 5', 'users.name')]);
  assert.match(await ok(move(BOTH, '--retire=k1')), /Values that still use "k1": 1\nPhoto files that still use "k1": 0\nOther connections to this database: 0\n/);
  await refused(move(BOTH, '--retire=k1', ...active), /1 value\(s\) still use the key "k1"/);
  await query("UPDATE users SET name_enc = 'damaged' WHERE id = 'u05'");
  await refused(move(BOTH, '--retire=k1', ...active), /1 encrypted value\(s\) or lookup code\(s\) are missing or wrong \(users\.name_enc: 1 unreadable\)/);
  await refused(move(BOTH, ...APPLY), /1 row\(s\) have a value that can't be read\. They were not changed: users u05/);
  await query("UPDATE users SET name_enc = ? WHERE id = 'u05'", [u5.name_enc]);
  // A photo file that still uses the key, is damaged, or isn't in the folder of the settings.
  await photoFiles.savePhoto(make(OLD), 'ph2', Buffer.from('Picture ph2'));
  assert.match(await ok(move(BOTH, '--retire=k1')), /Photo files that still use "k1": 1\n/);
  await refused(move(BOTH, '--retire=k1', ...active), /1 photo file\(s\) still use the key "k1"/);
  const backupsNow = backupCount();
  assert.match(await ok(move(BOTH, ...APPLY)), /photo files: 1 encrypted again/);
  assert.equal(backupCount(), backupsNow, 'files alone need no database backup');
  const ph2 = path.join(folder, 'ph2.enc'), good = fs.readFileSync(ph2);
  fs.writeFileSync(ph2, good.subarray(0, good.length - 1));
  await refused(move(BOTH, '--retire=k1', ...active), /1 encrypted photo file\(s\) are missing or wrong \(1 unreadable\)/);
  fs.unlinkSync(ph2);
  await refused(move(BOTH, '--retire=k1', ...active), /1 photo\(s\) in the database have no file in the folder[^]*--missing-photos=1/);
  await refused(move({ ...BOTH, UPLOADS_DIR: path.join(uploads, 'wrong') }, '--retire=k1', ...active), /3 photo\(s\) in the database have no file/);
  fs.writeFileSync(ph2, good);
  await refused(move(BOTH, '--retire=k1', '--missing-photos=1', ...active), /0 photo\(s\) in the database have no file/);
  // One damaged file doesn't stop the others.
  fs.writeFileSync(ph2, 'damaged');
  await photoFiles.savePhoto(make(OLD), 'ph3', Buffer.from('Picture ph3'));
  await refused(move(BOTH, ...APPLY), /1 photo file\(s\) can't be read\. They were not changed: ph2/);
  fs.writeFileSync(ph2, good);
  assert.equal(photoKeys(), 'k2,k2,k2');
  await withOther(() => refused(move(BOTH, '--retire=k1', ...active), /1 other connection/));
  // Something connects after the backup.
  const one = await database.connectOne();
  let late;
  await assert.rejects(retire(one.db, make(BOTH), 'k1', { log: () => {}, backup: async () => { late = await mysql.createConnection({ ...options(), database: NAME }); } }), /1 other connection/);
  await late.end();
  await one.close();
  assert.deepEqual(await recorded(), ['k1', 'k2']);

  assert.match(await ok(move(BOTH, '--retire=k1')), /Values that still use "k1": 0\nPhoto files that still use "k1": 0\nOther connections to this database: 0\n/);
  assert.deepEqual(await recorded(), ['k1', 'k2'], 'a dry run');
  assert.match(await ok(move(BOTH, '--retire=k1', ...active)), /Backup: .*mysql-pre-pii-key-retire-[^]*no longer needs the key "k1"\.\nNext, BEFORE any server starts: remove it from PII_ENCRYPTION_KEYS/);
  assert.deepEqual(await recorded(), ['k2']);
  await refused(move(NEW, '--retire=k1', ...active), /If it was retired already, there is nothing left to do/);

  await withServer(NEW);
  await photosOpen(NEW);
  assert.deepEqual(await recorded(), ['k2']);
  await chainValid(NEW);
  assert.match(await ok(script('verify-pii-copies.js', NEW)), new RegExp(`with ${await total()} value\\(s\\)\\.\\nOK`));
});

test('stopped re-encryption continues; a save during the run is kept', async () => {
  // Back to the old key, with both allowed.
  const back = settings(`k1:${K1},k2:${K2}`, 'k1', LK1);
  await withServer(back, async () => {});
  const { db } = database;
  let checked = 0;
  const part = await reencrypt(db, make(back), { batchSize: 4, stopped: () => ++checked > 3 });
  assert.deepEqual([part.stopped, part.rows], [true, 12]);
  let files = 0;
  const some = await photoFiles.reencryptPhotos(make(back), { stopped: () => ++files > 1 });
  assert.deepEqual([some.stopped, some.written, photoKeys()], [true, 1, 'k1,k2,k2']);
  await photosOpen(back);
  const mixed = await counts();
  assert.deepEqual([mixed.k1, mixed.k1 + mixed.k2], [4 + 11 * 2, await total()]);
  assert.equal((await verifyCopies(db, make(back))).bad, 0);
  await chainValid(back);

  // The script has read the batch and waits for this row; the save uses the other key, like a
  // server that hasn't got the new PII_ACTIVE_KEY_ID yet.
  let work;
  await db.transaction(async (tx) => {
    await tx.prepare("SELECT id FROM users WHERE id = 'u15' FOR UPDATE").get();
    work = reencrypt(db, make(back), { batchSize: 100 });
    await new Promise((r) => setTimeout(r, 500));
    const w = write('users', { email: 'changed@pii.test', name: 'Name changed' }, make(NEW));
    await tx.prepare(`UPDATE users SET ${w.set} WHERE id = 'u15'`).run(...w.values);
  })();
  assert.deepEqual((({ bad, stopped }) => ({ bad, stopped }))(await work), { bad: [], stopped: false });
  assert.deepEqual(await counts(), { k1: await total() });
  const [u15] = await query("SELECT * FROM users WHERE id = 'u15'");
  assert.deepEqual([make(OLD).decrypt(u15.email_enc, 'users.email'), make(OLD).decrypt(u15.name_enc, 'users.name'), u15.email_lookup], ['changed@pii.test', 'Name changed', make(OLD).lookup('changed@pii.test', 'email')]);

  assert.equal((await verifyCopies(db, make(back))).bad, 0);
  // For the next test: everything on k2, k1 retired.
  assert.equal((await photoFiles.reencryptPhotos(make(BOTH))).written, 1);
  await reencrypt(db, make(BOTH));
  await db.prepare("DELETE FROM pii_key_checks WHERE key_id = 'k1'").run();
});

test('a lookup key change: refusals, a failure that changes nothing, the change, sign-in', async () => {
  // The pool of the test before has open connections: they would be "other connections".
  await database.db.close();
  database = null;
  const WITH = { ...NEW, PII_NEW_LOOKUP_KEY: LK2 };
  const original = await everything(), backupsBefore = backupCount();

  await refused(lookup(NEW), /PII_NEW_LOOKUP_KEY is not set/);
  await refused(lookup({ ...NEW, PII_NEW_LOOKUP_KEY: 'short' }), /PII_NEW_LOOKUP_KEY must be 32 bytes/);
  await refused(lookup({ ...NEW, PII_NEW_LOOKUP_KEY: LK1 }), /PII_NEW_LOOKUP_KEY is the same key as PII_LOOKUP_KEY/);
  await refused(lookup({ ...NEW, PII_NEW_LOOKUP_KEY: K2 }), /PII_NEW_LOOKUP_KEY is the same key as PII_ENCRYPTION_KEYS entry 1/);
  await refused(lookup({ ...NEW, PII_NEW_LOOKUP_KEY: DATA }), /PII_NEW_LOOKUP_KEY is the same key as DATA_ENCRYPTION_KEY/);
  await refused(lookup({ ...NEW, PII_LOOKUP_KEY: '', PII_NEW_LOOKUP_KEY: LK2 }), /PII_LOOKUP_KEY must be set/);
  await refused(lookup({ ...NEW, PII_LOOKUP_KEY: key(), PII_NEW_LOOKUP_KEY: LK2 }), /PII_LOOKUP_KEY is not the key the lookup codes in this database were made with/);
  await refused(lookup(WITH, '--apply'), /needs the exact name of the database/);
  await refused(lookup(WITH, '--apply', '--database=beamos'), /needs the exact name of the database/);
  await refused(lookup(WITH, '--new-key=x'), /Usage/);
  await withOther(() => refused(lookup(WITH, ...APPLY), /1 other connection\(s\)/));
  await refused(lookup({ ...WITH, PATH: '', Path: '' }, ...APPLY), /mysqldump/);
  await query("UPDATE users SET email_lookup = REPEAT('0', 64) WHERE id = 'u03'");
  await refused(lookup(WITH, ...APPLY), /1 encrypted value\(s\) or lookup code\(s\) are missing or wrong \(users\.email_lookup: 1 different\)/);
  await query('UPDATE users SET email_lookup = ? WHERE id = ?', [make(NEW).lookup('u3@pii.test', 'email'), 'u03']);
  assert.match(await ok(lookup(WITH)), /users: 21 email code\(s\), 1 phone code\(s\)\nworkspace_invites: 1 email code\(s\)\n[^]*missing or wrong: 0\nOther connections to this database: 0\n/);
  assert.deepEqual(await everything(), original);
  assert.equal(backupCount(), backupsBefore + 1, 'only the damaged value was found after the backup');

  // Every code is written, then it fails: nothing is changed, and the old key still works.
  await inOneConnection(async (db) => {
    await assert.rejects(changeLookupKey(db, make(NEW), make(NEW2), {
      backup: async () => {}, log: () => {},
      beforeCommit: async () => {
        assert.equal((await db.prepare("SELECT email_lookup FROM users WHERE id = 'ann'").get()).email_lookup, make(NEW2).lookup('ann@pii.test', 'email'));
        throw new Error('power cut');
      },
    }), /power cut/);
    // The connection is usable again: not locked, and saving at once.
    assert.equal(Number((await db.prepare('SELECT @@autocommit AS a').get()).a), 1);
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM devices').get()).n), 1);
  });
  assert.deepEqual(await everything(), original);
  // The connection breaks before the end.
  await inOneConnection(async (db) => {
    await assert.rejects(changeLookupKey(db, make(NEW), make(NEW2), {
      backup: async () => {}, log: () => {},
      beforeCommit: async () => { await query(`KILL ${(await db.prepare('SELECT CONNECTION_ID() AS id').get()).id}`); await db.prepare('SELECT 1').get(); },
    }));
  });
  assert.deepEqual(await everything(), original);
  const advice = /before scripts\/change-pii-lookup-key\.js has finished, PII_LOOKUP_KEY must be the old key; after that, the new one\. Set the other one/;
  await wontStart(NEW2, advice);
  await withServer(NEW);

  const before = await everything();
  assert.match(await ok(lookup(WITH, ...APPLY)), /Backup: .*mysql-pre-pii-lookup-key-[^]*Done\. 23 lookup code\(s\) were made again[^]*set PII_LOOKUP_KEY to the new key/);
  const now = await everything();
  const codes = (rows) => rows.map((r) => [r.email_lookup, r.phone_lookup]);
  const rest = (rows) => rows.map(({ email_lookup, phone_lookup, ...r }) => r);
  for (const t of Object.keys(FIELDS)) assert.deepEqual(rest(now[t]), rest(before[t]), t);
  assert.ok(now.users.every((u, i) => u.email_lookup !== codes(before.users)[i][0]));
  assert.match(await ok(script('verify-pii-copies.js', NEW2)), /\nOK/);
  await chainValid(NEW2);
  assert.match(await ok(lookup(WITH, ...APPLY)), /already uses the new lookup key\. Nothing to do/);

  await wontStart(NEW, advice);
  await withServer(NEW2, async (srv) => {
    await signIn(srv);
    // The unique codes still refuse a second account.
    const token = (await post(srv.base, '/api/auth/login', { identifier: 'ann@pii.test', password: PASSWORD })).body.token;
    const taken = await post(srv.base, '/api/auth/register', { email: 'U3@pii.test', password: PASSWORD, name: 'Name x', phone: '+919876500099' }, token);
    assert.equal(taken.status, 409, taken.text);
  });
});

// One connection like the scripts' own.
async function inOneConnection(work) {
  const conn = await mysql.createConnection({ ...options(), database: NAME });
  conn.on('error', () => {});
  const h = (sql) => ({ run: (...p) => conn.query(sql, p), all: async (...p) => (await conn.query(sql, p))[0], get: async (...p) => (await conn.query(sql, p))[0][0] });
  try { await work({ prepare: h, exec: (sql) => conn.query(sql) }); } finally { conn.destroy(); }
}

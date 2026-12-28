'use strict';

// Personal data saved before the PII keys: the schema upgrade, lib/pii-copies.js, and the
// scripts encrypt-existing-pii.js and verify-pii-copies.js. Uses its own database.

const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { KEYS } = require('./helpers/pii-write-paths');

process.env.MYSQL_DATABASE = `beamos_test_pii_${crypto.randomBytes(4).toString('hex')}`;
Object.assign(process.env, KEYS);

const mysql = require('mysql2/promise');
const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const { assertSafeTestDb } = require('../lib/test-db-guard');
const { FIELDS, copyColumns, copyIndexes, write } = require('../lib/pii-fields');
const { piiCrypto, createPiiCrypto, parseSettings } = require('../lib/pii-crypto');
const { encryptExisting, verifyCopies } = require('../lib/pii-copies');
const { verifyAndRepairSchema } = require('../lib/schema-check');
const { checkPiiKeys } = require('../lib/pii-key-check');
const { startServer } = require('./helpers/spawn-server');

const NAME = config.mysqlDatabase;
const pii = piiCrypto();
let admin, db;
const run = (sql, ...p) => db.prepare(sql).run(...p);
const row = (sql, ...p) => db.prepare(sql).get(...p);
const addUser = (id, email, phone = null, name = `Name ${id}`) => run('INSERT INTO users (id, email, phone, name, updated_at) VALUES (?, ?, ?, ?, 1000)', id, email, phone, name);
const script = (name, args = [], env = {}) => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', name), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60000 });
  for (const secret of ['pii.test', 'Name ', '98765', KEYS.PII_LOOKUP_KEY, KEYS.PII_ENCRYPTION_KEYS.slice(3)]) assert.ok(!(r.stdout + r.stderr).includes(secret), `${name} prints a value`);
  return r;
};

before(async () => {
  assertSafeTestDb({ database: NAME, user: config.mysqlUser });
  admin = await mysql.createConnection({
    host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword,
    ...(config.mysqlSocketPath && { socketPath: config.mysqlSocketPath }), ssl: mysqlTls.mysqlSslOptions(config),
  });
  await admin.query(`CREATE DATABASE \`${NAME}\``);
  const database = require('../db/database');
  await database.initDb();
  db = database.db;
});
after(async () => {
  if (db) await db.close();
  await admin.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await admin.end();
});

test('the upgrade of an existing database gives the same columns and indexes as a new one, also after an interruption', async () => {
  const shape = async () => {
    const tables = Object.keys(FIELDS), marks = tables.map(() => '?').join(', ');
    return {
      columns: await db.prepare(`SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${marks}) ORDER BY 1, 2`).all(...tables),
      indexes: await db.prepare(`SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${marks}) ORDER BY 1, 2, 3`).all(...tables),
    };
  };
  const fresh = await shape();
  const names = fresh.columns.map((c) => `${c.TABLE_NAME}.${c.COLUMN_NAME}`);
  for (const t of Object.keys(FIELDS)) for (const c of copyColumns(t)) assert.ok(names.includes(`${t}.${c.column}`), `${t}.${c.column}`);

  for (const t of Object.keys(FIELDS)) await db.exec(`ALTER TABLE ${t} ${copyColumns(t).map((c) => `DROP COLUMN ${c.column}`).join(', ')}`);
  await addUser('old', 'old@pii.test');
  const missing = [];
  await verifyAndRepairSchema(db, { onMissing: (m) => missing.push(...m) });
  assert.deepEqual(await shape(), fresh);

  // Columns there, indexes not: only the indexes are added.
  for (const t of Object.keys(FIELDS)) for (const i of copyIndexes(t)) await db.exec(`ALTER TABLE ${t} DROP INDEX ${i.name}`);
  await verifyAndRepairSchema(db, { onMissing: (m) => missing.push(...m) });
  assert.deepEqual(await shape(), fresh);
  assert.deepEqual(missing, []);
  assert.equal((await row("SELECT name, updated_at FROM users WHERE id = 'old'")).name, 'Name old');
  await run('DELETE FROM users');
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
});

test('a database from before the keys: the server refuses, the script prepares it, the server starts', async () => {
  const recorded = async () => (await db.prepare('SELECT * FROM pii_key_checks').all()).length;
  const start = (env = {}, expectExit = false) => startServer({ name: 'pii-prepare', env: { ...KEYS, ...env }, ...(expectExit && { expectExit }) });
  for (const t of Object.keys(FIELDS)) await db.exec(`ALTER TABLE ${t} ${copyColumns(t).map((c) => `DROP COLUMN ${c.column}`).join(', ')}`);
  await db.exec('DROP TABLE pii_key_checks');
  await addUser('pre-1', 'pre1@pii.test', '+919876500001');
  await addUser('pre-2', ' PRE1@pii.test');

  // Counts first, on the old tables: nothing is written.
  const dry = script('encrypt-existing-pii.js');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /users: 2 row\(s\), 0 need copies\n[^]*skipped: 2\n/);
  assert.equal(await row("SELECT 1 AS hit FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pii_key_checks'"), undefined);

  // Two users with the same email: refused before the keys are recorded, so that a server
  // without keys can still start to correct them.
  const clash = script('encrypt-existing-pii.js', ['--apply']);
  assert.equal(clash.status, 1);
  assert.match(clash.stdout, /same email or number as another user: pre-1, pre-2/);
  assert.match(clash.stderr, /the keys are not recorded/);
  assert.equal(await recorded(), 0);
  await run("UPDATE users SET email = 'pre2@pii.test' WHERE id = 'pre-2'");

  const refused = await start({}, true);
  assert.equal(refused.code, 1);
  assert.doesNotMatch(refused.output, /listening on|pii\.test|Name |98765/);
  assert.match(refused.output, /users\.email: 2, users\.name: 2, users\.phone: 1\)\. Run "node scripts\/encrypt-existing-pii\.js --apply"/);
  assert.equal(await recorded(), 0, 'a refused server records nothing');

  const applied = script('encrypt-existing-pii.js', ['--apply']);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(await recorded(), 2);
  assert.equal(script('verify-pii-copies.js').status, 0);
  await (await start()).stop();

  // One lookup code gone.
  await run("UPDATE users SET phone_lookup = NULL WHERE id = 'pre-1'");
  assert.match((await start({}, true)).output, /\(users\.phone: 1\)/);
  for (const t of ['users', 'pii_key_checks']) await run(`DELETE FROM ${t}`);
});

test('the scripts refuse without keys, with other keys, and verify before the keys are recorded', async () => {
  const none = { PII_ENCRYPTION_KEYS: '', PII_ACTIVE_KEY_ID: '', PII_LOOKUP_KEY: '' };
  const refused = (r, why) => { assert.equal(r.status, 1); assert.match(r.stderr, why); };
  refused(script('verify-pii-copies.js'), /has not recorded these PII keys yet/);
  assert.equal((await db.prepare('SELECT * FROM pii_key_checks').all()).length, 0);
  await checkPiiKeys(db, pii);
  for (const s of ['encrypt-existing-pii.js', 'verify-pii-copies.js']) {
    refused(script(s, [], none), /are not set/);
    refused(script(s, [], { PII_LOOKUP_KEY: crypto.randomBytes(32).toString('hex') }), /PII_LOOKUP_KEY is not the key/);
  }
  refused(script('encrypt-existing-pii.js', ['--aply']), /Usage/);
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
  const copies = async () => Number((await row('SELECT COUNT(name_enc) AS n FROM users')).n);
  const readable = () => db.prepare('SELECT id, email, name, phone, updated_at FROM users ORDER BY id').all();
  const original = await readable();

  const dry = script('encrypt-existing-pii.js');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /users: 32 row\(s\), 28 need copies\n/);
  assert.match(dry.stdout, /outage_escalations: 2 row\(s\), 2 need copies\n/);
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
  assert.equal(first.status, 1, 'the server would still refuse');
  assert.match(first.stderr, /refuses to start with the keys until the values above are corrected/);
  assert.match(first.stdout, new RegExp(`users: 32 row\\(s\\), ${28 - done} need copies, ${28 - done} written\n`));
  assert.match(first.stdout, /No lookup code \(not a valid email or number\): users badphone\n/);
  const listed = first.stdout.match(/same email or number as another user: (.*)/)[1].split(', ').sort();
  assert.deepEqual(listed, ['dup-a', 'dup-b', 'tel-a', 'tel-b']);
  assert.deepEqual(await readable(), original, 'readable values and updated_at are unchanged');
  assert.equal(await copies(), 28);
  assert.equal(Number((await row("SELECT updated_at FROM workspaces WHERE id = 'ws'")).updated_at), 1000);

  const all = await db.prepare('SELECT * FROM users ORDER BY id').all();
  const again = script('encrypt-existing-pii.js', ['--apply']);
  assert.match(again.stdout, /users: 32 row\(s\), 0 need copies, 0 written\n/);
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

test('while the server runs: its save wins, and an email it has just used counts as a clash', async () => {
  await addUser('busy', 'busy@pii.test');
  await addUser('late', ' late@pii.test');
  // The script reads the batch, then waits for the row this save holds.
  let work;
  await db.transaction(async (tx) => {
    await tx.prepare("SELECT id FROM users WHERE id = 'busy' FOR UPDATE").get();
    work = encryptExisting(db, pii, { apply: true });
    await new Promise((r) => setTimeout(r, 500));
    const w = write('users', { name: 'Name saved' });
    await tx.prepare(`UPDATE users SET ${w.set} WHERE id = 'busy'`).run(...w.values);
    const n = write('users', { email: 'late@pii.test', name: 'Name n' });
    await tx.prepare(`INSERT INTO users (id, ${n.columns}) VALUES ('new', ${n.marks})`).run(...n.values);
  })();
  const r = await work;
  assert.deepEqual([...r.clashes], ['late']);
  assert.equal(pii.decrypt((await row("SELECT name_enc FROM users WHERE id = 'busy'")).name_enc, 'users.name'), 'Name saved');
  assert.deepEqual(Object.values((await verifyCopies(db, pii)).problems).flatMap((k) => Object.values(k).flat()).filter((id) => id !== 'late'), []);
});

'use strict';

// lib/pii-key-check.js: what a server does at startup with right, wrong or missing PII keys.
// Uses its own database: a check value left in the shared one would stop every other
// test's server.

const crypto = require('crypto');
process.env.MYSQL_DATABASE = `beamos_test_pii_${crypto.randomBytes(4).toString('hex')}`;

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const { assertSafeTestDb } = require('../lib/test-db-guard');
const { createPiiCrypto, parseSettings } = require('../lib/pii-crypto');
const { checkPiiKeys } = require('../lib/pii-key-check');
const { startServer } = require('./helpers/spawn-server');

const NAME = config.mysqlDatabase;
const key = () => crypto.randomBytes(32).toString('base64');
const K1 = key(), K2 = key(), LK = key();
const settings = (encryptionKeys, activeKeyId = 'k1', lookupKey = LK) => ({ encryptionKeys, activeKeyId, lookupKey });
const make = (...a) => createPiiCrypto(parseSettings(settings(...a)));
const env = (s) => ({ PII_ENCRYPTION_KEYS: s.encryptionKeys, PII_ACTIVE_KEY_ID: s.activeKeyId, PII_LOOKUP_KEY: s.lookupKey });
const NO_PII = { PII_ENCRYPTION_KEYS: '', PII_ACTIVE_KEY_ID: '', PII_LOOKUP_KEY: '' };

let admin, db;
const recorded = async () => (await db.prepare('SELECT purpose, key_id FROM pii_key_checks ORDER BY purpose, key_id').all()).map((r) => `${r.purpose}:${r.key_id}`);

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
beforeEach(() => db.prepare('DELETE FROM pii_key_checks').run());

test('valid settings: records the keys once, then only verifies; a new key is added', async () => {
  await checkPiiKeys(db, make(`k1:${K1}`));
  const first = await db.prepare('SELECT * FROM pii_key_checks').all();
  await checkPiiKeys(db, make(`k1:${K1}`));
  assert.deepEqual(await db.prepare('SELECT * FROM pii_key_checks').all(), first);
  await checkPiiKeys(db, make(`k1:${K1},k2:${K2}`, 'k2'));
  assert.deepEqual(await recorded(), ['encryption:k1', 'encryption:k2', 'lookup:']);
});

test('a wrong or missing key is refused, and nothing is recorded by that server', async () => {
  await checkPiiKeys(db, make(`k1:${K1}`));
  const before = await recorded();
  await assert.rejects(checkPiiKeys(db, make(`k2:${K2},k1:${key()}`)), /key with ID "k1".*is not the key/);
  await assert.rejects(checkPiiKeys(db, make(`k2:${K2}`, 'k2')), /no key with ID "k1"/);
  await assert.rejects(checkPiiKeys(db, make(`k1:${K1},k2:${K2}`, 'k1', key())), /PII_LOOKUP_KEY is not the key/);
  assert.deepEqual(await recorded(), before);
});

test('servers starting together: same keys all start; different keys, only one does', async () => {
  await Promise.all(Array.from({ length: 6 }, () => checkPiiKeys(db, make(`k1:${K1}`))));
  assert.deepEqual(await recorded(), ['encryption:k1', 'lookup:']);

  await db.prepare('DELETE FROM pii_key_checks').run();
  const r = await Promise.allSettled([checkPiiKeys(db, make(`k1:${K1}`)), checkPiiKeys(db, make(`k1:${K2}`))]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual(await recorded(), ['encryption:k1', 'lookup:']);
});

test('the real server: starts, or exits before it listens', async (t) => {
  const run = async (name, e) => {
    const r = await startServer({ name, env: e, expectExit: true });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.output, /listening on/);
    for (const k of [K1, K2, LK]) assert.ok(!r.output.includes(k), 'the output shows a key');
    return r.output;
  };
  const start = async (name, e, line) => {
    const srv = await startServer({ name, env: e });
    t.after(() => srv.stop());
    assert.match(srv.output(), line);
    await srv.stop();
  };
  assert.match(await run('pii-partial', { ...env(settings(`k1:${K1}`)), PII_LOOKUP_KEY: '' }), /PII_LOOKUP_KEY must be set/);
  assert.match(await run('pii-reused', { ...env(settings(`k1:${K1}`)), DATA_ENCRYPTION_KEY: K1 }), /same key as DATA_ENCRYPTION_KEY/);
  const none = await run('pii-none', NO_PII);
  assert.match(none, /are not set\. They are required/);
  assert.doesNotMatch(none, /\[db\] applySchema/, 'refused before the database is touched');
  // The keys of the tests, under any ID.
  const production = { NODE_ENV: 'production', OTP_SENDER: '', JWT_SECRET: crypto.randomBytes(32).toString('hex') };
  assert.match(await run('pii-test-only', production), /PII_ENCRYPTION_KEYS entry 1 is a public test-only key/);
  assert.match(await run('pii-test-only-lookup', { ...production, ...env(settings(`k1:${K1}`)), PII_LOOKUP_KEY: process.env.PII_LOOKUP_KEY }), /PII_LOOKUP_KEY is a public test-only key/);
  await start('pii-valid', env(settings(`k1:${K1}`)), /\[pii\] keys verified: k1 \(active: k1\)/);
  assert.match(await run('pii-wrong', env(settings(`k1:${K2}`))), /refusing to start: the key with ID "k1"/);
});

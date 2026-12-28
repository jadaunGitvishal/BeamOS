'use strict';

// Ref 46: the startup repair that adds layouts.use_zone_fit (lib/fit-mode.js). One-zone
// layouts whose fit was never applied on Android and web are marked 0, so nothing changes on
// screen; the zones' stored fits are not touched (the Tizen player uses them). Safe to run
// again, also after a run that was cut short. Throwaway MySQL database, dropped here.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');

const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const { assertSafeTestDb, isAllowedTestDbName } = require('../lib/test-db-guard');
const { verifyAndRepairSchema } = require('../lib/schema-check');
const { repairLayoutZoneFit } = require('../lib/fit-mode');

const DB_NAME = `beamos_test_ref46_fit_${crypto.randomBytes(4).toString('hex')}`;
let pool;
let handle;

function baseOptions() {
  const o = { host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword };
  if (config.mysqlSocketPath) o.socketPath = config.mysqlSocketPath;
  const ssl = mysqlTls.mysqlSslOptions(config);
  if (ssl) o.ssl = ssl;
  return o;
}

// Same { prepare().get/all/run, exec } shape as db/database.js.
function makeHandle(q) {
  return {
    prepare(sql) {
      return {
        async get(...p) { return (await q.query(sql, p))[0][0]; },
        async all(...p) { return (await q.query(sql, p))[0]; },
        async run(...p) { const [r] = await q.query(sql, p); return { changes: r.affectedRows, lastInsertRowid: r.insertId }; },
      };
    },
    async exec(sql) { await q.query(sql); },
  };
}

test.before(async () => {
  assertSafeTestDb({ database: DB_NAME, user: config.mysqlUser });
  const admin = await mysql.createConnection(baseOptions());
  await admin.query(`CREATE DATABASE \`${DB_NAME}\``);
  await admin.end();
  pool = mysql.createPool({ ...baseOptions(), database: DB_NAME, connectionLimit: 2 });
  handle = makeHandle(pool);
  for (const ddl of [
    'CREATE TABLE devices (id VARCHAR(64) PRIMARY KEY, layout_id VARCHAR(64)) ENGINE=InnoDB',
    'CREATE TABLE layouts (id VARCHAR(64) PRIMARY KEY) ENGINE=InnoDB',
    'CREATE TABLE layout_zones (id INT AUTO_INCREMENT PRIMARY KEY, layout_id VARCHAR(64) NOT NULL, fit_mode VARCHAR(50) NOT NULL) ENGINE=InnoDB',
    "INSERT INTO layouts VALUES ('one-cover'), ('one-fill'), ('one-contain'), ('two-cover'), ('none')",
    "INSERT INTO layout_zones (layout_id, fit_mode) VALUES ('one-cover','cover'), ('one-fill','fill'), ('one-contain','contain'), ('two-cover','cover'), ('two-cover','cover')",
    "INSERT INTO devices VALUES ('d1','one-cover'), ('d2','one-cover'), ('d3','one-contain'), ('d4',NULL)",
  ]) await handle.exec(ddl);
});
test.after(async () => {
  try {
    if (!(isAllowedTestDbName(DB_NAME) && DB_NAME.startsWith('beamos_test_'))) throw new Error(`refusing to drop non-scratch database ${DB_NAME}`);
    await pool.query(`DROP DATABASE \`${DB_NAME}\``);
  } finally { await pool.end(); }
});

const marks = async () => Object.fromEntries((await handle.prepare('SELECT id, use_zone_fit AS u FROM layouts').all()).map((r) => [r.id, r.u]));
const WANT = { 'one-cover': 0, 'one-fill': 0, 'one-contain': 1, 'two-cover': 1, none: 1 };

test('marks only one-zone layouts that would have changed, and counts them', async () => {
  assert.deepEqual(await repairLayoutZoneFit(handle), { layouts: 2, displays: 2 });
  assert.deepEqual(await marks(), WANT);
  const fits = (await handle.prepare('SELECT fit_mode FROM layout_zones ORDER BY id').all()).map((r) => r.fit_mode);
  assert.deepEqual(fits, ['cover', 'fill', 'contain', 'cover', 'cover']);
});

test('runs once: a second start changes nothing, new layouts use their zone fit', async () => {
  await handle.exec("INSERT INTO layouts (id) VALUES ('new')");
  await handle.exec("INSERT INTO layout_zones (layout_id, fit_mode) VALUES ('new','cover')");
  assert.equal(await repairLayoutZoneFit(handle), null);
  assert.deepEqual(await marks(), { ...WANT, new: 1 });
});

test('a run that stopped after adding the column is completed', async () => {
  await handle.exec("DELETE FROM layouts WHERE id = 'new'");
  await handle.exec("DELETE FROM layout_zones WHERE layout_id = 'new'");
  await handle.exec('ALTER TABLE layouts DROP COLUMN use_zone_fit');
  await handle.exec('ALTER TABLE layouts ADD COLUMN use_zone_fit TINYINT(1) NULL');
  assert.deepEqual(await repairLayoutZoneFit(handle), { layouts: 2, displays: 2 });
  assert.deepEqual(await marks(), WANT);
});

test('schema-check runs it at startup', async () => {
  await handle.exec('ALTER TABLE layouts DROP COLUMN use_zone_fit');
  await verifyAndRepairSchema(handle, { onMissing: () => {} });
  assert.deepEqual(await marks(), WANT);
  assert.equal((await handle.prepare("SELECT fit_mode FROM devices WHERE id = 'd1'").get()).fit_mode, 'contain');
});

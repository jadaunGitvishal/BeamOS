'use strict';

// The audit log's details and ip_address are stored only encrypted, and the tamper check
// still works: an old log converted, changed and damaged entries, pruning, many writes at
// the same time, failed sign-ins, every export format, a full mysqldump. Uses its own
// database. A full key change: test/pii-key-change.test.js.

const crypto = require('node:crypto');
// Before anything that reads the settings.
process.env.MYSQL_DATABASE = `beamos_test_pii_${crypto.randomBytes(4).toString('hex')}`;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const mysql = require('mysql2/promise');
const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const { assertSafeTestDb } = require('../lib/test-db-guard');
const { UNAVAILABLE, write } = require('../lib/pii-fields');
const { GENESIS_PREV_HASH, computeEntryHash, verifyChain, backfillChain } = require('../lib/activity-chain');
const { extractCells } = require('../scripts/pdf-text-dump');
const { TEST_ONLY_KEYS: KEYS } = require('./helpers/pii-test-keys');
const { makeOldSchema } = require('./helpers/pii-old-schema');
const { dumpText, findInDump } = require('./helpers/pii-dump');
const { startServer } = require('./helpers/spawn-server');
const { testPhone } = require('./helpers/test-phone');
const { readAudit } = require('./helpers/pii-rows');

const NAME = config.mysqlDatabase;
const DAY = 86400, now = Math.floor(Date.now() / 1000);
const PASSWORD = 'pii-test-pass-1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-audit-'));
const options = () => ({
  host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword,
  ...(config.mysqlSocketPath && { socketPath: config.mysqlSocketPath }), ssl: mysqlTls.mysqlSslOptions(config),
});
let admin, db, app, services, boss;
// A connection of its own for each statement: the removal refuses while another one is open.
const query = async (sql, p = []) => {
  const c = await mysql.createConnection({ ...options(), database: NAME });
  try { return (await c.query(sql, p))[0]; } finally { await c.end(); }
};
const handle = { prepare: (sql) => ({ run: (...p) => query(sql, p), all: (...p) => query(sql, p), get: async (...p) => (await query(sql, p))[0] }) };
const script = (name, ...args) => {
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', name), ...args], { encoding: 'utf8', env: { ...process.env, BACKUP_DIR: tmp }, timeout: 60000 });
  assert.doesNotMatch(out, /pii\.test|203\.0\.113|Name /, `${name} prints a value`);
  return out;
};
const hashes = () => query('SELECT id, prev_hash, entry_hash FROM activity_log ORDER BY id');
const valid = async (report) => { const r = await report; assert.deepEqual(r.failures, []); assert.equal(r.ok, true); return r; };
const failures = async () => (await verifyChain(handle)).failures.map((f) => [f.type, f.id]);
const enc = (values) => write('activity_log', values).values[0];
// Runs work with one stored value changed, then puts it back.
async function withChange(id, column, value, work) {
  const [was] = await query(`SELECT ${column} AS v FROM activity_log WHERE id = ?`, [id]);
  await query(`UPDATE activity_log SET ${column} = ? WHERE id = ?`, [value, id]);
  try { await work(); } finally { await query(`UPDATE activity_log SET ${column} = ? WHERE id = ?`, [was.v, id]); }
}

// Entries as an older version saved them. The first four are older than the retention time.
const OLD = [
  ['auth:login_failed', 'old1@pii.test - User not found', '203.0.113.7'],
  ['user_registered', 'email: old2@pii.test, role: user', '203.0.113.8'],
  ['x:null', null, null],
  ['x:empty', '', ''],
  ['x:text', 'Zoë 😀 "quoted"\\ \n line two, by old3@pii.test ', '2001:db8::7'],
  ['x:cipher', 'v1:k:abc', '203.0.113.9'],
  ['x:longest', 'é'.repeat(32767) + 'x', '2001:0db8:0000:0000:0000:ffff:203.0.113.10a'],
  ['x:unavailable', UNAVAILABLE, '203.0.113.11'],
];

before(async () => {
  assertSafeTestDb({ database: NAME, user: config.mysqlUser });
  admin = await mysql.createConnection(options());
  await admin.query(`CREATE DATABASE \`${NAME}\``);
  await (await startServer({ name: 'pii-audit', env: KEYS })).stop();
});
after(async () => {
  if (app) await app.server.close();
  if (db) await db.close();
  await admin.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await admin.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('an old log: the tamper check passes before, during and after the conversion; no hash changes', async () => {
  await query('DELETE FROM activity_log');
  // A database that was converted before the audit log was included.
  await makeOldSchema(query, ['activity_log']);
  let prev_hash = GENESIS_PREV_HASH;
  for (const [i, [action, details, ip_address]] of OLD.entries()) {
    const created_at = now - (i < 4 ? 4000 : 10) * DAY;
    const entry_hash = computeEntryHash({ prev_hash, user_id: null, action, details, ip_address, created_at });
    await query('INSERT INTO activity_log (action, details, ip_address, created_at, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?)', [action, details, ip_address, created_at, prev_hash, entry_hash]);
    prev_hash = entry_hash;
  }
  await query('UPDATE activity_log_chain SET last_hash = ?, entry_count = ? WHERE id = 1', [prev_hash, OLD.length]);
  const original = await hashes();
  await valid(verifyChain(handle));
  const refused = await startServer({ name: 'pii-audit', env: KEYS, expectExit: true });
  assert.match(refused.output, /still has readable personal data \(columns activity_log\.details, activity_log\.ip_address\)/);
  const readable = ['old1@pii.test', 'old2@pii.test', 'old3@pii.test', '203.0.113.7', '2001:db8::7'];
  assert.deepEqual(findInDump(await dumpText(config), readable).found, { activity_log: readable });

  assert.match(script('encrypt-existing-pii.js', '--apply'), /activity_log: 8 row\(s\), 7 to encrypt, 7 written\n/);
  await valid(verifyChain(handle));
  assert.match(script('verify-pii-copies.js'), /\nOK/);
  assert.match(script('remove-readable-pii.js'), /users: 0 row\(s\), done already\n[^]*activity_log: 8 row\(s\), to remove: details, ip_address\n/);
  script('remove-readable-pii.js', '--apply', `--database=${NAME}`);
  await valid(verifyChain(handle));
  assert.deepEqual(await hashes(), original);
  assert.deepEqual((await readAudit(handle)).map((r) => [r.action, r.details, r.ip_address]), OLD);
  assert.deepEqual(findInDump(await dumpText(config), readable).found, {});
});

test('a changed, moved or damaged entry is reported with its row ID, and the rest is still checked', async () => {
  const ids = (await hashes()).map((r) => Number(r.id));
  await withChange(ids[1], 'details_enc', enc({ details: 'email: other@pii.test, role: user' }), async () => {
    assert.deepEqual(await failures(), [['content_altered', ids[1]]]);
  });
  const [other] = await query('SELECT details_enc FROM activity_log WHERE id = ?', [ids[0]]);
  await withChange(ids[1], 'details_enc', other.details_enc, async () => assert.deepEqual(await failures(), [['content_altered', ids[1]]]));
  await withChange(ids[1], 'ip_address_enc', null, async () => assert.deepEqual(await failures(), [['content_altered', ids[1]]]));

  await withChange(ids[1], 'details_enc', 'damaged', async () => {
    await withChange(ids[4], 'details_enc', enc({ details: 'changed' }), async () => {
      const report = await verifyChain(handle);
      assert.equal(report.checked, OLD.length);
      assert.deepEqual(report.failures.map((f) => [f.type, f.id]), [['unreadable', ids[1]], ['content_altered', ids[4]]]);
      assert.match(report.failures[0].detail, /^details can't be decrypted/);
    });
    // Its hash still links the entries around it.
    await withChange(ids[2], 'prev_hash', 'f'.repeat(64), async () => {
      assert.deepEqual(await failures(), [['unreadable', ids[1]], ['broken_link', ids[2]], ['content_altered', ids[2]]]);
    });
  });
  // The details of another column.
  await withChange(ids[1], 'ip_address_enc', other.details_enc.slice(0, 320), async () => assert.deepEqual(await failures(), [['unreadable', ids[1]]]));
  await valid(verifyChain(handle));
});

// ---- the running server ---------------------------------------------------

async function api(method, url, token, body) {
  const res = await fetch(app.base + url, {
    method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body),
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buffer, json: () => JSON.parse(buffer.toString('utf8')) };
}
const settled = () => services.drainActivity(10000);

test('many entries and failed sign-ins at the same time: one valid chain, nothing readable', async () => {
  const database = require('../db/database');
  db = database.db;
  await database.initDb();
  services = require('../services/activity');
  app = await require('./helpers/inprocess-app').startInProcessApp({ only: ['/api/activity'] });
  const made = await api('POST', '/api/auth/register', null, { phone: testPhone(), email: 'boss@pii.test', password: PASSWORD, name: 'Name Boss', createOrg: true });
  assert.equal(made.status, 201);
  boss = made.json();
  await db.prepare("UPDATE users SET role = 'platform_admin' WHERE id = ?").run(boss.user.id);

  const work = [];
  for (let i = 0; i < 60; i++) work.push(services.logActivity(boss.user.id, 'x:many', `entry ${i} for many${i}@pii.test`, null, `198.51.100.${i}`));
  for (let i = 0; i < 5; i++) work.push(api('POST', '/api/auth/login', null, { email: `nobody${i}@pii.test`, password: 'wrong-pass-1' }).then((r) => assert.equal(r.status, 401)));
  assert.ok((await Promise.all(work)).slice(0, 60).every((x) => x === true));
  await settled();
  const rows = await readAudit(db, "action = 'x:many'");
  assert.deepEqual(rows.map((r) => r.details).sort(), Array.from({ length: 60 }, (_, i) => `entry ${i} for many${i}@pii.test`).sort());
  const failed = await readAudit(db, "action = 'auth:login_failed'", [], (d) => d.startsWith('nobody'));
  assert.deepEqual(failed.map((r) => r.details).sort(), [0, 1, 2, 3, 4].map((i) => `nobody${i}@pii.test - User not found`));
  assert.ok(failed.every((r) => r.ip_address));
  await valid(verifyChain(db));

  const search = ['boss@pii.test', 'Name Boss', 'nobody3@pii.test', 'many59@pii.test', '198.51.100.', failed[0].ip_address, 'old3@pii.test', 'User not found'];
  const { found, tables } = findInDump(await dumpText(config), search);
  assert.ok(tables.includes('activity_log'));
  assert.equal(found.activity_log, undefined);
});

test('the list and every export format show the original text; a damaged entry shows the neutral text', async () => {
  const token = boss.token, details = 'entry 7 for many7@pii.test', ip = '198.51.100.7';
  const clean = (text) => assert.doesNotMatch(text, /_enc|_pii:|v1:test-only/);
  const list = async () => { const r = await api('GET', '/api/activity?limit=200', token); assert.equal(r.status, 200); clean(r.buffer.toString()); return r.json(); };
  const find = (rows) => rows.find((r) => r.details === details);
  const entry = find(await list());
  assert.deepEqual([entry.ip_address, entry.user_name, entry.user_email, entry.action], [ip, 'Name Boss', 'boss@pii.test', 'x:many']);
  assert.deepEqual(Object.keys(entry).sort(), ['acting_user_id', 'action', 'created_at', 'details', 'device_id', 'entry_hash', 'id', 'ip_address', 'organization_id', 'prev_hash', 'user_email', 'user_id', 'user_name', 'was_acting_as', 'workspace_id']);

  const read = {
    csv: (b) => b.toString('utf8'),
    json: (b) => b.toString('utf8'),
    xlsx: async (b) => { const w = new ExcelJS.Workbook(); await w.xlsx.load(b); return JSON.stringify(w.worksheets.map((s) => s.getSheetValues())); },
    pdf: (b) => { const f = path.join(tmp, 'x.pdf'); fs.writeFileSync(f, b); return JSON.stringify(extractCells(f)).replace(/[^\w.@[\]]/g, ''); },
  };
  const exported = async (format) => { const r = await api('GET', `/api/activity/export?format=${format}`, token); assert.equal(r.status, 200, format); return read[format](r.buffer); };
  for (const format of Object.keys(read)) {
    const text = await exported(format);
    clean(text);
    // A PDF cell wraps its text.
    for (const v of [details, ip]) assert.ok(text.includes(format === 'pdf' ? v.replace(/ /g, '') : v), `${format} has no ${v}`);
  }

  await withChange(entry.id, 'details_enc', 'damaged', async () => {
    const shown = (await list()).find((r) => r.id === entry.id);
    assert.deepEqual([shown.details, shown.ip_address], [UNAVAILABLE, ip]);
    for (const format of Object.keys(read)) assert.ok((await exported(format)).includes(UNAVAILABLE), format);
    await settled();
    const report = (await api('GET', '/api/activity/verify-integrity', token)).json();
    assert.deepEqual([report.ok, report.failures.map((f) => [f.type, f.id])], [false, [['unreadable', entry.id]]]);
  });
  await settled();
  await valid(verifyChain(db));
});

test('a change that must be audited is not made when its entry cannot be saved', async () => {
  const count = async () => Number((await db.prepare('SELECT COUNT(*) AS n FROM activity_log').get()).n);
  const n = await count(), head = await db.prepare('SELECT * FROM activity_log_chain').get();
  for (const bad of [{ details: 'x'.repeat(65536) }, { ipAddress: '1'.repeat(46) }]) {
    await assert.rejects(db.transaction(async (tx) => {
      await tx.prepare("UPDATE organizations SET name = 'changed' WHERE owner_user_id = ?").run(boss.user.id);
      await services.auditInTx(tx, { userId: boss.user.id, action: 'x:tx', ...bad });
    })(), (e) => e.code === 'AUDIT_UNAVAILABLE' && e.status === 503);
  }
  assert.equal(await count(), n);
  assert.deepEqual(await db.prepare('SELECT * FROM activity_log_chain').get(), head);
  assert.equal(await db.prepare("SELECT id FROM organizations WHERE name = 'changed'").get(), undefined);
  // The neutral text and half a character can't be used to keep an entry out of the log.
  await services.logActivity(null, 'x:odd', UNAVAILABLE);
  await services.logActivity(null, 'x:odd', 'half \ud83d');
  assert.deepEqual((await readAudit(db, "action = 'x:odd'")).map((r) => r.details), [UNAVAILABLE, 'half \ufffd']);
  await valid(verifyChain(db));
});

test('pruning a converted log keeps it valid; an unreadable prune entry is reported', async () => {
  const pruned = (await api('DELETE', '/api/activity/prune', boss.token)).json();
  assert.equal(pruned.pruned, 4);
  await settled();
  await valid(verifyChain(db));
  const [entry] = await readAudit(db, "action = 'audit:pruned'");
  assert.equal(JSON.parse(entry.details).removed, 4);
  await withChange(entry.id, 'details_enc', 'damaged', async () => assert.deepEqual(await failures(), [['unreadable', entry.id]]));
  await valid(verifyChain(db));
});

test('entries without a hash get one from the original text; an unreadable one is left and reported', async (t) => {
  const last = (await query('SELECT id FROM activity_log ORDER BY id DESC LIMIT 3')).map((r) => Number(r.id)).reverse();
  const original = await hashes();
  await query('UPDATE activity_log SET prev_hash = NULL, entry_hash = NULL WHERE id >= ?', [last[0]]);
  await backfillChain(db);
  assert.deepEqual(await hashes(), original);

  const said = [];
  t.mock.method(console, 'error', (...a) => said.push(a.join(' ')));
  await query('UPDATE activity_log SET prev_hash = NULL, entry_hash = NULL WHERE id >= ?', [last[0]]);
  await withChange(last[1], 'details_enc', 'damaged', async () => {
    await backfillChain(db);
    assert.ok(said.some((l) => l.includes(`First row IDs: ${last[1]}`)), said.join());
    const types = (await failures()).filter(([, id]) => id === last[1]).map(([type]) => type);
    assert.deepEqual(types, ['unreadable', 'unchained']);
  });
});

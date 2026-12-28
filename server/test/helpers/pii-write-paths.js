'use strict';

// Every path that writes personal data, run against a database of its own, once with PII
// keys (test/pii-write-paths.test.js) and once without (test/pii-write-paths-no-keys.test.js).
// After each write: with keys every copy decrypts to the readable value and the lookup codes
// match; without keys every copy is NULL. No response may contain a copy or its column.

const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const https = require('node:https');
const { PassThrough } = require('node:stream');
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');

const KEYS = {
  PII_ENCRYPTION_KEYS: `t1:${crypto.randomBytes(32).toString('hex')}`,
  PII_ACTIVE_KEY_ID: 't1',
  PII_LOOKUP_KEY: crypto.randomBytes(32).toString('hex'),
};

function runWritePaths({ keys }) {
  process.env.MYSQL_DATABASE = `beamos_test_pii_${crypto.randomBytes(4).toString('hex')}`;
  for (const [k, v] of Object.entries(KEYS)) process.env[k] = keys ? v : '';

  const mysql = require('mysql2/promise');
  const Database = require('better-sqlite3');
  const config = require('../../config');
  const mysqlTls = require('../../lib/mysql-tls');
  const { assertSafeTestDb } = require('../../lib/test-db-guard');
  const { FIELDS, encOf, lookupOf, contextOf } = require('../../lib/pii-fields');
  const { decrypt, lookup } = require('../../lib/pii-crypto');
  const { startInProcessApp } = require('./inprocess-app');
  const { startFakeGoogle } = require('./fake-google');
  const { testPhone } = require('./test-phone');

  const NAME = config.mysqlDatabase;
  const PASSWORD = 'pii-test-pass-1';
  const connection = (extra) => mysql.createConnection({
    host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword,
    ...(config.mysqlSocketPath && { socketPath: config.mysqlSocketPath }), ssl: mysqlTls.mysqlSslOptions(config), ...extra,
  });

  let server, db, app, google, admin, workspaceId, orgId;
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const row = (sql, ...p) => db.prepare(sql).get(...p);

  async function api(method, url, { token, body } = {}) {
    const res = await fetch(app.base + url, {
      method,
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    for (const [table, fields] of Object.entries(FIELDS)) {
      for (const c of Object.keys(fields)) {
        for (const copy of [encOf(c), lookupOf(c)]) assert.ok(!text.includes(copy), `${method} ${url} returns ${table}.${copy}`);
      }
    }
    assert.ok(!text.includes('v1:t1:'), `${method} ${url} returns an encrypted value`);
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: res.status, body: json };
  }

  // The row's readable values, after checking its copies.
  async function saved(table, where, ...params) {
    const r = await row(`SELECT * FROM ${table} WHERE ${where}`, ...params);
    assert.ok(r, `no ${table} row`);
    for (const [column, f] of Object.entries(FIELDS[table])) {
      const at = contextOf(table, column);
      if (!keys) {
        assert.equal(r[encOf(column)], null, at);
        if (f.lookup) assert.equal(r[lookupOf(column)], null, at);
        continue;
      }
      assert.equal(r[encOf(column)] === null, r[column] === null, `${at}: the copy is set exactly when the value is`);
      assert.equal(decrypt(r[encOf(column)], at), r[column], at);
      if (f.lookup) assert.equal(r[lookupOf(column)], lookup(r[column], f.lookup), at);
    }
    return r;
  }
  const user = (email) => saved('users', 'email = ?', email);
  const register = (email, extra = {}) => api('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Reg', phone: testPhone(), createOrg: true, ...extra } });

  // An account from before the keys: another spelling of an email or number that MySQL
  // treats as different, but whose lookup code is the same.
  async function oldAccount({ email, phone = null }) {
    const id = crypto.randomUUID();
    const w = require('../../lib/pii-fields').write('users', { email, phone, name: 'Old' });
    await run(`INSERT INTO users (id, ${w.columns}, password_hash) VALUES (?, ${w.marks}, 'x')`, id, ...w.values);
    return id;
  }

  let graphProfile;
  const realGet = https.get;

  before(async () => {
    assertSafeTestDb({ database: NAME, user: config.mysqlUser });
    server = await connection();
    await server.query(`CREATE DATABASE \`${NAME}\``);
    const database = require('../../db/database');
    await database.initDb();
    db = database.db;
    await require('../../lib/pii-key-check').checkPiiKeys(db);
    config.disableRegistration = false;
    config.ssoTenantId = '';
    config.microsoftClientId = 'ms-test-client';
    https.get = function (options, cb) {
      if (!options || options.hostname !== 'graph.microsoft.com') return realGet.apply(this, arguments);
      const resp = new PassThrough();
      process.nextTick(() => { cb(resp); resp.end(JSON.stringify(graphProfile)); });
      return { on() { return this; } };
    };
    app = await startInProcessApp();
    app.app.use('/scim/v2', require('../../routes/scim'));
    google = await startFakeGoogle({ clientId: 'g-client', clientSecret: 'g-secret' });
    config.googleClientId = 'g-client';
    config.googleClientSecret = 'g-secret';
    config.googleRedirectUri = `${app.base}/api/auth/google/callback`;

    const r = await register('  Admin@PII.test ', { name: 'Ädmin 管理' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    admin = { token: r.body.token, id: r.body.user.id, email: 'admin@pii.test' };
    workspaceId = r.body.current_workspace_id;
    orgId = (await row('SELECT organization_id FROM workspaces WHERE id = ?', workspaceId)).organization_id;
  });

  after(async () => {
    https.get = realGet;
    if (google) await google.stop?.();
    if (app) await app.stop(); else if (db) await db.close();
    if (server) {
      await server.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
      await server.end();
    }
  });

  test('register: trimmed, lowercased, and saved with its copies; the same email or number is refused', async () => {
    const u = await user(admin.email);
    assert.equal(u.name, 'Ädmin 管理');
    assert.equal(u.role, 'platform_admin');

    const email = await register('ADMIN@pii.test  ');
    assert.deepEqual([email.status, email.body.error], [409, 'Email already registered']);
    const phone = await register('other@pii.test', { phone: u.phone });
    assert.deepEqual([phone.status, phone.body.code], [409, 'PHONE_IN_USE']);
    assert.equal((await register('   ')).status, 400);
  });

  test('sign-in and /me', async () => {
    const login = await api('POST', '/api/auth/login', { body: { email: ' Admin@pii.test', password: PASSWORD } });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.email, admin.email);
    assert.equal((await api('GET', '/api/auth/me', admin)).status, 200);
  });

  test('PUT /me: name and number', async () => {
    const phone = testPhone();
    const r = await api('PUT', '/api/auth/me', { ...admin, body: { name: 'New Name', phone, current_password: PASSWORD } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const u = await user(admin.email);
    assert.deepEqual([u.name, u.phone], ['New Name', phone]);
    await api('PUT', '/api/auth/me', { ...admin, body: { name: 42 } });
    assert.equal((await user(admin.email)).name, '42');
  });

  test('admin: create a user, change the number, clear it', async () => {
    const body = { email: ' Made@PII.test ', password: PASSWORD, phone: testPhone(), workspaceId, role: 'workspace_admin' };
    const r = await api('POST', '/api/admin/users', { ...admin, body });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal((await user('made@pii.test')).name, 'made');
    const again = await api('POST', '/api/admin/users', { ...admin, body: { ...body, phone: testPhone() } });
    assert.deepEqual([again.status, again.body.code], [409, 'EMAIL_IN_USE']);

    const phone = testPhone();
    assert.equal((await api('PUT', `/api/admin/users/${r.body.id}/phone`, { ...admin, body: { phone } })).status, 200);
    assert.equal((await user('made@pii.test')).phone, phone);
    assert.equal((await api('PUT', `/api/admin/users/${r.body.id}/phone`, { ...admin, body: { phone: '' } })).status, 200);
    assert.equal((await user('made@pii.test')).phone, null);
  });

  const googleBody = (email) => ({ credential: google.idToken({ sub: `g-${email}`, email, name: 'Gina', picture: 'https://img.test/g.png' }) });
  const microsoft = (mail) => {
    graphProfile = { mail, displayName: 'Mia Micro', id: `ms-${mail}` };
    return api('POST', '/api/auth/microsoft', { body: { access_token: 'x' } });
  };

  test('Google: a new account', async () => {
    const r = await api('POST', '/api/auth/google', { body: googleBody('Gina@PII.test') });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const u = await user('gina@pii.test');
    assert.deepEqual([u.name, u.avatar_url], ['Gina', 'https://img.test/g.png']);
  });

  test('Microsoft: a new account', async () => {
    const r = await microsoft(' Mia@PII.test ');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await user('mia@pii.test')).name, 'Mia Micro');
  });

  let scimToken;
  const scimPatch = (id, value) => api('PATCH', `/scim/v2/Users/${id}`, {
    token: scimToken, body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value }] },
  });
  const scimCreate = (userName, displayName) => api('POST', '/scim/v2/Users', {
    token: scimToken, body: { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName, ...(displayName && { displayName }) },
  });

  test('SCIM: create, change, link an existing account', async () => {
    scimToken = (await api('POST', '/api/admin/scim-tokens', { ...admin, body: { name: 'pii', organization_id: orgId } })).body.token;
    const made = await scimCreate('Sam.Scim@PII.test', 'Sam Scim');
    assert.equal(made.status, 201, JSON.stringify(made.body));
    let u = await user('sam.scim@pii.test');
    assert.deepEqual([u.name, u.scim_user_name], ['Sam Scim', 'Sam.Scim@PII.test']);

    assert.equal((await scimPatch(u.id, { userName: 'Sam.Two@PII.test', displayName: 'Sam Two' })).status, 200);
    u = await user('sam.two@pii.test');
    assert.deepEqual([u.name, u.scim_user_name], ['Sam Two', 'Sam.Two@PII.test']);

    config.autoCreateOrgOnSignup = false;
    for (const [mail, displayName, name] of [['link1@pii.test', undefined, 'Mia Micro'], ['link2@pii.test', 'Linked', 'Linked']]) {
      await microsoft(mail);
      const r = await scimCreate(mail, displayName);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal((await user(mail)).name, name);
    }
  });

  test('a workspace invite', async () => {
    const r = await api('POST', `/api/workspaces/${workspaceId}/invites`, { ...admin, body: { email: ' Guest@PII.test ', role: 'workspace_viewer' } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    await saved('workspace_invites', 'email = ?', 'guest@pii.test');
    assert.equal((await api('GET', `/api/workspaces/${workspaceId}/invites`, admin)).status, 200);
  });

  test('alert services', async () => {
    const now = Math.floor(Date.now() / 1000), sendEmail = async () => true;
    const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    await run('INSERT INTO devices (id, workspace_id, name, warranty_expiry_date) VALUES (?, ?, ?, ?)', 'pii-dev', workspaceId, 'D', soon);
    await run("INSERT INTO device_status_log (device_id, status, timestamp) VALUES ('pii-dev', 'online', ?), ('pii-dev', 'offline', ?)", now - 90000, now - 80000);
    await run("INSERT INTO tickets (id, workspace_id, title, created_at) VALUES ('pii-ticket', ?, 'T', ?)", workspaceId, now - 90 * 86400);
    await require('../../services/outage-escalation').runOutageEscalations(db, { sendEmail, thresholdHours: 1 });
    await require('../../services/ticket-escalation').runTicketEscalations(db, { sendEmail });
    await require('../../services/warranty-alert').runWarrantyAlerts(db, { sendEmail, daysBefore: 30 });
    for (const [table, where] of [['outage_escalations', "device_id = 'pii-dev'"], ['ticket_escalations', "ticket_id = 'pii-ticket'"], ['warranty_alerts', "device_id = 'pii-dev'"]]) {
      assert.match((await saved(table, where)).recipient_email, /made@pii\.test/);
    }
  });

  test('scripts/create-platform-admin.js prints no personal data', async () => {
    const script = path.join(__dirname, '..', '..', '..', 'scripts', 'create-platform-admin.js');
    const phone = testPhone();
    const go = (env = {}) => spawnSync(process.execPath, [script, ' Boss@PII.test ', 'Bossname', PASSWORD, phone], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60000 });
    if (keys) assert.equal(go({ PII_ENCRYPTION_KEYS: '', PII_ACTIVE_KEY_ID: '', PII_LOOKUP_KEY: '' }).status, 1, 'refuses without the keys the database uses');
    const ok = go();
    assert.equal(ok.status, 0, ok.stderr);
    await user('boss@pii.test');
    const again = go();
    assert.equal(again.status, 1);
    assert.match(ok.stdout, /with this email and password/);
    for (const out of [ok.stdout, ok.stderr, again.stdout, again.stderr]) assert.doesNotMatch(out, new RegExp(`boss|\\${phone}|${phone.slice(-10)}`, 'i'));
  });

  test('scripts/migrate-sqlite-to-mysql.js', async () => {
    const { migrateTable, checkUsers } = require('../../scripts/migrate-sqlite-to-mysql');
    const { piiCrypto } = require('../../lib/pii-crypto');
    const conn = await connection({ database: NAME });
    const old = new Database(':memory:');
    try {
      old.exec(`
        CREATE TABLE users (id TEXT, email TEXT, name TEXT, avatar_url TEXT);
        INSERT INTO users VALUES ('imp-1', ' Imp1@PII.test ', 'Imp', NULL), ('imp-2', 'imp2@pii.test', '', 'https://img.test/2');
        CREATE TABLE workspaces (id TEXT, organization_id TEXT, name TEXT, billing_notes TEXT, billing_contact_email TEXT);
        INSERT INTO workspaces VALUES ('imp-ws', '${orgId}', 'Imported', 'Call Ann', 'ann@pii.test'), ('imp-ws2', '${orgId}', 'Two', NULL, NULL);
        CREATE TABLE workspace_invites (id TEXT, workspace_id TEXT, email TEXT, invited_by TEXT, expires_at INTEGER);
        INSERT INTO workspace_invites VALUES ('imp-inv', 'imp-ws', 'Inv@PII.test', 'imp-1', 1);
        CREATE TABLE team_invites (id TEXT, team_id TEXT, email TEXT, invited_by TEXT, expires_at INTEGER);
        INSERT INTO team_invites VALUES ('imp-ti', 'team', 'Team@PII.test', 'imp-1', 1);`);
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (let again = 0; again < 2; again++) {
        await checkUsers(old, conn, piiCrypto());
        for (const t of ['users', 'workspaces', 'workspace_invites', 'team_invites']) await migrateTable(old, conn, t, { dryRun: false });
        assert.equal((await user('imp1@pii.test')).id, 'imp-1');
        await user('imp2@pii.test');
        assert.equal((await saved('workspaces', "id = 'imp-ws'")).billing_notes, 'Call Ann');
        await saved('workspaces', "id = 'imp-ws2'");
        await saved('workspace_invites', "id = 'imp-inv'");
        assert.equal((await saved('team_invites', "id = 'imp-ti'")).email, 'team@pii.test');
      }
      // Would overwrite the account that has this email now.
      old.exec("INSERT INTO users VALUES ('imp-3', 'Admin@PII.test', '', NULL)");
      await assert.rejects(checkUsers(old, conn, piiCrypto()), (e) => e.message.includes('imp-3') && e.message.includes(admin.id) && !/@/.test(e.message));
    } finally {
      old.close();
      await conn.end();
    }
  });

  test('no list, detail or export returns a copy', async () => {
    const reads = ['/api/auth/users', `/api/admin/users/${admin.id}/workspaces`, '/api/admin/orgs', '/api/organizations', `/api/organizations/${orgId}`,
      `/api/organizations/${orgId}/members`, `/api/workspaces/${workspaceId}/members`, `/api/workspaces/${workspaceId}/invites`, `/api/workspaces/${workspaceId}`,
      '/api/devices', '/api/devices/pii-dev', '/api/dashboard/devices/pii-dev', '/api/activity', '/api/teams', '/api/tickets', '/api/status/export', '/api/auth/me'];
    let ok = 0;
    for (const url of reads) if ((await api('GET', url, admin)).status === 200) ok++;
    assert.ok(ok >= 10, `only ${ok} of ${reads.length} answered 200`);
    assert.equal((await api('GET', '/scim/v2/Users', { token: scimToken })).status, 200);
    const switched = await api('POST', '/api/auth/switch-workspace', { ...admin, body: { workspace_id: workspaceId } });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
  });

  if (!keys) return;

  test('the same email or number in another spelling is "already in use" on every path', async () => {
    const old = await oldAccount({ email: ' old1@pii.test' });
    const reg = await register('old1@pii.test');
    assert.deepEqual([reg.status, reg.body.error], [409, 'Email already registered']);
    const made = await api('POST', '/api/admin/users', { ...admin, body: { email: 'old1@pii.test', password: PASSWORD, phone: testPhone(), workspaceId, role: 'workspace_viewer' } });
    assert.deepEqual([made.status, made.body.code], [409, 'EMAIL_IN_USE']);
    const g = await api('POST', '/api/auth/google', { body: googleBody('old1@pii.test') });
    assert.deepEqual([g.status, g.body.code], [409, 'GOOGLE_NOT_CONNECTED']);
    const ms = await microsoft('old1@pii.test');
    assert.equal(ms.status, 409);
    assert.match(ms.body.error, /log in with your password/);
    // In no organization: SCIM links it, as an account with exactly this email.
    const linked = await scimCreate('old1@pii.test');
    assert.deepEqual([linked.status, linked.body.id], [201, old]);
    const sam = await user('sam.two@pii.test');
    assert.equal((await scimPatch(sam.id, { userName: 'old1@pii.test' })).status, 409);

    const n = '98' + String(crypto.randomInt(0, 1e8)).padStart(8, '0');
    await oldAccount({ email: 'old2@pii.test', phone: n });
    const phone = `+91${n}`;
    const inUse = (r) => assert.deepEqual([r.status, r.body.code], [409, 'PHONE_IN_USE']);
    inUse(await register('fresh@pii.test', { phone }));
    inUse(await api('POST', '/api/admin/users', { ...admin, body: { email: 'fresh@pii.test', password: PASSWORD, phone, workspaceId, role: 'workspace_viewer' } }));
    inUse(await api('PUT', '/api/auth/me', { ...admin, body: { phone, current_password: PASSWORD } }));
    inUse(await api('PUT', `/api/admin/users/${sam.id}/phone`, { ...admin, body: { phone } }));
    await user(admin.email);
  });

  test('a value that cannot be encrypted is not saved, and errors log no values', async (t) => {
    const logged = [];
    t.mock.method(console, 'error', (...a) => logged.push(a.map((x) => require('node:util').inspect(x)).join(' ')));
    const before = await user(admin.email);
    assert.equal((await api('PUT', '/api/auth/me', { ...admin, body: { name: { a: 1 } } })).status, 500);
    assert.deepEqual(await user(admin.email), before);
    await microsoft(`${'x'.repeat(300)}@pii.test`);   // too long for the column
    assert.ok(logged.length >= 2);
    assert.doesNotMatch(logged[logged.length - 1], /pii\.test|Mia/);

    const { loggable } = require('../../lib/pii-fields');
    const db1 = await run("INSERT INTO users (id, email) VALUES ('x', 'admin@pii.test')").catch((e) => e);
    assert.match(db1.message, /admin@pii\.test/);
    for (const e of [db1, new Error('wrapped', { cause: db1 })]) assert.doesNotMatch(require('node:util').inspect(loggable(e)), /pii\.test/);
    const plain = new Error('plain');
    assert.equal(loggable(plain), plain);
  });
}

module.exports = { runWritePaths, KEYS };

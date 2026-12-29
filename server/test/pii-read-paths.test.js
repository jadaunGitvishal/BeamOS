'use strict';

// Every sign-in, list, search, report, export, invite, SCIM call and email gives the right
// personal data, although the database has it only encrypted. No response and no email may
// contain an encrypted value or its column. Then a full mysqldump is searched for every
// value that was saved. Uses its own database.

const crypto = require('node:crypto');
// Before anything that reads the settings.
process.env.MYSQL_DATABASE = `beamos_test_pii_${crypto.randomBytes(4).toString('hex')}`;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.UPLOADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-uploads-'));
fs.mkdirSync(path.join(process.env.UPLOADS_DIR, 'field-visit-photos'));
const https = require('node:https');
const { execFile } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dumpText, findInDump, PII_TABLES } = require('./helpers/pii-dump');

process.env.HOSTED_INSTANCE = 'true';

const piiFields = require('../lib/pii-fields');
const { FIELDS, UNAVAILABLE, encOf, lookupOf } = piiFields;

// ---- every value saved, and the emails sent; before anything loads them ----
const savedValues = new Set();
const realWrite = piiFields.write;
piiFields.write = (table, values, ...rest) => {
  const w = realWrite(table, values, ...rest);
  for (const v of Object.values(values)) if (v) savedValues.add(String(v).trim());
  return w;
};
const mail = [];
const emailService = require('../services/email');
emailService.isConfigured = () => true;
emailService.sendEmail = async (m) => {
  assert.doesNotMatch(JSON.stringify(m), /v1:test-only:/, 'an email has an encrypted value');
  mail.push(m);
  return { sent: true };
};
// Not spawnSync: it would stop this process in the middle of its own transactions.
const script = (name, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [path.join(__dirname, '..', '..', 'scripts', name), ...args], { timeout: 60000 },
    (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
});
const sentTo = async (fn) => {
  mail.length = 0;
  await fn();
  return [...new Set(mail.map((m) => m.to))].sort();
};
const entra = require('../middleware/entraToken');
let entraIdentity;
entra.verifyEntraIdToken = async () => entraIdentity;

const mysql = require('mysql2/promise');
const ExcelJS = require('exceljs');
const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const totp = require('../lib/totp');
const { assertSafeTestDb } = require('../lib/test-db-guard');
const { extractCells } = require('../scripts/pdf-text-dump');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { startFakeGoogle } = require('./helpers/fake-google');
const { testPhone } = require('./helpers/test-phone');
const { readAudit } = require('./helpers/pii-rows');
const otp = require('./helpers/otp');

const NAME = config.mysqlDatabase;
const PASSWORD = 'pii-test-pass-1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-read-'));
let server, db, app, google, graphProfile, boss, ann, guest, ws, org, scimToken, device;
const run = (sql, ...p) => db.prepare(sql).run(...p);
const row = (sql, ...p) => db.prepare(sql).get(...p);

function clean(text, what, { unavailable = false } = {}) {
  assert.doesNotMatch(text, /_pii:|v1:test-only:/, `${what} returns an encrypted value`);
  for (const fields of Object.values(FIELDS)) {
    for (const c of Object.keys(fields)) for (const copy of [encOf(c), lookupOf(c)]) assert.ok(!text.includes(copy), `${what} returns ${copy}`);
  }
  if (!unavailable) assert.ok(!text.includes(UNAVAILABLE), `${what} has an unavailable value`);
}
async function api(method, url, who, body, opts) {
  const token = who && (who.token || who);
  const res = await fetch(app.base + url, {
    method,
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let text = buffer.toString('utf8');
  const type = res.headers.get('content-type') || '';
  if (type.includes('spreadsheetml')) {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buffer);
    text = JSON.stringify(book.worksheets.map((s) => s.getSheetValues()));
  } else if (type.includes('application/pdf')) {
    const file = path.join(tmp, 'x.pdf');
    fs.writeFileSync(file, buffer);
    text = JSON.stringify(extractCells(file));
  }
  clean(text, `${method} ${url}`, opts);
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, body: json, text };
}
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${r.text}`); return r.body; };
const get = async (url, who = boss) => ok(await api('GET', url, who));
const login = (email, password = PASSWORD) => api('POST', '/api/auth/login', null, { identifier: email, password });
const has = (list, email, name, what) => {
  const u = list.find((x) => (x.email || x.user_email) === email);
  assert.ok(u, `${what}: ${email} is missing`);
  if (name !== undefined) assert.equal(u.name ?? u.user_name, name, what);
  return u;
};

before(async () => {
  assertSafeTestDb({ database: NAME, user: config.mysqlUser });
  server = await mysql.createConnection({
    host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword,
    ...(config.mysqlSocketPath && { socketPath: config.mysqlSocketPath }), ssl: mysqlTls.mysqlSslOptions(config),
  });
  await server.query(`CREATE DATABASE \`${NAME}\``);
  const database = require('../db/database');
  await database.initDb();
  db = database.db;
  await require('../lib/pii-key-check').checkPiiKeys(db);
  Object.assign(config, { disableRegistration: false, ssoTenantId: '', microsoftClientId: 'ms-test-client', selfHosted: false, autoCreateOrgOnSignup: false });
  const realGet = https.get;
  https.get = function (options, cb) {
    if (!options || options.hostname !== 'graph.microsoft.com') return realGet.apply(this, arguments);
    const resp = new PassThrough();
    process.nextTick(() => { cb(resp); resp.end(JSON.stringify(graphProfile)); });
    return { on() { return this; } };
  };
  app = await startInProcessApp();
  app.app.use('/scim/v2', require('../routes/scim'));
  app.app.use('/api/field-auth', require('../routes/field-auth'));
  google = await startFakeGoogle({ clientId: 'g-client', clientSecret: 'g-secret' });
  Object.assign(config, { googleClientId: 'g-client', googleClientSecret: 'g-secret', googleRedirectUri: `${app.base}/api/auth/google/callback` });
  otp.useDummyOtp();

  // The first account: platform admin, with an organization (its name is neutral).
  boss = { email: 'boss@pii.test', name: 'Böss 管理', phone: testPhone() };
  const r = ok(await api('POST', '/api/auth/register', null, { email: ' Boss@PII.test', password: PASSWORD, name: boss.name, phone: boss.phone }));
  assert.deepEqual([r.user.email, r.user.name], [boss.email, boss.name]);
  Object.assign(boss, { token: r.token, id: r.user.id });
  ws = r.current_workspace_id;
  org = await row('SELECT id, name FROM organizations');
  assert.equal(org.name, `Organization ${org.id.slice(0, 8)}`);

  ann = { email: 'ann@pii.test', name: 'Ann', phone: testPhone() };
  const a = ok(await api('POST', '/api/admin/users', boss, { ...ann, password: PASSWORD, workspaceId: ws, role: 'workspace_admin' }));
  assert.deepEqual([a.email, a.name, a.phone], [ann.email, ann.name, ann.phone]);
  ann.id = a.id;

  device = 'pii-dev';
  await run("INSERT INTO devices (id, workspace_id, user_id, name, status, last_heartbeat) VALUES (?, ?, ?, 'Lobby', 'offline', UNIX_TIMESTAMP() - 3600)", device, ws, ann.id);

});

after(async () => {
  for (const dir of [tmp, process.env.UPLOADS_DIR]) fs.rmSync(dir, { recursive: true, force: true });
  if (google) await google.stop?.();
  if (app) await app.stop(); else if (db) await db.close();
  if (server) {
    await server.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
    await server.end();
  }
});

test('email and password; two-factor; the profile', async () => {
  for (const u of [boss, ann]) {
    const r = ok(await login(` ${u.email.toUpperCase()}`));
    assert.deepEqual([r.user.email, r.user.name, r.user.phone], [u.email, u.name, u.phone]);
    u.token = r.token;
    const me = await get('/api/auth/me', u);
    assert.deepEqual([me.email, me.name, me.phone], [u.email, u.name, u.phone]);
  }
  assert.equal((await login('nobody@pii.test')).status, 401);

  const phone = testPhone();
  const saved = ok(await api('PUT', '/api/auth/me', ann, { name: 'Ann Two', phone, current_password: PASSWORD }));
  assert.deepEqual([saved.email, saved.name, saved.phone], [ann.email, 'Ann Two', phone]);
  Object.assign(ann, { name: 'Ann Two', phone });
  // The same number again is no change; the other user's is in use.
  ok(await api('PUT', '/api/auth/me', ann, { phone }));
  assert.equal((await api('PUT', '/api/auth/me', ann, { phone: boss.phone, current_password: PASSWORD })).body.code, 'PHONE_IN_USE');

  const { otpauth_uri: uri, secret } = ok(await api('POST', '/api/auth/totp/setup', ann, {}));
  assert.match(decodeURIComponent(uri), /ann@pii\.test/);
  await run('UPDATE users SET totp_enabled = 1 WHERE id = ?', ann.id);
  const first = ok(await login(ann.email));
  const { authenticator } = require('otplib');
  const second = ok(await api('POST', '/api/auth/totp/verify', null, { mfa_token: first.mfa_token, code: authenticator.generate(secret) }));
  assert.equal(second.user.email, ann.email);
});

test('two-factor reset: from the users page and by the script', async () => {
  assert.equal(ok(await api('DELETE', `/api/admin/users/${ann.id}/two-factor`, boss)).changed, true);
  await run('UPDATE users SET totp_enabled = 1, totp_secret_enc = ? WHERE id = ?', totp.encryptSecret(totp.generateSecret()), ann.id);
  const reset = await script('reset-two-factor.js', ann.email);
  assert.equal(reset.status, 0, reset.stderr);
  assert.match(reset.stdout, /turned off for ann@pii\.test/);
  assert.equal((await row('SELECT totp_enabled FROM users WHERE id = ?', ann.id)).totp_enabled, 0);
  ann.token = ok(await login(ann.email)).token;
});

test('a mobile number and a one-time code', async () => {
  otp.allowNumber(ann.phone);
  await otp.clearCodes(db);
  const sent = ok(await api('POST', '/api/auth/phone/send-code', ann, {}));
  assert.equal(ok(await api('POST', '/api/auth/phone/verify', ann, { request_id: sent.request_id, code: otp.CODE })).phone_verified, true);
  for (const field of [false, true]) {
    const r = await otp.otpSignIn(app, ann.phone, { field });
    assert.equal(r.status, 200, r.text);
    clean(r.text, 'the code sign-in');
    assert.deepEqual([r.body.user.id, r.body.user.phone], [ann.id, ann.phone]);
  }
});

test('Google: a new account, the next sign-in, and an email that has another account', async () => {
  const signIn = (sub, email) => api('POST', '/api/auth/google', null, { credential: google.idToken({ sub, email, name: 'Gina', picture: 'https://img.test/g.png' }) });
  for (let i = 0; i < 2; i++) {
    const { user } = ok(await signIn('g-1', 'gina@pii.test'));
    assert.deepEqual([user.email, user.name, user.avatar_url], ['gina@pii.test', 'Gina', 'https://img.test/g.png']);
  }
  assert.equal((await signIn('g-2', 'gina@pii.test')).body.code, 'GOOGLE_ACCOUNT_MISMATCH');
  assert.equal((await signIn('g-3', ann.email)).body.code, 'GOOGLE_NOT_CONNECTED');
});

test('Microsoft: a new account, the next sign-in, also with a verified identity', async () => {
  graphProfile = { mail: 'Mia@PII.test', displayName: 'Mia', id: 'ms-1' };
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const { user } = ok(await api('POST', '/api/auth/microsoft', null, { access_token: 'x' }));
    assert.deepEqual([user.email, user.name], ['mia@pii.test', 'Mia']);
    ids.push(user.id);
  }
  config.ssoTenantId = 'tenant';
  entraIdentity = { emails: ['other@pii.test', 'mia@pii.test'], name: 'Mia', oid: 'ms-1', payload: {} };
  ids.push(ok(await api('POST', '/api/auth/microsoft', null, { id_token: 'x' })).user.id);
  config.ssoTenantId = '';
  assert.equal(new Set(ids).size, 1);
});

test('no second account with an email or number that is in use', async () => {
  const body = { password: PASSWORD, name: 'X' };
  assert.equal((await api('POST', '/api/auth/register', null, { ...body, email: ann.email, phone: testPhone() })).status, 409);
  assert.equal((await api('POST', '/api/auth/register', null, { ...body, email: 'x@pii.test', phone: ann.phone })).body.code, 'PHONE_IN_USE');
  const admin = { ...body, workspaceId: ws, role: 'workspace_viewer' };
  assert.equal((await api('POST', '/api/admin/users', boss, { ...admin, email: ann.email, phone: testPhone() })).body.code, 'EMAIL_IN_USE');
});

test('SCIM: lists, filters, clashes, changes', async () => {
  const schemas = ['urn:ietf:params:scim:schemas:core:2.0:User'];
  const token = ok(await api('POST', '/api/admin/scim-tokens', boss, { name: 'pii', organization_id: org.id }));
  assert.equal(token.created_by_email, boss.email);
  scimToken = token.token;
  const users = '/scim/v2/Users';
  const sam = ok(await api('POST', users, scimToken, { schemas, userName: 'Sam.Scim@PII.test', displayName: 'Zoë Scim' }));
  const zoe = ok(await api('POST', users, scimToken, { schemas, userName: 'zoe2@pii.test', displayName: 'ZOE SCIM' }));
  assert.deepEqual([sam.userName, sam.displayName, sam.emails[0].value], ['Sam.Scim@PII.test', 'Zoë Scim', 'sam.scim@pii.test']);
  assert.equal((await api('POST', users, scimToken, { schemas, userName: 'SAM.scim@pii.test' })).status, 409);

  const find = async (filter, more = '') => get(`${users}?filter=${encodeURIComponent(filter)}${more}`, scimToken);
  assert.deepEqual((await find('userName eq "sam.SCIM@pii.test"')).Resources.map((u) => u.id), [sam.id]);
  assert.equal((await find('userName eq "nobody@pii.test"')).totalResults, 0);
  assert.equal((await find('userName eq ""')).totalResults, 0);
  // As MySQL compares: case and accents don't matter. With pages.
  const byName = await find('displayName eq "zoe scim"');
  assert.deepEqual(byName.Resources.map((u) => u.id).sort(), [sam.id, zoe.id].sort());
  const page = await find('displayName eq "zoe scim"', '&startIndex=2&count=1');
  assert.deepEqual([page.totalResults, page.itemsPerPage, page.Resources[0].id], [2, 1, byName.Resources[1].id]);
  assert.equal((await find('displayName eq "zoe"')).totalResults, 0);
  assert.equal((await find('displayName eq "zoe scim" and active eq false')).totalResults, 0);

  const all = await get(users, scimToken);
  assert.ok(all.Resources.some((u) => u.emails[0].value === boss.email && u.displayName === boss.name));
  const patch = (value) => api('PATCH', `${users}/${sam.id}`, scimToken, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value }] });
  assert.equal((await patch({ userName: 'zoe2@pii.test' })).status, 409);
  const changed = ok(await patch({ userName: 'Sam.Two@pii.test', displayName: 'Sam Two' }));
  assert.deepEqual([changed.userName, changed.displayName], ['Sam.Two@pii.test', 'Sam Two']);
  assert.equal((await get(`${users}/${sam.id}`, scimToken)).emails[0].value, 'sam.two@pii.test');
  // Not changed for the identity provider: no update of the email.
  ok(await api('PUT', `${users}/${sam.id}`, scimToken, { schemas, userName: 'sam.two@pii.test', displayName: 'Sam Two' }));
  assert.equal((await api('DELETE', `${users}/${zoe.id}`, scimToken)).status, 204);
});

test('invites: sent, listed, no duplicates, accepted only by that email, cancelled', async () => {
  const invites = `/api/workspaces/${ws}/invites`, role = 'workspace_viewer';
  assert.match((await api('POST', invites, boss, { email: ann.email, role })).text, /already a member/);
  let sent;
  assert.deepEqual(await sentTo(async () => { sent = ok(await api('POST', invites, boss, { email: ' Gina@PII.test', role })); }), ['gina@pii.test']);
  assert.match(mail[0].text, /Böss 管理 invited you/);
  assert.equal((await api('POST', invites, boss, { email: 'gina@pii.test', role })).status, 409);
  const listed = await get(invites);
  assert.deepEqual(listed.map((i) => [i.email, i.invited_by_email]), [['gina@pii.test', boss.email]]);

  assert.equal((await api('POST', `/api/auth/accept-invite/${sent.id}`, ann, {})).status, 403);
  guest = { email: 'gina@pii.test', name: 'Gina', token: ok(await api('POST', '/api/auth/google', null, { credential: google.idToken({ sub: 'g-1', email: 'gina@pii.test', name: 'Gina' }) })).token };
  ok(await api('POST', `/api/auth/accept-invite/${sent.id}`, guest, {}));
  const other = ok(await api('POST', invites, boss, { email: 'later@pii.test', role }));
  ok(await api('DELETE', `${invites}/${other.id}`, boss));
});

test('organization members: added by email; changed; region scopes', async () => {
  const members = `/api/organizations/${org.id}/members`;
  const added = ok(await api('POST', members, boss, { email: ' ANN@pii.test', role: 'org_admin' }));
  assert.deepEqual([added.user_id, added.email], [ann.id, ann.email]);
  assert.equal((await api('POST', members, boss, { email: ann.email, role: 'org_admin' })).status, 409);
  assert.equal((await api('POST', members, boss, { email: 'nobody@pii.test', role: 'org_admin' })).status, 404);
  const mia = ok(await api('POST', members, boss, { email: 'mia@pii.test', role: 'regional_viewer' })).user_id;
  const region = ok(await api('POST', `/api/organizations/${org.id}/regions`, boss, { name: 'North' }));
  ok(await api('PUT', `${members}/${mia}/region-scopes`, boss, { region_ids: [region.id] }));
  await run('UPDATE workspaces SET region_id = ? WHERE id = ?', region.id, ws);
});

test('every list, detail and export', async () => {
  has(await get('/api/auth/users'), ann.email, ann.name, 'users');
  assert.equal((await get('/api/auth/users')).find((u) => u.id === ann.id).phone, ann.phone);
  const orgMember = has(await get(`/api/organizations/${org.id}/members`), ann.email, ann.name, 'org members');
  assert.equal(orgMember.invited_by_email, boss.email);
  const member = has(await get(`/api/workspaces/${ws}/members`), ann.email, ann.name, 'members');
  assert.equal(member.phone, ann.phone);
  const orgs = await get('/api/admin/orgs');
  assert.deepEqual([orgs[0].owner_email, orgs[0].owner_name], [boss.email, boss.name]);
  for (const d of [(await get('/api/devices'))[0], await get(`/api/devices/${device}`)]) assert.deepEqual([d.owner_email, d.owner_name], [ann.email, ann.name]);
  assert.equal((await get('/api/admin/scim-tokens'))[0].created_by_email, boss.email);
  const sp = ok(await api('POST', '/api/admin/entra-service-principals', boss, { client_id: crypto.randomUUID(), name: 'SP', workspace_id: ws }));
  assert.equal(sp.created_by_email, boss.email);
  assert.equal((await get('/api/admin/entra-service-principals'))[0].created_by_email, boss.email);

  const activity = await get('/api/activity');
  has(activity.items || activity.rows || activity, boss.email, boss.name, 'activity');
  const mine = (await api('GET', '/api/status/export', ann)).text;
  assert.match(mine, /ann@pii\.test/);

  for (const url of [`/api/workspaces/${ws}/members/export`, `/api/organizations/${org.id}/members/export`]) {
    for (const format of ['csv', 'json', 'xlsx', 'pdf']) {
      const r = await api('GET', `${url}?format=${format}`, boss);
      assert.equal(r.status, 200, url);
      assert.match(r.text, /ann@pii\.test/, `${url} ${format}`);
    }
  }
  const activityCsv = await api('GET', '/api/activity/export', boss);
  assert.equal(activityCsv.status, 200, activityCsv.text);
  assert.match(activityCsv.text, /boss@pii\.test/);
});

test('tickets, campaigns, SIMs, field visits and their report', async () => {
  const base = `/api/workspaces/${ws}`;
  const ticket = ok(await api('POST', `${base}/tickets`, ann, { title: 'T', device_id: device }));
  assert.equal(ticket.created_by_email, ann.email);
  assert.match((await api('GET', `${base}/tickets`, boss)).text, /ann@pii\.test/);
  assert.match((await api('GET', `${base}/tickets/${ticket.id}`, boss)).text, /ann@pii\.test/);
  assert.match((await api('GET', '/api/tickets', boss)).text, /ann@pii\.test/);
  const campaign = ok(await api('POST', `${base}/campaigns`, ann, { name: 'C', start_date: '2026-01-01', end_date: '2026-12-31' }));
  assert.equal(campaign.created_by_email, ann.email);
  assert.match((await api('GET', `${base}/campaigns`, boss)).text, /ann@pii\.test/);
  assert.equal(ok(await api('POST', '/api/sim-inventory', ann, { iccid: '8991000000000000001' })).created_by_email, ann.email);
  assert.match((await api('GET', '/api/sim-inventory', boss)).text, /ann@pii\.test/);

  const lastWeek = Math.floor(Date.now() / 1000) - 7 * 86400;
  await run("INSERT INTO field_visits (id, device_id, workspace_id, technician_user_id, visit_type, status, created_at, completed_at) VALUES ('fv', ?, ?, ?, 'installation', 'completed', ?, ?)", device, ws, ann.id, lastWeek, lastWeek);
  assert.match((await api('GET', `${base}/field-visits`, boss)).text, /ann@pii\.test/);
  assert.match((await api('GET', `${base}/field-visits/fv`, boss)).text, /ann@pii\.test/);
  const form = new FormData();
  form.append('photo', new Blob(['picture'], { type: 'image/jpeg' }), 'p.jpg');
  const position = { latitude: 28.459497, longitude: 77.026638, gps_accuracy_meters: 12.3456 };
  for (const [k, v] of Object.entries(position)) form.append(k, String(v));
  const photo = await fetch(`${app.base}${base}/field-visits/fv/photos`, { method: 'POST', headers: { authorization: `Bearer ${boss.token}` }, body: form });
  assert.equal(photo.status, 201);
  const place = piiFields.write('field_visit_photos', { place_name: 'Gurugram, Haryana' });
  await run(`UPDATE field_visit_photos SET ${place.set}`, ...place.values);
  const [shown] = (await api('GET', `${base}/field-visits/fv`, boss)).body.photos;
  assert.deepEqual([shown.latitude, shown.longitude, shown.gps_accuracy_meters, shown.place_name], [...Object.values(position), 'Gurugram, Haryana']);
  const debug = piiFields.write('player_debug_logs', { ip: '203.0.113.77' });
  await run(`INSERT INTO player_debug_logs (${debug.columns}) VALUES (${debug.marks})`, ...debug.values);
  const report = (format) => api('GET', `/api/reports/field-operations?period=week&format=${format}`, boss);
  for (const format of ['json', 'csv', 'xlsx', 'pdf']) {
    const r = await report(format);
    assert.equal(r.status, 200, r.text);
    assert.match(r.text, /Ann Two/, format);
  }
  // No name: the email instead.
  const blank = piiFields.write('users', { name: '' });
  await run(`UPDATE users SET ${blank.set} WHERE id = ?`, ...blank.values, ann.id);
  assert.match((await report('json')).text, /ann@pii\.test/);
  ok(await api('PUT', '/api/auth/me', ann, { name: ann.name }));
});

test('alerts, digests, reports and other emails go to the right addresses', async () => {
  const now = Math.floor(Date.now() / 1000), sendEmail = emailService.sendEmail;
  const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  await run('UPDATE devices SET warranty_expiry_date = ? WHERE id = ?', soon, device);
  await run("INSERT INTO device_status_log (device_id, status, timestamp) VALUES (?, 'online', ?), (?, 'offline', ?)", device, now - 90000, device, now - 80000);
  await run("INSERT INTO tickets (id, workspace_id, title, created_at) VALUES ('old', ?, 'T', ?)", ws, now - 90 * 86400);
  const both = [ann.email, boss.email];   // the workspace admins
  const each = (list) => [...new Set(list.flatMap((t) => String(t).split(/, */)))].sort();
  for (const [service, fn, opts] of [['outage-escalation', 'runOutageEscalations', { thresholdHours: 1 }], ['ticket-escalation', 'runTicketEscalations', {}], ['warranty-alert', 'runWarrantyAlerts', { daysBefore: 30 }]]) {
    const to = await sentTo(() => require(`../services/${service}`)[fn](db, { sendEmail, ...opts }));
    assert.deepEqual(each(to), both, service);
  }
  const digest = require('../services/report-digest');
  assert.deepEqual((await digest.resolveWorkspaceAdmins(db, ws)).map((u) => u.name).sort(), [ann.name, boss.name].sort());
  assert.deepEqual(await digest.resolveOrgOwners(db, org.id).then((r) => r.map((u) => u.email)), [boss.email]);
  assert.deepEqual(await sentTo(() => digest.runDailyDigests(db, emailService, new Date())), both);
  assert.deepEqual(await sentTo(() => digest.runMonthlyRollups(db, emailService, new Date())), [boss.email]);
  const pending = require('../services/pending-installation-report');
  assert.deepEqual((await pending.resolveInstallers(db, [{ created_by: ann.id }, { created_by: ann.id }])).map((u) => u.email), [ann.email]);
  assert.deepEqual((await require('../services/agency-digest').resolveRecipients(db, ws, 'none')).map((u) => u.email).sort(), both);

  const mia = (await db.prepare("SELECT user_id AS id FROM organization_members WHERE role = 'regional_viewer'").get()).id;
  const regional = require('../services/regional-report');
  const period = { startEpoch: now - 86400, endEpoch: now, label: 'x', fileKey: 'x' };
  let result;
  assert.deepEqual(await sentTo(async () => {
    result = await regional.sendRegionalReport(db, emailService, { cadence: 'daily', period, userId: mia, organizationId: org.id });
  }), ['mia@pii.test'], result);

  await run('UPDATE users SET created_at = UNIX_TIMESTAMP() - 5 * 86400 WHERE id = ?', mia);
  assert.deepEqual(await sentTo(() => require('../services/activationNudge').runActivationNudgeSweep()), ['mia@pii.test']);
  assert.match(mail[0].text, /^Hi Mia,/);
  await run('UPDATE users SET welcome_email_sent_at = NULL WHERE id = ?', mia);
  assert.deepEqual(await sentTo(async () => {
    require('../services/signupEmails').sendSignupEmails({ id: mia }, { headers: {}, socket: {} });
    for (let i = 0; i < 100 && !mail.length; i++) await new Promise((r) => setTimeout(r, 20));
  }), ['mia@pii.test']);
  assert.match(mail[0].text, /^Hi Mia,/);
});

test('changes to a user are audited with the right email; scripts find users by the code', async () => {
  const last = async (action) => (await readAudit(db, 'action = ?', [action])).at(-1).details;
  ok(await api('PUT', `/api/organizations/${org.id}/members/${ann.id}`, boss, { role: 'org_owner' }));
  assert.match(await last('org_member_role_changed'), /ann@pii\.test/);
  ok(await api('PUT', `/api/workspaces/${ws}/members/${ann.id}`, boss, { role: 'workspace_editor' }));
  assert.match(await last('workspace_member_role_changed'), /ann@pii\.test/);
  ok(await api('PUT', `/api/admin/users/${ann.id}/workspaces/${ws}`, boss, { role: 'workspace_admin' }));
  assert.match(await last('admin_set_user_workspace_role'), /ann@pii\.test/);
  ok(await api('PUT', `/api/auth/users/${ann.id}/password`, boss, { password: PASSWORD }));
  assert.match(await last('password_reset_for_user'), /ann@pii\.test/);
  ok(await api('PUT', `/api/admin/users/${ann.id}/phone`, boss, { phone: ann.phone }));
  ann.token = ok(await login(ann.email)).token;

  assert.equal((await require('../lib/billing-token').mintBillingToken(db, { name: 'b' })).owner_email, boss.email);
  const again = await script('create-platform-admin.js', ann.email, 'A', PASSWORD, testPhone());
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
});

// ---- values that can't be read --------------------------------------------------

test('a damaged or missing value: neutral text, one log line, never saved, a sign-in that needs it fails', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...a) => logged.push(a.join(' ')));
  const list = async () => (await api('GET', '/api/auth/users', boss, undefined, { unavailable: true })).body;
  const good = await list();
  const keep = await row('SELECT * FROM users WHERE id = ?', ann.id);
  await run('UPDATE users SET name_enc = CONCAT(name_enc, "x"), email_enc = "damaged", phone_enc = NULL WHERE id = ?', ann.id);

  const damaged = await list();
  await list();
  assert.deepEqual(damaged, good.map((u) => (u.id === ann.id ? { ...u, email: UNAVAILABLE, name: UNAVAILABLE, phone: UNAVAILABLE } : u)));
  const lines = logged.filter((l) => l.startsWith('[pii]'));
  assert.deepEqual(lines.map((l) => l.replace(/:.*/, '')).sort(), ['email', 'name', 'phone'].map((c) => `[pii] users.${c} of row ${ann.id} can't be read`));
  assert.doesNotMatch(lines.join(), /pii\.test|v1:/);

  const signIn = await login(ann.email);
  assert.deepEqual([signIn.status, signIn.body.code], [503, 'PII_UNAVAILABLE']);
  assert.equal((await login(ann.email, 'wrong-password')).status, 401, 'a wrong password looks like any other');
  await otp.clearCodes(db);
  const sent = ok(await api('POST', '/api/auth/otp/send', null, { phone: ann.phone }));
  assert.deepEqual((await api('POST', '/api/auth/otp/verify', null, { request_id: sent.request_id, code: otp.CODE })).body.code, 'PII_UNAVAILABLE');

  // The open session goes on; the text is refused when a form sends it back.
  const me = await api('GET', '/api/auth/me', ann, undefined, { unavailable: true });
  assert.deepEqual([me.status, me.body.name], [200, UNAVAILABLE]);
  const back = await api('PUT', '/api/auth/me', ann, { name: me.body.name }, { unavailable: true });
  assert.deepEqual([back.status, back.body.code], [400, 'PII_UNAVAILABLE_TEXT']);
  const scim = await api('GET', '/scim/v2/Users', scimToken, undefined, { unavailable: true });
  assert.equal(scim.status, 200);

  // Two unreadable emails are not "the same email".
  const invite = ok(await api('POST', `/api/workspaces/${ws}/invites`, boss, { email: 'someone@pii.test', role: 'workspace_viewer' }));
  await run('UPDATE workspace_invites SET email_enc = "damaged" WHERE id = ?', invite.id);
  assert.equal((await api('POST', `/api/auth/accept-invite/${invite.id}`, ann, {})).body.code, 'PII_UNAVAILABLE');

  // The audit log names the user by ID, and no mail is sent to the text.
  ok(await api('PUT', `/api/organizations/${org.id}/members/${ann.id}`, boss, { role: 'org_admin' }));
  assert.match((await readAudit(db, "action = 'org_member_role_changed'")).at(-1).details, new RegExp(`target: user ${ann.id},`));
  assert.deepEqual((await require('../services/report-digest').resolveWorkspaceAdmins(db, ws)).map((u) => u.email), [boss.email]);

  await run('UPDATE users SET name_enc = ?, email_enc = ?, phone_enc = ? WHERE id = ?', keep.name_enc, keep.email_enc, keep.phone_enc, ann.id);
  assert.ok(![...savedValues].includes(UNAVAILABLE));
  assert.deepEqual(await readAudit(db, '1 = 1', [], (d) => d.includes(UNAVAILABLE)), []);
});

test('a full mysqldump has no email, name, phone, position or IP address in these tables', async (t) => {
  const values = [...savedValues].filter((v) => v.length > 2);
  for (const v of [boss.email, boss.name, boss.phone, ann.email, ann.name, ann.phone, 'mia@pii.test', '28.459497', '77.026638', '12.3456', 'Gurugram, Haryana', '203.0.113.77']) assert.ok(values.includes(v), v);
  const dump = await dumpText(config);
  // Numbers also without the country code.
  const search = [...values, ...values.filter((v) => /^\+\d{11,}$/.test(v)).map((v) => v.slice(-10))];
  const { found, tables } = findInDump(dump, search);
  for (const table of PII_TABLES.filter((x) => x !== 'team_invites')) assert.ok(tables.includes(table), `${table} has no rows: nothing was searched`);
  for (const table of PII_TABLES) assert.equal(found[table], undefined, `${table} has readable values`);
  t.diagnostic(`searched ${search.length} values in ${tables.length} tables`);
  assert.deepEqual(Object.keys(found).sort(), [], 'readable in no table');
});

test('a list of 2,000 users stays fast', async (t) => {
  const rows = [];
  let columns;
  for (let i = 0; i < 2000; i++) {
    const w = piiFields.write('users', { email: `many${i}@pii.test`, name: `Many ${i}`, phone: `+9998${String(i).padStart(8, '0')}`, avatar_url: `https://img.test/${i}.png` });
    columns = w.columns;
    rows.push([`many-${i}`, ...w.values]);
  }
  await server.query(`INSERT INTO \`${NAME}\`.users (id, ${columns}) VALUES ?`, [rows]);
  const times = [];
  for (let i = 0; i < 6; i++) {
    const from = performance.now();
    const res = await fetch(`${app.base}/api/auth/users`, { headers: { authorization: `Bearer ${boss.token}` } });
    const list = await res.json();
    times.push(Math.round(performance.now() - from));
    assert.ok(list.length > 2000);
    has(list, 'many1999@pii.test', 'Many 1999', 'the long list');
  }
  t.diagnostic(`GET /api/auth/users with 2,000 more users: ${times.join(', ')} ms`);
  assert.ok(Math.min(...times) < 2000, `${times} ms`);
});

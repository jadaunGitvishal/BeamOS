'use strict';

// Sign-in with a mobile number and a one-time code (lib/otp.js, routes/auth.js,
// routes/field-auth.js), and disconnecting another user's Google account.
//
// The real routers in-process against the real MySQL test DB, with the dummy sender and a
// random code (helpers/otp.js). Part B starts server.js for the startup checks. Fixtures
// are disposable rows; activity_log rows stay (they are hash-chained).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { authenticator } = require('otplib');

const config = require('../config');
const { db, initDb } = require('../db/database');
const otpLib = require('../lib/otp');
const { SENDERS } = require('../lib/otp-senders');
const { maskPhone } = require('../lib/mask');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag } = require('./helpers/disposable');
const { startServer } = require('./helpers/spawn-server');
const { maxAuditId } = require('./helpers/wait-for-audit');
const otp = require('./helpers/otp');

const { CODE, WRONG, markVerified, clearCodes, otpSignIn } = otp;
const PASSWORD = 'Otp-login-pass-1';
const users = [];
const phones = [];
let app;
let restore;
let auditFloor;
let ORG;
const roles = {}; // one user per role, all in ORG

const run = (sql, ...p) => app.db.prepare(sql).run(...p);
const row = (sql, ...p) => app.db.prepare(sql).get(...p);
const post = (p, body, token) => otp.post(app.base, p, body, token);
async function api(method, p, token, body) {
  const r = await fetch(app.base + p, {
    method,
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const claims = (token) => jwt.decode(token);

function randPhone() {
  for (;;) {
    const p = `+9197${String(crypto.randomInt(0, 1e8)).padStart(8, '0')}`;
    if (!p.includes(CODE)) { phones.push(p); return p; }
  }
}
async function mkUser({ role = 'user', provider = 'local', verified = true, password = true, name = 'Otp Login' } = {}) {
  const id = `otp-${randTag()}${randTag()}`;
  const phone = randPhone();
  otp.allowNumber(phone);
  const email = `${id}@otp-login.local`;
  await run(
    `INSERT INTO users (id, email, name, password_hash, auth_provider, role, plan_id, phone)
     VALUES (?, ?, ?, ?, ?, ?, 'enterprise', ?)`,
    id, email, name, password && provider === 'local' ? bcrypt.hashSync(PASSWORD, 4) : null, provider, role, phone,
  );
  users.push(id);
  if (verified) await markVerified(app.db, id);
  return { id, email, phone };
}
async function mkOrg({ ssoOnly = false } = {}) {
  const owner = await mkUser();
  const orgId = `otp-org-${randTag()}`;
  const wsId = `otp-ws-${randTag()}`;
  await run('INSERT INTO organizations (id, name, owner_user_id, plan_id, sso_only) VALUES (?, ?, ?, ?, ?)', orgId, orgId, owner.id, 'enterprise', ssoOnly ? 1 : 0);
  await run('INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, ?, ?)', wsId, orgId, 'WS', owner.id);
  await orgRole(orgId, owner.id, 'org_owner');
  return { orgId, wsId, owner };
}
const orgRole = (orgId, userId, role) => run('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, ?)', orgId, userId, role);
const wsRole = (wsId, userId, role) => run('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)', wsId, userId, role);
// Two-factor on, by the real routes.
async function turnOnTotp(user) {
  const token = (await post('/api/auth/login', { email: user.email, password: PASSWORD })).body.token;
  const setup = await post('/api/auth/totp/setup', {}, token);
  assert.equal((await post('/api/auth/totp/enable', { code: authenticator.generate(setup.body.secret) }, token)).status, 200);
  await run('UPDATE users SET totp_last_step = 0 WHERE id = ?', user.id);
  return setup.body.secret;
}
// Failed sign-ins write their audit row in the background.
async function auditRow(since, action, like = '%') {
  for (let i = 0; i < 60; i++) {
    const r = await row('SELECT * FROM activity_log WHERE id > ? AND action = ? AND details LIKE ? ORDER BY id DESC LIMIT 1', since, action, like);
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, 50));
  }
  return null;
}

test.before(async () => {
  await initDb();
  restore = otp.useDummyOtp();
  app = await startInProcessApp({ only: ['/api/admin'] });
  app.app.use('/api/field-auth', require('../routes/field-auth'));
  auditFloor = await maxAuditId(app.db);
  ORG = await mkOrg();
  roles.owner = ORG.owner;
  roles.admin = await mkUser(); await orgRole(ORG.orgId, roles.admin.id, 'org_admin');
  roles.editor = await mkUser(); await wsRole(ORG.wsId, roles.editor.id, 'workspace_editor');
  roles.viewer = await mkUser(); await wsRole(ORG.wsId, roles.viewer.id, 'workspace_viewer');
  roles.technician = await mkUser(); await orgRole(ORG.orgId, roles.technician.id, 'field_technician');
  roles.platform = await mkUser({ role: 'platform_admin' });
});
test.beforeEach(() => clearCodes(app.db));
test.after(async () => {
  try {
    if (app) {
      await clearCodes(app.db);
      for (const id of users) {
        await run('DELETE FROM workspace_members WHERE user_id = ?', id);
        await run('DELETE FROM organization_members WHERE user_id = ?', id);
      }
      // Theirs, and the personal organizations their first sign-in made.
      for (const id of users) {
        await run('DELETE FROM workspaces WHERE organization_id IN (SELECT id FROM organizations WHERE owner_user_id = ?)', id);
        await run('DELETE FROM organizations WHERE owner_user_id = ?', id);
      }
      for (const id of users) await run('DELETE FROM users WHERE id = ?', id);
    }
  } finally {
    if (restore) restore();
    if (app) await app.stop(); else await db.close();
  }
});

// ===================================================== every role

test('every role: the same workspace, role and permissions as with the password; recorded as its own method', async () => {
  for (const name of ['owner', 'admin', 'editor', 'viewer', 'technician']) {
    const u = roles[name];
    const since = await maxAuditId(app.db);
    const byPassword = await post('/api/auth/login', { email: u.email, password: PASSWORD });
    const byCode = await otpSignIn(app, u.phone);
    assert.equal(byCode.status, 200, `${name}: ${byCode.text}`);
    assert.equal(claims(byCode.body.token).auth_method, 'otp', name);
    assert.equal(byCode.body.current_workspace_id, byPassword.body.current_workspace_id, name);
    const strip = ({ last_login, ...me }) => me;
    const a = await api('GET', '/api/auth/me', byPassword.body.token);
    const b = await api('GET', '/api/auth/me', byCode.body.token);
    assert.deepEqual(strip(b.body), strip(a.body), name);
    assert.equal(b.body.phone_verified, true);
    assert.equal(b.body.field_app_mode, name === 'technician' ? 'technician' : 'management', name);
    assert.ok(!byCode.text.includes('password_hash') && !byCode.text.includes('totp_secret'));
    assert.ok(await auditRow(since, 'auth:login_success', `${u.email} (signed in with mobile code)`), name);
  }
});

test('field app: technicians and management both sign in with a code', async () => {
  const tech = await otpSignIn(app, roles.technician.phone, { field: true });
  assert.equal(tech.status, 200, tech.text);
  assert.equal(claims(tech.body.token).auth_method, 'field_otp');
  const viewer = await otpSignIn(app, roles.viewer.phone, { field: true });
  assert.equal(viewer.status, 200, viewer.text);
  assert.equal(claims(viewer.body.token).auth_method, 'otp');
});

test('platform admin: only with two-factor on, and the session is still recorded as otp after it', async () => {
  const u = roles.platform;
  const since = await maxAuditId(app.db);
  for (const field of [false, true]) {
    const refused = await otpSignIn(app, u.phone, { field });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'OTP_TWO_FACTOR_REQUIRED');
  }
  assert.ok(await auditRow(since, 'auth:login_failed', '%without two-factor'));

  const secret = await turnOnTotp(u);
  const step1 = await otpSignIn(app, u.phone);
  assert.equal(step1.status, 200, step1.text);
  assert.equal(step1.body.mfa_required, true);
  assert.equal(step1.body.token, undefined);
  assert.equal((await api('GET', '/api/auth/me', step1.body.mfa_token)).status, 401, 'no session before the second step');
  assert.equal((await post('/api/auth/totp/verify', { mfa_token: step1.body.mfa_token, code: '000000' })).status, 401);
  const done = await post('/api/auth/totp/verify', { mfa_token: step1.body.mfa_token, code: authenticator.generate(secret) });
  assert.equal(done.status, 200, done.text);
  assert.equal(claims(done.body.token).auth_method, 'otp');
  assert.ok(await auditRow(since, 'auth:login_success', `${u.email} (signed in with mobile code)`));
});

// ===================================================== who is refused

test('the same answers for an unknown number, an unverified one and a wrong code; nothing is created', async () => {
  const unverified = await mkUser({ verified: false });
  const before = Number((await row('SELECT COUNT(*) AS n FROM users')).n);
  const shapes = [];
  for (const [phone, code] of [[randPhone(), CODE], [unverified.phone, CODE], [roles.viewer.phone, WRONG]]) {
    await clearCodes(app.db);
    const sent = await post('/api/auth/otp/send', { phone });
    assert.equal(sent.status, 200);
    assert.match(sent.body.request_id, /^[0-9a-f-]{36}$/);
    const r = await post('/api/auth/otp/verify', { request_id: sent.body.request_id, code });
    shapes.push(JSON.stringify([{ ...sent.body, request_id: '' }, r.status, r.body]));
    // and again at once: the same wait
    const again = await post('/api/auth/otp/send', { phone });
    assert.equal(again.status, 429);
    assert.equal(again.body.code, 'OTP_WAIT');
    assert.ok(again.body.retry_after > 50 && again.body.retry_after <= 60);
  }
  assert.equal(new Set(shapes).size, 1, shapes.join('\n'));
  assert.equal(JSON.parse(shapes[0])[1], 401);
  assert.equal(Number((await row('SELECT COUNT(*) AS n FROM users')).n), before);
});

test('a deactivated account is refused after the right code only', async () => {
  const u = await mkUser();
  await orgRole(ORG.orgId, u.id, 'field_technician');
  await run('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?', u.id);
  const ok = await otpSignIn(app, u.phone);
  assert.equal(ok.status, 403);
  assert.match(ok.body.error, /deactivated/);
  assert.equal((await otpSignIn(app, u.phone, { code: WRONG })).status, 401);
});

test('Microsoft-only organization: refused, except a technician-only user in the field app', async () => {
  const sso = await mkOrg({ ssoOnly: true });
  const viewer = await mkUser(); await wsRole(sso.wsId, viewer.id, 'workspace_viewer');
  const tech = await mkUser(); await orgRole(sso.orgId, tech.id, 'field_technician');
  for (const [u, field] of [[sso.owner, false], [sso.owner, true], [viewer, false], [viewer, true], [tech, false]]) {
    const r = await otpSignIn(app, u.phone, { field });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.body.code, 'SSO_REQUIRED');
  }
  const ok = await otpSignIn(app, tech.phone, { field: true });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await api('GET', '/api/auth/me', ok.body.token)).status, 200);
  // An otp session from before the organization required Microsoft ends.
  const u = await mkUser(); await wsRole(ORG.wsId, u.id, 'workspace_viewer');
  const session = (await otpSignIn(app, u.phone)).body.token;
  await wsRole(sso.wsId, u.id, 'workspace_viewer');
  assert.equal((await api('GET', '/api/auth/me', session)).body.code, 'SSO_REQUIRED');
});

// ===================================================== codes

const ask = async (phone) => (await post('/api/auth/otp/send', { phone })).body.request_id;

test('codes: single use, 5 minutes, 5 tries - also for parallel requests', async () => {
  const { phone } = roles.viewer;
  const verify = (request_id, code) => post('/api/auth/otp/verify', { request_id, code });

  let id = await ask(phone);
  const both = await Promise.all([verify(id, CODE), verify(id, CODE), verify(id, CODE)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 401, 401], 'one of three parallel requests');
  assert.equal((await verify(id, CODE)).status, 401, 'used');

  await clearCodes(app.db);
  id = await ask(phone);
  await run('UPDATE otp_codes SET expires_at = ? WHERE id = ?', Date.now() - 1, id);
  assert.equal((await verify(id, CODE)).status, 401, 'expired');
  const saved = await row('SELECT expires_at - created_at AS ms FROM otp_codes WHERE id = ?', id);
  assert.ok(Number(saved.ms) <= 5 * 60 * 1000);

  await clearCodes(app.db);
  id = await ask(phone);
  await Promise.all(Array.from({ length: 8 }, () => verify(id, WRONG)));
  assert.equal(Number((await row('SELECT attempts FROM otp_codes WHERE id = ?', id)).attempts), 5);
  assert.equal((await verify(id, CODE)).status, 401, 'the right code after 5 wrong ones');

  // One person's code can't be used with another request, nor a login code to verify a number.
  await clearCodes(app.db);
  id = await ask(phone);
  assert.equal((await verify(crypto.randomUUID(), CODE)).status, 401);
  assert.equal(await otpLib.check(app.db, { purpose: 'verify', requestId: id, code: CODE }).then((r) => r.ok), false);
  for (const bad of [{}, { request_id: id }, { code: CODE }]) assert.equal((await post('/api/auth/otp/verify', bad)).status, 400);
  assert.equal((await verify({ a: 1 }, CODE)).status, 401);
});

test('codes: a changed number or sender voids a code already sent', async () => {
  const u = await mkUser();
  let id = await ask(u.phone);
  const next = randPhone();
  await run('UPDATE users SET phone = ? WHERE id = ?', next, u.id);
  assert.equal((await post('/api/auth/otp/verify', { request_id: id, code: CODE })).status, 401);
  otp.allowNumber(next);
  id = await ask(next);
  await run("UPDATE otp_codes SET sender = 'other' WHERE id = ?", id);
  assert.equal((await post('/api/auth/otp/verify', { request_id: id, code: CODE })).status, 401);
});

test('codes: stored as hashes only, and old rows are deleted', async () => {
  const { phone } = roles.viewer;
  const id = await ask(phone);
  const saved = JSON.stringify(await row('SELECT * FROM otp_codes WHERE id = ?', id));
  assert.ok(!saved.includes(CODE) && !saved.includes(phone.slice(1)) && !saved.includes('127.0.0.1'), saved);
  await run('UPDATE otp_codes SET created_at = ? WHERE id = ?', Date.now() - 25 * 60 * 60 * 1000, id);
  await ask(phone);
  assert.equal(await row('SELECT id FROM otp_codes WHERE id = ?', id), undefined);
});

test('limits: per number and per address, also for parallel requests', async () => {
  const phone = randPhone();
  const parallel = await Promise.all(Array.from({ length: 5 }, () => post('/api/auth/otp/send', { phone })));
  assert.equal(parallel.filter((r) => r.status === 200).length, 1, 'one per resend wait');

  const age = (ms) => run('UPDATE otp_codes SET created_at = created_at - ?', ms);
  for (let i = 1; i < otpLib.PHONE_PER_HOUR; i++) {
    await age(61 * 1000);
    assert.equal((await post('/api/auth/otp/send', { phone })).status, 200, `code ${i + 1}`);
  }
  await age(61 * 1000);
  const over = await post('/api/auth/otp/send', { phone });
  assert.equal(over.status, 429);
  assert.ok(over.body.retry_after > 60);
  assert.equal(over.headers.get('retry-after'), String(over.body.retry_after));
  assert.equal((await post('/api/auth/otp/send', { phone: randPhone() })).status, 200, 'another number is not held up');

  await clearCodes(app.db);
  const ask1 = (ip) => otpLib.request(app.db, { purpose: 'login', phone: randPhone(), ip, deliver: false });
  for (let i = 0; i < otpLib.ADDRESS_PER_HOUR; i++) assert.ok((await ask1('203.0.113.7')).requestId);
  assert.ok((await ask1('203.0.113.7')).retryAfter > 0);
  assert.ok((await ask1('203.0.113.8')).requestId);
});

// ===================================================== verifying a number

const signIn = async (u) => (await post('/api/auth/login', { email: u.email, password: PASSWORD })).body.token;

test('verifying in Settings: needed before a code sign-in, also for a number an admin added', async () => {
  const u = await mkUser({ verified: false });
  await wsRole(ORG.wsId, u.id, 'workspace_viewer');
  const admin = await mkUser({ role: 'platform_admin' });
  const phone = randPhone();
  otp.allowNumber(phone);
  assert.equal((await api('PUT', `/api/admin/users/${u.id}/phone`, await signIn(admin), { phone })).status, 200);
  assert.equal((await otpSignIn(app, phone)).status, 401, 'added by an admin, not verified');

  await clearCodes(app.db);
  const token = await signIn(u);
  assert.equal((await api('GET', '/api/auth/me', token)).body.phone_verified, false);
  assert.equal((await post('/api/auth/phone/send-code', {})).status, 401, 'needs a session');
  const since = await maxAuditId(app.db);
  const sent = await post('/api/auth/phone/send-code', {}, token);
  assert.equal(sent.status, 200, sent.text);
  const body = { request_id: sent.body.request_id, code: CODE };
  assert.equal((await post('/api/auth/phone/verify', { ...body, code: WRONG }, token)).status, 400);
  assert.equal((await post('/api/auth/otp/verify', body)).status, 401, 'not a sign-in code');
  assert.deepEqual((await post('/api/auth/phone/verify', body, token)).body, { phone_verified: true });
  const audit = await auditRow(since, 'phone_verified');
  assert.equal(audit.user_id, u.id);
  assert.equal(audit.details, `phone: ${maskPhone(phone)}, sender: dummy`);
  assert.equal((await otpSignIn(app, phone)).status, 200);

  // The number changes: verify again. Both ways to change it.
  const other = randPhone();
  await api('PUT', '/api/auth/me', token, { phone: other, current_password: PASSWORD });
  assert.equal((await api('GET', '/api/auth/me', token)).body.phone_verified, false);
  await markVerified(app.db, u.id);
  await api('PUT', `/api/admin/users/${u.id}/phone`, await signIn(admin), { phone });
  const after = await row('SELECT phone_verified_at, phone_verified_by FROM users WHERE id = ?', u.id);
  assert.deepEqual({ ...after }, { phone_verified_at: null, phone_verified_by: null });
});

test('verifying: someone else\'s request, a missing number, a number the dummy may not use, an account without a password', async () => {
  const [a, b] = [await mkUser({ verified: false }), await mkUser({ verified: false })];
  const [ta, tb] = [await signIn(a), await signIn(b)];
  const sent = await post('/api/auth/phone/send-code', {}, ta);
  assert.equal((await post('/api/auth/phone/verify', { request_id: sent.body.request_id, code: CODE }, tb)).status, 400);
  assert.equal((await row('SELECT phone_verified_at FROM users WHERE id = ?', b.id)).phone_verified_at, null);

  await run('UPDATE users SET phone = NULL WHERE id = ?', b.id);
  assert.equal((await post('/api/auth/phone/send-code', {}, tb)).body.code, 'PHONE_MISSING');
  await run('UPDATE users SET phone = ? WHERE id = ?', randPhone(), b.id);
  assert.equal((await post('/api/auth/phone/send-code', {}, tb)).body.code, 'OTP_NUMBER_NOT_ALLOWED');

  const { generateToken } = require('../middleware/auth');
  const ms = await mkUser({ verified: false, provider: 'microsoft' });
  const session = (issuedAtMs) => generateToken({ id: ms.id, email: ms.email, role: 'user' }, null, { authMethod: 'microsoft', issuedAtMs });
  assert.equal((await post('/api/auth/phone/send-code', {}, session(Date.now() - 16 * 60 * 1000))).body.code, 'RECENT_SIGN_IN_REQUIRED');
  assert.equal((await post('/api/auth/phone/send-code', {}, session(Date.now()))).status, 200);
});

test('a real sender: random codes, no change to the sign-in code, and numbers verified with the dummy don\'t count', async () => {
  const messages = [];
  SENDERS.testsms = { problem: () => null, canSend: () => true, send: async (phone, code) => { messages.push({ phone, code }); } };
  const saved = config.otpSender;
  config.otpSender = 'testsms';
  try {
    const u = await mkUser();
    assert.equal((await otpSignIn(app, u.phone, { code: CODE })).status, 401);
    assert.equal(messages.length, 0, 'nothing is sent to a number verified with the dummy');
    assert.equal((await api('GET', '/api/auth/me', await signIn(u))).body.phone_verified, false);
    await markVerified(app.db, u.id, 'testsms');
    await clearCodes(app.db);
    const id = await ask(u.phone);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].phone, u.phone);
    assert.match(messages[0].code, /^\d{6}$/);
    assert.equal((await post('/api/auth/otp/verify', { request_id: id, code: messages[0].code })).status, 200);

    // A failed delivery: the login answer doesn't tell, Settings does.
    SENDERS.testsms.send = async () => { throw new Error('down'); };
    await clearCodes(app.db);
    assert.equal((await post('/api/auth/otp/send', { phone: u.phone })).status, 200);
    const v = await mkUser({ verified: false });
    assert.equal((await post('/api/auth/phone/send-code', {}, await signIn(v))).body.code, 'OTP_SEND_FAILED');
  } finally {
    config.otpSender = saved;
    delete SENDERS.testsms;
  }
});

// ===================================================== off, and startup

test('off, or the dummy in production: 404 everywhere and otp_enabled false', async () => {
  const saved = [config.otpSender, process.env.NODE_ENV];
  const token = await signIn(roles.viewer);
  const cfg = async () => (await (await fetch(`${app.base}/api/auth/config`)).json()).otp_enabled;
  assert.equal(await cfg(), true);
  try {
    for (const off of [() => { config.otpSender = ''; }, () => { config.otpSender = 'dummy'; process.env.NODE_ENV = 'production'; }]) {
      off();
      assert.equal(await cfg(), false);
      for (const p of ['/api/auth/otp/send', '/api/auth/otp/verify', '/api/field-auth/send-otp', '/api/field-auth/verify-otp', '/api/auth/phone/send-code', '/api/auth/phone/verify']) {
        assert.equal((await post(p, { phone: roles.viewer.phone, request_id: 'x', code: CODE }, token)).status, 404, p);
      }
    }
  } finally {
    config.otpSender = saved[0];
    if (saved[1] === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved[1];
  }
});

test('settings that stop the start', () => {
  const back = otp.useDummyOtp(['+919812345678']);
  try {
    assert.equal(otpLib.startupProblem(), null);
    for (const [k, v, re] of [
      ['otpSender', 'sms', /OTP_SENDER must be/], ['otpSender', 'constructor', /OTP_SENDER must be/],
      ['otpDummyCode', '', /OTP_DUMMY_CODE/], ['otpDummyCode', '12345', /OTP_DUMMY_CODE/],
      ['otpDummyNumbers', '', /OTP_DUMMY_NUMBERS/], ['otpDummyNumbers', '+919812345678,abc', /OTP_DUMMY_NUMBERS/],
    ]) {
      const undo = config[k];
      config[k] = v;
      assert.match(otpLib.startupProblem(), re, `${k}=${v}`);
      assert.equal(otpLib.available(), false);
      config[k] = undo;
    }
  } finally {
    back();
  }
});

test('server.js: the dummy refuses to start in production; otherwise the routes are mounted', async () => {
  const CERTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'otp-certs-'));
  const boot = (name, env, opts = {}) => startServer({
    name, nodeArgs: ['--env-file-if-exists=.env'], bootTimeoutMs: 60000, ...opts,
    env: {
      SCHEDULERS_ENABLED: 'false', CERTS_DIR, JWT_SECRET: 'otp-child-secret',
      OTP_SENDER: 'dummy', OTP_DUMMY_CODE: CODE, OTP_DUMMY_NUMBERS: roles.viewer.phone, ...env,
    },
  });
  let s;
  try {
    const r = await boot('otp-prod', { NODE_ENV: 'production' }, { expectExit: true });
    assert.notEqual(r.code, 0);
    assert.match(r.output, /OTP_SENDER=dummy is for testing only and cannot be used in production/);
    assert.ok(!r.output.includes(CODE));

    s = await boot('otp-on', { NODE_ENV: 'test' });
    for (const p of ['/api/auth/otp/send', '/api/field-auth/send-otp']) {
      const sent = await otp.post(s.base, p, { phone: randPhone() });
      assert.equal(sent.status, 200, sent.text);
    }
  } finally {
    if (s) await s.stop();
    fs.rmSync(CERTS_DIR, { recursive: true, force: true });
  }
});

test('no code or full number in the audit log, and no fixed code in the source', async () => {
  await new Promise((ok) => setTimeout(ok, 200)); // background writes
  for (const text of [CODE, ...phones.map((p) => p.slice(1))]) {
    const r = await row('SELECT COUNT(*) AS n FROM activity_log WHERE id > ? AND details LIKE ?', auditFloor, `%${text}%`);
    assert.equal(Number(r.n), 0);
  }
  for (const f of ['routes/field-auth.js', 'routes/auth.js', 'lib/otp.js', 'lib/otp-senders.js', 'config.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /['"]\d{6}['"]/, f);
  }
});

// ===================================================== admin: disconnect Google

test('a platform admin sees and disconnects a connected Google account', async () => {
  const admin = await mkUser({ role: 'platform_admin' });
  const operator = await mkUser({ role: 'platform_operator' });
  const token = await signIn(admin);
  const u = await mkUser();
  await wsRole(ORG.wsId, u.id, 'workspace_viewer');
  await run('UPDATE users SET google_id = ? WHERE id = ?', `g-${randTag()}`, u.id);
  const listed = async (id) => (await api('GET', '/api/auth/users', token)).body.find((x) => x.id === id);
  assert.equal(Number((await listed(u.id)).google_connected), 1);
  assert.equal((await listed(u.id)).phone_verified, true);

  const session = await signIn(u);
  const del = (id, t = token) => api('DELETE', `/api/admin/users/${id}/google`, t);
  assert.equal((await del(u.id, session)).status, 403);
  assert.equal((await del(u.id, await signIn(roles.owner))).status, 403);
  assert.equal((await del(u.id, await signIn(operator))).status, 403);
  assert.equal((await del(admin.id)).status, 400);
  assert.equal((await del('nobody')).status, 404);

  const since = await maxAuditId(app.db);
  assert.deepEqual((await del(u.id)).body, { id: u.id, changed: true });
  assert.equal((await row('SELECT google_id FROM users WHERE id = ?', u.id)).google_id, null);
  const audit = await auditRow(since, 'admin_google_disconnected');
  assert.equal(audit.user_id, admin.id);
  assert.equal(audit.details, `target: ${u.email}, sessions ended`);
  assert.equal((await api('GET', '/api/auth/me', session)).status, 401, 'their sessions ended');
  assert.equal((await post('/api/auth/login', { email: u.email, password: PASSWORD })).status, 200, 'the password still works');
  assert.deepEqual((await del(u.id)).body, { id: u.id, changed: false });

  // Google is the only way in: refused, nothing changes.
  for (const opts of [{ provider: 'google' }, { password: false }]) {
    const only = await mkUser(opts);
    await run('UPDATE users SET google_id = ? WHERE id = ?', `g-${randTag()}`, only.id);
    const r = await del(only.id);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'GOOGLE_ONLY_SIGN_IN');
    assert.ok((await row('SELECT google_id FROM users WHERE id = ?', only.id)).google_id);
  }
});

'use strict';

// Sign-in with email or mobile number + the same password (POST /api/auth/login
// `identifier`), mobile numbers on accounts, the platform admin's
// PUT /api/admin/users/:id/phone, the failed sign-in limiter (lib/login-limiter.js)
// and the field-tech app's server-side screen choice (GET /api/auth/me field_app_mode).
//
// In-process against the real MySQL test database (npm test -> beamos_test): the real
// /api/auth, /api/admin and /api/workspaces routers. Every row is test-owned under a
// per-run prefix and removed in test.after(). `trust proxy` is on so each test can
// sign in from its own X-Forwarded-For address (the limiter counts per address).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bcrypt = require('bcryptjs');

const config = require('../config');
const { ACCOUNT_DEACTIVATED_MESSAGE } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { cleanupUsers } = require('./helpers/disposable');
const { testPhone } = require('./helpers/test-phone');
const loginLimiter = require('../lib/login-limiter');
const { duplicateKeyField, parsePhone } = require('../lib/user-phone');

const P = 'PL-' + crypto.randomBytes(4).toString('hex');
const E = P.toLowerCase();
const id = (s) => `${P}-${s}`;
const email = (s) => `${E}-${s}@phone-login.test`;
const PASSWORD = 'phone-login-pass-1';
const HASH = bcrypt.hashSync(PASSWORD, 4); // cheap for fixtures; the timing test uses cost 10
const ORG = id('org'), WS = id('ws'), DEV = id('dev'), ROLE_VIEW = id('role-view'), ROLE_MANAGE = id('role-manage');
const INVALID = { error: 'Invalid email, mobile number or password' };
const LOCKED = { code: 'LOGIN_LOCKED', error: 'Too many failed sign-in attempts. Try again in 15 minutes.' };
const SSO_REQUIRED = { code: 'SSO_REQUIRED', error: 'Your organization requires Microsoft sign-in.' };

// A random Indian mobile number (+91 + 10 digits starting 9), for the format tests.
const indianNumber = () => '9' + String(crypto.randomInt(0, 1e9)).padStart(9, '0');

let app;
const U = {};          // key -> { id, email, phone, role }
const userIds = [];
const extraUserEmails = []; // accounts created through the routes (cleaned up by email)
const savedOtp = config.fieldOtpEnabled;

// Every full number this file uses, to prove none reaches a log, an audit row or an error.
const allNumbers = new Set();

async function seedUser(key, { role = 'user', phone = testPhone(), provider = 'local', hash = HASH } = {}) {
  const u = { id: id(`u-${key}`), email: email(key), phone, role };
  await app.db.prepare("INSERT INTO users (id, email, phone, name, password_hash, auth_provider, role) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(u.id, u.email, phone, key, hash, provider, role);
  userIds.push(u.id);
  if (phone) allNumbers.add(phone);
  U[key] = u;
  return u;
}
const run = (sql, ...p) => app.db.prepare(sql).run(...p);
const row = (sql, ...p) => app.db.prepare(sql).get(...p);

async function call(method, p, { token, body, ip = '198.51.100.1' } = {}) {
  const headers = { 'x-forwarded-for': ip };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(app.base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const login = (identifier, password = PASSWORD, ip) => call('POST', '/api/auth/login', { body: { identifier, password }, ip });
const tokenOf = async (identifier, ip) => {
  const r = await login(identifier, PASSWORD, ip);
  assert.equal(r.status, 200, `${identifier}: ${r.text}`);
  return r.body.token;
};

// What a session can do: who it is, its roles and its permissions everywhere it reaches.
async function sessionView(token) {
  const me = await call('GET', '/api/auth/me', { token });
  assert.equal(me.status, 200, me.text);
  const b = me.body;
  return {
    id: b.id,
    role: b.role,
    current_workspace_id: b.current_workspace_id,
    current_workspace_role: b.current_workspace_role,
    current_org_role: b.current_org_role,
    current_custom_role: b.current_custom_role,
    is_platform_admin: b.is_platform_admin,
    acting_as: b.acting_as,
    permissions: [...(b.permissions || [])].sort(),
    field_app_mode: b.field_app_mode,
    workspaces: (b.accessible_workspaces || [])
      .map((w) => ({ id: w.id, role: w.workspace_role, can_admin: w.can_admin, access: w.access, permissions: w.permissions || null }))
      .sort((a, c) => a.id.localeCompare(c.id)),
  };
}

let ipSeq = 0;
const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;

// ---- console capture: no full mobile number may be printed ----
const printed = [];
const realConsole = {};
for (const k of ['log', 'warn', 'error', 'info']) {
  realConsole[k] = console[k];
  console[k] = (...args) => { printed.push(args.map(String).join(' ')); realConsole[k](...args); };
}
let auditStart = 0;

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/admin', '/api/workspaces'] });
  app.app.set('trust proxy', true);
  config.fieldOtpEnabled = false;
  auditStart = Number((await row('SELECT COALESCE(MAX(id), 0) AS m FROM activity_log')).m);

  await seedUser('platform', { role: 'platform_admin' });
  await seedUser('operator', { role: 'platform_operator' });
  await seedUser('plain');
  await seedUser('owner');
  await seedUser('orgadmin');
  await seedUser('tech');
  await seedUser('regional');
  await seedUser('wsadmin');
  await seedUser('editor');
  await seedUser('viewer');
  await seedUser('customview');
  await seedUser('custommanage');

  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ORG, `${P} Org`, U.owner.id);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', WS, ORG, `${P} WS`);
  await run('INSERT INTO devices (id, workspace_id, name) VALUES (?, ?, ?)', DEV, WS, 'Phone login device');
  const om = 'INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, ?)';
  await run(om, ORG, U.owner.id, 'org_owner');
  await run(om, ORG, U.orgadmin.id, 'org_admin');
  await run(om, ORG, U.tech.id, 'field_technician');
  await run(om, ORG, U.regional.id, 'regional_viewer');
  const wm = 'INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id) VALUES (?, ?, ?, ?)';
  await run(wm, WS, U.wsadmin.id, 'workspace_admin', null);
  await run(wm, WS, U.editor.id, 'workspace_editor', null);
  await run(wm, WS, U.viewer.id, 'workspace_viewer', null);
  // Ref 7 custom roles: one that can view members, one that can also manage them.
  await run('INSERT INTO custom_roles (id, organization_id, name) VALUES (?, ?, ?), (?, ?, ?)',
    ROLE_VIEW, ORG, `${P} viewers`, ROLE_MANAGE, ORG, `${P} managers`);
  const perm = 'INSERT INTO custom_role_permissions (role_id, permission) VALUES (?, ?)';
  await run(perm, ROLE_VIEW, 'members.view');
  await run(perm, ROLE_MANAGE, 'members.view');
  await run(perm, ROLE_MANAGE, 'members.manage');
  await run(wm, WS, U.customview.id, 'workspace_viewer', ROLE_VIEW);
  await run(wm, WS, U.custommanage.id, 'workspace_viewer', ROLE_MANAGE);
});

test.after(async () => {
  for (const k of Object.keys(realConsole)) console[k] = realConsole[k];
  config.fieldOtpEnabled = savedOtp;
  try {
    await run('DELETE FROM field_visits WHERE workspace_id = ?', WS);
    const extra = extraUserEmails.length
      ? (await app.db.prepare(`SELECT id FROM users WHERE email IN (${extraUserEmails.map(() => '?').join(',')})`).all(...extraUserEmails)).map((r) => r.id)
      : [];
    // The org owner last: deleting them removes the org, its workspace and device.
    await cleanupUsers(app.db, [...extra, ...userIds.filter((u) => u !== U.owner.id), U.owner.id]);
    await run('DELETE FROM organizations WHERE id = ?', ORG);
  } finally {
    await app.stop();
  }
});

test.beforeEach(() => loginLimiter._reset());

// ---------------------------------------------------------------------------
// Same account, same session, either way in
// ---------------------------------------------------------------------------

test('every built-in role and a custom role: email and mobile give the same user, role and permissions', async () => {
  for (const key of ['platform', 'operator', 'plain', 'owner', 'orgadmin', 'tech', 'regional', 'wsadmin', 'editor', 'viewer', 'customview', 'custommanage']) {
    const u = U[key];
    const byEmail = await login(u.email);
    const byMobile = await login(u.phone);
    assert.equal(byEmail.status, 200, `${key} email: ${byEmail.text}`);
    assert.equal(byMobile.status, 200, `${key} mobile: ${byMobile.text}`);
    assert.equal(byEmail.body.user.id, u.id, key);
    assert.equal(byMobile.body.user.id, u.id, key);
    assert.equal(byMobile.body.user.role, byEmail.body.user.role, key);
    assert.equal(byMobile.body.current_workspace_id, byEmail.body.current_workspace_id, key);
    assert.equal(byMobile.body.user.password_hash, undefined, 'no hash in the response');
    assert.deepEqual(await sessionView(byMobile.body.token), await sessionView(byEmail.body.token), key);
  }
  // Sanity: the views differ between roles (the comparison above is not vacuous).
  const viewer = await sessionView(await tokenOf(U.viewer.email));
  const custom = await sessionView(await tokenOf(U.custommanage.email));
  assert.notDeepEqual(viewer.permissions, custom.permissions);
  assert.ok(custom.permissions.includes('members.manage'));
  assert.ok(!viewer.permissions.includes('members.manage'));
});

test('old clients sending "email" keep working', async () => {
  const r = await call('POST', '/api/auth/login', { body: { email: U.editor.email, password: PASSWORD } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.user.id, U.editor.id);
  const upper = await call('POST', '/api/auth/login', { body: { email: U.editor.email.toUpperCase(), password: PASSWORD } });
  assert.equal(upper.status, 200, 'email stays case-insensitive');
  const missing = await call('POST', '/api/auth/login', { body: { password: PASSWORD } });
  assert.equal(missing.status, 400);
});

// ---------------------------------------------------------------------------
// Number formats
// ---------------------------------------------------------------------------

test('number formats: +91, 0-prefix, bare 10 digits, spaces, a non-Indian number, invalid numbers', async () => {
  const n = indianNumber();
  const india = await seedUser('india', { phone: `+91${n}` });
  for (const typed of [`+91${n}`, `+91 ${n.slice(0, 5)} ${n.slice(5)}`, `0${n}`, n, `${n.slice(0, 5)} ${n.slice(5)}`, `91${n}`, `+91-${n.slice(0, 5)}-${n.slice(5)}`, `(0${n.slice(0, 4)}) ${n.slice(4)}`]) {
    const r = await login(typed);
    assert.equal(r.status, 200, `${typed}: ${r.text}`);
    assert.equal(r.body.user.id, india.id, typed);
  }

  const uk = await seedUser('uk', { phone: '+44' + '7700' + String(crypto.randomInt(0, 1e6)).padStart(6, '0') });
  const ukLocal = uk.phone.slice(3);
  assert.equal((await login(`+44 ${ukLocal.slice(0, 4)} ${ukLocal.slice(4)}`)).body.user?.id, uk.id, '+44 with spaces');
  // Without "+44" the server's default country code (91) applies: a different number.
  const noCc = await login(`0${ukLocal}`);
  assert.equal(noCc.status, 401);
  assert.deepEqual(noCc.body, INVALID);

  for (const bad of ['abc', '12345', '98765abc43210', '+0123456789', '+1234567890123456', '++91' + n, '9'.repeat(20)]) {
    const r = await login(bad);
    assert.equal(r.status, 401, bad);
    assert.deepEqual(r.body, INVALID, bad);
  }

  // The same rules when a number is stored: parsePhone (register, admin create, Settings).
  assert.deepEqual(parsePhone(`0${n}`), { phone: `+91${n}` });
  assert.deepEqual(parsePhone(`${n.slice(0, 5)} ${n.slice(5)}`), { phone: `+91${n}` });
  assert.deepEqual(parsePhone('7700 900123', '44'), { phone: '+447700900123' });
  assert.deepEqual(parsePhone('7700 900123', '+44'), { phone: '+447700900123' });
  assert.deepEqual(parsePhone('+1 202 555 0143', '91'), { phone: '+12025550143' }, 'a typed + wins over the selector');
  for (const bad of ['abc', '12345', '98765abc43210', '+0123456789']) assert.ok(parsePhone(bad).error, bad);
  assert.ok(parsePhone('9876543210', 'x1').error, 'a malformed country code');
});

// ---------------------------------------------------------------------------
// Refusals behave the same either way
// ---------------------------------------------------------------------------

test('wrong password, unknown email and unknown mobile: same error, similar time', async () => {
  const timed = await seedUser('timed', { hash: bcrypt.hashSync(PASSWORD, 10) });
  const cases = {
    wrongViaEmail: () => login(timed.email, 'nope-nope-1', freshIp()),
    wrongViaMobile: () => login(timed.phone, 'nope-nope-1', freshIp()),
    unknownEmail: () => login(`nobody-${crypto.randomBytes(3).toString('hex')}@phone-login.test`, PASSWORD, freshIp()),
    unknownMobile: () => login(testPhone(), PASSWORD, freshIp()),
  };
  const ms = {};
  for (const [name, fn] of Object.entries(cases)) {
    const times = [];
    for (let i = 0; i < 5; i++) {
      const t0 = process.hrtime.bigint();
      const r = await fn();
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
      assert.equal(r.status, 401, name);
      assert.deepEqual(r.body, INVALID, name);
    }
    times.sort((a, b) => a - b);
    ms[name] = times[2]; // median
  }
  // Unknown identifiers are compared against a dummy hash of the same cost, so they take
  // about as long as a wrong password (without it they would be several times faster).
  for (const name of ['unknownEmail', 'unknownMobile']) {
    assert.ok(ms[name] > ms.wrongViaEmail * 0.5, `${name} ${ms[name].toFixed(1)}ms vs wrong password ${ms.wrongViaEmail.toFixed(1)}ms`);
  }
});

test('deactivated, SSO-only, TOTP and forced password change behave the same through email and mobile', async () => {
  // Deactivated: refused after the password, same message either way.
  const gone = await seedUser('deact');
  await run('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?', gone.id);
  for (const ident of [gone.email, gone.phone]) {
    const r = await login(ident);
    assert.equal(r.status, 403, ident);
    assert.deepEqual(r.body, { error: ACCOUNT_DEACTIVATED_MESSAGE });
    const wrong = await login(ident, 'wrong-pass-1');
    assert.deepEqual([wrong.status, wrong.body], [401, INVALID], 'a wrong password still says nothing more');
  }

  // SSO-only organization: refused, same body either way.
  const ssoOrg = id('sso-org');
  const ssoUser = await seedUser('ssomember');
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status, sso_only) VALUES (?, ?, ?, 'enterprise', 'active', 1)", ssoOrg, `${P} SSO`, U.owner.id);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_admin')", ssoOrg, ssoUser.id);
  try {
    for (const ident of [ssoUser.email, ssoUser.phone]) {
      const r = await login(ident);
      assert.equal(r.status, 403, ident);
      assert.deepEqual(r.body, SSO_REQUIRED);
    }
  } finally {
    await run('DELETE FROM organization_members WHERE organization_id = ?', ssoOrg);
    await run('DELETE FROM organizations WHERE id = ?', ssoOrg);
  }

  // TOTP: no session either way, an mfa_token for the same user.
  const mfa = await seedUser('totp');
  await run('UPDATE users SET totp_enabled = 1 WHERE id = ?', mfa.id);
  const decode = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
  for (const ident of [mfa.email, mfa.phone]) {
    const r = await login(ident);
    assert.equal(r.status, 200, ident);
    assert.equal(r.body.mfa_required, true);
    assert.equal(r.body.token, undefined, 'no session before the code');
    assert.equal(decode(r.body.mfa_token).id, mfa.id);
    assert.equal(decode(r.body.mfa_token).mfa_pending, true);
  }

  // Forced password change: a session that opens only the profile routes, either way.
  const forced = await seedUser('forced');
  await run('UPDATE users SET must_change_password = 1 WHERE id = ?', forced.id);
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')", WS, forced.id);
  for (const ident of [forced.email, forced.phone]) {
    const token = await tokenOf(ident);
    const me = await call('GET', '/api/auth/me', { token });
    assert.equal(me.status, 200);
    assert.equal(me.body.must_change_password, 1);
    const blocked = await call('GET', `/api/workspaces/${WS}/members`, { token });
    assert.deepEqual([blocked.status, blocked.body], [403, { error: 'password_change_required' }], ident);
  }

  // An account linked to Google or Microsoft can't use a password, whatever is stored.
  for (const provider of ['google', 'microsoft']) {
    const sso = await seedUser(`linked-${provider}`, { provider });
    for (const ident of [sso.email, sso.phone]) {
      const r = await login(ident);
      assert.deepEqual([r.status, r.body], [401, INVALID], `${provider} ${ident}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Failed sign-in limiter
// ---------------------------------------------------------------------------

test('limiter: email and mobile share one count per account and address', async () => {
  const u = await seedUser('limited');
  const ip = freshIp();
  for (let i = 0; i < 3; i++) assert.equal((await login(u.email, 'wrong-pass-1', ip)).status, 401);
  for (let i = 0; i < 2; i++) assert.equal((await login(u.phone, 'wrong-pass-1', ip)).status, 401);
  // Five failures across both identifiers: the account is refused from this address,
  // even with the right password, by email and by mobile.
  for (const ident of [u.email, u.phone]) {
    const r = await login(ident, PASSWORD, ip);
    assert.deepEqual([r.status, r.body], [429, LOCKED], ident);
  }
  // Another address is not affected.
  assert.equal((await login(u.phone, PASSWORD, freshIp())).status, 200);
});

test('limiter: known and unknown identifiers get the same responses, so it reveals no accounts', async () => {
  const u = await seedUser('probe');
  const sequences = {};
  for (const [name, ident] of [['known email', u.email], ['known mobile', u.phone],
    ['unknown email', `ghost-${crypto.randomBytes(3).toString('hex')}@phone-login.test`], ['unknown mobile', testPhone()]]) {
    loginLimiter._reset();
    const ip = freshIp();
    const seen = [];
    for (let i = 0; i < 7; i++) {
      const r = await login(ident, 'wrong-pass-1', ip);
      seen.push([r.status, r.body]);
    }
    sequences[name] = seen;
  }
  const expected = [...Array(5).fill([401, INVALID]), [429, LOCKED], [429, LOCKED]];
  for (const [name, seq] of Object.entries(sequences)) assert.deepEqual(seq, expected, name);
});

test('limiter: a successful sign-in clears that account and address', async () => {
  const u = await seedUser('cleared');
  const ip = freshIp();
  for (let i = 0; i < 4; i++) await login(u.email, 'wrong-pass-1', ip);
  assert.equal((await login(u.phone, PASSWORD, ip)).status, 200);
  // Counting starts again: four more failures still leave the right password working.
  for (let i = 0; i < 4; i++) assert.equal((await login(u.phone, 'wrong-pass-1', ip)).status, 401);
  assert.equal((await login(u.email, PASSWORD, ip)).status, 200);
});

test('limiter: 20 failures across addresses lock the account everywhere; one address can add only 5', async () => {
  const u = await seedUser('wide');
  // One address alone: after 5 failures it is refused, and refused attempts don't count.
  const one = freshIp();
  for (let i = 0; i < 10; i++) await login(u.email, 'wrong-pass-1', one);
  assert.equal((await login(u.email, PASSWORD, freshIp())).status, 200, '5 counted failures do not lock other addresses');
  // Four addresses x 5 failures = 20: locked from every address, by email and mobile.
  loginLimiter._reset();
  for (let a = 0; a < 4; a++) {
    const ip = freshIp();
    for (let i = 0; i < 5; i++) await login(a % 2 ? u.phone : u.email, 'wrong-pass-1', ip);
  }
  for (const ident of [u.email, u.phone]) {
    const r = await login(ident, PASSWORD, freshIp());
    assert.deepEqual([r.status, r.body], [429, LOCKED], ident);
  }
});

test('limiter unit: sliding 15-minute window, per account and address', () => {
  loginLimiter._reset();
  const t0 = 1_000_000;
  const k = loginLimiter.accountKey({ id: 'u1' }, { kind: 'email', value: 'a@b.c' });
  assert.equal(k, 'u:u1');
  assert.equal(loginLimiter.accountKey(null, { kind: 'phone', value: '+919876543210' }), 'p:+919876543210');
  assert.equal(loginLimiter.accountKey(null, { kind: 'email', value: 'A@B.C' }), 'e:a@b.c');
  for (let i = 0; i < 5; i++) loginLimiter.recordFailure(k, 'ip1', t0 + i);
  assert.equal(loginLimiter.isLocked(k, 'ip1', t0 + 10), true);
  assert.equal(loginLimiter.isLocked(k, 'ip2', t0 + 10), false);
  assert.equal(loginLimiter.isLocked(k, 'ip1', t0 + loginLimiter.WINDOW_MS + 5), false, 'expires after the window');
  loginLimiter.recordSuccess(k, 'ip1', t0 + 20);
  assert.equal(loginLimiter.isLocked(k, 'ip1', t0 + 21), false);
});

// ---------------------------------------------------------------------------
// Creating accounts: mobile required, duplicates
// ---------------------------------------------------------------------------

const adminCreate = (token, over = {}) => {
  const body = { email: email(`new-${crypto.randomBytes(3).toString('hex')}`), name: 'New', password: 'TempPass123', workspaceId: WS, role: 'workspace_viewer', ...over };
  extraUserEmails.push(body.email);
  return call('POST', '/api/admin/users', { token, body });
};

test('POST /api/admin/users: mobile required and normalised; duplicate mobile or email is a clear 409', async () => {
  const token = await tokenOf(U.platform.email);
  const missing = await adminCreate(token);
  assert.deepEqual([missing.status, missing.body], [400, { error: 'Mobile number required' }]);
  const invalid = await adminCreate(token, { phone: '12ab' });
  assert.deepEqual([invalid.status, invalid.body], [400, { error: 'Enter a valid mobile number' }]);

  const local = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const created = await adminCreate(token, { phone: `7700 ${local}`, phoneCountryCode: '44' });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.phone, `+447700${local}`);
  allNumbers.add(created.body.phone);
  // The new account signs in with either identifier.
  assert.equal((await login(`+447700${local}`, 'TempPass123')).body.user?.id, created.body.id);

  const dupPhone = await adminCreate(token, { phone: `+44 7700 ${local}` });
  assert.deepEqual([dupPhone.status, dupPhone.body], [409, { error: 'That mobile number is already used by another account', code: 'PHONE_IN_USE' }]);
  const dupEmail = await call('POST', '/api/admin/users', { token, body: { email: created.body.email, phone: testPhone(), password: 'TempPass123', workspaceId: WS, role: 'workspace_viewer' } });
  assert.deepEqual([dupEmail.status, dupEmail.body], [409, { error: 'A user with that email already exists', code: 'EMAIL_IN_USE' }]);
});

test('duplicate mobile: two requests at once - one account, one 409 naming the mobile number', async () => {
  const token = await tokenOf(U.platform.email);
  const phone = testPhone();
  allNumbers.add(phone);
  const results = await Promise.all([adminCreate(token, { phone }), adminCreate(token, { phone })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], JSON.stringify(results.map((r) => r.body)));
  assert.equal(results.find((r) => r.status === 409).body.code, 'PHONE_IN_USE');
  assert.equal(Number((await row('SELECT COUNT(*) AS n FROM users WHERE phone = ?', phone)).n), 1);

  // Registration too: same mobile, different emails, at once.
  const phone2 = testPhone();
  allNumbers.add(phone2);
  const reg = () => {
    const e = email(`reg-${crypto.randomBytes(3).toString('hex')}`);
    extraUserEmails.push(e);
    return call('POST', '/api/auth/register', { body: { email: e, password: PASSWORD, phone: phone2, createOrg: false } });
  };
  const regs = await Promise.all([reg(), reg(), reg()]);
  assert.deepEqual(regs.map((r) => r.status).sort(), [201, 409, 409], JSON.stringify(regs.map((r) => r.body)));
  for (const r of regs.filter((x) => x.status === 409)) assert.equal(r.body.code, 'PHONE_IN_USE');
});

test('registration requires a mobile number; the country code selector applies to a number without +', async () => {
  const e = email(`reg-${crypto.randomBytes(3).toString('hex')}`);
  extraUserEmails.push(e);
  const none = await call('POST', '/api/auth/register', { body: { email: e, password: PASSWORD, createOrg: false } });
  assert.deepEqual([none.status, none.body], [400, { error: 'Mobile number required' }]);
  const local = String(crypto.randomInt(0, 1e7)).padStart(7, '0');
  const ok = await call('POST', '/api/auth/register', { body: { email: e, password: PASSWORD, phone: `202${local}`, phone_country_code: '1', createOrg: false } });
  assert.equal(ok.status, 201, ok.text);
  const stored = await row('SELECT phone FROM users WHERE email = ?', e);
  assert.equal(stored.phone, `+1202${local}`);
  allNumbers.add(stored.phone);
  assert.equal((await login(`+1 202 ${local}`)).body.user?.id, ok.body.user.id);
});

test('duplicate-key errors name the right column (the old handler always blamed the email)', () => {
  assert.equal(duplicateKeyField({ message: "Duplicate entry '+919876543210' for key 'users.phone'" }), 'phone');
  assert.equal(duplicateKeyField({ message: "Duplicate entry '+919876543210' for key 'uniq_users_phone'" }), 'phone');
  assert.equal(duplicateKeyField({ message: "Duplicate entry 'a@b.c' for key 'users.email'" }), 'email');
  // A value that contains "phone" must not mislead it: only the key name counts.
  assert.equal(duplicateKeyField({ message: "Duplicate entry 'phone@x.com' for key 'users.email'" }), 'email');
  assert.equal(duplicateKeyField({ message: 'UNIQUE constraint failed: users.phone' }), 'phone');
  assert.equal(duplicateKeyField({ message: "Duplicate entry 'x' for key 'other.key'" }), null);
});

test('scripts/create-platform-admin.js requires a mobile number and never prints it', () => {
  const script = path.join(__dirname, '..', '..', 'scripts', 'create-platform-admin.js');
  const e = email(`boot-${crypto.randomBytes(3).toString('hex')}`);
  extraUserEmails.push(e);
  const runScript = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: process.env, timeout: 60000 });

  const noPhone = runScript(e, 'Boot', 'BootPass123');
  assert.equal(noPhone.status, 1, noPhone.stderr);
  assert.match(noPhone.stderr, /Usage/);

  const n = indianNumber();
  allNumbers.add(`+91${n}`);
  const ok = runScript(e, 'Boot', 'BootPass123', `0${n}`);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  for (const out of [ok.stdout, ok.stderr]) {
    assert.ok(!out.includes(n), 'the number is never printed');
    assert.ok(!out.includes('BootPass123'), 'the password is never printed');
  }
  return row('SELECT role, phone FROM users WHERE email = ?', e).then(async (r) => {
    assert.deepEqual(r, { role: 'platform_admin', phone: `+91${n}` });
    const e2 = email(`boot-${crypto.randomBytes(3).toString('hex')}`);
    extraUserEmails.push(e2);
    const dup = runScript(e2, 'Boot2', 'BootPass123', `+91 ${n}`);
    assert.equal(dup.status, 1);
    assert.match(dup.stderr, /mobile number is already used/);
    assert.ok(!(dup.stdout + dup.stderr).includes(n));
  });
});

// ---------------------------------------------------------------------------
// Existing users, Settings
// ---------------------------------------------------------------------------

test('an existing user without a number signs in with email as before; the profile shows none', async () => {
  const old = await seedUser('nonumber', { phone: null });
  const token = await tokenOf(old.email);
  const me = await call('GET', '/api/auth/me', { token });
  assert.equal(me.body.phone, null);
  const saved = await call('PUT', '/api/auth/me', { token, body: { name: 'Still works' } });
  assert.equal(saved.status, 200, 'saving the profile needs no number');
});

test('Settings: adding, changing and removing a number (current password, no removal for password accounts)', async () => {
  const u = await seedUser('settings', { phone: null });
  const token = await tokenOf(u.email);
  const first = testPhone(), second = testPhone();
  allNumbers.add(first); allNumbers.add(second);

  const noPw = await call('PUT', '/api/auth/me', { token, body: { phone: first } });
  assert.deepEqual([noPw.status, noPw.body.code], [403, 'CURRENT_PASSWORD_REQUIRED']);
  const badPw = await call('PUT', '/api/auth/me', { token, body: { phone: first, current_password: 'wrong-pass-1' } });
  assert.deepEqual([badPw.status, badPw.body.code], [403, 'CURRENT_PASSWORD_REQUIRED']);
  assert.equal((await row('SELECT phone FROM users WHERE id = ?', u.id)).phone, null, 'nothing saved');

  const add = await call('PUT', '/api/auth/me', { token, body: { phone: first, current_password: PASSWORD } });
  assert.equal(add.status, 200, add.text);
  assert.equal(add.body.phone, first);
  assert.equal((await login(first)).body.user?.id, u.id, 'the new number signs in');

  const same = await call('PUT', '/api/auth/me', { token, body: { phone: first, name: 'Same number' } });
  assert.equal(same.status, 200, 'resending the same number needs no password');

  const change = await call('PUT', '/api/auth/me', { token, body: { phone: second, current_password: PASSWORD } });
  assert.equal(change.body.phone, second);
  assert.equal((await login(first)).status, 401, 'the old number no longer signs in');

  const remove = await call('PUT', '/api/auth/me', { token, body: { phone: '', current_password: PASSWORD } });
  assert.deepEqual([remove.status, remove.body.code], [400, 'PHONE_REMOVAL_NOT_ALLOWED']);

  const taken = await call('PUT', '/api/auth/me', { token, body: { phone: U.editor.phone, current_password: PASSWORD } });
  assert.deepEqual([taken.status, taken.body], [409, { error: 'That mobile number is already used by another account', code: 'PHONE_IN_USE' }]);

  const audit = await app.db.prepare("SELECT details FROM activity_log WHERE action = 'phone_changed' AND user_id = ? ORDER BY id").all(u.id);
  assert.equal(audit.length, 2);
  assert.equal(audit[0].details, `phone: none -> ***${first.slice(-3)}`);
  assert.equal(audit[1].details, `phone: ***${first.slice(-3)} -> ***${second.slice(-3)}`);
});

test('Settings: an SSO account sets and removes its number without a password', async () => {
  const sso = await seedUser('ssosettings', { provider: 'microsoft', phone: null, hash: null });
  const { generateToken } = require('../middleware/auth');
  const token = generateToken({ id: sso.id, email: sso.email, role: 'user' }, null, { authMethod: 'microsoft' });
  const n = testPhone();
  allNumbers.add(n);
  assert.equal((await call('PUT', '/api/auth/me', { token, body: { phone: n } })).body.phone, n);
  assert.equal((await call('PUT', '/api/auth/me', { token, body: { phone: null } })).body.phone, null);
});

// ---------------------------------------------------------------------------
// Platform admin edits another user's number
// ---------------------------------------------------------------------------

test('PUT /api/admin/users/:id/phone: platform_admin sets, corrects and clears; email sign-in survives', async () => {
  const target = await seedUser('adminedit', { phone: null });
  const token = await tokenOf(U.platform.email);
  const put = (body, t = token, uid = target.id) => call('PUT', `/api/admin/users/${uid}/phone`, { token: t, body });
  const n1 = indianNumber(), n2 = testPhone();
  allNumbers.add(`+91${n1}`); allNumbers.add(n2);

  const set = await put({ phone: `0${n1}` });
  assert.deepEqual([set.status, set.body], [200, { id: target.id, phone: `+91${n1}`, changed: true }]);
  assert.equal((await login(n1)).body.user?.id, target.id);
  const corrected = await put({ phone: n2 });
  assert.equal(corrected.body.phone, n2);
  const cleared = await put({ phone: '' });
  assert.deepEqual(cleared.body, { id: target.id, phone: null, changed: true });
  assert.equal((await login(target.email)).status, 200, 'clearing never blocks email sign-in');
  assert.equal((await login(n2)).status, 401);

  const audit = await app.db.prepare("SELECT user_id, details FROM activity_log WHERE action = 'admin_phone_changed' AND details LIKE ? ORDER BY id").all(`target: ${target.email},%`);
  assert.deepEqual(audit.map((a) => a.details), [
    `target: ${target.email}, phone: none -> ***${n1.slice(-3)}`,
    `target: ${target.email}, phone: ***${n1.slice(-3)} -> ***${n2.slice(-3)}`,
    `target: ${target.email}, phone: ***${n2.slice(-3)} -> none`,
  ]);
  assert.ok(audit.every((a) => a.user_id === U.platform.id));

  assert.equal((await put({ phone: U.editor.phone })).status, 409);
  assert.equal((await put({ phone: 'abc' })).status, 400);
  assert.equal((await put({ phone: testPhone() }, token, id('no-such-user'))).status, 404);
  assert.equal((await put({ phone: testPhone() }, token, U.platform.id)).status, 400, 'own number: Settings, with the password');
});

test('PUT /api/admin/users/:id/phone: refused to platform_operator, org and workspace admins and everyone else', async () => {
  const target = U.viewer;
  for (const key of ['operator', 'owner', 'orgadmin', 'wsadmin', 'custommanage', 'editor', 'plain']) {
    const token = await tokenOf(U[key].email);
    const r = await call('PUT', `/api/admin/users/${target.id}/phone`, { token, body: { phone: testPhone() } });
    assert.equal(r.status, 403, `${key}: ${r.text}`);
  }
  assert.equal((await row('SELECT phone FROM users WHERE id = ?', target.id)).phone, target.phone, 'unchanged');
});

test('numbers are shown only to people with members.manage', async () => {
  const members = async (key) => (await call('GET', `/api/workspaces/${WS}/members`, { token: await tokenOf(U[key].email) })).body;
  for (const key of ['wsadmin', 'owner', 'custommanage', 'platform']) {
    const list = await members(key);
    assert.equal(list.find((m) => m.user_id === U.viewer.id).phone, U.viewer.phone, key);
  }
  for (const key of ['viewer', 'editor', 'customview']) {
    const list = await members(key);
    assert.ok(Array.isArray(list), key);
    assert.ok(list.every((m) => !('phone' in m)), `${key} sees no numbers`);
  }
  const all = await call('GET', '/api/auth/users', { token: await tokenOf(U.platform.email) });
  assert.equal(all.body.find((u) => u.id === U.viewer.id).phone, U.viewer.phone, 'platform admin list');
});

// ---------------------------------------------------------------------------
// Field technicians: password sign-in, server-chosen screens, OTP off
// ---------------------------------------------------------------------------

test('technician signs in with email or mobile (OTP disabled), gets the technician screens and logs a visit', async () => {
  assert.equal((await call('GET', '/api/auth/config')).body.field_otp_enabled, false);
  for (const ident of [U.tech.email, U.tech.phone]) {
    const token = await tokenOf(ident);
    const me = await call('GET', '/api/auth/me', { token });
    assert.equal(me.body.field_app_mode, 'technician', ident);
    const visit = await call('POST', `/api/workspaces/${WS}/field-visits`, { token, body: { device_id: DEV, visit_type: 'inspection' } });
    assert.equal(visit.status, 201, `${ident}: ${visit.text}`);
    assert.equal(visit.body.technician_user_id, U.tech.id);
  }
  // Management roles get the report screens, whichever form they use.
  for (const key of ['orgadmin', 'owner', 'wsadmin', 'viewer', 'platform']) {
    for (const ident of [U[key].email, U[key].phone]) {
      const me = await call('GET', '/api/auth/me', { token: await tokenOf(ident) });
      assert.equal(me.body.field_app_mode, 'management', `${key} ${ident}`);
    }
  }
});

test('technician in an SSO-only organization: password sign-in refused either way (rules unchanged)', async () => {
  const org = id('sso-tech-org');
  const t = await seedUser('ssotech');
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status, sso_only) VALUES (?, ?, ?, 'enterprise', 'active', 1)", org, `${P} SSO tech`, U.owner.id);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'field_technician')", org, t.id);
  try {
    for (const ident of [t.email, t.phone]) assert.deepEqual((await login(ident)).body, SSO_REQUIRED, ident);
  } finally {
    await run('DELETE FROM organization_members WHERE organization_id = ?', org);
    await run('DELETE FROM organizations WHERE id = ?', org);
  }
});

// ---------------------------------------------------------------------------
// No number in any log, audit row or error
// ---------------------------------------------------------------------------

test('no full mobile number in server output, audit rows or error bodies', async () => {
  // A few more failures by mobile, so the audit log has mobile sign-in rows to check.
  await login(U.editor.phone, 'wrong-pass-1', freshIp());
  await login(testPhone(), 'wrong-pass-1', freshIp());
  const ok = await login(U.editor.phone);
  assert.equal(ok.status, 200);

  const rows = await app.db.prepare('SELECT action, details FROM activity_log WHERE id > ?').all(auditStart);
  const failedByMobile = rows.filter((r) => r.action === 'auth:login_failed' && /\(mobile\)/.test(r.details || ''));
  assert.ok(failedByMobile.length > 0, 'mobile sign-in failures are audited (masked)');
  assert.ok(rows.some((r) => r.action === 'auth:login_success' && /signed in with mobile number/.test(r.details || '')));

  const digits = [...allNumbers].map((n) => n.replace(/\D/g, ''));
  const leaks = (text) => digits.filter((d) => text.replace(/\D/g, '').includes(d) && d.length >= 10);
  for (const r of rows) {
    // An email may contain digits of its own; check the text with emails removed.
    const text = String(r.details || '').replace(/\S+@\S+/g, '');
    assert.deepEqual(leaks(text), [], `${r.action}: ${r.details}`);
  }
  assert.deepEqual(leaks(printed.join('\n')), [], 'console output');

  for (const r of [await login(U.editor.phone, 'wrong'), await adminCreate(await tokenOf(U.platform.email), { phone: U.editor.phone })]) {
    assert.ok(!r.text.includes(U.editor.phone) && !r.text.includes(U.editor.phone.slice(1)), r.text);
  }
});

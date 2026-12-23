'use strict';

// Two-factor sign-in: the code step after the password (POST /api/auth/totp/verify),
// for sign-in by email and by mobile number; turning two-factor on and off from
// Settings (the /api/auth/totp/* routes); every existing sign-in check with a
// two-factor account; and a wrong current password on Change Password (PUT
// /api/auth/me), which must not end the session. Also: the platform admin's
// two-factor reset (DELETE /api/admin/users/:id/two-factor) and its server script
// (scripts/reset-two-factor.js), which end the user's sessions; the wrong-code lockout
// shared by verify, disable and regenerate; and each code accepted once under
// concurrency (two requests at the same moment with the same code).
//
// In-process against the real MySQL test database (npm test -> beamos_test): the real
// /api/auth router. Every row is test-owned under a per-run prefix and removed in
// test.after(). TOTP codes come from otplib with the account's own secret; a code for
// the NEXT 30-second step is used where a code must not collide with one already used.

// Must load before services/activity.js (it wraps the audit write it exports).
const failAudit = require('./helpers/fail-audit-in-tx');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { authenticator } = require('otplib');

const config = require('../config');
const totp = require('../lib/totp');
const totpLockout = require('../lib/totp-lockout');
const loginLimiter = require('../lib/login-limiter');
const { ACCOUNT_DEACTIVATED_MESSAGE } = require('../middleware/auth');
const { hashToken } = require('../middleware/apiToken');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { cleanupUsers } = require('./helpers/disposable');
const { testPhone } = require('./helpers/test-phone');
const { waitForAuditRows, maxAuditId } = require('./helpers/wait-for-audit');

const P = 'TF-' + crypto.randomBytes(4).toString('hex');
const E = P.toLowerCase();
const id = (s) => `${P}-${s}`;
const email = (s) => `${E}-${s}@two-factor.test`;
const PASSWORD = 'two-factor-pass-1';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const INVALID = { error: 'Invalid email, mobile number or password' };
const SSO_REQUIRED = { code: 'SSO_REQUIRED', error: 'Your organization requires Microsoft sign-in.' };
const INVALID_CODE = { error: 'Invalid code' };

let app;
const userIds = [];
const orgIds = [];
let owner;

const run = (sql, ...p) => app.db.prepare(sql).run(...p);
const row = (sql, ...p) => app.db.prepare(sql).get(...p);

let ipSeq = 0;
const freshIp = () => `203.0.113.${(ipSeq++ % 250) + 1}`;

async function call(method, p, { token, body, ip = freshIp() } = {}) {
  const headers = { 'x-forwarded-for': ip };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(app.base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const login = (identifier, password = PASSWORD) => call('POST', '/api/auth/login', { body: { identifier, password } });
const verify = (mfa_token, code) => call('POST', '/api/auth/totp/verify', { body: { mfa_token, code } });

// A code from the account's authenticator app, `steps` 30-second steps from now.
const codeAt = (secret, steps = 0) => authenticator.clone({ epoch: Date.now() + steps * 30000 }).generate(secret);
// A 6-digit code that is not valid for this secret at any nearby step.
function wrongCode(secret) {
  const valid = new Set([-2, -1, 0, 1, 2].map((s) => codeAt(secret, s)));
  for (;;) {
    const c = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    if (!valid.has(c)) return c;
  }
}

let seq = 0;
// A password account. twoFactor: two-factor on, with a known secret and recovery codes.
async function seedUser(key, { role = 'user', provider = 'local', twoFactor = true, mustChange = 0 } = {}) {
  const u = { id: id(`u-${key}-${seq++}`), email: email(`${key}-${seq}`), phone: testPhone(), role };
  await run(
    'INSERT INTO users (id, email, phone, name, password_hash, auth_provider, role, must_change_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    u.id, u.email, u.phone, key, HASH, provider, role, mustChange,
  );
  userIds.push(u.id);
  if (twoFactor) {
    u.secret = totp.generateSecret();
    await run('UPDATE users SET totp_secret_enc = ?, totp_enabled = 1, totp_last_step = 0 WHERE id = ?', totp.encryptSecret(u.secret), u.id);
    const { plain, hashes } = totp.generateRecoveryCodes(10);
    for (const h of hashes) {
      await run('INSERT INTO totp_recovery_codes (id, user_id, code_hash) VALUES (?, ?, ?)', crypto.randomUUID(), u.id, h);
    }
    u.recovery = plain;
  }
  return u;
}

// Password step: must ask for the code and give no session yet.
async function passwordStep(identifier) {
  const r = await login(identifier);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.mfa_required, true, r.text);
  assert.ok(r.body.mfa_token, 'an mfa_token');
  assert.equal(r.body.token, undefined, 'no session before the code');
  return r.body.mfa_token;
}

async function ssoOnlyOrgWith(userId) {
  const org = id(`org-${seq++}`);
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status, sso_only) VALUES (?, ?, ?, 'enterprise', 'active', 1)", org, `${P} ${org}`, owner.id);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_admin')", org, userId);
  orgIds.push(org);
  return org;
}

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/admin'] });
  app.app.set('trust proxy', true);
  owner = await seedUser('owner', { twoFactor: false });
});

test.after(async () => {
  try {
    for (const org of orgIds) {
      await run('DELETE FROM organization_members WHERE organization_id = ?', org);
      await run('DELETE FROM organizations WHERE id = ?', org);
    }
    await cleanupUsers(app.db, [...userIds.filter((u) => u !== owner.id), owner.id]);
  } finally {
    await app.stop();
  }
});

test.beforeEach(() => loginLimiter._reset());

// ---------------------------------------------------------------------------
// The code step, by email and by mobile number
// ---------------------------------------------------------------------------

test('an authenticator code completes sign-in by email and by mobile, as the same user', async () => {
  const u = await seedUser('both');
  const sessions = {};
  let step = 0;
  for (const [how, ident] of [['email', u.email], ['mobile', u.phone]]) {
    const mfa = await passwordStep(ident);
    // A fresh step each time: the code from the first sign-in can't be used again.
    const r = await verify(mfa, codeAt(u.secret, step++));
    assert.equal(r.status, 200, `${how}: ${r.text}`);
    assert.ok(r.body.token, `${how}: a session`);
    assert.equal(r.body.user.id, u.id);
    assert.equal(r.body.via_recovery, false);
    assert.equal(r.body.recovery_codes_remaining, 10);
    for (const k of ['password_hash', 'totp_secret_enc', 'totp_last_step']) assert.ok(!(k in r.body.user), `${k} not in the response`);
    const me = await call('GET', '/api/auth/me', { token: r.body.token });
    assert.equal(me.status, 200);
    sessions[how] = { id: me.body.id, role: me.body.role };
  }
  assert.deepEqual(sessions.email, sessions.mobile);
});

test('an old client sending "email" also gets the code step', async () => {
  const u = await seedUser('legacy');
  const r = await call('POST', '/api/auth/login', { body: { email: u.email, password: PASSWORD } });
  assert.equal(r.status, 200);
  assert.equal(r.body.mfa_required, true);
  const v = await verify(r.body.mfa_token, codeAt(u.secret));
  assert.equal(v.status, 200, v.text);
  assert.equal(v.body.user.id, u.id);
});

test('a mobile sign-in through the code step is audited as a mobile sign-in, with no number', async () => {
  const u = await seedUser('audit');
  const since = await maxAuditId(app.db);
  const v = await verify(await passwordStep(u.phone), codeAt(u.secret));
  assert.equal(v.status, 200, v.text);
  await waitForAuditRows(app.db, { sinceId: since, userId: u.id, actions: ['auth:login_success'] });
  const rows = await app.db.prepare("SELECT details FROM activity_log WHERE id > ? AND user_id = ? AND action = 'auth:login_success'").all(since, u.id);
  assert.ok(rows.some((r) => r.details === `${u.email} (signed in with mobile number)`), JSON.stringify(rows));
  const digits = u.phone.replace(/\D/g, '');
  for (const r of rows) assert.ok(!String(r.details).replace(/\D/g, '').includes(digits.slice(-7)), 'no number in the audit row');
});

test('the mfa_token is not a session: it opens no protected route', async () => {
  const u = await seedUser('notsession');
  const mfa = await passwordStep(u.email);
  assert.equal((await call('GET', '/api/auth/me', { token: mfa })).status, 401);
  assert.equal((await call('GET', '/api/auth/totp/status', { token: mfa })).status, 401);
});

// ---------------------------------------------------------------------------
// Wrong, reused and expired codes
// ---------------------------------------------------------------------------

test('a wrong code is refused, uses nothing up, and the right code then works', async () => {
  const u = await seedUser('wrong');
  const mfa = await passwordStep(u.email);
  for (const bad of [wrongCode(u.secret), '000000x', '12345', 'not-a-code']) {
    const r = await verify(mfa, bad);
    assert.deepEqual([r.status, r.body], [401, INVALID_CODE], bad);
  }
  totpLockout.reset(u.id); // four failures so far; the lockout has its own test
  const ok = await verify(mfa, codeAt(u.secret));
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.recovery_codes_remaining, 10, 'a wrong code used no recovery code');
});

test('a code that was already used is refused (also on a new sign-in), the next one works', async () => {
  const u = await seedUser('reuse');
  const code = codeAt(u.secret);
  assert.equal((await verify(await passwordStep(u.email), code)).status, 200);
  const again = await verify(await passwordStep(u.phone), code);
  assert.deepEqual([again.status, again.body], [401, INVALID_CODE]);
  const next = await verify(await passwordStep(u.phone), codeAt(u.secret, 1));
  assert.equal(next.status, 200, next.text);
});

test('an expired or forged mfa_token is refused before any code is checked', async () => {
  const u = await seedUser('expired');
  const now = Math.floor(Date.now() / 1000);
  const expired = jwt.sign({ id: u.id, mfa_pending: true, iat: now - 400, exp: now - 100 }, config.jwtSecret, { algorithm: 'HS256' });
  let r = await verify(expired, codeAt(u.secret));
  assert.deepEqual([r.status, r.body], [401, { error: 'mfa session expired' }]);
  const forged = jwt.sign({ id: u.id, mfa_pending: true }, 'not-the-server-secret', { algorithm: 'HS256', expiresIn: '5m' });
  r = await verify(forged, codeAt(u.secret));
  assert.deepEqual([r.status, r.body], [401, { error: 'mfa session expired' }]);
  // A full session token is not an mfa_token.
  const plain = await seedUser('plainsession', { twoFactor: false });
  const s = await login(plain.email);
  r = await verify(s.body.token, '123456');
  assert.deepEqual([r.status, r.body], [401, { error: 'invalid mfa token' }]);
  // Nothing was used up: the same code still works with a valid token.
  r = await verify(await passwordStep(u.email), codeAt(u.secret));
  assert.equal(r.status, 200, r.text);
  // Missing pieces.
  assert.equal((await call('POST', '/api/auth/totp/verify', { body: { code: '123456' } })).status, 400);
  assert.equal((await call('POST', '/api/auth/totp/verify', { body: { mfa_token: 'x' } })).status, 400);
});

test('the mfa_token lasts 5 minutes', async () => {
  const u = await seedUser('ttl');
  const decoded = jwt.decode(await passwordStep(u.email));
  assert.equal(decoded.exp - decoded.iat, 300);
  assert.equal(decoded.mfa_pending, true);
});

test('two-factor turned off between the steps: the mfa_token no longer works', async () => {
  const u = await seedUser('offbetween');
  const mfa = await passwordStep(u.email);
  await run('UPDATE users SET totp_enabled = 0 WHERE id = ?', u.id);
  const r = await verify(mfa, codeAt(u.secret));
  assert.deepEqual([r.status, r.body], [401, { error: 'invalid mfa token' }]);
});

// ---------------------------------------------------------------------------
// Lockout
// ---------------------------------------------------------------------------

test('5 wrong codes lock the account for 15 minutes, across new sign-ins and recovery codes', async () => {
  const u = await seedUser('lock');
  const other = await seedUser('lockother');
  try {
    let mfa = await passwordStep(u.email);
    for (let i = 0; i < totpLockout.MAX_FAILS; i++) {
      const r = await verify(mfa, wrongCode(u.secret));
      assert.deepEqual([r.status, r.body], [401, INVALID_CODE], `attempt ${i + 1}`);
    }
    const locked = await verify(mfa, codeAt(u.secret));
    assert.equal(locked.status, 429, 'even the right code is refused while locked');
    assert.equal(locked.body.error, 'Too many invalid codes. Try again later.');
    // A new password step (by mobile) does not start a new count.
    mfa = await passwordStep(u.phone);
    assert.equal((await verify(mfa, codeAt(u.secret))).status, 429);
    assert.equal((await verify(mfa, u.recovery[0])).status, 429, 'recovery codes are locked out too');
    assert.equal((await row('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL', u.id)).n, 10, 'no recovery code used while locked');
    // Another account is not affected.
    assert.equal((await verify(await passwordStep(other.email), codeAt(other.secret))).status, 200);
    // The lock lasts 15 minutes, then the right code works.
    assert.equal(totpLockout.LOCKOUT_MS, 15 * 60 * 1000);
    assert.equal(totpLockout.isLocked(u.id, Date.now() + totpLockout.LOCKOUT_MS + 1), false);
    totpLockout.reset(u.id);
    assert.equal((await verify(mfa, codeAt(u.secret))).status, 200);
  } finally {
    totpLockout.reset(u.id);
  }
});

test('a successful code clears the wrong-code count', async () => {
  const u = await seedUser('lockclear');
  try {
    for (let i = 0; i < totpLockout.MAX_FAILS - 1; i++) await verify(await passwordStep(u.email), wrongCode(u.secret));
    assert.equal((await verify(await passwordStep(u.email), codeAt(u.secret))).status, 200);
    for (let i = 0; i < totpLockout.MAX_FAILS - 1; i++) {
      assert.equal((await verify(await passwordStep(u.email), wrongCode(u.secret))).status, 401);
    }
    assert.equal((await verify(await passwordStep(u.email), codeAt(u.secret, 1))).status, 200, 'still not locked');
  } finally {
    totpLockout.reset(u.id);
  }
});

// ---------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------

test('a recovery code signs in once, by email or mobile, and the count goes down', async () => {
  const u = await seedUser('recovery');
  let r = await verify(await passwordStep(u.phone), u.recovery[0]);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.via_recovery, true);
  assert.equal(r.body.recovery_codes_remaining, 9);
  assert.equal(r.body.user.id, u.id);
  // Used once: refused after that.
  r = await verify(await passwordStep(u.email), u.recovery[0]);
  assert.deepEqual([r.status, r.body], [401, INVALID_CODE]);
  // Typed in lower case with spaces and a dash: still accepted.
  const messy = u.recovery[1].toLowerCase().replace(/^(.{5})/, '$1 - ');
  r = await verify(await passwordStep(u.email), messy);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.recovery_codes_remaining, 8);
  // Another user's recovery code is not accepted.
  const other = await seedUser('recoveryother');
  r = await verify(await passwordStep(other.email), u.recovery[2]);
  assert.deepEqual([r.status, r.body], [401, INVALID_CODE]);
  totpLockout.reset(other.id);
  const token = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  const st = await call('GET', '/api/auth/totp/status', { token });
  assert.equal(st.body.recovery_codes_remaining, 8);
});

test('when the last recovery code is used, the count says 0', async () => {
  const u = await seedUser('lastcode');
  await run('UPDATE totp_recovery_codes SET used_at = UNIX_TIMESTAMP() WHERE user_id = ? AND code_hash <> ?', u.id, hashToken(u.recovery[9]));
  const r = await verify(await passwordStep(u.email), u.recovery[9]);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.recovery_codes_remaining, 0);
});

// ---------------------------------------------------------------------------
// Every existing sign-in check, with a two-factor account
// ---------------------------------------------------------------------------

test('a wrong password never reaches the code step, by email or mobile', async () => {
  const u = await seedUser('wrongpw');
  for (const ident of [u.email, u.phone]) {
    const r = await login(ident, 'wrong-pass-1');
    assert.deepEqual([r.status, r.body], [401, INVALID], ident);
  }
});

test('the failed sign-in limit still applies before the code step', async () => {
  const u = await seedUser('limit');
  const ip = '198.51.100.77';
  for (let i = 0; i < 5; i++) {
    await call('POST', '/api/auth/login', { body: { identifier: i % 2 ? u.phone : u.email, password: 'wrong-pass-1' }, ip });
  }
  const r = await call('POST', '/api/auth/login', { body: { identifier: u.email, password: PASSWORD }, ip });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, 'LOGIN_LOCKED');
  assert.equal(r.body.mfa_token, undefined);
});

test('a deactivated account gets no mfa_token; deactivated between the steps, the code is refused and not used', async () => {
  const before = await seedUser('deact1');
  await run('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?', before.id);
  for (const ident of [before.email, before.phone]) {
    const r = await login(ident);
    assert.deepEqual([r.status, r.body], [403, { error: ACCOUNT_DEACTIVATED_MESSAGE }]);
  }

  const between = await seedUser('deact2');
  const mfa = await passwordStep(between.phone);
  await run('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?', between.id);
  let r = await verify(mfa, between.recovery[0]);
  assert.deepEqual([r.status, r.body], [403, { error: ACCOUNT_DEACTIVATED_MESSAGE }]);
  r = await verify(mfa, codeAt(between.secret));
  assert.equal(r.status, 403);
  assert.equal((await row('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL', between.id)).n, 10);
  assert.equal(Number((await row('SELECT totp_last_step FROM users WHERE id = ?', between.id)).totp_last_step), 0, 'no code step used');
});

test('SSO-only: no mfa_token; organization switched between the steps, the code is refused and not used', async () => {
  const before = await seedUser('sso1');
  await ssoOnlyOrgWith(before.id);
  for (const ident of [before.email, before.phone]) {
    const r = await login(ident);
    assert.deepEqual([r.status, r.body], [403, SSO_REQUIRED], ident);
  }

  const between = await seedUser('sso2');
  const mfa = await passwordStep(between.email);
  await ssoOnlyOrgWith(between.id);
  const r = await verify(mfa, between.recovery[0]);
  assert.deepEqual([r.status, r.body], [403, SSO_REQUIRED]);
  assert.equal((await row('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL', between.id)).n, 10);
});

test('Microsoft and Google accounts still cannot use a password, two-factor or not', async () => {
  for (const provider of ['microsoft', 'google']) {
    const u = await seedUser(`sso-${provider}`, { provider });
    for (const ident of [u.email, u.phone]) {
      const r = await login(ident);
      assert.deepEqual([r.status, r.body], [401, INVALID], `${provider} ${ident}`);
    }
  }
});

test('a forced password change still applies after the code step', async () => {
  const u = await seedUser('mustchange', { mustChange: 1 });
  const v = await verify(await passwordStep(u.phone), codeAt(u.secret));
  assert.equal(v.status, 200, v.text);
  assert.equal(v.body.user.must_change_password, 1);
  const me = await call('GET', '/api/auth/me', { token: v.body.token });
  assert.equal(me.status, 200);
  assert.ok(me.body.must_change_password, 'the app is told to ask for a new password');
  // Changing it (current password + new) clears it, with the session from the code step.
  const ch = await call('PUT', '/api/auth/me', { token: v.body.token, body: { current_password: PASSWORD, password: 'brand-new-pass-1' } });
  assert.equal(ch.status, 200, ch.text);
  assert.equal(Number((await row('SELECT must_change_password FROM users WHERE id = ?', u.id)).must_change_password), 0);
});

test('an account without two-factor signs in in one step, as before', async () => {
  const u = await seedUser('nofactor', { twoFactor: false });
  for (const ident of [u.email, u.phone]) {
    const r = await login(ident);
    assert.equal(r.status, 200);
    assert.ok(r.body.token);
    assert.equal(r.body.mfa_required, undefined);
  }
});

// ---------------------------------------------------------------------------
// Settings: turn on (QR, confirm, recovery codes once) and off
// ---------------------------------------------------------------------------

test('Settings: turn on with a confirmed code, codes shown once, then sign-in asks for a code', async () => {
  const u = await seedUser('enroll', { twoFactor: false });
  const token = (await login(u.email)).body.token;
  let st = await call('GET', '/api/auth/totp/status', { token });
  assert.deepEqual(st.body, { enabled: false, eligible: true, recovery_codes_remaining: 0 });

  const setup = await call('POST', '/api/auth/totp/setup', { token, body: {} });
  assert.equal(setup.status, 200, setup.text);
  assert.match(setup.body.otpauth_uri, /^otpauth:\/\/totp\//);
  assert.ok(setup.body.otpauth_uri.includes(`secret=${setup.body.secret}`));
  // Not on until confirmed: sign-in is still one step.
  assert.ok((await login(u.email)).body.token);
  // A wrong confirmation code leaves it off.
  let en = await call('POST', '/api/auth/totp/enable', { token, body: { code: wrongCode(setup.body.secret) } });
  assert.deepEqual([en.status, en.body], [400, INVALID_CODE]);
  st = await call('GET', '/api/auth/totp/status', { token });
  assert.equal(st.body.enabled, false);

  en = await call('POST', '/api/auth/totp/enable', { token, body: { code: codeAt(setup.body.secret) } });
  assert.equal(en.status, 200, en.text);
  assert.equal(en.body.enabled, true);
  assert.equal(en.body.recovery_codes.length, 10);
  assert.equal(new Set(en.body.recovery_codes).size, 10);
  // The codes are never readable again: status gives a count only, and the stored
  // values are hashes.
  st = await call('GET', '/api/auth/totp/status', { token });
  assert.deepEqual(st.body, { enabled: true, eligible: true, recovery_codes_remaining: 10 });
  assert.ok(!st.text.includes(en.body.recovery_codes[0]));
  const stored = await app.db.prepare('SELECT code_hash FROM totp_recovery_codes WHERE user_id = ?').all(u.id);
  assert.ok(stored.every((r) => !en.body.recovery_codes.includes(r.code_hash)));
  // Setting up again while on is refused.
  assert.equal((await call('POST', '/api/auth/totp/setup', { token, body: {} })).status, 409);

  // Sign-in now asks for the code; the code used to confirm can't be used again.
  const mfa = await passwordStep(u.phone);
  assert.deepEqual((await verify(mfa, codeAt(setup.body.secret))).body, INVALID_CODE);
  totpLockout.reset(u.id);
  const v = await verify(mfa, codeAt(setup.body.secret, 1));
  assert.equal(v.status, 200, v.text);
  // A recovery code from the setup works too.
  const v2 = await verify(await passwordStep(u.email), en.body.recovery_codes[3]);
  assert.equal(v2.status, 200);
  assert.equal(v2.body.recovery_codes_remaining, 9);
});

test('Settings: turning off needs a valid authenticator or recovery code', async () => {
  const u = await seedUser('disable');
  const token = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  let r = await call('POST', '/api/auth/totp/disable', { token, body: { code: wrongCode(u.secret) } });
  assert.deepEqual([r.status, r.body], [400, INVALID_CODE]);
  r = await call('POST', '/api/auth/totp/disable', { token, body: {} });
  assert.equal(r.status, 400);
  assert.equal((await call('GET', '/api/auth/totp/status', { token })).body.enabled, true);

  r = await call('POST', '/api/auth/totp/disable', { token, body: { code: u.recovery[0] } });
  assert.deepEqual([r.status, r.body], [200, { enabled: false }]);
  const st = await call('GET', '/api/auth/totp/status', { token });
  assert.deepEqual(st.body, { enabled: false, eligible: true, recovery_codes_remaining: 0 });
  assert.equal((await row('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ?', u.id)).n, 0);
  // Sign-in is one step again, by email and mobile.
  for (const ident of [u.email, u.phone]) assert.ok((await login(ident)).body.token, ident);
  // Turning off again: it's already off.
  assert.equal((await call('POST', '/api/auth/totp/disable', { token, body: { code: u.recovery[1] } })).status, 400);
});

test('Settings: turning off with an authenticator code', async () => {
  const u = await seedUser('disable2');
  const token = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  const r = await call('POST', '/api/auth/totp/disable', { token, body: { code: codeAt(u.secret, 1) } });
  assert.deepEqual([r.status, r.body], [200, { enabled: false }]);
});

test('Settings: new recovery codes need an authenticator code and replace the old ones', async () => {
  const u = await seedUser('regen');
  const token = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  let r = await call('POST', '/api/auth/totp/recovery-codes/regenerate', { token, body: { code: u.recovery[0] } });
  assert.equal(r.status, 400, 'a recovery code is not enough to replace the recovery codes');
  r = await call('POST', '/api/auth/totp/recovery-codes/regenerate', { token, body: { code: codeAt(u.secret, 1) } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.recovery_codes.length, 10);
  // Old codes stop working; new ones work.
  assert.deepEqual((await verify(await passwordStep(u.email), u.recovery[1])).body, INVALID_CODE);
  totpLockout.reset(u.id);
  assert.equal((await verify(await passwordStep(u.email), r.body.recovery_codes[0])).status, 200);
});

test('Settings: two-factor is for password accounts only', async () => {
  for (const provider of ['microsoft', 'google']) {
    const u = await seedUser(`notlocal-${provider}`, { provider, twoFactor: false });
    // A session for the SSO account, made directly (the SSO routes need a real IdP).
    const { generateToken } = require('../middleware/auth');
    const full = await row('SELECT * FROM users WHERE id = ?', u.id);
    const token = generateToken(full, null);
    const st = await call('GET', '/api/auth/totp/status', { token });
    assert.equal(st.status, 200, st.text);
    assert.equal(st.body.eligible, false);
    const setup = await call('POST', '/api/auth/totp/setup', { token, body: {} });
    assert.equal(setup.status, 400);
    const en = await call('POST', '/api/auth/totp/enable', { token, body: { code: '123456' } });
    assert.equal(en.status, 400);
    assert.equal(Number((await row('SELECT totp_enabled FROM users WHERE id = ?', u.id)).totp_enabled), 0);
  }
});

// ---------------------------------------------------------------------------
// Change Password: a wrong current password is an error, not a sign-out
// ---------------------------------------------------------------------------

test('Change Password with a wrong current password: 403 with a message, session kept, password unchanged', async () => {
  const u = await seedUser('changepw', { twoFactor: false });
  const token = (await login(u.email)).body.token;
  let r = await call('PUT', '/api/auth/me', { token, body: { current_password: 'not-my-password', password: 'another-pass-123' } });
  assert.deepEqual([r.status, r.body], [403, { error: 'Current password is incorrect', code: 'CURRENT_PASSWORD_INCORRECT' }]);
  r = await call('PUT', '/api/auth/me', { token, body: { password: 'another-pass-123' } });
  assert.equal(r.status, 403, 'a missing current password is the same error');
  assert.equal(r.body.code, 'CURRENT_PASSWORD_INCORRECT');
  // Still signed in, old password still the one that works.
  assert.equal((await call('GET', '/api/auth/me', { token })).status, 200);
  assert.ok((await login(u.email)).body.token);
  assert.equal((await login(u.email, 'another-pass-123')).status, 401);
  // The right current password changes it.
  r = await call('PUT', '/api/auth/me', { token, body: { current_password: PASSWORD, password: 'another-pass-123' } });
  assert.equal(r.status, 200, r.text);
  assert.ok((await login(u.phone, 'another-pass-123')).body.token);
});

// ---------------------------------------------------------------------------
// Platform admin: reset another user's two-factor (and end their sessions)
// ---------------------------------------------------------------------------

const resetCall = (token, userId) => call('DELETE', `/api/admin/users/${encodeURIComponent(userId)}/two-factor`, { token });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SESSION_ENDED = { code: 'SESSION_ENDED', error: 'Your session has ended. Sign in again.' };
const unusedCodes = async (userId) => Number((await row('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL', userId)).n);

async function adminToken() {
  const admin = await seedUser('padmin', { role: 'platform_admin', twoFactor: false });
  return { admin, token: (await login(admin.email)).body.token };
}

test('platform admin reset: two-factor off, codes gone, every session ended, audited; then password alone works', async () => {
  const { admin, token } = await adminToken();
  const u = await seedUser('resetme');
  // Two sessions, by email and by mobile, and a sign-in waiting at the code step.
  const s1 = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  const s2 = (await verify(await passwordStep(u.phone), u.recovery[0])).body.token;
  const pending = await passwordStep(u.email);
  for (const t of [s1, s2]) assert.equal((await call('GET', '/api/auth/me', { token: t })).status, 200);
  await verify(pending, wrongCode(u.secret)); // one wrong code: cleared by the reset

  const since = await maxAuditId(app.db);
  const r = await resetCall(token, u.id);
  assert.deepEqual([r.status, r.body], [200, { id: u.id, changed: true }]);

  const after = await row('SELECT totp_enabled, totp_secret_enc, totp_last_step, sessions_valid_after FROM users WHERE id = ?', u.id);
  assert.equal(Number(after.totp_enabled), 0);
  assert.equal(after.totp_secret_enc, null);
  assert.equal(Number(after.totp_last_step), 0);
  assert.ok(Number(after.sessions_valid_after) > 0);
  assert.equal(await unusedCodes(u.id), 0);
  assert.equal(Number((await row('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ?', u.id)).n), 0);

  // Every session is refused, on every kind of route; the pending code step too.
  for (const t of [s1, s2]) {
    const me = await call('GET', '/api/auth/me', { token: t });
    assert.deepEqual([me.status, me.body], [401, SESSION_ENDED]);
    assert.equal((await call('GET', '/api/auth/totp/status', { token: t })).status, 401);
  }
  assert.deepEqual((await verify(pending, codeAt(u.secret, 1))).body, { error: 'invalid mfa token' });
  // A token from before iat_ms existed, issued in the reset's second: refused too.
  const { generateToken } = require('../middleware/auth');
  const legacy = jwt.sign({ id: u.id, email: u.email, role: 'user', iat: Math.floor(Number(after.sessions_valid_after) / 1000) }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
  assert.equal((await call('GET', '/api/auth/me', { token: legacy })).status, 401);
  void generateToken;

  // The audit row: who, whom, no secret.
  const rows = await waitForAuditRows(app.db, { sinceId: since, userId: admin.id, actions: ['admin_totp_reset'] });
  const audit = await row('SELECT details FROM activity_log WHERE id = ?', rows[0].id);
  assert.equal(audit.details, `target: ${u.email}, was_enabled: true, sessions ended, via: admin`);
  assert.ok(!audit.details.includes(u.secret));

  // The admin's own session is untouched. The user signs in with the password alone,
  // by email or mobile, and can turn two-factor on again.
  assert.equal((await call('GET', '/api/auth/me', { token })).status, 200);
  await sleep(5);
  for (const ident of [u.email, u.phone]) {
    const again = await login(ident);
    assert.equal(again.status, 200, again.text);
    assert.ok(again.body.token, 'no code step any more');
    assert.equal((await call('GET', '/api/auth/me', { token: again.body.token })).status, 200, 'a new session works');
  }
  assert.equal(totpLockout.isLocked(u.id), false);
});

test('reset refusals: platform_operator, org admin, workspace admin, own account; unknown user; already off', async () => {
  const target = await seedUser('nottouched');
  const org = id(`org-${seq++}`);
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", org, `${P} ${org}`, owner.id);
  orgIds.push(org);
  const ws = id(`ws-${seq++}`);
  await run("INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, 'W')", ws, org);
  const operator = await seedUser('operator', { role: 'platform_operator', twoFactor: false });
  const orgAdmin = await seedUser('orgadmin', { twoFactor: false });
  const wsAdmin = await seedUser('wsadmin', { twoFactor: false });
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_admin')", org, orgAdmin.id);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_admin')", org, target.id);
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ws, wsAdmin.id);
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')", ws, target.id);
  try {
    for (const who of [operator, orgAdmin, wsAdmin]) {
      const t = (await login(who.email)).body.token;
      const r = await resetCall(t, target.id);
      assert.equal(r.status, 403, `${who.role} ${who.email}: ${r.text}`);
    }
    // Own account (a platform admin with two-factor on): refused, use Settings.
    const selfAdmin = await seedUser('selfadmin', { role: 'platform_admin' });
    const selfToken = (await verify(await passwordStep(selfAdmin.email), codeAt(selfAdmin.secret))).body.token;
    const self = await resetCall(selfToken, selfAdmin.id);
    assert.deepEqual([self.status, self.body], [400, { error: 'Use Settings to turn off your own two-factor authentication' }]);
    assert.equal(Number((await row('SELECT totp_enabled FROM users WHERE id = ?', selfAdmin.id)).totp_enabled), 1);

    assert.equal(Number((await row('SELECT totp_enabled FROM users WHERE id = ?', target.id)).totp_enabled), 1, 'nothing changed');
    assert.equal(await unusedCodes(target.id), 10);

    const { token } = await adminToken();
    assert.equal((await resetCall(token, 'no-such-user')).status, 404);
    // Already off: nothing written, sessions kept.
    const plain = await seedUser('alreadyoff', { twoFactor: false });
    const plainSession = (await login(plain.email)).body.token;
    const r = await resetCall(token, plain.id);
    assert.deepEqual([r.status, r.body], [200, { id: plain.id, changed: false }]);
    assert.equal((await call('GET', '/api/auth/me', { token: plainSession })).status, 200);
    assert.equal((await row('SELECT sessions_valid_after FROM users WHERE id = ?', plain.id)).sessions_valid_after, null);
  } finally {
    await run('DELETE FROM workspace_members WHERE workspace_id = ?', ws);
    await run('DELETE FROM workspaces WHERE id = ?', ws);
  }
});

test('reset: when the audit write fails, nothing changes (one transaction)', async () => {
  const { token } = await adminToken();
  const u = await seedUser('auditfail');
  const session = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  failAudit.failNextAuditInTx('admin_totp_reset');
  try {
    const r = await resetCall(token, u.id);
    assert.equal(r.status, 503, r.text);
  } finally {
    failAudit.disarm();
  }
  const after = await row('SELECT totp_enabled, totp_secret_enc, sessions_valid_after FROM users WHERE id = ?', u.id);
  assert.equal(Number(after.totp_enabled), 1);
  assert.ok(after.totp_secret_enc);
  assert.equal(after.sessions_valid_after, null);
  assert.equal(await unusedCodes(u.id), 10);
  assert.equal((await call('GET', '/api/auth/me', { token: session })).status, 200);
});

test('the Users list shows whether two-factor is on to platform admins only', async () => {
  const u = await seedUser('listed');
  const { token } = await adminToken();
  const list = await call('GET', '/api/auth/users', { token });
  assert.equal(list.status, 200);
  const mine = list.body.find((x) => x.id === u.id);
  assert.equal(Number(mine.totp_enabled), 1);
});

test('reset script: by email, audited, ends sessions, prints no secret', async () => {
  const u = await seedUser('script');
  const session = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  const script = path.join(__dirname, '..', '..', 'scripts', 'reset-two-factor.js');
  const runScript = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: process.env, timeout: 60000 });

  const usage = runScript();
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage/);
  const unknown = runScript(`nobody-${seq++}@two-factor.test`);
  assert.equal(unknown.status, 1, unknown.stdout + unknown.stderr);
  assert.match(unknown.stderr, /No account/);

  const since = await maxAuditId(app.db);
  const ok = runScript(u.email.toUpperCase());
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /turned off/);
  const printed = ok.stdout + ok.stderr;
  assert.ok(!printed.includes(u.secret), 'the secret is never printed');
  for (const c of u.recovery) assert.ok(!printed.includes(c), 'no recovery code is printed');

  assert.equal(Number((await row('SELECT totp_enabled FROM users WHERE id = ?', u.id)).totp_enabled), 0);
  assert.equal(await unusedCodes(u.id), 0);
  assert.deepEqual((await call('GET', '/api/auth/me', { token: session })).body, SESSION_ENDED);
  const rows = await waitForAuditRows(app.db, { sinceId: since, actions: ['admin_totp_reset'] });
  const audit = await row('SELECT user_id, details FROM activity_log WHERE id = ?', rows[rows.length - 1].id);
  assert.equal(audit.user_id, null, 'no signed-in actor');
  assert.equal(audit.details, `target: ${u.email}, was_enabled: true, sessions ended, via: script`);

  const again = runScript(u.email);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already off/);
  await sleep(5);
  assert.ok((await login(u.email)).body.token, 'password alone now');
});

// ---------------------------------------------------------------------------
// The wrong-code lockout is shared by verify, disable and regenerate
// ---------------------------------------------------------------------------

test('wrong codes on verify, disable and regenerate add up to one lockout for all three', async () => {
  const u = await seedUser('sharedlock');
  try {
    const token = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
    const mfa = await passwordStep(u.email);
    // 2 on verify + 2 on disable + 1 on regenerate = 5.
    for (let i = 0; i < 2; i++) assert.equal((await verify(mfa, wrongCode(u.secret))).status, 401);
    for (let i = 0; i < 2; i++) assert.equal((await call('POST', '/api/auth/totp/disable', { token, body: { code: wrongCode(u.secret) } })).status, 400);
    assert.equal((await call('POST', '/api/auth/totp/recovery-codes/regenerate', { token, body: { code: wrongCode(u.secret) } })).status, 400);

    const LOCKED = { error: 'Too many invalid codes. Try again later.' };
    const d = await call('POST', '/api/auth/totp/disable', { token, body: { code: u.recovery[0] } });
    assert.deepEqual([d.status, d.body], [429, LOCKED], 'disable is locked, even with a good code');
    const g = await call('POST', '/api/auth/totp/recovery-codes/regenerate', { token, body: { code: codeAt(u.secret, 1) } });
    assert.deepEqual([g.status, g.body], [429, LOCKED]);
    assert.deepEqual((await verify(mfa, codeAt(u.secret, 1))).body, LOCKED);
    assert.equal(Number((await row('SELECT totp_enabled FROM users WHERE id = ?', u.id)).totp_enabled), 1);
    assert.equal(await unusedCodes(u.id), 10, 'no code used while locked');

    totpLockout.reset(u.id);
    // A good code on disable clears the count (4 wrong, then a good one, then 4 more: not locked).
    for (let i = 0; i < 4; i++) await call('POST', '/api/auth/totp/recovery-codes/regenerate', { token, body: { code: wrongCode(u.secret) } });
    const regen = await call('POST', '/api/auth/totp/recovery-codes/regenerate', { token, body: { code: codeAt(u.secret, 1) } });
    assert.equal(regen.status, 200, regen.text);
    for (let i = 0; i < 4; i++) await verify(mfa, wrongCode(u.secret));
    assert.equal((await call('POST', '/api/auth/totp/disable', { token, body: { code: regen.body.recovery_codes[0] } })).status, 200);
  } finally {
    totpLockout.reset(u.id);
  }
});

// ---------------------------------------------------------------------------
// Each code once, also with two requests at the same moment
// ---------------------------------------------------------------------------

const statuses = (rs) => rs.map((r) => r.status).sort();

test('two sign-ins at once with the same authenticator code: one succeeds', async () => {
  for (let round = 0; round < 5; round++) {
    const u = await seedUser(`raceotp${round}`);
    const [m1, m2] = [await passwordStep(u.email), await passwordStep(u.phone)];
    const code = codeAt(u.secret);
    const rs = await Promise.all([verify(m1, code), verify(m2, code)]);
    assert.deepEqual(statuses(rs), [200, 401], `round ${round}: ${rs.map((r) => r.text).join(' | ')}`);
    totpLockout.reset(u.id);
  }
});

test('two sign-ins at once with the same recovery code: one succeeds, one code used', async () => {
  for (let round = 0; round < 5; round++) {
    const u = await seedUser(`racerec${round}`);
    const [m1, m2] = [await passwordStep(u.email), await passwordStep(u.phone)];
    const rs = await Promise.all([verify(m1, u.recovery[0]), verify(m2, u.recovery[0])]);
    assert.deepEqual(statuses(rs), [200, 401], `round ${round}: ${rs.map((r) => r.text).join(' | ')}`);
    assert.equal(rs.find((r) => r.status === 200).body.recovery_codes_remaining, 9);
    assert.equal(await unusedCodes(u.id), 9);
    totpLockout.reset(u.id);
  }
});

test('the same code twice at once on disable, regenerate and enable: one succeeds each time', async () => {
  // Disable with one recovery code, twice at once.
  const d = await seedUser('racedisable');
  const dTok = (await verify(await passwordStep(d.email), codeAt(d.secret))).body.token;
  let rs = await Promise.all([1, 2].map(() => call('POST', '/api/auth/totp/disable', { token: dTok, body: { code: d.recovery[0] } })));
  assert.deepEqual(statuses(rs), [200, 400], rs.map((r) => r.text).join(' | '));
  totpLockout.reset(d.id);

  // Regenerate with one authenticator code, twice at once: one new set of codes.
  const g = await seedUser('raceregen');
  const gTok = (await verify(await passwordStep(g.email), codeAt(g.secret))).body.token;
  const code = codeAt(g.secret, 1);
  rs = await Promise.all([1, 2].map(() => call('POST', '/api/auth/totp/recovery-codes/regenerate', { token: gTok, body: { code } })));
  assert.deepEqual(statuses(rs), [200, 400], rs.map((r) => r.text).join(' | '));
  const issued = rs.find((r) => r.status === 200).body.recovery_codes;
  assert.equal(await unusedCodes(g.id), 10);
  assert.equal((await verify(await passwordStep(g.email), issued[0])).status, 200, 'the codes shown are the codes stored');
  totpLockout.reset(g.id);

  // Enable with one code, twice at once: on once, one set of recovery codes.
  const e = await seedUser('raceenable', { twoFactor: false });
  const eTok = (await login(e.email)).body.token;
  const setup = await call('POST', '/api/auth/totp/setup', { token: eTok, body: {} });
  const ecode = codeAt(setup.body.secret);
  rs = await Promise.all([1, 2].map(() => call('POST', '/api/auth/totp/enable', { token: eTok, body: { code: ecode } })));
  assert.equal(rs.filter((r) => r.status === 200).length, 1, rs.map((r) => r.text).join(' | '));
  assert.ok([400, 409].includes(rs.find((r) => r.status !== 200).status));
  const shown = rs.find((r) => r.status === 200).body.recovery_codes;
  assert.equal(await unusedCodes(e.id), 10);
  assert.equal((await verify(await passwordStep(e.email), shown[0])).status, 200);
});

test('a code used to turn two-factor off or create new codes cannot sign in afterwards', async () => {
  const u = await seedUser('usedelsewhere');
  const token = (await verify(await passwordStep(u.email), codeAt(u.secret))).body.token;
  const code = codeAt(u.secret, 1);
  assert.equal((await call('POST', '/api/auth/totp/recovery-codes/regenerate', { token, body: { code } })).status, 200);
  assert.deepEqual((await verify(await passwordStep(u.email), code)).body, INVALID_CODE);
  totpLockout.reset(u.id);
});

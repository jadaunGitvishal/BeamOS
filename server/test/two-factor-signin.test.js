'use strict';

// Two-factor sign-in: the code step after the password (POST /api/auth/totp/verify),
// for sign-in by email and by mobile number; turning two-factor on and off from
// Settings (the /api/auth/totp/* routes); every existing sign-in check with a
// two-factor account; and a wrong current password on Change Password (PUT
// /api/auth/me), which must not end the session.
//
// In-process against the real MySQL test database (npm test -> beamos_test): the real
// /api/auth router. Every row is test-owned under a per-run prefix and removed in
// test.after(). TOTP codes come from otplib with the account's own secret; a code for
// the NEXT 30-second step is used where a code must not collide with one already used.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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
  app = await startInProcessApp({ only: [] });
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

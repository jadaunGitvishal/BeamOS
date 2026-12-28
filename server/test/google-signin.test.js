'use strict';

// POST /api/auth/google: which Google ID tokens are accepted, which account they open,
// and the two-factor step after them.
//
// In-process against the real MySQL test database (npm test -> beamos_test) and the real
// google-auth-library check (signature, issuer, audience, expiry). The one thing replaced
// is the download of Google's signing certificates: tokens here are signed with a key
// made for this run. Rows are test-owned under a per-run prefix and removed afterwards.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { authenticator } = require('otplib');
const { OAuth2Client } = require('google-auth-library');

const config = require('../config');
const totp = require('../lib/totp');
const { ACCOUNT_DEACTIVATED_MESSAGE } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { cleanupUsers } = require('./helpers/disposable');
const { waitForAuditRows, maxAuditId } = require('./helpers/wait-for-audit');

const E = 'gs-' + crypto.randomBytes(4).toString('hex');
const CLIENT_ID = 'beamos-test.apps.googleusercontent.com';
const KID = 'google-signin-test';
const FAILED = { error: 'Google authentication failed' };

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
OAuth2Client.prototype.getFederatedSignonCertsAsync = async () => ({ certs: { [KID]: pem } });

const saved = {
  googleClientId: config.googleClientId,
  disableRegistration: config.disableRegistration,
  autoCreateOrgOnSignup: config.autoCreateOrgOnSignup,
};

// The route must never ask Google about a token it could not verify itself.
const realFetch = global.fetch;
const outgoing = [];
global.fetch = (url, ...rest) => {
  const u = String(url && url.url ? url.url : url);
  if (/googleapis\.com/.test(u)) {
    outgoing.push(u);
    return Promise.reject(new Error('no outgoing Google requests in this test'));
  }
  return realFetch(url, ...rest);
};

let app;
const userIds = [];
const run = (sql, ...p) => app.db.prepare(sql).run(...p);
const row = (sql, ...p) => app.db.prepare(sql).get(...p);
const userRow = (id) => row('SELECT * FROM users WHERE id = ?', id);
const byEmail = (e) => row('SELECT * FROM users WHERE email = ?', e);

let seq = 0;
const newSub = () => `${Date.now()}${crypto.randomInt(1e6)}${seq++}`;
const newEmail = (k) => `${E}-${k}-${seq++}@google-signin.test`;

function idToken(claims, { key = privateKey, aud = CLIENT_ID, iss = 'https://accounts.google.com', expiresIn = 3600 } = {}) {
  return jwt.sign({ email_verified: true, name: 'G User', picture: '', ...claims }, key, {
    algorithm: 'RS256', keyid: KID, audience: aud, issuer: iss, expiresIn,
  });
}
async function post(p, body) {
  const res = await fetch(app.base + p, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}
const google = (credential) => post('/api/auth/google', { credential });

async function seed(key, { provider = 'google', sub = newSub(), password = null, twoFactor = false } = {}) {
  const u = { id: crypto.randomUUID(), email: newEmail(key), sub };
  await run(
    'INSERT INTO users (id, email, name, password_hash, auth_provider, provider_id, role) VALUES (?, ?, ?, ?, ?, ?, ?)',
    u.id, u.email, key, password ? bcrypt.hashSync(password, 4) : null, provider, provider === 'local' ? null : sub, 'user',
  );
  userIds.push(u.id);
  if (twoFactor) {
    u.secret = totp.generateSecret();
    await run('UPDATE users SET totp_secret_enc = ?, totp_enabled = 1 WHERE id = ?', totp.encryptSecret(u.secret), u.id);
  }
  return u;
}
function assertNoSecrets(r) {
  assert.doesNotMatch(r.text, /password_hash|totp_secret_enc|totp_last_step/);
}
// Refused: no session, no code step, and no account or change for that email.
async function assertRefused(credential, email, status = 401, body = FAILED) {
  const before = await byEmail(email);
  const r = await google(credential);
  assert.equal(r.status, status, r.text);
  if (body) assert.deepEqual(r.body, body);
  assert.equal(r.body.token, undefined);
  assert.equal(r.body.mfa_token, undefined);
  assert.deepEqual(await byEmail(email), before);
  return r;
}

test.before(async () => {
  app = await startInProcessApp();
  config.googleClientId = CLIENT_ID;
  config.disableRegistration = false;
  config.autoCreateOrgOnSignup = false;
});
test.after(async () => {
  Object.assign(config, saved);
  global.fetch = realFetch;
  try {
    for (const r of await app.db.prepare('SELECT id FROM users WHERE email LIKE ?').all(`${E}-%`)) userIds.push(r.id);
    await cleanupUsers(app.db, [...new Set(userIds)]);
  } finally {
    await app.stop();
  }
});

test('404 while GOOGLE_CLIENT_ID is not set, also for a valid token', async () => {
  const u = await seed('off');
  config.googleClientId = '';
  try {
    assert.equal((await google(idToken({ sub: u.sub, email: u.email }))).status, 404);
    assert.equal((await post('/api/auth/google', {})).status, 404);
  } finally {
    config.googleClientId = CLIENT_ID;
  }
});

test('a valid ID token signs in the linked account and returns no secret fields', async () => {
  const u = await seed('ok');
  const r = await google(idToken({ sub: u.sub, email: u.email }));
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.user.id, u.id);
  assert.equal(jwt.decode(r.body.token).auth_method, 'google');
  assertNoSecrets(r);
});

test('only an ID token issued to this server is accepted', async () => {
  const u = await seed('tokens');
  const claims = { sub: u.sub, email: u.email };
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assertRefused(idToken(claims, { aud: 'another-app.apps.googleusercontent.com' }), u.email);
  await assertRefused(idToken(claims, { iss: 'https://accounts.example.com' }), u.email);
  await assertRefused(idToken(claims, { key: other }), u.email);
  await assertRefused(idToken(claims, { expiresIn: -3600 }), u.email);
  await assertRefused(jwt.sign({ ...claims, email_verified: true, aud: CLIENT_ID, iss: 'https://accounts.google.com' }, null, { algorithm: 'none', keyid: KID }), u.email);
  await assertRefused(idToken({ sub: u.sub }), u.email); // no email
  await assertRefused(['x'], u.email);
  await assertRefused({ sub: u.sub }, u.email);
  assert.equal((await post('/api/auth/google', {})).status, 400);
});

test('an access token is refused, without asking Google about it; the refusal is audited without the token', async () => {
  const u = await seed('access');
  const token = `ya29.${crypto.randomBytes(24).toString('hex')}`;
  const sinceId = await maxAuditId(app.db);
  await assertRefused(token, u.email);
  assert.deepEqual(outgoing, []);
  await waitForAuditRows(app.db, { sinceId, actions: ['auth:login_failed'] });
  const rows = await app.db.prepare("SELECT details FROM activity_log WHERE id > ? AND action = 'auth:login_failed'").all(sinceId);
  assert.ok(rows.some((x) => x.details === '(google sign-in) - ID token rejected'));
  assert.ok(!rows.some((x) => x.details.includes(token)));
});

test('email_verified must be true: existing account and new account', async () => {
  const u = await seed('unverified');
  const fresh = newEmail('unverified-new');
  for (const email_verified of [false, 'true', undefined]) {
    const a = await assertRefused(idToken({ sub: u.sub, email: u.email, email_verified }), u.email, 403, null);
    assert.equal(a.body.code, 'GOOGLE_EMAIL_UNVERIFIED');
    await assertRefused(idToken({ sub: newSub(), email: fresh, email_verified }), fresh, 403, null);
  }
  assert.equal(await byEmail(fresh), undefined);
});

test('same email with a different Google account ID is refused and changes nothing', async () => {
  const u = await seed('sub');
  const r = await assertRefused(idToken({ sub: newSub(), email: u.email }), u.email, 403, null);
  assert.equal(r.body.code, 'GOOGLE_ACCOUNT_MISMATCH');
  assert.equal((await userRow(u.id)).provider_id, u.sub);
});

test('the linked account is found by its Google account ID after the Google email changed', async () => {
  const u = await seed('moved');
  const moved = newEmail('moved-to');
  const r = await google(idToken({ sub: u.sub, email: moved }));
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.user.id, u.id);
  assert.equal(await byEmail(moved), undefined, 'no second account');
  assert.equal((await userRow(u.id)).email, u.email);

  // The Google ID decides, not the email: here the email is another user's.
  const other = await seed('moved-other');
  const r2 = await google(idToken({ sub: u.sub, email: other.email }));
  assert.equal(r2.body.user.id, u.id);
});

test("another provider's ID with the same value is not a Google account", async () => {
  const ms = await seed('ms', { provider: 'microsoft' });
  const email = newEmail('ms-same-id');
  const r = await google(idToken({ sub: ms.sub, email }));
  assert.equal(r.status, 200, r.text);
  assert.notEqual(r.body.user.id, ms.id);
  assertNoSecrets(r);
});

test('a password account keeps the 409, with and without two-factor; nothing is linked', async () => {
  for (const twoFactor of [false, true]) {
    const u = await seed('local', { provider: 'local', password: 'google-signin-pass', twoFactor });
    await assertRefused(idToken({ sub: newSub(), email: u.email }), u.email, 409, null);
    assert.equal((await userRow(u.id)).auth_provider, 'local');
  }
  const noPassword = await seed('ms-2fa', { provider: 'microsoft', twoFactor: true });
  await assertRefused(idToken({ sub: newSub(), email: noPassword.email }), noPassword.email, 409, null);
});

test('two-factor on: the code is asked for first, and the session after it is a Google session', async () => {
  const u = await seed('2fa', { twoFactor: true });
  const r = await google(idToken({ sub: u.sub, email: u.email }));
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.body).sort(), ['mfa_required', 'mfa_token']);

  // The mfa_token opens nothing by itself.
  const me = await fetch(`${app.base}/api/auth/me`, { headers: { Authorization: `Bearer ${r.body.mfa_token}` } });
  assert.equal(me.status, 401);

  const code = authenticator.generate(u.secret);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await post('/api/auth/totp/verify', { mfa_token: r.body.mfa_token, code: wrong })).status, 401);
  const done = await post('/api/auth/totp/verify', { mfa_token: r.body.mfa_token, code });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.user.id, u.id);
  assert.equal(jwt.decode(done.body.token).auth_method, 'google');
  assertNoSecrets(done);
});

test('a deactivated account is refused before the code step', async () => {
  const u = await seed('gone', { twoFactor: true });
  await run('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?', u.id);
  await assertRefused(idToken({ sub: u.sub, email: u.email }), u.email, 403, { error: ACCOUNT_DEACTIVATED_MESSAGE });
});

test('a first sign-in still creates the account; the next one opens the same account', async () => {
  const email = newEmail('new');
  const sub = newSub();
  const a = await google(idToken({ sub, email: email.toUpperCase() }));
  assert.equal(a.status, 200, a.text);
  assertNoSecrets(a);
  const made = await byEmail(email);
  assert.equal(made.provider_id, sub);
  assert.equal(made.role, 'user');
  const b = await google(idToken({ sub, email }));
  assert.equal(b.body.user.id, made.id);

  config.disableRegistration = true;
  try {
    const closed = newEmail('closed');
    await assertRefused(idToken({ sub: newSub(), email: closed }), closed, 403, null);
    assert.equal(await byEmail(closed), undefined);
  } finally {
    config.disableRegistration = false;
  }
});

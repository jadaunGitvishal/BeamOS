'use strict';

// Sign in with Google: the web app's flow (start -> Google -> callback -> finish), the
// direct POST /api/auth/google, connecting and disconnecting Google in Settings, and the
// account rules they share.
//
// In-process against the real MySQL test database (npm test -> beamos_test) and the real
// google-auth-library check. Google itself is test/helpers/fake-google.js. Rows are
// test-owned under a per-run prefix and removed afterwards.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { authenticator } = require('otplib');

const config = require('../config');
const totp = require('../lib/totp');
const { ACCOUNT_DEACTIVATED_MESSAGE, generateToken } = require('../middleware/auth');
const loginLimiter = require('../lib/login-limiter');
const { backfillGoogleIds } = require('../lib/schema-check');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { startFakeGoogle } = require('./helpers/fake-google');
const { cleanupUsers } = require('./helpers/disposable');
const { waitForAuditRows, maxAuditId } = require('./helpers/wait-for-audit');

const E = 'gs-' + crypto.randomBytes(4).toString('hex');
const CLIENT_ID = 'beamos-test.apps.googleusercontent.com';
const CLIENT_SECRET = 'fake-google-client-secret';
const FAILED = { error: 'Google authentication failed' };
const PASSWORD = 'google-signin-pass';

const saved = {
  googleClientId: config.googleClientId,
  googleClientSecret: config.googleClientSecret,
  googleRedirectUri: config.googleRedirectUri,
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
let fake;
const idToken = (...a) => fake.idToken(...a);
const userIds = [];
const orgIds = [];
const run = (sql, ...p) => app.db.prepare(sql).run(...p);
const row = (sql, ...p) => app.db.prepare(sql).get(...p);
const userRow = (id) => row('SELECT * FROM users WHERE id = ?', id);
const byEmail = (e) => row('SELECT * FROM users WHERE email = ?', e);

let seq = 0;
const newSub = () => `${Date.now()}${crypto.randomInt(1e6)}${seq++}`;
const newEmail = (k) => `${E}-${k}-${seq++}@google-signin.test`;

// A browser: keeps the cookies it is given, per path, and never follows a redirect itself.
function browser() {
  const jar = new Map();
  const b = {
    jar,
    token: null,
    async req(method, p, body, { token = b.token } = {}) {
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (token) headers.Authorization = `Bearer ${token}`;
      const cookies = [...jar].filter(([, c]) => new URL(p, app.base).pathname.startsWith(c.path));
      if (cookies.length) headers.cookie = cookies.map(([k, c]) => `${k}=${c.value}`).join('; ');
      const res = await fetch(new URL(p, app.base), { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
      const setCookies = res.headers.getSetCookie();
      for (const line of setCookies) {
        const [pair, ...attrs] = line.split('; ');
        const at = pair.indexOf('=');
        const attr = Object.fromEntries(attrs.map((a) => a.split('=')).map(([k, v]) => [k.toLowerCase(), v ?? true]));
        if (attr.expires && new Date(attr.expires) <= new Date()) jar.delete(pair.slice(0, at));
        else jar.set(pair.slice(0, at), { value: pair.slice(at + 1), path: attr.path, attr });
      }
      const text = await res.text();
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
      return { status: res.status, body: parsed, text, location: res.headers.get('location'), setCookies };
    },
  };
  return b;
}
const post = (p, body) => browser().req('POST', p, body);
// Google's page, for the address the server gave: returns the address it sends back to.
async function atGoogle(url, identity) {
  fake.identity = { email_verified: true, name: 'G User', picture: '', ...identity };
  const res = await fetch(url, { redirect: 'manual' });
  return res.headers.get('location');
}
// The whole sign-in, as the web app does it.
async function flow(identity, b = browser()) {
  const start = await b.req('POST', '/api/auth/google/start');
  assert.equal(start.status, 200, start.text);
  const cb = await b.req('GET', await atGoogle(start.body.url, identity));
  assert.equal(cb.status, 303, cb.text);
  assert.equal(cb.location, '/app?google=login#/login');
  return b.req('POST', '/api/auth/google/finish');
}
const google = (credential) => post('/api/auth/google', { credential });

// googleId: the connected Google account; by default only for one created with Google.
async function seed(key, { provider = 'google', sub = newSub(), googleId = provider === 'google' ? sub : null, password = null, twoFactor = false, mustChange = 0, role = 'user' } = {}) {
  const u = { id: crypto.randomUUID(), email: newEmail(key), sub };
  await run(
    'INSERT INTO users (id, email, name, password_hash, auth_provider, provider_id, google_id, role, must_change_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    u.id, u.email, key, password ? bcrypt.hashSync(password, 4) : null, provider, provider === 'local' ? null : sub, googleId, role, mustChange,
  );
  userIds.push(u.id);
  if (twoFactor) {
    u.secret = totp.generateSecret();
    await run('UPDATE users SET totp_secret_enc = ?, totp_enabled = 1 WHERE id = ?', totp.encryptSecret(u.secret), u.id);
  }
  return u;
}
function assertNoSecrets(r) {
  assert.doesNotMatch(r.text, /password_hash|totp_secret_enc|totp_last_step|google_id/);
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
  fake = await startFakeGoogle({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  config.googleClientId = CLIENT_ID;
  config.googleClientSecret = CLIENT_SECRET;
  config.googleRedirectUri = `${app.base.replace('127.0.0.1', 'localhost')}/api/auth/google/callback`;
  config.disableRegistration = false;
  config.autoCreateOrgOnSignup = false;
});
test.after(async () => {
  Object.assign(config, saved);
  global.fetch = realFetch;
  try {
    for (const o of orgIds) {
      await run('DELETE FROM organization_members WHERE organization_id = ?', o);
      await run('DELETE FROM organizations WHERE id = ?', o);
    }
    for (const r of await app.db.prepare('SELECT id FROM users WHERE email LIKE ?').all(`${E}-%`)) userIds.push(r.id);
    await cleanupUsers(app.db, [...new Set(userIds)]);
  } finally {
    await fake.stop();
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
  await assertRefused(jwt.sign({ ...claims, email_verified: true, aud: CLIENT_ID, iss: 'https://accounts.google.com' }, null, { algorithm: 'none', keyid: 'fake-google' }), u.email);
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

test('an existing account without Google connected is never linked by its email', async () => {
  for (const [key, opts] of [
    ['password', { provider: 'local', password: PASSWORD }],
    ['password-2fa', { provider: 'local', password: PASSWORD, twoFactor: true }],
    ['microsoft', { provider: 'microsoft' }],
    ['scim', { provider: 'microsoft', sub: null }],
  ]) {
    const u = await seed(key, opts);
    const a = await assertRefused(idToken({ sub: newSub(), email: u.email }), u.email, 409, null);
    assert.equal(a.body.code, 'GOOGLE_NOT_CONNECTED');
    const b = await flow({ sub: newSub(), email: u.email });
    assert.equal(b.status, 409, key);
    assert.equal(b.body.token, undefined);
    const now = await userRow(u.id);
    assert.equal(now.google_id, null);
    assert.equal(now.auth_provider, opts.provider);
  }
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

// ---------------------------------------------------------------- the web app's flow

test('the flow signs in with any verified Google account, Gmail included; nothing secret in an address', async () => {
  const u = await seed('flow');
  const b = browser();
  const start = await b.req('POST', '/api/auth/google/start');
  const url = new URL(start.body.url);
  assert.deepEqual([...url.searchParams.keys()].sort(), [
    'client_id', 'code_challenge', 'code_challenge_method', 'nonce', 'prompt', 'redirect_uri', 'response_type', 'scope', 'state',
  ]);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(!start.text.includes(CLIENT_SECRET));
  assert.match(start.setCookies.find((c) => c.startsWith('beamos_google_flow=')), /; Path=\/api\/auth\/google;.*; HttpOnly; SameSite=Lax/);

  const back = await atGoogle(start.body.url, { sub: u.sub, email: 'someone@gmail.com' });
  const cb = await b.req('GET', back);
  assert.equal(cb.location, '/app?google=login#/login');
  const done = await b.req('POST', '/api/auth/google/finish');
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.user.id, u.id);
  assert.equal(jwt.decode(done.body.token).auth_method, 'google');
  assertNoSecrets(done);

  // Once only: the result, and Google's answer.
  assert.equal((await b.req('POST', '/api/auth/google/finish')).body.code, 'GOOGLE_EXPIRED');
  await b.req('GET', back);
  assert.equal((await b.req('POST', '/api/auth/google/finish')).body.code, 'GOOGLE_EXPIRED');
});

test('a copied result cookie works once', async () => {
  const u = await seed('copy');
  const b = browser();
  const start = await b.req('POST', '/api/auth/google/start');
  await b.req('GET', await atGoogle(start.body.url, { sub: u.sub, email: u.email }));
  const copy = browser();
  for (const [k, v] of b.jar) copy.jar.set(k, v);
  assert.equal((await b.req('POST', '/api/auth/google/finish')).status, 200);
  assert.equal((await copy.req('POST', '/api/auth/google/finish')).body.code, 'GOOGLE_EXPIRED');
});

test('state, nonce, PKCE and the client secret are all required', async () => {
  const u = await seed('checks');
  const identity = { sub: u.sub, email: u.email };
  const finish = async (b) => (await b.req('POST', '/api/auth/google/finish')).body.code;

  // Another browser's answer (login CSRF): no cookie, or a cookie with another state.
  const victim = browser();
  const attacker = browser();
  const theirs = await atGoogle((await attacker.req('POST', '/api/auth/google/start')).body.url, identity);
  await victim.req('GET', theirs);
  assert.equal(await finish(victim), 'GOOGLE_EXPIRED');
  await victim.req('POST', '/api/auth/google/start');
  const before = fake.tokenRequests;
  await victim.req('GET', theirs);
  assert.equal(await finish(victim), 'GOOGLE_EXPIRED');
  assert.equal(fake.tokenRequests, before, 'the code is not even exchanged');

  // A code from another flow: Google refuses the PKCE verifier.
  const b = browser();
  const mine = new URL(await atGoogle((await b.req('POST', '/api/auth/google/start')).body.url, identity));
  const other = new URL(await atGoogle((await attacker.req('POST', '/api/auth/google/start')).body.url, identity));
  mine.searchParams.set('code', other.searchParams.get('code'));
  await b.req('GET', mine.toString());
  assert.equal(await finish(b), 'GOOGLE_FAILED');

  fake.claims = { nonce: 'another' };
  try {
    assert.equal((await flow(identity)).body.code, 'GOOGLE_FAILED');
  } finally {
    fake.claims = {};
  }
  config.googleClientSecret = 'wrong';
  try {
    assert.equal((await flow(identity)).body.code, 'GOOGLE_FAILED');
  } finally {
    config.googleClientSecret = CLIENT_SECRET;
  }
  // A changed cookie is no cookie.
  const c = browser();
  const url = (await c.req('POST', '/api/auth/google/start')).body.url;
  const cookie = c.jar.get('beamos_google_flow');
  cookie.value = cookie.value.slice(0, -8) + 'AAAAAA%3D';
  await c.req('GET', await atGoogle(url, identity));
  assert.equal(await finish(c), 'GOOGLE_EXPIRED');
});

test('cancelled at Google; unverified email; and off unless fully set up', async () => {
  const u = await seed('misc');
  fake.deny = true;
  try {
    assert.equal((await flow({})).body.code, 'GOOGLE_CANCELLED');
  } finally {
    fake.deny = false;
  }
  assert.equal((await flow({ sub: u.sub, email: u.email, email_verified: false })).body.code, 'GOOGLE_EMAIL_UNVERIFIED');

  const enabled = async () => (await browser().req('GET', '/api/auth/config')).body;
  const on = await enabled();
  assert.equal(on.googleEnabled, true);
  assert.ok(!JSON.stringify(on).includes(CLIENT_SECRET));
  for (const [key, value] of [
    ['googleClientId', ''], ['googleClientSecret', ''], ['googleRedirectUri', ''],
    ['googleRedirectUri', 'http://signage.example.com/api/auth/google/callback'],
    ['googleRedirectUri', 'https://signage.example.com/'],
  ]) {
    const keep = config[key];
    config[key] = value;
    try {
      assert.equal((await enabled()).googleEnabled, false, `${key}=${value}`);
      assert.equal((await post('/api/auth/google/start')).status, 404);
      assert.equal((await post('/api/auth/google/finish')).status, 404);
      assert.equal((await browser().req('GET', '/api/auth/google/callback')).status, 404);
    } finally {
      config[key] = keep;
    }
  }
});

test('the flow applies the account rules: two-factor, deactivated, SSO-only, forced password change', async () => {
  const two = await seed('f-2fa', { provider: 'local', password: PASSWORD, googleId: newSub(), twoFactor: true });
  two.sub = (await userRow(two.id)).google_id;
  const r = await flow({ sub: two.sub, email: two.email });
  assert.deepEqual(Object.keys(r.body).sort(), ['mfa_required', 'mfa_token']);
  const sinceId = await maxAuditId(app.db);
  const done = await post('/api/auth/totp/verify', { mfa_token: r.body.mfa_token, code: authenticator.generate(two.secret) });
  assert.equal(done.status, 200, done.text);
  await waitForAuditRows(app.db, { sinceId, userId: two.id, actions: ['auth:login_success'] });
  const audit = await row("SELECT details FROM activity_log WHERE id > ? AND user_id = ? AND action = 'auth:login_success'", sinceId, two.id);
  assert.equal(audit.details, `${two.email} (signed in with Google)`);

  const gone = await seed('f-gone');
  await run('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?', gone.id);
  assert.deepEqual((await flow({ sub: gone.sub, email: gone.email })).body, { error: ACCOUNT_DEACTIVATED_MESSAGE });

  const sso = await seed('f-sso');
  await ssoOnlyOrg(sso.id);
  assert.equal((await flow({ sub: sso.sub, email: sso.email })).body.code, 'SSO_REQUIRED');

  const forced = await seed('f-forced', { provider: 'local', password: PASSWORD, googleId: newSub(), mustChange: 1 });
  const f = await flow({ sub: (await userRow(forced.id)).google_id, email: forced.email });
  assert.equal(f.status, 200, f.text);
  assert.equal(f.body.user.must_change_password, 1);
  assert.deepEqual((await browser().req('GET', '/api/auth/totp/status', undefined, { token: f.body.token })).body, { error: 'password_change_required' });
});

test('a first sign-in through the flow creates the account only while registration is on', async () => {
  const gmail = { sub: newSub(), email: newEmail('flow-new') };
  config.disableRegistration = true;
  try {
    assert.equal((await flow(gmail)).status, 403);
    assert.equal(await byEmail(gmail.email), undefined);
  } finally {
    config.disableRegistration = false;
  }
  assert.equal((await flow(gmail)).status, 200);
  assert.equal((await byEmail(gmail.email)).google_id, gmail.sub);
});

// ---------------------------------------------------------------- connect in Settings

async function ssoOnlyOrg(userId) {
  const o = crypto.randomUUID();
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status, sso_only) VALUES (?, ?, ?, 'enterprise', 'active', 1)", o, `${E} ${o}`, userId);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_admin')", o, userId);
  orgIds.push(o);
}
const session = (u, opts = {}) => generateToken({ id: u.id, email: u.email, role: 'user' }, null, { authMethod: 'password', ...opts });
async function connect(b, identity, body) {
  const c = await b.req('POST', '/api/auth/google/connect', body);
  if (c.status !== 200) return c;
  const cb = await b.req('GET', await atGoogle(c.body.url, identity));
  assert.equal(cb.location, '/app?google=connect#/settings');
  return b.req('POST', '/api/auth/google/connect/finish', {});
}

test('a password account connects Google after confirming the password, then uses both; and disconnects', async () => {
  const u = await seed('c-local', { provider: 'local', password: PASSWORD });
  const g = { sub: newSub(), email: 'a-different-address@gmail.com' };
  const b = browser();
  b.token = session(u);
  for (const body of [{}, { current_password: 'wrong' }]) {
    const r = await connect(b, g, body);
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'CURRENT_PASSWORD_INCORRECT');
  }
  assert.equal((await flow(g)).body.user?.id === u.id, false);
  // (that flow made a new account for the address; free the Google account again)
  await run('DELETE FROM users WHERE google_id = ?', g.sub);

  const sinceId = await maxAuditId(app.db);
  const r = await connect(b, g, { current_password: PASSWORD });
  assert.deepEqual(r.body, { google_connected: true });
  const audit = await row("SELECT details FROM activity_log WHERE id > ? AND user_id = ? AND action = 'account_linked_google'", sinceId, u.id);
  assert.equal(audit.details, `${u.email}, Google account: ${g.email}`);
  assert.equal((await userRow(u.id)).auth_provider, 'local');

  assert.equal((await flow(g)).body.user.id, u.id);
  assert.equal((await post('/api/auth/login', { identifier: u.email, password: PASSWORD })).status, 200);
  assert.equal((await b.req('GET', '/api/auth/me')).body.google_connected, true);
  assert.equal((await connect(b, g, { current_password: PASSWORD })).body.code, 'GOOGLE_ALREADY_CONNECTED');

  assert.equal((await b.req('POST', '/api/auth/google/disconnect', { current_password: 'wrong' })).status, 403);
  assert.deepEqual((await b.req('POST', '/api/auth/google/disconnect', { current_password: PASSWORD })).body, { google_connected: false });
  assert.equal((await userRow(u.id)).google_id, null);
  loginLimiter.recordSuccess(loginLimiter.accountKey(u), '127.0.0.1');
});

test('Microsoft and SCIM accounts connect Google after a recent sign-in', async () => {
  for (const sub of [newSub(), null]) {
    const u = await seed('c-ms', { provider: 'microsoft', sub });
    const g = { sub: newSub(), email: u.email };
    const b = browser();
    b.token = session(u, { authMethod: 'microsoft', issuedAtMs: Date.now() - 16 * 60 * 1000 });
    assert.equal((await connect(b, g, {})).body.code, 'RECENT_SIGN_IN_REQUIRED');
    b.token = session(u, { authMethod: 'microsoft' });
    assert.deepEqual((await connect(b, g, {})).body, { google_connected: true });
    assert.equal((await userRow(u.id)).auth_provider, 'microsoft');
    assert.equal((await flow(g)).body.user.id, u.id);
  }
});

test('connecting is refused: Google account in use, another user, unverified email, SSO-only, no session', async () => {
  const taken = await seed('c-taken');
  const u = await seed('c-refused', { provider: 'local', password: PASSWORD });
  const b = browser();
  b.token = session(u);
  assert.equal((await connect(b, { sub: taken.sub, email: u.email }, { current_password: PASSWORD })).body.code, 'GOOGLE_IN_USE');
  assert.equal((await connect(b, { sub: newSub(), email: u.email, email_verified: false }, { current_password: PASSWORD })).body.code, 'GOOGLE_EMAIL_UNVERIFIED');

  // Someone else signs in to BeamOS in the same browser before the connection finishes.
  const other = await seed('c-other', { provider: 'local', password: PASSWORD });
  const c = await b.req('POST', '/api/auth/google/connect', { current_password: PASSWORD });
  await b.req('GET', await atGoogle(c.body.url, { sub: newSub(), email: u.email }));
  assert.equal((await b.req('POST', '/api/auth/google/connect/finish', {}, { token: session(other) })).status, 400);

  // A result made for signing in can't connect.
  const s = await b.req('POST', '/api/auth/google/start');
  await b.req('GET', await atGoogle(s.body.url, { sub: newSub(), email: u.email }));
  assert.equal((await b.req('POST', '/api/auth/google/connect/finish', {})).status, 400);
  assert.equal((await b.req('POST', '/api/auth/google/connect', {}, { token: null })).status, 401);

  // SSO-only: a Microsoft session is the only kind such a member can hold.
  const sso = await seed('c-sso', { provider: 'microsoft' });
  await ssoOnlyOrg(sso.id);
  b.token = session(sso, { authMethod: 'microsoft' });
  assert.equal((await connect(b, { sub: newSub(), email: sso.email }, {})).body.code, 'SSO_REQUIRED');
  for (const x of [u, other, sso]) assert.equal((await userRow(x.id)).google_id, null);
});

test('an account created with Google cannot disconnect it', async () => {
  const u = await seed('c-only');
  const b = browser();
  b.token = session(u, { authMethod: 'google' });
  assert.equal((await b.req('POST', '/api/auth/google/disconnect', {})).body.code, 'GOOGLE_ONLY_SIGN_IN');
  assert.equal((await userRow(u.id)).google_id, u.sub);
});

test('upgrade: google_id is filled from older Google accounts, once, and not for others', async () => {
  const old = await seed('up-old', { googleId: null });
  const twin = await seed('up-twin', { googleId: null, sub: old.sub });
  await run('UPDATE users SET created_at = created_at - 1000 WHERE id = ?', old.id);
  const ms = await seed('up-ms', { provider: 'microsoft' });
  assert.equal(await backfillGoogleIds(app.db), 1);
  assert.equal((await userRow(old.id)).google_id, old.sub);
  assert.equal((await userRow(twin.id)).google_id, null);
  assert.equal((await userRow(ms.id)).google_id, null);
  assert.equal(await backfillGoogleIds(app.db), 0);
});

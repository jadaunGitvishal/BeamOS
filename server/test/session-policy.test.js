'use strict';

// Session rule (lib/session-policy.js): sign-in method claim, fixed session end, and
// SSO-only enforcement on existing sessions - over real HTTP against the real routes
// (helpers/inprocess-app.js) and real MySQL. Outbound identity calls are faked as in
// test/sso-only.test.js: Entra's JWKS URL, Graph /v1.0/me and Google's verifyIdToken.

const { testPhone } = require('./helpers/test-phone');
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const https = require('node:https');
const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const jose = require('jose');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { authenticator } = require('otplib');

const config = require('../config');
const { db, initDb } = require('../db/database');
const { sessionUser } = require('../middleware/auth');
const { sessionRefusal, closeRefusedSockets } = require('../lib/session-policy');
const { startInProcessApp } = require('./helpers/inprocess-app');
const otp = require('./helpers/otp');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const TENANT_ID = 'aaaaaaaa-6666-2222-3333-444444444444';
const CLIENT_ID = 'cccccccc-6666-2222-3333-444444444444';
const ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
const KID = 'session-policy-test-kid';
const PASSWORD = 'session-policy-pass-1';

let privateKey, jwksDoc;
const REAL_JWKS_URL = `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url === REAL_JWKS_URL) {
    return new Response(JSON.stringify(jwksDoc), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input, init);
};
const realHttpsGet = https.get;
let graphProfile = null;
https.get = function (options, cb) {
  if (options && options.hostname === 'graph.microsoft.com') {
    const resp = new PassThrough();
    process.nextTick(() => { cb(resp); resp.end(JSON.stringify(graphProfile)); });
    return { on() { return this; } };
  }
  return realHttpsGet.apply(this, arguments);
};
const realVerifyIdToken = OAuth2Client.prototype.verifyIdToken;
config.googleClientId = 'test-google-client'; // the route answers 404 without one
let googlePayload = null;
OAuth2Client.prototype.verifyIdToken = async function () {
  return { getPayload: () => ({ email_verified: true, ...googlePayload }) };
};

const saved = {
  ssoTenantId: config.ssoTenantId,
  entraTenantId: config.entraTenantId,
  microsoftClientId: config.microsoftClientId,
  entraRequireMfa: config.entraRequireMfa,
  ssoSessionHours: config.ssoSessionHours,
  otpSender: config.otpSender,
  otpDummyCode: config.otpDummyCode,
  otpDummyNumbers: config.otpDummyNumbers,
};
function configure({ tenant = '', hours = 0 } = {}) {
  config.ssoTenantId = tenant;
  config.entraTenantId = '';
  config.microsoftClientId = CLIENT_ID;
  config.entraRequireMfa = false;
  config.ssoSessionHours = hours;
}

function signIdToken(claims) {
  const now = Math.floor(Date.now() / 1000);
  return new jose.SignJWT({
    iss: ISSUER, aud: CLIENT_ID, tid: TENANT_ID, oid: crypto.randomUUID(), sub: 'pairwise',
    name: 'Session Policy', ver: '2.0', iat: now, nbf: now, exp: now + 3600, ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
    .sign(privateKey);
}

let app;
const cleanup = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function j(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${app.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
const claims = (token) => jwt.decode(token);
const me = (token) => j('GET', '/api/auth/me', { token });
const switchTo = (token, workspaceId) => j('POST', '/api/auth/switch-workspace', { token, body: { workspace_id: workspaceId } });
const policyPath = (orgId) => `/api/organizations/${orgId}/auth-policy`;

const email = (prefix) => `${prefix}-${randTag()}@sessionpolicy.local`;
async function registerUser(prefix) {
  const e = email(prefix);
  const r = await j('POST', '/api/auth/register', { body: { phone: testPhone(), email: e, password: PASSWORD, name: prefix, createOrg: true } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  cleanup.push(r.body.user.id);
  const ws = await app.db.prepare('SELECT organization_id FROM workspaces WHERE id = ?').get(r.body.current_workspace_id);
  return { id: r.body.user.id, email: e, token: r.body.token, workspaceId: r.body.current_workspace_id, orgId: ws.organization_id };
}
async function passwordLogin(u) {
  const r = await j('POST', '/api/auth/login', { body: { email: u.email, password: PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}
async function microsoftVerified(prefix, { hours = 0 } = {}) {
  configure({ tenant: TENANT_ID, hours });
  const e = email(prefix);
  const r = await j('POST', '/api/auth/microsoft', { body: { id_token: await signIdToken({ preferred_username: e }) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  cleanup.push(r.body.user.id);
  configure({ tenant: '' });
  return { id: r.body.user.id, email: e, token: r.body.token };
}
async function microsoftUnverified(prefix) {
  configure({ tenant: '' });
  const e = email(prefix);
  graphProfile = { id: `graph-${randTag()}`, mail: e, displayName: prefix };
  const r = await j('POST', '/api/auth/microsoft', { body: { access_token: 'graph-token' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  cleanup.push(r.body.user.id);
  return { id: r.body.user.id, email: e, token: r.body.token };
}
async function googleUser(prefix) {
  const e = email(prefix);
  googlePayload = { email: e, name: prefix, picture: '', sub: `google-${randTag()}` };
  const r = await j('POST', '/api/auth/google', { body: { credential: 'fake-google-credential' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  cleanup.push(r.body.user.id);
  return { id: r.body.user.id, email: e, token: r.body.token };
}
// A password user with TOTP, signed in through /login + /totp/verify.
async function totpUser(prefix) {
  const u = await registerUser(prefix);
  const setup = await j('POST', '/api/auth/totp/setup', { token: u.token, body: {} });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const enable = await j('POST', '/api/auth/totp/enable', { token: u.token, body: { code: authenticator.generate(setup.body.secret) } });
  assert.equal(enable.status, 200, JSON.stringify(enable.body));
  await app.db.prepare('UPDATE users SET totp_last_step = 0 WHERE id = ?').run(u.id);
  const step1 = await j('POST', '/api/auth/login', { body: { email: u.email, password: PASSWORD } });
  assert.ok(step1.body.mfa_token);
  const r = await j('POST', '/api/auth/totp/verify', { body: { mfa_token: step1.body.mfa_token, code: authenticator.generate(setup.body.secret) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ...u, token: r.body.token };
}
// A technician-only account in `orgId`, signed in with the field OTP.
async function technician(prefix, orgId) {
  const id = crypto.randomUUID();
  const phone = `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  await insertUser(app.db, { id, email: email(prefix), name: prefix, role: 'user', phone });
  cleanup.push(id);
  await app.db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'field_technician')").run(orgId, id);
  await otp.markVerified(app.db, id);
  otp.allowNumber(phone);
  const r = await otp.otpSignIn(app, phone, { field: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { id, phone, token: r.body.token };
}
// A token as issued before auth_method / sid existed.
const legacyToken = (u, workspaceId = null) =>
  jwt.sign({ id: u.id, email: u.email, role: 'user', current_workspace_id: workspaceId }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '7d' });
const recoveryToken = () =>
  jwt.sign({ id: `recovery-${randTag()}`, email: 'admin@localhost', role: 'admin', recovery: true, auth_method: 'recovery' }, config.jwtSecret, { expiresIn: '1h' });

const setSsoOnly = (orgId, on) => app.db.prepare('UPDATE organizations SET sso_only = ? WHERE id = ?').run(on ? 1 : 0, orgId);
const addWsMember = (wsId, userId, role = 'workspace_viewer') =>
  app.db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, userId, role);
const addOrgMember = (orgId, userId, role) =>
  app.db.prepare('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, ?)').run(orgId, userId, role);
const refusedAudit = (userId) =>
  app.db.prepare("SELECT details FROM activity_log WHERE action = 'auth:session_refused' AND user_id = ? ORDER BY id").all(userId);
const SSO_REQUIRED_401 = { code: 'SSO_REQUIRED', error: 'Your organization requires Microsoft sign-in. Sign in with Microsoft to continue.' };

// owner: org_owner of the organization under test (O, workspace W).
let owner, O, W;

test.before(async () => {
  const kp = await jose.generateKeyPair('RS256', { extractable: true });
  privateKey = kp.privateKey;
  jwksDoc = { keys: [{ ...(await jose.exportJWK(kp.publicKey)), kid: KID, use: 'sig', alg: 'RS256' }] };
  await initDb();
  otp.useDummyOtp();
  configure();
  app = await startInProcessApp({ only: ['/api/organizations'] });
  app.app.use('/api/field-auth', require('../routes/field-auth'));
  owner = await registerUser('spowner');
  O = owner.orgId;
  W = owner.workspaceId;
});

test.after(async () => {
  try {
    if (app) {
      Object.assign(config, saved);
      globalThis.fetch = realFetch;
      https.get = realHttpsGet;
      OAuth2Client.prototype.verifyIdToken = realVerifyIdToken;
      await setSsoOnly(O, false);
      await cleanupUsers(app.db, cleanup.reverse());
    }
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

test.beforeEach(async () => {
  configure();
  await setSsoOnly(O, false);
});

// ===================== sign-in methods =====================

test('each sign-in method records auth_method; in and out of an SSO-only org (SSO-only turned on mid-session)', async () => {
  const pw = await registerUser('sppw');
  pw.token = await passwordLogin(pw);
  const totp = await totpUser('sptotp');
  const google = await googleUser('spgoogle');
  const ms = await microsoftVerified('spms');
  const msu = await microsoftUnverified('spmsu');
  for (const u of [pw, totp, google, ms, msu]) await addWsMember(W, u.id);
  const tech = await technician('sptech', O);
  const plat = await registerUser('spplat');
  await app.db.prepare("UPDATE users SET role = 'platform_admin' WHERE id = ?").run(plat.id);
  await addWsMember(W, plat.id);
  plat.token = await passwordLogin(plat);

  const expected = {
    password: [pw, 'password'], totp: [totp, 'password'], google: [google, 'google'],
    microsoft: [ms, 'microsoft'], microsoft_unverified: [msu, 'microsoft_unverified'],
    field_otp: [tech, 'field_otp'], platform_admin: [plat, 'password'],
  };
  for (const [label, [u, method]] of Object.entries(expected)) {
    assert.equal(claims(u.token).auth_method, method, label);
    assert.ok(claims(u.token).sid, `${label}: sid`);
    assert.equal((await me(u.token)).status, 200, `${label}: allowed outside SSO-only`);
  }

  await setSsoOnly(O, true);
  for (const label of ['password', 'totp', 'google', 'microsoft_unverified']) {
    const r = await me(expected[label][0].token);
    assert.equal(r.status, 401, `${label}: refused in an SSO-only org`);
    assert.deepEqual(r.body, SSO_REQUIRED_401, label);
  }
  for (const label of ['microsoft', 'field_otp', 'platform_admin']) {
    assert.equal((await me(expected[label][0].token)).status, 200, `${label}: still allowed`);
  }
  // Recovery tokens are always allowed (they are platform-level, never in the DB).
  assert.equal(await sessionRefusal(app.db, { id: pw.id, role: 'user' }, claims(recoveryToken())), null);
  assert.equal(await sessionRefusal(app.db, { id: pw.id, role: 'user' }, { ...claims(pw.token), auth_method: 'recovery' }), null);

  // Back off: the same sessions work again.
  await setSsoOnly(O, false);
  assert.equal((await me(pw.token)).status, 200);
});

test('switch-workspace is refused for a refused session, and the rule covers sessionUser (screenshots, content files, socket)', async () => {
  const pw = await registerUser('spsu');
  await addWsMember(W, pw.id);
  const ms = await microsoftVerified('spsums');
  await addWsMember(W, ms.id);
  await setSsoOnly(O, true);

  const sw = await switchTo(pw.token, W);
  assert.equal(sw.status, 401);
  assert.equal(sw.body.code, 'SSO_REQUIRED');

  const refused = await sessionUser(pw.token);
  assert.equal(refused.user, null);
  assert.equal(refused.code, 'SSO_REQUIRED');
  const ok = await sessionUser(ms.token);
  assert.equal(ok.user.id, ms.id);
  assert.equal(ok.claims.auth_method, 'microsoft');
});

test('joining an SSO-only org mid-session ends a password session; leaving it restores it', async () => {
  const u = await registerUser('spjoin');
  await setSsoOnly(O, true);
  assert.equal((await me(u.token)).status, 200, 'not a member yet');
  await addWsMember(W, u.id);
  assert.equal((await me(u.token)).status, 401, 'refused once a member');
  await app.db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(W, u.id);
  assert.equal((await me(u.token)).status, 200, 'allowed again after leaving');
  // Through organization_members too.
  await addOrgMember(O, u.id, 'org_admin');
  assert.equal((await me(u.token)).status, 401);
});

test('a refused session is audited once, however often it is presented; a new session is audited again', async () => {
  const u = await registerUser('spaudit');
  await addWsMember(W, u.id);
  const second = await passwordLogin(u);
  await setSsoOnly(O, true);
  for (let i = 0; i < 4; i++) assert.equal((await me(u.token)).status, 401);
  assert.equal((await switchTo(u.token, W)).status, 401);
  await sessionUser(u.token);
  assert.deepEqual((await refusedAudit(u.id)).map((r) => r.details), ['SSO required (sign-in method: password)']);
  assert.equal((await me(second)).status, 401);
  assert.equal((await me(second)).status, 401);
  assert.equal((await refusedAudit(u.id)).length, 2, 'one row per session');
});

// ===================== tokens from before the claims =====================

test('old tokens: a password user\'s is refused in an SSO-only org, a technician\'s keeps working; switching keeps their own exp', async () => {
  const u = await registerUser('spold');
  await addWsMember(W, u.id);
  const old = legacyToken(u, u.workspaceId);
  assert.equal((await me(old)).status, 200, 'old token accepted outside SSO-only');

  // Switched: same exp, still no auth_method, the session id derived from the old token.
  await sleep(1100);
  const sw = await switchTo(old, W);
  assert.equal(sw.status, 200, JSON.stringify(sw.body));
  assert.equal(claims(sw.body.token).exp, claims(old).exp, 'keeps its own exp');
  assert.equal(claims(sw.body.token).auth_method, undefined);
  const sw2 = await switchTo(sw.body.token, u.workspaceId);
  assert.equal(claims(sw2.body.token).sid, claims(sw.body.token).sid, 'one session id across switches');

  await setSsoOnly(O, true);
  assert.equal((await me(old)).status, 401, 'old password token refused');
  assert.equal((await me(sw.body.token)).status, 401, 'and its switched copy');
  assert.equal((await refusedAudit(u.id)).length, 1, 'same session: audited once');

  const tech = await technician('spoldtech', O);
  const oldTech = legacyToken({ id: tech.id, email: null });
  assert.equal((await me(oldTech)).status, 200, 'technician session from before the deploy keeps working');
});

// ===================== fixed session end =====================

test('switching workspaces never extends a session (password and verified Microsoft)', async () => {
  const u = await registerUser('spfixed');
  const second = await addWorkspace(u.orgId);
  const end = claims(u.token).exp;
  let token = u.token;
  for (let i = 0; i < 3; i++) {
    await sleep(1100);
    const r = await switchTo(token, i % 2 ? u.workspaceId : second);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    token = r.body.token;
    const c = claims(token);
    assert.equal(c.exp, end, `switch ${i + 1}: same end`);
    assert.equal(c.auth_method, 'password');
    assert.equal(c.sid, claims(u.token).sid);
  }

  const ms = await microsoftVerified('spfixedms', { hours: 1 });
  const msEnd = claims(ms.token).exp;
  assert.ok(Math.abs(msEnd - (Math.floor(Date.now() / 1000) + 3600)) < 30, 'SSO_SESSION_HOURS fixed end');
  const msWs = (await me(ms.token)).body.current_workspace_id;
  await sleep(1100);
  const r = await switchTo(ms.token, msWs);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(claims(r.body.token).exp, msEnd);
  assert.equal(claims(r.body.token).auth_method, 'microsoft');
});

async function addWorkspace(orgId) {
  const id = crypto.randomUUID();
  await app.db.prepare('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)').run(id, orgId, `sp-ws-${randTag()}`);
  return id;
}

// ===================== open sockets =====================

test('turning SSO-only on closes the open sockets the rule now refuses', async () => {
  const pw = await registerUser('spsock');
  await addWsMember(W, pw.id);
  const ms = await microsoftVerified('spsockms');
  await addOrgMember(O, ms.id, 'org_admin');
  const outsider = await registerUser('spsockout');

  const sock = (u, role = 'user') => ({
    userId: u.id, userRole: role, sessionClaims: claims(u.token), closed: false, events: [],
    emit(ev, data) { this.events.push([ev, data]); },
    disconnect() { this.closed = true; },
  });
  const sockets = [sock(pw), sock(ms), sock(outsider)];
  const fakeIo = { of: (ns) => { assert.equal(ns, '/dashboard'); return { sockets: new Map(sockets.map((s, i) => [String(i), s])) }; } };
  app.app.set('io', fakeIo);
  try {
    configure({ tenant: TENANT_ID });
    const r = await j('PATCH', policyPath(O), { token: ms.token, body: { sso_only: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  } finally {
    app.app.set('io', null);
  }
  assert.equal(sockets[0].closed, true, 'password member: closed');
  assert.deepEqual(sockets[0].events, [['session:ended', SSO_REQUIRED_401]]);
  assert.equal(sockets[1].closed, false, 'verified Microsoft session: kept');
  assert.equal(sockets[2].closed, false, 'not a member: kept');
  assert.equal(await closeRefusedSockets(null, app.db), 0, 'no io: nothing to do');
});

test('enabling SSO-only needs a verified Microsoft session (not just a Microsoft-linked account)', async () => {
  const ms = await microsoftVerified('spguard');
  await addOrgMember(O, ms.id, 'org_admin');
  configure({ tenant: TENANT_ID });
  // The same account, signed in some other way (an old token): not enough.
  const old = jwt.sign({ id: ms.id, email: ms.email, role: 'user' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
  assert.equal((await j('GET', policyPath(O), { token: old })).body.caller_can_enable, false);
  assert.equal((await j('PATCH', policyPath(O), { token: old, body: { sso_only: true } })).status, 403);
  assert.equal((await j('GET', policyPath(O), { token: ms.token })).body.caller_can_enable, true);
});

// ===================== SSO_TENANT_ID unset while SSO-only is on =====================

test('SSO_TENANT_ID unset: an SSO-only member is refused at Microsoft sign-in (no session, no link)', async () => {
  const linked = await microsoftVerified('spunsetms'); // auth_provider = microsoft
  await addWsMember(W, linked.id);
  await setSsoOnly(O, true);
  configure({ tenant: '' });
  graphProfile = { id: `graph-${randTag()}`, mail: linked.email, displayName: 'x' };
  const r = await j('POST', '/api/auth/microsoft', { body: { access_token: 'graph-token' } });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'SSO_UNVERIFIED');
  assert.match(r.body.error, /Contact your administrator/);
  assert.equal(r.body.token, undefined);
  const row = await app.db.prepare('SELECT provider_id FROM users WHERE id = ?').get(linked.id);
  assert.notEqual(row.provider_id, graphProfile.id, 'provider id not replaced');
});

test('SSO_TENANT_ID unset: a previously verified session lasts until its fixed end', async () => {
  const ms = await microsoftVerified('spunsetlast', { hours: 1 });
  await addWsMember(W, ms.id);
  await setSsoOnly(O, true);
  configure({ tenant: '' });
  assert.equal((await me(ms.token)).status, 200);
  const sw = await switchTo(ms.token, W);
  assert.equal(sw.status, 200);
  assert.equal(claims(sw.body.token).exp, claims(ms.token).exp, 'same fixed end');
  // ...and not past it: the same session at its end is over.
  const ended = jwt.sign({ ...claims(ms.token), exp: Math.floor(Date.now() / 1000) - 1 }, config.jwtSecret, { algorithm: 'HS256' });
  assert.equal((await me(ended)).status, 401);
});

test('SSO_TENANT_ID unset: a platform admin can sign in with a password and turn SSO-only off', async () => {
  const plat = await registerUser('spunsetplat');
  await app.db.prepare("UPDATE users SET role = 'platform_admin' WHERE id = ?").run(plat.id);
  await addWsMember(W, plat.id);
  const member = await registerUser('spunsetmem');
  await addWsMember(W, member.id);
  await setSsoOnly(O, true);
  configure({ tenant: '' });
  const token = await passwordLogin(plat);
  assert.equal((await me(token)).status, 200);
  assert.equal((await j('POST', '/api/auth/login', { body: { email: member.email, password: PASSWORD } })).status, 403);
  const off = await j('PATCH', policyPath(O), { token, body: { sso_only: false } });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.sso_only, false);
  assert.equal((await j('POST', '/api/auth/login', { body: { email: member.email, password: PASSWORD } })).status, 200);
});

test('SSO_TENANT_ID unset: field technicians are unaffected', async () => {
  await setSsoOnly(O, true);
  configure({ tenant: '' });
  const tech = await technician('spunsettech', O);
  assert.equal(claims(tech.token).auth_method, 'field_otp');
  assert.equal((await me(tech.token)).status, 200);
});

test('SSO_TENANT_ID unset: organizations without SSO-only are unchanged', async () => {
  await setSsoOnly(O, true);
  configure({ tenant: '' });
  const other = await registerUser('spunsetother'); // own org, not SSO-only
  assert.equal((await me(await passwordLogin(other))).status, 200);
  const msu = await microsoftUnverified('spunsetmsu');
  assert.equal(claims(msu.token).auth_method, 'microsoft_unverified');
  assert.equal((await me(msu.token)).status, 200);
});

test('SSO_TENANT_ID unset: the warning goes to platform admins and the org\'s owners and admins only', async () => {
  const plat = await registerUser('spwarnplat');
  await app.db.prepare("UPDATE users SET role = 'platform_admin' WHERE id = ?").run(plat.id);
  const member = await registerUser('spwarnmem');
  await addWsMember(W, member.id);
  const ms = await microsoftVerified('spwarnms'); // a session the policy keeps, to read /me
  await addWsMember(W, ms.id);
  const platToken = await passwordLogin(plat);
  const ownerOrgs = async (t) => ((await me(t)).body.sso_unverified_organizations || []).map((o) => o.id);

  // SSO-only off: nobody is warned.
  assert.deepEqual(await ownerOrgs(platToken), []);
  await setSsoOnly(O, true);
  configure({ tenant: '' });
  assert.ok((await ownerOrgs(platToken)).includes(O), 'platform admin');
  const msOwner = await microsoftVerified('spwarnowner');
  await addOrgMember(O, msOwner.id, 'org_admin');
  configure({ tenant: '' });
  assert.deepEqual(await ownerOrgs(msOwner.token), [O], 'org admin with a verified session');
  assert.deepEqual(await ownerOrgs(ms.token), [], 'a member is not warned');
  // With SSO_TENANT_ID set there is nothing to warn about.
  configure({ tenant: TENANT_ID });
  assert.deepEqual(await ownerOrgs(platToken), []);
});

test('a field-OTP session is kept only while the user is technician-only', async () => {
  await setSsoOnly(O, true);
  const plain = await technician('sptechplain', O);
  const promoted = await technician('sptechadmin', O);
  const withWs = await technician('sptechws', O);
  for (const t of [plain, promoted, withWs]) assert.equal((await me(t.token)).status, 200, 'technician-only: allowed');

  await app.db.prepare("UPDATE organization_members SET role = 'org_admin' WHERE organization_id = ? AND user_id = ?").run(O, promoted.id);
  await addWsMember(W, withWs.id, 'workspace_viewer');
  for (const [label, t] of [['made org_admin', promoted], ['given a workspace role', withWs]]) {
    const r = await me(t.token);
    assert.equal(r.status, 401, label);
    assert.equal(r.body.code, 'SSO_REQUIRED', label);
  }
  assert.equal((await me(plain.token)).status, 200, 'an ordinary technician is not refused');
  // The same applies to a technician token from before auth_method existed.
  assert.equal((await me(legacyToken({ id: promoted.id, email: null }))).status, 401);
  assert.equal((await me(legacyToken({ id: plain.id, email: null }))).status, 200);
  // Outside an SSO-only organization nothing changes.
  await setSsoOnly(O, false);
  assert.equal((await me(promoted.token)).status, 200);
});

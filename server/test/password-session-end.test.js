'use strict';

// A password change ends sessions (users.sessions_valid_after, lib/session-policy.js):
//   - an admin's reset of another user's password (PUT /api/auth/users/:id/password)
//     ends every session that user holds and closes their open dashboard sockets;
//   - a user's own change (PUT /api/auth/me, including the forced first-login change)
//     ends their other sessions, and the current one continues with a replacement
//     token: same session id, sign-in method, workspace and fixed end.
// The password, the cut-off and the audit row are written in one transaction.
// API tokens are not sessions and keep working. Screenshot links minted from the
// replacement token (or a new sign-in) load; links from an ended session do not.
//
// Spawned real server.js (the screenshot route and the dashboard socket live there),
// plus an in-process app for the rollback tests (a failed audit write).

// Must load before services/activity.js (it wraps the audit write it exports).
const failAudit = require('./helpers/fail-audit-in-tx');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const ioClient = require('socket.io-client');
const config = require('../config');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startServer } = require('./helpers/spawn-server');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { cleanupUsers } = require('./helpers/disposable');
const { testPhone } = require('./helpers/test-phone');
const { waitForAuditRows, maxAuditId } = require('./helpers/wait-for-audit');

const P = 'PWS-' + crypto.randomBytes(4).toString('hex');
const E = P.toLowerCase();
const PASSWORD = 'pw-session-pass-1';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const SESSION_ENDED = { code: 'SESSION_ENDED', error: 'Your session has ended. Sign in again.' };
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

let srv;
let app; // in-process, for the rollback tests
const userIds = [];
const sockets = [];
let WS;
let ORG;
let DEV;
let admin;

let ipSeq = 0;
const freshIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;

async function call(method, p, { token, body, base = srv.base } = {}) {
  const headers = { 'x-forwarded-for': freshIp() };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const login = async (identifier, password = PASSWORD) => {
  const r = await call('POST', '/api/auth/login', { body: { identifier, password } });
  assert.equal(r.status, 200, `sign-in as ${identifier}: ${r.text}`);
  return r.body.token;
};

let seq = 0;
async function seedUser(key, { role = 'user', mustChange = 0, wsRole = 'workspace_admin' } = {}) {
  const u = { id: `${P}-${key}-${seq++}`, email: `${E}-${key}-${seq}@pw-session.test`, phone: testPhone(), role };
  await db.prepare(
    "INSERT INTO users (id, email, phone, name, password_hash, auth_provider, role, must_change_password) VALUES (?, ?, ?, ?, ?, 'local', ?, ?)",
  ).run(u.id, u.email, u.phone, key, HASH, role, mustChange);
  userIds.push(u.id);
  if (wsRole) await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(WS, u.id, wsRole);
  return u;
}

// An open dashboard socket for a session token; records session:ended and the close.
async function openSocket(token) {
  const s = ioClient(`${srv.base}/dashboard`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  const rec = { s, ended: null, closed: false };
  s.on('session:ended', (d) => { rec.ended = d; });
  s.on('disconnect', () => { rec.closed = true; });
  await new Promise((resolve, reject) => {
    s.once('connect', resolve);
    s.once('connect_error', (e) => reject(new Error(`socket refused: ${e.message}`)));
  });
  return rec;
}
async function waitFor(cond, ms = 5000) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}
// A second connect with a token: 'ok' or the refusal message.
async function socketConnects(token) {
  const s = ioClient(`${srv.base}/dashboard`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  return new Promise((resolve) => {
    s.once('connect', () => { resolve('ok'); s.close(); });
    s.once('connect_error', (e) => { resolve(e.message); s.close(); });
  });
}

const me = (token) => call('GET', '/api/auth/me', { token });
async function screenshotLink(token) {
  const r = await call('GET', `/api/devices/${DEV}`, { token });
  assert.equal(r.status, 200, `device page: ${r.text}`);
  assert.ok(r.body.screenshot_url, 'a signed link');
  return r.body.screenshot_url;
}
async function listLink(token) {
  const r = await call('GET', '/api/devices', { token });
  assert.equal(r.status, 200, `device list: ${r.text}`);
  return r.body.find((d) => d.id === DEV).screenshot_url;
}
const loadLink = async (link) => {
  const r = await fetch(srv.base + link);
  return r.status === 200 ? 200 : `${r.status} ${(await r.json()).code || ''}`.trim();
};
async function mintApiToken(sessionToken) {
  const r = await fetch(`${srv.base}/api/tokens`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sessionToken}`, 'X-Workspace-Id': WS, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `${P} token`, scope: 'read' }),
  });
  const body = await r.json();
  assert.equal(r.status, 201, JSON.stringify(body));
  return body.token;
}
const auditRows = (sinceId, action) =>
  db.prepare('SELECT user_id, details FROM activity_log WHERE id > ? AND action = ? ORDER BY id').all(sinceId, action);

test.before(async () => {
  srv = await startServer({ name: 'password-session-end', env: { JWT_SECRET: config.jwtSecret } });
  app = await startInProcessApp({ only: [] });
  const ownerId = `${P}-owner`;
  await db.prepare("INSERT INTO users (id, email, name, password_hash, auth_provider, role) VALUES (?, ?, 'owner', 'x', 'local', 'user')").run(ownerId, `${E}-owner@pw-session.test`);
  userIds.push(ownerId);
  ORG = crypto.randomUUID();
  await db.prepare("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')").run(ORG, `${P} org`, ownerId);
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')").run(ORG, ownerId);
  WS = crypto.randomUUID();
  await db.prepare('INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, ?, ?)').run(WS, ORG, `${P} ws`, ownerId);
  DEV = `${P}-dev`;
  await db.prepare("INSERT INTO devices (id, user_id, workspace_id, name, status, created_at) VALUES (?, NULL, ?, ?, 'offline', UNIX_TIMESTAMP())").run(DEV, WS, DEV);
  const dir = path.join(srv.dataDir, 'uploads', 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${P}.jpg`), JPEG);
  await db.prepare('INSERT INTO screenshots (device_id, filepath, captured_at) VALUES (?, ?, UNIX_TIMESTAMP())').run(DEV, `${P}.jpg`);
  admin = await seedUser('admin', { role: 'platform_admin', wsRole: null });
  admin.token = await login(admin.email);
});

test.after(async () => {
  for (const s of sockets) s.close();
  try {
    await db.prepare('DELETE FROM api_tokens WHERE name = ?').run(`${P} token`);
    await db.prepare('DELETE FROM screenshots WHERE device_id = ?').run(DEV);
    await db.prepare('DELETE FROM devices WHERE id = ?').run(DEV);
    await db.prepare('DELETE FROM workspace_members WHERE workspace_id = ?').run(WS);
    await db.prepare('DELETE FROM workspaces WHERE id = ?').run(WS);
    await db.prepare('DELETE FROM organization_members WHERE organization_id = ?').run(ORG);
    await db.prepare('DELETE FROM organizations WHERE id = ?').run(ORG);
    await cleanupUsers(db, [...userIds].reverse());
  } finally {
    if (srv) await srv.stop();
    if (app) await app.stop(); // also closes the shared db pool
  }
});

// ---------------- own password change ----------------

test('changing your own password ends your other sessions; this one continues with a replacement token', async () => {
  const u = await seedUser('self');
  const current = await login(u.email);
  const other = await login(u.phone); // a second sign-in (another browser), by mobile
  const apiToken = await mintApiToken(current);
  const currentSock = await openSocket(current);
  const otherSock = await openSocket(other);
  const oldLink = await screenshotLink(current);
  // Make the current session a switched one: the replacement keeps the switched token's claims.
  const sw = await call('POST', '/api/auth/switch-workspace', { token: current, body: { workspace_id: WS } });
  assert.equal(sw.status, 200, sw.text);
  const switched = sw.body.token;

  const since = await maxAuditId(db);
  const NEW = 'pw-session-new-1';
  const r = await call('PUT', '/api/auth/me', { token: switched, body: { current_password: PASSWORD, password: NEW } });
  assert.equal(r.status, 200, r.text);
  const replacement = r.body.token;
  assert.ok(replacement, 'a replacement token');
  assert.equal(r.body.email, u.email, 'the profile is still returned');

  // Same session: id, sign-in method, workspace and fixed end; issued after the cut-off.
  const before = jwt.decode(switched);
  const after = jwt.decode(replacement);
  assert.equal(after.sid, before.sid);
  assert.equal(after.auth_method, 'password');
  assert.equal(after.exp, before.exp, 'same fixed end');
  assert.equal(after.current_workspace_id, WS);
  const cutOff = Number((await db.prepare('SELECT sessions_valid_after FROM users WHERE id = ?').get(u.id)).sessions_valid_after);
  assert.ok(after.iat_ms > cutOff && before.iat_ms <= cutOff);

  // The other session, and this session's old tokens, are refused; the replacement works.
  for (const [label, t] of [['other sign-in', other], ['old token', current], ['old switched token', switched]]) {
    const x = await me(t);
    assert.equal(x.status, 401, label);
    assert.deepEqual(x.body, SESSION_ENDED, label);
  }
  assert.equal((await me(replacement)).status, 200);
  assert.equal((await call('GET', '/api/devices', { token: replacement })).status, 200);

  // Sockets: the other session's closes with the reason; this session's stays open.
  assert.ok(await waitFor(() => otherSock.closed), 'other socket closed');
  assert.deepEqual(otherSock.ended, SESSION_ENDED);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(currentSock.closed, false, 'current socket kept');
  assert.equal(currentSock.s.connected, true);
  assert.equal(await socketConnects(replacement), 'ok', 'a reconnect with the replacement token is accepted');
  assert.equal(await socketConnects(switched), 'SESSION_ENDED');

  // Screenshots: the old session's link is refused; links from the replacement load.
  assert.equal(await loadLink(oldLink), '401 SESSION_ENDED');
  assert.equal(await loadLink(await screenshotLink(replacement)), 200);
  assert.equal(await loadLink(await listLink(replacement)), 200);

  // API tokens are not sessions.
  assert.equal((await call('GET', '/api/devices', { token: apiToken })).status, 200);

  // The new password signs in; the old one does not.
  assert.equal((await call('POST', '/api/auth/login', { body: { identifier: u.email, password: PASSWORD } })).status, 401);
  await login(u.email, NEW);

  // One audit row, in the same transaction; never the password.
  await waitForAuditRows(db, { sinceId: since, actions: ['password_changed'] });
  const rows = await auditRows(since, 'password_changed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, u.id);
  assert.equal(rows[0].details, 'self, must_change_password cleared: false, other sessions ended');
  assert.ok(!rows[0].details.includes(NEW));
});

test('the forced first-login change (mobile sign-in) returns a replacement token that passes the gate', async () => {
  const u = await seedUser('forced', { mustChange: 1 });
  const temp = await login(u.phone);
  const other = await login(u.email);
  assert.equal((await call('GET', '/api/devices', { token: temp })).status, 403, 'gated before the change');
  const r = await call('PUT', '/api/auth/me', { token: temp, body: { current_password: PASSWORD, password: 'pw-session-new-2' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.must_change_password, 0);
  const replacement = r.body.token;
  assert.equal(jwt.decode(replacement).sid, jwt.decode(temp).sid);
  assert.equal((await call('GET', '/api/devices', { token: replacement })).status, 200, 'the gate is released');
  assert.deepEqual((await me(temp)).body, SESSION_ENDED);
  assert.deepEqual((await me(other)).body, SESSION_ENDED);
  assert.equal(await loadLink(await screenshotLink(replacement)), 200);
});

test('a refused change (wrong current password, short password) ends nothing and returns no token', async () => {
  const u = await seedUser('refused');
  const current = await login(u.email);
  const other = await login(u.phone);
  let r = await call('PUT', '/api/auth/me', { token: current, body: { current_password: 'not-the-password', password: 'pw-session-new-3' } });
  assert.equal(r.status, 403);
  r = await call('PUT', '/api/auth/me', { token: current, body: { current_password: PASSWORD, password: 'short' } });
  assert.equal(r.status, 400);
  r = await call('PUT', '/api/auth/me', { token: current, body: { name: 'Renamed' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.token, undefined, 'no password change, no token');
  assert.equal((await me(current)).status, 200);
  assert.equal((await me(other)).status, 200);
  assert.equal((await db.prepare('SELECT sessions_valid_after FROM users WHERE id = ?').get(u.id)).sessions_valid_after, null);
});

// ---------------- admin reset ----------------

for (const via of ['email', 'mobile']) {
  test(`an admin's password reset ends every session of a user signed in by ${via}, and closes their sockets`, async () => {
    const u = await seedUser(`reset-${via}`);
    const ident = via === 'email' ? u.email : u.phone;
    const s1 = await login(ident);
    const s2 = await login(ident);
    const apiToken = await mintApiToken(s1);
    const sock = await openSocket(s1);
    const oldLink = await screenshotLink(s1);
    const adminSock = await openSocket(admin.token);

    const since = await maxAuditId(db);
    const NEW = `pw-reset-${via}-1`;
    const r = await call('PUT', `/api/auth/users/${u.id}/password`, { token: admin.token, body: { password: NEW } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body, { success: true });

    for (const t of [s1, s2]) assert.deepEqual((await me(t)).body, SESSION_ENDED);
    assert.ok(await waitFor(() => sock.closed), 'socket closed');
    assert.deepEqual(sock.ended, SESSION_ENDED);
    assert.equal(await loadLink(oldLink), '401 SESSION_ENDED');
    assert.equal((await call('GET', '/api/devices', { token: apiToken })).status, 200, 'API token unaffected');

    // The admin is unaffected.
    assert.equal((await me(admin.token)).status, 200);
    assert.equal(adminSock.closed, false);

    // Signing in again with the new password: a working session whose screenshots load.
    assert.equal((await call('POST', '/api/auth/login', { body: { identifier: ident, password: PASSWORD } })).status, 401);
    const fresh = await login(ident, NEW);
    assert.equal((await me(fresh)).status, 200);
    assert.equal(await loadLink(await screenshotLink(fresh)), 200);
    assert.equal(await loadLink(await listLink(fresh)), 200);

    await waitForAuditRows(db, { sinceId: since, actions: ['password_reset_for_user'] });
    const rows = await auditRows(since, 'password_reset_for_user');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, admin.id);
    assert.equal(rows[0].details, `target: ${u.email}, sessions ended`);
  });
}

test('a user who was never reset and never changed their password is unaffected', async () => {
  const u = await seedUser('untouched');
  const t = await login(u.email);
  const other = await seedUser('changer');
  const ot = await login(other.email);
  assert.equal((await call('PUT', `/api/auth/users/${other.id}/password`, { token: admin.token, body: { password: 'pw-other-new-1' } })).status, 200);
  assert.equal((await call('PUT', '/api/auth/me', { token: await login(other.email, 'pw-other-new-1'), body: { current_password: 'pw-other-new-1', password: 'pw-other-new-2' } })).status, 200);
  assert.deepEqual((await me(ot)).body, SESSION_ENDED);
  assert.equal((await me(t)).status, 200);
  assert.equal(await loadLink(await screenshotLink(t)), 200);
});

// ---------------- one transaction ----------------

test('no audit row, no change: a failed audit write rolls back the password and the cut-off (both routes)', async () => {
  const u = await seedUser('rollback');
  const t = generateToken({ id: u.id, email: u.email, role: 'user' }, null, { authMethod: 'password' });
  const adminT = generateToken({ id: admin.id, email: admin.email, role: 'platform_admin' }, null, { authMethod: 'password' });
  const state = () => db.prepare('SELECT password_hash, sessions_valid_after FROM users WHERE id = ?').get(u.id);

  failAudit.failNextAuditInTx('password_reset_for_user');
  let r = await call('PUT', `/api/auth/users/${u.id}/password`, { base: app.base, token: adminT, body: { password: 'pw-rollback-1' } });
  assert.equal(r.status, 503, r.text);
  assert.equal(r.body.code, 'AUDIT_UNAVAILABLE');
  let s = await state();
  assert.equal(s.password_hash, HASH, 'password unchanged');
  assert.equal(s.sessions_valid_after, null, 'no sessions ended');

  failAudit.failNextAuditInTx('password_changed');
  r = await call('PUT', '/api/auth/me', { base: app.base, token: t, body: { current_password: PASSWORD, password: 'pw-rollback-2' } });
  assert.equal(r.status, 503, r.text);
  assert.equal(r.body.token, undefined);
  s = await state();
  assert.equal(s.password_hash, HASH, 'password unchanged');
  assert.equal(s.sessions_valid_after, null, 'no sessions ended');
  assert.equal((await call('GET', '/api/auth/me', { base: app.base, token: t })).status, 200, 'still signed in');
});

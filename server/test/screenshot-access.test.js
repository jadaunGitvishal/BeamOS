'use strict';

// GET /api/devices/:id/screenshot (server.js) and its signed URLs
// (lib/screenshot-url.js, minted by GET /api/devices and GET /api/devices/:id).
//
// The route is registered before the authenticated routers (an <img> tag cannot send
// an Authorization header), so it is exercised on a spawned real server.js. Access is
// the device's workspace read check, the same as GET /api/devices/:id:
//   no access -> 403, member / viewer / regional viewer in scope -> allowed,
//   regional viewer out of scope -> 403, device in no workspace -> 403.
// Credentials: Authorization header or a signed URL; ?token= is not accepted. A
// signed URL stands for the session it was issued from: it ends when that session is
// refused (deactivation, SSO-only) or the user loses workspace access.
// Signed URLs are refused (and not minted) when the server secret is empty or the
// documented placeholder.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const { db } = require('../db/database');
const jwt = require('jsonwebtoken');
const { generateToken } = require('../middleware/auth');
const { sessionIdOf, issuedAtMs } = require('../lib/session-policy');
const { startServer } = require('./helpers/spawn-server');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const shot = require('../lib/screenshot-url');

const P = `shot-${randTag()}`;
const PLACEHOLDER = 'set-a-long-random-string';
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
let srv;
const userIds = [];
const U = {};
const W = {};
const D = {};

async function mkUser(key) {
  const id = `${P}-${key}-${randTag()}`;
  const email = `${id}@x.local`;
  await insertUser(db, { id, email, name: id, password_hash: 'x', auth_provider: 'local', role: 'user' });
  userIds.push(id);
  U[key] = { id, email, token: generateToken({ id, email, role: 'user' }, null, { authMethod: 'password' }) };
  return U[key];
}
// The session a user's token stands for, as GET /api/devices passes it to the signer.
function sessionOf(u) {
  const c = jwt.decode(u.token);
  return { userId: c.id, sessionId: sessionIdOf(c), authMethod: c.auth_method || null, sessionExp: c.exp, sessionIssuedAt: issuedAtMs(c) };
}
const sign = (dev, u, opts) => shot.signScreenshotUrl(dev, sessionOf(u), opts);

const get = (p, headers = {}) => fetch(`${srv.base}${p}`, { headers });
const bearer = (u) => ({ authorization: `Bearer ${u.token}` });
const shotPath = (dev) => `/api/devices/${encodeURIComponent(dev)}/screenshot`;

test.before(async () => {
  srv = await startServer({ name: 'screenshot-access', env: { JWT_SECRET: config.jwtSecret } });

  const owner = await mkUser('owner');
  for (const k of ['member', 'viewer', 'rvIn', 'rvOut', 'outsider', 'gone']) await mkUser(k);

  const orgId = crypto.randomUUID();
  W.org = orgId;
  await db.prepare("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')").run(orgId, `${P} org`, owner.id);
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')").run(orgId, owner.id);
  const R = { in: crypto.randomUUID(), out: crypto.randomUUID() };
  for (const [k, id] of Object.entries(R)) {
    await db.prepare("INSERT INTO regions (id, organization_id, name, level) VALUES (?, ?, ?, 'territory')").run(id, orgId, `${P}-${k}`);
  }
  W.a = crypto.randomUUID();
  W.b = crypto.randomUUID();
  await db.prepare('INSERT INTO workspaces (id, organization_id, name, created_by, region_id) VALUES (?, ?, ?, ?, ?)').run(W.a, orgId, `${P} ws-a`, owner.id, R.in);
  await db.prepare('INSERT INTO workspaces (id, organization_id, name, created_by, region_id) VALUES (?, ?, ?, ?, ?)').run(W.b, orgId, `${P} ws-b`, owner.id, R.out);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_editor')").run(W.a, U.member.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')").run(W.a, U.viewer.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_editor')").run(W.a, U.gone.id);
  for (const [u, region] of [[U.rvIn, R.in], [U.rvOut, R.out]]) {
    await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'regional_viewer')").run(orgId, u.id);
    await db.prepare('INSERT INTO region_viewer_scopes (organization_id, user_id, region_id) VALUES (?, ?, ?)').run(orgId, u.id, region);
  }

  // Provisioned devices carry no user_id. D.shot has a screenshot on disk; D.none has none.
  D.shot = `${P}-dev-shot`;
  D.none = `${P}-dev-none`;
  D.loose = `${P}-dev-loose`;
  for (const [id, ws] of [[D.shot, W.a], [D.none, W.a], [D.loose, null]]) {
    await db.prepare("INSERT INTO devices (id, user_id, workspace_id, name, status, created_at) VALUES (?, NULL, ?, ?, 'offline', UNIX_TIMESTAMP())").run(id, ws, id);
  }
  const dir = path.join(srv.dataDir, 'uploads', 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  const file = `${P}.jpg`;
  fs.writeFileSync(path.join(dir, file), JPEG);
  await db.prepare('INSERT INTO screenshots (device_id, filepath, captured_at) VALUES (?, ?, UNIX_TIMESTAMP())').run(D.shot, file);
});

test.after(async () => {
  try {
    await db.prepare('DELETE FROM screenshots WHERE device_id LIKE ?').run(`${P}-%`);
    await db.prepare('DELETE FROM devices WHERE id LIKE ?').run(`${P}-%`);
    await cleanupUsers(db, [...userIds].reverse());
  } finally {
    if (srv) await srv.stop();
    await db.close();
  }
});

test('no credential -> 401; ?token= with a valid session token is not accepted', async () => {
  assert.equal((await get(shotPath(D.shot))).status, 401);
  const r = await get(`${shotPath(D.shot)}?token=${encodeURIComponent(U.member.token)}`);
  assert.equal(r.status, 401);
});

test('a token that has not finished sign-in (MFA pending) is refused', async () => {
  const { generateMfaPendingToken } = require('../middleware/auth');
  const r = await get(shotPath(D.shot), { authorization: `Bearer ${generateMfaPendingToken({ id: U.member.id })}` });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error, 'mfa_required');
});

test('workspace read access decides: member / viewer / regional viewer in scope allowed; others 403', async () => {
  for (const k of ['owner', 'member', 'viewer', 'rvIn']) {
    const r = await get(shotPath(D.shot), bearer(U[k]));
    assert.equal(r.status, 200, `${k}: ${r.status}`);
    assert.equal(r.headers.get('content-type'), 'image/jpeg');
  }
  for (const k of ['outsider', 'rvOut']) {
    const r = await get(shotPath(D.shot), bearer(U[k]));
    assert.equal(r.status, 403, `${k}: ${r.status}`);
  }
});

test('allowed caller, no screenshot yet -> 404; device in no workspace -> 403; unknown device -> 404', async () => {
  assert.equal((await get(shotPath(D.none), bearer(U.member))).status, 404);
  assert.equal((await get(shotPath(D.loose), bearer(U.member))).status, 403);
  assert.equal((await get(shotPath(`${P}-missing`), bearer(U.member))).status, 404);
});

test('device list and detail carry a signed screenshot_url that loads without a header', async () => {
  const token = generateToken({ id: U.member.id, email: U.member.email, role: 'user' }, W.a, { authMethod: 'password' });
  const list = await (await get('/api/devices', { authorization: `Bearer ${token}` })).json();
  const row = list.find((d) => d.id === D.shot);
  assert.ok(row && typeof row.screenshot_url === 'string', 'list row has screenshot_url');
  assert.match(row.screenshot_url, /^\/api\/devices\/[^?]+\/screenshot\?uid=.+&sid=.+&am=password&sx=\d+&iat=\d{13}&exp=\d+&sig=/);
  // The link carries no session token, and the session's sid only.
  assert.ok(!row.screenshot_url.includes(token.split('.')[1]), 'no session token in the URL');
  assert.ok(!/[?&]token=/.test(row.screenshot_url));
  assert.equal(new URL(row.screenshot_url, 'http://x').searchParams.get('sid'), jwt.decode(token).sid);
  assert.equal((await get(row.screenshot_url)).status, 200);

  const detail = await (await get(`/api/devices/${D.shot}`, { authorization: `Bearer ${token}` })).json();
  assert.equal((await get(detail.screenshot_url)).status, 200);
});

test('signed URL: expired, tampered, or for another device -> 401', async () => {
  const valid = sign(D.shot, U.member);
  assert.equal((await get(valid)).status, 200);

  const expired = sign(D.shot, U.member, { now: Date.now() - (shot.TTL_SECONDS + 5) * 1000 });
  assert.equal((await get(expired)).status, 401);

  const u = new URL(valid, 'http://x');
  u.searchParams.set('uid', U.owner.id); // signature no longer matches
  assert.equal((await get(`${u.pathname}${u.search}`)).status, 401);

  const other = new URL(sign(D.none, U.member), 'http://x');
  assert.equal((await get(`${shotPath(D.shot)}${other.search}`)).status, 401);

  // An expiry further ahead than any URL the server mints is refused too.
  const far = new URL(valid, 'http://x');
  far.searchParams.set('exp', String(Math.floor(Date.now() / 1000) + 86400));
  assert.equal((await get(`${far.pathname}${far.search}`)).status, 401);

  // The session's sign-in method or end can't be changed either.
  for (const [k, v] of [['am', 'microsoft'], ['sx', String(Math.floor(Date.now() / 1000) + 30 * 86400)], ['sid', 'another-session']]) {
    const t = new URL(valid, 'http://x');
    t.searchParams.set(k, v);
    assert.equal((await get(`${t.pathname}${t.search}`)).status, 401, k);
  }
  // A link never outlives its session.
  const ending = shot.signScreenshotUrl(D.shot, { ...sessionOf(U.member), sessionExp: Math.floor(Date.now() / 1000) + 30 });
  assert.ok(Number(new URL(ending, 'http://x').searchParams.get('exp')) <= Math.floor(Date.now() / 1000) + 30);
  const ended = new URL(shot.signScreenshotUrl(D.shot, { ...sessionOf(U.member), sessionExp: Math.floor(Date.now() / 1000) - 1 }), 'http://x');
  assert.equal((await get(`${ended.pathname}${ended.search}`)).status, 401, 'session already over');
});

test('signed URL re-checks its user: access removed -> 403, account deactivated -> 401', async () => {
  const url = sign(D.shot, U.gone);
  assert.equal((await get(url)).status, 200);
  await db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(W.a, U.gone.id);
  assert.equal((await get(url)).status, 403);

  const vurl = sign(D.shot, U.viewer);
  await db.prepare('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?').run(U.viewer.id);
  try {
    assert.equal((await get(vurl)).status, 401);
  } finally {
    await db.prepare('UPDATE users SET deactivated_at = NULL WHERE id = ?').run(U.viewer.id);
  }
});

test('signed URL stops working once the session is refused under SSO-only, and works again when it is lifted', async () => {
  const url = sign(D.shot, U.member);
  assert.equal((await get(url)).status, 200);
  await db.prepare('UPDATE organizations SET sso_only = 1 WHERE id = ?').run(W.org);
  try {
    const r = await get(url);
    assert.equal(r.status, 401);
    assert.equal((await r.json()).code, 'SSO_REQUIRED');
    // The header form gets the same answer.
    assert.equal((await get(shotPath(D.shot), bearer(U.member))).status, 401);
    // A verified Microsoft session of the same user keeps its link.
    const ms = { ...U.member, token: generateToken({ id: U.member.id, email: U.member.email, role: 'user' }, null, { authMethod: 'microsoft' }) };
    assert.equal((await get(sign(D.shot, ms))).status, 200);
  } finally {
    await db.prepare('UPDATE organizations SET sso_only = 0 WHERE id = ?').run(W.org);
  }
  assert.equal((await get(url)).status, 200);
});

// ------------------------------------------------------------------ two-factor reset
// A reset (lib/two-factor-reset.js) sets users.sessions_valid_after: sessions issued at
// or before it end, links included; sessions issued after it, and their links, work.

const { resetTwoFactor } = require('../lib/two-factor-reset');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A session token for u, issued now (a sign-in), in workspace ws.
const freshToken = (u, ws = W.a) => generateToken({ id: u.id, email: u.email, role: 'user' }, ws, { authMethod: 'password' });
// The signed link GET /api/devices mints for that session (server side).
async function listedLink(token) {
  const r = await get('/api/devices', { authorization: `Bearer ${token}` });
  assert.equal(r.status, 200, `device list: ${r.status}`);
  const row = (await r.json()).find((d) => d.id === D.shot);
  assert.ok(row && row.screenshot_url, 'a signed link');
  return row.screenshot_url;
}
async function detailLink(token) {
  const r = await get(`/api/devices/${D.shot}`, { authorization: `Bearer ${token}` });
  assert.equal(r.status, 200);
  return (await r.json()).screenshot_url;
}
async function resetUser(u) {
  await db.prepare("UPDATE users SET totp_enabled = 1, totp_secret_enc = 'x' WHERE id = ?").run(u.id);
  const out = await resetTwoFactor(db, { id: u.id }, { via: 'admin' });
  assert.equal(out.changed, true);
}
async function resetMember(key) {
  const u = await mkUser(key);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_editor')").run(W.a, u.id);
  return u;
}

test('after a two-factor reset, an old link is refused; after signing in again, a new link loads', async () => {
  const u = await resetMember('reset1');
  const before = freshToken(u);
  const oldList = await listedLink(before);
  const oldDetail = await detailLink(before);
  assert.equal((await get(oldList)).status, 200, 'loads before the reset');

  await resetUser(u);
  for (const link of [oldList, oldDetail]) {
    const r = await get(link);
    assert.equal(r.status, 401, 'old link refused');
    assert.equal((await r.json()).code, 'SESSION_ENDED');
  }
  assert.equal((await get(shotPath(D.shot), { authorization: `Bearer ${before}` })).status, 401, 'old session refused');

  await sleep(5);
  const after = freshToken(u); // signing in again
  const newList = await listedLink(after);
  const newDetail = await detailLink(after);
  assert.equal((await get(newList)).status, 200, 'new link from the device list loads');
  assert.equal((await get(newDetail)).status, 200, 'new link from the device page loads');
  assert.equal((await get(shotPath(D.shot), { authorization: `Bearer ${after}` })).status, 200);
});

test('a link whose issue time was changed is refused', async () => {
  const u = await resetMember('reset2');
  const link = await listedLink(freshToken(u));
  assert.equal((await get(link)).status, 200);
  const url = new URL(link, 'http://x');
  const iat = url.searchParams.get('iat');
  assert.match(iat, /^\d{13}$/, 'the link carries the session issue time (ms)');
  // Later (as if issued after a reset) or earlier: either way the signature fails.
  for (const v of [String(Number(iat) + 60000), String(Number(iat) - 1), '']) {
    const t = new URL(link, 'http://x');
    t.searchParams.set('iat', v);
    assert.equal((await get(`${t.pathname}${t.search}`)).status, 401, `iat=${v}`);
  }
  const gone = new URL(link, 'http://x');
  gone.searchParams.delete('iat');
  assert.equal((await get(`${gone.pathname}${gone.search}`)).status, 401, 'iat removed');
});

test('a session that switched workspace before the reset is still ended by it (and keeps its issue time)', async () => {
  const u = await resetMember('reset3');
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')").run(W.b, u.id);
  const first = freshToken(u, W.b);
  await sleep(5);
  const sw = await fetch(`${srv.base}/api/auth/switch-workspace`, {
    method: 'POST', headers: { authorization: `Bearer ${first}`, 'content-type': 'application/json' }, body: JSON.stringify({ workspace_id: W.a }),
  });
  assert.equal(sw.status, 200);
  const switched = (await sw.json()).token;
  assert.equal(jwt.decode(switched).iat_ms, jwt.decode(first).iat_ms, 'switching carries the issue time over');
  assert.equal(jwt.decode(switched).sid, jwt.decode(first).sid);
  const link = await listedLink(switched);
  assert.equal(new URL(link, 'http://x').searchParams.get('iat'), String(jwt.decode(first).iat_ms));
  assert.equal((await get(link)).status, 200);

  await resetUser(u);
  assert.equal((await get('/api/auth/me', { authorization: `Bearer ${switched}` })).status, 401);
  assert.equal((await get(link)).status, 401);
  // And it can't switch its way out after the reset.
  const again = await fetch(`${srv.base}/api/auth/switch-workspace`, {
    method: 'POST', headers: { authorization: `Bearer ${switched}`, 'content-type': 'application/json' }, body: JSON.stringify({ workspace_id: W.b }),
  });
  assert.equal(again.status, 401);
});

test('a token from before iat_ms: its link carries iat (seconds) in ms and works; a user never reset is unaffected', async () => {
  const u = await resetMember('reset4');
  const legacy = jwt.sign({ id: u.id, email: u.email, role: 'user', current_workspace_id: W.a, auth_method: 'password' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
  const link = await listedLink(legacy);
  assert.equal(new URL(link, 'http://x').searchParams.get('iat'), String(jwt.decode(legacy).iat * 1000));
  assert.equal((await get(link)).status, 200);
  assert.equal((await db.prepare('SELECT sessions_valid_after FROM users WHERE id = ?').get(u.id)).sessions_valid_after, null);
  // The long-standing member's links keep working too.
  assert.equal((await get(await listedLink(freshToken(U.member)))).status, 200);
  assert.equal((await get(await detailLink(freshToken(U.member)))).status, 200);
});

test('lib: signing is refused for an empty, unset or placeholder secret', () => {
  const session = { userId: 'u1', sessionId: 's1', authMethod: 'password', sessionExp: Math.floor(Date.now() / 1000) + 3600, sessionIssuedAt: 1798000000123 };
  for (const secret of ['', '   ', undefined, null, PLACEHOLDER]) {
    assert.equal(shot.secretUsable(secret), false, String(secret));
    assert.equal(shot.signScreenshotUrl('d1', session, { secret }), null, String(secret));
  }
  assert.equal(shot.signScreenshotUrl('d1', { ...session, sessionId: null }, { secret: 'a-real-secret' }), null, 'no session, no link');
  // A URL signed with the placeholder is not accepted under the placeholder either.
  const good = shot.signScreenshotUrl('d1', session, { secret: 'a-real-secret' });
  const q = Object.fromEntries(new URL(good, 'http://x').searchParams);
  assert.deepEqual(shot.verifyScreenshotSignature('d1', q, { secret: 'a-real-secret' }), { id: 'u1', sid: 's1', exp: session.sessionExp, iat_ms: 1798000000123, auth_method: 'password' });
  assert.equal(shot.signScreenshotUrl('d1', { ...session, sessionIssuedAt: undefined }, { secret: 'a-real-secret' }), null, 'no issue time, no link');
  assert.equal(shot.verifyScreenshotSignature('d1', q, { secret: PLACEHOLDER }), null);
  assert.equal(shot.verifyScreenshotSignature('d1', q, { secret: '' }), null);
});

test('server with the placeholder secret: warns at startup, mints no URLs, accepts none; the header still works', async () => {
  const weak = await startServer({ name: 'screenshot-placeholder', env: { JWT_SECRET: PLACEHOLDER } });
  try {
    await weak.waitForOutput(/signed screenshot URLs are disabled/, 10000);
    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ id: U.member.id, email: U.member.email, role: 'user', current_workspace_id: W.a }, PLACEHOLDER, { algorithm: 'HS256', expiresIn: '1h' });
    const list = await (await fetch(`${weak.base}/api/devices`, { headers: { authorization: `Bearer ${token}` } })).json();
    const row = list.find((d) => d.id === D.shot);
    assert.ok(row, 'device listed');
    assert.equal(row.screenshot_url, null);

    // A URL carrying a correct placeholder-keyed signature is still refused.
    const exp = Math.floor(Date.now() / 1000) + 60;
    const f = { uid: U.member.id, sid: 's1', am: 'password', sx: String(exp + 3600), exp: String(exp) };
    const key = crypto.createHmac('sha256', PLACEHOLDER).update('beamos:screenshot-url:v1').digest();
    const sig = crypto.createHmac('sha256', key).update(`${D.shot}.${f.uid}.${f.sid}.${f.am}.${f.sx}.${f.exp}`).digest('base64url');
    const placeholderSigned = `${shotPath(D.shot)}?${new URLSearchParams({ ...f, sig })}`;
    assert.equal((await fetch(`${weak.base}${placeholderSigned}`)).status, 401);

    assert.equal((await fetch(`${weak.base}${shotPath(D.shot)}`, { headers: { authorization: `Bearer ${token}` } })).status, 404,
      'header form passes the access check (this server has no screenshot file on disk)');
  } finally {
    await weak.stop();
  }
});

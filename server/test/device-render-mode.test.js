'use strict';

// Ref 38 - PUT /api/devices/:id/render-mode (Android rendering: 'legacy' | 'auto').
// Proves: only workspace admins (and org owner / platform admins) may change it; editors,
// platform_operator and viewers get 403 and nothing changes; an invalid value is 400;
// a change is stored, audited (device_render_mode_changed with old -> new), and pushed
// to an online device in the playlist payload; setting the same value again is a no-op
// with no audit row; the payload defaults to 'legacy'.
//
// In-process against the real MySQL database (test/helpers/inprocess-app.js), same
// pattern as device-command-route.test.js: a recording fake stands in for the app's 'io'.

const { readAudit } = require('./helpers/pii-rows');
const { testPhone } = require('./helpers/test-phone');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const { maxAuditId, waitForAuditRows } = require('./helpers/wait-for-audit');
const commandQueue = require('../lib/command-queue');
const { Server } = require('socket.io');
const setupDeviceSocket = require('../ws/deviceSocket');

let realIo; // only so ws/deviceSocket exports buildPlaylistPayload, as at server start

let base, db, stop, app;
const created = { userIds: [] };

const online = new Set();
const emitted = [];
const fakeIo = {
  of: (nsp) => {
    assert.equal(nsp, '/device');
    return {
      adapter: { rooms: { get: (id) => (online.has(id) ? new Set(['sock-' + id]) : undefined) } },
      to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }),
    };
  },
};

before(async () => {
  ({ app, base, db, stop } = await startInProcessApp({ only: ['/api/auth', '/api/devices'] }));
  realIo = new Server(require('node:http').createServer());
  setupDeviceSocket(realIo);
  app.set('io', fakeIo);
});
after(async () => {
  if (realIo) realIo.close();
  commandQueue._resetForTests();
  await cleanupUsers(db, created.userIds);
  await stop();
});
beforeEach(() => {
  online.clear();
  emitted.length = 0;
  commandQueue._resetForTests();
});

const jf = async (p, opts = {}) => { const r = await fetch(base + p, opts); let b = null; try { b = await r.json(); } catch { /* */ } return { status: r.status, body: b }; };
const reg = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) });
const put = (tok, body) => ({
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
  body: JSON.stringify(body),
});

let F;
async function fixture() {
  if (F) return F;
  const tag = randTag();
  const regUser = async (name) => (await jf('/api/auth/register', reg({ phone: testPhone(), email: `rendermode-${name}-${tag}@x.local`, password: 'Passw0rd123' }))).body;
  const owner = await regUser('owner');
  const others = {};
  for (const n of ['wsadmin', 'editor', 'viewer', 'platadmin', 'operator']) others[n] = await regUser(n);
  created.userIds.push(...Object.values(others).map((u) => u.user.id), owner.user.id);
  const ws = owner.current_workspace_id;
  const member = (u, role) => db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(ws, u.user.id, role);
  await member(others.wsadmin, 'workspace_admin');
  await member(others.editor, 'workspace_editor');
  await member(others.viewer, 'workspace_viewer');
  await db.prepare("UPDATE users SET role = 'platform_admin' WHERE id = ?").run(others.platadmin.user.id);
  await db.prepare("UPDATE users SET role = 'platform_operator' WHERE id = ?").run(others.operator.user.id);
  const deviceId = 'rendermode-dev-' + tag;
  await db.prepare("INSERT INTO devices (id, name, status, workspace_id) VALUES (?, 'R', 'offline', ?)").run(deviceId, ws);
  const tok = { owner: owner.token };
  const ids = { owner: owner.user.id };
  for (const [n, u] of Object.entries(others)) { tok[n] = u.token; ids[n] = u.user.id; }
  F = { tok, ids, deviceId };
  return F;
}

const stored = async (deviceId) => (await db.prepare('SELECT render_mode FROM devices WHERE id = ?').get(deviceId)).render_mode;
const setMode = (tok, deviceId, render_mode) => jf(`/api/devices/${deviceId}/render-mode`, put(tok, { render_mode }));

test('a new device is legacy, in the row and in the playlist payload', async () => {
  const { deviceId } = await fixture();
  assert.equal(await stored(deviceId), 'legacy');
  const { buildPlaylistPayload, assemblePayload } = require('../ws/deviceSocket');
  assert.equal((await buildPlaylistPayload(deviceId)).render_mode, 'legacy');
  assert.equal(assemblePayload({ assignments: [] }).render_mode, 'legacy', 'preview payload defaults to legacy');
  assert.equal(assemblePayload({ assignments: [], render_mode: 'bogus' }).render_mode, 'legacy');
});

test('editor, platform_operator and viewer get 403; nothing changes or is pushed', async () => {
  const { tok, deviceId } = await fixture();
  online.add(deviceId);
  for (const who of ['editor', 'operator']) {
    const r = await setMode(tok[who], deviceId, 'auto');
    assert.equal(r.status, 403, who);
    assert.equal(r.body.error, 'Changing the rendering mode requires workspace admin access');
  }
  assert.equal((await setMode(tok.viewer, deviceId, 'auto')).status, 403, 'viewer');
  assert.equal(await stored(deviceId), 'legacy');
  assert.equal(emitted.length, 0);
});

test('an invalid value is rejected (400)', async () => {
  const { tok, deviceId } = await fixture();
  for (const v of [undefined, '', 'AUTO', 'surface', 1]) {
    const r = await setMode(tok.wsadmin, deviceId, v);
    assert.equal(r.status, 400, String(v));
  }
  assert.equal(await stored(deviceId), 'legacy');
});

test('workspace admin switches to auto: stored, audited, pushed to the online device', async () => {
  const { tok, ids, deviceId } = await fixture();
  online.add(deviceId);
  const sinceId = await maxAuditId(db);
  const r = await setMode(tok.wsadmin, deviceId, 'auto');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(r.body.delivered, true);
  assert.equal(await stored(deviceId), 'auto');
  const rows = await waitForAuditRows(db, { sinceId, userId: ids.wsadmin, actions: ['device_render_mode_changed'] });
  const [row] = await readAudit(db, 'id = ?', [rows[0].id]);
  assert.equal(row.details, 'render_mode: legacy -> auto');
  assert.equal(row.device_id, deviceId);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, 'device:playlist-update');
  assert.equal(emitted[0].data.render_mode, 'auto');

  // Same value again: no change, no audit row, no push.
  emitted.length = 0;
  const since2 = await maxAuditId(db);
  const again = await setMode(tok.wsadmin, deviceId, 'auto');
  assert.equal(again.status, 200);
  assert.equal(again.body.changed, false);
  assert.equal(emitted.length, 0);
  const extra = await db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE id > ? AND action = 'device_render_mode_changed' AND device_id = ?").get(since2, deviceId);
  assert.equal(Number(extra.n), 0);
});

test('org owner and platform_admin may switch it back; offline device is not emitted to', async () => {
  const { tok, deviceId } = await fixture();
  await db.prepare("UPDATE devices SET render_mode = 'auto' WHERE id = ?").run(deviceId);
  const r = await setMode(tok.owner, deviceId, 'legacy');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.delivered, false, 'offline: picked up on its next register');
  assert.equal(emitted.length, 0);
  assert.equal(await stored(deviceId), 'legacy');
  const p = await setMode(tok.platadmin, deviceId, 'auto');
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(await stored(deviceId), 'auto');
  await db.prepare("UPDATE devices SET render_mode = 'legacy' WHERE id = ?").run(deviceId);
});

'use strict';

// Saving a layout (routes/layouts.js PUT /:id): zones that stay keep their row, so playlist
// items and schedules keep their zone; removing a zone that has schedules needs a confirmation,
// also when the whole layout is deleted.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { insertUser } = require('./helpers/pii-rows');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const uid = `lzs-${randTag()}`;
const id = crypto.randomUUID;
const ws = id();
const own = { user_id: uid, workspace_id: ws };
let app, token, layout, left, right, playlist, device;

const insert = async (table, row) => {
  const r = await db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  return row.id || r.lastInsertRowid;
};
const all = (sql, ...p) => db.prepare(sql).all(...p);
async function call(method, url, body) {
  const r = await fetch(app.base + url, {
    method,
    headers: { authorization: `Bearer ${token}`, 'x-workspace-id': ws, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}
const zones = () => all('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order', layout);
const items = async () => (await all('SELECT zone_id FROM playlist_items WHERE playlist_id = ? ORDER BY sort_order', playlist)).map((r) => r.zone_id);
const schedules = async () => (await all('SELECT zone_id FROM schedules WHERE user_id = ? ORDER BY title', uid)).map((r) => r.zone_id);
const save = async (list, more) => call('PUT', `/api/layouts/${layout}`, { zones: list, ...more });

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/layouts'] });
  const email = `${uid}@x.local`;
  await insertUser(db, { id: uid, email, name: uid, password_hash: 'x', auth_provider: 'local', role: 'user' });
  token = generateToken({ id: uid, email, role: 'user' }, null);
  const org = await insert('organizations', { id: id(), name: uid, owner_user_id: uid, plan_id: 'enterprise', subscription_status: 'active' });
  await insert('organization_members', { organization_id: org, user_id: uid, role: 'org_owner' });
  await insert('workspaces', { id: ws, organization_id: org, name: uid, created_by: uid });
  await insert('workspace_members', { workspace_id: ws, user_id: uid, role: 'workspace_admin' });
});
// A layout with two zones; each has a playlist item, and the left one two schedules.
test.beforeEach(async () => {
  for (const t of ['schedules', 'devices', 'playlists', 'layouts', 'widgets']) await db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(uid);
  layout = await insert('layouts', { id: id(), ...own, name: 'L' });
  left = await insert('layout_zones', { id: id(), layout_id: layout, name: 'Left', width_percent: 50, sort_order: 0 });
  right = await insert('layout_zones', { id: id(), layout_id: layout, name: 'Right', x_percent: 50, width_percent: 50, sort_order: 1 });
  const widget = await insert('widgets', { id: id(), ...own, widget_type: 'clock', name: 'W', config: '{}' });
  playlist = await insert('playlists', { id: id(), ...own, name: 'P' });
  device = await insert('devices', { id: id(), ...own, name: 'D' });
  for (const [i, zone] of [left, right].entries()) await insert('playlist_items', { playlist_id: playlist, widget_id: widget, zone_id: zone, sort_order: i, duration_sec: 10 });
  for (const title of ['A', 'B']) await insert('schedules', { id: id(), ...own, device_id: device, playlist_id: playlist, zone_id: left, title, start_time: '2099-01-01T09:00', end_time: '2099-01-01T10:00' });
});
test.after(async () => {
  try { await cleanupUsers(db, [uid]); } finally { await app.stop(); }
});

test('a save without changes changes no zone, item or schedule', async () => {
  const before = await zones();
  const r = await save(before);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(await zones(), before);
  assert.deepEqual(await items(), [left, right]);
  assert.deepEqual(await schedules(), [left, left]);
});

test('a moved zone keeps its items and schedules', async () => {
  const [a, b] = await zones();
  assert.equal((await save([b, { ...a, x_percent: 12.5, name: 'Moved' }])).status, 200);
  const now = await zones();
  assert.deepEqual(now.map((z) => [z.id, z.x_percent, z.name]), [[right, 50, 'Right'], [left, 12.5, 'Moved']]);
  assert.deepEqual(await items(), [left, right]);
  assert.deepEqual(await schedules(), [left, left]);
});

test('an added zone gets an id, the others stay', async () => {
  const r = await save([...(await zones()), { id: null, name: 'New', x_percent: 10, y_percent: 10, width_percent: 30, height_percent: 30 }]);
  assert.equal(r.status, 200);
  assert.equal(r.json.zones.length, 3);
  assert.deepEqual(r.json.zones.map((z) => z.id).slice(0, 2), [left, right]);
  assert.ok(r.json.zones[2].id);
  assert.deepEqual(await items(), [left, right]);
  assert.deepEqual(await schedules(), [left, left]);
});

test('a removed zone without schedules is deleted; its item stays without a zone', async () => {
  const r = await save([(await zones())[0]]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual((await zones()).map((z) => z.id), [left]);
  assert.deepEqual(await items(), [left, null]);
  assert.deepEqual(await schedules(), [left, left]);
});

test('a removed zone with schedules is saved only with a confirmation of their number', async () => {
  const before = await zones();
  const wanted = [{ ...before[1], name: 'Changed' }];
  for (const more of [{}, { confirmed_schedules: 1 }, { confirmed_schedules: true }]) {
    const r = await save(wanted, { name: 'Renamed', ...more });
    assert.equal(r.status, 409, JSON.stringify(more));
    assert.deepEqual([r.json.code, r.json.schedules], ['ZONES_HAVE_SCHEDULES', 2]);
    assert.deepEqual(await zones(), before, 'nothing was saved');
    assert.equal((await all('SELECT name FROM layouts WHERE id = ?', layout))[0].name, 'L');
    assert.deepEqual(await schedules(), [left, left]);
  }
  assert.equal((await save(wanted, { confirmed_schedules: 2 })).status, 200);
  assert.deepEqual((await zones()).map((z) => [z.id, z.name]), [[right, 'Changed']]);
  assert.deepEqual(await schedules(), []);
  assert.deepEqual(await items(), [null, right]);
});

test('deleting one zone through its own address asks for the same confirmation', async () => {
  const url = `/api/layouts/${layout}/zones/${left}`;
  const r = await call('DELETE', url);
  assert.deepEqual([r.status, r.json.code, r.json.schedules], [409, 'ZONES_HAVE_SCHEDULES', 2]);
  assert.equal((await zones()).length, 2);
  assert.equal((await call('DELETE', `${url}?confirmed_schedules=2`)).status, 200);
  assert.deepEqual((await zones()).map((z) => z.id), [right]);
  assert.deepEqual(await schedules(), []);
});

test('deleting a layout whose zones have schedules needs a confirmation of their number', async () => {
  const url = `/api/layouts/${layout}`;
  const before = await zones();
  await insert('schedules', { id: id(), ...own, device_id: device, playlist_id: playlist, title: 'C', start_time: '2099-01-01T09:00', end_time: '2099-01-01T10:00' });
  for (const query of ['', '?confirmed_schedules=1', '?confirmed_schedules=x']) {
    const r = await call('DELETE', url + query);
    assert.deepEqual([r.status, r.json.code, r.json.schedules], [409, 'ZONES_HAVE_SCHEDULES', 2], query);
    assert.deepEqual(await zones(), before, 'nothing was deleted');
    assert.deepEqual(await schedules(), [left, left, null]);
  }
  assert.equal((await call('DELETE', `${url}?confirmed_schedules=2`)).status, 200);
  assert.deepEqual(await all('SELECT id FROM layouts WHERE id = ?', layout), []);
  assert.deepEqual(await zones(), []);
  assert.deepEqual(await schedules(), [null], 'a schedule without a zone stays');
  assert.deepEqual(await items(), [null, null]);
});

test('deleting a layout without schedules needs no confirmation', async () => {
  await db.prepare('DELETE FROM schedules WHERE user_id = ?').run(uid);
  assert.equal((await call('DELETE', `/api/layouts/${layout}`)).status, 200);
  assert.deepEqual(await zones(), []);
});

test('a zone id of another layout, or one sent twice, is refused', async () => {
  const other = await insert('layouts', { id: id(), ...own, name: 'Other' });
  const foreign = await insert('layout_zones', { id: id(), layout_id: other, name: 'Theirs' });
  const before = await zones();
  let r = await save([...before, { ...before[0], id: foreign }]);
  assert.deepEqual([r.status, r.json.error], [400, 'zone 3: its id belongs to another layout']);
  r = await save([before[0], before[0]]);
  assert.deepEqual([r.status, r.json.error], [400, 'zone 1: its id is used twice']);
  assert.deepEqual(await zones(), before);
  assert.equal((await all('SELECT layout_id, name FROM layout_zones WHERE id = ?', foreign))[0].layout_id, other);
});

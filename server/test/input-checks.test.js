'use strict';

// Create and update routes refuse a wrong value with a 400 that names the field, and write
// nothing. What the pages send (and values already stored) stays accepted.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { insertUser } = require('./helpers/pii-rows');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `inp-${randTag()}`;
const id = crypto.randomUUID;
const LONG = 'x'.repeat(256);
const users = [];
const F = {}; // the rows the cases change
let app, A, B;

const TABLES = ['content', 'content_folders', 'widgets', 'layouts', 'layout_zones', 'playlists', 'schedules', 'device_groups', 'video_walls', 'kiosk_pages', 'devices'];

async function mkUser(key) {
  const uid = `${P}-${key}`;
  const email = `${uid}@x.local`;
  await insertUser(db, { id: uid, email, name: uid, password_hash: 'x', auth_provider: 'local', role: 'user' });
  users.push(uid);
  const u = { id: uid, ws: id(), org: id(), token: generateToken({ id: uid, email, role: 'user' }, null) };
  await db.prepare("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')").run(u.org, uid, uid);
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')").run(u.org, uid);
  await db.prepare('INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, ?, ?)').run(u.ws, u.org, uid, uid);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')").run(u.ws, uid);
  return u;
}
const insert = async (table, row) => {
  const keys = Object.keys(row);
  await db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
  return row.id;
};
const one = (table, rowId) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(rowId);
const stored = async () => JSON.stringify(await Promise.all(TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all())));
async function call(method, url, body, u = A) {
  const r = await fetch(app.base + url, {
    method,
    headers: { authorization: `Bearer ${u.token}`, 'x-workspace-id': u.ws, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

// Every case: 400, a message that says what is wrong, no row added or changed.
async function refusesAll(cases) {
  const wrong = [];
  for (const [what, method, url, body, says] of cases) {
    const before = await stored();
    const r = await call(method, url, body);
    const same = (await stored()) === before;
    if (r.status !== 400 || !same || !says.test(r.json?.error || '')) {
      wrong.push(`${what}: ${r.status} ${JSON.stringify(r.json?.error)}${same ? '' : ', and it was written'}`);
    }
  }
  assert.deepEqual(wrong, []);
}
async function acceptsAll(cases) {
  const wrong = [];
  for (const [what, method, url, body] of cases) {
    const r = await call(method, url, body);
    if (r.status !== 200 && r.status !== 201) wrong.push(`${what}: ${r.status} ${JSON.stringify(r.json?.error)}`);
  }
  assert.deepEqual(wrong, []);
}

test.before(async () => {
  app = await startInProcessApp({
    only: ['/api/content', '/api/folders', '/api/widgets', '/api/layouts', '/api/playlists', '/api/schedules', '/api/groups', '/api/walls', '/api/kiosk', '/api/devices'],
  });
  A = await mkUser('a');
  B = await mkUser('b');
  const own = (u) => ({ id: id(), user_id: u.id, workspace_id: u.ws });
  F.content = await insert('content', { ...own(A), filename: 'a.png', filepath: 'a.png', mime_type: 'image/png', file_size: 1 });
  F.foreignContent = await insert('content', { ...own(B), filename: 'b.png', filepath: 'b.png', mime_type: 'image/png', file_size: 1 });
  F.sharedContent = await insert('content', { ...own(A), workspace_id: null, filename: 's.png', filepath: 's.png', mime_type: 'image/png', file_size: 1 });
  F.folder = await insert('content_folders', { ...own(A), name: 'folder' });
  F.widget = await insert('widgets', { ...own(A), widget_type: 'clock', name: 'w', config: '{}' });
  F.layout = await insert('layouts', { ...own(A), name: 'l' });
  F.zone = await insert('layout_zones', { id: id(), layout_id: F.layout, name: 'z', width_percent: 50 });
  F.playlist = await insert('playlists', { ...own(A), name: 'p' });
  F.foreignPlaylist = await insert('playlists', { ...own(B), name: 'p' });
  F.group = await insert('device_groups', { ...own(A), name: 'g' });
  F.wall = await insert('video_walls', { ...own(A), name: 'v' });
  F.kiosk = await insert('kiosk_pages', { ...own(A), name: 'k', config: '{}' });
  F.device = await insert('devices', { ...own(A), name: 'd' });
  F.schedule = await insert('schedules', { ...own(A), device_id: F.device, playlist_id: F.playlist, title: 's', start_time: '2099-01-05T09:00', end_time: '2099-01-05T10:00' });
});
test.after(async () => {
  await db.prepare('DELETE FROM content WHERE id = ?').run(F.sharedContent);
  await cleanupUsers(users);
  await app.stop();
});

test('content, folders and widgets refuse wrong values', async () => {
  await refusesAll([
    ['content name too long', 'PUT', `/api/content/${F.content}`, { filename: LONG }, /^filename is too long/],
    ['content name a number', 'PUT', `/api/content/${F.content}`, { filename: 123 }, /^filename must be text/],
    ['web address name too long', 'POST', '/api/content/remote', { url: 'https://example.com/a.png', name: LONG }, /^name is too long/],
    ['YouTube name an object', 'POST', '/api/content/youtube', { url: 'https://youtu.be/abcdefghijk', name: {} }, /^name must be text/],
    ['folder name an object', 'POST', '/api/folders', { name: { a: 1 } }, /^name must be text/],
    ['folder renamed to an object', 'PUT', `/api/folders/${F.folder}`, { name: { a: 1 } }, /^name must be text/],
    ['widget type', 'POST', '/api/widgets', { widget_type: 'nonsense', name: 'a' }, /^widget_type must be one of/],
    ['widget name too long', 'POST', '/api/widgets', { widget_type: 'clock', name: LONG }, /^name is too long/],
    ['widget name a list', 'POST', '/api/widgets', { widget_type: 'clock', name: ['a', 'b'] }, /^name must be text/],
    ['widget settings text', 'POST', '/api/widgets', { widget_type: 'clock', name: 'a', config: '{broken' }, /^config must be an object/],
    ['widget settings text, update', 'PUT', `/api/widgets/${F.widget}`, { name: 'new', config: '{broken' }, /^config must be an object/],
  ]);
});

test('layouts and zones refuse wrong values', async () => {
  const zone = (z) => ({ zones: [{ id: F.zone, name: 'z', x_percent: 0, y_percent: 0, width_percent: 50, height_percent: 100, ...z }] });
  await refusesAll([
    ['name too long', 'POST', '/api/layouts', { name: LONG }, /^name is too long/],
    ['width text', 'PUT', `/api/layouts/${F.layout}`, { width: 'wide' }, /^width must be a whole number/],
    ['width negative', 'PUT', `/api/layouts/${F.layout}`, { width: -5 }, /^width must be a whole number from 1/],
    ['new layout, height negative', 'POST', '/api/layouts', { name: 'a', height: -5 }, /^height must be a whole number from 1/],
    ['new layout, zone too wide', 'POST', '/api/layouts', { name: 'a', zones: [{ width_percent: 500 }] }, /^zone 1: width_percent must be/],
    ['new layout, zone not an object', 'POST', '/api/layouts', { name: 'a', zones: ['x'] }, /^zone 1: must be an object/],
    ['zone too wide', 'PUT', `/api/layouts/${F.layout}/zones/${F.zone}`, { width_percent: 500 }, /^width_percent must be a number/],
    ['zone position text', 'PUT', `/api/layouts/${F.layout}/zones/${F.zone}`, { x_percent: 'left' }, /^x_percent must be a number/],
    ['zone fit', 'PUT', `/api/layouts/${F.layout}/zones/${F.zone}`, { fit_mode: 'nonsense' }, /^fit_mode must be one of: contain, cover, fill/],
    ['added zone, fit', 'POST', `/api/layouts/${F.layout}/zones`, { fit_mode: 'nonsense' }, /^fit_mode must be one of/],
    ['editor save, zone fit', 'PUT', `/api/layouts/${F.layout}`, { name: 'new', ...zone({ fit_mode: 'nonsense' }) }, /^zone 1: fit_mode must be one of/],
    ['editor save, zone width 0', 'PUT', `/api/layouts/${F.layout}`, zone({ width_percent: 0 }), /^zone 1: width_percent must be a number above 0/],
    ['editor save, zone type', 'PUT', `/api/layouts/${F.layout}`, zone({ zone_type: 'nonsense' }), /^zone 1: zone_type must be one of/],
  ]);
});

test('playlists, groups, video walls and kiosk pages refuse wrong values', async () => {
  await refusesAll([
    ['playlist name too long', 'POST', '/api/playlists', { name: LONG }, /^name is too long/],
    ['playlist name a number', 'POST', '/api/playlists', { name: 5 }, /^name must be text/],
    ['playlist renamed to a number', 'PUT', `/api/playlists/${F.playlist}`, { name: 5 }, /^name must be text/],
    ['playlist description a number', 'PUT', `/api/playlists/${F.playlist}`, { description: 5 }, /^description must be text/],
    ['group name too long', 'POST', '/api/groups', { name: LONG }, /^name is too long/],
    ['group renamed too long', 'PUT', `/api/groups/${F.group}`, { name: LONG, color: '#000000' }, /^name is too long/],
    ['wall name too long', 'POST', '/api/walls', { name: LONG }, /^name is too long/],
    ['new wall, rows text', 'POST', '/api/walls', { name: 'a', grid_rows: 'many' }, /^grid_rows must be a whole number/],
    ['wall columns text', 'PUT', `/api/walls/${F.wall}`, { grid_cols: 'many' }, /^grid_cols must be a whole number/],
    ['wall columns -1', 'PUT', `/api/walls/${F.wall}`, { grid_cols: -1 }, /^grid_cols must be a whole number from 1/],
    ['wall gap -1', 'PUT', `/api/walls/${F.wall}`, { bezel_h_mm: -1 }, /^bezel_h_mm must be a number/],
    ['wall synchronisation', 'PUT', `/api/walls/${F.wall}`, { sync_mode: 'nonsense' }, /^sync_mode must be one of: leader/],
    ['kiosk name too long', 'POST', '/api/kiosk', { name: LONG }, /^name is too long/],
    ['kiosk renamed too long', 'PUT', `/api/kiosk/${F.kiosk}`, { name: LONG }, /^name is too long/],
    ['kiosk settings text', 'POST', '/api/kiosk', { name: 'a', config: 'x' }, /^config must be an object/],
  ]);
});

test('schedules refuse wrong values', async () => {
  const S = { device_id: F.device, playlist_id: F.playlist, start_time: '2099-01-05T09:00', end_time: '2099-01-05T10:00' };
  const repeat = /^recurrence must be a repeat rule/;
  await refusesAll([
    ['title too long', 'POST', '/api/schedules', { ...S, title: LONG }, /^title is too long/],
    ['priority text', 'POST', '/api/schedules', { ...S, priority: 'high' }, /^priority must be a whole number/],
    ['repeat rule', 'POST', '/api/schedules', { ...S, recurrence: 'EVERYDAY' }, repeat],
    ['repeat frequency', 'POST', '/api/schedules', { ...S, recurrence: 'FREQ=HOURLY' }, repeat],
    ['repeat day', 'POST', '/api/schedules', { ...S, recurrence: 'FREQ=WEEKLY;BYDAY=MO,XX' }, repeat],
    ['nothing to play', 'POST', '/api/schedules', { ...S, playlist_id: undefined }, /what to play/],
    ['changed to nothing to play', 'PUT', `/api/schedules/${F.schedule}`, { playlist_id: null }, /what to play/],
    ['changed priority text', 'PUT', `/api/schedules/${F.schedule}`, { priority: 'high' }, /^priority must be a whole number/],
    ['changed repeat rule', 'PUT', `/api/schedules/${F.schedule}`, { recurrence: 'EVERYDAY' }, repeat],
  ]);
});

test('displays refuse wrong values, content of another workspace, and fields that are not set here', async () => {
  const url = `/api/devices/${F.device}`;
  await refusesAll([
    ['name an object', 'PUT', url, { name: { a: 1 } }, /^name must be text/],
    ['name too long', 'PUT', url, { name: LONG }, /^name is too long/],
    ['orientation', 'PUT', url, { orientation: 'diagonal' }, /^orientation must be one of: landscape, portrait/],
    ['default content of another organization', 'PUT', url, { name: 'new', default_content_id: F.foreignContent }, /^default_content_id not found in this workspace/],
    ['default content of nobody', 'PUT', url, { default_content_id: 'nope' }, /^default_content_id not found in this workspace/],
    ['warranty date', 'PUT', url, { name: 'new', warranty_expiry_date: '2027-13-45' }, /cannot be changed here: warranty_expiry_date/],
    ['playlist', 'PUT', url, { playlist_id: F.foreignPlaylist }, /cannot be changed here: playlist_id/],
  ]);
});

test('what the pages send is accepted', async () => {
  const S = { device_id: F.device, content_id: null, layout_id: null, title: '', start_time: '2099-02-05T09:00', end_time: '2099-02-05T10:00', timezone: 'UTC', priority: 0 };
  await acceptsAll([
    ...['clock', 'weather', 'rss', 'text', 'webpage', 'social', 'directory-board'].map((t) => [`widget ${t}`, 'POST', '/api/widgets', { widget_type: t, name: t, config: {} }]),
    ['content name of 255 characters', 'PUT', `/api/content/${F.content}`, { filename: '😀'.repeat(255) }],
    ['folder moved to the root', 'PUT', `/api/folders/${F.folder}`, { parent_id: null }],
    ['no repeat', 'POST', '/api/schedules', { ...S, playlist_id: F.playlist, recurrence: null }],
    ...['FREQ=DAILY', 'FREQ=WEEKLY', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'FREQ=WEEKLY;BYDAY=SA,SU', 'FREQ=MONTHLY;INTERVAL=2;COUNT=3'].map((r) => [r, 'POST', '/api/schedules', { ...S, playlist_id: F.playlist, recurrence: r }]),
    ['a layout only', 'POST', '/api/schedules', { ...S, playlist_id: null, layout_id: F.layout }],
    ['schedule switched off', 'PUT', `/api/schedules/${F.schedule}`, { enabled: 0 }],
    ['wall grid', 'PUT', `/api/walls/${F.wall}`, { grid_cols: 3, grid_rows: 1, bezel_h_mm: 0, bezel_v_mm: 5, player_x: -10, player_y: 0, player_width: 1920, player_height: 1080 }],
    ['wall without a playlist', 'PUT', `/api/walls/${F.wall}`, { playlist_id: null }],
    ['kiosk page', 'POST', '/api/kiosk', { name: 'k' }],
    ...['landscape', 'portrait', 'landscape-flipped', 'portrait-flipped'].map((o) => [`display ${o}`, 'PUT', `/api/devices/${F.device}`, { notes: '', orientation: o, fit_mode: 'contain', default_content_id: null }]),
    ['own default content', 'PUT', `/api/devices/${F.device}`, { default_content_id: F.content }],
    ['shared default content', 'PUT', `/api/devices/${F.device}`, { default_content_id: F.sharedContent }],
  ]);
  assert.equal((await one('devices', F.device)).default_content_id, F.sharedContent);
  const layout = (await call('PUT', `/api/layouts/${F.layout}`, { name: 'l', zones: [{ id: F.zone, name: 'z', x_percent: 66.7, y_percent: 0, width_percent: 33.3, height_percent: 100, z_index: 0, zone_type: 'widget', fit_mode: 'cover', background_color: '#000000', sort_order: 0 }] }));
  assert.equal(layout.status, 200, JSON.stringify(layout.json));
  assert.equal((await one('layout_zones', F.zone)).fit_mode, 'cover');
});

test('a value that is stored already does not block saving something else', async () => {
  await db.prepare("UPDATE devices SET orientation = 'old', default_content_id = ? WHERE id = ?").run(F.foreignContent, F.device);
  await db.prepare("UPDATE video_walls SET sync_mode = 'timecode' WHERE id = ?").run(F.wall);
  await db.prepare("UPDATE layout_zones SET fit_mode = 'old', width_percent = 120 WHERE id = ?").run(F.zone);
  await acceptsAll([
    ['display', 'PUT', `/api/devices/${F.device}`, { notes: 'changed', orientation: 'old', default_content_id: F.foreignContent }],
    ['wall', 'PUT', `/api/walls/${F.wall}`, { name: 'changed', sync_mode: 'timecode' }],
    ['layout', 'PUT', `/api/layouts/${F.layout}`, { name: 'changed', zones: [await one('layout_zones', F.zone)] }],
  ]);
  assert.equal((await one('devices', F.device)).notes, 'changed');
  assert.equal((await one('layouts', F.layout)).name, 'changed');
});

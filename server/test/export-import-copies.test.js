'use strict';

// Export and import of a user's data (routes/status.js), and copies of schedules and playlist
// items (device-groups.js, playlists.js, assignments.js): every row keeps its workspace, its
// settings and its time blocks, and an import says what it could not take over.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Content files of this test go to their own folder. Set before config is loaded.
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'beamos-import-test-'));
process.env.UPLOADS_DIR = uploads;
fs.mkdirSync(path.join(uploads, 'content'), { recursive: true });

const { insertUser } = require('./helpers/pii-rows');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `eic-${randTag()}`;
const T = 1700000000;
const id = crypto.randomUUID;
const users = [];
let app;
let A; // the exporting user
let n = 0;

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
  const r = await db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
  return row.id || r.lastInsertRowid;
};
const all = (sql, ...p) => db.prepare(sql).all(...p);
const one = (sql, ...p) => db.prepare(sql).get(...p);

async function call(method, url, u, body) {
  const form = body instanceof FormData;
  const r = await fetch(app.base + url, {
    method,
    headers: { authorization: `Bearer ${u.token}`, 'x-workspace-id': u.ws, ...(form ? {} : { 'content-type': 'application/json' }) },
    body: form ? body : body && JSON.stringify(body),
  });
  const buffer = Buffer.from(await r.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buffer.toString()); } catch { /* not JSON */ }
  return { status: r.status, json, buffer };
}
const importTo = async (body, u) => {
  u = u || await mkUser(`to${++n}`);
  const r = await call('POST', '/api/status/import', u, body);
  assert.equal(r.status, 200, r.buffer.toString());
  return { u, body: r.json };
};
const exported = async () => (await call('GET', '/api/status/export', A)).json;
const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k]]));

const DEVICE = { orientation: 'portrait', fit_mode: 'cover', render_mode: 'auto', timezone: 'Asia/Kolkata', notes: 'नीचे की दीवार', installed_at: '2026-01-02', warranty_expiry_date: '2028-01-02', sort_order: 4 };
const BLOCK = { active_days: '1,2,3', start_time: '09:00', end_time: '17:30', start_date: '2026-01-01', end_date: '2026-12-31', sort_order: 2 };
const WALL = { player_x: 1.5, player_y: 2, player_width: 300, player_height: 200 };
const TILE = { canvas_x: 5, canvas_y: 6, canvas_width: 70, canvas_height: 80 };
const JPEG = Buffer.from('the picture itself');
const THUMB = Buffer.from('the small preview');
const S = {}; // ids of the exported rows

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/status', '/api/groups', '/api/playlists', '/api/assignments', '/api/content'] });
  A = await mkUser('from');
  const own = { user_id: A.id, workspace_id: A.ws };
  S.outer = await insert('content_folders', { id: id(), ...own, name: 'Outer' });
  S.folder = await insert('content_folders', { id: id(), ...own, name: 'Inner', parent_id: S.outer });
  fs.writeFileSync(path.join(uploads, 'content', `${P}.jpg`), JPEG);
  fs.writeFileSync(path.join(uploads, 'content', `thumb_${P}.jpg`), THUMB);
  S.picture = await insert('content', { id: id(), ...own, filename: 'दुकान 🎉.jpg', filepath: `${P}.jpg`, thumbnail_path: `thumb_${P}.jpg`, mime_type: 'image/jpeg', file_size: JPEG.length, folder: 'old folder', folder_id: S.folder });
  S.youtube = await insert('content', { id: id(), ...own, filename: 'Clip', mime_type: 'video/youtube', remote_url: 'https://www.youtube.com/embed/abcdefghijk', thumbnail_path: 'https://img.youtube.com/vi/abcdefghijk/hqdefault.jpg' });
  S.widget = await insert('widgets', { id: id(), ...own, widget_type: 'clock', name: 'Clock', config: JSON.stringify({ background: `/api/content/${S.picture}/file` }) });
  S.kiosk = await insert('kiosk_pages', { id: id(), ...own, name: 'Kiosk', config: JSON.stringify({ logo: `/api/content/${S.picture}/thumbnail` }) });
  S.layout = await insert('layouts', { id: id(), ...own, name: 'Layout' });
  S.zone = await insert('layout_zones', { id: id(), layout_id: S.layout, name: 'Left', width_percent: 50 });
  S.playlist = await insert('playlists', { id: id(), ...own, name: 'Playlist', description: '' });
  S.item = await insert('playlist_items', { playlist_id: S.playlist, content_id: S.youtube, zone_id: S.zone, sort_order: 1, duration_sec: 20, muted: 1 });
  await insert('playlist_item_schedules', { id: id(), playlist_item_id: S.item, ...BLOCK });
  await insert('playlist_items', { playlist_id: S.playlist, widget_id: S.widget, sort_order: 2, duration_sec: 10 });
  assert.equal((await call('POST', `/api/playlists/${S.playlist}/publish`, A)).status, 200);
  S.wall = await insert('video_walls', { id: id(), ...own, name: 'Wall', grid_cols: 2, grid_rows: 1, playlist_id: S.playlist, ...WALL });
  S.device = await insert('devices', { id: id(), ...own, name: 'Display', ...DEVICE, playlist_id: S.playlist, layout_id: S.layout, default_content_id: S.picture, wall_id: S.wall });
  await db.prepare('UPDATE video_walls SET leader_device_id = ? WHERE id = ?').run(S.device, S.wall);
  await insert('video_wall_devices', { wall_id: S.wall, device_id: S.device, grid_col: 0, grid_row: 0, ...TILE });
  S.group = await insert('device_groups', { id: id(), ...own, name: 'Group', color: '#112233', playlist_id: S.playlist });
  await insert('device_group_members', { group_id: S.group, device_id: S.device });
  const when = { start_time: '2026-01-01T09:00', end_time: '2026-01-01T10:00' };
  S.schedule = await insert('schedules', { id: id(), ...own, title: 'Display schedule', device_id: S.device, playlist_id: S.playlist, zone_id: S.zone, ...when });
  S.groupSchedule = await insert('schedules', { id: id(), ...own, title: 'Group schedule', group_id: S.group, layout_id: S.layout, ...when });
  await insert('alert_configs', { id: id(), ...own, alert_type: 'offline', enabled: 1, config: '{"minutes":5}' });
});

test.after(async () => {
  try {
    if (app) await cleanupUsers(db, [...users].reverse());
  } finally {
    if (app) await app.stop(); else await db.close();
    fs.rmSync(uploads, { recursive: true, force: true });
  }
});

test('an export with media files is imported completely', async () => {
  const zip = (await call('GET', '/api/status/export?include_files=true', A)).buffer;
  const form = new FormData();
  form.append('file', new Blob([zip], { type: 'application/zip' }), 'export.zip');
  const { u, body } = await importTo(form);
  assert.deepEqual(body.not_imported, []);
  assert.equal(body.success, true);

  const rows = async (t) => all(`SELECT * FROM ${t} WHERE user_id = ?`, u.id);
  for (const t of ['devices', 'content', 'content_folders', 'widgets', 'layouts', 'playlists', 'schedules', 'video_walls', 'kiosk_pages', 'device_groups', 'alert_configs']) {
    const got = await rows(t);
    assert.ok(got.length > 0, `${t} imported`);
    for (const r of got) assert.equal(r.workspace_id, u.ws, `${t}.workspace_id`);
  }
  const [device] = await rows('devices');
  const [playlist] = await rows('playlists');
  const [layout] = await rows('layouts');
  const [group] = await rows('device_groups');
  const [wall] = await rows('video_walls');
  const content = await rows('content');
  const picture = content.find((c) => c.mime_type === 'image/jpeg');
  const youtube = content.find((c) => c.mime_type === 'video/youtube');
  const [zone] = await all('SELECT * FROM layout_zones WHERE layout_id = ?', layout.id);

  assert.deepEqual(pick(device, Object.keys(DEVICE)), DEVICE);
  assert.deepEqual(pick(device, ['playlist_id', 'layout_id', 'default_content_id', 'wall_id']), { playlist_id: playlist.id, layout_id: layout.id, default_content_id: picture.id, wall_id: wall.id });

  const folders = await rows('content_folders');
  const inner = folders.find((f) => f.name === 'Inner');
  assert.equal(picture.folder_id, inner.id);
  assert.equal(inner.parent_id, folders.find((f) => f.name === 'Outer').id);
  assert.equal(picture.folder, 'old folder');
  assert.equal(picture.filename, 'दुकान 🎉.jpg');
  // The file and its preview both end in .jpg and must not replace each other.
  assert.deepEqual(fs.readFileSync(path.join(uploads, 'content', picture.filepath)), JPEG);
  assert.deepEqual(fs.readFileSync(path.join(uploads, 'content', picture.thumbnail_path)), THUMB);
  assert.equal(youtube.thumbnail_path, 'https://img.youtube.com/vi/abcdefghijk/hqdefault.jpg');

  assert.equal(JSON.parse((await rows('widgets'))[0].config).background, `/api/content/${picture.id}/file`);
  assert.equal(JSON.parse((await rows('kiosk_pages'))[0].config).logo, `/api/content/${picture.id}/thumbnail`);

  const items = await all('SELECT * FROM playlist_items WHERE playlist_id = ? ORDER BY sort_order', playlist.id);
  assert.deepEqual(pick(items[0], ['content_id', 'zone_id', 'duration_sec', 'muted']), { content_id: youtube.id, zone_id: zone.id, duration_sec: 20, muted: 1 });
  assert.equal(items[1].muted, 0);
  const blocks = await all('SELECT * FROM playlist_item_schedules WHERE playlist_item_id = ?', items[0].id);
  assert.deepEqual(blocks.map((b) => pick(b, Object.keys(BLOCK))), [BLOCK]);

  // The published version is what displays play: the same items, with the new ids.
  assert.equal(playlist.status, 'published');
  const [source] = await all('SELECT published_snapshot FROM playlists WHERE id = ?', S.playlist);
  const newIds = { [S.youtube]: youtube.id, [S.zone]: zone.id, [S.widget]: (await rows('widgets'))[0].id, [S.picture]: picture.id };
  const wanted = Object.entries(newIds).reduce((s, [a, b]) => s.replaceAll(a, b), source.published_snapshot);
  assert.deepEqual(JSON.parse(playlist.published_snapshot), JSON.parse(wanted));

  assert.equal(group.playlist_id, playlist.id);
  assert.equal((await all('SELECT * FROM device_group_members WHERE group_id = ? AND device_id = ?', group.id, device.id)).length, 1);
  assert.deepEqual(pick(wall, Object.keys(WALL)), WALL);
  assert.deepEqual([wall.playlist_id, wall.leader_device_id], [playlist.id, device.id]);
  assert.deepEqual(pick((await all('SELECT * FROM video_wall_devices WHERE wall_id = ?', wall.id))[0], Object.keys(TILE)), TILE);

  const schedules = await rows('schedules');
  assert.equal(schedules.length, 2);
  const byTitle = (t) => schedules.find((s) => s.title === t);
  assert.deepEqual(pick(byTitle('Display schedule'), ['device_id', 'group_id', 'playlist_id', 'zone_id']), { device_id: device.id, group_id: null, playlist_id: playlist.id, zone_id: zone.id });
  assert.deepEqual(pick(byTitle('Group schedule'), ['device_id', 'group_id', 'layout_id']), { device_id: null, group_id: group.id, layout_id: layout.id });
});

test('an import that leaves something out says so', async () => {
  const data = await exported();
  data.device_groups = [];
  data.playlist_items[0].zone_id = 'not-in-the-file';
  const { body } = await importTo(data);
  assert.equal(body.success, false);
  const missing = Object.fromEntries(body.not_imported.map((m) => [m.what, m.count]));
  assert.equal(missing['media files'], 1, 'a JSON export has no files');
  assert.equal(missing.schedules, 1, 'the schedule of the missing group');
  assert.equal(missing['displays of groups'], 1);
  assert.equal(missing['zone of a playlist item'], 1);
});

test('the render mode of a display is imported only for someone who may change it', async () => {
  const data = await exported();
  assert.equal(data.devices[0].render_mode, 'auto');
  for (const [role, mode, listed] of [['workspace_editor', 'legacy', 1], ['workspace_admin', 'auto', undefined]]) {
    // A member of the workspace only: an organization owner may change everything.
    const member = await mkUser(role);
    await db.prepare('DELETE FROM organization_members WHERE user_id = ?').run(member.id);
    await db.prepare('UPDATE workspace_members SET role = ? WHERE user_id = ?').run(role, member.id);
    const { body } = await importTo(data, member);
    const device = await one('SELECT render_mode, fit_mode FROM devices WHERE user_id = ?', member.id);
    assert.deepEqual({ ...device }, { render_mode: mode, fit_mode: 'cover' }, role);
    const entry = body.not_imported.find((m) => m.what === 'render mode of a display');
    assert.equal(entry?.count, listed, role);
    if (listed) assert.equal(entry.reason, 'you may not change this');
  }
});

test('files of earlier versions still work and name what they do not hold', async () => {
  const data = await exported();
  delete data.revision;
  delete data.content_folders;
  delete data.playlist_item_schedules;
  for (const c of data.content) { delete c.folder_id; delete c.thumbnail_url; }
  for (const p of data.playlists) { delete p.status; delete p.published_snapshot; }
  for (const i of data.playlist_items) { delete i.id; delete i.zone_id; delete i.muted; }
  for (const g of data.device_groups) delete g.playlist_id;
  for (const d of data.devices) for (const k of [...Object.keys(DEVICE), 'playlist_id', 'layout_id', 'default_content_id']) delete d[k];
  const v2 = await importTo(data);
  assert.equal(v2.body.success, false);
  assert.ok(v2.body.not_imported.some((m) => /older version/.test(m.reason)));
  assert.deepEqual(v2.body.stats, { ...v2.body.stats, devices: 1, playlists: 1, schedules: 2, device_groups: 1 });
  const d = await one('SELECT * FROM devices WHERE user_id = ?', v2.u.id);
  assert.deepEqual(pick(d, ['orientation', 'fit_mode', 'render_mode', 'timezone']), { orientation: 'landscape', fit_mode: 'contain', render_mode: 'legacy', timezone: 'UTC' });

  const v1 = await importTo({
    format: 'screentinker-export-v1',
    devices: [{ id: 'd', name: 'Old display' }],
    content: [{ id: 'c', filename: 'Old', mime_type: 'video/youtube', remote_url: 'https://www.youtube.com/embed/abcdefghijk' }],
    assignments: [{ device_id: 'd', content_id: 'c', sort_order: 1, duration_sec: 15, muted: 1 }],
  });
  assert.equal(v1.body.success, true, JSON.stringify(v1.body.not_imported));
  const item = await one('SELECT i.* FROM playlist_items i JOIN devices d ON d.playlist_id = i.playlist_id WHERE d.user_id = ?', v1.u.id);
  assert.deepEqual(pick(item, ['duration_sec', 'muted']), { duration_sec: 15, muted: 1 });
});

test('the import page accepts the same files as the server', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../frontend/js/views/settings.js'), 'utf8');
  assert.match(page, /startsWith\("screentinker-export"\)/);
  assert.doesNotMatch(page, /BeamOS-export/);
});

test('uploaded file names are decoded once', async () => {
  for (const name of ['दुकान 🎉.png', 'Begrüßung.png', 'plain.png']) {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), name);
    const r = await call('POST', '/api/content', A, form);
    assert.equal(r.status, 201, r.buffer.toString());
    assert.equal((await one('SELECT filename FROM content WHERE id = ?', r.json.id)).filename, name);
  }
});

test('copies of playlist items keep mute and time blocks', async () => {
  const blocksOf = async (item) => (await all('SELECT * FROM playlist_item_schedules WHERE playlist_item_id = ?', item)).map((b) => pick(b, Object.keys(BLOCK)));
  const dup = await call('POST', `/api/playlists/${S.playlist}/items/${S.item}/duplicate`, A);
  assert.equal(dup.status, 201, dup.buffer.toString());
  const copy = await one('SELECT * FROM playlist_items WHERE playlist_id = ? ORDER BY id DESC LIMIT 1', S.playlist);
  assert.equal(copy.muted, 1);
  assert.deepEqual(await blocksOf(copy.id), [BLOCK]);

  const target = await insert('devices', { id: id(), user_id: A.id, workspace_id: A.ws, name: 'Target' });
  for (const replace of [false, true]) {
    const r = await call('POST', `/api/assignments/device/${S.device}/copy-to/${target}`, A, { replace });
    assert.equal(r.status, 200, r.buffer.toString());
    const items = await all('SELECT i.* FROM playlist_items i JOIN devices d ON d.playlist_id = i.playlist_id WHERE d.id = ? AND i.content_id = ?', target, S.youtube);
    assert.ok(items.length > 0);
    for (const i of items) {
      assert.equal(i.muted, 1);
      assert.deepEqual(await blocksOf(i.id), [BLOCK]);
    }
  }
});

test('schedules of a deleted group keep their workspace on the displays', async () => {
  const group = await insert('device_groups', { id: id(), user_id: A.id, workspace_id: A.ws, name: 'Leaving' });
  await insert('device_group_members', { group_id: group, device_id: S.device });
  await insert('schedules', { id: id(), user_id: A.id, workspace_id: A.ws, group_id: group, title: `${P} moved`, playlist_id: S.playlist, start_time: '2026-01-01T09:00', end_time: '2026-01-01T10:00' });
  assert.equal((await call('DELETE', `/api/groups/${group}`, A)).status, 200);
  const rows = await all('SELECT device_id, group_id, workspace_id FROM schedules WHERE title = ?', `${P} moved`);
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ device_id: S.device, group_id: null, workspace_id: A.ws }]);
});

test('set-missing-workspaces fills in only what is certain', async () => {
  const { setMissingWorkspaces } = require('../scripts/set-missing-workspaces');
  const B = await mkUser('other');
  const member = await mkUser('member');
  await db.prepare('DELETE FROM organization_members WHERE user_id = ?').run(member.id);
  const base = { user_id: A.id, start_time: '2026-01-01T09:00', end_time: '2026-01-01T10:00' };
  const foreign = await insert('playlists', { id: id(), user_id: B.id, workspace_id: B.ws, name: 'Other', description: '' });
  const sure = {
    schedules: await insert('schedules', { id: id(), ...base, device_id: S.device, playlist_id: S.playlist }),
    video_walls: await insert('video_walls', { id: id(), user_id: A.id, name: 'Lost wall' }),
    alert_configs: await insert('alert_configs', { id: id(), user_id: member.id, alert_type: 'offline', config: '{}' }),
  };
  await insert('video_wall_devices', { wall_id: sure.video_walls, device_id: S.device, grid_col: 0, grid_row: 0 });
  const unsure = {
    schedules: await insert('schedules', { id: id(), ...base, device_id: S.device, playlist_id: foreign }),
    video_walls: await insert('video_walls', { id: id(), user_id: A.id, name: 'Empty wall' }),
    alert_configs: await insert('alert_configs', { id: id(), user_id: B.id, alert_type: 'offline', config: '{}' }),
  };
  const ws = async (t, x) => (await one(`SELECT workspace_id FROM ${t} WHERE id = ?`, x)).workspace_id;

  const dry = await setMissingWorkspaces(db, { write: false });
  for (const t of Object.keys(sure)) {
    assert.ok(dry[t].missing >= 2 && dry[t].certain >= 1 && dry[t].changed === 0, t);
    assert.equal(await ws(t, sure[t]), null, 'a dry run changes nothing');
  }
  const wet = await setMissingWorkspaces(db, { write: true });
  for (const t of Object.keys(sure)) {
    assert.equal(await ws(t, sure[t]), t === 'alert_configs' ? member.ws : A.ws, t);
    assert.equal(await ws(t, unsure[t]), null, t);
    assert.ok(Object.values(wet[t].unclear).flat().includes(unsure[t]));
    await db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(unsure[t]);
  }
});

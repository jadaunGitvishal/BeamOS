'use strict';

// Ref 46 - how full-screen images and videos fit a display.
// - lib/fit-mode.js: which fit the payload carries (display setting, one-zone layout).
// - PUT /api/devices/:id { fit_mode }: who may, bad values, stored, pushed live.
// - PUT /api/layouts/:id: when an older one-zone layout starts using its zone's fit.
// - lib/player-fit.js: what the web player keeps and changes on screen.
// - uploads: EXIF orientation applied to width, height and thumbnail.
// Real MySQL, in-process routers (test/helpers/inprocess-app.js).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Server } = require('socket.io');
const sharp = require('sharp');
const { testPhone } = require('./helpers/test-phone');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const commandQueue = require('../lib/command-queue');
const setupDeviceSocket = require('../ws/deviceSocket');
const config = require('../config');
const { screenFit, importedUseZoneFit } = require('../lib/fit-mode');
const PlayerFit = require('../lib/player-fit');
const { describeUploadedFile } = require('../lib/content-ingest');

let base, db, stop, app, realIo;
const userIds = [];
const online = new Set();
const emitted = [];
const fakeIo = {
  of: () => ({
    adapter: { rooms: { get: (id) => (online.has(id) ? new Set(['s']) : undefined) } },
    to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }),
  }),
};
const jf = async (method, p, tok, body) => {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const payload = (id) => require('../ws/deviceSocket').buildPlaylistPayload(id);

let owner, viewer, editor, deviceId, ws;
before(async () => {
  ({ app, base, db, stop } = await startInProcessApp({ only: ['/api/auth', '/api/devices', '/api/layouts'] }));
  realIo = new Server(require('node:http').createServer());
  setupDeviceSocket(realIo); // exports buildPlaylistPayload, as at server start
  app.set('io', fakeIo);
  const tag = randTag();
  const regUser = async (n) => {
    const r = await jf('POST', '/api/auth/register', null, { phone: testPhone(), email: `fit-${n}-${tag}@x.local`, password: 'Passw0rd123' });
    userIds.push(r.body.user.id);
    return r.body;
  };
  viewer = await regUser('viewer');
  editor = await regUser('editor');
  owner = await regUser('owner');
  ws = owner.current_workspace_id;
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')").run(ws, viewer.user.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_editor')").run(ws, editor.user.id);
  deviceId = 'fit-dev-' + tag;
  await db.prepare("INSERT INTO devices (id, name, status, workspace_id) VALUES (?, 'F', 'offline', ?)").run(deviceId, ws);
});
after(async () => {
  if (realIo) realIo.close();
  commandQueue._resetForTests();
  await db.prepare('DELETE FROM devices WHERE id = ?').run(deviceId);
  await cleanupUsers(db, userIds);
  await stop();
});

const layoutOf = (use, ...fits) => ({ use_zone_fit: use, zones: fits.map((fit_mode) => ({ fit_mode })) });

test('screenFit: display setting, except a one-zone layout that uses its zone', () => {
  assert.equal(screenFit(undefined, null), 'contain');
  assert.equal(screenFit('bogus', null), 'contain');
  assert.equal(screenFit('cover', null), 'cover');
  assert.equal(screenFit('cover', layoutOf(1, 'fill')), 'fill');
  assert.equal(screenFit('cover', layoutOf(1, 'contain')), 'contain');
  assert.equal(screenFit('contain', layoutOf(0, 'cover')), 'contain', 'older layout: unchanged on screen');
  assert.equal(screenFit('fill', layoutOf(1, 'cover', 'cover')), 'fill', 'multi-zone: zones have their own');
});

test('an imported layout from an older export keeps its look', () => {
  const zones = [{ layout_id: 'a', fit_mode: 'cover' }, { layout_id: 'b', fit_mode: 'contain' }, { layout_id: 'c', fit_mode: 'cover' }, { layout_id: 'c', fit_mode: 'cover' }];
  assert.equal(importedUseZoneFit({ id: 'a' }, zones), 0);
  assert.equal(importedUseZoneFit({ id: 'b' }, zones), 1);
  assert.equal(importedUseZoneFit({ id: 'c' }, zones), 1);
  assert.equal(importedUseZoneFit({ id: 'a', use_zone_fit: 1 }, zones), 1);
});

test('fit_mode: default, bad values, viewer refused, editor allowed, pushed live', async () => {
  assert.equal((await payload(deviceId)).fit_mode, 'contain');
  for (const v of ['', 'COVER', 'zoom', null, 1]) {
    assert.equal((await jf('PUT', `/api/devices/${deviceId}`, owner.token, { fit_mode: v })).status, 400, String(v));
  }
  assert.equal((await jf('PUT', `/api/devices/${deviceId}`, viewer.token, { fit_mode: 'cover' })).status, 403);
  assert.equal((await payload(deviceId)).fit_mode, 'contain');

  online.add(deviceId);
  const r = await jf('PUT', `/api/devices/${deviceId}`, editor.token, { fit_mode: 'cover' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.fit_mode, 'cover');
  assert.deepEqual(emitted.map((e) => [e.room, e.event, e.data.fit_mode]), [[deviceId, 'device:playlist-update', 'cover']]);

  // Unchanged, or another field: nothing is pushed.
  emitted.length = 0;
  await jf('PUT', `/api/devices/${deviceId}`, owner.token, { fit_mode: 'cover' });
  await jf('PUT', `/api/devices/${deviceId}`, owner.token, { notes: 'x' });
  assert.equal(emitted.length, 0);
});

test('one-zone layouts: new ones use the zone fit, older ones only once it is chosen', async () => {
  const mk = async (fits) => (await jf('POST', '/api/layouts', owner.token, { name: 'L', zones: fits.map((fit_mode) => ({ fit_mode })) })).body;
  const show = async (id) => { await db.prepare('UPDATE devices SET layout_id = ? WHERE id = ?').run(id, deviceId); return (await payload(deviceId)).fit_mode; };
  const put = async (id, body) => (await jf('PUT', `/api/layouts/${id}`, owner.token, body)).body;
  // The display itself is on 'cover' from the test above.
  const l = await mk(['fill']);
  assert.equal(await show(l.id), 'fill');

  const older = async () => { const o = await mk(['fill']); await db.prepare('UPDATE layouts SET use_zone_fit = 0 WHERE id = ?').run(o.id); return o; };
  let o = await older();
  assert.equal(await show(o.id), 'cover');
  await put(o.id, { name: 'renamed', zones: o.zones });
  assert.equal(await show(o.id), 'cover', 'saving it without touching the fit changes nothing');
  const copy = (await jf('POST', `/api/layouts/${o.id}/duplicate`, owner.token, {})).body;
  assert.equal(await show(copy.id), 'cover', 'a copy looks like the original');
  await put(o.id, { zones: [{ ...o.zones[0], fit_mode: 'contain' }] });
  assert.equal(await show(o.id), 'contain', 'fit changed');

  o = await older();
  await put(o.id, { zones: o.zones, use_zone_fit: true });
  assert.equal(await show(o.id), 'fill', 'confirmed in the editor');

  o = await older();
  await jf('PUT', `/api/layouts/${o.id}/zones/${o.zones[0].id}`, owner.token, { name: 'Z' });
  assert.equal(await show(o.id), 'cover');
  await jf('PUT', `/api/layouts/${o.id}/zones/${o.zones[0].id}`, owner.token, { fit_mode: 'fill' });
  assert.equal(await show(o.id), 'fill', 'set through the zone route');
  await show(null);
});

test('web player: fit survives a restart and changes only full-screen media', () => {
  const store = new Map();
  const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) };
  assert.equal(PlayerFit.load(storage), 'contain', 'no cache yet (first start after the update)');
  PlayerFit.save(storage, 'cover');
  assert.equal(PlayerFit.load(storage), 'cover');
  assert.equal(PlayerFit.load({ getItem() { throw new Error('blocked'); } }), 'contain');
  const el = (tagName, children = []) => ({ tagName, children, style: { objectFit: 'contain' } });
  const zoneImg = el('IMG');
  const box = el('DIV', [el('VIDEO'), el('IMG'), el('IFRAME'), el('DIV', [zoneImg])]);
  PlayerFit.apply(box, 'fill');
  assert.deepEqual(box.children.map((c) => c.style.objectFit), ['fill', 'fill', 'contain', 'contain']);
  assert.equal(zoneImg.style.objectFit, 'contain');
  PlayerFit.apply(null, 'fill');
});

test('web player page: full screen uses the setting, walls stretch, zones keep their own', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'player', 'index.html'), 'utf8');
  assert.equal((html.match(/object-fit:\$\{screenFit\}/g) || []).length, 2);
  assert.equal((html.match(/"width:100%;height:100%;object-fit:fill/g) || []).length, 2);
  assert.equal((html.match(/object-fit:\$\{zone\.fit_mode \|\| "cover"\}/g) || []).length, 2);
  assert.match(html, /setScreenFit\(data\.fit_mode\)/);
  assert.match(html, /src="\/player\/player-fit\.js"/);
});

test('uploads: EXIF orientation applies to width, height and thumbnail', async () => {
  // Left half red as stored, 640x320.
  const stored = await sharp({ create: { width: 640, height: 320, channels: 3, background: '#0000ff' } })
    .composite([{ input: { create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }, left: 0, top: 0 }])
    .png().toBuffer();
  const isRed = ([r, , b]) => r > 200 && b < 60;
  // orientation -> [width, height, is the upright picture's top-left red?, bottom-left red?]
  const cases = { 1: [640, 320, true, true], 3: [640, 320, false, false], 6: [320, 640, true, false], 8: [320, 640, false, true] };
  for (const [orientation, [w, h, topLeft, bottomLeft]] of Object.entries(cases)) {
    const filename = `fit-exif-${randTag()}.jpg`;
    const file = { filename, path: path.join(config.contentDir, filename), mimetype: 'image/jpeg' };
    await sharp(stored).withMetadata({ orientation: Number(orientation) }).jpeg().toFile(file.path);
    let thumb;
    try {
      const d = await describeUploadedFile(file);
      thumb = path.join(config.contentDir, d.thumbnailPath);
      assert.deepEqual([d.width, d.height], [w, h], `orientation ${orientation}`);
      const { data, info } = await sharp(thumb).raw().toBuffer({ resolveWithObject: true });
      assert.deepEqual([info.width, info.height], [320, Math.round((320 * h) / w)], `thumbnail, orientation ${orientation}`);
      const px = (x, y) => { const i = (y * info.width + x) * info.channels; return [data[i], data[i + 1], data[i + 2]]; };
      assert.equal(isRed(px(20, 20)), topLeft, `top left, orientation ${orientation}`);
      assert.equal(isRed(px(20, info.height - 20)), bottomLeft, `bottom left, orientation ${orientation}`);
    } finally {
      fs.rmSync(file.path, { force: true });
      if (thumb) fs.rmSync(thumb, { force: true });
    }
  }
});

test('i18n: the fit texts exist in every language', () => {
  const dir = path.join(__dirname, '..', '..', 'frontend', 'js', 'i18n');
  const keys = ['device.form.fit_label', 'device.form.fit.contain', 'device.form.fit.cover', 'device.form.fit.fill', 'device.form.fit_hint', 'layout.fit_not_applied', 'layout.fit_apply'];
  for (const f of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const k of keys) assert.match(text, new RegExp(`['"]${k.replace(/\./g, '\\.')}['"]:`), `${f}: ${k}`);
  }
});

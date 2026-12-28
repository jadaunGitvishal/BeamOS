'use strict';

// "Replace file" (PUT /api/content/:id/replace):
//   - works straight after an upload in the same server process. On Windows, sharp's
//     file cache used to keep the uploaded image open, so the old file couldn't be
//     deleted (EPERM -> 500) until a restart. lib/sharp.js turns that cache off for
//     uploads and replacements alike.
//   - keeps the old file until the database points at the new one: if the update
//     fails, the item still has its old file and the new files are removed.
//   - live content: in the same transaction, the published versions that play the item
//     are pointed at the new file (only its file fields; draft changes stay unpublished),
//     and their displays are sent the update (queued for a display that is offline). The
//     old file is kept for config.contentReplaceGraceMs, then deleted.
// Real router in-process against the test DB; files go to config.contentDir and are
// removed again.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const config = require('../config');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers, cleanupDevices } = require('./helpers/disposable');
const commandQueue = require('../lib/command-queue');
const { Server } = require('socket.io');
const setupDeviceSocket = require('../ws/deviceSocket');

const P = `cr-${randTag()}`;
const ID = {
  user: `${P}-user`, org: `${P}-org`, ws: `${P}-ws`, ws2: `${P}-ws2`,
  live: `${P}-pl-live`, other: `${P}-pl-other`, otherWs: `${P}-pl-otherws`, draftOnly: `${P}-pl-draft`,
  dOnline: `${P}-d-online`, dOffline: `${P}-d-offline`, dOther: `${P}-d-other`,
};
const made = new Set(); // file names this test may have left in contentDir
let app;
let tok;
let realIo; // only so ws/deviceSocket exports buildPlaylistPayload, as at server start
// Stand-in for socket.io's /device namespace: dOnline and dOther are connected (have a
// room), dOffline is not. Records what is emitted to whom.
const sent = [];
const fakeNs = {
  adapter: { rooms: new Map() },
  to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }),
};

const onDisk = (name) => !!name && fs.existsSync(path.join(config.contentDir, name));
const png = (r, g, b) => sharp({ create: { width: 64, height: 48, channels: 3, background: { r, g, b } } }).png().toBuffer();

async function send(method, p, file) {
  const fd = new FormData();
  if (file) fd.append('file', new Blob([file.buf], { type: 'image/png' }), file.name);
  const res = await fetch(`${app.base}/api/content${p}`, { method, headers: { Authorization: `Bearer ${tok}` }, body: file ? fd : undefined });
  const body = await res.json().catch(() => null);
  if (body && body.filepath) made.add(body.filepath);
  if (body && body.thumbnail_path) made.add(body.thumbnail_path);
  return { status: res.status, body };
}
const row = (id) => db.prepare('SELECT filepath, thumbnail_path, width FROM content WHERE id = ?').get(id);

test.before(async () => {
  fs.mkdirSync(config.contentDir, { recursive: true });
  app = await startInProcessApp({ only: ['/api/content'] });
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await insertUser(db, { id: ID.user, email: `${P}@example.test`, role: 'user', password_hash: null, auth_provider: 'local' });
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'Workspace');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws2, ID.org, 'Second workspace');
  tok = generateToken({ id: ID.user, email: `${P}@example.test`, role: 'user' }, ID.ws);
  realIo = new Server(require('node:http').createServer());
  setupDeviceSocket(realIo);
  app.app.set('io', { of: () => fakeNs });
  fakeNs.adapter.rooms.set(ID.dOnline, new Set(['s1']));
  fakeNs.adapter.rooms.set(ID.dOther, new Set(['s2']));
  config.contentReplaceGraceMs = 0;
});

test.after(async () => {
  for (const name of made) { try { fs.unlinkSync(path.join(config.contentDir, name)); } catch { /* already gone */ } }
  commandQueue._resetForTests();
  if (realIo) realIo.close();
  if (setupDeviceSocket.__resetTimers) setupDeviceSocket.__resetTimers();
  try {
    if (app) await cleanupDevices(db, [ID.dOnline, ID.dOffline, ID.dOther]);
    if (app) await cleanupUsers(db, [ID.user]);
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

test('upload then replace in the same process: old file and thumbnail removed, new ones in place', async () => {
  const up = await send('POST', '', { name: 'first.png', buf: await png(0, 0, 255) });
  assert.equal(up.status, 201);
  const old = { file: up.body.filepath, thumb: up.body.thumbnail_path };
  assert.ok(onDisk(old.file) && onDisk(old.thumb), 'upload wrote the file and its thumbnail');
  assert.equal(sharp.cache().files.max, 0, 'sharp keeps no files open between calls');

  const rep = await send('PUT', `/${up.body.id}/replace`, { name: 'second.png', buf: await png(255, 128, 0) });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.notEqual(rep.body.filepath, old.file);
  assert.ok(onDisk(rep.body.filepath) && onDisk(rep.body.thumbnail_path), 'new file and thumbnail on disk');
  assert.ok(!onDisk(old.file) && !onDisk(old.thumb), 'old file and thumbnail removed');
  assert.equal((await row(up.body.id)).filepath, rep.body.filepath);

  // and the replaced item can be replaced again, and deleted, at once
  const again = await send('PUT', `/${up.body.id}/replace`, { name: 'third.png', buf: await png(0, 200, 0) });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.ok(!onDisk(rep.body.filepath), 'second file removed by the next replace');
  const del = await send('DELETE', `/${up.body.id}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.ok(!onDisk(again.body.filepath) && !onDisk(again.body.thumbnail_path), 'delete removed the files');
});

// Fixture for the live-content tests: X is played by a published playlist (with a draft
// change on top), and named in a playlist of another workspace; Y is a second item.
async function livePlaylists(x, y) {
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const item = (c, extra) => ({ content_id: c.id, widget_id: null, zone_id: null, filename: c.filename, mime_type: c.mime_type, filepath: c.filepath, file_size: c.file_size, content_duration: c.duration_sec, remote_url: null, ...extra });
  const liveSnap = [
    item(x, { sort_order: 0, duration_sec: 7, muted: 1, schedules: [{ days: [1, 2, 3], start: '09:00', end: '17:00', start_date: null, end_date: null }] }),
    item(y, { sort_order: 1, duration_sec: 5, muted: 0 }),
  ];
  const otherSnap = [item(y, { sort_order: 0, duration_sec: 5, muted: 0 })];
  const pl = (id, ws, status, snap) => run('INSERT INTO playlists (id, user_id, workspace_id, name, status, published_snapshot) VALUES (?, ?, ?, ?, ?, ?)', id, ID.user, ws, id, status, snap && JSON.stringify(snap));
  await pl(ID.live, ID.ws, 'draft', liveSnap); // published, with unpublished draft changes
  await pl(ID.other, ID.ws, 'published', otherSnap);
  await pl(ID.otherWs, ID.ws2, 'published', liveSnap); // other workspace: never touched
  await pl(ID.draftOnly, ID.ws, 'draft', null);
  // the draft of the live playlist: X has a new duration, and Y was removed
  await run('INSERT INTO playlist_items (playlist_id, content_id, sort_order, duration_sec) VALUES (?, ?, 0, 30)', ID.live, x.id);
  await run('INSERT INTO playlist_items (playlist_id, content_id, sort_order, duration_sec) VALUES (?, ?, 0, 5)', ID.draftOnly, x.id);
  const dev = (id, plId) => run("INSERT INTO devices (id, user_id, workspace_id, name, status, playlist_id) VALUES (?, ?, ?, ?, 'online', ?)", id, ID.user, ID.ws, id, plId);
  await dev(ID.dOnline, ID.live);
  await dev(ID.dOffline, ID.live);
  await dev(ID.dOther, ID.other);
}
const playlist = (id) => db.prepare('SELECT status, published_snapshot FROM playlists WHERE id = ?').get(id);
const draftItems = (id) => db.prepare('SELECT content_id, sort_order, duration_sec FROM playlist_items WHERE playlist_id = ? ORDER BY id').all(id);
async function dropLive() {
  await cleanupDevices(db, [ID.dOnline, ID.dOffline, ID.dOther]);
  for (const id of [ID.live, ID.other, ID.otherWs, ID.draftOnly]) await db.prepare('DELETE FROM playlists WHERE id = ?').run(id);
  commandQueue._resetForTests();
  sent.length = 0;
}

test('live content: the published versions that play it get the new file, and their displays are told', async () => {
  const x = (await send('POST', '', { name: 'live.png', buf: await png(0, 0, 255) })).body;
  const y = (await send('POST', '', { name: 'other.png', buf: await png(0, 255, 0) })).body;
  await livePlaylists(x, y);
  const before = { live: await playlist(ID.live), other: await playlist(ID.other), otherWs: await playlist(ID.otherWs), draftOnly: await playlist(ID.draftOnly) };
  const draftBefore = await draftItems(ID.live);
  config.contentReplaceGraceMs = 400;
  try {
    const rep = await send('PUT', `/${x.id}/replace`, { name: 'live-new.png', buf: await png(255, 0, 0) });
    assert.equal(rep.status, 200, JSON.stringify(rep.body));
    const n = rep.body;

    // the published version: only X's file fields changed
    const live = await playlist(ID.live);
    assert.equal(live.status, 'draft', 'still has its unpublished draft changes');
    const was = JSON.parse(before.live.published_snapshot);
    const now = JSON.parse(live.published_snapshot);
    assert.deepEqual(now[0], { ...was[0], filepath: n.filepath, mime_type: n.mime_type, file_size: n.file_size, content_duration: n.duration_sec });
    assert.notEqual(now[0].filepath, was[0].filepath);
    assert.deepEqual(now[1], was[1], 'the other item is untouched');
    assert.deepEqual(await draftItems(ID.live), draftBefore, 'draft not published or changed');
    assert.deepEqual(await playlist(ID.other), before.other, 'playlist without X untouched');
    assert.deepEqual(await playlist(ID.otherWs), before.otherWs, 'other workspace untouched');
    assert.deepEqual(await playlist(ID.draftOnly), before.draftOnly, 'never-published playlist untouched');

    // displays: the connected one got the new file, the offline one has it queued
    const updates = sent.filter((s) => s.event === 'device:playlist-update');
    assert.deepEqual(updates.map((s) => s.room), [ID.dOnline], 'only the display on that playlist that is connected');
    assert.equal(updates[0].payload.assignments.find((a) => a.content_id === x.id).filepath, n.filepath);
    assert.equal(commandQueue.getQueueDepth(ID.dOffline), 1, 'queued for the offline display');
    assert.equal(commandQueue.getQueueDepth(ID.dOther), 0);

    // the old file stays for the grace period (a display may still be fetching it), then goes
    assert.ok(!onDisk(x.thumbnail_path), 'old thumbnail removed at once');
    assert.ok(onDisk(x.filepath), 'old file kept for the grace period');
    assert.ok(onDisk(n.filepath));
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(!onDisk(x.filepath), 'old file removed after the grace period');
  } finally {
    config.contentReplaceGraceMs = 0;
    await dropLive();
  }
});

test('a failed database update keeps the old file, and removes the new one', async () => {
  const up = await send('POST', '', { name: 'keep.png', buf: await png(10, 20, 200) });
  assert.equal(up.status, 201);
  const y = (await send('POST', '', { name: 'keep-other.png', buf: await png(0, 255, 0) })).body;
  await livePlaylists(up.body, y);
  const before = await row(up.body.id);
  const liveBefore = await playlist(ID.live);
  const filesBefore = new Set(fs.readdirSync(config.contentDir));

  // fail the last statement of the transaction (the published version), after the
  // content row was already updated: both must roll back together
  const transaction = db.transaction;
  db.transaction = (fn) => transaction.call(db, (tx, ...a) => fn({
    ...tx,
    prepare: (sql) => {
      if (/^\s*UPDATE playlists SET published_snapshot/.test(sql)) throw new Error('simulated database failure');
      return tx.prepare(sql);
    },
  }, ...a));
  let rep;
  try {
    rep = await send('PUT', `/${up.body.id}/replace`, { name: 'lost.png', buf: await png(250, 0, 0) });
  } finally {
    db.transaction = transaction;
  }
  try {
    assert.equal(rep.status, 500);
    assert.deepEqual(await row(up.body.id), before, 'row unchanged');
    assert.deepEqual(await playlist(ID.live), liveBefore, 'published version unchanged');
    assert.equal(sent.length, 0, 'no display was told');
    assert.equal(commandQueue.getQueueDepth(ID.dOffline), 0);
  } finally {
    await dropLive();
  }
  assert.ok(onDisk(before.filepath) && onDisk(before.thumbnail_path), 'old file and thumbnail kept');
  const added = fs.readdirSync(config.contentDir).filter((f) => !filesBefore.has(f));
  for (const f of added) made.add(f);
  assert.deepEqual(added, [], 'the new file and its thumbnail were removed');
});

test('deleting content tells every display of its workspace, before the new playlists', async () => {
  const x = (await send('POST', '', { name: 'gone.png', buf: await png(0, 0, 255) })).body;
  const y = (await send('POST', '', { name: 'stays.png', buf: await png(0, 255, 0) })).body;
  await livePlaylists(x, y);
  try {
    assert.equal((await send('DELETE', `/${x.id}`)).status, 200);
    // dOther's playlist never had X, but it may still be playing an older playlist that did.
    const told = sent.filter((s) => s.event === 'device:content-removed');
    assert.deepEqual(told.map((s) => s.room).sort(), [ID.dOnline, ID.dOffline, ID.dOther].sort());
    assert.ok(told.every((s) => s.payload.content_id === x.id));
    const update = sent.findIndex((s) => s.event === 'device:playlist-update' && s.room === ID.dOnline);
    assert.ok(update > sent.findIndex((s) => s.event === 'device:content-removed' && s.room === ID.dOnline));
    assert.deepEqual(sent[update].payload.assignments.map((a) => a.content_id), [y.id]);
  } finally {
    await dropLive();
  }
});

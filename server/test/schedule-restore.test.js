'use strict';

// Scheduled playlists survive restarts (services/scheduler.js, lib/schedule-overrides.js).
// The playlist and layout to return to are saved in schedule_overrides in the same
// transaction that applies a schedule, and removed when the display is reverted.
// Pure planner cases first, then the scheduler against the test DB with a fixed clock
// (displays in India, schedules as IST wall-clock times). Fixtures are test-owned
// (sr- prefix) and removed with their user.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const { planScheduleState, wantedValues, assignDevice } = require('../lib/schedule-overrides');

// ---- the planner (pure) -----------------------------------------------------------

const dev = (playlist_id, layout_id = null) => ({ playlist_id, layout_id });
const saved = (o, a) => ({
  original_playlist_id: o[0], original_layout_id: o[1], applied_playlist_id: a[0], applied_layout_id: a[1],
});

test('planner: nothing to do without a saved row or a schedule to apply', () => {
  assert.equal(planScheduleState(dev('P0'), null, null), null);
  assert.equal(planScheduleState(dev('P0'), null, { id: 's', content_id: 'c' }), null, 'content-only schedule changes nothing here');
});

test('planner: applying saves the current playlist and layout to return to', () => {
  const plan = planScheduleState(dev('P0', 'L0'), null, { id: 's1', playlist_id: 'P1' });
  assert.deepEqual(plan.original, { playlist_id: 'P0', layout_id: 'L0' });
  assert.deepEqual(plan.applied, { playlist_id: 'P1', layout_id: null });
  assert.deepEqual(wantedValues(plan), { playlist_id: 'P1', layout_id: 'L0' });
});

test('planner: no active schedule returns to the saved values', () => {
  const plan = planScheduleState(dev('P1', 'L1'), saved(['P0', 'L0'], ['P1', 'L1']), null);
  assert.equal(plan.applied, null);
  assert.deepEqual(wantedValues(plan), { playlist_id: 'P0', layout_id: 'L0' });
});

test('planner: one schedule straight after another keeps the first original and drops fields the second does not set', () => {
  const plan = planScheduleState(dev('P1', 'L1'), saved(['P0', 'L0'], ['P1', 'L1']), { id: 'B', playlist_id: 'P2' });
  assert.deepEqual(plan.original, { playlist_id: 'P0', layout_id: 'L0' });
  assert.deepEqual(wantedValues(plan), { playlist_id: 'P2', layout_id: 'L0' });
});

test('planner: a change made around the scheduler becomes the value to return to', () => {
  // Overridden field changed by another path: adopted, the schedule is put back.
  let plan = planScheduleState(dev('PU', 'L0'), saved(['P0', 'L0'], ['P1', null]), { id: 's', playlist_id: 'P1' });
  assert.equal(plan.original.playlist_id, 'PU');
  assert.equal(wantedValues(plan).playlist_id, 'P1');
  // Field the schedule does not override, changed: adopted and left as is.
  plan = planScheduleState(dev('P1', 'LU'), saved(['P0', 'L0'], ['P1', null]), { id: 's', playlist_id: 'P1' });
  assert.equal(plan.original.layout_id, 'LU');
  assert.equal(wantedValues(plan).layout_id, 'LU');
});

test('planner: the scheduled playlist deleted mid-schedule (display emptied) still returns to the original', () => {
  const plan = planScheduleState(dev(null, 'L0'), saved(['P0', 'L0'], ['P1', null]), { id: 's', playlist_id: null });
  assert.equal(plan.applied, null, 'the schedule no longer sets anything');
  assert.deepEqual(wantedValues(plan), { playlist_id: 'P0', layout_id: 'L0' });
});

// ---- the scheduler against the test DB -------------------------------------------

const P = `sr-${randTag()}`;
const ID = {
  user: `${P}-user`, org: `${P}-org`, ws: `${P}-ws`,
  P0: `${P}-p0`, P1: `${P}-p1`, P2: `${P}-p2`, PU: `${P}-pu`, L0: `${P}-l0`, L1: `${P}-l1`,
};
const run = (sql, ...p) => db.prepare(sql).run(...p);
const get = (sql, ...p) => db.prepare(sql).get(...p);

// IST wall-clock -> the UTC instant (IST = UTC+05:30, no DST).
const ist = (hhmm) => new Date(`2030-01-01T${hhmm}:00+05:30`);

let n = 0;
async function newDevice({ playlist = ID.P0, layout = ID.L0, status = 'online' } = {}) {
  const id = `${P}-d${++n}`;
  await run("INSERT INTO devices (id, workspace_id, name, timezone, status, playlist_id, layout_id) VALUES (?, ?, ?, 'Asia/Kolkata', ?, ?, ?)",
    id, ID.ws, id, status, playlist, layout);
  return id;
}
async function newSchedule(deviceId, { playlist = null, layout = null, content = null, from = '15:00', to = '16:00', enabled = 1, priority = 0 } = {}) {
  const id = `${P}-s${++n}`;
  await run(`INSERT INTO schedules (id, user_id, workspace_id, device_id, playlist_id, layout_id, content_id, start_time, end_time, enabled, priority)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, ID.user, ID.ws, deviceId, playlist, layout, content,
  `2030-01-01T${from}:00`, `2030-01-01T${to}:00`, enabled, priority);
  return id;
}
const display = (id) => get('SELECT playlist_id, layout_id FROM devices WHERE id = ?', id);
const savedRow = (id) => get('SELECT * FROM schedule_overrides WHERE device_id = ?', id);

// A fresh copy of the scheduler module, as after a restart (nothing kept in memory).
function freshScheduler() {
  delete require.cache[require.resolve('../services/scheduler')];
  return require('../services/scheduler');
}
const pushed = [];
async function tick(deviceId, at, scheduler = require('../services/scheduler')) {
  return scheduler._evaluateDevice(deviceId, { now: at, push: (id) => { pushed.push(id); } });
}

let app;
let base;
let tok;

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/playlists', '/api/layouts', '/api/walls'] });
  base = app.base;
  await insertUser(db, { id: ID.user, email: `${P}@example.test`, role: 'user', password_hash: null, auth_provider: 'local' });
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'Workspace');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.user);
  for (const p of [ID.P0, ID.P1, ID.P2, ID.PU]) await run('INSERT INTO playlists (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', p, ID.user, ID.ws, p);
  for (const l of [ID.L0, ID.L1]) await run('INSERT INTO layouts (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', l, ID.user, ID.ws, l);
  tok = generateToken({ id: ID.user, email: `${P}@example.test`, role: 'user' }, ID.ws);
});

test.after(async () => {
  try {
    if (app) {
      await run('DELETE FROM schedules WHERE workspace_id = ?', ID.ws);
      await run('DELETE FROM layouts WHERE workspace_id = ?', ID.ws);
      await run('DELETE FROM video_walls WHERE workspace_id = ?', ID.ws);
      await run('DELETE FROM content WHERE workspace_id = ?', ID.ws);
      await cleanupUsers(db, [ID.user]);
    }
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

test('applying saves the original in the DB; after a restart the end of the schedule still reverts', async () => {
  const d = await newDevice();
  await newSchedule(d, { playlist: ID.P1, layout: ID.L1 });

  assert.equal(await tick(d, ist('15:30')), true);
  assert.deepEqual(await display(d), { playlist_id: ID.P1, layout_id: ID.L1 });
  const row = await savedRow(d);
  assert.equal(row.original_playlist_id, ID.P0);
  assert.equal(row.original_layout_id, ID.L0);
  assert.equal(row.applied_playlist_id, ID.P1);

  assert.equal(await tick(d, ist('15:40')), false, 'mid-schedule: nothing changes');

  // Restart: a new scheduler instance with nothing in memory.
  pushed.length = 0;
  assert.equal(await tick(d, ist('16:05'), freshScheduler()), true);
  assert.deepEqual(await display(d), { playlist_id: ID.P0, layout_id: ID.L0 });
  assert.equal(await savedRow(d), undefined, 'the saved row is removed when reverting');
  assert.deepEqual(pushed, [d], 'the reverted playlist is pushed');
});

test('a schedule deleted, disabled or edited mid-way reverts or switches correctly', async () => {
  // deleted
  let d = await newDevice();
  let s = await newSchedule(d, { playlist: ID.P1 });
  await tick(d, ist('15:30'));
  await run('DELETE FROM schedules WHERE id = ?', s);
  await tick(d, ist('15:31'));
  assert.deepEqual(await display(d), { playlist_id: ID.P0, layout_id: ID.L0 }, 'deleted');
  assert.equal(await savedRow(d), undefined);

  // disabled
  d = await newDevice();
  s = await newSchedule(d, { playlist: ID.P1 });
  await tick(d, ist('15:30'));
  await run('UPDATE schedules SET enabled = 0 WHERE id = ?', s);
  await tick(d, ist('15:31'));
  assert.deepEqual(await display(d), { playlist_id: ID.P0, layout_id: ID.L0 }, 'disabled');

  // edited: another playlist, then an earlier end
  d = await newDevice();
  s = await newSchedule(d, { playlist: ID.P1 });
  await tick(d, ist('15:30'));
  await run('UPDATE schedules SET playlist_id = ? WHERE id = ?', ID.P2, s);
  await tick(d, ist('15:31'));
  assert.equal((await display(d)).playlist_id, ID.P2, 'edited playlist');
  assert.equal((await savedRow(d)).original_playlist_id, ID.P0, 'still returns to the first original');
  await run("UPDATE schedules SET end_time = '2030-01-01T15:20:00' WHERE id = ?", s);
  await tick(d, ist('15:32'));
  assert.deepEqual(await display(d), { playlist_id: ID.P0, layout_id: ID.L0 }, 'edited end time');
});

test('a display offline at the end time is still reverted (and picked by the tick)', async () => {
  const d = await newDevice();
  await newSchedule(d, { playlist: ID.P1 });
  await tick(d, ist('15:30'));
  await run("UPDATE devices SET status = 'offline' WHERE id = ?", d);
  const { _devicesToEvaluate } = require('../services/scheduler');
  assert.ok((await _devicesToEvaluate()).includes(d), 'an offline display with a saved row is evaluated');
  pushed.length = 0;
  await tick(d, ist('16:30'));
  assert.deepEqual(await display(d), { playlist_id: ID.P0, layout_id: ID.L0 });
  assert.equal(await savedRow(d), undefined);
  assert.deepEqual(pushed, [d], 'queued for when it reconnects');
  assert.ok(!(await _devicesToEvaluate()).includes(d), 'no longer evaluated once reverted');
});

test('one schedule straight after another: second applied, first original kept, then reverted', async () => {
  const d = await newDevice();
  await newSchedule(d, { playlist: ID.P1, layout: ID.L1, from: '15:00', to: '16:00' });
  await newSchedule(d, { playlist: ID.P2, from: '16:01', to: '17:00' });
  await tick(d, ist('15:30'));
  assert.deepEqual(await display(d), { playlist_id: ID.P1, layout_id: ID.L1 });
  await tick(d, ist('16:01'));
  assert.deepEqual(await display(d), { playlist_id: ID.P2, layout_id: ID.L0 }, 'the first schedule\'s layout is undone');
  assert.equal((await savedRow(d)).original_playlist_id, ID.P0);
  await tick(d, ist('17:05'));
  assert.deepEqual(await display(d), { playlist_id: ID.P0, layout_id: ID.L0 });
});

test('a playlist assigned during a schedule becomes the one to return to; the schedule keeps playing', async () => {
  const d = await newDevice();
  await newSchedule(d, { playlist: ID.P1 });
  await tick(d, ist('15:30'));

  const { held } = await assignDevice(d, { playlist_id: ID.PU });
  assert.deepEqual(held, ['playlist_id']);
  assert.equal((await display(d)).playlist_id, ID.P1, 'still the scheduled playlist');
  assert.equal((await savedRow(d)).original_playlist_id, ID.PU);

  // A layout the schedule does not override applies at once and is kept afterwards.
  assert.deepEqual((await assignDevice(d, { layout_id: ID.L1 })).held, []);
  assert.equal((await display(d)).layout_id, ID.L1);

  await tick(d, ist('16:05'));
  assert.deepEqual(await display(d), { playlist_id: ID.PU, layout_id: ID.L1 });
});

test('the assign routes go through the same rule', async () => {
  const d = await newDevice();
  await newSchedule(d, { playlist: ID.P1, layout: ID.L1 });
  await tick(d, ist('15:30'));
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  let r = await call('POST', `/api/playlists/${ID.PU}/assign`, { device_id: d });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.held_by_schedule, ['playlist_id']);
  r = await call('PUT', `/api/layouts/device/${d}`, { layout_id: ID.L0 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.held_by_schedule, ['layout_id']);
  assert.deepEqual(await display(d), { playlist_id: ID.P1, layout_id: ID.L1 }, 'the schedule keeps playing');
  await tick(d, ist('16:05'));
  assert.deepEqual(await display(d), { playlist_id: ID.PU, layout_id: ID.L0 });
});

test('a change made around the helper is still taken as the new original', async () => {
  const d = await newDevice();
  await newSchedule(d, { playlist: ID.P1 });
  await tick(d, ist('15:30'));
  await run('UPDATE devices SET playlist_id = ? WHERE id = ?', ID.PU, d);
  await tick(d, ist('15:31'));
  assert.equal((await display(d)).playlist_id, ID.P1, 'the schedule is put back');
  assert.equal((await savedRow(d)).original_playlist_id, ID.PU);
  await tick(d, ist('16:05'));
  assert.equal((await display(d)).playlist_id, ID.PU);
});

test('an original playlist or layout deleted meanwhile: the display returns to none', async () => {
  const pGone = `${P}-pgone`, lGone = `${P}-lgone`;
  await run('INSERT INTO playlists (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', pGone, ID.user, ID.ws, 'gone');
  await run('INSERT INTO layouts (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', lGone, ID.user, ID.ws, 'gone');
  const d = await newDevice({ playlist: pGone, layout: lGone });
  await newSchedule(d, { playlist: ID.P1, layout: ID.L1 });
  await tick(d, ist('15:30'));
  await run('DELETE FROM playlists WHERE id = ?', pGone);
  await run('DELETE FROM layouts WHERE id = ?', lGone);
  await tick(d, ist('16:05'));
  assert.deepEqual(await display(d), { playlist_id: null, layout_id: null });
  assert.equal(await savedRow(d), undefined);
});

test('the scheduled playlist deleted mid-schedule: back to the original', async () => {
  const pTmp = `${P}-ptmp`;
  await run('INSERT INTO playlists (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', pTmp, ID.user, ID.ws, 'tmp');
  const d = await newDevice();
  await newSchedule(d, { playlist: pTmp });
  await tick(d, ist('15:30'));
  assert.equal((await display(d)).playlist_id, pTmp);
  await run('DELETE FROM playlists WHERE id = ?', pTmp); // FKs null it on the display and the schedule
  await tick(d, ist('15:31'));
  assert.deepEqual(await display(d), { playlist_id: ID.P0, layout_id: ID.L0 });
  assert.equal(await savedRow(d), undefined);
});

test('deleting a video wall during a schedule: the display returns to no playlist afterwards, not the wall\'s', async () => {
  const wall = `${P}-wall`, pWall = `${P}-pwall`;
  await run('INSERT INTO playlists (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', pWall, ID.user, ID.ws, 'wall');
  await run('INSERT INTO video_walls (id, user_id, workspace_id, name, playlist_id) VALUES (?, ?, ?, ?, ?)', wall, ID.user, ID.ws, 'Wall', pWall);
  const d = await newDevice({ playlist: pWall });
  await run('UPDATE devices SET wall_id = ? WHERE id = ?', wall, d);
  await run('INSERT INTO video_wall_devices (wall_id, device_id, grid_col, grid_row) VALUES (?, ?, 0, 0)', wall, d);
  await newSchedule(d, { playlist: ID.P1 });
  await tick(d, ist('15:30'));
  assert.equal((await savedRow(d)).original_playlist_id, pWall);

  const res = await fetch(`${base}/api/walls/${wall}`, { method: 'DELETE', headers: { Authorization: `Bearer ${tok}` } });
  assert.equal(res.status, 200);
  const after = await get('SELECT playlist_id, wall_id FROM devices WHERE id = ?', d);
  assert.equal(after.wall_id, null, 'wall_id still cleared');
  assert.equal(after.playlist_id, ID.P1, 'the schedule keeps playing');
  assert.equal((await savedRow(d)).original_playlist_id, null, 'returns to no playlist');

  await tick(d, ist('16:05'));
  assert.equal((await display(d)).playlist_id, null);

  // Without a schedule the member is simply cleared, as before.
  const wall2 = `${P}-wall2`;
  await run('INSERT INTO video_walls (id, user_id, workspace_id, name, playlist_id) VALUES (?, ?, ?, ?, ?)', wall2, ID.user, ID.ws, 'Wall 2', pWall);
  const d2 = await newDevice({ playlist: pWall });
  await run('UPDATE devices SET wall_id = ? WHERE id = ?', wall2, d2);
  await run('INSERT INTO video_wall_devices (wall_id, device_id, grid_col, grid_row) VALUES (?, ?, 0, 0)', wall2, d2);
  const res2 = await fetch(`${base}/api/walls/${wall2}`, { method: 'DELETE', headers: { Authorization: `Bearer ${tok}` } });
  assert.equal(res2.status, 200);
  assert.deepEqual(await get('SELECT playlist_id, wall_id FROM devices WHERE id = ?', d2), { playlist_id: null, wall_id: null });
});

test('a schedule with no playlist and no layout never blocks a lower-priority schedule', async () => {
  const content = `${P}-content`;
  await run("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type, file_size) VALUES (?, ?, ?, 'sr.png', 'sr.png', 'image/png', 1)", content, ID.user, ID.ws);
  const d = await newDevice();
  await newSchedule(d, { content, priority: 10 });   // content-only, higher priority
  await newSchedule(d, { playlist: ID.P1, priority: 0 });
  await tick(d, ist('15:30'));
  assert.equal((await display(d)).playlist_id, ID.P1, 'the lower-priority playlist schedule applies');

  // And it doesn't cut an applied schedule short when it starts later.
  const d2 = await newDevice();
  await newSchedule(d2, { playlist: ID.P1, priority: 0 });
  await newSchedule(d2, { content, priority: 10, from: '15:40', to: '15:50' });
  await tick(d2, ist('15:30'));
  await tick(d2, ist('15:45'));
  assert.equal((await display(d2)).playlist_id, ID.P1);
  await tick(d2, ist('16:05'));
  assert.equal((await display(d2)).playlist_id, ID.P0);
});

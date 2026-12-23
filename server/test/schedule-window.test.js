'use strict';

// Schedule time windows: POST/PUT /api/schedules refuse a window the scheduler can
// never match (lib/schedule-window.js). The rule is checked against the real
// scheduler (services/scheduler.js isScheduleActiveNow) minute by minute, so it
// can't drift from what actually runs. Route cases run the real router in-process
// against the test DB; fixtures are test-owned (sw- prefix) and removed with their
// user.

const test = require('node:test');
const assert = require('node:assert/strict');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const { scheduleWindowError } = require('../lib/schedule-window');
const { _isScheduleActiveNow } = require('../services/scheduler');

// ---- the rule ----------------------------------------------------------------

test('rule: one-off window must end after it starts', () => {
  assert.equal(scheduleWindowError({ start_time: '2026-03-02T09:00:00', end_time: '2026-03-02T17:00:00' }), null);
  assert.equal(scheduleWindowError({ start_time: '2026-03-02T22:00', end_time: '2026-03-03T02:00' }), null, 'one-off overnight is fine');
  for (const end of ['2026-03-02T09:00:00', '2026-03-02T05:45:00', '2026-03-01T17:00:00']) {
    assert.equal(scheduleWindowError({ start_time: '2026-03-02T09:00:00', end_time: end }).code, 'SCHEDULE_END_NOT_AFTER_START', end);
  }
  // seconds are ignored, as the scheduler ignores them
  assert.equal(scheduleWindowError({ start_time: '2026-03-02T09:00:00', end_time: '2026-03-02T09:00:59' }).code, 'SCHEDULE_END_NOT_AFTER_START');
});

test('rule: repeating window must end later in the day than it starts', () => {
  assert.equal(scheduleWindowError({ start_time: '2026-03-02T09:00:00', end_time: '2026-03-02T17:00:00', recurrence: 'FREQ=DAILY' }), null);
  const overnight = scheduleWindowError({ start_time: '2026-03-02T22:00', end_time: '2026-03-03T02:00', recurrence: 'FREQ=DAILY' });
  assert.equal(overnight.code, 'SCHEDULE_END_NOT_AFTER_START');
  assert.match(overnight.error, /midnight/);
  assert.equal(scheduleWindowError({ start_time: '2026-03-02T09:00', end_time: '2026-03-02T09:00', recurrence: 'FREQ=WEEKLY;BYDAY=MO' }).code, 'SCHEDULE_END_NOT_AFTER_START');
});

test('rule: values that are not date-times are refused', () => {
  for (const [s, e] of [['09:00', '17:00'], ['', '2026-03-02T17:00'], [null, undefined], ['2026-03-02T09:00', 'tomorrow']]) {
    assert.equal(scheduleWindowError({ start_time: s, end_time: e }).code, 'SCHEDULE_TIME_INVALID', `${s} / ${e}`);
  }
  assert.equal(scheduleWindowError({ start_time: '2026-03-02 09:00:00', end_time: '2026-03-02 10:00:00' }), null, 'space separator accepted');
});

// An accepted window matches at some minute. A refused one never matches - except a
// zero-length window (start = end), which the scheduler's inclusive check matches for
// that single minute; the rule refuses it anyway, as the end is not after the start.
test('rule agrees with the scheduler, minute by minute', () => {
  const day = '2026-03-02'; // a Monday
  const cases = [
    ['09:00', '17:00', null], ['17:00', '09:00', null], ['09:00', '09:00', null], ['09:00', '09:01', null],
    ['09:00', '17:00', 'FREQ=DAILY'], ['17:00', '09:00', 'FREQ=DAILY'], ['09:00', '09:00', 'FREQ=DAILY'],
    ['22:00', '23:59', 'FREQ=WEEKLY;BYDAY=MO'], ['23:00', '01:00', 'FREQ=WEEKLY;BYDAY=MO'],
  ];
  for (const [s, e, rec] of cases) {
    const sched = { start_time: `${day}T${s}:00`, end_time: `${day}T${e}:00`, recurrence: rec };
    let matches = 0;
    for (let m = 0; m < 24 * 60; m++) {
      const now = new Date(Date.UTC(2026, 2, 2, 0, m));
      if (_isScheduleActiveNow(sched, now, 'UTC')) matches++;
    }
    const refused = scheduleWindowError(sched) !== null;
    const allowed = s === e ? 1 : 0;
    if (refused) assert.ok(matches <= allowed, `${s}-${e} ${rec || 'one-off'}: refused but scheduler matched ${matches} minutes`);
    else assert.ok(matches > 1, `${s}-${e} ${rec || 'one-off'}: accepted but scheduler matched ${matches} minutes`);
  }
});

// ---- the routes ---------------------------------------------------------------

const P = `sw-${randTag()}`;
const ID = { user: `${P}-user`, org: `${P}-org`, ws: `${P}-ws`, device: `${P}-device`, legacy: `${P}-legacy` };
let app;
let base;
let tok;

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/schedules'] });
  base = app.base;
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await run("INSERT INTO users (id, email, role, password_hash, auth_provider) VALUES (?, ?, 'user', NULL, 'local')", ID.user, `${P}@example.test`);
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'Workspace');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.user);
  await run('INSERT INTO devices (id, workspace_id, name) VALUES (?, ?, ?)', ID.device, ID.ws, 'Lobby');
  // A row saved before this rule existed: ends before it starts.
  await run("INSERT INTO schedules (id, user_id, workspace_id, device_id, title, start_time, end_time) VALUES (?, ?, ?, ?, 'legacy', '2026-03-02T09:30:00', '2026-03-02T05:45:00')",
    ID.legacy, ID.user, ID.ws, ID.device);
  tok = generateToken({ id: ID.user, email: `${P}@example.test`, role: 'user' }, ID.ws);
});

test.after(async () => {
  try {
    if (app) await cleanupUsers(db, [ID.user]);
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

async function call(method, path, body) {
  const res = await fetch(`${base}/api/schedules${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const count = async () => (await db.prepare('SELECT COUNT(*) AS n FROM schedules WHERE workspace_id = ?').get(ID.ws)).n;
const row = (id) => db.prepare('SELECT start_time, end_time, recurrence, title FROM schedules WHERE id = ?').get(id);

test('POST refuses an end that is not after the start, and saves nothing', async () => {
  const before = await count();
  for (const [s, e, recurrence] of [
    ['2026-03-02T09:30:00', '2026-03-02T05:45:00', null],
    ['2026-03-02T09:00:00', '2026-03-02T09:00:00', null],
    ['2026-03-02T22:00:00', '2026-03-03T02:00:00', 'FREQ=DAILY'],
  ]) {
    const r = await call('POST', '', { device_id: ID.device, start_time: s, end_time: e, recurrence });
    assert.equal(r.status, 400, `${s}-${e}`);
    assert.equal(r.body.code, 'SCHEDULE_END_NOT_AFTER_START');
    assert.ok(r.body.error.length > 10);
  }
  const bad = await call('POST', '', { device_id: ID.device, start_time: '09:00', end_time: '17:00' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'SCHEDULE_TIME_INVALID');
  assert.equal(await count(), before);
});

test('POST accepts a valid window', async () => {
  const r = await call('POST', '', { device_id: ID.device, title: 'ok', start_time: '2026-03-02T09:00:00', end_time: '2026-03-02T17:00:00', recurrence: 'FREQ=DAILY' });
  assert.equal(r.status, 201);
  assert.equal(r.body.end_time, '2026-03-02T17:00:00');
});

test('PUT checks the combined window: a change to one side, or to the recurrence alone', async () => {
  const created = await call('POST', '', { device_id: ID.device, start_time: '2026-03-02T22:00:00', end_time: '2026-03-03T02:00:00' });
  assert.equal(created.status, 201, 'one-off overnight is accepted');
  const id = created.body.id;

  let r = await call('PUT', `/${id}`, { end_time: '2026-03-02T21:00:00' }); // only the end, now before the stored start
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'SCHEDULE_END_NOT_AFTER_START');

  r = await call('PUT', `/${id}`, { recurrence: 'FREQ=DAILY' }); // only the recurrence: stored times cross midnight
  assert.equal(r.status, 400);
  assert.match(r.body.error, /midnight/);

  const unchanged = await row(id);
  assert.deepEqual([unchanged.start_time, unchanged.end_time, unchanged.recurrence], ['2026-03-02T22:00:00', '2026-03-03T02:00:00', null]);

  r = await call('PUT', `/${id}`, { start_time: '2026-03-02T20:00:00', end_time: '2026-03-02T23:00:00', recurrence: 'FREQ=DAILY' });
  assert.equal(r.status, 200);
  assert.equal(r.body.end_time, '2026-03-02T23:00:00');
});

test('PUT on an existing bad row: other fields still save, the times must be fixed to change them', async () => {
  let r = await call('PUT', `/${ID.legacy}`, { title: 'renamed', enabled: 0 });
  assert.equal(r.status, 200);
  const after = await row(ID.legacy);
  assert.equal(after.title, 'renamed');
  assert.deepEqual([after.start_time, after.end_time], ['2026-03-02T09:30:00', '2026-03-02T05:45:00'], 'times left as they were');

  r = await call('PUT', `/${ID.legacy}`, { start_time: '2026-03-02T09:30:00' }); // same bad end
  assert.equal(r.status, 400);
  r = await call('PUT', `/${ID.legacy}`, { end_time: '2026-03-02T17:45:00' });
  assert.equal(r.status, 200);
});

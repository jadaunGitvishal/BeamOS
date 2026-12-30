'use strict';

// Schedule time windows: POST/PUT /api/schedules refuse a window the scheduler can
// never match (lib/schedule-window.js). The rule is checked against the real
// scheduler (services/scheduler.js isScheduleActiveNow) minute by minute, so it
// can't drift from what actually runs. Route cases run the real router in-process
// against the test DB; fixtures are test-owned (sw- prefix) and removed with their
// user.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const { scheduleWindowError, itemBlockWindowError, oneOffEndedError, displayZone, localStamp } = require('../lib/schedule-window');
const { _isScheduleActiveNow } = require('../services/scheduler');
const { isItemActiveNow } = require('../lib/schedule-eval');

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

// ---- playlist item time blocks (lib/schedule-eval.js) ----------------------------

test('item block rule: start equal to end, and an end date before the start date', () => {
  const ok = (b) => assert.equal(itemBlockWindowError({ start_date: null, end_date: null, ...b }), null, JSON.stringify(b));
  ok({ start: '09:00', end: '17:00' });
  ok({ start: '22:00', end: '06:00' }); // overnight
  ok({ start: '00:00', end: '24:00' }); // the whole day
  ok({ start: '09:00', end: '17:00', start_date: '2026-07-01', end_date: '2026-07-01' }); // one day
  ok({ start: '09:00', end: '17:00', start_date: '2026-07-01' });
  for (const t of ['00:00', '09:00', '23:59']) {
    const e = itemBlockWindowError({ start: t, end: t });
    assert.equal(e.code, 'ITEM_BLOCK_START_EQUALS_END');
    assert.match(e.error, /00:00 and end 24:00/);
  }
  assert.equal(itemBlockWindowError({ start: '09:00', end: '17:00', start_date: '2026-07-31', end_date: '2026-07-01' }).code, 'ITEM_BLOCK_END_DATE_BEFORE_START');
});

// Refused blocks never play; accepted ones do. Checked against the evaluator the
// players use, minute by minute over a week that covers the dates.
test('item block rule agrees with the player evaluator, minute by minute', () => {
  const all = [0, 1, 2, 3, 4, 5, 6];
  const cases = [
    { start: '09:00', end: '17:00' }, { start: '22:00', end: '06:00' }, { start: '00:00', end: '24:00' },
    { start: '09:00', end: '09:00' }, { start: '00:00', end: '00:00' }, { start: '23:59', end: '23:59' },
    { start: '09:00', end: '17:00', start_date: '2026-03-03', end_date: '2026-03-03' },
    { start: '22:00', end: '06:00', start_date: '2026-03-04', end_date: '2026-03-03' },
    { start: '09:00', end: '17:00', start_date: '2026-03-05', end_date: '2026-03-02' },
  ];
  for (const c of cases) {
    const block = { days: all, start_date: null, end_date: null, ...c };
    let minutes = 0;
    for (let m = 0; m < 7 * 24 * 60; m++) {
      if (isItemActiveNow([block], new Date(Date.UTC(2026, 2, 1, 0, m)), 'UTC')) minutes++;
    }
    const refused = itemBlockWindowError(block) !== null;
    assert.equal(refused, minutes === 0, `${JSON.stringify(c)}: refused=${refused}, plays ${minutes} minutes`);
  }
});

// ---- a new one-off schedule that has already ended (display time zones) --------

// 02:00 IST on 28 Dec 2026 = 20:30 UTC on 27 Dec.
const AT_0200_IST = new Date(Date.UTC(2026, 11, 27, 20, 30));

test('ended rule: the clock at 02:00 IST, a display in India', () => {
  assert.equal(localStamp(AT_0200_IST, 'Asia/Kolkata'), '2026-12-28T02:00');
  // Later today (IST): accepted, although the UTC date is still the 27th.
  assert.equal(oneOffEndedError({ end_time: '2026-12-28T10:00:00' }, ['Asia/Kolkata'], AT_0200_IST), null);
  // Yesterday evening (IST): ended.
  assert.equal(oneOffEndedError({ end_time: '2026-12-27T23:00:00' }, ['Asia/Kolkata'], AT_0200_IST).code, 'SCHEDULE_ALREADY_ENDED');
  // Ending exactly now still runs this minute (the scheduler's check is inclusive).
  assert.equal(oneOffEndedError({ end_time: '2026-12-28T02:00:00' }, ['Asia/Kolkata'], AT_0200_IST), null);
});

test('ended rule: a display in another time zone judges in its own zone', () => {
  // 27 Dec 23:00 has passed in India (02:00 on the 28th) but not in New York (15:30 on the 27th).
  assert.equal(localStamp(AT_0200_IST, 'America/New_York'), '2026-12-27T15:30');
  assert.equal(oneOffEndedError({ end_time: '2026-12-27T23:00:00' }, ['America/New_York'], AT_0200_IST), null);
  // A group: accepted while the end is still ahead on ANY of its displays...
  assert.equal(oneOffEndedError({ end_time: '2026-12-27T23:00:00' }, ['Asia/Kolkata', 'America/New_York'], AT_0200_IST), null);
  // ...refused when it has passed on all of them (Tokyo is already at 05:30 on the 28th).
  const both = oneOffEndedError({ end_time: '2026-12-27T23:00:00' }, ['Asia/Kolkata', 'Asia/Tokyo'], AT_0200_IST);
  assert.equal(both.code, 'SCHEDULE_ALREADY_ENDED');
  assert.match(both.error, /every display in the group/);
});

test('ended rule: repeating schedules are never refused; no displays = the server clock', () => {
  assert.equal(oneOffEndedError({ end_time: '2020-01-01T10:00:00', recurrence: 'FREQ=DAILY' }, ['Asia/Kolkata'], AT_0200_IST), null);
  const serverNow = localStamp(AT_0200_IST, null);
  assert.equal(oneOffEndedError({ end_time: serverNow }, [], AT_0200_IST), null);
  assert.equal(oneOffEndedError({ end_time: '2020-01-01T10:00:00' }, [], AT_0200_IST).code, 'SCHEDULE_ALREADY_ENDED');
});

test('displayZone: the same rule the scheduler uses', () => {
  assert.equal(displayZone({ timezone: 'Asia/Kolkata', reported_timezone: 'Europe/London' }), 'Asia/Kolkata');
  assert.equal(displayZone({ timezone: 'UTC', reported_timezone: 'Europe/London' }), 'Europe/London');
  assert.equal(displayZone({ timezone: null, reported_timezone: null }), null);
  assert.equal(displayZone(null), null);
});

// ---- the routes ---------------------------------------------------------------

const P = `sw-${randTag()}`;
const ID = { user: `${P}-user`, org: `${P}-org`, ws: `${P}-ws`, device: `${P}-device`, legacy: `${P}-legacy`, content: `${P}-content`,
  dIndia: `${P}-d-in`, dNY: `${P}-d-ny`, dTokyo: `${P}-d-tk`, gMixed: `${P}-g-mixed`, gEast: `${P}-g-east` };
let app;
let base;
let tok;

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/schedules', '/api/playlists'] });
  base = app.base;
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await insertUser(db, { id: ID.user, email: `${P}@example.test`, role: 'user', password_hash: null, auth_provider: 'local' });
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'Workspace');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.user);
  await run('INSERT INTO devices (id, workspace_id, name) VALUES (?, ?, ?)', ID.device, ID.ws, 'Lobby');
  // A row saved before this rule existed: ends before it starts.
  await run("INSERT INTO schedules (id, user_id, workspace_id, device_id, title, start_time, end_time) VALUES (?, ?, ?, ?, 'legacy', '2026-03-02T09:30:00', '2026-03-02T05:45:00')",
    ID.legacy, ID.user, ID.ws, ID.device);
  await run("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type, file_size) VALUES (?, ?, ?, 'sw.png', 'sw.png', 'image/png', 1)", ID.content, ID.user, ID.ws);
  // Displays in three zones (India by override, New York reported, Tokyo by override) and two groups.
  await run("INSERT INTO devices (id, workspace_id, name, timezone) VALUES (?, ?, 'India', 'Asia/Kolkata')", ID.dIndia, ID.ws);
  await run("INSERT INTO devices (id, workspace_id, name, reported_timezone) VALUES (?, ?, 'NY', 'America/New_York')", ID.dNY, ID.ws);
  await run("INSERT INTO devices (id, workspace_id, name, timezone) VALUES (?, ?, 'Tokyo', 'Asia/Tokyo')", ID.dTokyo, ID.ws);
  for (const [g, members] of [[ID.gMixed, [ID.dIndia, ID.dNY]], [ID.gEast, [ID.dIndia, ID.dTokyo]]]) {
    await run('INSERT INTO device_groups (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', g, ID.user, ID.ws, g);
    for (const d of members) await run('INSERT INTO device_group_members (device_id, group_id) VALUES (?, ?)', d, g);
  }
  tok = generateToken({ id: ID.user, email: `${P}@example.test`, role: 'user' }, ID.ws);
});

test.after(async () => {
  try {
    if (app) {
      await db.prepare('DELETE FROM schedules WHERE workspace_id = ?').run(ID.ws);
      await db.prepare('DELETE FROM device_groups WHERE id IN (?, ?)').run(ID.gMixed, ID.gEast);
    }
    if (app) await cleanupUsers(db, [ID.user]);
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

async function call(method, path, body) {
  const res = await fetch(path.startsWith('/api/') ? base + path : `${base}/api/schedules${path}`, {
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
    const r = await call('POST', '', { content_id: ID.content, device_id: ID.device, start_time: s, end_time: e, recurrence });
    assert.equal(r.status, 400, `${s}-${e}`);
    assert.equal(r.body.code, 'SCHEDULE_END_NOT_AFTER_START');
    assert.ok(r.body.error.length > 10);
  }
  const bad = await call('POST', '', { content_id: ID.content, device_id: ID.device, start_time: '09:00', end_time: '17:00' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'SCHEDULE_TIME_INVALID');
  assert.equal(await count(), before);
});

test('POST accepts a valid window', async () => {
  const r = await call('POST', '', { content_id: ID.content, device_id: ID.device, title: 'ok', start_time: '2026-03-02T09:00:00', end_time: '2026-03-02T17:00:00', recurrence: 'FREQ=DAILY' });
  assert.equal(r.status, 201);
  assert.equal(r.body.end_time, '2026-03-02T17:00:00');
});

test('PUT checks the combined window: a change to one side, or to the recurrence alone', async () => {
  // A future date: a new one-off that has already ended is refused (tested below).
  const created = await call('POST', '', { content_id: ID.content, device_id: ID.device, start_time: '2036-03-02T22:00:00', end_time: '2036-03-03T02:00:00' });
  assert.equal(created.status, 201, 'one-off overnight is accepted');
  const id = created.body.id;

  let r = await call('PUT', `/${id}`, { end_time: '2036-03-02T21:00:00' }); // only the end, now before the stored start
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'SCHEDULE_END_NOT_AFTER_START');

  r = await call('PUT', `/${id}`, { recurrence: 'FREQ=DAILY' }); // only the recurrence: stored times cross midnight
  assert.equal(r.status, 400);
  assert.match(r.body.error, /midnight/);

  const unchanged = await row(id);
  assert.deepEqual([unchanged.start_time, unchanged.end_time, unchanged.recurrence], ['2036-03-02T22:00:00', '2036-03-03T02:00:00', null]);

  r = await call('PUT', `/${id}`, { start_time: '2036-03-02T20:00:00', end_time: '2036-03-02T23:00:00', recurrence: 'FREQ=DAILY' });
  assert.equal(r.status, 200);
  assert.equal(r.body.end_time, '2036-03-02T23:00:00');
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

test('PUT item blocks: refuses start = end and reversed dates with a clear message; overnight and 00:00-24:00 save', async () => {
  const pl = await call('POST', '/api/playlists', { name: 'sw playlist' });
  assert.equal(pl.status, 201);
  const item = await call('POST', `/api/playlists/${pl.body.id}/items`, { content_id: ID.content });
  assert.equal(item.status, 201);
  const path = `/api/playlists/${pl.body.id}/items/${item.body.id}/schedules`;
  const stored = async () => (await db.prepare('SELECT COUNT(*) AS n FROM playlist_item_schedules WHERE playlist_item_id = ?').get(item.body.id)).n;
  const all = [0, 1, 2, 3, 4, 5, 6];

  let r = await call('PUT', path, { blocks: [{ days: all, start: '22:00', end: '06:00' }, { days: [1], start: '00:00', end: '24:00' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await stored(), 2);

  r = await call('PUT', path, { blocks: [{ days: all, start: '09:00', end: '17:00' }, { days: all, start: '09:00', end: '09:00' }] });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'ITEM_BLOCK_START_EQUALS_END');
  assert.equal(r.body.block, 1);
  assert.match(r.body.error, /^Block 2: .*00:00 and end 24:00/);

  r = await call('PUT', path, { blocks: [{ days: all, start: '09:00', end: '17:00', start_date: '2026-07-31', end_date: '2026-07-01' }] });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'ITEM_BLOCK_END_DATE_BEFORE_START');
  assert.match(r.body.error, /^Block 1: /);

  assert.equal(await stored(), 2, 'refused saves leave the stored blocks as they were');
});

// One hour ago on an India display's clock: past in India and Tokyo, still ahead in New York.
function anHourAgoInIndia() {
  const s = localStamp(new Date(Date.now() - 60 * 60 * 1000), 'Asia/Kolkata');
  return { start_time: `${s.slice(0, 10)}T00:00:00`, end_time: `${s}:00` };
}

test('POST refuses a new one-off that has already ended on the display, in its zone', async () => {
  const w = anHourAgoInIndia();
  if (w.end_time.slice(11, 16) === '00:00') return; // just after midnight IST: no same-day window to test
  const before = await count();
  const r = await call('POST', '', { content_id: ID.content, device_id: ID.dIndia, title: 'ended', ...w });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'SCHEDULE_ALREADY_ENDED');
  assert.equal(await count(), before, 'nothing saved');
  // The same local times on the New York display are still ahead there: accepted.
  const ny = await call('POST', '', { content_id: ID.content, device_id: ID.dNY, title: 'ny', ...w });
  assert.equal(ny.status, 201);
});

test('POST for a group: accepted while any display is still ahead, refused when ended on all', async () => {
  const w = anHourAgoInIndia();
  if (w.end_time.slice(11, 16) === '00:00') return;
  const mixed = await call('POST', '', { content_id: ID.content, group_id: ID.gMixed, title: 'mixed', ...w });
  assert.equal(mixed.status, 201, 'India + New York: still ahead in New York');
  const east = await call('POST', '', { content_id: ID.content, group_id: ID.gEast, title: 'east', ...w });
  assert.equal(east.status, 400, 'India + Tokyo: ended on both');
  assert.equal(east.body.code, 'SCHEDULE_ALREADY_ENDED');
  // Repeating schedules behave as before: the same past window, repeating, is accepted.
  const rep = await call('POST', '', { content_id: ID.content, group_id: ID.gEast, title: 'daily', ...w, recurrence: 'FREQ=DAILY' });
  assert.equal(rep.status, 201);
});

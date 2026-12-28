'use strict';

// Ref 51 (SLA Dashboard) Stage 2 — long-term outage history.
//
// Verifies the actual fix: MTTR is no longer capped at device_status_log's
// ~3-day retention because completed outages are recorded into the durable
// outage_history table by services/outage-history.js and GET /sla-overview reads
// MTTR from there.
//
//   1. the shared detector (lib/outage-detection.js) returns the SAME
//      hand-checked outages whether scoped to a workspace (endpoint path) or
//      run platform-wide (scheduler path) — dev1..dev4 from Stage 1
//   2. the recorder is idempotent — running it twice makes no duplicate rows
//   3. end-to-end — seed a completed outage, run the recorder, see the row
//   4. MTTR over a 60-day window computed from outage_history rows that are
//      older than the status-log retention window (and have NO status-log rows
//      at all) — the case that was previously impossible

//
// The REAL MySQL test DB (beamos_test via npm test); the endpoint is the real
// dashboard-reports router behind requireAuth + resolveTenancy (helpers/inprocess-app.js).
// Fixtures are test-owned (oh- prefix, generated ids). runOutageHistory and the
// platform-wide detector scan EVERY device in the database, and tests 2-3 assert exact
// totals, so before() checks the precondition explicitly: no other workspace device has
// a completed outage in the recorder's window and outage_history is empty (true on the
// runner's freshly recreated beamos_test; a clear failure instead of a wrong count if a
// future test leaves such rows). outage_history and device_status_log have no FK to
// devices: this file deletes its own rows by device id; the rest goes with the users.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const { db } = require('../db/database');
const config = require('../config');
const { generateToken } = require('../middleware/auth');
const { detectOutages } = require('../lib/outage-detection');
const { runOutageHistory } = require('../services/outage-history');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `oh-${randTag()}`;
const id = (name) => `${P}-${name}`;
const DEV = (name) => id(name); // device ids
const ID = { userA: id('user-a'), userB: id('user-b'), orgA: id('org-a'), orgB: id('org-b'), wsA: id('ws-a'), wsB: id('ws-b') };
const devices = [];

const D = 86400;
const H = 3600;
const now = Math.floor(Date.now() / 1000);

const dev = (name, ws, label, sort) => {
  devices.push(DEV(name));
  return db.prepare('INSERT INTO devices (id, workspace_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, 0)').run(DEV(name), ws, label, sort || 0);
};
const log = (name, status, ago) =>
  db.prepare('INSERT INTO device_status_log (device_id, status, timestamp) VALUES (?, ?, ?)').run(DEV(name), status, now - ago);

let app;
let base;
let tokA;
let tokB;

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/dashboard/reports'] });
  base = app.base;

  // Precondition (see header): nothing else for the platform-wide recorder to find.
  const lookback = now - Math.round(config.statusLogRetentionDays * D);
  const foreign = (await detectOutages(db, { sinceEpoch: lookback, untilEpoch: now }))
    .filter((o) => o.outage_end != null && o.workspace_id != null);
  assert.deepEqual(foreign, [], 'precondition: no other device has a completed outage in the recorder window');
  assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM outage_history').get()).n), 0, 'precondition: outage_history starts empty');

  // --- tenants / devices ---
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await insertUser(db, { id: ID.userA, email: `${P}-a@t.test`, role: 'user', password_hash: null, auth_provider: 'local' });
  await insertUser(db, { id: ID.userB, email: `${P}-b@t.test`, role: 'user', password_hash: null, auth_provider: 'local' });
  const org = "INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')";
  await run(org, ID.orgA, `${P} A`, ID.userA);
  await run(org, ID.orgB, `${P} B`, ID.userB);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.wsA, ID.orgA, 'WS A');
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.wsB, ID.orgB, 'WS B');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.wsA, ID.userA);
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.wsB, ID.userB);

  // Same dev1..dev4 fixture as sla-overview.test.js (Stage 1's hand-checked cases).
  await dev('dev1', ID.wsA, 'Lobby', 1);
  await dev('dev2', ID.wsA, 'Cafeteria', 2);
  await dev('dev3', ID.wsA, 'Reception', 3);
  await dev('dev4', ID.wsA, 'Boardroom', 4);
  await dev('dev-b', ID.wsB, 'Other tenant', 1);

  // dev1: two completed outages — 3600s and 1800s
  await log('dev1', 'offline', 10 * H); await log('dev1', 'online', 9 * H);
  await log('dev1', 'offline', 5 * H); await log('dev1', 'online', Math.round(4.5 * H));
  // dev2: ongoing outage (no recovery) — NOT a completed outage
  await log('dev2', 'online', 20 * H); await log('dev2', 'offline', 6 * H);
  // dev3: leading 'online' (phantom guard) then ongoing offline
  await log('dev3', 'online', 8 * H); await log('dev3', 'offline', 2 * H);
  // dev4: offline + offline_timeout + online -> ONE 3600s completed outage
  await log('dev4', 'offline', 12 * H); await log('dev4', 'offline_timeout', Math.round(11.5 * H)); await log('dev4', 'online', 11 * H);
  // dev-b: one completed 3600s outage in the other workspace
  await log('dev-b', 'offline', 9 * H); await log('dev-b', 'online', 8 * H);

  tokA = generateToken({ id: ID.userA, email: `${P}-a@t.test`, role: 'user' }, ID.wsA);
  tokB = generateToken({ id: ID.userB, email: `${P}-b@t.test`, role: 'user' }, ID.wsB);
});

test.after(async () => {
  try {
    if (app) {
      // No FK to devices on either table: delete this file's rows explicitly.
      for (const d of devices) {
        await db.prepare('DELETE FROM outage_history WHERE device_id = ?').run(d);
        await db.prepare('DELETE FROM device_status_log WHERE device_id = ?').run(d);
      }
      await cleanupUsers(db, [ID.userB, ID.userA]);
    }
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

const sinceAll = now - 40 * D;
const key = (o) => `${o.device_id}:${o.outage_start}:${o.outage_end}`;

// --- 1. shared detector: scheduler path == endpoint path ------------------
test('detectOutages returns identical outages platform-wide and workspace-scoped', async () => {
  const platformWide = await detectOutages(db, { sinceEpoch: sinceAll, untilEpoch: now });
  const wsA = await detectOutages(db, { sinceEpoch: sinceAll, untilEpoch: now, workspaceId: ID.wsA });

  // platform-wide sees ws-b too; ws-a scoped does not.
  assert.ok(platformWide.some((o) => o.device_id === DEV('dev-b')));
  assert.ok(!wsA.some((o) => o.device_id === DEV('dev-b')));

  // ...but for the ws-a devices the two calls agree exactly.
  const onlyA = (rows) => rows.filter((o) => devices.includes(o.device_id) && o.device_id !== DEV('dev-b')).map(key).sort();
  assert.deepEqual(onlyA(platformWide), onlyA(wsA));

  // and the hand-checked shape: dev1 x2 completed, dev4 x1 completed,
  // dev2 + dev3 each one ongoing (outage_end null).
  const byDev = {};
  for (const o of wsA) (byDev[o.device_id] ||= []).push(o);
  const dv = (name) => byDev[DEV(name)];
  assert.equal(dv('dev1').length, 2);
  assert.deepEqual(dv('dev1').map((o) => o.outage_end - o.outage_start), [3600, 1800]);
  assert.equal(dv('dev4').length, 1);
  assert.equal(dv('dev4')[0].outage_end - dv('dev4')[0].outage_start, 3600);
  assert.equal(dv('dev2').length, 1);
  assert.equal(dv('dev2')[0].outage_end, null);
  assert.equal(dv('dev3').length, 1);
  assert.equal(dv('dev3')[0].outage_end, null);
});

// --- 2. recorder idempotency -------------------------------------------
test('runOutageHistory is idempotent — a second run inserts nothing', async () => {
  const first = await runOutageHistory(db, { now: now * 1000 });
  // completed outages: dev1 x2, dev4 x1, dev-b x1 = 4
  assert.equal(first.completed, 4);
  assert.equal(first.inserted, 4);

  const rowsAfterFirst = Number((await db.prepare('SELECT COUNT(*) AS n FROM outage_history').get()).n);
  assert.equal(rowsAfterFirst, 4);

  const second = await runOutageHistory(db, { now: now * 1000 });
  assert.equal(second.completed, 4);
  assert.equal(second.inserted, 0, 'unique (device_id, started_at) makes the re-run a no-op');
  assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM outage_history').get()).n), 4);

  // ongoing outages (dev2, dev3) were never written.
  assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM outage_history WHERE device_id IN (?, ?)').get(DEV('dev2'), DEV('dev3'))).n), 0);

  // the UNIQUE constraint itself holds against a direct duplicate insert. (MySQL rejects
  // the async insert with ER_DUP_ENTRY "Duplicate entry ..."; SQLite threw "UNIQUE".)
  const dup = () =>
    db.prepare('INSERT INTO outage_history (device_id, workspace_id, started_at, ended_at, duration_seconds) VALUES (?,?,?,?,?)')
      .run(DEV('dev1'), ID.wsA, now - 10 * H, now - 9 * H, 3600);
  await assert.rejects(dup, /Duplicate entry/);
});

// --- 3. end-to-end: a fresh completed outage flows into outage_history ---
test('end-to-end: seed a completed outage, run the recorder, row appears with correct duration', async () => {
  await dev('dev-e2e', ID.wsA, 'E2E', 9);
  await log('dev-e2e', 'offline', 3 * H);
  await log('dev-e2e', 'online', 1 * H); // 2h outage

  const r = await runOutageHistory(db, { now: now * 1000 });
  assert.ok(r.inserted >= 1);

  const row = await db.prepare('SELECT * FROM outage_history WHERE device_id = ?').get(DEV('dev-e2e'));
  assert.equal(row.workspace_id, ID.wsA);
  assert.equal(row.started_at, now - 3 * H);
  assert.equal(row.ended_at, now - 1 * H);
  assert.equal(row.duration_seconds, 2 * H);
});

// --- 4. the fix: MTTR over a window LONGER than status-log retention -----
test('MTTR is computed from outage_history for outages older than the 3-day status-log window', async () => {
  // dev-hist has NO device_status_log rows at all (simulating that they were
  // pruned long ago) — only outage_history rows, 35 / 20 / 10 days back.
  await dev('dev-hist', ID.wsA, 'Archive', 20);
  const histRow = (startAgoDays, dur) =>
    db.prepare('INSERT INTO outage_history (device_id, workspace_id, started_at, ended_at, duration_seconds) VALUES (?,?,?,?,?)')
      .run(DEV('dev-hist'), ID.wsA, now - startAgoDays * D, now - startAgoDays * D + dur, dur);
  await histRow(35, 7200); // 2h  — outside the default ~30-day window
  await histRow(20, 3600); // 1h
  await histRow(10, 1800); // 0.5h

  // The live detector genuinely can't see any of this — no status-log rows.
  const live = await detectOutages(db, { sinceEpoch: now - 40 * D, untilEpoch: now, workspaceId: ID.wsA });
  assert.ok(!live.some((o) => o.device_id === DEV('dev-hist')));

  // 60-day window -> all three historical outages (incl. the 35-day-old one that
  // is far outside any status-log retention) -> MTTR = (7200+3600+1800)/3 = 4200
  const res = await fetch(`${base}/api/dashboard/reports/sla-overview?start=${iso(now - 60 * D)}&end=${iso(now)}`,
    { headers: { Authorization: `Bearer ${tokA}` } });
  assert.equal(res.status, 200);
  const d = byId((await res.json()).devices)[DEV('dev-hist')];
  assert.equal(d.completed_outages, 3);
  assert.equal(d.mttr_seconds, 4200);

  // default (~30-day) window excludes the 30-day-old outage -> MTTR = (3600+1800)/2 = 2700
  const res2 = await fetch(`${base}/api/dashboard/reports/sla-overview`, { headers: { Authorization: `Bearer ${tokA}` } });
  const d2 = byId((await res2.json()).devices)[DEV('dev-hist')];
  assert.equal(d2.completed_outages, 2);
  assert.equal(d2.mttr_seconds, 2700);
});

// --- 5. outage_history MTTR is workspace-scoped -------------------------
test('sla-overview MTTR from outage_history never crosses workspaces', async () => {
  await runOutageHistory(db, { now: now * 1000 }); // make sure dev-b's outage is recorded
  const bodyB = await (await fetch(`${base}/api/dashboard/reports/sla-overview?start=${iso(now - 60 * D)}`,
    { headers: { Authorization: `Bearer ${tokB}` } })).json();
  assert.deepEqual(bodyB.devices.map((x) => x.device_id), [DEV('dev-b')]);
  assert.equal(byId(bodyB.devices)[DEV('dev-b')].mttr_seconds, 3600);

  const bodyA = await (await fetch(`${base}/api/dashboard/reports/sla-overview?start=${iso(now - 60 * D)}`,
    { headers: { Authorization: `Bearer ${tokA}` } })).json();
  assert.ok(!bodyA.devices.some((x) => x.device_id === DEV('dev-b')));
});

// --- 6. Step 5 Stage A: likely_cause is classified end-to-end ------------
test('runOutageHistory classifies each new outage: weak_wifi / low_storage / correlated_outage / unknown', async () => {
  const tele = (device, rssi, storeMb, ago) =>
    db.prepare('INSERT INTO device_telemetry (device_id, wifi_rssi, storage_free_mb, reported_at) VALUES (?,?,?,?)')
      .run(DEV(device), rssi, storeMb, now - ago);

  // (times chosen to sit clear of the fixture's -2h..-12h outage cluster,
  // including dev2/dev3's ongoing outages, so each scenario is isolated.)

  // weak Wi-Fi right before a 1h outage
  await dev('dev-wifi', ID.wsA, 'Weak WiFi', 30);
  await log('dev-wifi', 'offline', 14 * H); await log('dev-wifi', 'online', 13 * H);
  await tele('dev-wifi', -82, 9000, 14 * H + 15);

  // low storage right before a 30m outage (Wi-Fi fine)
  await dev('dev-store', ID.wsA, 'Low Storage', 31);
  await log('dev-store', 'offline', 16 * H); await log('dev-store', 'online', Math.round(15.5 * H));
  await tele('dev-store', -58, 300, 16 * H + 12);

  // two devices in ws-a dropping ~2 min apart -> correlated for BOTH
  await dev('dev-corr1', ID.wsA, 'Corr 1', 32);
  await dev('dev-corr2', ID.wsA, 'Corr 2', 33);
  await log('dev-corr1', 'offline', 18 * H); await log('dev-corr1', 'online', Math.round(17.5 * H));
  await log('dev-corr2', 'offline', 18 * H - 120); await log('dev-corr2', 'online', 17 * H);

  // healthy telemetry, no correlated peers -> unknown
  await dev('dev-clean', ID.wsA, 'Clean', 34);
  await log('dev-clean', 'offline', 20 * H); await log('dev-clean', 'online', Math.round(19.5 * H));
  await tele('dev-clean', -55, 9000, 20 * H + 10);

  // multi-signal: weak Wi-Fi AND a correlated peer -> correlated wins
  await dev('dev-multi', ID.wsA, 'Multi', 35);
  await dev('dev-multi-peer', ID.wsA, 'Multi Peer', 36);
  await log('dev-multi', 'offline', 22 * H); await log('dev-multi', 'online', Math.round(21.5 * H));
  await log('dev-multi-peer', 'offline', 22 * H - 60); await log('dev-multi-peer', 'online', 21 * H);
  await tele('dev-multi', -85, 9000, 22 * H + 10);

  const r = await runOutageHistory(db, { now: now * 1000 });
  assert.ok(r.inserted >= 6);
  assert.ok(r.causeTally && typeof r.causeTally === 'object');

  const cause = async (d) => (await db.prepare('SELECT likely_cause FROM outage_history WHERE device_id = ?').get(DEV(d))).likely_cause;
  assert.equal(await cause('dev-wifi'), 'weak_wifi');
  assert.equal(await cause('dev-store'), 'low_storage');
  assert.equal(await cause('dev-corr1'), 'correlated_outage');
  assert.equal(await cause('dev-corr2'), 'correlated_outage');
  assert.equal(await cause('dev-clean'), 'unknown');
  assert.equal(await cause('dev-multi'), 'correlated_outage', 'correlated beats the weak-wifi reading');
  assert.equal(await cause('dev-multi-peer'), 'correlated_outage');

  // the fixture's pre-Step-5 outages (no telemetry, no peers) -> unknown
  assert.equal(await cause('dev1'), 'unknown');

  // a second run neither re-classifies nor duplicates
  const before = await db.prepare('SELECT device_id, likely_cause FROM outage_history WHERE device_id LIKE ? ORDER BY device_id').all(`${P}-dev-%`);
  const r2 = await runOutageHistory(db, { now: now * 1000 });
  assert.equal(r2.inserted, 0);
  assert.deepEqual(await db.prepare('SELECT device_id, likely_cause FROM outage_history WHERE device_id LIKE ? ORDER BY device_id').all(`${P}-dev-%`), before);
});

function iso(sec) { return new Date(sec * 1000).toISOString().slice(0, 10); }
function byId(devices) { return Object.fromEntries(devices.map((d) => [d.device_id, d])); }

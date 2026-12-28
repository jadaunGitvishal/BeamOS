'use strict';

// GET /api/reports/export - the Zone column (last column) in CSV, XLSX, PDF and JSON.
//   - a zone play shows its layout zone's name
//   - a full-screen play (zone_id NULL) shows an empty cell
//   - a play whose zone no longer exists shows "Deleted zone"
//   - the other six columns keep their order (Zone is appended, not inserted)
//
// Real routes/reports.js behind the real middleware chain (helpers/inprocess-app.js),
// against the real MySQL test DB. Fixtures are test-owned (rz- prefix) and removed with
// the user's org.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `rz-${randTag()}`;
const id = (name) => `${P}-${name}`;
const ID = {
  admin: id('admin'), org: id('org'), ws: id('ws'), dev: id('dev'),
  layout: id('layout'), zoneLeft: id('zone-left'), zoneGone: id('zone-gone'),
};
const HEADERS = ['Device', 'Content', 'Started', 'Ended', 'Duration (sec)', 'Completed', 'Zone'];
let app;
let token;

const get = (p) => fetch(app.base + p, { headers: { Authorization: `Bearer ${token}` } });

before(async () => {
  app = await startInProcessApp({ only: ['/api/reports'] });
  const run = (sql, ...p) => app.db.prepare(sql).run(...p);
  await insertUser(app.db, { id: ID.admin, email: `${ID.admin}@t.test`, name: ID.admin, password_hash: null, auth_provider: 'local', role: 'user' });
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.admin);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')", ID.org, ID.admin);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'WS');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.admin);
  await run("INSERT INTO devices (id, workspace_id, name) VALUES (?, ?, 'Lobby')", ID.dev, ID.ws);
  await run("INSERT INTO layouts (id, user_id, workspace_id, name) VALUES (?, ?, ?, 'Split')", ID.layout, ID.admin, ID.ws);
  await run("INSERT INTO layout_zones (id, layout_id, name) VALUES (?, ?, 'Left banner')", ID.zoneLeft, ID.layout);

  const NOW = Math.floor(Date.now() / 1000);
  const play = (name, zoneId, ago) => run(
    'INSERT INTO play_logs (device_id, zone_id, content_name, started_at, ended_at, duration_sec, completed) VALUES (?, ?, ?, ?, ?, 10, 1)',
    ID.dev, zoneId, name, NOW - ago, NOW - ago + 10,
  );
  await play('RZ full screen', null, 300);
  await play('RZ zone play', ID.zoneLeft, 200);
  await play('RZ gone zone', ID.zoneGone, 100);

  token = generateToken({ id: ID.admin, email: `${ID.admin}@t.test`, role: 'user' }, ID.ws);
});

after(async () => {
  try {
    if (app) {
      await app.db.prepare('DELETE FROM play_logs WHERE device_id = ?').run(ID.dev);
      await cleanupUsers(app.db, [ID.admin]);
    }
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

const zoneOf = (rows, name) => rows.find((r) => r[1] === name)?.[6];

test('json: Zone is the last column; zone name, empty for full screen, "Deleted zone"', async () => {
  const r = await get(`/api/reports/export?format=json&device_id=${ID.dev}`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(body.columns, HEADERS);
  assert.equal(body.rows.length, 3);
  assert.equal(zoneOf(body.rows, 'RZ zone play'), 'Left banner');
  assert.equal(zoneOf(body.rows, 'RZ full screen'), '');
  assert.equal(zoneOf(body.rows, 'RZ gone zone'), 'Deleted zone');
});

test('csv: header ends with Zone; each row ends with its zone', async () => {
  const r = await get(`/api/reports/export?format=csv&device_id=${ID.dev}`);
  assert.equal(r.status, 200);
  const lines = (await r.text()).split(/\r?\n/).filter(Boolean);
  assert.equal(lines[0], HEADERS.join(','));
  const line = (name) => lines.find((l) => l.includes(name));
  assert.match(line('RZ zone play'), /,"Left banner"$/);
  assert.match(line('RZ full screen'), /,Yes,""$/);
  assert.match(line('RZ gone zone'), /,"Deleted zone"$/);
});

test('xlsx: header row ends with Zone and the zone cells are filled', async () => {
  const r = await get(`/api/reports/export?format=xlsx&device_id=${ID.dev}`);
  assert.equal(r.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
  const ws = wb.worksheets[0];
  const header = ws.getRow(1).values.slice(1).map(String);
  assert.deepEqual(header, HEADERS);
  const rows = [];
  ws.eachRow((row, n) => { if (n > 1) rows.push(row.values.slice(1).map((v) => (v == null ? '' : String(v)))); });
  assert.equal(zoneOf(rows, 'RZ zone play'), 'Left banner');
  assert.equal(zoneOf(rows, 'RZ gone zone'), 'Deleted zone');
  assert.ok(!zoneOf(rows, 'RZ full screen'), 'full-screen play has an empty zone cell');
});

test('pdf: the Zone header and zone names are in the document', async () => {
  const r = await get(`/api/reports/export?format=pdf&device_id=${ID.dev}`);
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.slice(0, 5).toString('latin1'), '%PDF-');
  const { extractCells } = require('../scripts/pdf-text-dump');
  const tmp = path.join(os.tmpdir(), `rz-${crypto.randomBytes(4).toString('hex')}.pdf`);
  fs.writeFileSync(tmp, buf);
  let text;
  try { text = extractCells(tmp).map((c) => c.str).join(' '); } finally { fs.unlinkSync(tmp); }
  assert.match(text, /\bZone\b/);
  assert.match(text, /Left banner/);
  assert.match(text, /Deleted zone/);
});

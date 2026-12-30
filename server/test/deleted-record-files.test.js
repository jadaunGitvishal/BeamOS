'use strict';

// Deleting a display, a workspace, an organization, a user or a content item also removes
// its files and the rows that name it without a foreign key (lib/user-deletion.js,
// lib/stored-files.js). Files of other records, audit entries and the billing rollup stay.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Files of this test go to their own folder. Set before config is loaded.
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'beamos-delete-test-'));
process.env.UPLOADS_DIR = uploads;
for (const d of ['content', 'screenshots']) fs.mkdirSync(path.join(uploads, d), { recursive: true });

const { insertUser, insertRow } = require('./helpers/pii-rows');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { verifyChain } = require('../lib/activity-chain');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `drf-${randTag()}`;
const id = crypto.randomUUID;
const users = [];
let app;
let admin;

const insert = async (table, row) => {
  const keys = Object.keys(row);
  await db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(row));
  return row.id;
};
const file = (dir, name) => { fs.writeFileSync(path.join(uploads, dir, name), name); return name; };
const there = (dir, name) => fs.existsSync(path.join(uploads, dir, name));
const rowsFor = async (table, column, value) => Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(value)).n);
const del = async (url, u = admin, ws) => {
  const r = await fetch(app.base + url, { method: 'DELETE', headers: { authorization: `Bearer ${u.token}`, ...(ws ? { 'x-workspace-id': ws } : {}) } });
  assert.equal(r.status, 200, `${url}: ${r.status} ${await r.text()}`);
};

async function mkUser(role = 'user') {
  const uid = `${P}-${randTag()}`;
  const email = `${uid}@x.local`;
  await insertUser(db, { id: uid, email, name: uid, password_hash: 'x', auth_provider: 'local', role });
  users.push(uid);
  return { id: uid, token: generateToken({ id: uid, email, role }, null) };
}

const DEVICE_TABLES = ['device_status_log', 'player_debug_logs', 'outage_history', 'outage_escalations', 'warranty_alerts', 'screenshots'];
const WORKSPACE_TABLES = ['outage_history', 'outage_escalations', 'warranty_alerts', 'ticket_escalations', 'agency_notifications'];

// A user with their own organization: one workspace, one display and one content item.
async function tenant() {
  const u = await mkUser();
  const t = { user: u, org: id(), ws: id(), device: id(), content: id() };
  await insert('organizations', { id: t.org, name: P, owner_user_id: u.id, plan_id: 'enterprise', subscription_status: 'active' });
  await insert('organization_members', { organization_id: t.org, user_id: u.id, role: 'org_owner' });
  await insert('workspaces', { id: t.ws, organization_id: t.org, name: P, created_by: u.id });
  await insert('workspace_members', { workspace_id: t.ws, user_id: u.id, role: 'workspace_admin' });
  await insert('devices', { id: t.device, user_id: u.id, workspace_id: t.ws, name: P });
  t.files = { content: [`${id()}.jpg`, `thumb_${id()}.jpg`], screenshots: [`${t.device}_1.jpg`, `${t.device}_latest.jpg`] };
  for (const dir in t.files) for (const f of t.files[dir]) file(dir, f);
  await insert('content', { id: t.content, user_id: u.id, workspace_id: t.ws, filename: 'x', mime_type: 'image/jpeg', filepath: t.files.content[0], thumbnail_path: t.files.content[1] });
  // The second screenshot file has no row any more; it still belongs to the display.
  await insert('screenshots', { device_id: t.device, filepath: t.files.screenshots[0] });

  await insert('device_status_log', { device_id: t.device, status: 'offline' });
  await insert('player_debug_logs', { device_id: t.device, url: 'x' });
  await insert('device_usage_daily', { device_id: t.device, day: '2026-01-01', online_seconds: 5 });
  await insert('outage_history', { device_id: t.device, workspace_id: t.ws, started_at: 1, ended_at: 2, duration_seconds: 1 });
  const mail = { recipient_email: `${P}@x.local`, workspace_id: t.ws };
  await insertRow(db, 'outage_escalations', { device_id: t.device, outage_start: 1, ...mail });
  await insertRow(db, 'warranty_alerts', { device_id: t.device, warranty_expiry_date: '2026-01-01', ...mail });
  await insertRow(db, 'ticket_escalations', { ticket_id: id(), ...mail });
  await insert('agency_notifications', { workspace_id: t.ws, token_id: 'x', playlist_id: 'x', action: 'draft' });
  return t;
}
async function gone(t, { workspace }) {
  for (const f of t.files.screenshots) assert.equal(there('screenshots', f), false, f);
  for (const table of DEVICE_TABLES) assert.equal(await rowsFor(table, 'device_id', t.device), 0, table);
  for (const table of WORKSPACE_TABLES) {
    const n = await rowsFor(table, 'workspace_id', t.ws);
    if (workspace) assert.equal(n, 0, table);
  }
  for (const f of t.files.content) assert.equal(there('content', f), !workspace, f);
  assert.equal(await rowsFor('device_usage_daily', 'device_id', t.device), 1, 'the billing rollup stays');
}
// The entry of a request is written after its answer, so the chain gets a moment to be complete.
async function chainOk() {
  let chain;
  for (let i = 0; i < 100; i++) {
    chain = await verifyChain(db);
    if (chain.ok) return;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  assert.fail(JSON.stringify(chain.failures));
}
async function untouched(t) {
  for (const dir in t.files) for (const f of t.files[dir]) assert.equal(there(dir, f), true, f);
  for (const table of DEVICE_TABLES) assert.equal(await rowsFor(table, 'device_id', t.device), 1, table);
  for (const table of WORKSPACE_TABLES) assert.equal(await rowsFor(table, 'workspace_id', t.ws), 1, table);
}

let other;
test.before(async () => {
  app = await startInProcessApp({ only: ['/api/devices', '/api/content', '/api/admin'] });
  admin = await mkUser('platform_admin');
  other = await tenant();
});
test.after(async () => {
  try {
    if (app) {
      await cleanupUsers(db, [...users].reverse());
      await db.prepare("DELETE FROM device_usage_daily WHERE day = '2026-01-01' AND online_seconds = 5").run();
    }
  } finally {
    if (app) await app.stop(); else await db.close();
    fs.rmSync(uploads, { recursive: true, force: true });
  }
});

test('deleting a display removes its screenshots and rows', async () => {
  const t = await tenant();
  await del(`/api/devices/${t.device}`, t.user, t.ws);
  await gone(t, { workspace: false });
  await untouched(other);
});

test('deleting a workspace, an organization or a user removes all of it and keeps the audit entries', async () => {
  for (const url of [(t) => `/api/admin/workspaces/${t.ws}`, (t) => `/api/admin/orgs/${t.org}`, (t) => `/api/auth/users/${t.user.id}`]) {
    const t = await tenant();
    await insert('otp_codes', { id: id(), purpose: 'login', phone_hash: 'x', ip_hash: 'x', user_id: t.user.id, code_hash: 'x', sender: 'dummy', expires_at: 1, created_at: 1 });
    await insert('session_refusals', { session_id: id(), user_id: t.user.id, expires_at: 1 });
    const before = Number((await db.prepare('SELECT COUNT(*) AS n FROM activity_log').get()).n);
    await del(url(t));
    await gone(t, { workspace: true });
    if (url(t).includes('/users/')) for (const table of ['otp_codes', 'session_refusals']) assert.equal(await rowsFor(table, 'user_id', t.user.id), 0, table);
    assert.ok(Number((await db.prepare('SELECT COUNT(*) AS n FROM activity_log').get()).n) >= before);
    await chainOk();
    await untouched(other);
  }
});

test('a file that another record uses stays', async () => {
  const t = await tenant();
  const [byRow, byText] = t.files.content;
  const own = { user_id: other.user.id, workspace_id: other.ws };
  const row = await insert('content', { id: id(), ...own, filename: 'same file', mime_type: 'image/jpeg', filepath: byRow });
  const widget = await insert('widgets', { id: id(), ...own, widget_type: 'text', name: 'x', config: JSON.stringify({ src: `/uploads/content/${byText}` }) });
  await insert('screenshots', { device_id: other.device, filepath: t.files.screenshots[0] });
  await del(`/api/admin/workspaces/${t.ws}`);
  assert.deepEqual([there('content', byRow), there('content', byText), there('screenshots', t.files.screenshots[0])], [true, true, true]);
  assert.equal(there('screenshots', t.files.screenshots[1]), false);

  // The last record that uses it takes the file along.
  await db.prepare('DELETE FROM widgets WHERE id = ?').run(widget);
  await del(`/api/content/${row}`, other.user, other.ws);
  assert.equal(there('content', byRow), false);
});

test('files stay when the database refuses the delete', async () => {
  const t = await tenant();
  const { deleteWorkspaceCascade } = require('../lib/user-deletion');
  const failing = {
    ...db,
    transaction: (fn) => db.transaction(async (tx) => { await fn(tx); throw new Error('refused'); }),
  };
  await assert.rejects(deleteWorkspaceCascade(failing, { workspaceId: t.ws }), /refused/);
  await untouched(t);
});

test('a status that arrives after the delete leaves no row', async () => {
  const writer = require('../lib/status-log-writer');
  const t = await tenant();
  await del(`/api/devices/${t.device}`, t.user, t.ws);
  writer.record(t.device, 'offline');
  writer.record(other.device, 'online');
  await writer.flushNow();
  assert.equal(await rowsFor('device_status_log', 'device_id', t.device), 0);
  assert.equal(await rowsFor('device_status_log', 'device_id', other.device), 2);
});

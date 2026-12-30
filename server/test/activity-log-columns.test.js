'use strict';

// What a new activity_log row holds, for real requests against the real routers and the
// MySQL test database:
//   - device_id is the ID of an existing display or NULL; the ID of any other item
//     (playlist, group, layout, workspace, region, deleted display) is in details;
//   - organization_id comes from the workspace, or from the route when a request has only
//     an organization;
//   - was_acting_as / acting_user_id follow req.actingAs, on the request row and on the
//     rows a route writes itself;
//   - the chain over all of these rows verifies.
// (POST /api/provision/pair lives in server.js, outside this in-process app.)

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { insertUser, readAudit } = require('./helpers/pii-rows');
const { generateToken } = require('../middleware/auth');
const { auditInTx, logActivity } = require('../services/activity');
const { verifyChain } = require('../lib/activity-chain');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const { maxAuditId, waitForAuditRows } = require('./helpers/wait-for-audit');

const P = `ac-${randTag()}`;
const F = {};
let app;
let since0;
const users = [];

async function mkUser(name, wsId) {
  const user = { id: `${P}-${name}`, email: `${P}-${name}@x.local`, role: 'user' };
  await insertUser(app.db, { ...user, name, password_hash: 'x', auth_provider: 'local' });
  users.push(user.id);
  return { ...user, token: generateToken(user, wsId) };
}

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/devices', '/api/playlists', '/api/groups', '/api/layouts', '/api/tokens', '/api/organizations', '/api/workspaces'] });
  app.app.set('io', { of: () => ({ adapter: { rooms: { get: () => undefined } }, to: () => ({ emit: () => {} }) }) });
  since0 = await maxAuditId(app.db);
  const run = (sql, ...p) => app.db.prepare(sql).run(...p);
  F.org = crypto.randomUUID();
  F.ws = crypto.randomUUID();
  F.owner = await mkUser('owner', F.ws); // organization owner, not a member of the workspace
  F.editor = await mkUser('editor', F.ws);
  F.viewer = await mkUser('viewer', F.ws);
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", F.org, `${P} Org`, F.owner.id);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')", F.org, F.owner.id);
  await run('INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, ?, ?)', F.ws, F.org, `${P} WS`, F.owner.id);
  for (const [u, role] of [[F.editor, 'workspace_editor'], [F.viewer, 'workspace_viewer']]) {
    await run('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)', F.ws, u.id, role);
  }
  F.dev = `${P}-dev`;
  F.gone = `${P}-gone`;
  for (const d of [F.dev, F.gone]) await run("INSERT INTO devices (id, name, status, workspace_id) VALUES (?, 'D', 'offline', ?)", d, F.ws);
  F.pl = `${P}-pl`;
  await run('INSERT INTO playlists (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', F.pl, F.editor.id, F.ws, 'PL');
  F.grp = `${P}-grp`;
  await run('INSERT INTO device_groups (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', F.grp, F.editor.id, F.ws, 'G');
  await run('INSERT INTO device_group_members (device_id, group_id) VALUES (?, ?)', F.dev, F.grp);
  F.layout = `${P}-lay`;
  await run('INSERT INTO layouts (id, user_id, workspace_id, name) VALUES (?, ?, ?, ?)', F.layout, F.editor.id, F.ws, 'L');
});

test.after(async () => {
  if (!app) return;
  try { await cleanupUsers(app.db, [F.editor?.id, F.viewer?.id, F.owner?.id]); } finally { await app.stop(); }
});

// Sends the request and returns its row(s) in the order of `actions`. Not in id order: rows
// written without waiting for each other can land either way round.
async function send(user, method, path, body, status, actions) {
  const sinceId = await maxAuditId(app.db);
  const r = await fetch(app.base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${user.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(r.status, status, `${method} ${path}: ${await r.text()}`);
  await waitForAuditRows(app.db, { sinceId, userId: user.id, actions });
  const rows = (await readAudit(app.db, 'id > ? AND user_id = ?', [sinceId, user.id])).filter((x) => actions.includes(x.action));
  assert.equal(rows.length, actions.length, 'one row per action');
  return actions.map((a) => rows.find((x) => x.action === a));
}
const cols = (r) => [r.device_id, r.workspace_id, r.organization_id, r.was_acting_as, r.acting_user_id, r.details];

test('device_id is the display, for a display route, a :deviceId and a device_id in the body', async () => {
  const [a] = await send(F.editor, 'PUT', `/api/devices/${F.dev}`, { name: 'Renamed' }, 200, ['PUT /api/devices/:id']);
  assert.deepEqual(cols(a), [F.dev, F.ws, F.org, 0, null, 'name: Renamed']);
  const [b] = await send(F.editor, 'POST', `/api/playlists/${F.pl}/assign`, { device_id: F.dev }, 200, ['POST /api/playlists/:id/assign']);
  assert.deepEqual(cols(b), [F.dev, F.ws, F.org, 0, null, `playlist_id: ${F.pl}`]);
  const [c] = await send(F.editor, 'DELETE', `/api/groups/${F.grp}/devices/${F.dev}`, undefined, 200, ['DELETE /api/groups/:id/devices/:deviceId']);
  assert.deepEqual(cols(c), [F.dev, F.ws, F.org, 0, null, `group_id: ${F.grp}`]);
});

test('the ID of another item goes into details, never into device_id', async () => {
  for (const [path, kind, itemId] of [['playlists', 'playlist', F.pl], ['groups', 'group', F.grp], ['layouts', 'layout', F.layout]]) {
    const [r] = await send(F.editor, 'PUT', `/api/${path}/${itemId}`, { name: 'New name' }, 200, [`PUT /api/${path}/:id`]);
    assert.deepEqual(cols(r), [null, F.ws, F.org, 0, null, `${kind}_id: ${itemId}, name: New name`]);
  }
});

test('a deleted display is no display any more: its ID is in details', async () => {
  const [r] = await send(F.editor, 'DELETE', `/api/devices/${F.gone}`, undefined, 200, ['DELETE /api/devices/:id']);
  assert.deepEqual(cols(r), [null, F.ws, F.org, 0, null, `device_id: ${F.gone}`]);
});

test('a refused action: the display, or the other item in details after the reason', async () => {
  const [a] = await send(F.viewer, 'PUT', `/api/devices/${F.dev}`, { name: 'x' }, 403, ['ACCESS_DENIED PUT /api/devices/:id']);
  assert.deepEqual(cols(a).slice(0, 5), [F.dev, F.ws, F.org, 0, null]);
  const [b] = await send(F.viewer, 'PUT', `/api/playlists/${F.pl}`, { name: 'x' }, 403, ['ACCESS_DENIED PUT /api/playlists/:id']);
  assert.deepEqual(cols(b).slice(0, 5), [null, F.ws, F.org, 0, null]);
  assert.ok(b.details.endsWith(`, playlist_id: ${F.pl}`) && !b.details.startsWith('playlist_id'), b.details);
});

test('organization_id from the route when only the organization is known', async () => {
  const [region, generic] = await send(F.owner, 'POST', `/api/organizations/${F.org}/regions`, { name: 'North' }, 201, ['region_created', 'POST /api/organizations/:orgId/regions']);
  assert.deepEqual([region.organization_id, region.workspace_id], [F.org, null]);
  assert.deepEqual(cols(generic), [null, null, F.org, 0, null, 'name: North']);
  const id = (await app.db.prepare('SELECT id FROM regions WHERE organization_id = ?').get(F.org)).id;
  const [named, row] = await send(F.owner, 'DELETE', `/api/organizations/${F.org}/regions/${id}`, undefined, 200, ['region_deleted', 'DELETE /api/organizations/:orgId/regions/:id']);
  assert.equal(named.organization_id, F.org);
  assert.deepEqual(cols(row), [null, null, F.org, 0, null, `region_id: ${id}`]);
  // A refused request too; an organization that doesn't exist must not lose the row (foreign key).
  const [denied] = await send(F.viewer, 'POST', `/api/organizations/${F.org}/regions`, { name: 'x' }, 403, ['ACCESS_DENIED POST /api/organizations/:orgId/regions']);
  assert.equal(denied.organization_id, F.org);
  assert.equal(await logActivity(F.viewer.id, `${P}:no-org`, null, null, null, null, null, false, `${P}-none`), true);
});

test('an organization owner who is not a member of the workspace is acting as', async () => {
  const [r] = await send(F.owner, 'PUT', `/api/playlists/${F.pl}`, { name: 'By owner' }, 200, ['PUT /api/playlists/:id']);
  assert.deepEqual(cols(r), [null, F.ws, F.org, 1, F.owner.id, `playlist_id: ${F.pl}, name: By owner`]);
  for (const row of await send(F.owner, 'POST', `/api/devices/${F.dev}/command`, { type: 'screen_off' }, 200, ['device_command_sent', 'POST /api/devices/:id/command'])) {
    assert.deepEqual(cols(row).slice(0, 5), [F.dev, F.ws, F.org, 1, F.owner.id], row.action);
  }
  for (const row of await send(F.owner, 'POST', '/api/tokens', { name: 'T', scope: 'read' }, 201, ['api_token_created', 'POST /api/tokens/'])) {
    assert.deepEqual(cols(row).slice(0, 5), [null, F.ws, F.org, 1, F.owner.id], row.action);
  }
});

test('auditInTx fills the same columns, and a row without a user is never acting as', async () => {
  const sinceId = await maxAuditId(app.db);
  await app.db.transaction((tx) => auditInTx(tx, { userId: F.owner.id, action: `${P}:tx`, deviceId: F.dev, actingAs: true }))();
  await app.db.transaction((tx) => auditInTx(tx, { action: `${P}:tx-none`, details: 'd', deviceId: F.pl, workspaceId: F.ws, actingAs: true }))();
  const [a, b] = await readAudit(app.db, 'id > ? AND action LIKE ?', [sinceId, `${P}:tx%`]);
  assert.deepEqual(cols(a), [F.dev, F.ws, F.org, 1, F.owner.id, null]);
  assert.deepEqual(cols(b), [null, F.ws, F.org, 0, null, `d, device_id: ${F.pl}`]);
});

test('the chain over every row of this file verifies', async () => {
  const report = await verifyChain(app.db, { startId: since0 + 1, endId: await maxAuditId(app.db) });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.ok(report.checked >= 20, String(report.checked));
});

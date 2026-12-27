'use strict';

// Ref 7: granular permissions and custom roles, end to end against the REAL server.js
// (spawned: the pairing and screenshot routes are inline there) and real MySQL.
//
//   1. Matrix: for every write permission, a role holding ONLY it passes that route's
//      gate, and a role holding everything EXCEPT it gets 403.
//   2. Roles API: who may use it, validation, audit rows, delete refused while in use.
//   3. Assignment: members, invites, platform Users page; no escalation; last admin.
//   4. Changes apply on the next request; tenancy isolation; fail-safe on bad data.
//   5. The security fixes: screenshots, content files, sockets, stale and pre-TOTP tokens.

const { testPhone } = require('./helpers/test-phone');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ioClient = require('socket.io-client');

const { db, initDb } = require('../db/database');
const { randTag, cleanupUsers, cleanupDevices } = require('./helpers/disposable');
const { startServer } = require('./helpers/spawn-server');
const { PERMISSION_KEYS, BUILTIN_PERMISSIONS, CATALOGUE } = require('../lib/workspace-permissions');
const jwt = require('jsonwebtoken');

const TAG = randTag();
const PASSWORD = 'ref7-custom-pass-1';
let srv, owner, other, member, member2, wsAdmin;
let W, W2, OTHER_W, ORG, OTHER_ORG;
const F = {};
const users = [];
const devices = [];
const sockets = [];

const fakeIp = () => `10.${crypto.randomInt(1, 255)}.${crypto.randomInt(1, 255)}.${crypto.randomInt(1, 255)}`;
async function j(method, path, { token, body } = {}) {
  const headers = { 'CF-Connecting-IP': fakeIp() };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${srv.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
async function register(prefix, createOrg) {
  const email = `${prefix}-${randTag()}@ref7custom.local`;
  const r = await j('POST', '/api/auth/register', { body: { phone: testPhone(), email, password: PASSWORD, name: prefix, createOrg } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  users.push(r.body.user.id);
  return { id: r.body.user.id, email, token: r.body.token, ws: r.body.current_workspace_id };
}
const orgOf = async (ws) => (await db.prepare('SELECT organization_id FROM workspaces WHERE id = ?').get(ws)).organization_id;
const roles = (org, id) => `/api/organizations/${org}/roles${id ? `/${id}` : ''}`;
async function makeRole(name, permissions, org = ORG, by = owner) {
  const r = await j('POST', roles(org), { token: by.token, body: { name: `${name} ${randTag()}`, permissions } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const row = (userId, ws = W) => db.prepare('SELECT role, custom_role_id, source FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(ws, userId);
async function hold(user, permissions, ws = W) {
  await db.prepare('DELETE FROM custom_role_permissions WHERE role_id = ?').run(F.probe);
  for (const p of permissions) await db.prepare('INSERT INTO custom_role_permissions (role_id, permission) VALUES (?, ?)').run(F.probe, p);
  await db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(ws, user.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id) VALUES (?, ?, 'workspace_viewer', ?)").run(ws, user.id, F.probe);
}
async function addDevice(name, ownerId, ws) {
  const id = crypto.randomUUID();
  await db.prepare("INSERT INTO devices (id, user_id, workspace_id, name, status) VALUES (?, ?, ?, ?, 'offline')").run(id, ownerId, ws, name);
  devices.push(id);
  return id;
}

test.before(async () => {
  await initDb();
  srv = await startServer({ name: 'custom-roles' });
  owner = await register('ref7own', true);
  other = await register('ref7other', true);
  member = await register('ref7member', false);
  member2 = await register('ref7member2', false);
  wsAdmin = await register('ref7wsadmin', false);
  W = owner.ws; OTHER_W = other.ws;
  ORG = await orgOf(W); OTHER_ORG = await orgOf(OTHER_W);
  W2 = crypto.randomUUID();
  await db.prepare('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)').run(W2, ORG, `ref7-second-${TAG}`);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')").run(W, wsAdmin.id);
  F.probe = crypto.randomUUID();
  await db.prepare('INSERT INTO custom_roles (id, organization_id, name) VALUES (?, ?, ?)').run(F.probe, ORG, `probe ${TAG}`);

  F.device = await addDevice('ref7-dev', owner.id, W);
  const create = async (path, body, token = owner.token) => {
    const r = await j('POST', path, { token, body });
    assert.ok([200, 201].includes(r.status), `${path} ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.id;
  };
  F.playlist = await create('/api/playlists', { name: 'ref7' });
  F.layout = await create('/api/layouts', { name: 'ref7', width: 1920, height: 1080 });
  F.widget = await create('/api/widgets', { name: 'ref7', widget_type: 'clock', config: {} });
  F.kiosk = await create('/api/kiosk', { name: 'ref7', config: {} });
  F.group = await create('/api/groups', { name: 'ref7' });
  F.wall = await create('/api/walls', { name: 'ref7', grid_cols: 2, grid_rows: 1 });
  F.folder = await create('/api/folders', { name: 'ref7' });
  F.schedule = await create('/api/schedules', {
    device_id: F.device, playlist_id: F.playlist, title: 'ref7', start_time: '2030-01-01T09:00:00', end_time: '2030-01-01T10:00:00',
  });
  F.content = crypto.randomUUID();
  await db.prepare("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type) VALUES (?, ?, ?, 'ref7.png', 'ref7-missing.png', 'image/png')").run(F.content, owner.id, W);
});

test.after(async () => {
  for (const s of sockets) s.close();
  try {
    if (srv) await srv.stop();
    await cleanupDevices(db, devices);
    if (W) for (const ws of [W, W2, OTHER_W]) for (const t of ['schedules', 'content']) await db.prepare(`DELETE FROM ${t} WHERE workspace_id = ?`).run(ws);
    await cleanupUsers(db, users.reverse());
  } finally {
    await db.close();
  }
});

// ------------------------------------------------------------------ 1. matrix

test('catalogue: unique keys, nested built-in roles, viewer holds no write permission', () => {
  assert.equal(new Set(PERMISSION_KEYS).size, PERMISSION_KEYS.length);
  const { workspace_viewer: v, workspace_editor: e, workspace_admin: a } = BUILTIN_PERMISSIONS;
  for (const p of v) assert.ok(e.has(p));
  for (const p of e) assert.ok(a.has(p));
  assert.deepEqual([...v].sort(), ['data.export', 'members.view', 'reports.view', 'workspace.view']);
  assert.equal(a.size, PERMISSION_KEYS.length + 1);
  for (const p of CATALOGUE) assert.ok(p.key.length <= 64 && p.label && p.description);
});

test('matrix: each permission alone opens its routes; everything but it does not', async () => {
  const w = `/api/workspaces/${W}`;
  // [permissions needed, method, path, body]. Bodies are incomplete on purpose where the
  // route would otherwise change a shared fixture: the gate runs first.
  const table = [
    [['devices.edit'], 'PUT', `/api/devices/${F.device}`, { notes: 'x' }],
    [['devices.edit'], 'POST', '/api/devices/reorder', {}],
    [['devices.assign'], 'PUT', `/api/devices/${F.device}`, { default_content_id: null }],
    [['devices.edit', 'devices.assign'], 'PUT', `/api/devices/${F.device}`, { notes: 'x', layout_id: null }],
    [['devices.control'], 'POST', `/api/devices/${F.device}/command`, {}],
    [['devices.control'], 'POST', `/api/devices/${F.device}/unblock`, {}],
    [['devices.control', 'devices.render_mode'], 'PUT', `/api/devices/${F.device}/render-mode`, { render_mode: 'legacy' }],
    [['devices.control', 'devices.lockdown'], 'POST', `/api/devices/${F.device}/command`, { type: 'enable_kiosk_lockdown' }],
    [['devices.control'], 'POST', '/api/pip', {}],
    [['devices.pair'], 'POST', '/api/provision/pair', { pairing_code: '000000' }],
    [['devices.assign'], 'PUT', `/api/layouts/device/${F.device}`, { layout_id: null }],
    [['devices.assign'], 'POST', `/api/playlists/${F.playlist}/assign`, {}],
    [['devices.assign'], 'POST', `/api/groups/${F.group}/assign-playlist`, {}],
    [['devices.assign', 'playlists.edit'], 'POST', `/api/groups/${F.group}/assign-content`, {}],
    [['devices.assign', 'playlists.edit'], 'POST', `/api/assignments/device/${F.device}`, {}],
    [['registration_codes.manage'], 'GET', `/api/provisioning/registration-codes?workspace_id=${W}`],
    [['groups.edit'], 'PUT', `/api/groups/${F.group}`, { name: 'g' }],
    [['walls.edit'], 'PUT', `/api/walls/${F.wall}`, { name: 'w' }],
    [['content.create'], 'POST', '/api/content/remote', {}],
    [['content.create'], 'POST', '/api/folders', {}],
    [['content.edit'], 'PUT', `/api/content/${F.content}`, {}],
    [['playlists.create'], 'POST', '/api/playlists', {}],
    [['playlists.edit'], 'PUT', `/api/playlists/${F.playlist}`, {}],
    [['playlists.edit'], 'POST', `/api/playlists/${F.playlist}/items`, {}],
    [['playlists.publish'], 'POST', `/api/playlists/${F.playlist}/publish`, {}],
    [['schedules.edit'], 'PUT', `/api/schedules/${F.schedule}`, {}],
    [['layouts.edit'], 'PUT', `/api/layouts/${F.layout}`, {}],
    [['widgets.edit'], 'PUT', `/api/widgets/${F.widget}`, {}],
    [['kiosk.edit'], 'PUT', `/api/kiosk/${F.kiosk}`, {}],
    [['ai.generate'], 'POST', '/api/ai/generate-design', {}],
    [['ai.settings'], 'POST', '/api/ai/models', {}],
    [['tickets.manage'], 'POST', `${w}/tickets`, {}],
    [['campaigns.manage'], 'POST', `${w}/campaigns`, {}],
    [['field_visits.log'], 'POST', `${w}/field-visits`, {}],
    [['sim_inventory.manage'], 'POST', '/api/sim-inventory', {}],
    [['reports.view'], 'GET', '/api/reports/custom/fields'],
    [['reports.view', 'data.export'], 'GET', '/api/reports/export'],
    [['reports.view'], 'GET', '/api/dashboard/runtime?period=7'],
    [['reports.view', 'data.export'], 'GET', '/api/dashboard/overview/export?format=csv'],
    [['reports.view'], 'GET', `/api/organizations/${ORG}/regions/sla-overview`],
    [['data.export'], 'GET', '/api/playlists/export'],
    [['data.export'], 'GET', '/api/dashboard/devices/export'],
    [['data.export'], 'GET', '/api/status/export'],
    [['data.import'], 'POST', '/api/status/import', {}],
    [['members.view'], 'GET', `${w}/members`],
    [['members.view', 'data.export'], 'GET', `${w}/members/export`],
    [['members.manage'], 'GET', `${w}/invites`],
    [['members.manage'], 'GET', `${w}/roles`],
    [['workspace.settings'], 'PATCH', w, {}],
    [['workspace.settings'], 'POST', '/api/white-label', {}],
    [['api_tokens.manage'], 'POST', '/api/tokens', {}],
    [['integrations.manage'], 'GET', `${w}/data-platform-export/status`],
    // last: these remove their fixture
    [['schedules.delete'], 'DELETE', `/api/schedules/${F.schedule}`],
    [['walls.delete'], 'DELETE', `/api/walls/${F.wall}`],
    [['groups.delete'], 'DELETE', `/api/groups/${F.group}`],
    [['layouts.delete'], 'DELETE', `/api/layouts/${F.layout}`],
    [['widgets.delete'], 'DELETE', `/api/widgets/${F.widget}`],
    [['kiosk.delete'], 'DELETE', `/api/kiosk/${F.kiosk}`],
    [['content.delete'], 'DELETE', `/api/content/${F.content}`],
    [['playlists.delete'], 'DELETE', `/api/playlists/${F.playlist}`],
    [['devices.delete'], 'DELETE', `/api/devices/${F.device}`],
  ];
  const covered = new Set(table.flatMap(([p]) => p));
  assert.deepEqual(PERMISSION_KEYS.filter((k) => !covered.has(k)), [], 'every permission is in the matrix');
  const problems = [];
  // In two passes, so a destructive "allowed" call never empties a later "denied" one.
  for (const [needs, method, path, body] of table) {
    for (const missing of needs) {
      await hold(member, PERMISSION_KEYS.filter((k) => k !== missing));
      const r = await j(method, path, { token: member.token, body });
      if (r.status !== 403) problems.push(`without ${missing}: ${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
    }
  }
  for (const [needs, method, path, body] of table) {
    await hold(member, needs);
    const r = await j(method, path, { token: member.token, body });
    if ([401, 403, 500].includes(r.status)) problems.push(`with only ${needs}: ${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
  assert.deepEqual(problems, []);
});

test('a role with no permissions still reads the workspace, and /me says so', async () => {
  await hold(member, []);
  for (const p of ['/api/devices', '/api/playlists', '/api/content', `/api/workspaces/${W}/tickets`]) {
    assert.equal((await j('GET', p, { token: member.token })).status, 200, p);
  }
  const me = (await j('GET', '/api/auth/me', { token: member.token })).body;
  assert.deepEqual(me.permissions, ['workspace.view']);
  assert.equal(me.current_custom_role.id, F.probe);
  assert.equal(me.current_workspace_role, 'workspace_viewer');
  const ws = me.accessible_workspaces.find((x) => x.id === W);
  assert.equal(ws.can_admin, false);
  assert.deepEqual(ws.permissions, ['workspace.view']);
});

// ------------------------------------------------------------------ 2. roles API

test('roles API: org owner and org admin only; other org, workspace admin and custom roles get 403', async () => {
  const made = await makeRole('Gate', ['content.create']);
  await hold(member, PERMISSION_KEYS);
  for (const u of [other, wsAdmin, member]) {
    assert.equal((await j('GET', roles(ORG), { token: u.token })).status, 403);
    assert.equal((await j('POST', roles(ORG), { token: u.token, body: { name: 'x1', permissions: [] } })).status, 403);
    assert.equal((await j('PUT', roles(ORG, made.id), { token: u.token, body: { permissions: PERMISSION_KEYS } })).status, 403);
    assert.equal((await j('DELETE', roles(ORG, made.id), { token: u.token })).status, 403);
  }
  // Another org's owner can't reach the role through their own org either.
  assert.equal((await j('PUT', roles(OTHER_ORG, made.id), { token: other.token, body: { name: 'stolen' } })).status, 404);
  assert.equal((await j('DELETE', roles(OTHER_ORG, made.id), { token: other.token })).status, 404);
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_admin')").run(ORG, member2.id);
  const list = await j('GET', roles(ORG), { token: member2.token });
  assert.equal(list.status, 200);
  assert.ok(list.body.custom.some((r) => r.id === made.id));
  assert.equal(list.body.permissions.length, PERMISSION_KEYS.length);
  await db.prepare('DELETE FROM organization_members WHERE organization_id = ? AND user_id = ?').run(ORG, member2.id);
});

test('roles API: validation, duplicate names, edit, audit rows', async () => {
  const bad = [
    { name: '', permissions: [] }, { name: 'a'.repeat(81), permissions: [] }, { name: 'Workspace Admin', permissions: [] },
    { name: 'ok', permissions: ['nope.nope'] }, { name: 'ok', permissions: 'content.create' }, { name: 'ok' }, { name: 'ok', permissions: ['workspace.view'] },
  ];
  for (const body of bad) assert.equal((await j('POST', roles(ORG), { token: owner.token, body })).status, 400, JSON.stringify(body));
  const a = await makeRole('Edit', ['content.create', 'content.create', 'playlists.edit']);
  assert.deepEqual(a.permissions, ['content.create', 'playlists.edit']);
  assert.equal((await j('POST', roles(ORG), { token: owner.token, body: { name: a.name.toUpperCase(), permissions: [] } })).status, 409);
  const e = await j('PUT', roles(ORG, a.id), { token: owner.token, body: { permissions: ['playlists.edit', 'playlists.publish'], description: ' d ' } });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.deepEqual([e.body.name, e.body.description, e.body.permissions], [a.name, 'd', ['playlists.edit', 'playlists.publish']]);
  assert.equal((await j('DELETE', roles(ORG, a.id), { token: owner.token })).status, 200);
  const audit = await db.prepare("SELECT action, details FROM activity_log WHERE user_id = ? AND action LIKE 'custom_role_%' AND details LIKE ? ORDER BY id").all(owner.id, `%${a.id}%`);
  assert.deepEqual(audit.map((r) => r.action), ['custom_role_created', 'custom_role_updated', 'custom_role_deleted']);
  assert.match(audit[1].details, /added: playlists\.publish, removed: content\.create/);
});

test('a role in use by a member, an invite or a mapping cannot be deleted', async () => {
  const r = await makeRole('InUse', ['tickets.manage']);
  await db.prepare('DELETE FROM workspace_members WHERE user_id = ?').run(member2.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')").run(W, member2.id);
  assert.equal((await j('PUT', `/api/workspaces/${W}/members/${member2.id}`, { token: owner.token, body: { role: r.value } })).status, 200);
  const refused = await j('DELETE', roles(ORG, r.id), { token: owner.token });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.member_count, 1);
  assert.equal((await j('PUT', `/api/workspaces/${W}/members/${member2.id}`, { token: owner.token, body: { role: 'workspace_viewer' } })).status, 200);
  const map = await j('POST', `/api/organizations/${ORG}/entra-role-mappings`, { token: owner.token, body: { claim_value: `C.${TAG}`, role: r.value, workspace_id: W } });
  assert.equal(map.status, 201, JSON.stringify(map.body));
  assert.equal(map.body.custom_role_id, r.id);
  assert.equal((await j('DELETE', roles(ORG, r.id), { token: owner.token })).status, 409);
  assert.equal((await j('DELETE', `/api/organizations/${ORG}/entra-role-mappings/${map.body.id}`, { token: owner.token })).status, 200);
  assert.equal((await j('DELETE', roles(ORG, r.id), { token: owner.token })).status, 200);
});

// ------------------------------------------------------------------ 3. assignment

test('assigning: stored fail-safe, listed by name, other org\'s role refused, back to built-in clears it', async () => {
  const r = await makeRole('Assign', ['playlists.edit']);
  const foreign = await makeRole('Foreign', PERMISSION_KEYS, OTHER_ORG, other);
  const url = `/api/workspaces/${W}/members/${member2.id}`;
  assert.equal((await j('PUT', url, { token: owner.token, body: { role: foreign.value } })).status, 400);
  assert.equal((await j('PUT', url, { token: owner.token, body: { role: 'custom:nope' } })).status, 400);
  assert.equal((await j('PUT', url, { token: owner.token, body: { role: r.value } })).body.role, r.value);
  assert.deepEqual({ ...(await row(member2.id)) }, { role: 'workspace_viewer', custom_role_id: r.id, source: null });
  const listed = (await j('GET', `/api/workspaces/${W}/members`, { token: owner.token })).body.find((m) => m.user_id === member2.id);
  assert.equal(listed.custom_role_name, r.name);
  const audit = await db.prepare("SELECT details FROM activity_log WHERE action = 'workspace_member_role_changed' AND details LIKE ? ORDER BY id DESC LIMIT 1").get(`%${r.id}%`);
  assert.match(audit.details, /role: workspace_viewer -> custom "/);
  assert.equal((await j('PUT', url, { token: owner.token, body: { role: 'workspace_editor' } })).status, 200);
  assert.equal((await row(member2.id)).custom_role_id, null);
});

test('no escalation through members.manage: cannot grant, change, remove or invite above yourself', async () => {
  await hold(member, ['members.manage', 'members.view', 'content.create']);
  const T = { token: member.token };
  const strong = await makeRole('Strong', ['content.create', 'content.delete']);
  const weak = await makeRole('Weak', ['content.create']);
  const m2 = `/api/workspaces/${W}/members/${member2.id}`;
  await db.prepare("UPDATE workspace_members SET role = 'workspace_viewer', custom_role_id = ? WHERE workspace_id = ? AND user_id = ?").run(weak.id, W, member2.id);
  for (const role of ['workspace_admin', 'workspace_editor', strong.value]) {
    assert.equal((await j('PUT', m2, { ...T, body: { role } })).status, 403, role);
    assert.equal((await j('PUT', `/api/workspaces/${W}/members/${member.id}`, { ...T, body: { role } })).status, 403, `self ${role}`);
    assert.equal((await j('POST', `/api/workspaces/${W}/invites`, { ...T, body: { email: `x-${TAG}@ref7custom.local`, role } })).status, 403, role);
    assert.equal((await j('POST', '/api/admin/users', { ...T, body: { phone: testPhone(), email: `y-${TAG}@ref7custom.local`, password: PASSWORD, workspaceId: W, role } })).status, 403, role);
  }
  // Someone stronger is out of reach...
  const adminUrl = `/api/workspaces/${W}/members/${wsAdmin.id}`;
  assert.equal((await j('PUT', adminUrl, { ...T, body: { role: weak.value } })).status, 403);
  assert.equal((await j('DELETE', adminUrl, T)).status, 403);
  // ...an equal is not (viewer needs data.export and reports.view, which this role lacks).
  assert.equal((await j('PUT', m2, { ...T, body: { role: 'workspace_viewer' } })).status, 403);
  assert.equal((await j('PUT', m2, { ...T, body: { role: weak.value } })).status, 200);
  const listed = (await j('GET', `/api/workspaces/${W}/roles`, T)).body;
  assert.equal(listed.find((r) => r.value === weak.value).assignable, true);
  assert.equal(listed.find((r) => r.value === strong.value).assignable, false);
  assert.equal(listed.find((r) => r.value === 'workspace_admin').assignable, false);
  assert.equal((await j('DELETE', m2, T)).status, 200);
  assert.equal(await row(member2.id), undefined);
});

test('the last workspace admin cannot be moved to a custom role, however strong', async () => {
  await db.prepare("DELETE FROM workspace_members WHERE workspace_id = ?").run(W2);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')").run(W2, wsAdmin.id);
  const all = await makeRole('All', PERMISSION_KEYS);
  const r = await j('PUT', `/api/workspaces/${W2}/members/${wsAdmin.id}`, { token: owner.token, body: { role: all.value } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
});

test('invites carry the custom role to the accepted membership', async () => {
  const r = await makeRole('Invited', ['tickets.manage']);
  const inv = await j('POST', `/api/workspaces/${W2}/invites`, { token: owner.token, body: { email: member2.email, role: r.value } });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  assert.equal((await j('GET', `/api/workspaces/${W2}/invites`, { token: owner.token })).body[0].custom_role_name, r.name);
  assert.equal((await j('DELETE', roles(ORG, r.id), { token: owner.token })).status, 409, 'pending invite blocks delete');
  const acc = await j('POST', `/api/auth/accept-invite/${inv.body.id}`, { token: member2.token });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  assert.equal((await row(member2.id, W2)).custom_role_id, r.id);
});

// ------------------------------------------------------------------ 4. timing + fail-safe

test('editing a role applies to its holders on the next request', async () => {
  const r = await makeRole('Live', ['playlists.create']);
  await db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(W, member2.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id) VALUES (?, ?, 'workspace_viewer', ?)").run(W, member2.id, r.id);
  const make = () => j('POST', `/api/playlists?workspace_id=${W}`, { token: member2.token, body: { name: 'live' } });
  assert.ok([200, 201].includes((await make()).status));
  assert.equal((await j('PUT', roles(ORG, r.id), { token: owner.token, body: { permissions: [] } })).status, 200);
  assert.equal((await make()).status, 403);
});

test('an API token never does more than its owner\'s custom role', async () => {
  await hold(member, ['api_tokens.manage', 'playlists.create']);
  const tok = await j('POST', '/api/tokens', { token: member.token, body: { name: 't', scope: 'full' } });
  assert.equal(tok.status, 201, JSON.stringify(tok.body));
  assert.ok([200, 201].includes((await j('POST', '/api/playlists', { token: tok.body.token, body: { name: 'tok' } })).status));
  assert.equal((await j('POST', '/api/groups', { token: tok.body.token, body: { name: 'tok' } })).status, 403);
  await hold(member, ['api_tokens.manage']);
  assert.equal((await j('POST', '/api/playlists', { token: tok.body.token, body: { name: 'tok' } })).status, 403);
});

test('an agency key never does more than its owner\'s custom role, now', async () => {
  const pl = (await j('POST', `/api/playlists?workspace_id=${W}`, { token: owner.token, body: { name: 'ref7-agency' } })).body.id;
  assert.ok(pl, 'playlist created');
  const content = crypto.randomUUID();
  await db.prepare("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type) VALUES (?, ?, ?, 'ag.png', 'ref7-ag.png', 'image/png')").run(content, owner.id, W);
  await hold(member, ['api_tokens.manage', 'playlists.edit', 'playlists.publish']);
  const tok = await j('POST', `/api/tokens?workspace_id=${W}`, {
    token: member.token, body: { name: 'agency', scope: 'agency', target_playlist_ids: [pl], auto_publish: true },
  });
  assert.equal(tok.status, 201, JSON.stringify(tok.body));
  const add = () => j('POST', `/api/agency/playlists/${pl}/items`, { token: tok.body.token, body: { content_id: content } });
  let r = await add();
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.published, true, 'owner may publish: auto-publish applies');
  await hold(member, ['api_tokens.manage', 'playlists.edit']);
  r = await add();
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.published, false, 'owner lost playlists.publish: lands as a draft');
  await hold(member, ['api_tokens.manage']);
  assert.equal((await add()).status, 403, 'owner lost playlists.edit: refused');
  await hold(member, ['api_tokens.manage', 'playlists.edit']);
  const up = await j('POST', '/api/agency/content', { token: tok.body.token });
  assert.equal(up.status, 403, `owner lacks content.create: upload refused before the file is read (${JSON.stringify(up.body)})`);
});

test('fail-safe: an unknown role string, or a role of another org, is read-only', async () => {
  const post = () => j('POST', `/api/playlists?workspace_id=${W}`, { token: member.token, body: { name: 'no' } });
  await hold(member, PERMISSION_KEYS);
  assert.ok([200, 201].includes((await post()).status));
  await db.prepare("UPDATE workspace_members SET role = 'made_up', custom_role_id = NULL WHERE workspace_id = ? AND user_id = ?").run(W, member.id);
  assert.equal((await post()).status, 403, 'before Ref 7 this was allowed');
  const foreign = await makeRole('Foreign2', PERMISSION_KEYS, OTHER_ORG, other);
  await db.prepare("UPDATE workspace_members SET role = 'workspace_admin', custom_role_id = ? WHERE workspace_id = ? AND user_id = ?").run(foreign.id, W, member.id);
  assert.equal((await post()).status, 403);
  assert.equal((await j('GET', `/api/workspaces/${W}/invites`, { token: member.token })).status, 403);
  // The role row vanishing (FK SET NULL) leaves a viewer.
  await hold(member, PERMISSION_KEYS);
  const gone = await makeRole('Gone', PERMISSION_KEYS);
  await db.prepare('UPDATE workspace_members SET custom_role_id = ? WHERE workspace_id = ? AND user_id = ?').run(gone.id, W, member.id);
  await db.prepare('DELETE FROM custom_roles WHERE id = ?').run(gone.id);
  assert.equal((await post()).status, 403);
  assert.equal((await j('GET', '/api/playlists', { token: member.token })).status, 200);
});

// ------------------------------------------------------------------ 5. security fixes

test('screenshots follow workspace access, not who paired the device', async () => {
  await db.prepare('DELETE FROM workspace_members WHERE user_id IN (?, ?)').run(member.id, member2.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')").run(W, member2.id);
  const dev = await addDevice('ref7-shot', member.id, W); // paired by member, who has since left
  const shot = (u) => j('GET', `/api/devices/${dev}/screenshot`, { token: u.token }).then((r) => [r.status, r.body && r.body.error]);
  assert.deepEqual(await shot(member), [403, 'Access denied'], 'the former member who paired it');
  assert.deepEqual(await shot(other), [403, 'Access denied'], 'another org');
  for (const u of [member2, wsAdmin, owner]) assert.deepEqual(await shot(u), [404, 'No screenshot available'], 'current members pass the gate');
  const orphan = await addDevice('ref7-orphan', null, null);
  assert.equal((await j('GET', `/api/devices/${orphan}/screenshot`, { token: owner.token })).status, 403, 'unclaimed device');
});

test('a demoted platform admin\'s old token opens no foreign content, and no foreign socket room', async () => {
  const ex = await register('ref7exadmin', false);
  await db.prepare("UPDATE users SET role = 'platform_admin' WHERE id = ?").run(ex.id);
  const login = await j('POST', '/api/auth/login', { body: { email: ex.email, password: PASSWORD } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = login.body.token;
  assert.equal(jwt.decode(token).role, 'platform_admin');
  const content = crypto.randomUUID();
  await db.prepare("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type) VALUES (?, ?, ?, 'p.png', 'ref7-none.png', 'image/png')").run(content, owner.id, W);
  const get = (t) => j('GET', `/api/content/${content}/file`, { token: t }).then((r) => r.status);
  assert.notEqual(await get(token), 403, 'while still an admin');
  await db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(ex.id);
  assert.equal(await get(token), 403, 'after demotion, same token');
  assert.notEqual(await get(owner.token), 403, 'the workspace\'s own people still can');

  const dev = await addDevice('ref7-sock', owner.id, W);
  const s = ioClient(`${srv.base}/dashboard`, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  await new Promise((ok, no) => { s.on('connect', ok); s.on('connect_error', no); });
  let ack = 'none';
  s.emit('dashboard:device-command', { device_id: dev, type: 'reboot' }, (a) => { ack = a; });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(ack === 'none' || !ack || !ack.delivered, JSON.stringify(ack));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE user_id = ? AND action = 'device_command_sent'").get(ex.id)).n, 0);
});

test('a pre-TOTP token (password only) opens no screenshot, content file or socket', async () => {
  // The real flow: enable TOTP, then log in with the password only.
  const { authenticator } = require('otplib');
  const u = await register('ref7totp', false);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')").run(W, u.id);
  const setup = await j('POST', '/api/auth/totp/setup', { token: u.token, body: { password: PASSWORD, current_password: PASSWORD } });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const en = await j('POST', '/api/auth/totp/enable', { token: u.token, body: { code: authenticator.generate(setup.body.secret), token: authenticator.generate(setup.body.secret) } });
  assert.equal(en.status, 200, JSON.stringify(en.body));
  const login = await j('POST', '/api/auth/login', { body: { email: u.email, password: PASSWORD } });
  const pending = login.body.mfa_token;
  assert.ok(pending && jwt.decode(pending).mfa_pending, JSON.stringify(login.body));
  const dev = await addDevice('ref7-mfa', owner.id, W);
  assert.equal((await j('GET', `/api/devices/${dev}/screenshot`, { token: pending })).status, 401);
  const content = crypto.randomUUID();
  await db.prepare("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type) VALUES (?, ?, ?, 'm.png', 'ref7-mfa.png', 'image/png')").run(content, owner.id, W);
  assert.notEqual((await j('GET', `/api/content/${content}/file`, { token: u.token })).status, 403, 'the full session opens it');
  assert.equal((await j('GET', `/api/content/${content}/file`, { token: pending })).status, 403, 'the pre-TOTP token does not');
  const s = ioClient(`${srv.base}/dashboard`, { auth: { token: pending }, transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  const outcome = await new Promise((r) => { s.on('connect', () => r('connected')); s.on('connect_error', () => r('refused')); });
  assert.equal(outcome, 'refused');
});

test('a session still owing its forced password change opens no screenshot, content file or socket', async () => {
  const u = await register('ref7mustchange', false);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')").run(W, u.id);
  const dev = await addDevice('ref7-mcp', owner.id, W);
  const content = crypto.randomUUID();
  await db.prepare("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type) VALUES (?, ?, ?, 'c.png', 'ref7-mcp.png', 'image/png')").run(content, owner.id, W);
  const shot = () => j('GET', `/api/devices/${dev}/screenshot`, { token: u.token }).then((r) => r.status);
  const file = () => j('GET', `/api/content/${content}/file`, { token: u.token }).then((r) => r.status);
  const socket = () => new Promise((r) => {
    const s = ioClient(`${srv.base}/dashboard`, { auth: { token: u.token }, transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(s);
    s.on('connect', () => r('connected'));
    s.on('connect_error', () => r('refused'));
  });
  assert.equal(await shot(), 404, 'member passes the screenshot gate (no screenshot stored)');
  assert.notEqual(await file(), 403);
  assert.equal(await socket(), 'connected');
  await db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(u.id);
  assert.equal(await shot(), 401);
  assert.equal(await file(), 403);
  assert.equal(await socket(), 'refused');
});

// ------------------------------------------------------------------ 6. report data across workspaces

test('regional SLA rollup counts only the workspaces where the caller holds reports.view', async () => {
  const u = await register('ref7regsla', false);
  const withReports = await makeRole('Reports', ['reports.view']);
  const without = await makeRole('NoReports', ['tickets.manage']);
  const setRows = async (wRole, w2Role) => {
    await db.prepare('DELETE FROM workspace_members WHERE user_id = ?').run(u.id);
    for (const [ws, r] of [[W, wRole], [W2, w2Role]]) {
      const custom = r.startsWith('custom:') ? r.slice(7) : null;
      await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id) VALUES (?, ?, ?, ?)')
        .run(ws, u.id, custom ? 'workspace_viewer' : r, custom);
    }
  };
  const rollup = async (who = u) => {
    const r = await j('GET', `/api/organizations/${ORG}/regions/sla-overview`, { token: who.token });
    return { status: r.status, workspaces: r.status === 200 ? r.body.regions.reduce((n, g) => n + g.workspace_count, 0) : null };
  };
  await setRows(withReports.value, without.value);
  assert.deepEqual(await rollup(), { status: 200, workspaces: 1 }, 'reports.view in W only: W counted, W2 not');
  await setRows(without.value, withReports.value);
  assert.deepEqual(await rollup(), { status: 200, workspaces: 1 }, 'and the other way round');
  await setRows(without.value, without.value);
  assert.equal((await rollup()).status, 403, 'no workspace with reports.view left');
  await setRows('workspace_viewer', 'workspace_viewer');
  assert.deepEqual(await rollup(), { status: 200, workspaces: 2 }, 'built-in viewer: both, as before');
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM workspaces WHERE organization_id = ?').get(ORG);
  assert.deepEqual(await rollup(owner), { status: 200, workspaces: Number(n) }, 'org owner: every workspace of the org');
});

test('permissionsByWorkspace answers exactly like accessContext, in one batch', async () => {
  const { accessContext, accessibleWorkspaceIds, permissionsByWorkspace } = require('../lib/tenancy');
  const u = await register('ref7batch', false);
  const foreign = await makeRole('ForeignBatch', ['tickets.manage'], OTHER_ORG, other);
  const mine = await makeRole('MineBatch', ['reports.view', 'playlists.edit']);
  const rows = (await db.prepare('SELECT id, organization_id FROM workspaces WHERE id IN (?, ?, ?)').all(W, W2, OTHER_W));
  const compare = async (label, platformRole) => {
    const reachable = new Set(await accessibleWorkspaceIds(u.id, platformRole));
    const ws = rows.filter((w) => reachable.has(w.id));
    const batch = await permissionsByWorkspace(u.id, platformRole, ws);
    for (const w of rows) {
      const ctx = reachable.has(w.id) ? await accessContext(u.id, platformRole, w) : null;
      const one = ctx ? [...ctx.permissions].sort() : null;
      const many = batch.has(w.id) ? [...batch.get(w.id)].sort() : null;
      assert.deepEqual(many, one, `${label}: workspace ${w.id === W ? 'W' : w.id === W2 ? 'W2' : 'OTHER_W'}`);
    }
  };
  // Direct built-in role, a direct custom role of ANOTHER org (view only), org-wide field technician.
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_editor')").run(W, u.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id) VALUES (?, ?, 'workspace_viewer', ?)").run(W2, u.id, foreign.id);
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'field_technician')").run(OTHER_ORG, u.id);
  await compare('member + foreign custom + field technician', 'user');
  await compare('same, as platform operator', 'platform_operator');
  await compare('same, as platform admin', 'platform_admin');
  // Org admin of ORG with a direct custom row in W2: the direct row wins in both.
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_admin')").run(ORG, u.id);
  await db.prepare('UPDATE workspace_members SET custom_role_id = ? WHERE workspace_id = ? AND user_id = ?').run(mine.id, W2, u.id);
  await db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(W, u.id);
  await compare('org admin, direct custom row in W2', 'user');
  // An unknown built-in role string is view-only in both.
  await db.prepare("UPDATE workspace_members SET role = 'made_up', custom_role_id = NULL WHERE workspace_id = ? AND user_id = ?").run(W2, u.id);
  await compare('unknown role string', 'user');
});

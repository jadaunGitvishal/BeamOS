'use strict';

// POST /api/organizations/:orgId/workspaces (create a named workspace, PMI: one per
// territory) and the per-org duplicate-name rule it shares with PATCH /api/workspaces/:id
// (lib/workspace-name.js).
//
// Covers: who may create (platform_admin, org_owner, org_admin) and who gets 403
// (workspace_admin/editor/viewer, regional_viewer, field_technician, platform_operator,
// an outsider, another org's owner/admin); input validation; the optional region_id
// (must be a region of THIS org); no workspace_members row for the creator; the
// workspace_created audit row; duplicate names (case-insensitive, trimmed, per org) on
// create and on rename; concurrent creates of one name.
//
// The REAL organizations/workspaces routers in-process (helpers/inprocess-app.js) against
// the real MySQL test DB. Fixtures are test-owned (owc- prefix) and removed afterwards.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { accessibleWorkspaceIds } = require('../lib/tenancy');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const { maxAuditId } = require('./helpers/wait-for-audit');

const P = `owc-${randTag()}`;
let app;
const userIds = [];
const U = {};   // user ids by key
const T = {};   // session tokens by key
const ORG = {}; // org ids: a, b
const WS = {};  // existing workspace ids: a1, b1
const REG = {}; // region ids: a, b

async function mkUser(key, role = 'user') {
  const id = `${P}-${key}`;
  const email = `${id}@t.test`;
  await app.db.prepare("INSERT INTO users (id, email, name, password_hash, auth_provider, role) VALUES (?, ?, ?, NULL, 'local', ?)")
    .run(id, email, id, role);
  userIds.push(id);
  U[key] = id;
  T[key] = generateToken({ id, email, role }, null);
}
async function mkOrg(key, ownerKey) {
  ORG[key] = crypto.randomUUID();
  await app.db.prepare("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')")
    .run(ORG[key], `${P} Org ${key}`, U[ownerKey]);
}
const orgMember = (orgKey, userKey, role) =>
  app.db.prepare('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, ?)').run(ORG[orgKey], U[userKey], role);
const wsMember = (wsKey, userKey, role) =>
  app.db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(WS[wsKey], U[userKey], role);
async function mkWorkspace(key, orgKey, name) {
  WS[key] = crypto.randomUUID();
  await app.db.prepare('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)').run(WS[key], ORG[orgKey], name);
}
async function mkRegion(key, orgKey) {
  REG[key] = crypto.randomUUID();
  await app.db.prepare("INSERT INTO regions (id, organization_id, name, level) VALUES (?, ?, ?, 'territory')")
    .run(REG[key], ORG[orgKey], `${P} Territory ${key}`);
}

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/organizations', '/api/workspaces'] });
  await mkUser('ownerA');
  await mkUser('adminA');
  await mkUser('ownerB');
  await mkUser('adminB');
  await mkUser('plat', 'platform_admin');
  await mkUser('operator', 'platform_operator');
  await mkUser('wsAdmin');
  await mkUser('wsEditor');
  await mkUser('wsViewer');
  await mkUser('regional');
  await mkUser('tech');
  await mkUser('nobody');

  await mkOrg('a', 'ownerA');
  await mkOrg('b', 'ownerB');
  await orgMember('a', 'ownerA', 'org_owner');
  await orgMember('a', 'adminA', 'org_admin');
  await orgMember('a', 'regional', 'regional_viewer');
  await orgMember('a', 'tech', 'field_technician');
  await orgMember('b', 'ownerB', 'org_owner');
  await orgMember('b', 'adminB', 'org_admin');

  await mkWorkspace('a1', 'a', `${P} Existing A`);
  await mkWorkspace('b1', 'b', `${P} Existing B`);
  await wsMember('a1', 'wsAdmin', 'workspace_admin');
  await wsMember('a1', 'wsEditor', 'workspace_editor');
  await wsMember('a1', 'wsViewer', 'workspace_viewer');
  await mkRegion('a', 'a');
  await mkRegion('b', 'b');
});

test.after(async () => {
  try {
    if (app) await cleanupUsers(app.db, [...userIds].reverse());
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

async function call(method, path, token, body) {
  const r = await fetch(app.base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
const create = (orgKey, token, body) => call('POST', `/api/organizations/${ORG[orgKey]}/workspaces`, token, body);
const rename = (wsId, token, body) => call('PATCH', `/api/workspaces/${wsId}`, token, body);
const wsRow = (id) => app.db.prepare('SELECT id, organization_id, name, created_by, region_id FROM workspaces WHERE id = ?').get(id);
const namedInOrg = async (orgKey, name) =>
  (await app.db.prepare('SELECT id FROM workspaces WHERE organization_id = ? AND name = ?').all(ORG[orgKey], name)).length;
const workspaceCount = async () =>
  (await app.db.prepare('SELECT COUNT(*) AS c FROM workspaces WHERE organization_id IN (?, ?)').get(ORG.a, ORG.b)).c;
const DUP = { error: 'A workspace with that name already exists in this organization' };

// ---- who may create ----
test('platform_admin, org_owner and org_admin can create a workspace; no membership row; one audit row', async () => {
  for (const key of ['plat', 'ownerA', 'adminA']) {
    const name = `${P} Territory by ${key}`;
    const since = await maxAuditId(app.db);
    const r = await create('a', T[key], { name });
    assert.equal(r.status, 201, `${key}: ${r.text}`);
    assert.deepEqual(Object.keys(r.json).sort(), ['id', 'name', 'organization_id', 'region_id']);
    assert.equal(r.json.name, name);
    assert.equal(r.json.organization_id, ORG.a);
    assert.equal(r.json.region_id, null);

    const row = await wsRow(r.json.id);
    assert.equal(row.organization_id, ORG.a);
    assert.equal(row.created_by, U[key]);
    assert.equal(row.region_id, null);

    const members = await app.db.prepare('SELECT user_id FROM workspace_members WHERE workspace_id = ?').all(r.json.id);
    assert.deepEqual(members, [], `${key}: no workspace_members row for the creator`);

    // Read straight after the response: the row was written in the request's transaction.
    const rows = await app.db.prepare("SELECT user_id, details, workspace_id, organization_id FROM activity_log WHERE id > ? AND action = 'workspace_created'").all(since);
    assert.equal(rows.length, 1, `${key}: exactly one workspace_created row`);
    assert.equal(rows[0].user_id, U[key]);
    assert.equal(rows[0].workspace_id, r.json.id);
    assert.equal(rows[0].organization_id, ORG.a);
    assert.equal(rows[0].details, `org: ${P} Org a (${ORG.a}), workspace: ${name} (${r.json.id}), region: none`);
  }
});

test('the new workspace is reachable by the org admins without a membership row', async () => {
  const r = await create('a', T.ownerA, { name: `${P} Reachable` });
  assert.equal(r.status, 201, r.text);
  for (const key of ['ownerA', 'adminA']) {
    assert.ok((await accessibleWorkspaceIds(U[key], 'user')).includes(r.json.id), `${key} reaches it`);
  }
  assert.ok(!(await accessibleWorkspaceIds(U.wsAdmin, 'user')).includes(r.json.id), 'a workspace_admin of another workspace does not');
  assert.ok(!(await accessibleWorkspaceIds(U.ownerB, 'user')).includes(r.json.id), "another org's owner does not");
});

// ---- who may not ----
test('403: workspace roles, regional_viewer, field_technician, platform_operator, outsiders, other org\'s owner/admin', async () => {
  const before = await workspaceCount();
  for (const key of ['wsAdmin', 'wsEditor', 'wsViewer', 'regional', 'tech', 'operator', 'nobody', 'ownerB', 'adminB']) {
    const r = await create('a', T[key], { name: `${P} Denied ${key}` });
    assert.equal(r.status, 403, `${key}: ${r.text}`);
    assert.deepEqual(r.json, { error: 'Organization admin access required' });
  }
  // And org A's admin can't create in org B.
  const cross = await create('b', T.adminA, { name: `${P} Denied cross` });
  assert.equal(cross.status, 403, cross.text);
  assert.equal(await workspaceCount(), before, 'nothing was created');
});

test('404 for an unknown organization', async () => {
  const r = await call('POST', `/api/organizations/${crypto.randomUUID()}/workspaces`, T.plat, { name: `${P} Ghost` });
  assert.equal(r.status, 404, r.text);
});

// ---- validation ----
test('400: missing / blank / too-long name, bad region_id; nothing created', async () => {
  const before = await workspaceCount();
  const cases = [
    [{}, 'Name cannot be empty'],
    [{ name: '   ' }, 'Name cannot be empty'],
    [{ name: 'x'.repeat(81) }, 'Name must be 80 characters or fewer'],
    [{ name: `${P} R1`, region_id: 42 }, 'region_id must be a region id or null'],
    [{ name: `${P} R2`, region_id: crypto.randomUUID() }, 'Region not found in this organization'],
    [{ name: `${P} R3`, region_id: REG.b }, 'Region not found in this organization'],
  ];
  for (const [body, error] of cases) {
    const r = await create('a', T.ownerA, body);
    assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 60)}: ${r.text}`);
    assert.deepEqual(r.json, { error });
  }
  assert.equal(await workspaceCount(), before);
});

test('an 80-character name is accepted and stored trimmed', async () => {
  const name = `${P}-`.padEnd(80, 'n');
  const r = await create('a', T.ownerA, { name: `  ${name}  ` });
  assert.equal(r.status, 201, r.text);
  assert.equal((await wsRow(r.json.id)).name, name);
});

// ---- region ----
test('region_id of this org is saved; null and "" mean no region', async () => {
  const since = await maxAuditId(app.db);
  const r = await create('a', T.adminA, { name: `${P} In region`, region_id: REG.a });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.region_id, REG.a);
  assert.equal((await wsRow(r.json.id)).region_id, REG.a);
  const row = await app.db.prepare("SELECT details FROM activity_log WHERE id > ? AND action = 'workspace_created'").get(since);
  assert.ok(row.details.endsWith(`region: ${REG.a}`), row.details);

  for (const region_id of [null, '']) {
    const n = await create('a', T.adminA, { name: `${P} No region ${JSON.stringify(region_id)}`, region_id });
    assert.equal(n.status, 201, n.text);
    assert.equal((await wsRow(n.json.id)).region_id, null);
  }
});

// ---- duplicate names: create ----
test('409 on a duplicate name in the same org, ignoring case and spaces; the same name in another org is fine', async () => {
  const name = `${P} Delhi North`;
  assert.equal((await create('a', T.ownerA, { name })).status, 201);
  for (const variant of [name, `  ${name.toUpperCase()}  `, name.toLowerCase()]) {
    const r = await create('a', T.adminA, { name: variant });
    assert.equal(r.status, 409, `${variant}: ${r.text}`);
    assert.deepEqual(r.json, DUP);
  }
  assert.equal(await namedInOrg('a', name), 1);
  // An existing (fixture-created) workspace counts too.
  assert.equal((await create('a', T.ownerA, { name: `${P} existing a` })).status, 409);
  // Per org: org B can have it.
  assert.equal((await create('b', T.ownerB, { name })).status, 201);
});

test('concurrent creates of one name in one org: one 201, the rest 409, one workspace', async () => {
  const name = `${P} Race ${randTag()}`;
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => create('a', i % 2 ? T.ownerA : T.adminA, { name: i % 3 ? name : name.toUpperCase() })),
  );
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 409, 409, 409, 409, 409], results.map((r) => r.text).join('\n'));
  const rows = await app.db.prepare('SELECT id FROM workspaces WHERE organization_id = ? AND LOWER(name) = LOWER(?)').all(ORG.a, name);
  assert.equal(rows.length, 1);
});

// ---- duplicate names: rename (PATCH /api/workspaces/:id) ----
test('rename: 409 when another workspace of the org has the name (case/space-insensitive); row unchanged', async () => {
  const taken = (await create('a', T.ownerA, { name: `${P} Rename Taken` })).json;
  const mine = (await create('a', T.ownerA, { name: `${P} Rename Mine` })).json;
  for (const variant of [taken.name, ` ${taken.name.toLowerCase()} `]) {
    const r = await rename(mine.id, T.ownerA, { name: variant });
    assert.equal(r.status, 409, `${variant}: ${r.text}`);
    assert.deepEqual(r.json, DUP);
  }
  assert.equal((await wsRow(mine.id)).name, `${P} Rename Mine`);
  // A workspace_admin renaming their own workspace hits the same rule.
  const r = await rename(WS.a1, T.wsAdmin, { name: taken.name });
  assert.equal(r.status, 409, r.text);
  assert.equal((await wsRow(WS.a1)).name, `${P} Existing A`);
});

test('rename: a case-only change of its own name, a new unique name, and another org\'s name are all fine', async () => {
  const ws = (await create('a', T.ownerA, { name: `${P} Rename Self` })).json;
  let r = await rename(ws.id, T.ownerA, { name: `${P} RENAME SELF` });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.name, `${P} RENAME SELF`);

  r = await rename(ws.id, T.adminA, { name: `${P} Rename Fresh` });
  assert.equal(r.status, 200, r.text);
  assert.equal((await wsRow(ws.id)).name, `${P} Rename Fresh`);

  // Org B's workspace name is not taken in org A.
  r = await rename(ws.id, T.ownerA, { name: `${P} Existing B` });
  assert.equal(r.status, 200, r.text);

  // Slug-only update (no name) still works and skips the name check.
  r = await rename(ws.id, T.ownerA, { slug: `owc-${randTag()}`.toLowerCase().replace(/[^a-z0-9-]/g, '') });
  assert.equal(r.status, 200, r.text);
});

test('rename: 400 for a blank or too-long name', async () => {
  for (const [name, error] of [['  ', 'Name cannot be empty'], ['y'.repeat(81), 'Name must be 80 characters or fewer']]) {
    const r = await rename(WS.a1, T.ownerA, { name });
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(r.json, { error });
  }
});

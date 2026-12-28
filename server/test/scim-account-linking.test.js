'use strict';

// SCIM (routes/scim.js): which existing accounts POST /Users may link into the token's
// organization, and what deprovisioning and userName changes do to accounts that also
// belong elsewhere ("shared accounts": another organization, or platform staff).
//
//   link:       no other organization, or only its own EMPTY personal organization
//               (sole member, no devices, no content); never platform staff. Else 409.
//   active:false / DELETE on a shared account: removed from this org only (org row +
//               its workspace rows), never deactivated. Accounts of this org alone
//               keep the existing behaviour (deactivated; DELETE also removes).
//   userName (email) change: only for accounts that belong to this org alone; else
//               400 mutability and nothing changes. The same for a displayName change,
//               except that a request which also sets active:false still removes the
//               account from this org (the name is left as it is).
//   an account of another organization alone is not visible to this token at all
//   (404 on every id route, 409 on POST), so nothing about it can change.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser, userById } = require('./helpers/pii-rows');
const crypto = require('node:crypto');
const { initDb, db } = require('../db/database');
const { hashToken } = require('../middleware/apiToken');
const { generateScimToken, displayPrefix } = require('../middleware/scimAuth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `scl-${randTag()}`;
const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
let app;
let SCIM;
let X; // { orgId, wsId } - the organization the SCIM token provisions into
const userIds = [];
const extraRows = { devices: [], content: [] };

async function mkUser(role = 'user') {
  const id = `${P}-${randTag()}`;
  const email = `${id}@x.local`;
  await insertUser(db, { id, email, name: id, auth_provider: 'microsoft', role });
  userIds.push(id);
  return { id, email };
}
// An organization with one workspace, owned by `owner` (org_owner + workspace_admin),
// the shape a personal organization has.
async function mkOrg(owner) {
  const orgId = crypto.randomUUID();
  const wsId = crypto.randomUUID();
  await db.prepare("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')").run(orgId, `${P} org`, owner.id);
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')").run(orgId, owner.id);
  await db.prepare('INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, ?, ?)').run(wsId, orgId, 'Default', owner.id);
  await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')").run(wsId, owner.id);
  return { orgId, wsId };
}
const addOrgMember = (orgId, u, role = 'field_technician') =>
  db.prepare('INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, ?)').run(orgId, u.id, role);
const addWsMember = (wsId, u, role = 'workspace_editor') =>
  db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, u.id, role);

const isOrgMember = async (orgId, u) => !!(await db.prepare('SELECT 1 AS hit FROM organization_members WHERE organization_id = ? AND user_id = ?').get(orgId, u.id));
const isWsMember = async (wsId, u) => !!(await db.prepare('SELECT 1 AS hit FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(wsId, u.id));
const pickFields = (row, ...fields) => Object.fromEntries(fields.map((f) => [f, row[f]]));
const account = async (u) => pickFields(await userById(db, u.id), 'email', 'deactivated_at');

async function scim(method, path, body) {
  const headers = { authorization: `Bearer ${SCIM}` };
  if (body !== undefined) headers['content-type'] = 'application/scim+json';
  const r = await fetch(`${app.base}/scim/v2${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: r.status, json, text };
}
const post = (u, extra = {}) => scim('POST', '/Users', { schemas: [USER_SCHEMA], userName: u.email, active: true, ...extra });
const patch = (u, ops) => scim('PATCH', `/Users/${u.id}`, { schemas: [PATCH_OP], Operations: ops });
const setActive = (u, value) => patch(u, [{ op: 'replace', path: 'active', value }]);
const setUserName = (u, value) => patch(u, [{ op: 'replace', path: 'userName', value }]);

test.before(async () => {
  await initDb();
  app = await startInProcessApp({ only: ['/api/admin'] });
  app.app.use('/scim/v2', require('../routes/scim'));
  const owner = await mkUser();
  X = await mkOrg(owner);
  SCIM = generateScimToken();
  await db.prepare('INSERT INTO scim_tokens (id, token_hash, prefix, name, organization_id, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(crypto.randomUUID(), hashToken(SCIM), displayPrefix(SCIM), `${P} scim`, X.orgId, owner.id);
});

test.after(async () => {
  try {
    if (app) {
      for (const id of extraRows.devices) await db.prepare('DELETE FROM devices WHERE id = ?').run(id);
      for (const id of extraRows.content) await db.prepare('DELETE FROM content WHERE id = ?').run(id);
      await db.prepare('DELETE FROM scim_tokens WHERE organization_id = ?').run(X.orgId);
      await cleanupUsers(db, [...userIds].reverse());
    }
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

// ===================== linking =====================

test('link: an account with no organization is linked', async () => {
  const u = await mkUser();
  const r = await post(u);
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.id, u.id);
  assert.equal(await isOrgMember(X.orgId, u), true);
});

test('link: an account whose only organization is its own empty personal one is linked', async () => {
  const u = await mkUser();
  const own = await mkOrg(u);
  const r = await post(u);
  assert.equal(r.status, 201, r.text);
  assert.equal(await isOrgMember(X.orgId, u), true);
  assert.equal(await isOrgMember(own.orgId, u), true, 'personal org untouched');
});

test('link: a personal organization with a device -> 409, not linked', async () => {
  const u = await mkUser();
  const own = await mkOrg(u);
  const dev = `${P}-dev-${randTag()}`;
  extraRows.devices.push(dev);
  await db.prepare("INSERT INTO devices (id, workspace_id, name, status, created_at) VALUES (?, ?, ?, 'offline', UNIX_TIMESTAMP())").run(dev, own.wsId, dev);
  const r = await post(u);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.scimType, 'uniqueness');
  assert.equal(await isOrgMember(X.orgId, u), false);
});

test('link: a personal organization with content -> 409, not linked', async () => {
  const u = await mkUser();
  const own = await mkOrg(u);
  const cid = `${P}-c-${randTag()}`;
  extraRows.content.push(cid);
  await db.prepare("INSERT INTO content (id, user_id, workspace_id, filename, mime_type) VALUES (?, ?, ?, 'a.png', 'image/png')").run(cid, u.id, own.wsId);
  assert.equal((await post(u)).status, 409);
  assert.equal(await isOrgMember(X.orgId, u), false);
});

test('link: a personal organization with another member (org or workspace level) -> 409', async () => {
  const u = await mkUser();
  const own = await mkOrg(u);
  await addOrgMember(own.orgId, await mkUser(), 'org_admin');
  assert.equal((await post(u)).status, 409);

  const v = await mkUser();
  const own2 = await mkOrg(v);
  await addWsMember(own2.wsId, await mkUser(), 'workspace_viewer');
  assert.equal((await post(v)).status, 409);
  assert.equal(await isOrgMember(X.orgId, u), false);
  assert.equal(await isOrgMember(X.orgId, v), false);
});

test('link: a member of another organization -> 409; not linked and not deactivated, even with active:false', async () => {
  const ownerY = await mkUser();
  const y = await mkOrg(ownerY);
  const u = await mkUser();
  await addWsMember(y.wsId, u); // workspace-level membership only
  const r = await post(u, { active: false });
  assert.equal(r.status, 409, r.text);
  assert.equal(await isOrgMember(X.orgId, u), false);
  assert.equal((await account(u)).deactivated_at, null);

  const w = await mkUser();
  await addOrgMember(y.orgId, w, 'org_admin'); // org-level membership
  assert.equal((await post(w)).status, 409);
  // Also the owner of a non-personal org (it has another member).
  assert.equal((await post(ownerY)).status, 409);
});

test('link: platform staff -> 409', async () => {
  for (const role of ['platform_operator', 'platform_admin']) {
    const u = await mkUser(role);
    const r = await post(u);
    assert.equal(r.status, 409, `${role}: ${r.text}`);
    assert.equal(await isOrgMember(X.orgId, u), false, role);
  }
});

test('link with active:false of an account kept elsewhere (empty personal org): nothing linked, nothing deactivated', async () => {
  const u = await mkUser();
  await mkOrg(u);
  const r = await post(u, { active: false });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.active, false);
  assert.equal(await isOrgMember(X.orgId, u), false);
  assert.equal((await account(u)).deactivated_at, null);
});

// ===================== deprovisioning =====================

test('this org alone: PATCH active:false deactivates and keeps the membership; active:true re-enables', async () => {
  const u = await mkUser();
  assert.equal((await post(u)).status, 201);
  const off = await setActive(u, false);
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.active, false);
  assert.ok((await account(u)).deactivated_at > 0);
  assert.equal(await isOrgMember(X.orgId, u), true);
  assert.equal((await setActive(u, true)).status, 200);
  assert.equal((await account(u)).deactivated_at, null);
});

test('shared account: PATCH and PUT active:false remove it from this org (org + workspace rows) and leave it active', async () => {
  for (const verb of ['PATCH', 'PUT']) {
    const ownerY = await mkUser();
    const y = await mkOrg(ownerY);
    const u = await mkUser();
    await addOrgMember(y.orgId, u);
    await addOrgMember(X.orgId, u);
    await addWsMember(X.wsId, u);
    const r = verb === 'PATCH'
      ? await setActive(u, false)
      : await scim('PUT', `/Users/${u.id}`, { schemas: [USER_SCHEMA], userName: u.email, active: false });
    assert.equal(r.status, 200, `${verb}: ${r.text}`);
    assert.equal(r.json.active, false, verb);
    assert.equal(await isOrgMember(X.orgId, u), false, `${verb}: org row removed`);
    assert.equal(await isWsMember(X.wsId, u), false, `${verb}: workspace row removed`);
    assert.equal(await isOrgMember(y.orgId, u), true, `${verb}: other org untouched`);
    assert.equal((await account(u)).deactivated_at, null, `${verb}: account still active`);
    assert.equal((await scim('GET', `/Users/${u.id}`)).status, 404, verb);
    const audit = await db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE action = 'scim:membership_removed' AND details LIKE ?").get(`${u.email} (%`);
    assert.equal(Number(audit.n), 1, `${verb}: audit row`);
  }
});

test('shared account: DELETE removes it from this org only; this-org-alone DELETE deactivates and removes workspace rows too', async () => {
  const ownerY = await mkUser();
  const y = await mkOrg(ownerY);
  const shared = await mkUser();
  await addOrgMember(y.orgId, shared);
  await addOrgMember(X.orgId, shared);
  await addWsMember(X.wsId, shared);
  assert.equal((await scim('DELETE', `/Users/${shared.id}`)).status, 204);
  assert.equal(await isOrgMember(X.orgId, shared), false);
  assert.equal(await isWsMember(X.wsId, shared), false);
  assert.equal((await account(shared)).deactivated_at, null);

  const alone = await mkUser();
  assert.equal((await post(alone)).status, 201);
  await addWsMember(X.wsId, alone);
  assert.equal((await scim('DELETE', `/Users/${alone.id}`)).status, 204);
  assert.equal(await isOrgMember(X.orgId, alone), false);
  assert.equal(await isWsMember(X.wsId, alone), false);
  assert.ok((await account(alone)).deactivated_at > 0);
});

test('linked account that still has its empty personal org counts as shared: active:false removes, never deactivates', async () => {
  const u = await mkUser();
  const own = await mkOrg(u);
  assert.equal((await post(u)).status, 201);
  assert.equal((await setActive(u, false)).status, 200);
  assert.equal(await isOrgMember(X.orgId, u), false);
  assert.equal(await isOrgMember(own.orgId, u), true);
  assert.equal((await account(u)).deactivated_at, null);
});

test('shared account: active:true does not reactivate an account switched off elsewhere', async () => {
  const ownerY = await mkUser();
  const y = await mkOrg(ownerY);
  const u = await mkUser();
  await addOrgMember(y.orgId, u);
  await addOrgMember(X.orgId, u);
  await db.prepare('UPDATE users SET deactivated_at = UNIX_TIMESTAMP() WHERE id = ?').run(u.id);
  assert.equal((await setActive(u, true)).status, 200);
  assert.ok((await account(u)).deactivated_at > 0, 'still deactivated');
});

test('platform staff member of this org: active:false removes it from the org, never deactivates', async () => {
  const u = await mkUser('platform_operator');
  await addOrgMember(X.orgId, u);
  const r = await setActive(u, false);
  assert.equal(r.status, 200, r.text);
  assert.equal(await isOrgMember(X.orgId, u), false);
  assert.equal((await account(u)).deactivated_at, null);
});

// ===================== userName (email) =====================

test('userName change: allowed for an account of this org alone', async () => {
  const u = await mkUser();
  assert.equal((await post(u)).status, 201);
  const next = `${P}-renamed-${randTag()}@x.local`;
  const r = await setUserName(u, next);
  assert.equal(r.status, 200, r.text);
  assert.equal((await account(u)).email, next);
});

test('userName change: shared account or platform staff -> 400 mutability, and nothing in the request is applied', async () => {
  const ownerY = await mkUser();
  const y = await mkOrg(ownerY);
  const shared = await mkUser();
  await addOrgMember(y.orgId, shared);
  await addOrgMember(X.orgId, shared);
  const staff = await mkUser('platform_operator');
  await addOrgMember(X.orgId, staff);

  for (const u of [shared, staff]) {
    const r = await patch(u, [
      { op: 'replace', path: 'userName', value: `${P}-taken-${randTag()}@x.local` },
      { op: 'replace', path: 'displayName', value: 'Changed' },
      { op: 'replace', path: 'active', value: false },
    ]);
    assert.equal(r.status, 400, r.text);
    assert.equal(r.json.scimType, 'mutability');
    const row = pickFields(await userById(db, u.id), 'email', 'name', 'deactivated_at');
    assert.deepEqual(row, { email: u.email, name: u.id, deactivated_at: null });
    assert.equal(await isOrgMember(X.orgId, u), true, 'still a member');
  }

  // The same address in another letter case is not an email change.
  const same = await setUserName(shared, shared.email.toUpperCase());
  assert.equal(same.status, 200, same.text);
  assert.equal(same.json.userName, shared.email.toUpperCase());
  assert.equal((await account(shared)).email, shared.email);
});

// ===================== another organization's accounts =====================

const snapshot = async (u, orgId) => ({
  user: pickFields(await userById(db, u.id), 'email', 'name', 'deactivated_at', 'scim_user_name', 'scim_external_id'),
  inOrg: await isOrgMember(orgId, u),
  inX: await isOrgMember(X.orgId, u),
});

test("an account of another organization alone: this org's token cannot link, deactivate, rename or change its email", async () => {
  const ownerY = await mkUser();
  const y = await mkOrg(ownerY);
  const u = await mkUser();
  await addOrgMember(y.orgId, u, 'org_admin');
  await addWsMember(y.wsId, u);
  const before = await snapshot(u, y.orgId);

  // link
  const linked = await post(u, { displayName: 'Taken over', externalId: 'ext-x' });
  assert.equal(linked.status, 409, linked.text);
  // deactivate
  assert.equal((await setActive(u, false)).status, 404);
  assert.equal((await scim('DELETE', `/Users/${u.id}`)).status, 404);
  // rename
  assert.equal((await patch(u, [{ op: 'replace', path: 'displayName', value: 'Renamed' }])).status, 404);
  // email
  assert.equal((await setUserName(u, `${P}-moved-${randTag()}@x.local`)).status, 404);
  const put = await scim('PUT', `/Users/${u.id}`, { schemas: [USER_SCHEMA], userName: `${P}-moved-${randTag()}@x.local`, displayName: 'Renamed', active: false });
  assert.equal(put.status, 404, put.text);
  assert.equal((await scim('GET', `/Users/${u.id}`)).status, 404);
  const listed = await scim('GET', `/Users?filter=${encodeURIComponent(`userName eq "${u.email}"`)}`);
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.json.totalResults, 0);

  assert.deepEqual(await snapshot(u, y.orgId), before);
  assert.equal(before.inOrg, true);
  assert.equal(before.inX, false);
});

test("an account in both organizations: this org's token cannot rename it or change its email; active:false only removes it from this org", async () => {
  const ownerY = await mkUser();
  const y = await mkOrg(ownerY);
  const u = await mkUser();
  await addOrgMember(y.orgId, u);
  await addOrgMember(X.orgId, u);
  const before = await snapshot(u, y.orgId);

  const renamed = await patch(u, [{ op: 'replace', path: 'displayName', value: 'Renamed' }]);
  assert.equal(renamed.status, 400, renamed.text);
  assert.equal(renamed.json.scimType, 'mutability');
  const viaPut = await scim('PUT', `/Users/${u.id}`, { schemas: [USER_SCHEMA], userName: u.email, displayName: 'Renamed' });
  assert.equal(viaPut.status, 400, viaPut.text);
  const moved = await setUserName(u, `${P}-moved-${randTag()}@x.local`);
  assert.equal(moved.status, 400, moved.text);
  assert.equal(moved.json.scimType, 'mutability');
  // emails is read-only: a PATCH on it changes nothing.
  const viaEmails = await patch(u, [{ op: 'replace', path: 'emails[type eq "work"].value', value: `${P}-moved-${randTag()}@x.local` }]);
  assert.ok([200, 400].includes(viaEmails.status), viaEmails.text);
  // The same name is not a change.
  assert.equal((await patch(u, [{ op: 'replace', path: 'displayName', value: u.id }])).status, 200);
  assert.deepEqual(await snapshot(u, y.orgId), before);

  // Deprovisioning with a different name still removes it from this org only.
  const off = await scim('PUT', `/Users/${u.id}`, { schemas: [USER_SCHEMA], userName: u.email, displayName: 'Renamed', active: false });
  assert.equal(off.status, 200, off.text);
  assert.equal(await isOrgMember(X.orgId, u), false);
  const after = await snapshot(u, y.orgId);
  assert.equal(after.inOrg, true);
  assert.equal(after.user.name, u.id);
  assert.equal(after.user.email, u.email);
  assert.equal(after.user.deactivated_at, null);
});

test('an account of this org alone can still be renamed', async () => {
  const u = await mkUser();
  assert.equal((await post(u)).status, 201);
  const r = await patch(u, [{ op: 'replace', path: 'displayName', value: 'Renamed' }]);
  assert.equal(r.status, 200, r.text);
  assert.equal((await userById(db, u.id)).name, 'Renamed');
});

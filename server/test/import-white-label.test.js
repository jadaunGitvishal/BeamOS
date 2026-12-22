'use strict';

// White-label (branding) rules shared by POST /api/white-label and the white_label
// section of POST /api/status/import (lib/white-label.js):
//   - workspace admin, or a custom role with workspace.settings, required for any
//     branding change; the import SKIPS the section for anyone else (a custom role
//     with only data.import included) and imports the rest, POST refuses (403);
//   - custom_domain / custom_css only for platform admins; the import SKIPS them and
//     keeps the existing values, POST refuses (403) - clearing them stays allowed;
//   - every applied change writes a white_label:updated audit row;
//   - the import response lists what it skipped.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `iwl-${randTag()}`;
let app;
let orgId;
let wsId;
const U = {};
const userIds = [];
const PA_DOMAIN = `${P}.example.test`;
const PA_CSS = `/* ${P} platform */`;

async function mkUser(key, role = 'user') {
  const id = `${P}-${key}-${randTag()}`;
  const email = `${id}@x.local`;
  await db.prepare("INSERT INTO users (id, email, name, password_hash, auth_provider, role) VALUES (?, ?, ?, 'x', 'local', ?)").run(id, email, id, role);
  userIds.push(id);
  U[key] = { id, email, token: generateToken({ id, email, role }, null) };
  return U[key];
}

async function call(method, path, u, body) {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${u.token}`, 'x-workspace-id': wsId };
  const r = await fetch(`${app.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}
const importAs = (u, whiteLabel, extra = {}) => call('POST', '/api/status/import', u, {
  format: 'screentinker-export-v2',
  device_groups: [{ id: 'g1', name: `${P} group`, color: '#123456' }],
  white_label: whiteLabel,
  ...extra,
});
const branding = () => db.prepare('SELECT brand_name, primary_color, custom_domain, custom_css, hide_branding FROM white_labels WHERE workspace_id = ?').get(wsId);
const auditRows = async () => db.prepare("SELECT user_id, details FROM activity_log WHERE action = 'white_label:updated' AND workspace_id = ? ORDER BY id").all(wsId);

// The state a platform admin left: custom domain + CSS set, brand 'Orig'.
async function resetBranding() {
  await db.prepare('DELETE FROM white_labels WHERE workspace_id = ?').run(wsId);
  await db.prepare("INSERT INTO white_labels (id, user_id, workspace_id, brand_name, primary_color, custom_domain, custom_css, hide_branding) VALUES (?, ?, ?, 'Orig', '#000000', ?, ?, 0)")
    .run(`${P}-${randTag()}`, U.pa.id, wsId, PA_DOMAIN, PA_CSS);
}

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/status', '/api/white-label'] });
  const owner = await mkUser('owner');
  await mkUser('pa', 'platform_admin');
  for (const k of ['admin', 'editor', 'viewer']) await mkUser(k);
  orgId = crypto.randomUUID();
  wsId = crypto.randomUUID();
  await db.prepare("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')").run(orgId, `${P} org`, owner.id);
  await db.prepare("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')").run(orgId, owner.id);
  await db.prepare('INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, ?, ?)').run(wsId, orgId, `${P} ws`, owner.id);
  for (const [k, role] of [['admin', 'workspace_admin'], ['editor', 'workspace_editor'], ['viewer', 'workspace_viewer']]) {
    await db.prepare('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)').run(wsId, U[k].id, role);
  }
  // Ref 7 custom roles: a member with a custom role is stored as workspace_viewer +
  // custom_role_id, and the role's permissions decide.
  for (const [k, perms] of [['importOnly', ['data.import']], ['settings', ['workspace.settings']], ['settingsImport', ['workspace.settings', 'data.import']]]) {
    await mkUser(k);
    const roleId = crypto.randomUUID();
    await db.prepare('INSERT INTO custom_roles (id, organization_id, name) VALUES (?, ?, ?)').run(roleId, orgId, `${P} ${k}`);
    for (const perm of perms) await db.prepare('INSERT INTO custom_role_permissions (role_id, permission) VALUES (?, ?)').run(roleId, perm);
    await db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id) VALUES (?, ?, 'workspace_viewer', ?)").run(wsId, U[k].id, roleId);
  }
});

test.after(async () => {
  try {
    if (app) {
      await db.prepare('DELETE FROM white_labels WHERE workspace_id = ?').run(wsId);
      await db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND custom_role_id IS NOT NULL').run(wsId);
      await db.prepare('DELETE FROM custom_roles WHERE organization_id = ?').run(orgId);
      await cleanupUsers(db, [...userIds].reverse());
    }
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

test('import by a workspace editor: branding skipped and untouched, the rest imported', async () => {
  await resetBranding();
  const before = (await auditRows()).length;
  const r = await importAs(U.editor, { brand_name: 'Editor', custom_domain: `${P}-ed.example.test`, custom_css: '/* ed */' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.skipped, ['white_label']);
  assert.equal(r.json.stats.device_groups, 1, 'the rest of the import applied');
  assert.ok(r.json.notes.some((n) => n.includes('white_label')), 'note explains the skip');
  assert.deepEqual(await branding(), { brand_name: 'Orig', primary_color: '#000000', custom_domain: PA_DOMAIN, custom_css: PA_CSS, hide_branding: 0 });
  assert.equal((await auditRows()).length, before, 'no branding change, no audit row');
});

test('import by a custom role with only data.import: branding skipped and untouched, the rest imported; POST refused', async () => {
  await resetBranding();
  const before = (await auditRows()).length;
  const r = await importAs(U.importOnly, { brand_name: 'Importer', primary_color: '#FFFFFF', hide_branding: 1, custom_domain: `${P}-io.example.test`, custom_css: '/* io */' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.skipped, ['white_label']);
  assert.equal(r.json.stats.device_groups, 1, 'the rest of the import applied');
  assert.ok(r.json.notes.some((n) => n.includes('workspace.settings')), r.json.notes.join(' | '));
  assert.deepEqual(await branding(), { brand_name: 'Orig', primary_color: '#000000', custom_domain: PA_DOMAIN, custom_css: PA_CSS, hide_branding: 0 });
  assert.equal((await auditRows()).length, before, 'no branding change, no audit row');

  const post = await call('POST', '/api/white-label', U.importOnly, { brand_name: 'Importer' });
  assert.equal(post.status, 403, post.text);
  assert.equal((await branding()).brand_name, 'Orig');
});

test('a custom role with workspace.settings: POST changes branding, not custom_domain / custom_css; with data.import the import applies it too', async () => {
  await resetBranding();
  let r = await call('POST', '/api/white-label', U.settings, { brand_name: 'Settings brand' });
  assert.equal(r.status, 200, r.text);
  assert.equal((await branding()).brand_name, 'Settings brand');
  r = await call('POST', '/api/white-label', U.settings, { custom_domain: `${P}-st.example.test` });
  assert.equal(r.status, 403, r.text);
  assert.equal((await branding()).custom_domain, PA_DOMAIN);
  // workspace.settings alone does not allow the import.
  assert.equal((await importAs(U.settings, { brand_name: 'x' })).status, 403);

  await resetBranding();
  r = await importAs(U.settingsImport, { brand_name: 'Both', custom_domain: `${P}-both.example.test`, custom_css: '/* both */' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.skipped, ['custom_domain', 'custom_css']);
  assert.deepEqual(await branding(), { brand_name: 'Both', primary_color: '#3B82F6', custom_domain: PA_DOMAIN, custom_css: PA_CSS, hide_branding: 0 });
});

test('import by a workspace admin: brand fields applied, custom_domain / custom_css skipped and kept', async () => {
  await resetBranding();
  const r = await importAs(U.admin, { brand_name: 'Admin brand', primary_color: '#ABCDEF', hide_branding: 1, custom_domain: `${P}-wa.example.test`, custom_css: '/* wa */' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.skipped, ['custom_domain', 'custom_css']);
  assert.deepEqual(await branding(), { brand_name: 'Admin brand', primary_color: '#ABCDEF', custom_domain: PA_DOMAIN, custom_css: PA_CSS, hide_branding: 1 });
  const rows = await auditRows();
  const last = rows[rows.length - 1];
  assert.equal(last.user_id, U.admin.id);
  assert.match(last.details, /^import; fields: .*brand_name.*; skipped: custom_domain, custom_css$/);
  assert.doesNotMatch(last.details.split('; skipped')[0], /custom_domain|custom_css/);
});

test('import by a workspace admin without restricted fields: nothing skipped', async () => {
  await resetBranding();
  const r = await importAs(U.admin, { brand_name: 'Plain' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.skipped, []);
  const b = await branding();
  assert.equal(b.brand_name, 'Plain');
  assert.equal(b.primary_color, '#3B82F6', 'full replace: absent -> default');
  assert.equal(b.custom_domain, PA_DOMAIN, 'kept');
});

test('import by a platform admin: every field applied, audited', async () => {
  await resetBranding();
  const before = (await auditRows()).length;
  const r = await importAs(U.pa, { brand_name: 'PA brand', custom_domain: `${P}-pa.example.test`, custom_css: '/* pa */' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.skipped, []);
  const b = await branding();
  assert.deepEqual([b.brand_name, b.custom_domain, b.custom_css], ['PA brand', `${P}-pa.example.test`, '/* pa */']);
  assert.equal((await auditRows()).length, before + 1);
});

test('import by a viewer is still refused (403) and changes nothing', async () => {
  await resetBranding();
  const r = await importAs(U.viewer, { brand_name: 'Viewer' });
  assert.equal(r.status, 403, r.text);
  assert.equal((await branding()).brand_name, 'Orig');
});

test('POST /api/white-label: same rules as before, now audited', async () => {
  await resetBranding();
  let r = await call('POST', '/api/white-label', U.editor, { brand_name: 'x' });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'Workspace admin required');

  r = await call('POST', '/api/white-label', U.admin, { custom_css: 'body{}' });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /platform administrator/);
  assert.equal((await branding()).custom_css, PA_CSS);

  const before = (await auditRows()).length;
  r = await call('POST', '/api/white-label', U.admin, { brand_name: 'Posted' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.brand_name, 'Posted');
  assert.equal(r.json.custom_domain, PA_DOMAIN, 'partial update keeps other fields');
  assert.equal((await auditRows()).length, before + 1);
  assert.equal((await auditRows()).pop().details, 'update; fields: brand_name');

  // Clearing the restricted fields stays allowed for a workspace admin.
  r = await call('POST', '/api/white-label', U.admin, { custom_domain: '', custom_css: null });
  assert.equal(r.status, 200, r.text);
  const b = await branding();
  assert.ok(!b.custom_domain && !b.custom_css, JSON.stringify(b));

  r = await call('POST', '/api/white-label', U.pa, { custom_css: '/* pa again */' });
  assert.equal(r.status, 200, r.text);
  assert.equal((await branding()).custom_css, '/* pa again */');
});

test('POST /api/white-label creates the row with defaults when the workspace has none', async () => {
  await db.prepare('DELETE FROM white_labels WHERE workspace_id = ?').run(wsId);
  const r = await call('POST', '/api/white-label', U.admin, { brand_name: 'Fresh', hide_branding: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.brand_name, 'Fresh');
  assert.equal(r.json.primary_color, '#3B82F6');
  assert.equal(r.json.secondary_color, '#1E293B');
  assert.equal(Number(r.json.hide_branding), 1);
});

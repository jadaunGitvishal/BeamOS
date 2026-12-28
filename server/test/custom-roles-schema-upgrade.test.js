'use strict';

// Ref 7: the custom-roles schema, through the REAL startup path (db/database.js
// runStartupSchema: schema.sql, migrations, boot invariants, lib/schema-check.js repair)
// on two throwaway MySQL databases created and dropped here:
//
//   fresh   - an empty database: one boot builds everything, a second boot is a no-op.
//   upgrade - the version2 shape (built by booting, then removing what Ref 7 added:
//             custom_roles, custom_role_permissions and the three custom_role_id
//             columns with their foreign keys), seeded with existing members, an invite
//             and an Entra mapping. A boot must add the Ref 7 schema and leave every
//             existing row - and so everyone's access - exactly as it was.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');

const config = require('../config');
const mysqlTls = require('../lib/mysql-tls');
const { assertSafeTestDb, isAllowedTestDbName } = require('../lib/test-db-guard');
const { runStartupSchema } = require('../db/database');
const { resolveRow } = require('../lib/custom-roles');
const { BUILTIN_PERMISSIONS } = require('../lib/workspace-permissions');
const { insertRow } = require('./helpers/pii-rows');

const suffix = crypto.randomBytes(4).toString('hex');
const FRESH = `beamos_test_ref7_fresh_${suffix}`;
const UPGRADE = `beamos_test_ref7_upgrade_${suffix}`;
const REF7_COLUMNS = ['workspace_members', 'workspace_invites', 'entra_role_mappings'];
const conns = [];

function baseOptions() {
  const o = { host: config.mysqlHost, port: config.mysqlPort, user: config.mysqlUser, password: config.mysqlPassword };
  if (config.mysqlSocketPath) o.socketPath = config.mysqlSocketPath;
  const ssl = mysqlTls.mysqlSslOptions(config);
  if (ssl) o.ssl = ssl;
  return o;
}
// Same { prepare().get/all/run } shape as db/database.js, over one connection.
const handle = (c) => ({
  prepare: (sql) => ({
    get: async (...p) => (await c.query(sql, p))[0][0],
    all: async (...p) => (await c.query(sql, p))[0],
    run: async (...p) => (await c.query(sql, p))[0],
  }),
});
async function connect(database) {
  const c = await mysql.createConnection({ ...baseOptions(), database });
  conns.push(c);
  return c;
}
const boot = (c) => runStartupSchema(c, 60);
const q = async (c, sql, p = []) => (await c.query(sql, p))[0];

// What Ref 7 added, as found in information_schema.
async function ref7Shape(c, database) {
  const tables = (await q(c,
    "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('custom_roles', 'custom_role_permissions') ORDER BY t",
    [database])).map((r) => r.t);
  const columns = (await q(c,
    "SELECT TABLE_NAME AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'custom_role_id' ORDER BY t",
    [database])).map((r) => r.t);
  const fks = (await q(c,
    `SELECT k.TABLE_NAME AS t, r.DELETE_RULE AS rule, k.CONSTRAINT_NAME AS name
     FROM information_schema.KEY_COLUMN_USAGE k
     JOIN information_schema.REFERENTIAL_CONSTRAINTS r
       ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
     WHERE k.TABLE_SCHEMA = ? AND k.COLUMN_NAME = 'custom_role_id' AND k.REFERENCED_TABLE_NAME = 'custom_roles'
     ORDER BY t`,
    [database]));
  const adminLostAt = (await q(c,
    "SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'workspaces' AND COLUMN_NAME = 'admin_lost_at'",
    [database])).map((r) => `${r.type} ${r.nullable}`);
  return { tables, columns, fks, adminLostAt };
}
const EXPECTED = {
  tables: ['custom_role_permissions', 'custom_roles'],
  columns: ['entra_role_mappings', 'workspace_invites', 'workspace_members'],
  rules: { entra_role_mappings: 'CASCADE', workspace_invites: 'SET NULL', workspace_members: 'SET NULL' },
};
function assertRef7Shape(shape, label) {
  assert.deepEqual(shape.tables, EXPECTED.tables, `${label}: tables`);
  assert.deepEqual(shape.columns, EXPECTED.columns, `${label}: custom_role_id columns`);
  assert.deepEqual(Object.fromEntries(shape.fks.map((f) => [f.t, f.rule])), EXPECTED.rules, `${label}: foreign keys`);
  assert.deepEqual(shape.adminLostAt, ['bigint YES'], `${label}: workspaces.admin_lost_at`);
}

test.before(async () => {
  const admin = await mysql.createConnection(baseOptions());
  try {
    for (const name of [FRESH, UPGRADE]) {
      assertSafeTestDb({ database: name, user: config.mysqlUser });
      await admin.query(`CREATE DATABASE \`${name}\``);
    }
  } finally {
    await admin.end();
  }
});

test.after(async () => {
  for (const c of conns) await c.end().catch(() => {});
  const admin = await mysql.createConnection(baseOptions());
  try {
    for (const name of [FRESH, UPGRADE]) {
      if (!(isAllowedTestDbName(name) && name.startsWith('beamos_test_'))) throw new Error(`refusing to drop ${name}`);
      await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
    }
  } finally {
    await admin.end();
  }
});

test('fresh database: one boot builds the custom-roles schema; a second boot changes nothing', async () => {
  const c = await connect(FRESH);
  await boot(c);
  const first = await ref7Shape(c, FRESH);
  assertRef7Shape(first, 'fresh');
  await boot(c);
  assert.deepEqual(await ref7Shape(c, FRESH), first, 'second boot is a no-op');
});

test('upgrade from the version2 schema: Ref 7 is added, existing members keep exactly their access', async () => {
  const c = await connect(UPGRADE);
  await boot(c);
  // Back to the version2 shape.
  for (const fk of (await ref7Shape(c, UPGRADE)).fks) await q(c, `ALTER TABLE \`${fk.t}\` DROP FOREIGN KEY \`${fk.name}\``);
  for (const t of REF7_COLUMNS) await q(c, `ALTER TABLE \`${t}\` DROP COLUMN custom_role_id`);
  await q(c, 'DROP TABLE custom_role_permissions');
  await q(c, 'DROP TABLE custom_roles');
  await q(c, 'ALTER TABLE workspaces DROP COLUMN admin_lost_at');
  assert.deepEqual(await ref7Shape(c, UPGRADE), { tables: [], columns: [], fks: [], adminLostAt: [] }, 'version2 shape');

  // Existing data, as version2 wrote it.
  const id = () => crypto.randomUUID();
  const [owner, admin, editor, viewer] = [id(), id(), id(), id()];
  for (const u of [owner, admin, editor, viewer]) await insertRow(handle(c), 'users', { id: u, email: `${u}@upgrade.local` });
  const org = id();
  const ws = id();
  await q(c, 'INSERT INTO organizations (id, name, owner_user_id) VALUES (?, ?, ?)', [org, 'Upgrade org', owner]);
  await q(c, 'INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', [ws, org, 'Upgrade ws']);
  await q(c, "INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')", [org, owner]);
  for (const [u, role] of [[admin, 'workspace_admin'], [editor, 'workspace_editor'], [viewer, 'workspace_viewer']]) {
    await q(c, 'INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)', [ws, u, role]);
  }
  await insertRow(handle(c), 'workspace_invites', { id: id(), workspace_id: ws, email: 'new@upgrade.local', role: 'workspace_editor', invited_by: admin, expires_at: Math.floor(Date.now() / 1000) + 3600 });
  await q(c, "INSERT INTO entra_role_mappings (organization_id, claim_value, workspace_id, role) VALUES (?, 'Upgrade.Editors', ?, 'workspace_editor')", [org, ws]);
  const snapshot = async () => ({
    workspaces: await q(c, 'SELECT * FROM workspaces WHERE id = ?', [ws]),
    members: await q(c, 'SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY user_id', [ws]),
    invites: await q(c, 'SELECT * FROM workspace_invites WHERE workspace_id = ? ORDER BY id', [ws]),
    mappings: await q(c, 'SELECT * FROM entra_role_mappings WHERE organization_id = ? ORDER BY id', [org]),
  });
  const before = await snapshot();

  await boot(c);
  assertRef7Shape(await ref7Shape(c, UPGRADE), 'upgraded');

  // Every existing row is unchanged apart from the new, empty column.
  const after = await snapshot();
  const strip = (rows) => rows.map(({ custom_role_id, admin_lost_at, ...rest }) => rest);
  for (const k of Object.keys(before)) {
    assert.deepEqual(strip(after[k]), before[k], `${k} unchanged`);
    const added = k === 'workspaces' ? 'admin_lost_at' : 'custom_role_id';
    assert.ok(after[k].length && after[k].every((r) => r[added] === null), `${k}: ${added} NULL`);
  }
  // ...so each member resolves to exactly their built-in role's permissions.
  const h = handle(c);
  for (const m of after.members) {
    const r = await resolveRow(h, m, org);
    assert.equal(r.customRole, null);
    assert.deepEqual([...r.permissions].sort(), [...BUILTIN_PERMISSIONS[m.role]].sort(), `${m.role} keeps its access`);
  }

  // The new schema works on the upgraded database: assign a custom role, then deleting
  // the role (bypassing the API's in-use refusal) falls back to a read-only viewer row.
  const role = id();
  await q(c, 'INSERT INTO custom_roles (id, organization_id, name) VALUES (?, ?, ?)', [role, org, 'Upgrade role']);
  await q(c, "INSERT INTO custom_role_permissions (role_id, permission) VALUES (?, 'tickets.manage')", [role]);
  await q(c, "UPDATE workspace_members SET role = 'workspace_viewer', custom_role_id = ? WHERE workspace_id = ? AND user_id = ?", [role, ws, viewer]);
  const held = await resolveRow(h, (await q(c, 'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [ws, viewer]))[0], org);
  assert.ok(held.permissions.has('tickets.manage'));
  await q(c, 'DELETE FROM custom_roles WHERE id = ?', [role]);
  const left = (await q(c, 'SELECT role, custom_role_id FROM workspace_members WHERE workspace_id = ? AND user_id = ?', [ws, viewer]))[0];
  assert.deepEqual({ ...left }, { role: 'workspace_viewer', custom_role_id: null });

  // A second boot on the upgraded database is a no-op.
  const shape = await ref7Shape(c, UPGRADE);
  await boot(c);
  assert.deepEqual(await ref7Shape(c, UPGRADE), shape);
});

'use strict';

// Ref 7: custom workspace roles. An organization defines them (custom_roles +
// custom_role_permissions); a workspace membership, invite or Entra mapping points at
// one through custom_role_id.
//
// Fail-safe storage: a row that uses a custom role ALWAYS stores role =
// 'workspace_viewer'. So a gate that knows nothing about custom roles, a deleted role
// (FK ON DELETE SET NULL) or an older server build sees a read-only viewer.
//
// Nothing is cached: a role change applies on each member's next request.
//
// Over the API a role is one string everywhere: a built-in name, or 'custom:<id>'.

const { BUILTIN_ROLES, builtinPermissions, customPermissions } = require('./workspace-permissions');

const PREFIX = 'custom:';
const CUSTOM_BASE_ROLE = 'workspace_viewer';

// { id, name, permissions } of a custom role OF THIS ORG, or null. The org match means
// a row pointing at another org's role can never grant anything.
async function loadCustomRole(db, roleId, organizationId) {
  if (!roleId || !organizationId) return null;
  const rows = await db
    .prepare(
      `SELECT r.id, r.name, p.permission FROM custom_roles r
       LEFT JOIN custom_role_permissions p ON p.role_id = r.id
       WHERE r.id = ? AND r.organization_id = ?`,
    )
    .all(roleId, organizationId);
  if (!rows.length) return null;
  return { id: rows[0].id, name: rows[0].name, permissions: customPermissions(rows.map((r) => r.permission)) };
}

// What a { role, custom_role_id } row means: { role, customRole, permissions, label }.
// custom_role_id wins over role; one that doesn't resolve grants view only.
async function resolveRow(db, row, organizationId) {
  if (!row.custom_role_id) {
    return { role: row.role, customRole: null, permissions: builtinPermissions(row.role), label: row.role };
  }
  const custom = await loadCustomRole(db, row.custom_role_id, organizationId);
  return {
    role: CUSTOM_BASE_ROLE,
    customRole: custom ? { id: custom.id, name: custom.name } : null,
    permissions: custom ? custom.permissions : customPermissions([]),
    label: custom ? `custom "${custom.name}" (${custom.id})` : `custom (${row.custom_role_id})`,
  };
}

// The API's role string -> { role, custom_role_id, value, permissions, label }, or null when it
// is neither a built-in role nor a custom role of this organization.
async function parseRole(db, value, organizationId) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (BUILTIN_ROLES.includes(v)) return { role: v, custom_role_id: null, value: v, permissions: builtinPermissions(v), label: v };
  if (!v.startsWith(PREFIX)) return null;
  const custom = await loadCustomRole(db, v.slice(PREFIX.length), organizationId);
  if (!custom) return null;
  return {
    role: CUSTOM_BASE_ROLE,
    custom_role_id: custom.id,
    value: PREFIX + custom.id,
    name: custom.name,
    permissions: custom.permissions,
    label: `custom "${custom.name}" (${custom.id})`,
  };
}

const ROLE_ERROR = 'Role must be workspace_admin, workspace_editor, or workspace_viewer, or a custom role of this organization';
const ESCALATION_ERROR = 'You cannot give or change a role that has more permissions than your own';

module.exports = { PREFIX, CUSTOM_BASE_ROLE, loadCustomRole, resolveRow, parseRole, ROLE_ERROR, ESCALATION_ERROR };

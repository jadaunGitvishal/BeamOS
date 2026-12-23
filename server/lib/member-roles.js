'use strict';

// Ref 7: the shared rules for giving a workspace role to someone (member routes, invites,
// platform Users page): which role a value means, the caller's ceiling, the audit policy.

const { db } = require('../db/database');
const { workspacePermissionsOf } = require('./permissions');
const { isSubset, isPermissionDemotion } = require('./workspace-permissions');
const { parseRole, resolveRow, ROLE_ERROR, ESCALATION_ERROR } = require('./custom-roles');

// Validates the requested role for `workspace` and that the caller may hand it out: never
// one with a permission the caller lacks there. Returns the parsed role, or null after
// sending 400 / 403.
async function loadRoleToGrant(req, res, workspace, value) {
  const role = await parseRole(db, value, workspace.organization_id);
  if (!role) {
    res.status(400).json({ error: ROLE_ERROR });
    return null;
  }
  if (!isSubset(role.permissions, await workspacePermissionsOf(db, req.user, workspace))) {
    res.status(403).json({ error: ESCALATION_ERROR });
    return null;
  }
  return role;
}

// before -> after for a membership whose row is locked by the caller's transaction.
//   before: { role, customRole, permissions, label }, changed, grant (audit in the same
//   transaction; otherwise it is a demotion, audited after commit - Phase 1C).
async function compareRole(tx, row, after, organizationId) {
  const before = await resolveRow(tx, row, organizationId);
  const changed = row.role !== after.role || (row.custom_role_id || null) !== after.custom_role_id;
  return { before, changed, grant: changed && !isPermissionDemotion(before.permissions, after.permissions) };
}

module.exports = { loadRoleToGrant, compareRole };

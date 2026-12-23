// Phase 2.1: permission helpers.
//
// Routes call these as Express middleware to gate access, or as predicate
// functions to branch within a handler. They presume resolveTenancy has
// already attached req.workspaceId / req.workspaceRole / req.orgRole /
// req.isPlatformAdmin.
//
// Layering (top wins):
//   1. req.isPlatformAdmin -> allow anything
//   2. req.orgRole in {org_owner, org_admin} -> allow read/write/admin within the org
//      org_owner also has billing.write and org.delete (not exposed in 2.1)
//   3. req.workspaceRole in {workspace_admin, workspace_editor, workspace_viewer}
//      gates resource access per the role's bands

'use strict';

const { isPlatformRole, isPlatformStaff } = require('../middleware/auth');
const { isWorkspaceInRegionalScope } = require('./region-scope'); // Refs 49/67
const { can, ALL_PERMISSIONS } = require('./workspace-permissions'); // Ref 7
const { resolveRow } = require('./custom-roles'); // Ref 7
const { accessContext } = require('./tenancy');

// Ref 7: the caller's own workspace_members row, resolved:
// { role, customRole, permissions } or null. A custom role always has role
// 'workspace_viewer', so the built-in role checks below refuse it; what it may do is in
// `permissions`, and only a call that names a permission can admit it.
async function memberOf(db, user, workspace) {
  const row = await db.prepare('SELECT role, custom_role_id FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .get(workspace.id, user.id);
  return row ? resolveRow(db, row, workspace.organization_id) : null;
}
const customCan = (m, permission) => !!(permission && m && m.customRole && can(m, permission));

// #13: platform staff (admin OR operator) get cross-org read/write. canRead and
// canWrite include req.isPlatformStaff; canAdmin deliberately does NOT - it stays
// owner-gated, so operators can read/write resources everywhere but cannot
// perform workspace-admin actions (member mgmt, rename, branding, etc.).
function canRead(req) {
  if (req.isPlatformStaff) return true;
  if (req.orgRole === 'org_owner' || req.orgRole === 'org_admin') return true;
  return !!req.workspaceRole; // any workspace_member can read
}

function canWrite(req) {
  if (req.isPlatformStaff) return true;
  if (req.orgRole === 'org_owner' || req.orgRole === 'org_admin') return true;
  return req.workspaceRole === 'workspace_admin' || req.workspaceRole === 'workspace_editor';
}

function canAdmin(req) {
  if (req.isPlatformAdmin) return true; // owner only - NOT platform_operator
  if (req.orgRole === 'org_owner' || req.orgRole === 'org_admin') return true;
  return req.workspaceRole === 'workspace_admin';
}

function isOrgAdmin(req) {
  if (req.isPlatformAdmin) return true;
  return req.orgRole === 'org_owner' || req.orgRole === 'org_admin';
}

function isOrgOwner(req) {
  if (req.isPlatformAdmin) return true;
  return req.orgRole === 'org_owner';
}

// ---- middleware variants ----

function requireWorkspace(req, res, next) {
  if (!req.workspaceId) {
    return res.status(403).json({ error: 'No workspace context' });
  }
  next();
}

function requireWorkspaceRead(req, res, next) {
  if (!canRead(req)) {
    return res.status(403).json({ error: 'Workspace access required' });
  }
  next();
}

function requireWorkspaceWrite(req, res, next) {
  if (!canWrite(req)) {
    return res.status(403).json({ error: 'Workspace editor or admin required' });
  }
  next();
}

function requireWorkspaceAdmin(req, res, next) {
  if (!canAdmin(req)) {
    return res.status(403).json({ error: 'Workspace admin required' });
  }
  next();
}

// Ref 7. Admin tier as in requireWorkspaceAdmin, or a custom role holding `permission`.
function requireWorkspaceAdminOr(permission) {
  return (req, res, next) => {
    if (!canAdmin(req) && !can(req, permission)) {
      return res.status(403).json({ error: 'Workspace admin required' });
    }
    next();
  };
}

// Ref 7. Gate for permissions every built-in role holds (reports.view, data.export), so
// it only ever refuses a custom role. Without a workspace the route answers as before.
function requirePermission(permission) {
  return (req, res, next) => {
    if (req.workspaceId && !can(req, permission)) {
      return res.status(403).json({ error: 'Your role does not allow this', permission });
    }
    next();
  };
}

// Ref 7. For a whole report router: reports.view, plus data.export for a file download.
function requireReports(req, res, next) {
  requirePermission('reports.view')(req, res, (err) => {
    if (err) return next(err);
    const file = /\/export\/?$/.test(req.path) || ['csv', 'xlsx', 'pdf'].includes(String(req.query.format || ''));
    return file ? requirePermission('data.export')(req, res, next) : next();
  });
}

function requireOrgAdmin(req, res, next) {
  if (!isOrgAdmin(req)) {
    return res.status(403).json({ error: 'Organization admin required' });
  }
  next();
}

function requireOrgOwner(req, res, next) {
  if (!isOrgOwner(req)) {
    return res.status(403).json({ error: 'Organization owner required' });
  }
  next();
}

// #14: the dead/stricter requirePlatformAdmin that used to live here (bare
// `=== 'platform_admin'`, excluding legacy superadmin) was removed. The single
// platform-admin guard is requirePlatformAdmin in server/middleware/auth.js,
// which is the alias every route already imports and which accepts the full
// PLATFORM_ROLES set via isPlatformRole().

// Decoupled "can admin this workspace" predicate. Unlike canAdmin(req) above,
// this takes an explicit (user, workspace) pair instead of reading from req,
// so it works for routes that operate on a target workspace specified by URL
// param (rename, future settings/delete) rather than the caller's currently
// active one. Does its own DB lookups against workspace_members + organization_members.
// Ref 7: `permission` names what the caller wants to do; a custom role holding it is
// admitted too. Left out, only the built-in admin tier passes.
async function canAdminWorkspace(db, user, workspace, permission = null) {
  if (!user || !workspace) return false;
  // Owner only (isPlatformRole) - platform_operator is intentionally excluded,
  // so operators cannot manage workspace members, rename, or set branding (#13).
  if (isPlatformRole(user.role)) return true;
  const om = await db.prepare('SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?')
    .get(workspace.organization_id, user.id);
  if (om && (om.role === 'org_owner' || om.role === 'org_admin')) return true;
  const wm = await memberOf(db, user, workspace);
  return !!wm && (wm.role === 'workspace_admin' || customCan(wm, permission));
}

// Read-access companion to canAdminWorkspace. Same (user, workspace) shape but
// accepts any workspace_members role (admin/editor/viewer) in addition to the
// org / platform paths. Used by GET endpoints on a URL-param target workspace
// where resolveTenancy is not on the request (e.g. /api/workspaces/:id/members).
async function canAccessWorkspace(db, user, workspace) {
  if (!user || !workspace) return false;
  // Read access: platform staff (admin OR operator) can view any workspace,
  // including its member list (#13, read-only - mutations stay owner-gated via
  // canAdminWorkspace).
  if (isPlatformStaff(user.role)) return true;
  const om = await db.prepare('SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?')
    .get(workspace.organization_id, user.id);
  if (om && (om.role === 'org_owner' || om.role === 'org_admin')) return true;
  const wm = await db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .get(workspace.id, user.id);
  if (wm) return true;
  // Refs 49/67: a regional_viewer reads workspaces inside their region scopes. Only
  // this role - a field_technician still gets false here, exactly as before.
  if (om && om.role === 'regional_viewer') return isWorkspaceInRegionalScope(db, user.id, workspace);
  return false;
}

// Write-access companion sitting between canAccessWorkspace (any member) and
// canAdminWorkspace (workspace_admin only): platform staff, org_owner/org_admin,
// or a workspace_admin / workspace_editor of the target workspace. Same
// (user, workspace) shape, for URL-param-target routes with no resolveTenancy
// on the request (Phase 4: workspace tickets).
async function canWriteWorkspace(db, user, workspace, permission = null) {
  if (!user || !workspace) return false;
  if (isPlatformStaff(user.role)) return true;
  const om = await db.prepare('SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?')
    .get(workspace.organization_id, user.id);
  if (om && (om.role === 'org_owner' || om.role === 'org_admin')) return true;
  const wm = await memberOf(db, user, workspace);
  return !!wm && (wm.role === 'workspace_admin' || wm.role === 'workspace_editor' || customCan(wm, permission));
}

// Ref 7: does the caller hold a VIEW-tier permission (members.view, data.export, ...) in
// this workspace? The admin tier always does. For URL-param routes, after
// canAccessWorkspace has already admitted the caller.
async function hasWorkspacePermission(db, user, workspace, permission) {
  if (await canAdminWorkspace(db, user, workspace)) return true;
  return can(await accessContext(user.id, user.role, workspace), permission);
}

// Ref 7: the caller's full permission set in a workspace - the ceiling on what roles they
// may hand out or change there (no escalation through members.manage).
async function workspacePermissionsOf(db, user, workspace) {
  if (await canAdminWorkspace(db, user, workspace)) return ALL_PERMISSIONS;
  const ctx = await accessContext(user.id, user.role, workspace);
  return ctx ? ctx.permissions : new Set();
}

// Decoupled org-level companions to canAdminWorkspace/canAccessWorkspace above -
// same shape (explicit (user, org) pair, not req), for routes that operate on a
// target org specified by URL param (server/routes/organizations.js) rather than
// the caller's currently active one.
//
// canAccessOrg: read access. Platform staff (admin OR operator) or any
// organization_members row (org_owner/org_admin).
async function canAccessOrg(db, user, org) {
  if (!user || !org) return false;
  if (isPlatformStaff(user.role)) return true;
  const om = await db.prepare('SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?')
    .get(org.id, user.id);
  return !!om && (om.role === 'org_owner' || om.role === 'org_admin');
}

// canAdminOrg: mutation access. Owner-tier only - platform_admin (owner only,
// NOT platform_operator, mirroring canAdminWorkspace) or org_owner of THIS org.
// Deliberately excludes org_admin: org-membership mutations (esp. granting
// org_owner/org_admin) are more consequential than workspace-member mutations,
// so unlike workspace_admin (which can manage other workspace_admins), org_admin
// here is read-only - only org_owner or platform_admin can change membership.
async function canAdminOrg(db, user, org) {
  if (!user || !org) return false;
  if (isPlatformRole(user.role)) return true;
  const om = await db.prepare('SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?')
    .get(org.id, user.id);
  return !!om && om.role === 'org_owner';
}

// Phase 3 Stage A: manage ORG-scoped resources that aren't membership (regions,
// and future org-level config). Broader than canAdminOrg (owner-only, because
// membership mutations are high-stakes) but narrower than canAccessOrg (which
// also lets a platform_operator in). Tier: platform owner-role, or org_owner /
// org_admin of THIS org.
async function canManageOrgRegions(db, user, org) {
  if (!user || !org) return false;
  if (isPlatformRole(user.role)) return true;
  const om = await db.prepare('SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?')
    .get(org.id, user.id);
  return !!om && (om.role === 'org_owner' || om.role === 'org_admin');
}

// Ref 43 (Field Visit Inspections): who may log / read a field visit against a
// workspace. Two independent paths, EITHER grants access:
//   1. ORG-WIDE: field_technician (or org_admin / org_owner) on the workspace's
//      PARENT ORGANIZATION. A field_technician is deliberately org-scoped, not
//      store-scoped: one technician covers every workspace in the org with a
//      single organization_members row and NO per-workspace membership.
//   2. PER-WORKSPACE: a regular workspace_admin / workspace_editor of THIS
//      specific workspace (a store manager logging their own site's visit).
// platform_admin (owner tier) is allowed everywhere, matching every other
// predicate here. platform_operator is NOT - field-visit logging is an
// org-membership action, not cross-org staff troubleshooting (mirrors
// canAdminWorkspace excluding operators). Same (db, user, workspace) shape as
// canWriteWorkspace, for the URL-param-target routes in routes/workspaces.js.
async function canLogFieldVisit(db, user, workspace) {
  if (!user || !workspace) return false;
  if (isPlatformRole(user.role)) return true;
  const om = await db.prepare('SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?')
    .get(workspace.organization_id, user.id);
  if (om && (om.role === 'field_technician' || om.role === 'org_admin' || om.role === 'org_owner')) return true;
  const wm = await memberOf(db, user, workspace);
  return !!wm && (wm.role === 'workspace_admin' || wm.role === 'workspace_editor' || customCan(wm, 'field_visits.log'));
}

// Ref 43 read gate for field-visit data: anyone who can LOG a visit here, OR any
// ordinary reader of the workspace (canAccessWorkspace: members, org admins/owners,
// platform staff, Refs 49/67 regional viewers in scope). The field-visit GET routes
// (routes/workspaces.js) and the Ref 68 field operations report (routes/reports.js)
// both use this one predicate, so the report can never widen who reads visit data.
async function canReadFieldVisits(db, user, workspace) {
  return (await canLogFieldVisit(db, user, workspace)) || (await canAccessWorkspace(db, user, workspace));
}

module.exports = {
  // boolean predicates
  canRead, canWrite, canAdmin, canAdminWorkspace, canAccessWorkspace, canWriteWorkspace, canLogFieldVisit, canReadFieldVisits, canAdminOrg, canAccessOrg, canManageOrgRegions, isOrgAdmin, isOrgOwner,
  hasWorkspacePermission, workspacePermissionsOf, can,
  // express middleware
  requireWorkspace,
  requireWorkspaceRead,
  requireWorkspaceWrite,
  requireWorkspaceAdmin,
  requireWorkspaceAdminOr,
  requirePermission,
  requireReports,
  requireOrgAdmin,
  requireOrgOwner,
};

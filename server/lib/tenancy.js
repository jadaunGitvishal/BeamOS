// Phase 2.1: per-request tenancy resolver.
//
// Runs after requireAuth (which sets req.user and req.jwtWorkspaceId).
// Resolves the active workspace context for this request and attaches:
//
//   req.workspaceId      string | null   the workspace this request operates in
//   req.workspace        object | null   the full workspaces row
//   req.organizationId   string | null   parent org of req.workspace
//   req.workspaceRole    string | null   'workspace_admin' | 'workspace_editor' | 'workspace_viewer'
//   req.permissions      Set             granular permissions here (lib/workspace-permissions.js);
//                                        gate with can(req, 'key'). Empty without a workspace
//   req.customRole       object | null   { id, name } when a custom role decides access (then
//                                        workspaceRole is 'workspace_viewer')
//   req.orgRole          string | null   'org_owner' | 'org_admin'
//   req.isPlatformAdmin  boolean         true when req.user.role is a platform-owner role
//                                        (isPlatformRole: platform_admin / legacy superadmin)
//   req.actingAs         boolean         true when the user reached this workspace via
//                                        org-level or platform-level access rather than
//                                        a direct workspace_members row
//
// Resolution order, top wins:
//   1. X-Workspace-Id header                (for explicit per-request override)
//   2. ?workspace_id= query param           (same purpose, easier in browser dev)
//   3. JWT current_workspace_id             (the user's last switched-to workspace)
//   4. First workspace_members row for user (sorted by joined_at ASC)
//   5. For platform_admin only: any workspace
//
// Steps 1-3 are validated against access. If a stale value (e.g. user was
// removed from the workspace) is found, it's discarded and we fall through.
//
// API tokens / Entra service principals (req.viaToken) skip all of the above:
// their bound workspace is the only candidate, with no fallback (see below).

'use strict';

const { db } = require('../db/database');
const { isPlatformRole, isPlatformStaff } = require('../middleware/auth');
const { asyncHandler } = require('./async-handler');
// Ref 7: what the resolved role may do (req.permissions / ctx.permissions).
const { ALL_PERMISSIONS, OPERATOR_PERMISSIONS, builtinPermissions, customPermissions } = require('./workspace-permissions');
const { resolveRow } = require('./custom-roles');
// Refs 49/67: regional_viewer scope resolution (region tree + region_viewer_scopes).
const { isWorkspaceInRegionalScope, regionalWorkspaceIds, firstRegionalWorkspace } = require('./region-scope');

// Org roles that get cross-workspace ("acting as") access to every workspace
// in their org, not just ones they're directly a member of. Single source of
// truth for the org_owner/org_admin check that accessContext (below) and
// routes/dashboard.js's org-wide rollup gate both need, so they can't drift
// to different role sets independently.
const ORG_WIDE_ROLES = ['org_owner', 'org_admin'];
function isOrgWideRole(role) {
  return ORG_WIDE_ROLES.includes(role);
}

async function membershipOf(userId, workspaceId) {
  return db.prepare(
    'SELECT role, custom_role_id FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
  ).get(workspaceId, userId);
}

async function orgMembershipOf(userId, organizationId) {
  return db.prepare(
    'SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ?'
  ).get(organizationId, userId);
}

async function loadWorkspace(workspaceId) {
  if (!workspaceId) return null;
  return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId);
}

async function firstAccessibleWorkspace(userId) {
  return db.prepare(`
    SELECT w.* FROM workspaces w
    JOIN workspace_members wm ON wm.workspace_id = w.id
    WHERE wm.user_id = ?
    ORDER BY wm.joined_at ASC
    LIMIT 1
  `).get(userId);
}

const staffContext = (role) => ({
  workspaceRole: null, actingAs: true, permissions: isPlatformRole(role) ? ALL_PERMISSIONS : OPERATOR_PERMISSIONS, customRole: null,
});
const viewerContext = () => ({
  workspaceRole: 'workspace_viewer', actingAs: false, permissions: builtinPermissions('workspace_viewer'), customRole: null,
});

// Check whether userId can access workspace via any path (member, org admin,
// or platform staff). Returns the access context:
// { workspaceRole, actingAs, permissions, customRole }
// or null if no access.
async function accessContext(userId, role, workspace) {
  const wsMembership = await membershipOf(userId, workspace.id);
  if (wsMembership) {
    const r = await resolveRow(db, wsMembership, workspace.organization_id);
    return { workspaceRole: r.role, actingAs: false, permissions: r.permissions, customRole: r.customRole };
  }
  const orgMembership = await orgMembershipOf(userId, workspace.organization_id);
  if (orgMembership && (orgMembership.role === 'org_owner' || orgMembership.role === 'org_admin')) {
    return { workspaceRole: null, actingAs: true, permissions: ALL_PERMISSIONS, customRole: null };
  }
  // #14: isPlatformRole (not a bare === 'platform_admin') so a legacy
  // 'superadmin' can act-as too. #13: isPlatformStaff additionally lets
  // platform_operator act-as into any org. actingAs:true (workspaceRole null)
  // is what skips the viewer-deny on resource writes, so staff get read/write
  // in any workspace - while canAdmin()/canAdminWorkspace() stay owner-gated,
  // so operators still can't perform workspace-admin actions.
  if (isPlatformStaff(role)) {
    return staffContext(role);
  }
  // Ref 43: a field_technician has ORG-WIDE reach into every workspace of their
  // org (same scope as canLogFieldVisit), but that reach is READ-ONLY outside
  // field-visit logging. Resolve them to a synthetic 'workspace_viewer' role,
  // NOT actingAs:
  //   - a real workspaceRole makes canRead()/GET routes/socket-room visibility
  //     work, so a technician can browse workspaces + devices to pick where they
  //     are (Ref 43 Stage B2's device picker);
  //   - every write gate asks can(ctx, '<permission>') (Ref 7), and a viewer's
  //     permissions hold no write, so every non-field-visit write is denied;
  //   - canWrite()/canAdmin() gate on org_owner/org_admin or editor/admin, which
  //     this is neither.
  // Field-visit writes are gated independently by canLogFieldVisit
  // (routes/workspaces.js), which does its own org-membership lookup.
  // Checked AFTER isPlatformStaff so a platform operator who also holds a
  // field_technician row still acts-as (write) rather than being downgraded.
  if (orgMembership && orgMembership.role === 'field_technician') {
    return viewerContext();
  }
  // Refs 49/67: a regional_viewer reads - read-only, exactly like the
  // field_technician branch above - every workspace whose region is one of their
  // scopes or below one (lib/region-scope.js). Out of scope, or a workspace with
  // no region: no access. A direct workspace_members row (checked first) wins.
  if (orgMembership && orgMembership.role === 'regional_viewer'
      && await isWorkspaceInRegionalScope(db, userId, workspace)) {
    return viewerContext();
  }
  return null;
}

const resolveTenancy = asyncHandler(async function resolveTenancy(req, res, next) {
  if (!req.user) {
    // Should not happen when chained after requireAuth, but tolerate optionalAuth flows.
    return next();
  }

  // isPlatformAdmin = OWNER tier (drives canAdmin/canWrite owner short-circuits).
  // isPlatformStaff = OWNER + platform_operator; drives cross-org visibility and
  // act-as only. Operators get isPlatformStaff=true but isPlatformAdmin=false,
  // so they can see/act-as everywhere yet hold no owner power (#13).
  const isPlatformAdmin = isPlatformRole(req.user.role);
  const isPlatformStaffUser = isPlatformStaff(req.user.role);
  req.isPlatformAdmin = isPlatformAdmin;
  req.isPlatformOperator = isPlatformStaffUser && !isPlatformAdmin;
  req.isPlatformStaff = isPlatformStaffUser;

  let workspace = null;
  let context = null;

  if (req.viaToken) {
    // API token / Entra service principal: pinned to its bound workspace
    // (req.jwtWorkspaceId, set by middleware/apiToken.js / entraToken.js), which
    // is the ONLY candidate - never a fallback. A session's current workspace is
    // just where the user last was, so landing them somewhere else is harmless;
    // a token is a standing credential an integration reads and writes through
    // unattended, so silently re-pointing it at another workspace its owner
    // happens to reach would send that integration into a different tenant.
    // Refuse instead. The token is not revoked: restore the owner's access and
    // the same token works again.
    const ws = await loadWorkspace(req.jwtWorkspaceId);
    const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
    if (!ctx) {
      return res.status(403).json({
        code: 'TOKEN_WORKSPACE_ACCESS_LOST',
        error: "This API token's workspace is no longer accessible to its owner",
      });
    }
    workspace = ws;
    context = ctx;
  } else {
    // Build the ordered candidate list of workspace_ids to try. header/query
    // candidates are `explicit`: the caller named this workspace on purpose,
    // as opposed to the JWT's current_workspace_id, which is just carried
    // session state the caller didn't type anywhere on this request.
    const candidates = [];
    const headerWs = (req.headers['x-workspace-id'] || '').trim();
    if (headerWs) candidates.push({ id: headerWs, explicit: true });
    if (req.query && req.query.workspace_id) candidates.push({ id: String(req.query.workspace_id), explicit: true });
    if (req.jwtWorkspaceId) candidates.push({ id: req.jwtWorkspaceId, explicit: false });

    for (const candidate of candidates) {
      const ws = await loadWorkspace(candidate.id);
      if (!ws) continue;
      const ctx = await accessContext(req.user.id, req.user.role, ws);
      if (!ctx) {
        if (candidate.explicit) {
          // Caller explicitly asked for this workspace via X-Workspace-Id or
          // ?workspace_id= and has no path into it (not a member, not
          // org-wide, not platform staff) - reject instead of silently
          // substituting their own workspace. A stale JWT current_workspace_id
          // (not explicit) still falls through to the fallbacks below.
          return res.status(403).json({ error: 'Access denied to that workspace' });
        }
        continue;
      }
      workspace = ws;
      context = ctx;
      break;
    }
  }

  // Session requests only: a token that got here has its workspace already.
  if (!workspace) {
    // Fall back to the user's first workspace_members row.
    const first = await firstAccessibleWorkspace(req.user.id);
    // Refs 49/67: a regional_viewer with no direct membership lands in their first
    // in-scope workspace (resolved through accessContext like any other path).
    const regional = first ? null : await firstRegionalWorkspace(db, req.user.id);
    const regionalCtx = regional && await accessContext(req.user.id, req.user.role, regional);
    if (first) {
      workspace = first;
      context = await accessContext(req.user.id, req.user.role, first);
    } else if (regionalCtx) {
      workspace = regional;
      context = regionalCtx;
    } else if (isPlatformStaffUser) {
      // Platform staff (admin or operator) with no direct memberships: pick any
      // workspace (acting-as) so they land in a usable context. #13: operators
      // included here too - they have no memberships of their own but must be
      // able to act-as across orgs.
      const any = await db.prepare('SELECT * FROM workspaces LIMIT 1').get();
      if (any) {
        workspace = any;
        context = staffContext(req.user.role);
      }
    }
  }

  if (workspace) {
    req.workspaceId = workspace.id;
    req.workspace = workspace;
    req.organizationId = workspace.organization_id;
    req.workspaceRole = context.workspaceRole;
    req.actingAs = context.actingAs;
    req.permissions = context.permissions;
    req.customRole = context.customRole;
    const orgMembership = await orgMembershipOf(req.user.id, workspace.organization_id);
    req.orgRole = orgMembership ? orgMembership.role : null;
  } else {
    req.workspaceId = null;
    req.workspace = null;
    req.organizationId = null;
    req.workspaceRole = null;
    req.orgRole = null;
    req.actingAs = false;
    req.permissions = new Set();
    req.customRole = null;
  }

  next();
});

// Enumerate every workspace_id the given user has any path into:
//   - direct workspace_members rows
//   - any workspace in an org where they are org_owner / org_admin / field_technician
//   - Refs 49/67: as a regional_viewer, every workspace inside their region scopes
//   - platform_admin / superadmin / operator: every workspace in the system
// Used by socket.io rooms (Phase 2.3) to scope outbound broadcasts, and by
// GET /organizations/:id/regions/sla-overview. /me's accessible_workspaces query
// mirrors this access logic but selects full rows rather than reusing this
// helper (different shape needs).
//
// VISIBILITY ONLY — this list never grants a write/owner power. Ref 43:
// field_technician is an org-wide role that can log field visits in any of its
// org's workspaces (lib/permissions.canLogFieldVisit); including it here lets a
// technician SEE/subscribe to those workspaces. Their non-field-visit write
// access stays denied — accessContext() resolves them to a viewer-equivalent
// role, and canWrite()/canAdmin() exclude them.
async function accessibleWorkspaceIds(userId, role) {
  if (!userId) return [];
  // #13: platform staff (admin OR operator) see every workspace - visibility,
  // not an owner power.
  if (isPlatformStaff(role)) {
    return (await db.prepare('SELECT id FROM workspaces').all()).map(r => r.id);
  }
  const ids = (await db.prepare(`
    SELECT workspace_id AS id FROM workspace_members WHERE user_id = ?
    UNION
    SELECT w.id FROM workspaces w
    JOIN organization_members om ON om.organization_id = w.organization_id
    WHERE om.user_id = ? AND om.role IN ('org_owner', 'org_admin', 'field_technician')
  `).all(userId, userId)).map(r => r.id);
  const regional = await regionalWorkspaceIds(db, userId);
  return regional.length ? [...new Set([...ids, ...regional])] : ids;
}

// Ref 7: accessContext(...).permissions for MANY workspaces at once, in a fixed number
// of queries (not one set per workspace). `workspaces`: rows { id, organization_id }
// the caller can already reach (from accessibleWorkspaceIds - so a regional_viewer's
// scope has been applied). Same precedence as accessContext: a direct membership
// (built-in or custom role of the workspace's own org) wins, then org owner/admin,
// platform staff, field technician, regional viewer. Returns Map<workspaceId, Set>.
async function permissionsByWorkspace(userId, role, workspaces) {
  const out = new Map();
  if (!userId || !workspaces.length) return out;
  const ids = workspaces.map((w) => w.id);
  const orgIds = [...new Set(workspaces.map((w) => w.organization_id))];
  const ph = (a) => a.map(() => '?').join(',');
  const direct = new Map((await db.prepare(
    `SELECT workspace_id, role, custom_role_id FROM workspace_members WHERE user_id = ? AND workspace_id IN (${ph(ids)})`,
  ).all(userId, ...ids)).map((r) => [r.workspace_id, r]));
  const customIds = [...new Set([...direct.values()].map((r) => r.custom_role_id).filter(Boolean))];
  const custom = new Map(); // role id -> { organization_id, keys[] }
  if (customIds.length) {
    for (const r of await db.prepare(
      `SELECT r.id, r.organization_id, p.permission FROM custom_roles r
       LEFT JOIN custom_role_permissions p ON p.role_id = r.id WHERE r.id IN (${ph(customIds)})`,
    ).all(...customIds)) {
      if (!custom.has(r.id)) custom.set(r.id, { organization_id: r.organization_id, keys: [] });
      if (r.permission) custom.get(r.id).keys.push(r.permission);
    }
  }
  const orgRole = new Map((await db.prepare(
    `SELECT organization_id, role FROM organization_members WHERE user_id = ? AND organization_id IN (${ph(orgIds)})`,
  ).all(userId, ...orgIds)).map((r) => [r.organization_id, r.role]));
  for (const w of workspaces) {
    const row = direct.get(w.id);
    const om = orgRole.get(w.organization_id);
    let perms = null;
    if (row) {
      if (!row.custom_role_id) perms = builtinPermissions(row.role);
      else {
        const c = custom.get(row.custom_role_id);
        // Same as resolveRow: a role of another org (or a vanished one) grants view only.
        perms = customPermissions(c && c.organization_id === w.organization_id ? c.keys : []);
      }
    } else if (om === 'org_owner' || om === 'org_admin') perms = ALL_PERMISSIONS;
    else if (isPlatformStaff(role)) perms = staffContext(role).permissions;
    else if (om === 'field_technician' || om === 'regional_viewer') perms = viewerContext().permissions;
    if (perms) out.set(w.id, perms);
  }
  return out;
}

module.exports = {
  resolveTenancy,
  // Exported for testing / direct use by routes that need ad-hoc checks.
  accessContext,
  permissionsByWorkspace,
  membershipOf,
  orgMembershipOf,
  firstAccessibleWorkspace,
  accessibleWorkspaceIds,
  isOrgWideRole,
  ORG_WIDE_ROLES,
};

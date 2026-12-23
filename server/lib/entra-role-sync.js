'use strict';

// Ref 7: Entra ID app roles -> BeamOS org/workspace roles.
//
// An org admin maps an Entra app role VALUE (entra_role_mappings.claim_value) to
// org_admin on their org, or to a workspace role on one of its workspaces. Entra
// emits the user's assigned app roles (assigned directly or through a group) in
// the id_token `roles` claim. At each Microsoft sign-in whose id_token was
// VERIFIED against SSO_TENANT_ID (routes/auth.js POST /microsoft), syncEntraRoles
// brings the user's memberships in line with that claim. The `groups` claim is
// never read.
//
// Provenance is organization_members.source / workspace_members.source:
//   NULL    = manual (added by hand, by invite, by SCIM, by org bootstrap)
//   'entra' = created and managed by this sync
// The sync only ever creates, changes or removes 'entra' rows. A manual row for a
// target is left exactly as it is and reported as skipped_manual. An admin's
// manual role change on an 'entra' row sets source back to NULL (manual takeover,
// in the member routes), after which the sync leaves it alone too.

const { auditInTx } = require('../services/activity');
const { builtinPermissions } = require('./workspace-permissions');
const { markAdminLost, clearAdminLostIfAdmin } = require('./workspace-admin-flag');

const SOURCE_ENTRA = 'entra';

// role -> target level. Anything else (org_owner, field_technician, platform
// roles, custom strings) cannot be mapped.
const MAPPABLE_ROLES = {
  org_admin: 'org',
  workspace_admin: 'workspace',
  workspace_editor: 'workspace',
  workspace_viewer: 'workspace',
};
// How much a workspace mapping grants: its number of permissions, so workspace_admin always
// ranks first and viewer < editor < admin as before. A custom role's count comes from the
// query in syncEntraRoles. Ties: the built-in role, then the lower id - so the outcome
// never depends on row order.
const strength = (m) => (m.custom_role_id ? Number(m.permission_count || 0) + 1 : builtinPermissions(m.role).size);
function stronger(a, b) {
  const d = strength(a) - strength(b);
  if (d) return d > 0;
  return (a.custom_role_id || '') < (b.custom_role_id || '');
}
const sameRole = (row, t) => row.role === t.role && (row.custom_role_id || null) === (t.custom_role_id || null);

const MAX_CLAIM_VALUES = 100;
const MAX_CLAIM_LENGTH = 255;

// The validated roles claim: strings only, trimmed, non-empty, at most 255 chars
// (longer values are dropped, not truncated, so they can never match a different
// mapping), de-duplicated, at most the first 100.
function normalizeRoleClaims(roleClaims) {
  if (!Array.isArray(roleClaims)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of roleClaims) {
    if (typeof raw !== 'string') continue;
    const v = raw.trim();
    if (!v || v.length > MAX_CLAIM_LENGTH || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= MAX_CLAIM_VALUES) break;
  }
  return out;
}

// Pure. mappings: rows { organization_id, claim_value, workspace_id, role } from
// every org. Matching is exact (case-sensitive). Returns
//   { org: [{ organization_id, role }], workspace: [{ workspace_id, organization_id, role }] }
// (plus custom_role_id on a workspace target that is a custom role). When several
// mappings hit the same workspace the one with the most permissions wins (see strength). The only org-level role is org_admin.
function computeTargetMemberships(roleClaims, mappings) {
  const claims = new Set(normalizeRoleClaims(roleClaims));
  const org = new Map();
  const workspace = new Map();
  for (const m of mappings || []) {
    if (!m || !claims.has(m.claim_value)) continue;
    const level = MAPPABLE_ROLES[m.role];
    if (level === 'org' && !m.workspace_id) {
      org.set(m.organization_id, { organization_id: m.organization_id, role: m.role });
    } else if (level === 'workspace' && m.workspace_id) {
      const cur = workspace.get(m.workspace_id);
      if (!cur || stronger(m, cur)) workspace.set(m.workspace_id, m);
    }
  }
  const byId = (k) => (a, b) => String(a[k]).localeCompare(String(b[k]));
  return {
    org: [...org.values()].sort(byId('organization_id')),
    workspace: [...workspace.values()]
      .map((m) => ({
        workspace_id: m.workspace_id,
        organization_id: m.organization_id,
        role: m.role,
        ...(m.custom_role_id ? { custom_role_id: m.custom_role_id } : {}),
      }))
      .sort(byId('workspace_id')),
  };
}

// Applies the user's roles claim in ONE transaction. Returns
// { added, updated, removed, skipped_manual }, each a list of "org:<id>:<role>" /
// "ws:<id>:<role>" (updated carries the new role). Writes one 'entra_role_sync'
// audit row (ids and roles only - never the claim values, token or identity
// claims) when added, updated or removed is non-empty; that row also carries
// skipped_manual. A skip-only sync writes nothing. Throws on any DB error, after
// rolling back.
// opts.ip: client IP for the audit row.
async function syncEntraRoles(db, userId, roleClaims, opts = {}) {
  const run = () =>
    db.transaction(async (tx) => {
      // Mappings whose workspace really belongs to the mapping's org (the POST
      // route enforces this; re-checked here so a bad row can never grant access
      // in another org).
      const mappings = await tx
        .prepare(
          `SELECT m.organization_id, m.claim_value, m.workspace_id, m.role, m.custom_role_id,
                  (SELECT COUNT(*) FROM custom_role_permissions p WHERE p.role_id = m.custom_role_id) AS permission_count
           FROM entra_role_mappings m
           LEFT JOIN workspaces w ON w.id = m.workspace_id
           LEFT JOIN custom_roles cr ON cr.id = m.custom_role_id
           WHERE (m.workspace_id IS NULL OR w.organization_id = m.organization_id)
             AND (m.custom_role_id IS NULL OR cr.organization_id = m.organization_id)`,
        )
        .all();
      const target = computeTargetMemberships(roleClaims, mappings);

      // Workspaces where this user is an Entra-managed workspace_admin: the sync may take
      // that admin away. Lock those workspace rows FIRST (in id order), so two sign-ins
      // that remove the same workspace's last two admins run one after the other and the
      // second sees the first's removal - otherwise each still sees the other admin and
      // neither flags the workspace (admin_lost_at below).
      const adminWs = (await tx
        .prepare("SELECT workspace_id FROM workspace_members WHERE user_id = ? AND source = 'entra' AND role = 'workspace_admin' ORDER BY workspace_id")
        .all(userId)).map((r) => r.workspace_id);
      if (adminWs.length) {
        await tx
          .prepare(`SELECT id FROM workspaces WHERE id IN (${adminWs.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`)
          .all(...adminWs);
      }

      // Lock this user's membership rows (and, via the user_id index, the gaps
      // where new ones would go) so two concurrent sign-ins serialize.
      const orgRows = await tx
        .prepare('SELECT organization_id, role, source FROM organization_members WHERE user_id = ? FOR UPDATE')
        .all(userId);
      const wsRows = await tx
        .prepare('SELECT workspace_id, role, custom_role_id, source FROM workspace_members WHERE user_id = ? FOR UPDATE')
        .all(userId);
      const wsOrg = new Map();
      if (wsRows.length) {
        const ids = wsRows.map((r) => r.workspace_id);
        const rows = await tx
          .prepare(`SELECT id, organization_id FROM workspaces WHERE id IN (${ids.map(() => '?').join(',')})`)
          .all(...ids);
        for (const r of rows) wsOrg.set(r.id, r.organization_id);
      }

      const summary = { added: [], updated: [], removed: [], skipped_manual: [] };

      const orgHave = new Map(orgRows.map((r) => [r.organization_id, r]));
      for (const t of target.org) {
        const key = `org:${t.organization_id}:${t.role}`;
        const row = orgHave.get(t.organization_id);
        if (!row) {
          await tx
            .prepare('INSERT INTO organization_members (organization_id, user_id, role, source) VALUES (?, ?, ?, ?)')
            .run(t.organization_id, userId, t.role, SOURCE_ENTRA);
          summary.added.push(key);
        } else if (row.source !== SOURCE_ENTRA) {
          summary.skipped_manual.push(key);
        } else if (row.role !== t.role) {
          await tx
            .prepare("UPDATE organization_members SET role = ? WHERE organization_id = ? AND user_id = ? AND source = 'entra'")
            .run(t.role, t.organization_id, userId);
          summary.updated.push(key);
        }
      }

      const wsHave = new Map(wsRows.map((r) => [r.workspace_id, r]));
      for (const t of target.workspace) {
        const key = `ws:${t.workspace_id}:${t.custom_role_id ? `custom:${t.custom_role_id}` : t.role}`;
        const row = wsHave.get(t.workspace_id);
        if (!row) {
          await tx
            .prepare('INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id, source) VALUES (?, ?, ?, ?, ?)')
            .run(t.workspace_id, userId, t.role, t.custom_role_id || null, SOURCE_ENTRA);
          await clearAdminLostIfAdmin(tx, t.workspace_id, t.role);
          summary.added.push(key);
        } else if (row.source !== SOURCE_ENTRA) {
          summary.skipped_manual.push(key);
        } else if (!sameRole(row, t)) {
          await tx
            .prepare("UPDATE workspace_members SET role = ?, custom_role_id = ? WHERE workspace_id = ? AND user_id = ? AND source = 'entra'")
            .run(t.role, t.custom_role_id || null, t.workspace_id, userId);
          await clearAdminLostIfAdmin(tx, t.workspace_id, t.role);
          summary.updated.push(key);
        }
      }

      // Removal scope: orgs with at least one mapping, plus orgs where the user
      // holds 'entra' rows (so deleting an org's LAST mapping still cleans up).
      const scope = new Set(mappings.map((m) => m.organization_id));
      for (const r of orgRows) if (r.source === SOURCE_ENTRA) scope.add(r.organization_id);
      for (const r of wsRows) if (r.source === SOURCE_ENTRA && wsOrg.has(r.workspace_id)) scope.add(wsOrg.get(r.workspace_id));

      const orgWanted = new Set(target.org.map((t) => t.organization_id));
      for (const r of orgRows) {
        if (r.source !== SOURCE_ENTRA || orgWanted.has(r.organization_id) || !scope.has(r.organization_id)) continue;
        await tx
          .prepare("DELETE FROM organization_members WHERE organization_id = ? AND user_id = ? AND source = 'entra'")
          .run(r.organization_id, userId);
        summary.removed.push(`org:${r.organization_id}:${r.role}`);
      }
      const wsWanted = new Set(target.workspace.map((t) => t.workspace_id));
      for (const r of wsRows) {
        if (r.source !== SOURCE_ENTRA || wsWanted.has(r.workspace_id) || !scope.has(wsOrg.get(r.workspace_id))) continue;
        await tx
          .prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND source = 'entra'")
          .run(r.workspace_id, userId);
        summary.removed.push(`ws:${r.workspace_id}:${r.custom_role_id ? `custom:${r.custom_role_id}` : r.role}`);
      }
      // An Entra change always applies, even to a workspace's last admin (the identity
      // provider's revocation must win; org owners and admins still administer it). Say so
      // in the audit row and the log, so someone can appoint a new one.
      const lostAdmin = wsRows.filter((r) => r.source === SOURCE_ENTRA && r.role === 'workspace_admin'
        && !target.workspace.some((t) => t.workspace_id === r.workspace_id && t.role === 'workspace_admin'));
      const withoutAdmin = [];
      for (const r of lostAdmin) {
        // A locking read: it sees what other transactions committed while this one
        // waited for the workspace lock, which this transaction's snapshot would not.
        const left = await tx
          .prepare("SELECT 1 AS hit FROM workspace_members WHERE workspace_id = ? AND role = 'workspace_admin' LIMIT 1 FOR UPDATE")
          .get(r.workspace_id);
        if (!left) withoutAdmin.push(r.workspace_id);
      }
      // Ref 7: flag them (workspaces.admin_lost_at) for the org owners' and admins' warning.
      await markAdminLost(tx, withoutAdmin);
      if (withoutAdmin.length) {
        console.warn(`[entra-role-sync] workspace(s) left without a workspace_admin: ${withoutAdmin.join(', ')}`);
      }
      // Only when something changed; skipped_manual rides along but never triggers
      // an entry on its own (it would otherwise repeat at every sign-in).
      // Phase 1C: written in this transaction, last - the sync grants roles, so no row
      // means no change (auditInTx throws, everything rolls back, and the caller's
      // fail-closed path refuses the sign-in).
      if (summary.added.length || summary.updated.length || summary.removed.length) {
        await auditInTx(tx, { userId, action: 'entra_role_sync', details: JSON.stringify(withoutAdmin.length ? { ...summary, left_without_admin: withoutAdmin } : summary), ipAddress: opts.ip || null });
      }
      return summary;
    })();

  return db.retryOnDeadlock ? await db.retryOnDeadlock(run) : await run();
}

module.exports = {
  MAPPABLE_ROLES,
  MAX_CLAIM_VALUES,
  MAX_CLAIM_LENGTH,
  SOURCE_ENTRA,
  normalizeRoleClaims,
  computeTargetMemberships,
  syncEntraRoles,
};

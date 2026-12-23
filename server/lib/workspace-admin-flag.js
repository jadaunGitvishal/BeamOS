'use strict';

// Ref 7: the "workspace needs an admin" flag (workspaces.admin_lost_at).
//
// The Entra role sync always applies a removal or demotion, even of a workspace's last
// workspace_admin. When its change leaves a workspace that had an admin with none, it
// sets admin_lost_at; GET /api/auth/me then marks that workspace needs_admin for org
// owners and org admins. Every route that appoints a workspace_admin clears it in the
// same transaction. A workspace that never had an admin is never flagged. The flag is a
// column, not derived from the audit log, because the audit log is pruned.

const ADMIN = 'workspace_admin';

async function markAdminLost(tx, workspaceIds) {
  if (!workspaceIds.length) return;
  await tx
    .prepare(`UPDATE workspaces SET admin_lost_at = UNIX_TIMESTAMP() WHERE id IN (${workspaceIds.map(() => '?').join(',')})`)
    .run(...workspaceIds);
}

// Call after a membership write; a no-op unless the new role is workspace_admin.
async function clearAdminLostIfAdmin(tx, workspaceId, role) {
  if (role !== ADMIN) return;
  await tx.prepare('UPDATE workspaces SET admin_lost_at = NULL WHERE id = ? AND admin_lost_at IS NOT NULL').run(workspaceId);
}

module.exports = { markAdminLost, clearAdminLostIfAdmin };

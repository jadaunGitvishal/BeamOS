'use strict';

// Issue #18: deleting a user 500'd with "FOREIGN KEY constraint failed".
//
// 23 columns reference users(id) and only 4 (the *_members join tables +
// content_folders) carry ON DELETE CASCADE, so a bare `DELETE FROM users`
// fails the moment the user is referenced anywhere - and a real user always is
// (owns an org, created a workspace, has login activity). The schema also lacks
// cascades from workspaces -> tenant resources, so we cannot rely on the DB to
// clean up; we do it explicitly here in one transaction.
//
// Policy (chosen for #18):
//   - Refuse (OrgHasOtherMembersError -> 409) if the user OWNS an organization
//     that has any other member: don't nuke a shared tenant; transfer first.
//   - Otherwise hard-delete the organizations they solely own (and everything
//     inside), and for orgs they DON'T own, preserve the resources - just unlink
//     the user (SET NULL where the column is nullable, or reassign the legacy
//     creator user_id to the resource's org owner where it is NOT NULL).
//
// MySQL note: SQLite's defer_foreign_keys pragma (deferring FK validation to
// COMMIT, so delete order within the transaction didn't matter) has no MySQL
// equivalent - InnoDB always checks FK constraints immediately per statement.
// The delete order below is therefore deliberately children-before-parents
// (verified against server/db/schema.sql's FK graph: every WORKSPACE_SCOPED
// table either has no other table pointing at it with a blocking/RESTRICT
// action, or that pointing table is deleted earlier in this same order) - NOT
// an incidental holdover from the SQLite version. Don't reorder without
// re-checking the FK graph.
// A table-existence guard keeps this resilient to partial/older schemas (and
// makes it unit-testable without standing up all ~25 tables).

const { collectWorkspaceFiles, collectDeviceFiles, removeFiles } = require('./stored-files');
const { lockPlatformAdmins, assertNotLastActivePlatformAdmin } = require('./platform-admin-guard');

class OrgHasOtherMembersError extends Error {
  constructor(message, sharedOrgCount) {
    super(message);
    this.name = 'OrgHasOtherMembersError';
    this.sharedOrgCount = sharedOrgCount;
  }
}

// Workspace-scoped tables whose rows must be deleted before their workspace
// (workspace_id is NO ACTION). CASCADE child tables (playlist_items, telemetry,
// assignments, layout_zones, *_devices, *_members) clean themselves up.
const WORKSPACE_SCOPED = [
  'playlists', 'schedules', 'video_walls', 'device_groups', 'devices',
  'content', 'layouts', 'widgets', 'content_folders', 'kiosk_pages',
  'white_labels', 'alert_configs',
];
// Tables that name a display or a workspace but have NO foreign key (so they don't
// block, but we clean them to avoid dangling rows). device_usage_daily is not here on
// purpose: it is the billing record (lib/billing.js) and holds no personal data.
const DEVICE_LOG_TABLES = ['device_status_log', 'player_debug_logs', 'outage_history', 'outage_escalations', 'warranty_alerts'];
const WORKSPACE_LOG_TABLES = ['outage_history', 'outage_escalations', 'warranty_alerts', 'ticket_escalations', 'agency_notifications'];
// Nullable creator/inviter columns -> SET NULL (preserve the resource).
const NULLABLE_USER_REFS = [
  ['content', 'user_id'], ['devices', 'user_id'], ['layouts', 'user_id'], ['widgets', 'user_id'],
  ['workspaces', 'created_by'], ['organization_members', 'invited_by'], ['workspace_members', 'invited_by'],
  ['team_members', 'invited_by'], ['device_fingerprints', 'user_id'],
  // activity_log.user_id / acting_user_id are deliberately NOT here: user_id is
  // part of each audit row's hash (lib/activity-chain.js), so nulling it would
  // break the tamper-evident chain. Audit rows keep the deleted user's id (the
  // FKs to users were dropped for this); the audit view labels them "Deleted user".
];
// NOT NULL legacy creator columns on workspace-scoped resources -> reassign to
// the resource's org owner (fallback: the acting admin) so the row survives.
const REASSIGN_USER_TABLES = [
  'playlists', 'schedules', 'video_walls', 'device_groups', 'kiosk_pages', 'white_labels', 'alert_configs',
];

const inClause = n => Array.from({ length: n }, () => '?').join(',');
async function tablesPresent(db) {
  const rows = await db.prepare("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()").all();
  return new Set(rows.map(r => r.name));
}

// Delete the given workspaces and every tenant resource inside them. The
// workspace-scoped tables are NO ACTION (won't cascade from the workspace), so
// we delete them explicitly first; their CASCADE children (playlist_items,
// telemetry, assignments, layout_zones, *_devices) and workspace_members/invites
// clean themselves up. MUST run against a transaction-scoped `db` handle (tx).
// `have` is the set of existing table names (tablesPresent()). Returns the files the
// rows used: pass them to removeFiles() once the transaction has committed.
async function purgeWorkspaces(db, wsIds, have) {
  if (!wsIds.length) return {};
  const wph = inClause(wsIds.length);
  const devIds = (await db.prepare(`SELECT id FROM devices WHERE workspace_id IN (${wph}) FOR UPDATE`).all(...wsIds)).map(r => r.id);
  const files = await collectWorkspaceFiles(db, wsIds, devIds);
  await purgeDeviceLogs(db, devIds, have);
  for (const t of WORKSPACE_LOG_TABLES) if (have.has(t)) await db.prepare(`DELETE FROM ${t} WHERE workspace_id IN (${wph})`).run(...wsIds);
  for (const t of WORKSPACE_SCOPED) if (have.has(t)) await db.prepare(`DELETE FROM ${t} WHERE workspace_id IN (${wph})`).run(...wsIds);
  if (have.has('activity_log')) await db.prepare(`UPDATE activity_log SET workspace_id = NULL WHERE workspace_id IN (${wph})`).run(...wsIds);
  await db.prepare(`DELETE FROM workspaces WHERE id IN (${wph})`).run(...wsIds); // cascades workspace_members/invites
  return files;
}

async function purgeDeviceLogs(db, devIds, have) {
  if (!devIds.length) return;
  for (const t of DEVICE_LOG_TABLES) if (have.has(t)) await db.prepare(`DELETE FROM ${t} WHERE device_id IN (${inClause(devIds.length)})`).run(...devIds);
}

// Delete one display: its rows in one transaction, then its screenshot files. Playlists
// stay, they may be shared with other displays.
async function deleteDevice(db, deviceId) {
  const files = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    await tx.prepare('SELECT id FROM devices WHERE id = ? FOR UPDATE').get(deviceId);
    const collected = await collectDeviceFiles(tx, [deviceId]);
    await purgeDeviceLogs(tx, [deviceId], await tablesPresent(tx));
    for (const t of ['schedules', 'screenshots', 'device_telemetry', 'video_wall_devices']) await tx.prepare(`DELETE FROM ${t} WHERE device_id = ?`).run(deviceId);
    await tx.prepare('DELETE FROM devices WHERE id = ?').run(deviceId);
    return collected;
  })());
  await removeFiles(db, files);
}

// #36: cascade-delete a single workspace (and all its tenant resources). The
// parent org is left intact. Platform-admin action; callers gate authorization.
async function deleteWorkspaceCascade(db, { workspaceId }) {
  const files = await db.transaction(async (tx) => purgeWorkspaces(tx, [workspaceId], await tablesPresent(tx)))();
  await removeFiles(db, files);
}

// #36: cascade-delete an organization - all its workspaces + tenant resources,
// then the org itself (cascades organization_members). Member USERS are NOT
// deleted (they may belong to other orgs); they simply lose this membership.
async function deleteOrgCascade(db, { orgId }) {
  const files = await db.transaction(async (tx) => {
    const have = await tablesPresent(tx);
    const wsIds = (await tx.prepare('SELECT id FROM workspaces WHERE organization_id = ?').all(orgId)).map(r => r.id);
    const collected = await purgeWorkspaces(tx, wsIds, have);
    if (have.has('activity_log')) await tx.prepare('UPDATE activity_log SET organization_id = NULL WHERE organization_id = ?').run(orgId);
    await tx.prepare('DELETE FROM organizations WHERE id = ?').run(orgId); // cascades organization_members
    return collected;
  })();
  await removeFiles(db, files);
}

async function listOwnedOrgsWithSharing(db, userId) {
  let orgs = [];
  try { orgs = await db.prepare('SELECT id FROM organizations WHERE owner_user_id = ?').all(userId); }
  catch { return []; } // no organizations table (legacy) -> nothing owned
  return Promise.all(orgs.map(async (o) => {
    const otherOrgMembers = (await db.prepare(
      'SELECT COUNT(*) AS c FROM organization_members WHERE organization_id = ? AND user_id != ?'
    ).get(o.id, userId)).c;
    const otherWsMembers = (await db.prepare(`
      SELECT COUNT(*) AS c FROM workspace_members wm
      JOIN workspaces w ON w.id = wm.workspace_id
      WHERE w.organization_id = ? AND wm.user_id != ?
    `).get(o.id, userId)).c;
    return { id: o.id, shared: (otherOrgMembers + otherWsMembers) > 0 };
  }));
}

// Throws OrgHasOtherMembersError if the user owns a shared org. Otherwise
// deletes the user and resolves every reference in one transaction.
//
// protectLastPlatformAdmin (opt-in; routes/auth.js DELETE /users/:id passes it): the
// transaction first takes the platform-admin lock and throws LastPlatformAdminError
// if the target is the last active platform admin (lib/platform-admin-guard.js). Off
// by default so test cleanup (helpers/disposable.js cleanupUser) can still remove a
// lone test admin.
async function deleteUserCascade(db, { targetId, actingAdminId, protectLastPlatformAdmin = false }) {
  const owned = await listOwnedOrgsWithSharing(db, targetId);
  const shared = owned.filter(o => o.shared);
  if (shared.length > 0) {
    throw new OrgHasOtherMembersError(
      'User owns an organization with other members - reassign ownership before deleting',
      shared.length
    );
  }
  const soloOrgIds = owned.map(o => o.id);

  const run = db.transaction(async (tx) => {
    if (protectLastPlatformAdmin) {
      // MUST precede every other statement in this transaction (including the
      // tablesPresent read below) - see lib/platform-admin-guard.js.
      await lockPlatformAdmins(tx);
      const target = await tx.prepare('SELECT role, deactivated_at FROM users WHERE id = ? FOR UPDATE').get(targetId);
      await assertNotLastActivePlatformAdmin(tx, target);
    }
    const have = await tablesPresent(tx);
    let files = {};

    // 1) Hard-delete the orgs the user solely owns (and everything inside).
    if (soloOrgIds.length) {
      const wsIds = (await tx.prepare(
        `SELECT id FROM workspaces WHERE organization_id IN (${inClause(soloOrgIds.length)})`
      ).all(...soloOrgIds)).map(r => r.id);
      files = await purgeWorkspaces(tx, wsIds, have);

      const oph = inClause(soloOrgIds.length);
      if (have.has('activity_log')) await tx.prepare(`UPDATE activity_log SET organization_id = NULL WHERE organization_id IN (${oph})`).run(...soloOrgIds);
      await tx.prepare(`DELETE FROM organizations WHERE id IN (${oph})`).run(...soloOrgIds); // cascades organization_members
    }

    // 2) Unlink the user's footprint in orgs they DON'T own (rows still present).
    // 2a) nullable creator/inviter columns -> SET NULL.
    for (const [t, c] of NULLABLE_USER_REFS) if (have.has(t)) await tx.prepare(`UPDATE ${t} SET ${c} = NULL WHERE ${c} = ?`).run(targetId);

    // 2b) NOT NULL legacy creator columns -> reassign to the resource's org owner
    //     (fallback acting admin), preserving the resource under a valid owner.
    for (const t of REASSIGN_USER_TABLES) {
      if (!have.has(t)) continue;
      await tx.prepare(`
        UPDATE ${t} SET user_id = COALESCE(
          (SELECT o.owner_user_id FROM workspaces w JOIN organizations o ON o.id = w.organization_id WHERE w.id = ${t}.workspace_id),
          ?
        ) WHERE user_id = ?
      `).run(actingAdminId, targetId);
    }

    // 2c) Legacy teams + NOT NULL invite rows the user owns / sent.
    if (have.has('teams')) await tx.prepare('DELETE FROM teams WHERE owner_id = ?').run(targetId); // cascades team_members/invites
    if (have.has('team_invites')) await tx.prepare('DELETE FROM team_invites WHERE invited_by = ?').run(targetId);
    if (have.has('workspace_invites')) await tx.prepare('DELETE FROM workspace_invites WHERE invited_by = ?').run(targetId);
    for (const t of ['otp_codes', 'session_refusals']) if (have.has(t)) await tx.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(targetId); // no foreign key

    // 3) Finally the user. Their own memberships (organization_members,
    //    workspace_members, team_members, content_folders) CASCADE on this delete.
    await tx.prepare('DELETE FROM users WHERE id = ?').run(targetId);
    return files;
  });

  await removeFiles(db, await run());
}

module.exports = {
  deleteUserCascade, OrgHasOtherMembersError, listOwnedOrgsWithSharing,
  deleteWorkspaceCascade, deleteOrgCascade, deleteDevice,
};

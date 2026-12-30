// Public API token management (Phase 1). DASHBOARD-ONLY: this router is mounted
// JWT-only in server.js, so an API token can never manage tokens (no privilege
// self-escalation). A user manages their own tokens, bound to their active workspace.
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { db } = require('../db/database');
const { generateToken, hashToken, displayPrefix } = require('../middleware/apiToken');
const { accessContext } = require('../lib/tenancy');
const { can } = require('../lib/workspace-permissions'); // Ref 7: granular permissions
const { isZonedPlaylist } = require('../lib/agency-targets'); // #73: full-screen-only guardrail
const { isPlatformRole } = require('../middleware/auth');       // #146: billing:read mint gate
const { asyncHandler } = require('../lib/async-handler');
const { withLifetime, lifetimeExpiresAt } = require('../lib/token-lifetime'); // Ref 34
const { auditOrWarn, auditInTx, getClientIp } = require('../services/activity');

// Audit form of a playlist allowlist: sorted, without duplicates, so equal sets print
// the same and one change's "after" is exactly the next change's "before".
const targetList = (ids) => `[${[...new Set(ids.map(String))].sort().join(', ')}]`;

// Ref 34: the active workspace's org cap (NULL = uncapped). apiTokenAuth reads the
// same column at auth time, so the expires_at shown here is exactly what it enforces.
async function orgLifetimeCap(workspace) {
  const org = await db.prepare('SELECT max_token_lifetime_days FROM organizations WHERE id = ?').get(workspace.organization_id);
  return org ? org.max_token_lifetime_days : null;
}

// #73: 'agency' is OFF the read/write/full ladder (not in apiToken.js SCOPE_RANK), so a
// tokenScopeGate-mounted router rejects it; it reaches only the AGENCY_ROUTER via agencyGate.
// #146: 'billing:read' is likewise off-ladder — reaches only /api/billing via requireBillingRead.
// Exported so Ref 9's Entra Service Principal admin endpoints (routes/admin.js) validate
// against this SAME array rather than a second, driftable copy of the vocabulary.
const SCOPES = ['read', 'write', 'full', 'agency', 'billing:read'];

// List the caller's tokens in the active workspace. Never returns the secret/hash.
// Ref 34: each row also carries expires_at (created_at + the org's
// max_token_lifetime_days, or null if uncapped) and expired (age has reached it).
router.get('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.status(403).json({ error: 'No active workspace' });
  const cap = await orgLifetimeCap(req.workspace);
  const rows = (await db.prepare(`
    SELECT id, prefix, name, scope, auto_publish, workspace_id, created_at, last_used_at, revoked_at
    FROM api_tokens WHERE user_id = ? AND workspace_id = ? ORDER BY created_at DESC
  `).all(req.user.id, req.workspaceId)).map((r) => withLifetime(r, cap));
  // #73: attach designated playlists for agency tokens so the admin sees the binding persist.
  const targetsStmt = db.prepare('SELECT p.id, p.name FROM api_token_targets t JOIN playlists p ON p.id = t.playlist_id WHERE t.token_id = ? ORDER BY p.name');
  for (const r of rows) {
    if (r.scope === 'agency') r.targets = await targetsStmt.all(r.id);
  }
  res.json(rows);
}));

// Create a token bound to the active workspace. The full secret is returned ONCE.
router.post('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId || !req.workspace) return res.status(403).json({ error: 'No active workspace' });
  const ctx = await accessContext(req.user.id, req.user.role, req.workspace);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });
  if (!can(ctx, 'api_tokens.manage')) {
    return res.status(403).json({ error: 'Read-only access' });
  }
  const name = (req.body.name || '').trim();
  const scope = req.body.scope || 'read';
  if (!name) return res.status(400).json({ error: 'name is required' });
  if (name.length > 100) return res.status(400).json({ error: 'name too long' });
  if (!SCOPES.includes(scope)) return res.status(400).json({ error: "scope must be 'read', 'write', 'full', 'agency' or 'billing:read'" });
  // #146 BILLING: a billing:read token grants GLOBAL billing-read, so minting it is
  // PLATFORM-ADMIN ONLY — stricter than read/write/full/agency, which any workspace member
  // may mint. The privilege is concentrated at ISSUANCE; the token then carries only the
  // narrow read. NOTE: there is no finer "owner" tier than platform_admin here — #14
  // collapsed legacy superadmin → platform_admin, so PLATFORM_ROLES is the top level.
  if (scope === 'billing:read' && !isPlatformRole(req.user.role)) {
    return res.status(403).json({ error: 'only a platform admin can mint a billing:read token' });
  }
  // The token runs with platform powers stripped (role forced to 'user'), so it must
  // bind to a workspace the owner reaches via membership/org - not platform act-as -
  // else apiTokenAuth+resolveTenancy would land it in no workspace at use time.
  if (!await accessContext(req.user.id, 'user', req.workspace)) {
    return res.status(400).json({ error: 'You must be a member of this workspace to create a token here' });
  }
  // #73: an agency token is bound to a NON-EMPTY allowlist of playlists in THIS workspace.
  // Validate up front so a bad target never leaves an orphan token behind.
  let targetIds = [];
  // auto_publish is meaningful ONLY for agency scope and is the admin's explicit opt-OUT of
  // approval. Anything but agency-scope + literal true -> 0 (draft, the fail-safe default).
  const autoPublish = (scope === 'agency' && req.body.auto_publish === true) ? 1 : 0;
  if (scope === 'agency') {
    targetIds = Array.isArray(req.body.target_playlist_ids) ? req.body.target_playlist_ids : [];
    if (!targetIds.length) return res.status(400).json({ error: 'an agency token requires target_playlist_ids' });
    const inWs = db.prepare('SELECT id FROM playlists WHERE id = ? AND workspace_id = ?');
    for (const pid of targetIds) {
      if (!await inWs.get(pid, req.workspaceId)) return res.status(400).json({ error: `playlist ${pid} is not in this workspace` });
      // #73: agencies get FULL-SCREEN playlists only - a zoned playlist can't take full-screen uploads.
      if (await isZonedPlaylist(db, pid)) return res.status(400).json({ error: 'A selected playlist is assigned to a zone on a screen — agency uploads play full-screen, so it can\'t be shared with an agency. Use a full-screen playlist.' });
    }
  }
  const secret = generateToken();
  const id = crypto.randomUUID();
  // Credential issuance (Phase 1C): the token, its targets and its audit row commit
  // together. If the audit write fails the token is never created and the secret never
  // leaves the server (503 AUDIT_UNAVAILABLE). The row never holds the secret, its hash
  // or its display prefix.
  let details = `token: ${id}, name: ${name}, scope: ${scope}, workspace: ${req.workspaceId}`;
  if (scope === 'agency') details += `, targets: ${targetList(targetIds)}, auto_publish: ${!!autoPublish}`;
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements must be
  // prepared from it, not the outer db, to actually participate in the transaction.
  await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    await tx.prepare(`
      INSERT INTO api_tokens (id, token_hash, prefix, name, user_id, workspace_id, scope, auto_publish, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, UNIX_TIMESTAMP())
    `).run(id, hashToken(secret), displayPrefix(secret), name, req.user.id, req.workspaceId, scope, autoPublish);
    if (scope === 'agency') {
      const ins = tx.prepare('INSERT INTO api_token_targets (token_id, playlist_id) VALUES (?, ?)');
      for (const pid of targetIds) await ins.run(id, pid);
    }
    await auditInTx(tx, {
      userId: req.user.id, action: 'api_token_created', details,
      ipAddress: getClientIp(req), workspaceId: req.workspaceId, organizationId: req.workspace.organization_id, actingAs: req.actingAs,
    });
  })());
  // `token` is returned only here, never again. Ref 34: expires_at is informational -
  // it's recomputed from the CURRENT org cap on every request, so it moves if the cap does.
  const createdAt = (await db.prepare('SELECT created_at FROM api_tokens WHERE id = ?').get(id)).created_at;
  const expiresAt = lifetimeExpiresAt(createdAt, await orgLifetimeCap(req.workspace));
  res.status(201).json({ id, token: secret, prefix: displayPrefix(secret), name, scope, workspace_id: req.workspaceId, target_playlist_ids: targetIds, auto_publish: !!autoPublish, expires_at: expiresAt });
}));

// Revoke one of the caller's own tokens (soft delete - takes effect on the next request).
// The audit row is written only by the request whose UPDATE actually revoked it (affected
// rows, not the earlier read), so concurrent or repeated revokes record it exactly once.
router.delete('/:id', asyncHandler(async (req, res) => {
  const row = await db.prepare(`
    SELECT t.id, t.name, t.scope, t.workspace_id, w.organization_id
    FROM api_tokens t LEFT JOIN workspaces w ON w.id = t.workspace_id
    WHERE t.id = ? AND t.user_id = ?
  `).get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Token not found' });
  const { changes } = await db.prepare('UPDATE api_tokens SET revoked_at = UNIX_TIMESTAMP() WHERE id = ? AND revoked_at IS NULL').run(row.id);
  if (changes > 0) {
    await auditOrWarn({
      userId: req.user.id, action: 'api_token_revoked', details: `token: ${row.id}, name: ${row.name}, scope: ${row.scope}`,
      target: row.id, ipAddress: getClientIp(req), workspaceId: row.workspace_id, organizationId: row.organization_id, actingAs: req.actingAs,
    });
  }
  res.json({ success: true });
}));

// #73: re-designate an agency token's playlist allowlist (atomic replace). JWT-only (this
// whole router is JWT-only), so an agency token can never widen its OWN targets.
router.put('/:id/targets', asyncHandler(async (req, res) => {
  const tok = await db.prepare('SELECT id, scope, workspace_id FROM api_tokens WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!tok) return res.status(404).json({ error: 'Token not found' });
  // Ref 7: changing what a token reaches needs the same right as creating one, now.
  const tokWs = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(tok.workspace_id);
  if (!can(tokWs && await accessContext(req.user.id, req.user.role, tokWs), 'api_tokens.manage')) {
    return res.status(403).json({ error: 'Read-only access' });
  }
  if (tok.scope !== 'agency') return res.status(400).json({ error: 'only agency tokens have targets' });
  const ids = Array.isArray(req.body.target_playlist_ids) ? req.body.target_playlist_ids : [];
  if (!ids.length) return res.status(400).json({ error: 'target_playlist_ids must be a non-empty array' });
  const inWs = db.prepare('SELECT id FROM playlists WHERE id = ? AND workspace_id = ?');
  for (const pid of ids) {
    if (!await inWs.get(pid, tok.workspace_id)) return res.status(400).json({ error: `playlist ${pid} is not in this token's workspace` });
    // #73: full-screen-only - a zoned playlist can't be (re-)designated to an agency.
    if (await isZonedPlaylist(db, pid)) return res.status(400).json({ error: 'A selected playlist is assigned to a zone on a screen — agency uploads play full-screen, so it can\'t be shared with an agency. Use a full-screen playlist.' });
  }
  const ws = await db.prepare('SELECT organization_id FROM workspaces WHERE id = ?').get(tok.workspace_id);
  const audit = (before, after) => ({
    userId: req.user.id, action: 'api_token_targets_changed', details: `token: ${tok.id}, targets: ${before} -> ${after}`,
    ipAddress: getClientIp(req), workspaceId: tok.workspace_id, organizationId: ws?.organization_id || null, actingAs: req.actingAs,
  });
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements must be
  // prepared from it, not the outer db, to actually participate in the transaction.
  // "before" is read with the token row locked, so concurrent re-designations queue here
  // and each one's audited "before" is the previous one's "after".
  // Phase 1C: a change that adds any playlist is a grant - its audit row is written in
  // this transaction (no row, no change: 503 AUDIT_UNAVAILABLE). A pure narrowing keeps
  // the awaited post-commit row (the change always applies).
  const { before, after, granted } = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    await tx.prepare('SELECT id FROM api_tokens WHERE id = ? FOR UPDATE').get(tok.id);
    const prev = (await tx.prepare('SELECT playlist_id FROM api_token_targets WHERE token_id = ? FOR UPDATE').all(tok.id))
      .map((r) => String(r.playlist_id));
    const ins = tx.prepare('INSERT IGNORE INTO api_token_targets (token_id, playlist_id) VALUES (?, ?)');
    await tx.prepare('DELETE FROM api_token_targets WHERE token_id = ?').run(tok.id);
    for (const pid of ids) await ins.run(tok.id, pid);
    const b = targetList(prev);
    const a = targetList(ids);
    const added = ids.some((pid) => !prev.includes(String(pid)));
    if (added) await auditInTx(tx, audit(b, a));
    return { before: b, after: a, granted: added };
  })());
  if (!granted && before !== after) {
    await auditOrWarn({ ...audit(before, after), target: tok.id });
  }
  res.json({ id: tok.id, target_playlist_ids: ids });
}));

module.exports = router;
module.exports.SCOPES = SCOPES;

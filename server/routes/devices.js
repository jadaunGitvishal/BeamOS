const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const { PLATFORM_ROLES, ELEVATED_ROLES, isPlatformStaff } = require('../middleware/auth');
// Phase 2.2a: workspace-aware access. accessContext returns { workspaceRole, actingAs }
// or null based on the caller's reach into a specific workspace.
const { accessContext } = require('../lib/tenancy');
const { can } = require('../lib/workspace-permissions'); // Ref 7: granular permissions
const { checkFields, text, oneOf, orEmpty } = require('../lib/check-input');
const { stripDeviceSecrets } = require('../lib/device-sanitize');
const { layoutZones, orphanCountsByDevice } = require('../lib/zone-validate');
const { asyncHandler } = require('../lib/async-handler');
const { pick, open } = require('../lib/pii-read');
const { ALLOWED_COMMANDS, LOCKDOWN_COMMANDS } = require('../lib/device-commands');
const { canAdminWorkspace } = require('../lib/permissions'); // Ref 47
const { requireScope } = require('../middleware/apiToken');
const commandQueue = require('../lib/command-queue');
const { FIT_MODES } = require('../lib/fit-mode');
const config = require('../config');
const { auditOrWarn, getClientIp } = require('../services/activity');
const { signScreenshotUrl } = require('../lib/screenshot-url');
const { assignDevice } = require('../lib/schedule-overrides'); // saved under a running schedule

// Signed <img> URL for the device's screenshot route (lib/screenshot-url.js), standing
// for the caller's session (set by requireAuth). Session callers only: an API token or
// service principal reads screenshots with its Authorization header. null when signing
// is disabled (no usable secret) or there is no session (e.g. a recovery token).
function screenshotUrlFor(req, deviceId) {
  if (req.viaToken || !req.user || !req.sessionId) return null;
  return signScreenshotUrl(deviceId, {
    userId: req.user.id,
    sessionId: req.sessionId,
    authMethod: req.authMethod,
    sessionExp: req.sessionExp,
    sessionIssuedAt: req.sessionIssuedAt,
  });
}

// List devices in the caller's current workspace.
// Phase 2.2a: filter by workspace_id instead of user_id. The caller's current
// workspace is resolved by resolveTenancy middleware from JWT or query/header
// override. Platform_admin and org_owner/admin see whichever workspace they
// are currently switched into (cross-workspace visibility comes from
// switch-workspace, not from a special list filter).
router.get('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.json([]);
  const limit = Math.min(parseInt(req.query.limit) || 100, 500);
  const offset = parseInt(req.query.offset) || 0;
  const devices = open(await db.prepare(`
    SELECT d.*,
      t.battery_level, t.battery_charging, t.storage_free_mb, t.storage_total_mb, t.content_cache_mb,
      t.ram_free_mb, t.ram_total_mb, t.wifi_ssid, t.wifi_rssi, t.uptime_seconds,
      t.cpu_usage, t.battery_temperature_c, t.latitude, t.longitude,
      s.filepath as screenshot_path, s.captured_at as screenshot_at,
      ${pick('users', 'u', [['email', 'owner_email'], ['name', 'owner_name']])}
    FROM devices d
    LEFT JOIN users u ON d.user_id = u.id
    LEFT JOIN (
      SELECT dt.* FROM device_telemetry dt
      INNER JOIN (SELECT device_id, MAX(reported_at) as max_at FROM device_telemetry GROUP BY device_id) latest
      ON dt.device_id = latest.device_id AND dt.reported_at = latest.max_at
    ) t ON d.id = t.device_id
    LEFT JOIN (
      SELECT sc.* FROM screenshots sc
      INNER JOIN (SELECT device_id, MAX(captured_at) as max_at FROM screenshots GROUP BY device_id) latest
      ON sc.device_id = latest.device_id AND sc.captured_at = latest.max_at
    ) s ON d.id = s.device_id
    WHERE d.workspace_id = ?
    ORDER BY d.sort_order ASC, d.created_at ASC
    LIMIT ? OFFSET ?
  `).all(req.workspaceId, limit, offset));
  // #zone-orphan: lightweight per-device count of playlist items whose zone_id isn't in
  // the device's active layout, so the dashboard can flag screens that need attention.
  const orphanCounts = await orphanCountsByDevice(devices.map(d => d.id));
  res.json(devices.map(d => ({ ...stripDeviceSecrets(d), orphan_count: orphanCounts[d.id] || 0, screenshot_url: screenshotUrlFor(req, d.id) })));
}));

// #106: reorder display tiles (cosmetic, within-section). Writes devices.sort_order
// = position in the given id array. Workspace-scoped: the UPDATE matches WHERE
// workspace_id = the caller's current workspace, so a forged id from another
// workspace is silently a no-op (can't reorder or probe devices you can't see).
// Write-gated: workspace_viewer (non-acting) is read-only. Ordering affects ONLY the
// dashboard listing — nothing the device/player reads (grouping/pairing/playback
// are independent). Mirrors the playlist items reorder.
router.post('/reorder', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.status(403).json({ error: 'No workspace' });
  if (!can(req, 'devices.edit')) {
    return res.status(403).json({ error: 'Read-only access' });
  }
  const { order } = req.body;
  if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be an array of device IDs' });
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements
  // must be prepared from it, not the outer db, to actually participate in the transaction.
  const tx = db.transaction(async (t) => {
    const stmt = t.prepare("UPDATE devices SET sort_order = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ? AND workspace_id = ?");
    for (const [index, id] of order.entries()) await stmt.run(index, id, req.workspaceId);
  });
  await tx();
  res.json({ success: true });
}));

// List unclaimed provisioning devices (admin only).
// #13: read-only, so platform_operator may view the pool too (cross-org staff
// troubleshooting). Claiming a device is a separate workspace-scoped mutation.
router.get('/unassigned', asyncHandler(async (req, res) => {
  if (!ELEVATED_ROLES.includes(req.user.role) && !isPlatformStaff(req.user.role)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  const devices = await db.prepare(`
    SELECT id, pairing_code, status, ip_address, android_version, app_version,
      screen_width, screen_height, render_width, render_height, created_at, last_heartbeat
    FROM devices WHERE user_id IS NULL
    ORDER BY created_at DESC
  `).all();
  res.json(devices);
}));

// Get single device with telemetry history
router.get('/:id', asyncHandler(async (req, res) => {
  const device = open(await db.prepare(`SELECT d.*, ${pick('users', 'u', [['email', 'owner_email'], ['name', 'owner_name']])} FROM devices d LEFT JOIN users u ON d.user_id = u.id WHERE d.id = ?`).get(req.params.id));
  if (!device) return res.status(404).json({ error: 'Device not found' });
  // Phase 2.2a: workspace-aware read check. accessContext returns null when
  // the caller has no path (direct member, org-level acting-as, or platform_admin)
  // to the device's workspace.
  if (!device.workspace_id) return res.status(403).json({ error: 'Device not assigned to a workspace' });
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(device.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });
  if (ctx.workspaceRole) device._workspaceRole = ctx.workspaceRole; // Pass to frontend
  if (ctx.actingAs) device._actingAs = true;

  const telemetry = await db.prepare(
    'SELECT * FROM device_telemetry WHERE device_id = ? ORDER BY reported_at DESC LIMIT 20'
  ).all(req.params.id);

  const screenshot = await db.prepare(
    'SELECT * FROM screenshots WHERE device_id = ? ORDER BY captured_at DESC LIMIT 1'
  ).get(req.params.id);

  // Get playlist items and status if device has an assigned playlist
  let assignments = [];
  let playlist_status = null;
  let playlist_has_published = false;
  if (device.playlist_id) {
    assignments = await db.prepare(`
      SELECT pi.id, pi.content_id, pi.widget_id, pi.zone_id, pi.sort_order, pi.duration_sec, pi.muted,
             pi.created_at, pi.updated_at,
             COALESCE(c.filename, w.name) as filename, c.mime_type, c.filepath, c.thumbnail_path,
             c.duration_sec as content_duration, c.remote_url,
             w.name as widget_name, w.widget_type, w.config as widget_config
      FROM playlist_items pi
      LEFT JOIN content c ON pi.content_id = c.id
      LEFT JOIN widgets w ON pi.widget_id = w.id
      WHERE pi.playlist_id = ?
      ORDER BY pi.sort_order ASC
    `).all(device.playlist_id);
    const pl = await db.prepare('SELECT status, published_snapshot FROM playlists WHERE id = ?').get(device.playlist_id);
    if (pl) {
      playlist_status = pl.status;
      playlist_has_published = pl.published_snapshot !== null;
    }
  }

  // #zone-orphan: flag any item whose zone_id isn't a zone in the device's ACTIVE layout
  // (same rule as lib/zone-validate). The dashboard shows a per-item "reassign" warning;
  // active_layout_zones ships the zone list here too so the inline reassign dropdown needs
  // no separate /api/layouts round-trip. Informational only — playback uses the fallback.
  const active_layout_zones = await layoutZones(device.layout_id);
  const activeZoneIdSet = new Set(active_layout_zones.map(z => z.id));
  for (const a of assignments) a.orphan = !!a.zone_id && !activeZoneIdSet.has(a.zone_id);

  // Uptime timeline: get status change events for last 24 hours
  const dayAgo = Math.floor(Date.now() / 1000) - 86400;
  let statusLog = [];
  try {
    statusLog = await db.prepare(
      'SELECT status, timestamp FROM device_status_log WHERE device_id = ? AND timestamp > ? ORDER BY timestamp ASC'
    ).all(req.params.id, dayAgo);
  } catch (_) {}

  // Also get telemetry timestamps as heartbeat proof (fills gaps between status events)
  const uptimeData = (await db.prepare(
    'SELECT reported_at FROM device_telemetry WHERE device_id = ? AND reported_at > ? ORDER BY reported_at ASC'
  ).all(req.params.id, dayAgo)).map(r => r.reported_at);

  res.json({ ...stripDeviceSecrets(device), telemetry, screenshot, screenshot_url: screenshotUrlFor(req, device.id), assignments, active_layout_zones, playlist_status, playlist_has_published, uptimeData, statusLog });
}));

// Helper: check device write access via the workspace the device belongs to.
// Phase 2.2a: replaces user_id + team_members check. Allows: platform_admin,
// org_owner/admin of the device's org (acting-as), workspace_admin/editor of
// the device's workspace. Denies workspace_viewer and non-members.
async function checkDeviceOwnership(req, res, permission) {
  const device = await db.prepare('SELECT * FROM devices WHERE id = ?').get(req.params.id);
  if (!device) { res.status(404).json({ error: 'Device not found' }); return null; }
  if (!device.workspace_id) { res.status(403).json({ error: 'Device not assigned to a workspace' }); return null; }
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(device.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) { res.status(403).json({ error: 'Access denied' }); return null; }
  // Ref 7: `permission` names the action (lib/workspace-permissions.js).
  if (!can(ctx, permission)) {
    res.status(403).json({ error: 'Read-only access' }); return null;
  }
  return device;
}

// #104: device-manager preview payload. Returns the device's CURRENT payload exactly
// as the device renders it — its OWN layout/orientation/wall from the device row and
// its published items — built by the same buildPlaylistPayload the device socket uses.
// Device-bound layout (the correct side of the layout seam); derivePreviewLayout is
// playlist-only and never touches this path. wall_config is forced null in v1: a wall
// FOLLOWER would otherwise freeze waiting for leader wall:sync that a socket-free
// preview can't deliver, so wall members preview full-frame. Device-READ gated
// (mirrors GET /:id — viewers allowed); NOT requirePlaylistRead, NOT the write gate.
router.get('/:id/preview-payload', asyncHandler(async (req, res) => {
  const device = await db.prepare('SELECT id, workspace_id FROM devices WHERE id = ?').get(req.params.id);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  if (!device.workspace_id) return res.status(403).json({ error: 'Device not assigned to a workspace' });
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(device.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });
  const { buildPlaylistPayload } = require('../ws/deviceSocket');
  const payload = await buildPlaylistPayload(req.params.id);
  payload.wall_config = null; // v1: wall members preview full-frame (no socket-free follower freeze)
  res.json(payload);
}));

// Send a display its current payload. True if it was online; never throws.
async function pushPayload(req, deviceId, label) {
  try {
    const io = req.app.get('io');
    if (!io) return false;
    const { buildPlaylistPayload } = require('../ws/deviceSocket');
    const r = await commandQueue.queueOrEmitPlaylistUpdate(io.of('/device'), deviceId, buildPlaylistPayload);
    return !!r.delivered;
  } catch (e) {
    console.warn(`[${label}] playlist push to ${deviceId} failed: ${e.message}`);
    return false;
  }
}

const DEVICE_RULES = {
  name: text(), notes: orEmpty(text(16000)), timezone: orEmpty(text(100)),
  orientation: oneOf(['landscape', 'portrait', 'landscape-flipped', 'portrait-flipped']),
  fit_mode: oneOf(FIT_MODES),
};
const DEVICE_FIELDS = [...Object.keys(DEVICE_RULES), 'default_content_id', 'layout_id'];

// Update device
router.put('/:id', asyncHandler(async (req, res) => {
  const { name, notes, timezone, orientation, fit_mode, default_content_id, layout_id } = req.body;
  // Ref 7: what a screen plays (layout, default content) needs devices.assign, the
  // screen's own details devices.edit; a body with both needs both.
  const assigns = default_content_id !== undefined || layout_id !== undefined;
  const edits = [name, notes, timezone, orientation, fit_mode].some((v) => v !== undefined);
  const device = await checkDeviceOwnership(req, res, assigns && !edits ? 'devices.assign' : 'devices.edit');
  if (!device) return;
  if (assigns && edits && !await checkDeviceOwnership(req, res, 'devices.assign')) return;

  // A field that this route doesn't set is refused, not ignored with a 200.
  const unknown = Object.keys(req.body).filter((f) => !DEVICE_FIELDS.includes(f));
  if (unknown.length) return res.status(400).json({ error: `These fields cannot be changed here: ${unknown.join(', ')}` });
  const problem = checkFields(req.body, DEVICE_RULES, device);
  if (problem) return res.status(400).json({ error: problem });
  // The default content is the display's own workspace's, or shared with every workspace.
  if (default_content_id && default_content_id !== device.default_content_id) {
    const content = await db.prepare('SELECT id FROM content WHERE id = ? AND (workspace_id = ? OR workspace_id IS NULL)').get(default_content_id, device.workspace_id);
    if (!content) return res.status(400).json({ error: 'default_content_id not found in this workspace' });
  }

  // Whitelist allowed fields to prevent SQL injection via field names
  const ALLOWED_FIELDS = ['name', 'notes', 'timezone', 'orientation', 'fit_mode', 'default_content_id'];
  const updates = [];
  const values = [];
  Object.entries({ name, notes, timezone, orientation, fit_mode, default_content_id }).forEach(([key, val]) => {
    if (val !== undefined && ALLOWED_FIELDS.includes(key)) {
      updates.push(`${key} = ?`);
      values.push(val);
    }
  });
  // #public-api: allow setting the device's layout here too (symmetry with
  // PUT /api/layouts/device/:id). Validate it's a template or in the device's
  // workspace; null clears it (fullscreen).
  if (layout_id !== undefined) {
    if (layout_id !== null) {
      const layout = await db.prepare('SELECT id FROM layouts WHERE id = ? AND (is_template = 1 OR workspace_id = ?)').get(layout_id, device.workspace_id);
      if (!layout) return res.status(400).json({ error: 'layout_id not found in this workspace' });
    }
  }
  if (updates.length > 0) {
    values.push(req.params.id);
    await db.prepare(`UPDATE devices SET ${updates.join(', ')}, updated_at = UNIX_TIMESTAMP() WHERE id = ?`).run(...values);
  }
  // Under a running schedule this becomes the layout to return to (lib/schedule-overrides.js).
  if (layout_id !== undefined) await assignDevice(req.params.id, { layout_id: layout_id || null });
  // Applied live: an online display gets the payload now, an offline one when it registers.
  if (fit_mode !== undefined && fit_mode !== device.fit_mode) await pushPayload(req, device.id, 'fit-mode');

  const updated = await db.prepare('SELECT * FROM devices WHERE id = ?').get(req.params.id);
  res.json(stripDeviceSecrets(updated));
}));

// #146 Item D: operator BLOCK / UNBLOCK toggle. Writes devices.blocked; the device
// socket re-reads `blocked` on every register, so the block takes effect on the
// device's NEXT register with NO server restart (and, via the #146 identity chain, is
// enforced even if that reconnect arrives without a device_id). Write-gated + workspace-
// scoped by checkDeviceOwnership. OUTAGE PROCEDURE (dashboard down): set it by hand via
// direct SQLite — `UPDATE devices SET blocked = 1 WHERE id = '<device_id>';` (0 to
// unblock) — same column, same next-register effect.
router.post('/:id/block', asyncHandler(async (req, res) => {
  const device = await checkDeviceOwnership(req, res, 'devices.control');
  if (!device) return;
  await db.prepare("UPDATE devices SET blocked = 1, updated_at = UNIX_TIMESTAMP() WHERE id = ?").run(req.params.id);
  console.warn(`[blocked] device ${req.params.id} blocked via dashboard (user ${req.user.id})`);
  res.json({ success: true, id: req.params.id, blocked: true });
}));
router.post('/:id/unblock', asyncHandler(async (req, res) => {
  const device = await checkDeviceOwnership(req, res, 'devices.control');
  if (!device) return;
  await db.prepare("UPDATE devices SET blocked = 0, updated_at = UNIX_TIMESTAMP() WHERE id = ?").run(req.params.id);
  console.log(`[blocked] device ${req.params.id} unblocked via dashboard (user ${req.user.id})`);
  res.json({ success: true, id: req.params.id, blocked: false });
}));

// Ref 50: send a single device:command (screen_off / screen_on / reboot / ...) to ONE
// device over REST, so the dashboard doesn't need a Socket.IO client. Same write gate as
// block/unblock (checkDeviceOwnership: viewers and cross-workspace users get 403) and the
// same 'full' token scope as the group command route. Online device -> emitted now;
// offline -> held in the short-lived command queue and flushed on its next register,
// mirroring the dashboard:device-command socket handler. The queue is built for brief
// flaps (config.commandQueueTtlMs, 30s default), not long outages, so the response
// carries queue_ttl_seconds and the dashboard tells the operator it may expire.
router.post('/:id/command', requireScope('full'), asyncHandler(async (req, res) => {
  const device = await checkDeviceOwnership(req, res, 'devices.control');
  if (!device) return;
  const { type, payload } = req.body || {};
  if (!type) return res.status(400).json({ error: 'command type required' });
  if (!ALLOWED_COMMANDS.includes(type)) return res.status(400).json({ error: 'invalid command type' });
  // Ref 47: kiosk lockdown is stricter than the write gate above - workspace admin or
  // above on the DEVICE's own workspace (platform_operator excluded, see canAdminWorkspace).
  if (LOCKDOWN_COMMANDS.includes(type)) {
    const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(device.workspace_id);
    if (!(await canAdminWorkspace(db, req.user, ws, 'devices.lockdown'))) {
      return res.status(403).json({ error: 'Kiosk lockdown commands require workspace admin access' });
    }
  }

  // Phase 1B: the type and outcome only, never the payload. Awaited for kiosk lockdown,
  // fire-and-forget otherwise (auditOrWarn never rejects).
  const audit = async (delivered, queued) => {
    const audited = auditOrWarn({
      userId: req.user.id, action: 'device_command_sent', details: `type: ${type}, delivered: ${delivered}, queued: ${queued}`,
      target: device.id, deviceId: device.id, ipAddress: getClientIp(req), workspaceId: device.workspace_id,
    });
    if (LOCKDOWN_COMMANDS.includes(type)) await audited;
  };

  const deviceNs = req.app.get('io').of('/device');
  const room = deviceNs.adapter.rooms.get(device.id);
  if (room && room.size > 0) {
    deviceNs.to(device.id).emit('device:command', { type, payload: payload || {} });
    console.log(`Command '${type}' delivered to device ${device.id} (user ${req.user.id})`);
    await audit(true, false);
    return res.json({ success: true, id: device.id, type, delivered: true, queued: false });
  }
  const queued = commandQueue.queueCommand(device.id, type, payload || {});
  console.log(`Command '${type}' for offline device ${device.id} (queued=${queued}, user ${req.user.id})`);
  await audit(false, queued);
  res.json({ success: true, id: device.id, type, delivered: false, queued, queue_ttl_seconds: Math.round(config.commandQueueTtlMs / 1000) });
}));

// Ref 38: switch an Android screen between 'legacy' (today's rendering, the default) and
// 'auto' (the new 4K rendering). Workspace admins only: the device write gate plus
// canAdminWorkspace on the device's own workspace (custom roles: devices.render_mode),
// the same shape as kiosk lockdown. Stored on the device row and delivered in the
// playlist payload, so an offline screen picks it up on its next connect (no 30 s
// command queue). Audited (awaited) whenever the value changes.
const RENDER_MODES = ['legacy', 'auto'];
router.put('/:id/render-mode', requireScope('full'), asyncHandler(async (req, res) => {
  const device = await checkDeviceOwnership(req, res, 'devices.control');
  if (!device) return;
  const mode = (req.body || {}).render_mode;
  if (!RENDER_MODES.includes(mode)) return res.status(400).json({ error: "render_mode must be 'legacy' or 'auto'" });
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(device.workspace_id);
  if (!(await canAdminWorkspace(db, req.user, ws, 'devices.render_mode'))) {
    return res.status(403).json({ error: 'Changing the rendering mode requires workspace admin access' });
  }
  const was = device.render_mode === 'auto' ? 'auto' : 'legacy';
  if (was === mode) return res.json({ success: true, id: device.id, render_mode: mode, changed: false });

  await db.prepare('UPDATE devices SET render_mode = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?').run(mode, device.id);
  await auditOrWarn({
    userId: req.user.id, action: 'device_render_mode_changed', details: `render_mode: ${was} -> ${mode}`,
    target: device.id, deviceId: device.id, ipAddress: getClientIp(req), workspaceId: device.workspace_id,
  });
  // Online screen: push the payload now (it restarts its player screen once to apply the
  // mode). Offline: it gets the payload on its next register.
  const delivered = await pushPayload(req, device.id, 'render-mode');
  console.log(`[render-mode] device ${device.id}: ${was} -> ${mode} (user ${req.user.id})`);
  res.json({ success: true, id: device.id, render_mode: mode, changed: true, delivered });
}));

// Delete device
router.delete('/:id', asyncHandler(async (req, res) => {
  const device = await checkDeviceOwnership(req, res, 'devices.delete');
  if (!device) return;

  // Clean up related data (playlist is NOT deleted — may be shared with other devices)
  await db.prepare('DELETE FROM schedules WHERE device_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM screenshots WHERE device_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM device_telemetry WHERE device_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM video_wall_devices WHERE device_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM devices WHERE id = ?').run(req.params.id);

  // Notify dashboard in real-time. Phase 2.3: scope to the device's
  // (now-deleted but still-known) workspace room. `device.workspace_id`
  // came from checkDeviceOwnership() above.
  const io = req.app.get('io');
  if (io) {
    const { workspaceRoom, emitToWorkspace } = require('../lib/socket-rooms');
    emitToWorkspace(io.of('/dashboard'), workspaceRoom(device.workspace_id), 'dashboard:device-removed', { device_id: req.params.id });
  }

  res.json({ success: true });
}));

module.exports = router;

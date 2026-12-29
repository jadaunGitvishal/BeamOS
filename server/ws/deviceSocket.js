const { v4: uuidv4 } = require('uuid');
const { loggable } = require('../lib/pii-fields');
const path = require('path');
const fs = require('fs');
const { db, pruneTelemetry, pruneScreenshots } = require('../db/database');
const config = require('../config');
const heartbeat = require('../services/heartbeat');
const commandQueue = require('../lib/command-queue');
const reconnectThrottle = require('../lib/reconnect-throttle');
const contentAckLimiter = require('../lib/content-ack-limiter');
const statusLogWriter = require('../lib/status-log-writer');
const { protectSocket } = require('../lib/safe-socket');
const flapLimiter = require('../lib/flap-limiter');
const sessionSettle = require('../lib/session-settle');   // #148 patch2: eviction-storm debounce
const { resolveIdentity } = require('../lib/device-identity');
const logCoalescer = require('../lib/log-coalescer');
const loopLag = require('../services/loop-lag');
const { sanitizeCoords } = require('../lib/geo');
const deviceAudit = require('../lib/device-audit');
const { persistHardwareInfo } = require('../lib/device-hardware');
const { screenFit } = require('../lib/fit-mode');

// Debounce window for marking a device offline on socket disconnect. Brief
// flap (Wi-Fi blip, Engine.IO ping miss, server-side eviction-then-reconnect)
// shouldn't toggle the dashboard. If a fresh register lands within this
// window, the pending offline transition is cancelled. Per-device timer is
// stored here; cleared by the register handlers and by stale-disconnect
// guards. In-memory only - the heartbeat checker is the safety net for
// server-restart-during-grace-window edge cases (any 'online' rows whose
// last_heartbeat is older than heartbeatTimeout get marked offline by the
// next checker sweep within heartbeatInterval).
const pendingOfflines = new Map();
const OFFLINE_DEBOUNCE_MS = 5000;

// #146: socket ids we force-disconnected via evictPriorSocket because a NEWER socket
// took over the device. evictPriorSocket runs at register time BEFORE the new socket
// is put in the connection map (registerConnection is later in the same handler), so
// the evicted socket's disconnect handler would see the still-old map entry, pass the
// stale-disconnect guard, and ARM a fresh offline timer — re-marking the device that
// just reconnected offline (the self-reset race). Tagging the id here lets that
// disconnect handler bail out instead of arming a timer. Drained on consumption.
const evictedSockets = new Set();

// Proof-of-play write throttle. A player stuck in a tight loop (e.g. a playlist
// with 0-second item durations) fires device:play-event 'play_start' several
// times per second; unthrottled this once bloated play_logs to ~900k rows
// (~3 inserts/sec from a single web player). Cap proof-of-play inserts to at
// most one per device per PLAY_LOG_MIN_GAP_MS. Only applies to LIVE events (see
// PLAY_EVENT_LIVE_WINDOW_MS below) - a backfilled event replayed from a client's
// offline queue is never spammy (bounded by queue size) and must never be
// silently dropped, so it always bypasses this throttle. In-memory only.
const lastPlayLogAt = new Map();
const PLAY_LOG_MIN_GAP_MS = 2000;

// An event whose client-reported timestamp is within this window of "now" is
// treated as "live" (throttled + relayed to the dashboard progress bar). Anything
// older is a backfilled replay from an offline queue - see device:play-event.
const PLAY_EVENT_LIVE_WINDOW_MS = 15000;

// #142 dedup + #143 per-device rate budget + global loop-lag valve for content-acks
// all live in one control: lib/content-ack-limiter.js (required above as
// contentAckLimiter). Kept out of this file so there is a single limiter on the path.

// #143 fingerprint-reclaim deferral log throttle: deviceId -> last-logged ms, so a
// device retrying reclaim every ~2s logs at most once per reclaimRejectLogWindowMs.
const lastReclaimRejectLogAt = new Map();
const { getUserPlan, getUserDeviceCount } = require('../middleware/subscription');
// Phase 2.3: deviceRoom() resolves a device_id to its workspace room so
// dashboardNs.emit can be scoped instead of broadcast platform-wide.
const { deviceRoom, emitToWorkspace } = require('../lib/socket-rooms');

async function emitToDeviceWorkspace(dashboardNs, deviceId, event, payload) {
  emitToWorkspace(dashboardNs, await deviceRoom(deviceId), event, payload);
}

// In-memory store for latest screenshot per device (avoids disk writes during streaming)
let lastScreenshots = {};

// Ref 2 Stage 3: device tokens are stored as a one-way 'sha256:' hash, never the raw
// token (lib/device-token.js). generateDeviceToken returns the RAW token (sent to the
// device once); every devices.device_token WRITE stores hashDeviceToken(raw).
const { generateDeviceToken, hashDeviceToken, verifyDeviceToken } = require('../lib/device-token');

// Validate device_id + device_token pair. Returns true if valid. Constant-time;
// accepts a hashed row or a legacy plaintext row (pre scripts/hash-device-tokens.js).
async function validateDeviceToken(deviceId, token) {
  if (!deviceId || !token) return false;
  const row = await db.prepare('SELECT device_token FROM devices WHERE id = ?').get(deviceId);
  if (!row || !row.device_token) return false;
  return verifyDeviceToken(row.device_token, token);
}

function getClientIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return socket.handshake.address;
}

// #146: route status transitions through the batched, coalescing writer instead of
// an immediate INSERT-per-transition. A flapping device no longer writes a row per
// flap (the table-bloat feedback loop); the per-device age prune now lives in the
// writer and uses config.statusLogRetentionDays (was a hardcoded 7 days here — one
// source of truth). devices.status is still updated immediately by callers; only
// this audit log is deferred to the next flush.
function logDeviceStatus(deviceId, status) {
  statusLogWriter.record(deviceId, status);
}


// Build playlist payload with layout and zones
// Reads from published_snapshot (Phase 3) so draft edits don't affect live devices
async function buildPlaylistPayload(deviceId) {
  const device = await db.prepare('SELECT playlist_id, layout_id, orientation, wall_id, timezone, reported_timezone, workspace_id, render_mode, fit_mode FROM devices WHERE id = ?').get(deviceId);

  let assignments = [];
  if (device?.playlist_id) {
    const playlist = await db.prepare('SELECT published_snapshot FROM playlists WHERE id = ?').get(device.playlist_id);
    if (playlist?.published_snapshot) {
      try { assignments = JSON.parse(playlist.published_snapshot); } catch (e) { assignments = []; }
    }
  }

  let layout = null;
  if (device?.layout_id) {
    layout = await db.prepare('SELECT * FROM layouts WHERE id = ?').get(device.layout_id);
    if (layout) {
      layout.zones = await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order').all(layout.id);
    }
  }

  // Wall membership flips the player into wall mode. The renderer needs two
  // rectangles in canvas-space: this device's screen rect, and the wall's
  // player rect. The intersection is what this screen displays. The leader
  // drives playback; followers track via wall:sync.
  let wall_config = null;
  if (device?.wall_id) {
    const wall = await db.prepare('SELECT * FROM video_walls WHERE id = ?').get(device.wall_id);
    const pos = await db.prepare('SELECT * FROM video_wall_devices WHERE wall_id = ? AND device_id = ?').get(device.wall_id, deviceId);
    if (wall && pos) {
      const baseW = 320, baseH = 180;
      const bezelH = wall.bezel_h_mm || 0;
      const bezelV = wall.bezel_v_mm || 0;

      // Backfill canvas rect from grid math when canvas_* is unset (legacy
      // walls that haven't been touched by the new editor yet). Coords are
      // rounded to integers so sub-pixel drift can't cause two visually
      // identical rects to compute different stage offsets.
      const screenRect = {
        x: Math.round(pos.canvas_x ?? (pos.grid_col * (baseW + bezelH))),
        y: Math.round(pos.canvas_y ?? (pos.grid_row * (baseH + bezelV))),
        w: Math.round(pos.canvas_width ?? baseW),
        h: Math.round(pos.canvas_height ?? baseH),
      };

      // Player rect defaults to the bounding box of all screens on the wall.
      let playerRect;
      if (wall.player_x !== null && wall.player_x !== undefined) {
        playerRect = { x: wall.player_x, y: wall.player_y, w: wall.player_width, h: wall.player_height };
      } else {
        const all = await db.prepare('SELECT * FROM video_wall_devices WHERE wall_id = ?').all(wall.id);
        let x = Infinity, y = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (const p of all) {
          const px = p.canvas_x ?? (p.grid_col * (baseW + bezelH));
          const py = p.canvas_y ?? (p.grid_row * (baseH + bezelV));
          const pw = p.canvas_width ?? baseW;
          const ph = p.canvas_height ?? baseH;
          if (px < x) x = px;
          if (py < y) y = py;
          if (px + pw > x2) x2 = px + pw;
          if (py + ph > y2) y2 = py + ph;
        }
        playerRect = isFinite(x)
          ? { x, y, w: x2 - x, h: y2 - y }
          : { x: 0, y: 0, w: baseW, h: baseH };
      }
      // Round the player rect too — same rationale.
      playerRect = {
        x: Math.round(playerRect.x), y: Math.round(playerRect.y),
        w: Math.round(playerRect.w), h: Math.round(playerRect.h),
      };

      wall_config = {
        wall_id: wall.id,
        screen_rect: screenRect,
        player_rect: playerRect,
        is_leader: wall.leader_device_id === deviceId,
        rotation: pos.rotation || 0,
      };
    }
  }

  // #74/#75: the effective IANA timezone the player evaluates schedule blocks in.
  // An explicit (non-default) devices.timezone override wins; otherwise the player's
  // last OS-reported zone; otherwise null = the player trusts its own OS clock.
  const tzOverride = (device?.timezone && device.timezone !== 'UTC') ? device.timezone : null;
  const timezone = tzOverride || device?.reported_timezone || null;

  // Organization name for the per-org video intro screen (Android player). Resolved
  // via the device's workspace, not req.workspace (there's no request here) - a device
  // socket only has its own row to key off.
  let organizationName = null;
  if (device?.workspace_id) {
    const org = await db.prepare(`
      SELECT o.name FROM workspaces w JOIN organizations o ON o.id = w.organization_id WHERE w.id = ?
    `).get(device.workspace_id);
    organizationName = org?.name || null;
  }

  // #104: shared shape + zone-reset tail so the device payload and the dashboard
  // preview payload (GET /api/playlists/:id/preview-payload) can never drift.
  return assemblePayload({ assignments, layout, orientation: device?.orientation || 'landscape', wall_config, timezone, organization_name: organizationName, render_mode: device?.render_mode, fit_mode: device?.fit_mode });
}

// #104: the canonical player payload shape, shared by the device path
// (buildPlaylistPayload) and the device-free dashboard preview.
// Zone reset: if this isn't a real multi-zone layout (single zone or no layout),
// strip any leftover zone_id so content falls back to the fullscreen renderer
// instead of binding to a now-gone left/right zone and never playing.
function assemblePayload({ assignments, layout, orientation, wall_config, timezone, organization_name, render_mode, fit_mode }) {
  let a = Array.isArray(assignments) ? assignments : [];
  const zoneCount = layout?.zones?.length || 0;
  if (zoneCount < 2) a = a.map(x => (x && x.zone_id != null ? { ...x, zone_id: null } : x));
  return {
    assignments: a,
    layout: layout || null,
    orientation: orientation || 'landscape',
    wall_config: wall_config || null,
    timezone: timezone || null,
    organization_name: organization_name || null,
    // Ref 38: the Android rendering mode. Anything but 'auto' is 'legacy' (the default).
    render_mode: render_mode === 'auto' ? 'auto' : 'legacy',
    // Ref 46: how full-screen images and videos fit (walls and multi-zone layouts ignore it).
    fit_mode: screenFit(fit_mode, layout),
  };
}

// Check if a device should show trial expired screen
async function checkDeviceAccess(deviceId) {
  const device = await db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
  if (!device || !device.user_id) return { allowed: true };

  const plan = await getUserPlan(device.user_id);
  if (!plan) return { allowed: true };

  // Check if trial expired and over free limit
  if (plan.trial_started && !plan.trial_active && plan.plan_name === 'free') {
    const deviceCount = await getUserDeviceCount(device.user_id);
    // Get this device's position (ordered by created_at)
    const userDevices = await db.prepare('SELECT id FROM devices WHERE user_id = ? ORDER BY created_at ASC').all(device.user_id);
    const deviceIndex = userDevices.findIndex(d => d.id === deviceId);

    // Only the first device (within free limit) is allowed
    if (deviceIndex >= plan.max_devices) {
      return {
        allowed: false,
        reason: 'trial_expired',
        message: 'Trial Expired',
        detail: 'Upgrade your plan to continue using this display.',
      };
    }
  }

  // Check if over plan device limit (non-trial)
  if (!plan.trial_started && plan.max_devices > 0) {
    const userDevices = await db.prepare('SELECT id FROM devices WHERE user_id = ? ORDER BY created_at ASC').all(device.user_id);
    const deviceIndex = userDevices.findIndex(d => d.id === deviceId);
    if (deviceIndex >= plan.max_devices) {
      return {
        allowed: false,
        reason: 'device_limit',
        message: 'Device Limit Reached',
        detail: 'Upgrade your plan to activate this display.',
      };
    }
  }

  return { allowed: true };
}

// device:auth-error codes. A player clears its credentials only for a real rejection
// (AUTH_ERROR.INVALID_TOKEN / BLOCKED); for the others it keeps playing and registers again
// after a delay. Older players ignore the code and treat every auth-error as a rejection,
// so never send one to a display that merely has not finished registering.
const AUTH_ERROR = {
  INVALID_TOKEN: 'invalid_token',              // rejected
  BLOCKED: 'device_blocked',                   // rejected
  REGISTRATION_FAILED: 'registration_failed',  // temporary
  RECENTLY_ACTIVE: 'recently_active',          // temporary
};

module.exports = function setupDeviceSocket(io) {
  // Expose helpers for use by route handlers
  module.exports.lastScreenshots = lastScreenshots;
  module.exports.buildPlaylistPayload = buildPlaylistPayload;
  module.exports.assemblePayload = assemblePayload;
  module.exports.generateDeviceToken = generateDeviceToken;
  const deviceNs = io.of('/device');
  const dashboardNs = io.of('/dashboard');

  // Disconnect any existing socket that is currently registered for this device_id.
  // Called when a fresh registration comes in for the same device so the old (likely
  // half-dead) socket can't fire its disconnect handler and clobber the new entry.
  function evictPriorSocket(deviceId, exceptSocketId) {
    const prior = heartbeat.getConnection(deviceId);
    if (!prior || prior.socketId === exceptSocketId) return;
    const oldSocket = deviceNs.sockets.get(prior.socketId);
    if (oldSocket) {
      console.log(`Evicting prior socket ${prior.socketId} for device ${deviceId}`);
      // Mark BEFORE disconnect: disconnect(true) fires the old socket's 'disconnect'
      // handler synchronously, so the flag must already be set when it runs.
      evictedSockets.add(prior.socketId);
      try { oldSocket.disconnect(true); } catch (_) { evictedSockets.delete(prior.socketId); }
    }
  }

  deviceNs.on('connection', (socket) => {
    console.log(`Device socket connected: ${socket.id}`);
    let currentDeviceId = null;
    let authenticated = false; // Track whether this socket has been authenticated

    // #146: wrap every handler on THIS socket so a throw disconnects only this device
    // (logged with its id) instead of crashing the whole server. Backstop to the
    // per-site try/catch in the handlers below.
    protectSocket(socket, () => currentDeviceId);

    // Device registers with a pairing code (first time) or device_id + device_token (reconnect)
    socket.on('device:register', async (data) => {
      const { pairing_code, device_id, device_token, device_info, fingerprint, refresh_gen } = data;

      // #146: resolve identity ONCE via the SNAT-safe chain (device_id -> fingerprint
      // -> token -> global anon), used by BOTH the operator block and the flap limiter.
      const ident = await resolveIdentity({ device_id, fingerprint, device_token });

      // #143 operator KILL SWITCH — the FIRST gate, before the fingerprint block, the
      // throttle, any DB writes, or playlist build. #146: resolve the effective
      // device_id via the identity chain (device_id directly, OR fingerprint->device_id)
      // so a blocked device that reconnects WITHOUT a device_id is STILL caught — the
      // old `if (device_id)` gate let a device_id-less reconnect slip past. Settable by
      // DIRECT SQLite during an outage (dashboard down), takes effect on the device's
      // NEXT register with NO restart (the row is re-read every register):
      //   UPDATE devices SET blocked = 1 WHERE id = '<device_id>';   (0 to unblock)
      // Unlike nulling the token (#143: that re-provisioned instead of locking out),
      // `blocked` is an explicit, enforceable lever. Also settable via the dashboard
      // (routes/devices.js POST /:id/block) — same DB write, same next-register effect.
      if (ident.deviceId) {
        const blk = await db.prepare('SELECT blocked FROM devices WHERE id = ?').get(ident.deviceId);
        if (blk && blk.blocked) {
          console.warn(`[blocked] refused device ${ident.deviceId} (operator block, via ${ident.kind})`);
          socket.emit('device:auth-error', { error: 'Device blocked', code: AUTH_ERROR.BLOCKED });
          process.nextTick(() => { try { socket.disconnect(true); } catch (_) { /* */ } });
          return;
        }
      }

      // #146 Item B: SUSTAINED flap limiter — BEFORE fingerprint tracking, throttle,
      // DB writes, or playlist build, so a refusal is cheap. Skips same-socket playlist
      // refreshes (currentDeviceId===device_id — a periodic pull, not a new connection).
      // Keyed via the same SNAT-safe identity, NEVER IP.
      const isRefreshConnect = device_id && currentDeviceId === device_id;
      if (!isRefreshConnect) {
        // #148: a paired + AUTHENTICATED device reconnecting is exempt from the flap
        // QUARANTINE (not from the soft cooldown). validateDeviceToken confirms device_id +
        // a matching STORED token (false for missing/mismatch), so a spoofed device_id can't
        // claim the exemption — an attacker without the real token is still quarantinable.
        const paired = !!device_id && await validateDeviceToken(device_id, device_token);
        const fv = flapLimiter.check(ident.key, Date.now(), { paired });
        if (!fv.allow) {
          // #146 P0: auto-quarantine is IN-MEMORY + TIME-LIMITED (lib/flap-limiter),
          // never a DB block — a stuck-then-recovered device self-heals. The
          // devices.blocked column is now written ONLY by an operator. Log the
          // quarantine START once; coalesce the repeat refusals.
          if (fv.quarantined) {
            console.warn(`[flap] quarantined ${ident.deviceId || ident.key} for ${Math.round(config.connectRateQuarantineMs / 60000)}m after ${fv.trips} trips`);
          } else {
            logCoalescer.record(`flap-refused:${ident.key}`, `[flap] refused ${ident.kind} ${ident.deviceId || ident.key} reason=${fv.reason}`);
          }
          socket.emit('device:throttled', { retry_after_ms: fv.retryAfterMs, reason: 'connect_rate' });
          process.nextTick(() => { try { socket.disconnect(true); } catch (_) { /* */ } });
          return;
        }
      }

      // Track device fingerprint to prevent reinstall abuse
      if (fingerprint) {
        // Progress markers for the catch below. reclaimId: a reclaim passed the liveness
        // gate and started changing state for that device. reclaimOnline: its
        // status='online' UPDATE committed (device:registered is emitted right after).
        // fpNewDevice: the lookup completed and found no fingerprint row (a new device).
        let reclaimId = null;
        let reclaimOnline = false;
        let fpNewDevice = false;
        try {
          const existing = await db.prepare('SELECT * FROM device_fingerprints WHERE fingerprint = ?').get(fingerprint);
          if (existing) {
            await db.prepare("UPDATE device_fingerprints SET last_seen = UNIX_TIMESTAMP(), device_id = ? WHERE fingerprint = ?")
              .run(device_id || existing.device_id, fingerprint);
            // If this fingerprint was previously registered to a different device, block the new registration
            if (!device_id && existing.device_id && pairing_code) {
              // Someone reinstalled - link them back to existing device
              const oldDevice = await db.prepare('SELECT * FROM devices WHERE id = ?').get(existing.device_id);
              if (oldDevice) {
                // Fingerprint reclaim guard: a leaked/duplicated fingerprint shouldn't be enough
                // to take over a LIVE device. #143: decide "still alive" from RUNTIME signals —
                // a live socket, OR a genuinely recent heartbeat (within the settle window). The
                // old check used `secondsSince < 24h`, which treated a device merely offline <24h
                // as "active": a legitimately-gone device (liveConn=false, status=offline, stale
                // heartbeat) could never reclaim and retried every ~2s, flooding logs (Bold beta1
                // / 2febcaa9, 1984694c, 139159eb). NOT a missing clear — liveConn IS removed on
                // disconnect + the offline-timeout sweep, and status IS set offline on both; the
                // 24h TIME gate was the cause. A device gone by every runtime signal is reclaimable.
                const liveConn = heartbeat.getConnection(existing.device_id);
                const lastBeat = oldDevice.last_heartbeat || 0;
                const secondsSince = Math.floor(Date.now() / 1000) - lastBeat;
                const stillAlive = !!liveConn || secondsSince < config.reclaimSettleSeconds;
                if (stillAlive) {
                  // Log at most once per device per window so a retrying/stuck device can't flood stdout.
                  const nowMs = Date.now();
                  if (nowMs - (lastReclaimRejectLogAt.get(existing.device_id) || 0) >= config.reclaimRejectLogWindowMs) {
                    lastReclaimRejectLogAt.set(existing.device_id, nowMs);
                    console.warn(`Fingerprint reclaim deferred for ${existing.device_id}: still settling (status=${oldDevice.status}, ${secondsSince}s since heartbeat, liveConn=${!!liveConn}); reclaimable after ${config.reclaimSettleSeconds}s offline`);
                  }
                  socket.emit('device:auth-error', {
                    error: `This display was recently active. If you reinstalled the app, retry after it has been offline for ${config.reclaimSettleSeconds} seconds.`,
                    code: AUTH_ERROR.RECENTLY_ACTIVE,
                  });
                  return;
                }
                lastReclaimRejectLogAt.delete(existing.device_id); // reclaim proceeding — clear any deferral log state
                reclaimId = existing.device_id;

                // Fingerprint matched — this is a reinstalled app reconnecting to its old device.
                // Issue a fresh token so the app can authenticate going forward.
                const newToken = generateDeviceToken();
                await db.prepare('UPDATE devices SET device_token = ? WHERE id = ?').run(hashDeviceToken(newToken), existing.device_id);
                console.log(`Fingerprint match: linking reinstalled app to existing device ${existing.device_id} (new token issued)`);
                authenticated = true;
                // Cancel any pending offline timer - device is back in the grace window
                if (pendingOfflines.has(existing.device_id)) {
                  clearTimeout(pendingOfflines.get(existing.device_id));
                  pendingOfflines.delete(existing.device_id);
                }
                evictPriorSocket(existing.device_id, socket.id);
                // Make this socket the incumbent NOW, before any await (see the reconnect
                // path below for the race this closes).
                currentDeviceId = existing.device_id;
                heartbeat.registerConnection(existing.device_id, socket.id);
                await db.prepare("UPDATE devices SET status = 'online', last_heartbeat = UNIX_TIMESTAMP(), ip_address = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
                  .run(getClientIp(socket), existing.device_id);
                reclaimOnline = true;
                socket.emit('device:registered', { device_id: existing.device_id, device_token: newToken, status: 'online' });
                // If device was already claimed by a user, tell the player it's paired
                if (oldDevice.user_id) {
                  socket.emit('device:paired', { name: oldDevice.name || 'Display' });
                }
                socket.join(existing.device_id);
                logDeviceStatus(existing.device_id, 'online');
                await emitToDeviceWorkspace(dashboardNs, existing.device_id, 'dashboard:device-status', { device_id: existing.device_id, status: 'online' });
                // Flush any commands/playlist-updates queued while this device was offline.
                await commandQueue.flushQueue(deviceNs, existing.device_id, buildPlaylistPayload);
                // Send playlist
                const access = await checkDeviceAccess(existing.device_id);
                if (!access.allowed) {
                  socket.emit('device:playlist-update', { assignments: [], suspended: true, message: access.message, detail: access.detail });
                } else {
                  socket.emit('device:playlist-update', await buildPlaylistPayload(existing.device_id));
                }
                return;
              }
            }
          } else if (device_id || pairing_code) {
            fpNewDevice = true;
            // device_id can be stale (e.g. a reconnect after the device row was
            // deleted). device_fingerprints.device_id has an FK to devices(id) - null
            // out an unknown id instead of letting the insert throw (was a caught,
            // noisy error). Kept even though MySQL's INSERT IGNORE (unlike SQLite's
            // INSERT OR IGNORE) generally does suppress FK violations too - this stays
            // the explicit, intentional guard rather than relying on that engine detail.
            const fpDeviceId = (device_id && await db.prepare('SELECT 1 FROM devices WHERE id = ?').get(device_id)) ? device_id : null;
            await db.prepare("INSERT IGNORE INTO device_fingerprints (fingerprint, device_id) VALUES (?, ?)")
              .run(fingerprint, fpDeviceId);
          }
        } catch (e) {
          console.error('Fingerprint tracking error:', e.message);
          // A failed reclaim must never fall through to the new-device pairing path below:
          // that minted a second (ghost) devices row and a second device:registered for it.
          if (reclaimOnline) {
            // The device already has its id + new token: fail exactly like the reconnect
            // path - protectSocket emits server:error and disconnects, and the disconnect
            // handler runs the normal offline debounce for this incumbent.
            throw e;
          }
          if (reclaimId) {
            // Not online yet and the device got nothing: undo this socket's incumbency
            // (only if it is still ours) so its reconnect isn't deferred by our own stale
            // entry, then disconnect like protectSocket does. The row is still offline, so
            // there is nothing for the disconnect handler to do.
            const conn = heartbeat.getConnection(reclaimId);
            if (conn && conn.socketId === socket.id) heartbeat.removeConnection(reclaimId);
            if (currentDeviceId === reclaimId) currentDeviceId = null;
            authenticated = false;
            try { socket.emit('server:error', { event: 'device:register', error: 'internal error, please reconnect' }); } catch (_) { /* */ }
            process.nextTick(() => { try { socket.disconnect(true); } catch (_) { /* */ } });
            return;
          }
          if (!device_id && pairing_code && !fpNewDevice) {
            // The lookup itself failed, so this pairing request may be a reinstall of a
            // known device: refuse rather than pair it as new (same reply as the pairing
            // INSERT failure below).
            socket.emit('device:auth-error', { error: 'Registration failed, please retry.', code: AUTH_ERROR.REGISTRATION_FAILED });
            return;
          }
          // Reconnects with a device_id (and a failed fingerprint INSERT for a new device)
          // carry on: fingerprint tracking isn't needed to authenticate them.
        }
      }

      if (device_id) {
        // Reconnecting known device — require valid token
        const device = await db.prepare('SELECT * FROM devices WHERE id = ?').get(device_id);
        if (device) {
          // A re-register on the SAME socket is a playlist REFRESH, not a reconnect: the
          // player re-emits device:register every ~45-60s (requestPlaylistRefresh) to pull a
          // fresh playlist, and the socket never dropped. currentDeviceId is still null on a
          // genuinely new socket and already === device_id on a same-socket refresh. Tracking
          // this stops a healthy device (~2000 re-registers/day) from spamming "Device
          // reconnected" and reading as connection instability (#134 — there were 1415
          // "reconnected" logs against only ~30 real socket connects and 0 heartbeat timeouts).
          const isPlaylistRefresh = currentDeviceId === device_id;
          // #143 AUTH FIX: an already-provisioned device (it has a row — every row,
          // even `provisioning`, is created WITH a token) presenting a null/empty/
          // invalid token is NOT authenticated — reject and disconnect. The old guard
          // `device.device_token && !validate(...)` short-circuited on a NULL stored
          // token, so nulling a device's token RE-PROVISIONED it (auth skipped + a
          // fresh token minted) instead of locking it out (Bold #143 / 75c2a08a).
          // validateDeviceToken already returns false for null-stored/missing/mismatch.
          // First pairing is the pairing_code path below (no device_id) — unaffected.
          if (!await validateDeviceToken(device_id, device_token)) {
            console.warn(`Invalid/missing device token for ${device_id} from ${getClientIp(socket)} — received_len=${(device_token || '').length}, has_stored_token=${!!device.device_token}`);
            socket.emit('device:auth-error', { error: 'Invalid device token', code: AUTH_ERROR.INVALID_TOKEN });
            return;
          }

          // #142: per-device reconnect throttle. Only GENUINE reconnects (a new
          // socket) count — same-socket playlist refreshes (isPlaylistRefresh) are
          // exempt. This runs BEFORE the heavy register work (DB writes, playlist
          // build) so a single flapping device cannot saturate the event loop. The
          // verdict is per-device; global lag only scales an already-flagged
          // device's backoff, never gates a healthy one.
          if (!isPlaylistRefresh) {
            const verdict = reconnectThrottle.check(device_id);
            if (!verdict.allow) {
              console.warn(`[throttle] device ${device_id} reconnect throttled: reason=${verdict.reason} band=${verdict.band} observed=${verdict.observed}/${verdict.allowed} per ${config.reconnectWindowMs}ms -> backoff ${verdict.retryAfterMs}ms (level ${verdict.level})`);
              socket.emit('device:throttled', { retry_after_ms: verdict.retryAfterMs, reason: 'reconnect_rate' });
              // nextTick disconnect so the throttle notice flushes first.
              process.nextTick(() => { try { socket.disconnect(true); } catch (_) { /* */ } });
              return;
            }
          }

          // #148 patch2: SESSION-SETTLE debounce. A device opening duplicate/rapid sockets
          // must converge on ONE live connection and stay online, not churn through evictions
          // (the reconnect-throttle's 30s post-restart warm-up skips this — this does NOT).
          // If a LIVE incumbent exists and we accepted a socket for this device within the
          // settle window, soft-refuse THIS duplicate and keep the incumbent.
          // LIVENESS SAFEGUARD (load-bearing): only hold when the incumbent socket is actually
          // in the namespace — a dead/half-open incumbent is replaced below, NEVER stranding
          // the device offline. Soft refusal (paired-safe), never a quarantine.
          const priorConn = heartbeat.getConnection(device_id);
          const incumbentAlive = !!(priorConn && priorConn.socketId !== socket.id && deviceNs.sockets.has(priorConn.socketId));
          if (sessionSettle.shouldHold(device_id, incumbentAlive)) {
            logCoalescer.record(`settle:${device_id}`, `[settle] device ${device_id} keeping live incumbent ${priorConn.socketId}; soft-refusing duplicate ${socket.id}`);
            evictedSockets.add(socket.id);   // this refused socket's disconnect must NOT touch device state
            socket.emit('device:throttled', { retry_after_ms: config.sessionSettleWindowMs, reason: 'session_settle' });
            process.nextTick(() => { try { socket.disconnect(true); } catch (_) { evictedSockets.delete(socket.id); } });
            return;
          }

          currentDeviceId = device_id;
          authenticated = true;
          // Cancel any pending offline timer - device is back in the grace window
          if (pendingOfflines.has(device_id)) {
            clearTimeout(pendingOfflines.get(device_id));
            pendingOfflines.delete(device_id);
          }
          evictPriorSocket(device_id, socket.id);
          sessionSettle.accepted(device_id);   // #148 patch2: (re)arm the settle window on an accepted connection
          // Register this socket as the incumbent NOW, before any await. The settle check above
          // is a check-then-act: with MySQL (async since the migration) the DB writes below
          // yield, and a duplicate arriving meanwhile used to find no incumbent in the map, get
          // accepted too and never be evicted (6 concurrent sockets -> 6 accepted). Evict,
          // accepted() and registerConnection are synchronous, so nothing can interleave here.
          heartbeat.registerConnection(device_id, socket.id);
          await db.prepare("UPDATE devices SET status = 'online', last_heartbeat = UNIX_TIMESTAMP(), ip_address = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
            .run(getClientIp(socket), device_id);

          // #143: past the validateDeviceToken gate above the token is valid, so we just
          // echo it back. The old "mint a token for a null-token device" path is removed —
          // that was the re-provisioning vector. Ref 2 Stage 3: echo the token the device
          // PRESENTED (identical to what it holds) — the stored value is now a hash.
          const tokenToSend = device_token;

          if (device_info) {
            await db.prepare(`UPDATE devices SET android_version = ?, app_version = ?, screen_width = ?, screen_height = ?, render_width = ?, render_height = ?,
              ota_status = ?, ota_target_version = ?, ota_attempts = ?, ota_updated_at = UNIX_TIMESTAMP() WHERE id = ?`)
              .run(device_info.android_version, device_info.app_version, device_info.screen_width, device_info.screen_height, device_info.render_width ?? null, device_info.render_height ?? null,
                // #139 Phase 2: older APKs don't send these — default to a clean 'none' state.
                device_info.ota_status ?? 'none', device_info.ota_target_version ?? null, device_info.ota_attempts ?? 0,
                device_id);
            await persistHardwareInfo(db, device_id, device_info.hardware);
          }

          socket.join(device_id);
          socket.emit('device:registered', { device_id, device_token: tokenToSend, status: 'online' });
          // #143: a device paired/claimed server-side (user_id set) that RECONNECTS must be told
          // it's paired — the app leaves the Connect page ONLY on 'device:paired' (web: hides the
          // setup screen; Android ProvisioningActivity.onPaired -> MainActivity). The
          // /api/provision/pair endpoint pushes device:paired to a LIVE socket at pair time
          // (server.js), but a screen paired while disconnected — or that reconnects after pairing
          // — never received it and sat on the Connect page forever showing the URL (Bold #143).
          // Re-send the exact event the client already listens for; no client change needed.
          if (device.user_id) {
            socket.emit('device:paired', { device_id, name: device.name || 'Display' });
          }
          logDeviceStatus(device_id, 'online');
          // Flush any commands/playlist-updates queued while this device was offline.
          await commandQueue.flushQueue(deviceNs, device_id, buildPlaylistPayload);

          // If this device is part of a wall, re-evaluate leadership.
          // Preferred leader = online member with smallest (canvas_x +
          // canvas_y), falling back to grid 0,0. If the original leader
          // (top-left tile) is back, they reclaim the role and peers re-sync.
          if (device.wall_id) {
            try {
              const wall = await db.prepare('SELECT * FROM video_walls WHERE id = ?').get(device.wall_id);
              if (wall) {
                const candidates = await db.prepare(`
                  SELECT vwd.device_id, vwd.canvas_x, vwd.canvas_y, vwd.grid_col, vwd.grid_row
                  FROM video_wall_devices vwd
                  JOIN devices d ON d.id = vwd.device_id
                  WHERE vwd.wall_id = ? AND d.status = 'online'
                `).all(wall.id);
                if (candidates.length > 0) {
                  const score = (c) => (c.canvas_x ?? c.grid_col * 320) + (c.canvas_y ?? c.grid_row * 180);
                  candidates.sort((a, b) => score(a) - score(b));
                  const preferredLeader = candidates[0].device_id;
                  if (wall.leader_device_id !== preferredLeader) {
                    await db.prepare('UPDATE video_walls SET leader_device_id = ? WHERE id = ?').run(preferredLeader, wall.id);
                    console.log(`Wall ${wall.id} leader reassigned to ${preferredLeader} on reconnect`);
                    // Re-push payload to every member so role flags refresh.
                    const members = await db.prepare('SELECT device_id FROM video_wall_devices WHERE wall_id = ?').all(wall.id);
                    for (const m of members) {
                      if (m.device_id !== device_id) {
                        await commandQueue.queueOrEmitPlaylistUpdate(deviceNs, m.device_id, buildPlaylistPayload);
                      }
                    }
                  }
                }
              }
            } catch (e) { console.error('Wall leader reclaim failed:', e.message); }
          }

          // Check subscription/trial status before sending playlist
          const access = await checkDeviceAccess(device_id);
          if (!access.allowed) {
            const suspendedPayload = { assignments: [], suspended: true, message: access.message, detail: access.detail };
            // Echo back the requesting refresh's generation (client-side race guard) - only
            // set on a requestPlaylistRefresh() call, absent on a plain register/reconnect.
            if (refresh_gen !== undefined) suspendedPayload.refresh_gen = refresh_gen;
            socket.emit('device:playlist-update', suspendedPayload);
          } else {
            const payload = await buildPlaylistPayload(device_id);
            if (refresh_gen !== undefined) payload.refresh_gen = refresh_gen;
            socket.emit('device:playlist-update', payload);
          }

          await emitToDeviceWorkspace(dashboardNs, device_id, 'dashboard:device-status', { device_id, status: 'online' });
          // Only log a genuine reconnect (new socket). Same-socket periodic refreshes stay
          // quiet so the log reflects real connection events, not the 45s refresh cadence.
          if (!isPlaylistRefresh) logCoalescer.record('device-reconnected', `Device reconnected: ${device_id}`);
          return;
        }

        // Device ID not found in database - tell device to re-provision
        console.log(`Device ${device_id} not found in database, sending unpaired`);
        socket.emit('device:unpaired', { reason: 'not_found' });
        return;
      }

      if (pairing_code) {
        // New device registering with pairing code — generate a device_token
        const id = uuidv4();
        const newToken = generateDeviceToken();

        // #146 scale-hardening: a DB error on this INSERT must reject THIS device's
        // registration, never throw out of the handler. The likely error is a UNIQUE
        // pairing_code collision when many devices provision at once (client-supplied
        // 6-digit codes collide by birthday paradox), but ANY error counts. An
        // unhandled throw in a socket handler escalates to uncaughtException ->
        // logFatalAndExit -> the WHOLE server exits and every device drops — one
        // colliding code crash-looped the fleet in the load test. Catch it, log, and
        // tell just this device to retry. currentDeviceId/authenticated are set only
        // AFTER the row exists, so a failed insert leaves no half-authenticated socket.
        try {
          await db.prepare(`
            INSERT INTO devices (id, pairing_code, device_token, status, ip_address, android_version, app_version, screen_width, screen_height, render_width, render_height, last_heartbeat)
            VALUES (?, ?, ?, 'provisioning', ?, ?, ?, ?, ?, ?, ?, UNIX_TIMESTAMP())
          `).run(
            id, pairing_code, hashDeviceToken(newToken), getClientIp(socket),
            device_info?.android_version || null,
            device_info?.app_version || null,
            device_info?.screen_width || null,
            device_info?.screen_height || null,
            device_info?.render_width || null,
            device_info?.render_height || null
          );
        } catch (e) {
          console.warn(`Provisioning rejected for pairing_code ${pairing_code} from ${getClientIp(socket)}: ${e.message}`);
          socket.emit('device:auth-error', { error: 'Registration failed, please retry.', code: AUTH_ERROR.REGISTRATION_FAILED });
          return;
        }
        currentDeviceId = id;
        authenticated = true;

        heartbeat.registerConnection(id, socket.id);
        socket.join(id);
        socket.emit('device:registered', { device_id: id, device_token: newToken, status: 'provisioning' });

        // Newly-provisioned devices have no workspace_id yet (they'll get one
        // on pair claim). emitToDeviceWorkspace silently drops when there's no
        // workspace; that's safer than the previous platform-wide broadcast.
        // Dashboards refresh /api/devices/unassigned on poll for the
        // platform_admin pairing view.
        await emitToDeviceWorkspace(dashboardNs, id, 'dashboard:device-added', await db.prepare('SELECT * FROM devices WHERE id = ?').get(id));
        console.log(`New device registered: ${id} with pairing code: ${pairing_code}`);
      }
    });

    // Events that arrive before device:register has finished are ignored, silently: a
    // reconnecting player can send a heartbeat or play event while its register is still
    // being processed. This used to answer device:auth-error, which made the Android app
    // clear its credentials and cached playlist, i.e. unpair itself. device:play-event still
    // acks { ok: false }, so the event stays in the player's queue.
    function requireDeviceAuth() {
      return authenticated && !!currentDeviceId;
    }

    // Heartbeat with telemetry
    socket.on('device:heartbeat', async (data) => {
      if (!requireDeviceAuth()) return;
      const { device_id, telemetry } = data;
      if (!device_id || device_id !== currentDeviceId) return;

      currentDeviceId = device_id;
      heartbeat.updateHeartbeat(device_id);

      await db.prepare("UPDATE devices SET status = 'online', last_heartbeat = UNIX_TIMESTAMP(), updated_at = UNIX_TIMESTAMP() WHERE id = ?")
        .run(device_id);

      if (telemetry) {
        // Ref 32: GPS is optional and frequently absent. sanitizeCoords returns null
        // for a missing/out-of-range/(0,0) fix, so lat/long land as NULL and the rest
        // of the row is unaffected.
        const coords = sanitizeCoords(telemetry.latitude, telemetry.longitude);
        // Ref 53: null (shown as Unknown) unless the player reports a real number.
        const cacheMb = telemetry.content_cache_mb;
        const contentCacheMb = Number.isFinite(cacheMb) && cacheMb >= 0 ? Math.min(Math.round(cacheMb), 2147483647) : null;
        // Hardening (found during Ref 44 live testing): two overlapping heartbeats for
        // the SAME device_id — an old socket's still-in-flight heartbeat handler
        // racing a just-reconnected new socket's first one, since evictPriorSocket()
        // closes the OLD SOCKET but can't cancel an already-dispatched handler — can
        // deadlock InnoDB here: the INSERT and the prune DELETE's range scan both take
        // gap locks on the shared idx_telemetry_device(device_id, reported_at) index.
        // Real under normal operation (a natural reconnect mid-heartbeat), not just
        // artificial rapid reconnect cycling — rare per-event, but a real fleet
        // reconnecting continuously will hit it again over time. Both statements run
        // in ONE transaction (so a deadlock rolls back the insert too, making a retry
        // of the whole thing safe/idempotent — retrying just the DELETE after the
        // INSERT already auto-committed would double-insert this sample) and the whole
        // transaction retries on ER_LOCK_DEADLOCK — the standard MySQL-recommended
        // response to this exact class of deadlock.
        await db.retryOnDeadlock(() =>
          db.transaction(async (tx) => {
            await tx.prepare(`
              INSERT INTO device_telemetry (device_id, battery_level, battery_charging, storage_free_mb, storage_total_mb, content_cache_mb,
                ram_free_mb, ram_total_mb, cpu_usage, battery_temperature_c, wifi_ssid, wifi_rssi, uptime_seconds, latitude, longitude)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              device_id,
              telemetry.battery_level ?? null,
              telemetry.battery_charging ? 1 : 0,
              telemetry.storage_free_mb ?? null,
              telemetry.storage_total_mb ?? null,
              contentCacheMb,
              telemetry.ram_free_mb ?? null,
              telemetry.ram_total_mb ?? null,
              telemetry.cpu_usage ?? null,
              // Ref 45 Stage A: omitted by the player when unavailable (never a false 0).
              telemetry.battery_temperature_c ?? null,
              telemetry.wifi_ssid ?? null,
              telemetry.wifi_rssi ?? null,
              telemetry.uptime_seconds ?? null,
              coords ? coords.latitude : null,
              coords ? coords.longitude : null
            );
            await pruneTelemetry(device_id, tx);
          })(),
        );

        // #74/#75: capture the player's reported clock (OS IANA zone + its UTC time)
        // for effective-timezone resolution and the dashboard clock-skew indicator.
        if (telemetry.timezone || telemetry.device_utc != null) {
          await db.prepare("UPDATE devices SET reported_timezone = COALESCE(?, reported_timezone), reported_utc = ?, reported_at = UNIX_TIMESTAMP() WHERE id = ?")
            .run(telemetry.timezone || null, telemetry.device_utc ?? null, device_id);
        }

        await emitToDeviceWorkspace(dashboardNs, device_id, 'dashboard:device-status', {
          device_id,
          status: 'online',
          // Ref 32: hand the dashboard the SAME sanitized coords that were stored, so the
          // live tile and a page reload agree.
          telemetry: { ...telemetry, content_cache_mb: contentCacheMb, latitude: coords ? coords.latitude : null, longitude: coords ? coords.longitude : null }
        });
      }
    });

    // Ref 44: daily SIM/network data-usage aggregate, sent once a day by
    // NetworkUsageReporter.kt - ONLY when the app is Device Owner and
    // NetworkStatsManager.querySummary() genuinely returned data (see that
    // file: Device Owner apps are exempted from needing PACKAGE_USAGE_STATS
    // for querySummary(), so there is no permission-grant step and nothing
    // is ever sent on a non-Device-Owner build). One row per device per day -
    // upsert so a same-day re-report (app restart, reconnect) replaces
    // rather than duplicates, matching PRIMARY KEY (device_id, date).
    socket.on('device:network-usage', async (data) => {
      if (!requireDeviceAuth()) return;
      const { device_id, date, bytes_received, bytes_sent, sim_provider } = data;
      if (!device_id || device_id !== currentDeviceId) return;
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      const rx = Number.isFinite(bytes_received) ? Math.max(0, Math.trunc(bytes_received)) : 0;
      const tx = Number.isFinite(bytes_sent) ? Math.max(0, Math.trunc(bytes_sent)) : 0;
      const provider = typeof sim_provider === 'string' && sim_provider.trim() ? sim_provider.trim().slice(0, 100) : null;
      await db.prepare(`
        INSERT INTO device_network_usage (device_id, date, bytes_received, bytes_sent, sim_provider, reported_at)
        VALUES (?, ?, ?, ?, ?, UNIX_TIMESTAMP())
        ON DUPLICATE KEY UPDATE bytes_received = VALUES(bytes_received), bytes_sent = VALUES(bytes_sent),
          sim_provider = VALUES(sim_provider), reported_at = VALUES(reported_at)
      `).run(device_id, date, rx, tx, provider);
    });

    // Screenshot received from device - relay via WebSocket, keep latest in memory
    socket.on('device:screenshot', async (data) => {
      if (!requireDeviceAuth()) return;
      const { device_id, image_b64 } = data;
      if (!device_id || device_id !== currentDeviceId || !image_b64) return;
      // Validate screenshot size (max 2MB base64 ≈ 1.5MB image)
      if (image_b64.length > 2 * 1024 * 1024) return;

      // Store latest screenshot in memory (for Now Playing preview and offline snapshot)
      if (!lastScreenshots) lastScreenshots = {};
      lastScreenshots[device_id] = image_b64;

      // Relay directly to dashboard - no disk write
      try {
        await emitToDeviceWorkspace(dashboardNs, device_id, 'dashboard:screenshot-ready', {
          device_id,
          image_data: `data:image/jpeg;base64,${image_b64}`,
          timestamp: Date.now()
        });
      } catch (err) {
        console.error('Screenshot save error:', loggable(err));
      }

      // Ref 36: if the periodic preview sweep asked for this shot, persist it (file +
      // screenshots row). On-demand previews aren't pending, so this is a no-op for
      // them - they stay relay-only, exactly as before.
      try {
        await require('../services/screenshot-scheduler').persistScreenshotIfPending(device_id, image_b64);
      } catch (err) {
        console.error('Periodic screenshot persist error:', err.message);
      }
    });

    // Content download acknowledgement
    socket.on('device:content-ack', async (data) => {
      if (!requireDeviceAuth()) return;
      const { device_id, content_id, status } = data;
      if (device_id !== currentDeviceId) return;
      // #142 dedup + #143 per-device rate budget + global critical-lag valve, in one
      // control. Anything but 'pass' is dropped BEFORE the log+emit (that per-ack work
      // is the cost we shed). Drops are SILENT except a single line per device per
      // window when rate-shedding STARTS (re-logging per drop would recreate the
      // flood). The valve's open/close is logged once at the band edge in loop-lag.
      const verdict = contentAckLimiter.check(device_id, content_id, status, loopLag.getBand());
      if (verdict.action !== 'pass') {
        if (verdict.action === 'shed-rate' && verdict.logStart) {
          console.warn(`[content-ack] shedding device ${device_id}: ${verdict.observed}/${verdict.budget} per ${config.contentAckRateWindowMs}ms — flood control engaged`);
        }
        return;
      }
      console.log(`Device ${device_id} content ${content_id}: ${status}`);
      await emitToDeviceWorkspace(dashboardNs, device_id, 'dashboard:content-ack', { device_id, content_id, status });
    });

    // Playback state update
    socket.on('device:playback-state', async (data) => {
      if (!requireDeviceAuth()) return;
      // currentDeviceId is the authenticated device for this socket; use it
      // for the workspace lookup since data may not carry device_id consistently.
      await emitToDeviceWorkspace(dashboardNs, currentDeviceId, 'dashboard:playback-state', data);
    });

    // Live debug log line from the player (only sent when debug logging is toggled
    // on for this device). Relayed to the device's workspace dashboard room so the
    // open device-detail screen can stream it. Not persisted.
    socket.on('device:log', async (data) => {
      if (!requireDeviceAuth() || !currentDeviceId) return;
      const message = typeof data?.message === 'string' ? data.message.slice(0, 2000) : '';
      if (!message) return;
      await emitToDeviceWorkspace(dashboardNs, currentDeviceId, 'dashboard:device-log', {
        device_id: currentDeviceId,
        tag: typeof data?.tag === 'string' ? data.tag.slice(0, 64) : '',
        level: typeof data?.level === 'string' ? data.level.slice(0, 8) : 'd',
        message,
        ts: Date.now(),
      });
    });

    // #139 Phase 2 (Option B): event-driven OTA status. The device announces a status TRANSITION
    // ('manual_update_required' on enter-backoff, 'none' on clear) so the dashboard badge updates
    // promptly without waiting for a reconnect. The register path still persists these fields too
    // (the reconnect backstop if a transition event is missed). Same columns + ?? defaults.
    socket.on('device:ota-status', async (data) => {
      if (!requireDeviceAuth()) return;
      const { device_id, ota_status, ota_target_version, ota_attempts } = data || {};
      // Unknown / forged / mismatched id -> no-op. WHERE id = ? also makes an unregistered id a
      // 0-row update (never throws), so a stray event can't error the socket.
      if (!device_id || device_id !== currentDeviceId) return;
      await db.prepare("UPDATE devices SET ota_status = ?, ota_target_version = ?, ota_attempts = ?, ota_updated_at = UNIX_TIMESTAMP() WHERE id = ?")
        .run(ota_status ?? 'none', ota_target_version ?? null, ota_attempts ?? 0, device_id);
    });

    // Phase 2 Stage A: the player reports a discrete device-side event
    // (playlist_resumed, update_installed, update_failed, ... — event_type is
    // open-ended). Persisted to device_events for the plain-language audit trail
    // (GET /api/dashboard/devices/:id/audit-trail). Same guards as the handlers
    // above; recordDeviceEvent snapshots workspace_id from the device and bounds
    // the table per device.
    socket.on('device:report-event', async (data) => {
      if (!requireDeviceAuth()) return;
      const { device_id, event_type } = data || {};
      if (!device_id || device_id !== currentDeviceId) return;
      const message = typeof data.message === 'string' ? data.message
        : typeof data.details === 'string' ? data.details : null;
      const id = await deviceAudit.recordDeviceEvent(db, device_id, event_type, message);
      if (!id) return; // missing/blank event_type — nothing recorded
      await emitToDeviceWorkspace(dashboardNs, device_id, 'dashboard:device-event', {
        device_id,
        event_type: String(event_type).trim().slice(0, 64),
        message: message ? message.slice(0, 2000) : null,
        occurred_at: Math.floor(Date.now() / 1000),
      });
    });

    // Play event logging (proof-of-play). Offline-resilient: clients persist events locally
    // first and only delete their local copy once THIS handler acks them (see PlayEventQueue.kt
    // on Android and the IndexedDB queue in player/index.html) - never just on send, since the
    // ack itself can be lost in transit. session_id is the client-generated id shared by a
    // play_start/play_end pair; it's also the idempotency key, so INSERT ... ON DUPLICATE KEY
    // UPDATE makes replaying either event any number of times, in any order, converge to one
    // correct row - a queued device doesn't need to guarantee send order. Clients that don't
    // send session_id (pre-offline-queue builds, during a rolling rollout) fall back to the
    // original throttle/latest-open-row behavior below.
    socket.on('device:play-event', async (data, ack) => {
      const respond = (ok) => { if (typeof ack === 'function') ack({ ok }); };
      if (!requireDeviceAuth()) return respond(false);
      const { device_id, event, content_id, content_name, zone_id, completed, duration_sec, session_id, started_at, ended_at } = data || {};
      if (device_id !== currentDeviceId) return respond(false);

      try {
        if (!session_id) {
          // Legacy path: unchanged from the original always-inserts-at-"now" behavior.
          if (event === 'play_start') {
            const nowMs = Date.now();
            const lastMs = lastPlayLogAt.get(device_id) || 0;
            if (nowMs - lastMs >= PLAY_LOG_MIN_GAP_MS) {
              lastPlayLogAt.set(device_id, nowMs);
              await db.prepare(`
                INSERT INTO play_logs (device_id, content_id, zone_id, content_name, started_at, trigger_type)
                VALUES (?, ?, ?, ?, UNIX_TIMESTAMP(), 'playlist')
              `).run(device_id, content_id || null, zone_id || null, content_name || 'Unknown');
            }
            await emitToDeviceWorkspace(dashboardNs, device_id, 'dashboard:playback-progress', {
              device_id,
              content_id: content_id || null,
              content_name: content_name || null,
              duration_sec: typeof duration_sec === 'number' && duration_sec > 0 ? duration_sec : null,
              started_at: Date.now(),
            });
          } else if (event === 'play_end') {
            await db.prepare(`
              UPDATE play_logs SET ended_at = UNIX_TIMESTAMP(),
                duration_sec = UNIX_TIMESTAMP() - started_at,
                completed = ?
              WHERE id = (
                SELECT id FROM (
                  SELECT id FROM play_logs WHERE device_id = ? AND content_id = ? AND ended_at IS NULL
                  ORDER BY started_at DESC LIMIT 1
                ) x
              )
            `).run(completed ? 1 : 0, device_id, content_id);
          }
          return respond(true);
        }

        // session_id path: idempotent, order-independent upsert.
        const nowMs = Date.now();
        const startedAtSec = Math.floor((typeof started_at === 'number' ? started_at : nowMs) / 1000);
        // "Live" = this is (close to) actually happening right now, not a backfilled replay
        // from an offline queue. Only live play_start writes are throttled/relayed - a replay
        // is bounded by queue size, never a flood risk, and must never be silently dropped.
        const isLive = Math.abs(nowMs - (typeof started_at === 'number' ? started_at : nowMs)) < PLAY_EVENT_LIVE_WINDOW_MS;

        const upsert = async (cid) => {
          if (event === 'play_start') {
            if (isLive) {
              const lastMs = lastPlayLogAt.get(device_id) || 0;
              if (nowMs - lastMs < PLAY_LOG_MIN_GAP_MS) return; // throttled - still ack success
              lastPlayLogAt.set(device_id, nowMs);
            }
            await db.prepare(`
              INSERT INTO play_logs (device_id, content_id, zone_id, content_name, started_at, trigger_type, session_id)
              VALUES (?, ?, ?, ?, ?, 'playlist', ?)
              ON DUPLICATE KEY UPDATE content_name = VALUES(content_name), started_at = VALUES(started_at)
            `).run(device_id, cid, zone_id || null, content_name || 'Unknown', startedAtSec, session_id);
          } else if (event === 'play_end') {
            const endedAtSec = Math.floor((typeof ended_at === 'number' ? ended_at : nowMs) / 1000);
            const durationSec = Math.max(0, endedAtSec - startedAtSec);
            await db.prepare(`
              INSERT INTO play_logs (device_id, content_id, zone_id, content_name, started_at, ended_at, duration_sec, completed, trigger_type, session_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'playlist', ?)
              ON DUPLICATE KEY UPDATE ended_at = VALUES(ended_at), duration_sec = VALUES(duration_sec), completed = VALUES(completed)
            `).run(device_id, cid, zone_id || null, content_name || 'Unknown', startedAtSec, endedAtSec, durationSec, completed ? 1 : 0, session_id);
          }
        };

        try {
          await upsert(content_id || null);
        } catch (err) {
          // content_id referenced content deleted while the device was offline - retry once
          // with content_id nulled rather than losing the whole event.
          if ((err.code === 'ER_NO_REFERENCED_ROW' || err.code === 'ER_NO_REFERENCED_ROW_2') && content_id) {
            await upsert(null);
          } else {
            throw err;
          }
        }

        if (event === 'play_start' && isLive) {
          await emitToDeviceWorkspace(dashboardNs, device_id, 'dashboard:playback-progress', {
            device_id,
            content_id: content_id || null,
            content_name: content_name || null,
            duration_sec: typeof duration_sec === 'number' && duration_sec > 0 ? duration_sec : null,
            started_at: Date.now(),
          });
        }
        respond(true);
      } catch (err) {
        console.error('Play log error:', err.message);
        respond(false);
      }
    });

    // Video wall sync relay. Sender must be a member of the wall it claims —
    // otherwise an authenticated device could inject sync packets into a wall
    // it doesn't belong to (jitter/DoS that wall's playback). Exclusion uses
    // currentDeviceId, never the client-supplied data.device_id.
    socket.on('wall:sync', async (data) => {
      if (!requireDeviceAuth()) return;
      if (!data?.wall_id) return;
      const isMember = await db.prepare(
        'SELECT 1 FROM video_wall_devices WHERE wall_id = ? AND device_id = ?'
      ).get(data.wall_id, currentDeviceId);
      if (!isMember) return;
      const wallDevices = await db.prepare(
        'SELECT device_id FROM video_wall_devices WHERE wall_id = ? AND device_id != ?'
      ).all(data.wall_id, currentDeviceId);
      // Stamp device_id with the authenticated id so followers can trust it.
      const payload = { ...data, device_id: currentDeviceId };
      for (const wd of wallDevices) {
        deviceNs.to(wd.device_id).emit('wall:sync', payload);
      }
    });

    // A follower asks for an immediate position update from the leader.
    // Used on (re)connect so the follower doesn't drift for ~1s waiting on
    // the next periodic wall:sync tick. Server forwards only to the leader,
    // and only when the requester is actually a member of the named wall.
    socket.on('wall:sync-request', async (data) => {
      if (!requireDeviceAuth()) return;
      if (!data?.wall_id) return;
      const isMember = await db.prepare(
        'SELECT 1 FROM video_wall_devices WHERE wall_id = ? AND device_id = ?'
      ).get(data.wall_id, currentDeviceId);
      if (!isMember) return;
      const wall = await db.prepare('SELECT leader_device_id FROM video_walls WHERE id = ?').get(data.wall_id);
      if (!wall?.leader_device_id || wall.leader_device_id === currentDeviceId) return;
      deviceNs.to(wall.leader_device_id).emit('wall:sync-request', {
        wall_id: data.wall_id,
        requested_by: currentDeviceId,
      });
    });

    socket.on('disconnect', () => {
      // #146: this socket was force-evicted by a newer registration for the same
      // device. The new socket owns the device now (or is mid-register), so this
      // disconnect must NOT arm an offline timer — doing so was the self-reset race
      // that re-marked just-reconnected devices offline. The map-based stale guard
      // below can't catch it because eviction runs before the new socket is in the
      // map. Drain the flag and bail. (delete() returns true iff it was present.)
      if (evictedSockets.delete(socket.id)) return;

      if (!currentDeviceId) return;

      // Stale-disconnect guard: a newer socket already took over this device_id
      // via eviction. Skip the offline transition entirely - don't even start a
      // debounce timer.
      const activeConn = heartbeat.getConnection(currentDeviceId);
      if (activeConn && activeConn.socketId !== socket.id) {
        console.log(`Stale disconnect for ${currentDeviceId} (socket ${socket.id}); active is ${activeConn.socketId}, skipping offline`);
        return;
      }

      const deviceId = currentDeviceId;
      const closingSocketId = socket.id;
      console.log(`Device disconnected: ${deviceId} (offline transition deferred ${OFFLINE_DEBOUNCE_MS}ms)`);

      // Defensive: clear any existing timer for this device. Shouldn't happen
      // (register would have cleared it), but if two disconnects fire in
      // sequence we want the second to refresh the window, not double up.
      if (pendingOfflines.has(deviceId)) clearTimeout(pendingOfflines.get(deviceId));

      // The offline-transition callback is async; setTimeout doesn't await/catch it, so a
      // rejection would otherwise become an unhandled rejection (server.js's crash handler
      // treats that as fatal). Catch and log instead - matches protectSocket's per-connection
      // fail-fast philosophy without taking the whole process down over a deferred callback.
      pendingOfflines.set(deviceId, setTimeout(() => {
        offlineTransition(deviceId, closingSocketId).catch((e) => console.error(`[device:disconnect] offline transition failed for ${deviceId}:`, e.message));
      }, OFFLINE_DEBOUNCE_MS));

      async function offlineTransition(deviceId, closingSocketId) {
        pendingOfflines.delete(deviceId);
        // Re-check at fire time: did a DIFFERENT socket reclaim during the
        // grace window? If activeConn exists but it's still our (now-closed)
        // socket's entry, the entry is just stale - heartbeat.removeConnection
        // hasn't run yet because we defer it inside this same block. Only
        // abort if a genuinely different socket has registered.
        const activeNow = heartbeat.getConnection(deviceId);
        if (activeNow && activeNow.socketId !== closingSocketId) return;

        await db.prepare("UPDATE devices SET status = 'offline', updated_at = UNIX_TIMESTAMP() WHERE id = ?").run(deviceId);
        // Race: the device can reconnect DURING the await above (register calls
        // registerConnection synchronously, then UPDATEs 'online' on another pooled
        // connection), so this 'offline' write may have landed last. A different socket
        // now holds the device: restore 'online' and skip the offline log / dashboard
        // event / wall reassignment, so no false 'offline' is left behind.
        const nowConn = heartbeat.getConnection(deviceId);
        if (nowConn && nowConn.socketId !== closingSocketId) {
          await db.prepare("UPDATE devices SET status = 'online', updated_at = UNIX_TIMESTAMP() WHERE id = ?").run(deviceId);
          console.log(`[device:disconnect] ${deviceId} reconnected (socket ${nowConn.socketId}) during the offline transition - race detected, kept online`);
          return;
        }
        // Only drop OUR entry: a new socket may have registered during the await above.
        const stillOurs = heartbeat.getConnection(deviceId);
        if (!stillOurs || stillOurs.socketId === closingSocketId) heartbeat.removeConnection(deviceId);
        logDeviceStatus(deviceId, 'offline');
        await emitToDeviceWorkspace(dashboardNs, deviceId, 'dashboard:device-status', { device_id: deviceId, status: 'offline' });

        // If this device was leading a wall, reassign leadership to the next
        // online member so playback stays driven.
        try {
          const wall = await db.prepare('SELECT id FROM video_walls WHERE leader_device_id = ?').get(deviceId);
          if (wall) {
            const candidates = await db.prepare(`
              SELECT vwd.device_id FROM video_wall_devices vwd
              JOIN devices d ON d.id = vwd.device_id
              WHERE vwd.wall_id = ? AND d.status = 'online' AND vwd.device_id != ?
              ORDER BY vwd.grid_row, vwd.grid_col LIMIT 1
            `).all(wall.id, deviceId);
            const newLeader = candidates[0]?.device_id || null;
            await db.prepare('UPDATE video_walls SET leader_device_id = ? WHERE id = ?').run(newLeader, wall.id);
            const members = await db.prepare('SELECT device_id FROM video_wall_devices WHERE wall_id = ?').all(wall.id);
            for (const m of members) {
              if (m.device_id !== deviceId) {
                await commandQueue.queueOrEmitPlaylistUpdate(deviceNs, m.device_id, buildPlaylistPayload);
              }
            }
          }
        } catch (e) { console.error('Wall leader reassign failed:', e.message); }

        // Save last screenshot to disk as offline snapshot
        const lastB64 = lastScreenshots[deviceId];
        if (lastB64) {
          try {
            const filename = `${deviceId}_latest.jpg`;
            const buffer = Buffer.from(lastB64, 'base64');
            fs.writeFileSync(path.join(config.screenshotsDir, filename), buffer);
            const existing = await db.prepare('SELECT id FROM screenshots WHERE device_id = ?').get(deviceId);
            if (existing) {
              await db.prepare('UPDATE screenshots SET filepath = ?, captured_at = UNIX_TIMESTAMP() WHERE device_id = ?').run(filename, deviceId);
            } else {
              await db.prepare('INSERT INTO screenshots (device_id, filepath) VALUES (?, ?)').run(deviceId, filename);
            }
          } catch (e) {
            console.error('Failed to save offline screenshot:', e.message);
          }
          delete lastScreenshots[deviceId];
        }
      }
    });
  });

  return deviceNs;
};

// #146 test hooks — read-only views of the internal offline-timer / eviction state,
// so the cause-1 re-arm race (evicted socket arming an offline timer for a
// just-reconnected device) is test-PROVEN, not just correct-by-construction. Prefixed
// `__` and never used by production code.
module.exports.__hasPendingOffline = (deviceId) => pendingOfflines.has(deviceId);
module.exports.__pendingOfflineCount = () => pendingOfflines.size;
module.exports.__evictedSize = () => evictedSockets.size;
module.exports.__resetTimers = () => {
  for (const t of pendingOfflines.values()) clearTimeout(t);
  pendingOfflines.clear();
  evictedSockets.clear();
};

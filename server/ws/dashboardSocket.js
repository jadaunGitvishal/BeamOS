const heartbeat = require('../services/heartbeat');
const { sessionUser } = require('../middleware/auth');
const { can } = require('../lib/workspace-permissions');
const { db } = require('../db/database');
const { accessContext, accessibleWorkspaceIds } = require('../lib/tenancy');
const { workspaceRoom } = require('../lib/socket-rooms');
const { protectSocket, bail } = require('../lib/safe-socket');
const { LOCKDOWN_COMMANDS, SOCKET_COMMANDS } = require('../lib/device-commands');
const { auditOrWarn, getSocketClientIp } = require('../services/activity');

// Phase 2.3: workspace-scoped socket rooms + per-command permission gates.
// Replaces the previous flat dashboardNs.emit broadcast (which leaked every
// device's status/screenshot/playback events to every connected dashboard)
// and the legacy admin/superadmin role bypass (dead code post-Phase-1
// rename - admin -> user, superadmin -> platform_admin).
//
// On connect: enumerate the user's accessible workspace_ids and socket.join
// a room per workspace. Outbound broadcasts route via dashboardNs.to(room).
// Inbound commands check permission against the target device's workspace.

// Permission gate for inbound socket commands. Read tier = workspace_viewer+;
// write tier = workspace_editor+. Platform_admin and org_owner/admin always
// pass via actingAs. Returns the access context, or null when refused.
async function canActOnDevice(socket, deviceId, tier /* 'read' | 'write' */) {
  const device = await db.prepare('SELECT workspace_id FROM devices WHERE id = ?').get(deviceId);
  if (!device || !device.workspace_id) return null;
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(device.workspace_id);
  if (!ws) return null;
  const ctx = await accessContext(socket.userId, socket.userRole, ws);
  if (!ctx) return null;
  // read: anyone in the workspace. write: Ref 7, the devices.control permission.
  return tier === 'read' || can(ctx, 'devices.control') ? ctx : null;
}

module.exports = function setupDashboardSocket(io) {
  const dashboardNs = io.of('/dashboard');
  const deviceNs = io.of('/device');

  dashboardNs.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));
    // Ref 5/8: refuse a deactivated user's socket at handshake. An ALREADY-connected
    // socket is closed at deactivation time instead (lib/user-deactivation.js ->
    // disconnectUserSockets), since this middleware only runs once per connection.
    // Ref 7: the platform role comes from the DB, not the token (sessionUser).
    // The session rule (lib/session-policy.js) applies here as on HTTP; a refused
    // session gets the error 'SSO_REQUIRED' or 'SESSION_ENDED' so the client signs out. The claims are
    // kept so the rule can be re-checked on an open socket (closeRefusedSockets).
    let session;
    try {
      session = await sessionUser(token, { ip: getSocketClientIp(socket) });
    } catch {
      return next(new Error('Authentication unavailable'));
    }
    if (!session.user) return next(new Error(['SSO_REQUIRED', 'SESSION_ENDED'].includes(session.code) ? session.code : 'Invalid token'));
    socket.userId = session.user.id;
    socket.userRole = session.user.role;
    socket.sessionClaims = session.claims;
    next();
  });

  dashboardNs.on('connection', async (socket) => {
    // #146: same per-connection fail-fast as the device namespace — a throwing
    // dashboard handler disconnects only that client, never crashes the server.
    // Must run before ANY socket.on() below — it wraps socket.on itself, so a
    // listener registered before this call would bypass the protection entirely.
    protectSocket(socket, () => socket.userId);

    // Ref 35 Stage C follow-up: these listeners used to be registered AFTER the
    // `await accessibleWorkspaceIds(...)` below. That await is a real DB query, and a
    // client's 'connect' event fires as soon as the transport handshake completes —
    // independent of how long this async handler body takes to run. A client that
    // emits a dashboard:* event immediately on 'connect' could beat the server to
    // registering these listeners: socket.io has no handler to invoke yet, so the
    // event (and any ack) is silently dropped with no error, just a timed-out ack.
    // Reproduced live: with the DB query artificially slowed (simulating a cold
    // connection-pool member after inactivity, which is what made this bite in real
    // testing), an immediate-on-connect emit reliably timed out against the old
    // ordering and reliably succeeds against this one.
    //
    // None of these handlers need `wsIds` — they resolve their own permissions via
    // canActOnDevice() per call — so registration has no real dependency on the
    // workspace lookup below. Only the room-join genuinely needs it, so that (and
    // only that) stays after the await. Registration and readiness are different
    // concerns; conflating them was the bug.
    socket.on('dashboard:request-screenshot', async (data) => {
      const { device_id } = data;
      if (!await canActOnDevice(socket, device_id, 'read')) return;
      const conn = heartbeat.getConnection(device_id);
      if (conn) deviceNs.to(device_id).emit('device:screenshot-request', {});
    });

    socket.on('dashboard:remote-touch', async (data) => {
      const { device_id, x, y, action } = data;
      if (!await canActOnDevice(socket, device_id, 'write')) return;
      deviceNs.to(device_id).emit('device:remote-touch', { x, y, action });
    });

    socket.on('dashboard:remote-key', async (data) => {
      const { device_id, keycode } = data;
      if (!await canActOnDevice(socket, device_id, 'write')) return;
      console.log(`Remote key: ${keycode} -> ${device_id}`);
      deviceNs.to(device_id).emit('device:remote-key', { keycode });
    });

    socket.on('dashboard:remote-start', async (data) => {
      const { device_id } = data;
      if (!await canActOnDevice(socket, device_id, 'write')) return;
      const room = deviceNs.adapter.rooms.get(device_id);
      console.log(`Remote start for ${device_id}, room has ${room?.size || 0} socket(s)`);
      deviceNs.to(device_id).emit('device:remote-start', {});
      console.log(`Remote session started for device ${device_id}`);
    });

    socket.on('dashboard:remote-stop', async (data) => {
      const { device_id } = data;
      if (!await canActOnDevice(socket, device_id, 'write')) return;
      deviceNs.to(device_id).emit('device:remote-stop', {});
      console.log(`Remote session stopped for device ${device_id}`);
    });

    socket.on('dashboard:device-command', async (data, ack) => {
      const { device_id, type, payload } = data;
      const access = await canActOnDevice(socket, device_id, 'write');
      if (!access) {
        if (typeof ack === 'function') ack({ delivered: false, reason: 'forbidden' });
        return;
      }
      // Command-type allowlist, checked before BOTH the online emit and the offline
      // queue. Kiosk lockdown is REST-only (POST /:id/command enforces workspace admin
      // there); anything outside the main app's socket set (SOCKET_COMMANDS) is refused.
      if (LOCKDOWN_COMMANDS.includes(type)) {
        console.warn(`[dashboard-socket] refused command from user ${socket.userId} for device ${device_id}: ${type} - lockdown commands are REST-only`);
        if (typeof ack === 'function') ack({ delivered: false, reason: 'use_rest' });
        return;
      }
      if (!SOCKET_COMMANDS.includes(type)) {
        console.warn(`[dashboard-socket] refused unsupported command from user ${socket.userId} for device ${device_id}`);
        if (typeof ack === 'function') ack({ delivered: false, reason: 'unsupported_command' });
        return;
      }
      // Phase 1B: the type and outcome only, never the payload. Fire-and-forget:
      // auditOrWarn never rejects, so a failed write can't escape this handler. The
      // device's workspace is filled in from device_id by logActivity.
      const audit = (delivered, queued) => auditOrWarn({
        userId: socket.userId, action: 'device_command_sent',
        details: `type: ${type}, via: socket, delivered: ${delivered}, queued: ${queued}`,
        target: device_id, deviceId: device_id, ipAddress: getSocketClientIp(socket), actingAs: access.actingAs,
      });
      const room = deviceNs.adapter.rooms.get(device_id);
      if (room && room.size > 0) {
        deviceNs.to(device_id).emit('device:command', { type, payload });
        console.log(`Command delivered to device ${device_id}: ${type}`);
        if (typeof ack === 'function') ack({ delivered: true });
        audit(true, false);
        return;
      }
      // Device offline at emit time. Try to queue (lazy require so reverting
      // the queue commit doesn't break this commit - MODULE_NOT_FOUND on the
      // first try gets cached by Node's module loader, giving consistent
      // queued=false behavior on every subsequent call).
      let queued = false;
      try {
        const queue = require('../lib/command-queue');
        queued = queue.queueCommand(device_id, type, payload);
      } catch (e) { /* command-queue module absent; fall through to lost */ }
      console.log(`Command for offline device ${device_id}: ${type} (queued=${queued})`);
      if (typeof ack === 'function') ack({ delivered: false, queued, reason: 'offline' });
      audit(false, queued);
    });

    socket.on('disconnect', () => {
      console.log(`Dashboard client disconnected: ${socket.id}`);
    });

    // Note on workspace-switch lifecycle: the switcher (Phase 3 MVP) calls
    // window.location.reload() after switching, which forces a new socket
    // connection with fresh JWT claims. So workspace memberships are
    // re-evaluated at connect time and we don't need to re-evaluate per-emit.
    //
    // This is the only part of connection setup that genuinely needs
    // accessibleWorkspaceIds()'s result, so it's the only part still gated on the
    // await - the listener registrations above no longer wait on it.
    //
    // This await is NOT inside a socket.on handler, so protectSocket can't see it: a
    // failed lookup (a DB error) used to escape as an unhandledRejection, which
    // server.js treats as fatal - one dashboard connect could take the whole server
    // down. Same per-connection fail-fast as every handler above instead: log, tell
    // the socket (server:error), disconnect just this socket.
    try {
      const wsIds = await accessibleWorkspaceIds(socket.userId, socket.userRole);
      for (const wsId of wsIds) socket.join(workspaceRoom(wsId));
      console.log(`Dashboard client connected: ${socket.id} (user: ${socket.userId}, rooms: ${wsIds.length})`);
    } catch (e) {
      bail(socket, 'connection', e, () => socket.userId);
    }
  });

  return dashboardNs;
};


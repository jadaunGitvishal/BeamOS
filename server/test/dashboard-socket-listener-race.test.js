'use strict';

// Found during Ref 35 Stage C testing: ws/dashboardSocket.js used to register every
// socket.on('dashboard:*', ...) listener AFTER `await accessibleWorkspaceIds(...)` (a
// real DB query) in the connection handler. A client's 'connect' event fires as soon as
// the transport handshake completes, independent of how long that async setup takes -
// so a client emitting a dashboard:* event immediately on 'connect' could beat the
// server to registering listeners. socket.io has no handler to invoke at that point, so
// the event (and any ack) is silently dropped: no error, just a timed-out ack.
//
// This bit in practice as an intermittent, hard-to-explain timeout on the FIRST
// dashboard:device-command after a period of inactivity (a cold MySQL pool connection
// widens the race window), succeeding immediately on retry. Reproduced here with a
// controllable artificial delay standing in for that cold-query latency, so the test
// doesn't depend on real DB timing to be reliable.
//
// Fix: listener registration no longer waits on accessibleWorkspaceIds() at all - none
// of the handlers use its result (they resolve permissions per-call via
// canActOnDevice()). Only the room-join genuinely needs it, so only that stays gated on
// the await.
//
// The REAL ws/dashboardSocket.js + lib/tenancy against the REAL MySQL test DB
// (beamos_test via npm test). The only test seam is the delay: the real
// accessibleWorkspaceIds is wrapped (before dashboardSocket.js loads and destructures
// it) to wait `accessibleWorkspacesDelayMs` and then run the real query. The user acts
// on the device as its org's owner (real accessContext -> actingAs). Fixtures are
// test-owned (dsr- prefix, generated ids) and removed in after().

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const http = require('node:http');
const { Server } = require('socket.io');
const ioClient = require('socket.io-client');
const { db } = require('../db/database');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `dsr-${randTag()}`;
const ID = { user: `${P}-u-1`, org: `${P}-org`, ws: `${P}-ws-1`, dev: `${P}-dev-1` };

test.before(async () => {
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await insertUser(db, { id: ID.user, email: `${ID.user}@test.local`, name: ID.user, password_hash: null, auth_provider: 'local', role: 'user' });
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')", ID.org, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'WS One');
  await run('INSERT INTO devices (id, workspace_id) VALUES (?, ?)', ID.dev, ID.ws);
});

// Controllable delay standing in for a cold MySQL pool connection's added latency on
// the first query after inactivity - the real-world condition that widened this race.
// Each call is tracked until it settles: the server's connection handler is still
// waiting on a delayed lookup after the client has its ack, and after() must let those
// real queries finish before it closes the pool.
let accessibleWorkspacesDelayMs = 0;
const pendingWorkspaceLookups = new Set();
const tenancy = require('../lib/tenancy');
const realAccessibleWorkspaceIds = tenancy.accessibleWorkspaceIds;
tenancy.accessibleWorkspaceIds = (...args) => {
  const delayMs = accessibleWorkspacesDelayMs;
  const p = (async () => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return realAccessibleWorkspaceIds(...args);
  })();
  pendingWorkspaceLookups.add(p);
  p.then(() => pendingWorkspaceLookups.delete(p), () => pendingWorkspaceLookups.delete(p));
  return p;
};

const { generateToken } = require('../middleware/auth');
const setupDashboardSocket = require('../ws/dashboardSocket');

let httpServer, io, base, deviceSocket;

test.before(async () => {
  httpServer = http.createServer();
  io = new Server(httpServer);
  setupDashboardSocket(io);
  // Minimal /device namespace: a fake device socket joins its own device_id room,
  // exactly like the real ws/deviceSocket.js (socket.join(device_id)), so
  // dashboard:device-command takes the "online, deliver immediately" branch.
  io.of('/device').on('connection', (socket) => {
    socket.on('register', (deviceId) => socket.join(deviceId));
  });
  await new Promise((r) => httpServer.listen(0, r));
  base = `http://127.0.0.1:${httpServer.address().port}`;

  deviceSocket = ioClient(`${base}/device`, { transports: ['websocket'], reconnection: false, forceNew: true });
  await new Promise((r) => deviceSocket.on('connect', r));
  deviceSocket.emit('register', ID.dev);
  await new Promise((r) => setTimeout(r, 100));
});

test.after(async () => {
  try { deviceSocket.close(); } catch { /* */ }
  try { await new Promise((r) => io.close(r)); } catch { /* */ }
  try { httpServer.close(); } catch { /* */ }
  await Promise.allSettled([...pendingWorkspaceLookups]); // delayed real lookups still in flight
  try { await cleanupUsers(db, [ID.user]); } finally { await db.close(); }
});

const token = () => generateToken({ id: ID.user, email: `${ID.user}@test.local`, role: 'user' }, ID.ws);

// Emits dashboard:device-command SYNCHRONOUSLY inside the 'connect' handler - the exact
// technique that surfaced the real race (a real dashboard command sent right after the
// socket connects, same as a script/page that doesn't wait for anything after connect).
function emitImmediatelyOnConnect(deviceId, type) {
  return new Promise((resolve) => {
    const sock = ioClient(`${base}/dashboard`, { auth: { token: token() }, transports: ['websocket'], reconnection: false, forceNew: true });
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; sock.close(); resolve(result); } };
    sock.on('connect', () => {
      sock.emit('dashboard:device-command', { device_id: deviceId, type, payload: {} }, (ack) => finish({ timedOut: false, ack }));
      setTimeout(() => finish({ timedOut: true, ack: null }), 2000);
    });
    sock.on('connect_error', (e) => finish({ timedOut: true, error: e.message }));
  });
}

test('regression: dashboard:device-command emitted immediately on connect is NOT dropped, even with a slow accessibleWorkspaceIds()', async () => {
  accessibleWorkspacesDelayMs = 300; // stands in for a cold DB connection after inactivity
  const result = await emitImmediatelyOnConnect(ID.dev, 'screen_on');
  accessibleWorkspacesDelayMs = 0;
  assert.equal(result.timedOut, false, 'the event must not be silently dropped');
  assert.deepEqual(result.ack, { delivered: true }, 'a real device online in its room gets a real delivered ack');
});

test('regression: still correct with an even larger delay (registration has NO dependency on it at all)', async () => {
  accessibleWorkspacesDelayMs = 1500;
  const result = await emitImmediatelyOnConnect(ID.dev, 'screen_on');
  accessibleWorkspacesDelayMs = 0;
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.ack, { delivered: true });
});

test('sanity: the normal (zero-delay) fast path still works', async () => {
  const result = await emitImmediatelyOnConnect(ID.dev, 'screen_on');
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.ack, { delivered: true });
});

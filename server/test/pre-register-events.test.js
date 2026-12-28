'use strict';

// Events that reach the server before device:register has finished on that socket. They used
// to be answered with device:auth-error, on which the Android app clears its credentials and
// cached playlist: a display reconnecting with a heartbeat or a queued play event in flight
// unpaired itself. They must be ignored without an auth-error; a play event acks ok:false so
// it stays in the player's queue.
//
// The server runs with test/helpers/slow-query.js preloaded: the token check inside
// device:register takes SLOW_MS, so the events really arrive while it is still running.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const ioClient = require('socket.io-client');
const { db } = require('../db/database');
const { cleanupDevices } = require('./helpers/disposable');
const { startServer } = require('./helpers/spawn-server');

const SLOW_MS = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deviceIds = [];
const sockets = [];
let srv;

before(async () => {
  srv = await startServer({
    name: 'pre-register-events',
    nodeArgs: ['--require', path.join(__dirname, 'helpers', 'slow-query.js')],
    env: { SLOW_QUERY_SQL: 'SELECT device_token FROM devices WHERE id = ?', SLOW_QUERY_MS: String(SLOW_MS) },
  });
});
after(async () => {
  for (const s of sockets) { try { s.close(); } catch { /* */ } }
  if (srv) await srv.stop();
  try {
    for (const id of deviceIds) await db.prepare('DELETE FROM play_logs WHERE device_id = ?').run(id);
    await cleanupDevices(db, deviceIds);
  } finally {
    await db.close();
  }
});

async function connect() {
  const s = ioClient(`${srv.base}/device`, { transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  s.got = { authErrors: [], registered: [], disconnected: false };
  s.on('device:auth-error', (e) => s.got.authErrors.push(e));
  s.on('device:registered', (d) => s.got.registered.push(d));
  s.on('disconnect', () => { s.got.disconnected = true; });
  await new Promise((resolve, reject) => { s.on('connect', resolve); s.on('connect_error', reject); });
  return s;
}
async function until(cond, ms, what) {
  const end = Date.now() + ms;
  while (!cond()) { assert.ok(Date.now() < end, `timed out: ${what}`); await sleep(25); }
}
const play = (s, id, sessionId) => new Promise((resolve) => {
  s.emit('device:play-event', { device_id: id, event: 'play_start', session_id: sessionId, content_name: 'x', started_at: Date.now() - 60000 }, resolve);
  setTimeout(() => resolve('no ack'), 3000);
});
// Everything an installed player may send as soon as its socket is connected.
function sendEverything(s, id) {
  s.emit('device:heartbeat', { device_id: id, telemetry: { uptime_seconds: 1 } });
  s.emit('device:log', { device_id: id, tag: 't', level: 'i', message: 'm' });
  s.emit('device:content-ack', { device_id: id, content_id: 'c', status: 'ready' });
  s.emit('device:playback-state', { device_id: id, current_content_id: 'c', position_sec: 0 });
  s.emit('device:report-event', { device_id: id, event_type: 'playlist_resumed' });
  s.emit('device:ota-status', { device_id: id, ota_status: 'none' });
  s.emit('device:network-usage', { device_id: id, date: '2026-01-01', bytes_received: 1, bytes_sent: 1 });
  s.emit('device:screenshot', { device_id: id, image_b64: 'AAAA' });
  s.emit('wall:sync', { wall_id: 'w', current_index: 0 });
  s.emit('wall:sync-request', { wall_id: 'w' });
}
async function provision() {
  const s = await connect();
  s.emit('device:register', { pairing_code: String(crypto.randomInt(100000, 1000000)) });
  await until(() => s.got.registered.length, 5000, 'provisioned');
  const { device_id: id, device_token: token } = s.got.registered[0];
  deviceIds.push(id);
  s.close();
  return { id, token };
}

test('events sent while device:register is still running: no auth-error, and the display registers', async () => {
  const d = await provision();
  await sleep(3000); // past the session-settle window, like a real reconnect
  const s = await connect();
  s.emit('device:register', { device_id: d.id, device_token: d.token, device_info: {} });
  sendEverything(s, d.id);
  const sid = crypto.randomUUID();
  assert.deepEqual(await play(s, d.id, sid), { ok: false }, 'the play event stays queued on the player');
  assert.equal(s.got.registered.length, 0, 'register was still running');
  assert.match(srv.output(), /\[slow-query\] delaying/, 'the delay fired');

  await until(() => s.got.registered.length, 5000, 'registered on the same connection');
  assert.equal(s.got.registered[0].device_id, d.id);
  assert.deepEqual(s.got.authErrors, []);
  assert.equal(s.got.disconnected, false);

  // The queued event is sent again after registering, and is now stored once.
  assert.deepEqual(await play(s, d.id, sid), { ok: true });
  const n = await db.prepare('SELECT COUNT(*) AS n FROM play_logs WHERE session_id = ?').get(sid);
  assert.equal(Number(n.n), 1);
});

test('events on a connection that never registered are ignored without an auth-error', async () => {
  const s = await connect();
  sendEverything(s, 'some-device');
  assert.deepEqual(await play(s, 'some-device', crypto.randomUUID()), { ok: false });
  await sleep(200);
  assert.deepEqual(s.got.authErrors, []);
  assert.equal(s.got.disconnected, false);
});

test('a wrong token is still rejected, with a code that says so', async () => {
  const d = await provision();
  const s = await connect();
  s.emit('device:register', { device_id: d.id, device_token: 'wrong', device_info: {} });
  await until(() => s.got.authErrors.length, 8000, 'auth-error');
  assert.equal(s.got.authErrors[0].code, 'invalid_token');
  assert.equal(s.got.registered.length, 0);
});

// Ref 53: the space a display's stored content takes, from its telemetry.
test('content_cache_mb is stored; not reported (older app) or not a number stays NULL', async () => {
  const s = await connect();
  s.emit('device:register', { pairing_code: String(crypto.randomInt(100000, 1000000)) });
  await until(() => s.got.registered.length, 5000, 'provisioned');
  const id = s.got.registered[0].device_id;
  deviceIds.push(id);
  const rows = () => db.prepare('SELECT storage_free_mb, content_cache_mb FROM device_telemetry WHERE device_id = ? ORDER BY id').all(id);
  const sent = [{ content_cache_mb: 812 }, { content_cache_mb: 0 }, {}, { content_cache_mb: 'x' }, { content_cache_mb: -1 }];
  for (const [i, t] of sent.entries()) {
    s.emit('device:heartbeat', { device_id: id, telemetry: { storage_free_mb: 100 + i, ...t } });
    const end = Date.now() + 5000;
    while ((await rows()).length <= i) { assert.ok(Date.now() < end, 'telemetry stored'); await sleep(25); }
  }
  assert.deepEqual((await rows()).map((r) => r.content_cache_mb), [812, 0, null, null, null]);
});

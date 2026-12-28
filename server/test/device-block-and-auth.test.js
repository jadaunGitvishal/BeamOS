'use strict';

// #143 (highest-priority) — auth short-circuit fix + operator kill switch.
//   - A provisioned device whose token is NULLed is now REJECTED (Bold 75c2a08a:
//     nulling the token used to RE-PROVISION the device instead of locking it out).
//   - A `blocked=1` device is refused at the first register gate (the enforceable
//     kill switch), settable by DIRECT DB edit while the server runs (no restart).
//   - First pairing (token-less, no device_id) and normal auth still work.
// Direct DB edits below mimic the operator hand-editing the database during an outage.
// Server via test/helpers/spawn-server.js (fresh port).
//
// Spawns a REAL server.js subprocess (genuine socket.io connection lifecycle + live
// process state — not something an in-process mock can fake) against the real MySQL
// database (test/helpers/disposable.js's cleanup discipline; no flat-file SQLite —
// that path stopped existing when server.js migrated off it).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ioClient = require('socket.io-client');
const { db } = require('../db/database');
const { cleanupDevices } = require('./helpers/disposable');
const { startServer } = require('./helpers/spawn-server');

let srv, BASE;
const created = { deviceIds: [] };

before(async () => {
  srv = await startServer({ name: 'device-block-and-auth' });
  BASE = srv.base;
});
after(async () => {
  if (srv) await srv.stop();
  // Devices provisioned here via a bare pairing_code (no claiming user/workspace)
  // don't cascade from anything - delete by the exact ids this file created.
  await cleanupDevices(db, created.deviceIds);
  await db.close();
});

// Operator's direct hand-edit of the database while the server is running (no
// restart) — the real async db module, same connection the server itself uses.
async function dbEdit(sql, ...params) { return (await db.prepare(sql).run(...params)).changes; }

function register(payload) {
  return new Promise((resolve) => {
    const sock = ioClient(`${BASE}/device`, { transports: ['websocket'], reconnection: false, forceNew: true });
    const got = { registered: false, authError: false, errorMsg: null, errorCode: null, playlist: false, newId: null, newToken: null };
    const finish = () => { try { sock.close(); } catch { /* */ } resolve(got); };
    sock.on('connect', () => sock.emit('device:register', payload));
    sock.on('device:registered', (d) => { got.registered = true; got.newId = d.device_id; got.newToken = d.device_token; setTimeout(finish, 250); });
    sock.on('device:playlist-update', () => { got.playlist = true; });
    sock.on('device:auth-error', (e) => { got.authError = true; got.errorMsg = e && e.error; got.errorCode = e && e.code; finish(); });
    setTimeout(finish, 4000);
  });
}
async function provision() {
  const g = await register({ pairing_code: String(crypto.randomInt(100000, 1000000)) });
  if (g.registered) created.deviceIds.push(g.newId);
  return g.registered ? { id: g.newId, token: g.newToken } : null;
}

test('#143 repro: a provisioned device whose token is NULLed is REJECTED (was: re-provisioned)', async () => {
  const dev = await provision();
  assert.ok(dev && dev.token, 'provisioned with a token');
  assert.equal(await dbEdit('UPDATE devices SET device_token = NULL WHERE id = ?', dev.id), 1, 'operator nulled the token');
  const got = await register({ device_id: dev.id, device_token: dev.token, device_info: { app_version: 'test' } });
  assert.ok(got.authError, 'null-token device is rejected (auth-error)');
  assert.equal(got.errorCode, 'invalid_token');
  assert.ok(!got.registered, 'and must NOT register / re-provision');
});

test('kill switch: blocked=1 refuses at the first gate (no register, no playlist)', async () => {
  const dev = await provision();
  assert.equal(await dbEdit('UPDATE devices SET blocked = 1 WHERE id = ?', dev.id), 1, 'operator blocked the device');
  // no server restart — the block takes effect on the very next reconnect
  const got = await register({ device_id: dev.id, device_token: dev.token, device_info: { app_version: 'test' } });
  assert.ok(got.authError && got.errorMsg === 'Device blocked', 'refused with Device blocked');
  assert.equal(got.errorCode, 'device_blocked');
  assert.ok(!got.registered, 'no register');
  assert.ok(!got.playlist, 'no playlist build (refused at the first gate)');
});

test('unblocking (blocked=0) lets the same device connect again', async () => {
  const dev = await provision();
  await dbEdit('UPDATE devices SET blocked = 1 WHERE id = ?', dev.id);
  let got = await register({ device_id: dev.id, device_token: dev.token, device_info: {} });
  assert.ok(!got.registered, 'blocked first');
  await dbEdit('UPDATE devices SET blocked = 0 WHERE id = ?', dev.id);
  got = await register({ device_id: dev.id, device_token: dev.token, device_info: {} });
  assert.ok(got.registered, 'unblocked -> connects normally again');
});

test('the pairing/provisioning seam still works: a NEW token-less device first-pairs', async () => {
  const got = await register({ pairing_code: String(crypto.randomInt(100000, 1000000)) });
  if (got.registered) created.deviceIds.push(got.newId);
  assert.ok(got.registered, 'first pairing (no device_id) still succeeds');
  assert.ok(got.newId && got.newToken, 'a fresh device_id + token are issued');
});

test('no regression: a normal device with a valid token registers + gets its playlist', async () => {
  const dev = await provision();
  const got = await register({ device_id: dev.id, device_token: dev.token, device_info: { app_version: 'test' } });
  assert.ok(got.registered, 'valid token registers');
  assert.ok(got.playlist, 'and receives its playlist');
  assert.ok(!got.authError, 'no auth error');
});

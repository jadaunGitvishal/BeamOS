'use strict';

// Web player: what may be sent when, and what a device:auth-error means
// (server/lib/player-registration.js, loaded by server/player/index.html).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { create, isRejection, retryDelayMs } = require('../lib/player-registration');

function harness() {
  const h = { registers: 0, reopens: 0, rejected: [], timers: new Map(), n: 0 };
  h.reg = create({
    register: () => { h.registers++; },
    reopen: () => { h.reopens++; },
    onRejected: (d) => h.rejected.push(d),
    setTimer: (fn, ms) => { h.timers.set(++h.n, { fn, ms }); return h.n; },
    clearTimer: (t) => h.timers.delete(t),
  });
  h.fire = () => { const [[id, t]] = h.timers; h.timers.delete(id); t.fn(); return t.ms; };
  return h;
}

test('nothing may be sent until device:registered, again on every reconnect', () => {
  const h = harness();
  assert.equal(h.reg.canSend(), false);
  h.reg.connected();
  assert.equal(h.registers, 1);
  assert.equal(h.reg.canSend(), false);
  h.reg.registered();
  assert.equal(h.reg.canSend(), true);
  h.reg.disconnected('transport close');
  assert.equal(h.reg.canSend(), false);
  assert.equal(h.timers.size, 0, 'Socket.IO reconnects by itself');
  h.reg.connected();
  assert.equal(h.reg.canSend(), false, 'the new connection has not registered yet');
});

test('only a real rejection counts as one; unknown and old-server errors are temporary', () => {
  for (const code of ['invalid_token', 'device_blocked']) assert.equal(isRejection({ code, error: 'x' }), true, code);
  for (const code of ['registration_failed', 'recently_active', 'something_new']) assert.equal(isRejection({ code, error: 'x' }), false, code);
  assert.equal(isRejection({ error: 'Invalid device token' }), true);
  assert.equal(isRejection({ error: 'Device blocked' }), true);
  assert.equal(isRejection({ error: 'Not authenticated. Send device:register first.' }), false);
  assert.equal(isRejection(undefined), false);
});

test('a temporary refusal keeps the credentials and registers again with a growing delay', () => {
  const h = harness();
  h.reg.connected();
  h.reg.authError({ code: 'registration_failed' });
  assert.deepEqual(h.rejected, []);
  assert.equal(h.registers, 1, 'not at once');
  assert.equal(h.fire(), 5000);
  assert.equal(h.registers, 2);
  h.reg.authError({ code: 'registration_failed' });
  assert.equal(h.fire(), 10000);
  h.reg.registered();
  h.reg.authError({ code: 'registration_failed' });
  assert.equal(h.fire(), 5000, 'a success starts the delays again');
  assert.equal(retryDelayMs(50), 60000);
});

test('a rejection is reported once and not retried; a lost connection drops the retry', () => {
  const h = harness();
  h.reg.connected();
  h.reg.registered();
  h.reg.authError({ code: 'invalid_token' });
  assert.equal(h.rejected.length, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.reg.canSend(), false);
  h.reg.connected();
  h.reg.authError({ code: 'recently_active' });
  h.reg.disconnected('transport close');
  assert.equal(h.timers.size, 0);
});

test('a connection closed by the server is reopened, but not after a rejection or removal', () => {
  const h = harness();
  h.reg.connected();
  h.reg.disconnected('io server disconnect');
  assert.equal(h.reopens, 0);
  assert.equal(h.fire(), 30000);
  assert.equal(h.reopens, 1);
  h.reg.connected();
  h.reg.authError({ code: 'device_blocked' });
  h.reg.disconnected('io server disconnect');
  assert.equal(h.timers.size, 0);
  h.reg.connected();
  h.reg.ended();
  h.reg.disconnected('io server disconnect');
  assert.equal(h.timers.size, 0);
});

test('player page: every send except device:register sits behind canSend()', () => {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'player', 'index.html'), 'utf8').split(/\r?\n/);
  let sends = 0;
  lines.forEach((l, i) => {
    const m = l.match(/socket\.emit\("([^"]+)"/);
    if (!m || m[1] === 'device:register') return;
    sends++;
    // The guard is at the top of the sending function, or on the if around the send.
    const before = lines.slice(Math.max(0, i - 32), i).join('\n');
    assert.match(before, /canSend\(\)/, `${m[1]} at line ${i + 1}`);
  });
  assert.ok(sends >= 8, `found the sends (${sends})`);
});

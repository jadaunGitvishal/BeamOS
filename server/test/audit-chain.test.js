'use strict';

// The shared audit-chain check itself (test/helpers/audit-chain.js). No database.

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertChain, findChain } = require('./helpers/audit-chain');

const s = (from, to) => ({ from, to });

test('assertChain: order-independent - the exact CI rows the old greedy check rejected pass', () => {
  // From a CI run of org-access-audit-rows: every change present, but "none" recurs and
  // the first-match walk went none -> 30 -> none -> 120 -> 60 and dead-ended.
  const steps = [s('none', '30'), s('30', 'none'), s('30', 'none'), s('90', '30'), s('none', '120'), s('120', '60'), s('none', '90')];
  assertChain(steps, 'none', '60');
  assert.deepEqual(findChain(steps, 'none', '60'), ['none', '30', 'none', '90', '30', 'none', '120', '60']);
});

test('assertChain: no changes passes only when start is the final value', () => {
  assertChain([], 'none', 'none');
  assert.throws(() => assertChain([], 'none', '30'), /don't chain/);
});

test('assertChain: rejects a lost change (two changes from the same stale "before")', () => {
  assert.throws(() => assertChain([s('none', '30'), s('30', '60'), s('30', '90')], 'none', '90'), /don't chain/);
});

test('assertChain: rejects a chain that does not end at the stored value', () => {
  assert.throws(() => assertChain([s('none', '30'), s('30', '60')], 'none', '30'), /don't chain/);
});

test('assertChain: the optional label prefixes the failure message', () => {
  assert.throws(() => assertChain([s('a', 'b')], 'a', 'c', 'target: x@y'), /target: x@y: the recorded changes/);
});

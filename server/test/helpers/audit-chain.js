'use strict';

// Shared check for the concurrency audit tests: N concurrent changes to one value, each
// recorded as an audit row "before -> after" with "before" read under a row lock. The
// recorded steps must chain from `start` to `final` (the value actually stored) using
// every step exactly once - i.e. no change was lost and none was recorded twice.
//
// Row ids follow the order the audit writes landed (in-transaction rows at commit,
// after-commit rows later), not the order the changes applied, so the chain is found by
// value. Searched with backtracking, NOT by taking the first step whose "from" matches:
// a value can recur (none -> 30 -> none -> 90 ...), and a greedy pick can follow the
// wrong branch and dead-end on a complete, correct chain (an intermittent CI failure in
// org-access-audit-rows). A lost change - two steps from the same stale "before" - has
// no complete order, so it still fails. Tested in test/audit-chain.test.js.

const assert = require('node:assert/strict');

// Returns the chain of values [start, ..., final] using every step once, or null.
function findChain(steps, start, final) {
  if (!steps.length) return start === final ? [start] : null;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].from !== start) continue;
    const rest = findChain(steps.filter((_, j) => j !== i), steps[i].to, final);
    if (rest) return [start, ...rest];
  }
  return null;
}

// steps: [{ from, to }]. label (optional) prefixes the failure message, e.g. which target.
function assertChain(steps, start, final, label) {
  assert.ok(findChain(steps, start, final),
    `${label ? `${label}: ` : ''}the recorded changes don't chain from "${start}" to "${final}" using every change once: ${JSON.stringify(steps)}`);
}

module.exports = { findChain, assertChain };

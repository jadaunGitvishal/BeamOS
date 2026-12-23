'use strict';

// A unique, valid mobile number for test accounts. POST /api/auth/register and
// POST /api/admin/users require one, and users.phone is UNIQUE, so every created
// account gets its own. Country code +999 is not assigned to any country, so these
// numbers never belong to a real subscriber; 11 random digits keep collisions with
// leftover rows from other test files negligible.

const crypto = require('node:crypto');

const used = new Set();

function testPhone() {
  for (;;) {
    const n = '+999' + String(crypto.randomInt(0, 1e11)).padStart(11, '0');
    if (!used.has(n)) { used.add(n); return n; }
  }
}

module.exports = { testPhone };

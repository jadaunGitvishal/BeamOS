'use strict';

// /uploads/content/<file> is what the web player and Android zones load. A file that is
// not there (deleted, or replaced and past its grace period) must be a 404, not the
// app's HTML page with status 200: otherwise a player can't tell it is missing, and the
// 30-day "immutable" cache header set for media would be kept on that HTML.
// Spawns the real server.js (the static mount lives there), with its own uploads dir.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./helpers/spawn-server');

let srv;
let dir;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-missing-'));
  fs.mkdirSync(path.join(dir, 'content'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'content', 'present.png'), Buffer.from('not really a png'));
  srv = await startServer({ name: 'uploads-missing-file', env: { UPLOADS_DIR: dir } });
});

after(async () => {
  if (srv) await srv.stop();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('a file that exists is served with the long media cache header', async () => {
  const res = await fetch(`${srv.base}/uploads/content/present.png`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /immutable/);
  assert.equal(await res.text(), 'not really a png');
});

test('a missing file is a 404 that is not cached, not the app page', async () => {
  const res = await fetch(`${srv.base}/uploads/content/5f0c1d2e-0000-4000-8000-000000000000.png`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await res.json(), { error: 'File not found' });
});

'use strict';

// "Replace file" (PUT /api/content/:id/replace):
//   - works straight after an upload in the same server process. On Windows, sharp's
//     file cache used to keep the uploaded image open, so the old file couldn't be
//     deleted (EPERM -> 500) until a restart. lib/sharp.js turns that cache off for
//     uploads and replacements alike.
//   - keeps the old file until the database points at the new one: if the update
//     fails, the item still has its old file and the new files are removed.
// Real router in-process against the test DB; files go to config.contentDir and are
// removed again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const config = require('../config');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `cr-${randTag()}`;
const ID = { user: `${P}-user`, org: `${P}-org`, ws: `${P}-ws` };
const made = new Set(); // file names this test may have left in contentDir
let app;
let tok;

const onDisk = (name) => !!name && fs.existsSync(path.join(config.contentDir, name));
const png = (r, g, b) => sharp({ create: { width: 64, height: 48, channels: 3, background: { r, g, b } } }).png().toBuffer();

async function send(method, p, file) {
  const fd = new FormData();
  if (file) fd.append('file', new Blob([file.buf], { type: 'image/png' }), file.name);
  const res = await fetch(`${app.base}/api/content${p}`, { method, headers: { Authorization: `Bearer ${tok}` }, body: file ? fd : undefined });
  const body = await res.json().catch(() => null);
  if (body && body.filepath) made.add(body.filepath);
  if (body && body.thumbnail_path) made.add(body.thumbnail_path);
  return { status: res.status, body };
}
const row = (id) => db.prepare('SELECT filepath, thumbnail_path, width FROM content WHERE id = ?').get(id);

test.before(async () => {
  fs.mkdirSync(config.contentDir, { recursive: true });
  app = await startInProcessApp({ only: ['/api/content'] });
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await run("INSERT INTO users (id, email, role, password_hash, auth_provider) VALUES (?, ?, 'user', NULL, 'local')", ID.user, `${P}@example.test`);
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'Workspace');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.user);
  tok = generateToken({ id: ID.user, email: `${P}@example.test`, role: 'user' }, ID.ws);
});

test.after(async () => {
  for (const name of made) { try { fs.unlinkSync(path.join(config.contentDir, name)); } catch { /* already gone */ } }
  try {
    if (app) await cleanupUsers(db, [ID.user]);
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

test('upload then replace in the same process: old file and thumbnail removed, new ones in place', async () => {
  const up = await send('POST', '', { name: 'first.png', buf: await png(0, 0, 255) });
  assert.equal(up.status, 201);
  const old = { file: up.body.filepath, thumb: up.body.thumbnail_path };
  assert.ok(onDisk(old.file) && onDisk(old.thumb), 'upload wrote the file and its thumbnail');
  assert.equal(sharp.cache().files.max, 0, 'sharp keeps no files open between calls');

  const rep = await send('PUT', `/${up.body.id}/replace`, { name: 'second.png', buf: await png(255, 128, 0) });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.notEqual(rep.body.filepath, old.file);
  assert.ok(onDisk(rep.body.filepath) && onDisk(rep.body.thumbnail_path), 'new file and thumbnail on disk');
  assert.ok(!onDisk(old.file) && !onDisk(old.thumb), 'old file and thumbnail removed');
  assert.equal((await row(up.body.id)).filepath, rep.body.filepath);

  // and the replaced item can be replaced again, and deleted, at once
  const again = await send('PUT', `/${up.body.id}/replace`, { name: 'third.png', buf: await png(0, 200, 0) });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.ok(!onDisk(rep.body.filepath), 'second file removed by the next replace');
  const del = await send('DELETE', `/${up.body.id}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.ok(!onDisk(again.body.filepath) && !onDisk(again.body.thumbnail_path), 'delete removed the files');
});

test('a failed database update keeps the old file, and removes the new one', async () => {
  const up = await send('POST', '', { name: 'keep.png', buf: await png(10, 20, 200) });
  assert.equal(up.status, 201);
  const before = await row(up.body.id);
  const filesBefore = new Set(fs.readdirSync(config.contentDir));

  const prepare = db.prepare;
  db.prepare = function (sql, ...rest) {
    if (/^\s*UPDATE content SET filepath/.test(sql)) throw new Error('simulated database failure');
    return prepare.call(this, sql, ...rest);
  };
  let rep;
  try {
    rep = await send('PUT', `/${up.body.id}/replace`, { name: 'lost.png', buf: await png(250, 0, 0) });
  } finally {
    db.prepare = prepare;
  }
  assert.equal(rep.status, 500);
  assert.deepEqual(await row(up.body.id), before, 'row unchanged');
  assert.ok(onDisk(before.filepath) && onDisk(before.thumbnail_path), 'old file and thumbnail kept');
  const added = fs.readdirSync(config.contentDir).filter((f) => !filesBefore.has(f));
  for (const f of added) made.add(f);
  assert.deepEqual(added, [], 'the new file and its thumbnail were removed');
});

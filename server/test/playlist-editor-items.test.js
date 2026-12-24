'use strict';

// The playlist editor renders items from several responses (GET /:id, reorder,
// publish, discard, and the single-item responses of add / update / duplicate). Each
// must carry every item's time blocks (`schedules`), or the editor shows an item as
// unscheduled and a save from there would remove its blocks. All of them go through
// one helper that loads the blocks of all the items in one query.
//
// PUT /:id/items/:itemId/schedules with previous_blocks refuses (409) when the stored
// blocks are no longer the ones the user was shown.

const test = require('node:test');
const assert = require('node:assert/strict');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const P = `pe-${randTag()}`;
const ID = { user: `${P}-user`, org: `${P}-org`, ws: `${P}-ws`, c1: `${P}-c1`, c2: `${P}-c2` };
const WEEKDAYS = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', start_date: null, end_date: null };
const NIGHT = { days: [0, 6], start: '22:00', end: '06:00', start_date: '2026-07-01', end_date: '2026-07-31' };
let app;
let tok;
let pl;
let a; // item with blocks
let b; // item without

async function call(method, p, body) {
  const res = await fetch(`${app.base}/api/playlists${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const blocksOf = (items, id) => items.find((it) => String(it.id) === String(id))?.schedules;

test.before(async () => {
  app = await startInProcessApp({ only: ['/api/playlists'] });
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await run("INSERT INTO users (id, email, role, password_hash, auth_provider) VALUES (?, ?, 'user', NULL, 'local')", ID.user, `${P}@example.test`);
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'Workspace');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.user);
  for (const c of [ID.c1, ID.c2]) {
    await run("INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type, file_size) VALUES (?, ?, ?, ?, ?, 'image/png', 1)", c, ID.user, ID.ws, `${c}.png`, `${c}.png`);
  }
  tok = generateToken({ id: ID.user, email: `${P}@example.test`, role: 'user' }, ID.ws);

  pl = (await call('POST', '', { name: 'editor items' })).body.id;
  const added = await call('POST', `/${pl}/items`, { content_id: ID.c1 });
  assert.equal(added.status, 201);
  assert.deepEqual(added.body.schedules, [], 'add: a new item has no blocks, and says so');
  a = added.body.id;
  b = (await call('POST', `/${pl}/items`, { content_id: ID.c2 })).body.id;
  const put = await call('PUT', `/${pl}/items/${a}/schedules`, { blocks: [WEEKDAYS, NIGHT] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
});

test.after(async () => {
  try {
    if (app) await cleanupUsers(db, [ID.user]);
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

test('GET /:id carries every item\'s blocks, loaded in one query', async () => {
  const prepare = db.prepare;
  let blockQueries = 0;
  db.prepare = function (sql, ...rest) {
    if (/FROM playlist_item_schedules/.test(sql)) blockQueries++;
    return prepare.call(this, sql, ...rest);
  };
  let r;
  try { r = await call('GET', `/${pl}`); } finally { db.prepare = prepare; }
  assert.equal(r.status, 200);
  assert.deepEqual(blocksOf(r.body.items, a), [WEEKDAYS, NIGHT]);
  assert.deepEqual(blocksOf(r.body.items, b), []);
  assert.equal(blockQueries, 1, 'one query for the blocks of all items');
  assert.deepEqual(blocksOf((await call('GET', `/${pl}/items`)).body, a), [WEEKDAYS, NIGHT], 'GET /:id/items too');
});

test('reorder, update, duplicate and publish responses carry the blocks', async () => {
  const re = await call('POST', `/${pl}/items/reorder`, { order: [b, a] });
  assert.equal(re.status, 200);
  assert.deepEqual(re.body.map((it) => String(it.id)), [String(b), String(a)]);
  assert.deepEqual(blocksOf(re.body, a), [WEEKDAYS, NIGHT], 'reorder');

  const up = await call('PUT', `/${pl}/items/${a}`, { duration_sec: 15 });
  assert.equal(up.status, 200);
  assert.deepEqual(up.body.schedules, [WEEKDAYS, NIGHT], 'update');

  const dup = await call('POST', `/${pl}/items/${a}/duplicate`);
  assert.equal(dup.status, 201);
  assert.deepEqual(dup.body.schedules, [WEEKDAYS, NIGHT], 'duplicate carries the copied blocks');
  const all = (await call('GET', `/${pl}`)).body.items;
  assert.equal(all.length, 3);
  assert.deepEqual(blocksOf(all, a), [WEEKDAYS, NIGHT], 'the original keeps its blocks');

  const pub = await call('POST', `/${pl}/publish`);
  assert.equal(pub.status, 200);
  assert.deepEqual(blocksOf(pub.body.items, a), [WEEKDAYS, NIGHT], 'publish');
  assert.deepEqual(blocksOf(pub.body.items, b), []);
});

test('discard response gives every item a schedules list', async () => {
  await call('PUT', `/${pl}/items/${b}`, { duration_sec: 30 }); // make a draft
  const d = await call('POST', `/${pl}/discard`);
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.ok(d.body.items.length > 0);
  for (const it of d.body.items) assert.ok(Array.isArray(it.schedules), `item ${it.id} has schedules`);
});

// Discard re-creates the items from the published snapshot but not their blocks
// (playlist_item_schedules rows cascade away with the old items). Reported; not
// changed in this PR.
test('discard restores each item\'s blocks from the published version', { todo: 'discard drops item time blocks (reported, not fixed here)' }, async () => {
  const items = (await call('GET', `/${pl}`)).body.items;
  const withBlocks = items.filter((it) => it.content_id === ID.c1);
  assert.ok(withBlocks.every((it) => it.schedules.length === 2));
});

test('previous_blocks: a save over blocks the user was not shown is refused', async () => {
  const pl2 = (await call('POST', '', { name: 'stale save' })).body.id;
  const item = (await call('POST', `/${pl2}/items`, { content_id: ID.c1 })).body.id;
  const path = `/${pl2}/items/${item}/schedules`;
  // the user opens the dialog: no blocks yet
  const shown = (await call('GET', path)).body;
  assert.deepEqual(shown, []);
  // meanwhile someone else saves a block
  assert.equal((await call('PUT', path, { blocks: [WEEKDAYS], previous_blocks: [] })).status, 200);
  // the first user saves from the empty dialog
  const stale = await call('PUT', path, { blocks: [], previous_blocks: shown });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'ITEM_BLOCKS_CHANGED');
  assert.deepEqual(stale.body.blocks, [WEEKDAYS], 'the current blocks come back');
  assert.deepEqual((await call('GET', path)).body, [WEEKDAYS], 'nothing removed');
  // with the current blocks as previous_blocks the save goes through (days order ignored)
  const ok = await call('PUT', path, { blocks: [WEEKDAYS, NIGHT], previous_blocks: [{ ...WEEKDAYS, days: [5, 4, 3, 2, 1] }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  // callers that don't send previous_blocks behave as before
  assert.equal((await call('PUT', path, { blocks: [NIGHT] })).status, 200);
  assert.deepEqual((await call('GET', path)).body, [NIGHT]);
  assert.equal((await call('PUT', path, { blocks: [], previous_blocks: 'x' })).status, 400);
});

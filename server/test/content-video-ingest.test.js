'use strict';

// Video upload and "Replace file" with the real ffprobe + ffmpeg (lib/content-ingest.js):
// the content row gets the video's duration, width and height, and a thumbnail is written;
// a replacement gets the new video's values and thumbnail, and the old ones are removed.
// Also checks lib/media-tools.js: the startup warning when either program is missing, and
// that the tools run asynchronously (the server keeps answering during a slow probe), with
// a timeout that never fails the upload and a limit on how many run at once.
// The real-video tests need ffmpeg + ffprobe on PATH (the Docker image and CI install
// them); without them they are skipped, with the reason. The slow/timeout tests use a
// stand-in tool (a real child process) and always run.
// Real router in-process against the test DB; files go to config.contentDir and are
// removed again.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');
const config = require('../config');
const { db } = require('../db/database');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const mediaTools = require('../lib/media-tools');
const { checkMediaTools } = mediaTools;

const has = (tool) => { try { execFileSync(tool, ['-version'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; } };
const toolsMissing = !has('ffprobe') || !has('ffmpeg');
const SKIP = toolsMissing && 'ffmpeg/ffprobe not on PATH';

const P = `cvi-${randTag()}`;
const ID = { user: `${P}-user`, org: `${P}-org`, ws: `${P}-ws` };
const made = new Set(); // file names this test may have left in contentDir
let app;
let tok;
let tmp;

const onDisk = (name) => !!name && fs.existsSync(path.join(config.contentDir, name));

// A short test-pattern clip. Over 2 s, since the thumbnail is taken at 2 s.
function makeClip(name, w, h, seconds) {
  const out = path.join(tmp, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${w}x${h}:rate=25:duration=${seconds}`,
    '-g', '5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out], { windowsHide: true });
  return fs.readFileSync(out);
}

async function send(method, p, file) {
  const fd = new FormData();
  if (file) fd.append('file', new Blob([file.buf], { type: 'video/mp4' }), file.name);
  const res = await fetch(`${app.base}/api/content${p}`, { method, headers: { Authorization: `Bearer ${tok}` }, body: file ? fd : undefined });
  const body = await res.json().catch(() => null);
  if (body && body.filepath) made.add(body.filepath);
  if (body && body.thumbnail_path) made.add(body.thumbnail_path);
  return { status: res.status, body };
}

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-'));
  fs.mkdirSync(config.contentDir, { recursive: true });
  app = await startInProcessApp({ only: ['/api/content'] });
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  await insertUser(db, { id: ID.user, email: `${P}@example.test`, role: 'user', password_hash: null, auth_provider: 'local' });
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')", ID.org, `${P} Org`, ID.user);
  await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', ID.ws, ID.org, 'Workspace');
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')", ID.ws, ID.user);
  tok = generateToken({ id: ID.user, email: `${P}@example.test`, role: 'user' }, ID.ws);
  // Replace tells the displays of published playlists; none here, but give it an io.
  app.app.set('io', { of: () => ({ adapter: { rooms: new Map() }, to: () => ({ emit: () => {} }) }) });
  config.contentReplaceGraceMs = 0;
});

test.after(async () => {
  mediaTools.setExecForTests(null);
  mediaTools.setTimeoutForTests(null);
  mediaTools.setConcurrencyForTests(2);
  for (const name of made) { try { fs.unlinkSync(path.join(config.contentDir, name)); } catch { /* already gone */ } }
  if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } }
  try {
    if (app) await cleanupUsers(db, [ID.user]);
  } finally {
    if (app) await app.stop(); else await db.close();
  }
});

test('video upload: duration, size and thumbnail from ffprobe/ffmpeg; replace takes the new video\'s', { skip: SKIP }, async () => {
  const up = await send('POST', '', { name: 'clip-a.mp4', buf: makeClip('a.mp4', 320, 240, 3) });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.mime_type, 'video/mp4');
  assert.equal(up.body.width, 320);
  assert.equal(up.body.height, 240);
  assert.ok(Math.abs(up.body.duration_sec - 3) < 0.2, `duration ${up.body.duration_sec}`);
  assert.ok(up.body.thumbnail_path && up.body.thumbnail_path.endsWith('.jpg'), `thumbnail ${up.body.thumbnail_path}`);
  assert.ok(onDisk(up.body.filepath) && onDisk(up.body.thumbnail_path), 'video and thumbnail on disk');
  const old = { file: up.body.filepath, thumb: up.body.thumbnail_path };

  const rep = await send('PUT', `/${up.body.id}/replace`, { name: 'clip-b.mp4', buf: makeClip('b.mp4', 640, 360, 5) });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.equal(rep.body.width, 640);
  assert.equal(rep.body.height, 360);
  assert.ok(Math.abs(rep.body.duration_sec - 5) < 0.2, `duration ${rep.body.duration_sec}`);
  assert.ok(rep.body.thumbnail_path && rep.body.thumbnail_path !== old.thumb);
  assert.ok(onDisk(rep.body.filepath) && onDisk(rep.body.thumbnail_path), 'new video and thumbnail on disk');
  assert.ok(!onDisk(old.file) && !onDisk(old.thumb), 'old video and thumbnail removed');

  const del = await send('DELETE', `/${up.body.id}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
});

test('startup check: warns once, naming each missing program; quiet when both are found', async () => {
  const logs = [];
  const log = { warn: (m) => logs.push(['warn', m]), log: (m) => logs.push(['log', m]) };
  const execWith = (present) => (tool, args, opts, cb) => {
    assert.deepEqual(args, ['-version']);
    setImmediate(() => cb(present.includes(tool) ? null : Object.assign(new Error(`spawn ${tool} ENOENT`), { code: 'ENOENT' })));
  };

  assert.deepEqual(await checkMediaTools({ exec: execWith([]), log }), { ffprobe: false, ffmpeg: false });
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'warn');
  assert.match(logs[0][1], /ffprobe and ffmpeg not found on PATH/);
  assert.match(logs[0][1], /no duration, size or thumbnail/);

  logs.length = 0;
  assert.deepEqual(await checkMediaTools({ exec: execWith(['ffmpeg']), log }), { ffprobe: false, ffmpeg: true });
  assert.equal(logs.length, 1);
  assert.match(logs[0][1], /^\[media\] WARNING: ffprobe not found/);

  logs.length = 0;
  await checkMediaTools({ exec: () => { throw new Error('spawn blew up'); }, log });
  assert.equal(logs[0][0], 'warn', 'a throwing spawn counts as missing, never throws');

  logs.length = 0;
  assert.deepEqual(await checkMediaTools({ exec: execWith(['ffmpeg', 'ffprobe']), log }), { ffprobe: true, ffmpeg: true });
  assert.deepEqual(logs, [['log', '[media] ffmpeg and ffprobe found']]);
});

test('video shorter than 2 s still gets a thumbnail', { skip: SKIP }, async () => {
  const up = await send('POST', '', { name: 'short.mp4', buf: makeClip('short.mp4', 320, 240, 1) });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.ok(Math.abs(up.body.duration_sec - 1) < 0.2, `duration ${up.body.duration_sec}`);
  assert.ok(up.body.thumbnail_path, 'thumbnail path saved');
  assert.ok(fs.statSync(path.join(config.contentDir, up.body.thumbnail_path)).size > 0, 'thumbnail file written');
  await send('DELETE', `/${up.body.id}`);
});

// Stand-in tools as real child processes: ffprobe prints a valid result after `probeMs`,
// ffmpeg exits 0 after `ffmpegMs` WITHOUT writing a thumbnail.
function fakeTools({ probeMs, ffmpegMs = 0 }) {
  const calls = [];
  mediaTools.setExecForTests((tool, args, opts, cb) => {
    calls.push({ tool, args });
    const ms = tool === 'ffprobe' ? probeMs : ffmpegMs;
    const out = tool === 'ffprobe' ? JSON.stringify({ format: { duration: '7.0' }, streams: [{ codec_type: 'video', width: 320, height: 240 }] }) : '';
    return execFile(process.execPath, ['-e', `setTimeout(() => process.stdout.write(${JSON.stringify(out)}), ${ms})`], opts, cb);
  });
  return calls;
}

test('a slow probe does not block the server; -ss comes before -i; no thumbnail path without a file', async () => {
  const calls = fakeTools({ probeMs: 3000 });
  try {
    const t0 = Date.now();
    const upload = send('POST', '', { name: 'slow.mp4', buf: Buffer.from('not really a video') });
    // The server runs in this process: if ffprobe blocked the event loop, this
    // 700 ms timer would also wait for it, so time the GET from the timer's start.
    const t1 = Date.now();
    await new Promise((r) => setTimeout(r, 700)); // the upload is now waiting on ffprobe
    const other = await fetch(`${app.base}/api/content`, { headers: { Authorization: `Bearer ${tok}` } });
    const otherMs = Date.now() - t1;
    assert.equal(other.status, 200);
    assert.ok(otherMs < 1700, `another request answered ${otherMs} ms after the upload started (ffprobe takes 3000 ms)`);
    const up = await upload;
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.ok(Date.now() - t0 >= 3000, 'the upload did wait for the probe');
    assert.equal(up.body.duration_sec, 7);
    assert.equal(up.body.width, 320);
    assert.equal(up.body.thumbnail_path, null, 'ffmpeg wrote no file: no thumbnail path saved');
    const ff = calls.find((c) => c.tool === 'ffmpeg');
    assert.ok(ff.args.indexOf('-ss') >= 0 && ff.args.indexOf('-ss') < ff.args.indexOf('-i'), `-ss before -i: ${ff.args.join(' ')}`);
    assert.equal(ff.args[ff.args.indexOf('-ss') + 1], '2', 'seek 2 s into a 7 s video');
    await send('DELETE', `/${up.body.id}`);
  } finally {
    mediaTools.setExecForTests(null);
  }
});

test('a tool that times out is killed and does not fail the upload', async () => {
  fakeTools({ probeMs: 10000, ffmpegMs: 10000 });
  mediaTools.setTimeoutForTests(500);
  try {
    const t0 = Date.now();
    const up = await send('POST', '', { name: 'hang.mp4', buf: Buffer.from('not really a video') });
    const ms = Date.now() - t0;
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.ok(ms < 5000, `upload took ${ms} ms (two 500 ms timeouts expected)`);
    assert.equal(up.body.duration_sec, null);
    assert.equal(up.body.thumbnail_path, null);
    await send('DELETE', `/${up.body.id}`);
  } finally {
    mediaTools.setExecForTests(null);
    mediaTools.setTimeoutForTests(null);
  }
});

test('runTool: at most N tools at once, the rest wait their turn; thumbnail seek point', async () => {
  const { thumbnailSeekSec } = require('../lib/content-ingest');
  assert.equal(thumbnailSeekSec(7), 2);
  assert.equal(thumbnailSeekSec(1), 0.5);
  assert.equal(thumbnailSeekSec(null), 0);
  let now = 0, max = 0;
  mediaTools.setConcurrencyForTests(2);
  mediaTools.setExecForTests((tool, args, opts, cb) => {
    now++; max = Math.max(max, now);
    setTimeout(() => { now--; cb(null, 'ok'); }, 100);
  });
  try {
    const out = await Promise.all([1, 2, 3, 4, 5].map(() => mediaTools.runTool('ffprobe', [])));
    assert.deepEqual(out, ['ok', 'ok', 'ok', 'ok', 'ok']);
    assert.equal(max, 2);
    assert.deepEqual(mediaTools.stats(), { running: 0, waiting: 0, maxConcurrent: 2 });
    // a failing call releases its slot too
    mediaTools.setExecForTests((tool, args, opts, cb) => setTimeout(() => cb(new Error('boom')), 10));
    await assert.rejects(mediaTools.runTool('ffprobe', []), /boom/);
    assert.equal(mediaTools.stats().running, 0);
  } finally {
    mediaTools.setExecForTests(null);
  }
});

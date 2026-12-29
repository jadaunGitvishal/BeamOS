'use strict';

// Pictures of field visits: on disk only encrypted, decrypted only for people who may see the
// visit, and clear errors for a damaged, swapped or missing file. Also the coordinates in the
// database, the place-name lookup (off by default), and the IP address of a player's error log.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'beamos-photo-files-'));
process.env.UPLOADS_DIR = uploads;
const folder = path.join(uploads, 'field-visit-photos');
fs.mkdirSync(folder);

const { execFileSync } = require('node:child_process');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config');
const { generateToken } = require('../middleware/auth');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { startServer } = require('./helpers/spawn-server');
const { insertUser, openRow } = require('./helpers/pii-rows');
const { randTag, cleanupUsers } = require('./helpers/disposable');
const { write } = require('../lib/pii-fields');
const photoFiles = require('../lib/photo-files');

const P = `pf-${randTag()}`;
const id = (name) => `${P}-${name}`;
const MARK = 'PICTURE-OF-A-PERSON';
const picture = (text) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.from(`Exif GPS ${MARK} ${text} `), crypto.randomBytes(3000)]);
const WHERE = { latitude: 28.459497, longitude: 77.026638, gps_accuracy_meters: 12.75 };
const T = {}, users = [];
let app, visit;

async function mkUser(key, role = 'user') {
  const uid = id(key);
  await insertUser(app.db, { id: uid, email: `${uid}@t.test`, name: uid, password_hash: null, auth_provider: 'local', role });
  users.push(uid);
  T[key] = generateToken({ id: uid, email: `${uid}@t.test`, role }, null);
  return uid;
}
const run = (sql, ...p) => app.db.prepare(sql).run(...p);
const row = (photo) => app.db.prepare('SELECT * FROM field_visit_photos WHERE id = ?').get(photo);
const url = (photo = '', ws = 'ws') => `${app.base}/api/workspaces/${id(ws)}/field-visits/${visit}${photo === null ? '' : `/photos${photo && `/${photo}`}`}`;
const get = (address, who) => fetch(address, { headers: who ? { authorization: `Bearer ${T[who]}` } : {} });
async function upload(bytes, { who = 'tech', name = 'IMG of Ann.JPG', type = 'image/jpeg', fields = WHERE } = {}) {
  const form = new FormData();
  form.append('photo', new Blob([bytes], { type }), name);
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  const res = await fetch(url(), { method: 'POST', headers: { authorization: `Bearer ${T[who]}` }, body: form });
  return { status: res.status, body: await res.json() };
}
const files = () => fs.readdirSync(folder).sort();
const enc = (photo) => path.join(folder, `${photo}.enc`);
// Nothing in the folder can be read: not the picture, and not its type.
const nothingReadable = () => {
  for (const f of files()) {
    const bytes = fs.readFileSync(path.join(folder, f));
    assert.match(f, /^[0-9a-f-]{36}\.enc$/);
    assert.ok(bytes.subarray(0, 15).equals(Buffer.from('beamos-file:v1:')), f);
    assert.ok(!bytes.includes(MARK) && !bytes.includes(Buffer.from([0xff, 0xd8, 0xff, 0xe1])), f);
  }
};

before(async () => {
  app = await startInProcessApp({ only: ['/api/workspaces'] });
  app.app.use('/api/player-debug', require('../routes/player-debug'));
  await mkUser('owner');
  await mkUser('tech');
  await mkUser('viewer');
  await mkUser('nobody');
  await mkUser('plat', 'platform_admin');
  await run("INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, 'O', ?, 'enterprise', 'active')", id('org'), id('owner'));
  await run("INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner'), (?, ?, 'field_technician')", id('org'), id('owner'), id('org'), id('tech'));
  for (const ws of ['ws', 'ws2']) await run('INSERT INTO workspaces (id, organization_id, name) VALUES (?, ?, ?)', id(ws), id('org'), ws);
  await run("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_viewer')", id('ws'), id('viewer'));
  await run("INSERT INTO devices (id, workspace_id, name) VALUES (?, ?, 'Lobby')", id('dev'), id('ws'));
  visit = id('visit');
  await run("INSERT INTO field_visits (id, device_id, workspace_id, technician_user_id, visit_type) VALUES (?, ?, ?, ?, 'repair')", visit, id('dev'), id('ws'), id('tech'));
});
after(async () => {
  if (app) {
    await run('DELETE FROM player_debug_logs WHERE device_id = ?', id('dev'));
    await cleanupUsers(app.db, [...users.filter((u) => u !== id('owner')), id('owner')]);
    await app.stop();
  }
  fs.rmSync(uploads, { recursive: true, force: true });
});

test('upload and view: the same picture and numbers back, only encrypted on disk and in the database', async () => {
  const bytes = picture('one');
  const up = await upload(bytes);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.deepEqual(Object.keys(up.body), ['id', 'visit_id', 'photo_category', 'latitude', 'longitude', 'gps_accuracy_meters', 'place_name', 'captured_at']);
  assert.deepEqual((({ latitude, longitude, gps_accuracy_meters }) => ({ latitude, longitude, gps_accuracy_meters }))(up.body), WHERE);
  assert.equal(up.body.place_name, null);
  assert.deepEqual(files(), [`${up.body.id}.enc`]);
  nothingReadable();

  const stored = await row(up.body.id);
  assert.equal(stored.filepath, `${up.body.id}.jpg`, 'nothing of the name the file had');
  for (const v of Object.values(WHERE)) assert.ok(!JSON.stringify(stored).includes(String(v)));
  const detail = await (await get(url(null), 'viewer')).json();
  assert.deepEqual(detail.photos, [up.body]);

  for (const who of ['tech', 'viewer', 'owner', 'plat']) {
    const res = await get(url(up.body.id), who);
    assert.equal(res.status, 200, who);
    assert.deepEqual([res.headers.get('content-type'), res.headers.get('cache-control'), res.headers.get('x-content-type-options')], ['image/jpeg', 'private, no-store', 'nosniff']);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes), who);
  }
  // The same people as before, checked before the file is touched.
  assert.equal((await get(url(up.body.id), 'nobody')).status, 403);
  assert.equal((await get(url(up.body.id))).status, 401);
  assert.equal((await get(url(up.body.id, 'ws2'), 'tech')).status, 404);
  assert.equal((await get(url('unknown'), 'tech')).status, 404);
});

test('a name that is no picture is never served as a page', async () => {
  for (const [name, type] of [['x.html', 'application/octet-stream'], ['x', 'application/octet-stream'], ['x.PNG', 'image/png']]) {
    const up = await upload(picture('type'), { name });
    assert.equal((await get(url(up.body.id), 'tech')).headers.get('content-type'), type, name);
  }
});

test('a refused or failed upload leaves nothing behind', async (t) => {
  const had = files();
  t.mock.method(console, 'error', () => {});
  assert.equal((await upload(picture('x'), { fields: { ...WHERE, latitude: 200 } })).status, 400);
  assert.equal((await upload(picture('x'), { type: 'text/plain' })).status, 400);
  assert.equal((await upload(picture('x'), { who: 'nobody' })).status, 403);
  assert.deepEqual(files(), had);
  // The row can't be saved, after the file was.
  const seen = [], prepare = app.db.prepare;
  const failing = t.mock.method(app.db, 'prepare', function (sql) {
    if (/INSERT INTO field_visit_photos/.test(sql)) { seen.push(files().length); return { run: async () => { throw new Error('full'); } }; }
    return prepare.call(this, sql);
  });
  assert.equal((await upload(picture('x'))).status, 500);
  failing.mock.restore();
  assert.deepEqual(seen, [had.length + 1]);
  assert.deepEqual(files(), had);
  // The file can't get its final name. Until then it is a temporary one, already encrypted.
  const temporary = [];
  const rename = t.mock.method(fs.promises, 'rename', async (from) => { temporary.push(fs.readFileSync(from)); throw Object.assign(new Error('no'), { code: 'EIO' }); });
  assert.equal((await upload(picture('x'))).status, 500);
  rename.mock.restore();
  assert.equal(temporary.length, 1);
  assert.ok(!temporary[0].includes(MARK));
  assert.deepEqual(files(), had);
  nothingReadable();
});

test('damaged, swapped, missing: a clear error, and the log names only the photo', async (t) => {
  const [a, b] = [(await upload(picture('a'))).body, (await upload(picture('b'))).body];
  const good = [fs.readFileSync(enc(a.id)), fs.readFileSync(enc(b.id))];
  const logged = [];
  t.mock.method(console, 'error', (...x) => logged.push(x.join(' ')));
  const refused = async (photo, status, code) => {
    const res = await get(url(photo.id), 'tech'), body = await res.json();
    assert.deepEqual([res.status, body.code], [status, code]);
    assert.ok(body.error);
  };
  fs.writeFileSync(enc(a.id), good[1]);
  fs.writeFileSync(enc(b.id), good[0]);
  await refused(a, 503, 'PHOTO_UNREADABLE');
  await refused(b, 503, 'PHOTO_UNREADABLE');
  const changed = Buffer.from(good[0]);
  changed[changed.length - 1] ^= 1;
  for (const bad of [changed, good[0].subarray(0, 60), good[0].subarray(0, 20), Buffer.alloc(0), picture('readable')]) {
    fs.writeFileSync(enc(a.id), bad);
    await refused(a, 503, 'PHOTO_UNREADABLE');
  }
  fs.unlinkSync(enc(a.id));
  await refused(a, 404, 'PHOTO_FILE_MISSING');
  assert.equal(logged.length, 8);
  for (const l of logged) assert.match(l, /^\[field-visit-photo\] the file of photo [0-9a-f-]{36} can't be read: [A-Z_]+$/);
  fs.writeFileSync(enc(a.id), good[0]);
  fs.writeFileSync(enc(b.id), good[1]);
  assert.equal((await get(url(a.id), 'tech')).status, 200);

  // A damaged number is null, never text; and a value that is no number isn't saved.
  const pii = require('../lib/pii-crypto');
  await run('UPDATE field_visit_photos SET latitude_enc = ?, longitude_enc = ?, gps_accuracy_meters_enc = longitude_enc WHERE id = ?', 'damaged', pii.encrypt('not a number', 'field_visit_photos.longitude'), a.id);
  const detail = await (await get(url(null), 'tech')).json();
  const shown = detail.photos.find((p) => p.id === a.id);
  assert.deepEqual([shown.latitude, shown.longitude, shown.gps_accuracy_meters], [null, null, null]);
  for (const bad of [NaN, Infinity, '', 'x']) assert.throws(() => write('field_visit_photos', { latitude: bad }), { code: 'PII_NOT_A_NUMBER' });
  await assert.rejects(photoFiles.readPhoto(pii.piiCrypto(), '../x'), /not a photo ID/);
});

test('no other route reaches the folder', async () => {
  const known = files()[0];
  const server = await startServer({ name: 'photo-files', env: { UPLOADS_DIR: uploads } });
  try {
    for (const p of [
      `/uploads/field-visit-photos/${known}`, `/field-visit-photos/${known}`, `/uploads/content/../field-visit-photos/${known}`,
      `/uploads/content/..%2ffield-visit-photos%2f${known}`, `/uploads/content/%2e%2e/field-visit-photos/${known}`, `/uploads/content/..%5cfield-visit-photos%5c${known}`,
      `/scripts/..%2fserver%2fuploads%2ffield-visit-photos%2f${known}`,
    ]) {
      // Not fetch(): it would tidy the address first.
      const body = await new Promise((resolve, reject) => {
        require('node:http').get({ port: server.port, host: '127.0.0.1', path: p }, (res) => {
          const parts = [];
          res.on('data', (d) => parts.push(d)).on('end', () => resolve(Buffer.concat(parts)));
        }).on('error', reject);
      });
      assert.ok(!body.includes('beamos-file:') && !body.includes(MARK), p);
    }
  } finally { await server.stop(); }
  // Only these name the folder.
  const using = [];
  for (const dir of ['.', 'lib', 'routes', 'middleware', 'services', 'ws', 'config']) {
    const at = path.join(__dirname, '..', dir);
    if (!fs.existsSync(at)) continue;
    for (const f of fs.readdirSync(at)) {
      if (f.endsWith('.js') && /fieldVisitPhotosDir/.test(fs.readFileSync(path.join(at, f), 'utf8'))) using.push(path.posix.join(dir, f));
    }
  }
  assert.deepEqual(using.sort(), ['config.js', 'lib/photo-files.js', 'server.js']);
});

test('place names: off by default; on, saved encrypted; the log never has the position', async (t) => {
  const setting = (value) => {
    const env = { ...process.env };
    delete env.REVERSE_GEOCODE_ENABLED;
    if (value !== undefined) env.REVERSE_GEOCODE_ENABLED = value;
    return execFileSync(process.execPath, ['-e', "console.log('=' + require('./config').reverseGeocodeEnabled)"], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' }).trim().split('=').pop();
  };
  assert.deepEqual([undefined, '', 'false', '1', 'true'].map(setting), ['false', 'false', 'false', 'false', 'true']);

  const real = global.fetch, asked = [], warned = [];
  let answer = async () => Response.json({ address: { city: 'Gurugram', state: 'Haryana', country: 'India' } });
  t.mock.method(global, 'fetch', (to, ...rest) => (String(to).startsWith(config.nominatimUrl) ? (asked.push(String(to)), answer()) : real(to, ...rest)));
  t.mock.method(console, 'warn', (...x) => warned.push(x.join(' ')));
  t.after(() => { config.reverseGeocodeEnabled = false; });
  const settled = async (done) => { for (let i = 0; i < 100 && !await done(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(await done()); };

  config.reverseGeocodeEnabled = false;
  await upload(picture('off'));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(asked.length, 0);

  config.reverseGeocodeEnabled = true;
  const up = (await upload(picture('on'))).body;
  await settled(async () => (await row(up.id)).place_name_enc);
  const stored = await row(up.id);
  assert.match(stored.place_name_enc, /^v1:/);
  assert.equal(openRow('field_visit_photos', stored).place_name, 'Gurugram, Haryana, India');
  answer = async () => new Response('', { status: 500 });
  await upload(picture('500'));
  await settled(() => warned.length === 1);
  answer = async () => { throw new TypeError(`Failed to parse URL from ${asked.at(-1)}`); };
  await upload(picture('error'));
  await settled(() => warned.length === 2);
  assert.deepEqual(warned, ['[reverse-geocode] failed: HTTP 500', '[reverse-geocode] failed: TypeError']);
});

test("a player's error log: the IP address is encrypted, and shown only to a platform admin", async () => {
  const res = await fetch(`${app.base}/api/player-debug`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: id('dev'), userAgent: 'TV' }) });
  assert.equal(res.status, 204);
  const stored = await app.db.prepare('SELECT * FROM player_debug_logs WHERE device_id = ?').get(id('dev'));
  assert.ok(!('ip' in stored));
  assert.match(stored.ip_enc, /^v1:/);
  const list = await (await get(`${app.base}/api/player-debug/list`, 'plat')).json();
  const entry = list.rows.find((r) => r.device_id === id('dev'));
  assert.deepEqual(Object.keys(entry).sort(), ['context', 'created_at', 'device_id', 'error_data', 'error_fingerprint', 'id', 'ip', 'url', 'user_agent']);
  assert.match(entry.ip, /127\.0\.0\.1$|^::1$/);
  assert.equal((await get(`${app.base}/api/player-debug/list`, 'owner')).status, 403);
});

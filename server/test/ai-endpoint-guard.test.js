'use strict';

// Requests to AI endpoints that a workspace admin entered: which addresses are allowed, that
// the connection goes to the checked address, who gets the saved key, and what an error says.
// In-process app + real MySQL; the "providers" are HTTP servers on 127.0.0.1, and DNS answers
// are replaced where a test needs one. No request leaves this computer.

const { test, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const http = require('node:http');

process.env.AI_ALLOWED_PRIVATE_HOSTS = '';

const config = require('../config');
const guard = require('../lib/guarded-fetch');
const { generateImage } = require('../lib/image-gen');
const { testPhone } = require('./helpers/test-phone');
const { startInProcessApp } = require('./helpers/inprocess-app');
const { randTag, cleanupUsers } = require('./helpers/disposable');

const { classifyAddress, guardedFetch, parseAllowedHosts, urlAllowed } = guard;
const allow = (list) => parseAllowedHosts(list);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMCAYAAAAxN7CkAAAAASUVORK5CYII=', 'base64');
const SECRET = 'INTERNAL-ANSWER-TEXT';

let app, token, wsId, userId;
// Two providers: every request is recorded; `answer` decides what they send.
const one = { hits: [] }, two = { hits: [] };
let answer;

function startProvider(p) {
  p.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      p.hits.push({ url: req.url, host: req.headers.host, key: req.headers.authorization, body });
      answer(req, res, p);
    });
  });
  return new Promise((r) => p.server.listen(0, '127.0.0.1', () => { p.port = p.server.address().port; p.url = `http://127.0.0.1:${p.port}/v1`; r(); }));
}
const sendJson = (res, value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
const DESIGN = { background: '#102030', background_prompt: 'a quiet street', elements: [{ type: 'text', x: 5, y: 5, text: 'SALE', fontSize: 60 }] };

function providerAnswer(req, res) {
  if (req.url.endsWith('/models')) return sendJson(res, { data: [{ id: 'model-a' }, { id: { x: SECRET } }] });
  if (req.url.endsWith('/chat/completions')) return sendJson(res, { choices: [{ message: { content: JSON.stringify(DESIGN) } }] });
  if (req.url.endsWith('/images/generations')) return sendJson(res, { data: [{ b64_json: PNG.toString('base64') }] });
  return sendJson(res, { error: SECRET }, 404);
}

async function api(method, path, body) {
  const res = await fetch(`${app.base}/api/ai${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}
const save = async (body) => {
  const r = await api('PUT', '/settings', body);
  assert.equal(r.status, 200, r.text);
  return r.body;
};
const stored = () => app.db.prepare('SELECT * FROM ai_settings WHERE workspace_id = ?').get(wsId);

before(async () => {
  await Promise.all([startProvider(one), startProvider(two)]);
  app = await startInProcessApp({ only: ['/api/auth', '/api/ai'] });
  const r = await (await fetch(`${app.base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: testPhone(), email: `aiguard-${randTag()}@x.local`, password: 'Passw0rd123' }),
  })).json();
  token = r.token; userId = r.user.id; wsId = r.current_workspace_id;
});

after(async () => {
  await app.db.prepare('DELETE FROM ai_settings WHERE workspace_id = ?').run(wsId);
  await cleanupUsers(app.db, [userId]);
  one.server.close(); two.server.close();
  await app.stop();
});

beforeEach(async () => {
  one.hits.length = 0; two.hits.length = 0;
  answer = providerAnswer;
  config.aiAllowedPrivateHosts = allow(`127.0.0.1:${one.port}, 127.0.0.1:${two.port}`);
  await app.db.prepare('DELETE FROM ai_settings WHERE workspace_id = ?').run(wsId);
});
afterEach(() => mock.restoreAll());

// ---- addresses ----

test('addresses: private, never allowed and public, in IPv4 and IPv6', () => {
  const kinds = {
    private: ['10.0.0.5', '127.0.0.1', '127.8.8.8', '172.16.0.1', '172.31.255.255', '192.168.1.9', '100.64.0.1',
      '::1', 'fd12:3456::1', 'fc00::1', '::ffff:10.0.0.5', '::ffff:7f00:1'],
    never: ['169.254.169.254', '169.254.170.2', '169.254.170.23', '100.100.100.200', '168.63.129.16', '192.0.0.192',
      '0.0.0.0', '224.0.0.1', '240.0.0.1', '255.255.255.255', '198.18.0.1', '::', 'fe80::1', 'fe80::1%eth0', 'fec0::1',
      'ff02::1', 'fd00:ec2::254', 'fd00:ec2::23', 'fd20:ce::254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe',
      '::169.254.169.254', '64:ff9b::169.254.169.254', '64:ff9b::10.0.0.1', '64:ff9b:1::1', '2002:a9fe:a9fe::1',
      '2001:0:1::1', '2001:db8::1', 'not-an-address', ''],
    public: ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::8.8.8.8'],
  };
  for (const [kind, list] of Object.entries(kinds)) for (const a of list) assert.equal(classifyAddress(a), kind, a);
});

test('unusual spellings of internal addresses are refused', () => {
  const bad = ['http://2130706433/', 'http://0x7f000001/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://127.1/',
    'http://2852039166/latest/meta-data', 'http://0xa9fea9fe/', 'http://0251.0376.0251.0376/', 'http://169.254.43518/',
    'http://\uff11\uff12\uff17.0.0.1/', 'http://127\u30020\u30020\u30021/', 'http://%31%32%37.0.0.1/', 'http://127.0.0.1./',
    'http://[::1]/', 'http://[0:0:0:0:0:0:0:1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://[fe80::1]/',
    'http://[fd00:ec2::254]/', 'http://localhost/', 'http://LOCALHOST./', 'http://a.localhost/', 'http://nas.local/',
    'http://metadata.google.internal/', 'http://user:pw@example.com/', 'http://example.com@127.0.0.1/',
    'ftp://example.com/', 'file:///etc/passwd', 'not a url', ''];
  for (const u of bad) assert.equal(urlAllowed(u, []), false, u);
  for (const u of ['https://api.openai.com/v1', 'http://8.8.8.8/v1', 'https://[2606:4700::1111]/v1']) assert.equal(urlAllowed(u, []), true, u);
});

test('allow list: exact host and port, and never a metadata address', () => {
  const invalid = [];
  const list = parseAllowedHosts(' localhost:11434, 192.168.1.20 ,[fd12::5]:8080,fd12::6, http://x/v1,*.lan,,10.0.0.0/8', (n) => invalid.push(n));
  assert.deepEqual(list, [
    { host: 'localhost', port: '11434' }, { host: '192.168.1.20', port: null },
    { host: 'fd12::5', port: '8080' }, { host: 'fd12::6', port: null },
  ]);
  assert.deepEqual(invalid, [5, 6, 8]);
  for (const u of ['http://localhost:11434/v1', 'http://192.168.1.20/v1', 'http://192.168.1.20:99', 'http://[fd12::5]:8080', 'https://[fd12::6]']) {
    assert.equal(urlAllowed(u, list), true, u);
  }
  for (const u of ['http://localhost:22/', 'http://localhost/', 'http://127.0.0.1:11434/', 'http://192.168.1.21/', 'http://[fd12::5]:81/']) {
    assert.equal(urlAllowed(u, list), false, u);
  }
  const meta = allow('169.254.169.254,fd00:ec2::254,100.100.100.200,168.63.129.16,::ffff:169.254.169.254');
  for (const h of ['169.254.169.254', '[fd00:ec2::254]', '100.100.100.200', '168.63.129.16', '[::ffff:169.254.169.254]']) {
    assert.equal(urlAllowed(`http://${h}/`, meta), false, h);
  }
  assert.deepEqual(parseAllowedHosts(undefined), []);
});

// ---- the connection ----

test('the resolved address decides: one refused address refuses the name', async () => {
  const url = `http://ai.example.test:${one.port}/v1/models`;
  for (const answers of [['127.0.0.1'], ['169.254.169.254'], ['8.8.8.8', '10.0.0.5'], ['fd00:ec2::254'], ['::ffff:10.0.0.5']]) {
    mock.method(dns.promises, 'lookup', async () => answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
    await assert.rejects(guardedFetch(url), { code: 'ADDRESS_NOT_ALLOWED' }, answers.join());
    mock.restoreAll();
  }
  // A listed name still can't lead to a metadata address.
  mock.method(dns.promises, 'lookup', async () => [{ address: '169.254.169.254', family: 4 }]);
  await assert.rejects(guardedFetch(url, { allowedPrivateHosts: allow('ai.example.test') }), { code: 'ADDRESS_NOT_ALLOWED' });
  assert.equal(one.hits.length, 0);
});

test('the connection uses the checked address: DNS is asked once', async () => {
  const lookup = mock.method(dns.promises, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }]);
  const system = mock.method(dns, 'lookup', () => { throw new Error('a second DNS lookup'); });
  const r = await guardedFetch(`http://ai.example.test:${one.port}/v1/models`, { allowedPrivateHosts: allow('ai.example.test') });
  assert.equal(r.status, 200);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(system.mock.callCount(), 0);
  assert.equal(one.hits[0].host, `ai.example.test:${one.port}`, 'the Host header keeps the name');
});

test('redirects are not followed; time and size are limited; errors have no answer text', async () => {
  const opts = { allowedPrivateHosts: config.aiAllowedPrivateHosts };
  answer = (_req, res) => { res.writeHead(302, { Location: two.url }); res.end(); };
  assert.equal((await guardedFetch(one.url, opts)).status, 302);
  assert.equal(two.hits.length, 0);

  answer = (_req, res) => { res.writeHead(200); res.write(SECRET); }; // never ends
  await assert.rejects(guardedFetch(one.url, { ...opts, timeoutMs: 300 }), { code: 'TIMEOUT', message: 'timed out' });

  answer = (_req, res) => { res.writeHead(200); res.end(Buffer.alloc(5000, 65)); };
  await assert.rejects(guardedFetch(one.url, { ...opts, maxBytes: 1000 }), { code: 'TOO_LARGE' });

  answer = (_req, res) => { res.end(SECRET); };
  const r = await guardedFetch(one.url, opts);
  assert.throws(() => r.json(), (e) => e.code === 'BAD_ANSWER' && !e.message.includes(SECRET.slice(0, 6)));

  answer = (req) => req.socket.destroy();
  await assert.rejects(guardedFetch(one.url, opts), { code: 'UNREACHABLE', message: 'the connection failed' });
});

// ---- /api/ai ----

test('settings: a private endpoint is refused unless its host is listed', async () => {
  config.aiAllowedPrivateHosts = [];
  for (const body of [{ base_url: one.url }, { image_base_url: one.url }, { base_url: 'http://0x7f.1/v1' }]) {
    const r = await api('PUT', '/settings', body);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /not allowed/);
  }
  mock.method(dns.promises, 'lookup', async () => [{ address: '10.0.0.5', family: 4 }]);
  assert.equal((await api('PUT', '/settings', { base_url: 'https://ai.example.test/v1' })).status, 400, 'a name that leads inside');
  assert.equal(await stored(), undefined);
  mock.restoreAll();
  config.aiAllowedPrivateHosts = allow(`127.0.0.1:${one.port}`);
  await save({ base_url: one.url });
  assert.equal((await stored()).base_url, one.url);
});

test('an address saved earlier is checked again when it is used', async () => {
  await save({ base_url: one.url, model: 'm', api_key: 'key-one' });
  config.aiAllowedPrivateHosts = [];
  assert.equal((await api('POST', '/generate-design', { prompt: 'x' })).status, 400);
  assert.equal((await api('POST', '/models', { base_url: one.url })).status, 400);
  assert.equal(one.hits.length, 0);
});

test('saved key: kept for the same address, removed for another one', async () => {
  await save({ base_url: one.url, model: 'm', api_key: 'key-one', image_provider: 'openai', image_base_url: one.url, image_api_key: 'key-img' });
  let r = await save({ base_url: `${one.url}/other`, model: 'm2', image_provider: 'openai', image_base_url: one.url });
  assert.deepEqual([r.key_removed, r.image_key_removed], [false, false]);
  assert.ok((await stored()).api_key_enc && (await stored()).image_api_key_enc);

  r = await save({ base_url: two.url, model: 'm', image_provider: 'openai', image_base_url: one.url });
  assert.deepEqual([r.key_removed, r.image_key_removed], [true, false]);
  r = await save({ base_url: two.url, model: 'm', image_provider: 'openai', image_base_url: two.url });
  assert.deepEqual([r.key_removed, r.image_key_removed], [false, true]);
  const row = await stored();
  assert.deepEqual([row.api_key_enc, row.image_api_key_enc], [null, null]);

  // Going back doesn't bring the key back, and a new key with a new address is stored.
  await save({ base_url: one.url, model: 'm' });
  assert.equal((await stored()).api_key_enc, null);
  r = await save({ base_url: two.url, model: 'm', api_key: 'key-two' });
  assert.equal(r.key_removed, false);
  await api('POST', '/models', { base_url: two.url });
  assert.equal(two.hits.at(-1).key, 'Bearer key-two');
});

test('models: the saved key goes only to its own address', async () => {
  await save({ base_url: one.url, model: 'm', api_key: 'key-one' });
  const same = await api('POST', '/models', { base_url: one.url });
  assert.deepEqual(same.body, { models: ['model-a'] });
  assert.equal(one.hits[0].key, 'Bearer key-one');
  await api('POST', '/models', { base_url: two.url });
  assert.equal(two.hits[0].key, 'Bearer none');
  await api('POST', '/models', { base_url: two.url, api_key: 'typed' });
  assert.equal(two.hits[1].key, 'Bearer typed');
});

test('generate: the text key is used for images only at the same address', async () => {
  await save({ base_url: one.url, model: 'm', api_key: 'key-one', image_provider: 'openai', image_base_url: one.url });
  let r = await api('POST', '/generate-design', { prompt: 'x' });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.body.backgroundImage.startsWith('data:image/png;base64,'));
  assert.deepEqual(one.hits.map((h) => h.key), ['Bearer key-one', 'Bearer key-one']);

  await save({ base_url: one.url, model: 'm', image_provider: 'openai', image_base_url: two.url });
  r = await api('POST', '/generate-design', { prompt: 'x' });
  assert.equal(r.status, 200);
  assert.equal(one.hits.at(-1).key, 'Bearer key-one');
  assert.deepEqual(two.hits.map((h) => h.key), ['Bearer none']);
});

test('error messages never contain what the endpoint answered', async () => {
  await save({ base_url: one.url, model: 'm', image_provider: 'openai', image_base_url: two.url });
  const answers = [
    (_req, res) => sendJson(res, { error: SECRET }, 500),
    (_req, res) => sendJson(res, { error: SECRET }, 401),
    (_req, res) => { res.writeHead(302, { Location: `/${SECRET}` }); res.end(SECRET); },
    (_req, res) => { res.end(SECRET); },
    (_req, res) => { res.socket.end(SECRET); },
  ];
  for (const a of answers) {
    answer = a;
    for (const r of [await api('POST', '/models', { base_url: one.url }), await api('POST', '/generate-design', { prompt: 'x' })]) {
      assert.equal(r.status, 502);
      assert.ok(!r.text.includes('INTERNAL'), r.text);
    }
    // Text works, the image fails: the warning is just as short.
    answer = (req, res, p) => (p === one ? providerAnswer(req, res) : a(req, res));
    const design = await api('POST', '/generate-design', { prompt: 'x' });
    assert.equal(design.status, 200);
    assert.match(design.body.image_warning, /^Background image failed: /);
    assert.ok(!design.text.includes('INTERNAL'), design.text);
  }
});

// ---- image providers ----

test('an image URL in the answer: checked, and only a real image is used', async () => {
  const opts = { provider: 'openai', baseUrl: one.url, prompt: 'x', apiKey: 'k', allowedPrivateHosts: config.aiAllowedPrivateHosts };
  let link;
  const linkTo = (fileAnswer) => (req, res) => (req.url.endsWith('/generations') ? sendJson(res, { data: [{ url: link }] }) : fileAnswer(req, res));

  // Another private host is refused, also when it is in the allow list.
  answer = linkTo((_req, res) => res.end(PNG));
  for (link of [`${two.url}/a.png`, 'http://169.254.169.254/latest/meta-data', 'file:///etc/passwd']) {
    await assert.rejects(generateImage(opts), { code: 'ADDRESS_NOT_ALLOWED' }, link);
  }
  assert.equal(two.hits.length, 0);

  // The endpoint itself is fine, and it doesn't get the key again.
  link = `${one.url}/a.png`;
  assert.equal(await generateImage(opts), `data:image/png;base64,${PNG.toString('base64')}`);
  assert.equal(one.hits.at(-1).key, undefined);

  answer = linkTo((_req, res) => res.end(SECRET));
  await assert.rejects(generateImage(opts), { message: 'the endpoint did not return an image' });
  answer = linkTo((_req, res) => { res.writeHead(302, { Location: `${two.url}/a.png` }); res.end(PNG); });
  await assert.rejects(generateImage(opts), { message: 'the endpoint did not return an image' });
  assert.equal(two.hits.length, 0);
});

test('image data in the answer: only a real PNG, JPEG or WebP, and the data URL is built here', async () => {
  const opts = { provider: 'openai', baseUrl: one.url, prompt: 'x', allowedPrivateHosts: config.aiAllowedPrivateHosts };
  const base64 = (v) => Buffer.from(v).toString('base64');
  let b64;
  answer = (_req, res) => sendJson(res, { data: [{ b64_json: b64 }] });

  for (b64 of [
    '"><img src=x onerror=alert(1)>', base64('<html><script>alert(1)</script></html>'), base64('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    base64('GIF89a'), base64(SECRET), 'not base64 at all', '=', { a: 1 }, ['x'], 12345,
  ]) {
    await assert.rejects(generateImage(opts), { code: 'IMAGE_FAILED', message: 'the endpoint did not return an image' }, JSON.stringify(b64));
  }

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
  const webp = Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1');
  for (const [type, bytes] of [['png', PNG], ['jpeg', jpeg], ['webp', webp]]) {
    b64 = bytes.toString('base64');
    assert.equal(await generateImage(opts), `data:image/${type};base64,${b64}`);
  }

  // HTML behind a real image never reaches the data URL as text.
  b64 = `${PNG.toString('base64')}"><script>alert(1)</script>`;
  assert.match(await generateImage(opts), /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
});

test('ComfyUI: works at a listed address, refused otherwise', async () => {
  const id = 'job/1';
  answer = (req, res) => {
    if (req.url === '/v1/prompt') return sendJson(res, { prompt_id: id });
    if (req.url === '/v1/history/job%2F1') return sendJson(res, { [id]: { outputs: { 9: { images: [{ filename: 'a.png' }] } } } });
    if (req.url.startsWith('/v1/view?filename=a.png')) return res.end(PNG);
    return sendJson(res, {}, 404);
  };
  const opts = { provider: 'comfyui', baseUrl: one.url, prompt: 'x' };
  await assert.rejects(generateImage(opts), { code: 'ADDRESS_NOT_ALLOWED' });
  assert.equal(one.hits.length, 0);
  const src = await generateImage({ ...opts, allowedPrivateHosts: config.aiAllowedPrivateHosts });
  assert.equal(src, `data:image/png;base64,${PNG.toString('base64')}`);
});

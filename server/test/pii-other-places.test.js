'use strict';

// Personal data outside the encrypted columns: the contact form, new organizations' names,
// the session token and the server's log. Against the real server.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { JSDOM } = require('jsdom');
const config = require('../config');
const { db } = require('../db/database');
const { startServer } = require('./helpers/spawn-server');
const { testPhone } = require('./helpers/test-phone');
const { loggable, logReason } = require('../lib/pii-fields');
const { pathForLog } = require('../lib/mask');

const FRONTEND = path.join(__dirname, '../../frontend');
const VISITOR = { name: 'Vera Visitor', email: 'vera@visitor.test', company: 'Visitor Works', screens: 3, multi_tenant: 'single', hosting: 'hosted', message: 'Call me on +14155550123' };
const VISITOR_DATA = /Vera|visitor\.test|Visitor Works|4155550123|Call me|127\.0\.0\.1|::1/;
const USER = { email: 'nora@places.test', name: 'Nora Neutral', password: 'places-pass-1', phone: testPhone() };

let off, on; // two servers: without and with CONTACT_FORM_TO
const env = { JWT_SECRET: config.jwtSecret, GRAPH_TENANT_ID: '', GRAPH_CLIENT_ID: '', GRAPH_CLIENT_SECRET: '', DISABLE_REGISTRATION: '' };

const post = (srv, url, body, headers = {}) =>
  fetch(srv.base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test.before(async () => {
  off = await startServer({ name: 'places-off', env: { ...env, CONTACT_FORM_TO: '' } });
  on = await startServer({ name: 'places-on', env: { ...env, CONTACT_FORM_TO: 'sales@places.test' } });
});
test.after(async () => {
  await off?.stop();
  await on?.stop();
  await db.close();
});

test('contact form off (the default): refused before the body is read, nothing logged', async () => {
  assert.deepEqual(await (await fetch(`${off.base}/api/contact`)).json(), { enabled: false });
  const before = off.output().length;
  for (const body of [VISITOR, '{"email":"vera@visitor.test", broken']) {
    const r = await post(off, '/api/contact/enterprise', body);
    assert.equal(r.status, 404); // a body that was parsed would give an error for the broken one
    assert.deepEqual(await r.json(), { error: 'The contact form is off.' });
  }
  assert.equal(off.output().slice(before), '');
});

test('contact form on: accepted, and the log has nothing about the visitor', async () => {
  assert.deepEqual(await (await fetch(`${on.base}/api/contact`)).json(), { enabled: true });
  const before = on.output().length;
  // No email service here, so a complete message can't be sent.
  const r = await post(on, '/api/contact/enterprise', VISITOR);
  assert.equal(r.status, 500);
  assert.doesNotMatch(await r.text(), /@/);
  assert.equal((await post(on, '/api/contact/enterprise', { ...VISITOR, email: 'no' })).status, 400);
  assert.equal((await post(on, '/api/contact/enterprise', { ...VISITOR, fax_number: '1' })).status, 200);
  await on.waitForOutput(/\[contact\] honeypot triggered/, 5000);
  const log = on.output().slice(before);
  assert.match(log, /\[contact\] a message could not be sent: not_configured/);
  assert.doesNotMatch(log, VISITOR_DATA);
});

test('the landing page has the contact button only when the form is on, and no fixed address', async () => {
  const html = fs.readFileSync(path.join(FRONTEND, 'landing.html'), 'utf8');
  for (const file of [html, fs.readFileSync(path.join(__dirname, '../routes/contact.js'), 'utf8')]) assert.doesNotMatch(file, /bytetinker/);
  const buttons = async (contact) => {
    // The pricing section is commented out at the moment: put its grid back.
    const { window } = new JSDOM(html.replace('<!-- Pricing -->', '<div id="pricingGrid"></div>'), {
      runScripts: 'dangerously',
      url: 'http://localhost/',
      beforeParse(w) {
        w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
        w.fetch = async (url) => ({ ok: true, json: async () => { if (url !== '/api/contact') return []; if (!contact) throw new Error('down'); return contact; } });
      },
    });
    for (let i = 0; i < 50 && !window.document.querySelector('#pricingGrid .price-card'); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(window.document.getElementById('pricingGrid').textContent, /Enterprise/);
    assert.equal(window.document.getElementById('contactModal').style.display, 'none');
    const n = window.document.querySelectorAll('#pricingGrid button').length;
    window.close();
    return n;
  };
  assert.equal(await buttons({ enabled: true }), 1);
  assert.equal(await buttons({ enabled: false }), 0);
  assert.equal(await buttons(null), 0);
});

test('a new account: neutral organization name, and a token without email or name', async () => {
  const r = await post(off, '/api/auth/register', USER);
  const body = await r.json();
  assert.ok(r.status < 300, JSON.stringify(body));
  const org = await db.prepare('SELECT id, name FROM organizations WHERE owner_user_id = ?').get(body.user.id);
  assert.equal(org.name, `Organization ${org.id.slice(0, 8)}`);
  assert.deepEqual(Object.keys(jwt.decode(body.token)).sort(), ['auth_method', 'current_workspace_id', 'exp', 'iat', 'iat_ms', 'id', 'role', 'sid']);

  const me = (token) => fetch(`${off.base}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await (await me(body.token)).json()).email, USER.email);

  // A session from before this change still has the email in its token.
  const old = jwt.sign({ ...jwt.decode(body.token), email: USER.email }, config.jwtSecret, { algorithm: 'HS256' });
  const res = await me(old);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).email, USER.email);
  const ws = jwt.decode(body.token).current_workspace_id;
  const switched = await (await post(off, '/api/auth/switch-workspace', { workspace_id: ws }, { authorization: `Bearer ${old}` })).json();
  assert.equal(jwt.decode(switched.token).email, undefined, 'the replacement token has none');

  // Recovery tokens (scripts/reset-admin.js) work, with or without an email in them.
  for (const extra of [{}, { email: 'admin@localhost' }]) {
    const recovery = jwt.sign({ id: 'recovery-admin', role: 'platform_admin', recovery: true, ...extra }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
    const rr = await me(recovery);
    assert.equal(rr.status, 200);
    assert.equal((await rr.json()).email, 'admin@localhost');
  }
});

test('the log has no request body, search text or email subject', async () => {
  const before = off.output().length;
  // JSON.parse quotes the body in its message, and body-parser attaches all of it.
  await post(off, '/api/auth/login?email=quinn%40places.test', '{"email":"quinn@places.test", broken');
  await off.waitForOutput(/\[error\] POST/, 5000);
  const log = off.output().slice(before);
  assert.match(log, /\[error\] POST \/api\/auth\/login: request body error entity\.parse\.failed/);
  assert.doesNotMatch(off.output(), /quinn|places\.test|Nora/);

  assert.equal(pathForLog({ originalUrl: '/scim/v2/Users/ann%40x.test?filter=userName%20eq%20%22ann%40x.test%22' }), '/scim/v2/Users/a***@x.test');
  const parse = Object.assign(new SyntaxError('Unexpected token, "ann@x.test"'), { body: 'ann@x.test', type: 'entity.parse.failed' });
  for (const f of [loggable, logReason]) assert.equal(f(parse), 'request body error entity.parse.failed');
  assert.equal(logReason(new Error('ann@x.test or +14155550123 refused')), 'a***@x.test or ***123 refused');
  assert.equal(logReason(Object.assign(new Error('Duplicate entry ann'), { sql: 'x', code: 'ER_DUP_ENTRY' })), 'database error ER_DUP_ENTRY');

  const lines = [];
  const { log: consoleLog } = console;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    await require('../services/email').sendEmail({ to: 'ann@x.test', subject: 'About Vera Visitor', text: 'x', attachments: [{ filename: 'Vera.pdf' }] });
  } finally { console.log = consoleLog; }
  assert.match(lines.join('\n'), /\[EMAIL\].*a\*\*\*@x\.test/);
  assert.doesNotMatch(lines.join('\n'), /Vera/);
});

// Finds new log lines of the kinds that were removed.
test('no server code logs a raw error object, a request body, an address with its query, or a subject', () => {
  const bad = [];
  for (const dir of ['routes', 'services', 'ws', 'lib', 'middleware', '.']) {
    for (const f of fs.readdirSync(path.join(__dirname, '..', dir)).filter((x) => x.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(__dirname, '..', dir, f), 'utf8');
      for (const m of text.matchAll(/console\.(?:log|warn|error|info)\([^\n]*/g)) {
        if (/, (?:e|err|error)\)|\b(?:e|err)\.stack|originalUrl|req\.(?:body|query)|\$\{(?:maskEmailsIn\()?subject|\$\{(?:\w+\.)?email\}/.test(m[0])) bad.push(`${dir}/${f}: ${m[0]}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

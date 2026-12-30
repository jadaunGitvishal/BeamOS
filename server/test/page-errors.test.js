'use strict';

// The pages in frontend/js/views run here in jsdom against a server that refuses every
// change: the page shows the server's message, never success, and doesn't move on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

const JS = path.join(__dirname, '../../frontend/js');
const REFUSED = 'name is too long (at most 255 characters)';
const LANGUAGES = ['en', 'es', 'fr', 'de', 'pt', 'it'];
const texts = (lang) => fs.readFileSync(path.join(JS, 'i18n', `${lang}.js`), 'utf8');

let answers; // what GET answers, by address
let app;
const errors = [];
const view = (name) => import(pathToFileURL(path.join(JS, 'views', `${name}.js`)).href);
const toasts = (type) => [...document.querySelectorAll(`#toastContainer .toast.${type} span`)].map((el) => el.textContent);
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

test.before(() => {
  const { window } = new JSDOM('<div id="app"></div><div id="toastContainer"></div>', { url: 'http://localhost/app' });
  Object.assign(globalThis, {
    window, document: window.document, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    prompt: () => 'x', confirm: () => true, HTMLElement: window.HTMLElement, Event: window.Event,
  });
  localStorage.setItem('rd_lang', 'en');
  globalThis.fetch = async (url, options = {}) => {
    const status = (options.method || 'GET') === 'GET' ? 200 : 400;
    const [code, body] = answers[url.split('?')[0]] || (status === 200 ? [200, []] : [400, { error: REFUSED }]);
    return { ok: code < 400, status: code, statusText: '', json: async () => body };
  };
  process.on('unhandledRejection', (err) => errors.push(err));
});
test.beforeEach(() => {
  answers = {};
  errors.length = 0;
  document.getElementById('toastContainer').innerHTML = '';
  app = document.getElementById('app');
});
async function open(name, hash) {
  window.location.hash = hash;
  await (await view(name)).render(app);
  await settle();
}
function refused(hash) {
  assert.deepEqual(errors, []);
  assert.deepEqual(toasts('error'), [REFUSED]);
  assert.deepEqual(toasts('success'), []);
  assert.equal(window.location.hash, hash);
}

for (const [name, hash, button] of [
  ['kiosk', '#/kiosk', 'newKioskBtn'],
  ['layout-editor', '#/layouts', 'newLayoutBtn'],
  ['video-wall', '#/walls', 'newWallBtn'],
  ['teams', '#/teams', 'newTeamBtn'],
]) {
  test(`${name}: a refused "new" shows the server's message and stays on the page`, async () => {
    await open(name, hash);
    document.getElementById(button).click();
    await settle();
    refused(hash);
  });
}

test('schedule: a refused delete is not reported as deleted', async () => {
  answers['/api/devices'] = [200, [{ id: 'd1', name: 'D' }]];
  const start = new Date();
  start.setHours(9, 0, 0, 0);
  const end = new Date(start);
  end.setHours(10);
  answers['/api/schedules/week'] = [200, [{ id: 's1', device_id: 'd1', title: 'S', start_time: start.toISOString(), end_time: end.toISOString(), instance_start: start.toISOString(), instance_end: end.toISOString() }]];
  await open('schedule', '#/schedule');
  const block = [...app.querySelectorAll('#calendar *')].find((el) => el.onclick && el.textContent.includes('S'));
  assert.ok(block, 'the schedule is in the calendar');
  block.click();
  document.getElementById('deleteScheduleBtn').click();
  await settle();
  refused('#/schedule');
});

test('layout editor: removing a zone with schedules is saved only after a confirmation', async () => {
  const zone = { id: 'z1', name: 'Left', x_percent: 0, y_percent: 0, width_percent: 50, height_percent: 100, zone_type: 'content', fit_mode: 'contain' };
  const sent = [];
  const asked = [];
  const { fetch, confirm } = globalThis;
  answers['/api/layouts/l1'] = [200, { id: 'l1', name: 'L', zones: [zone] }];
  await open('layout-editor', '#/layout/l1');
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    sent.push(body);
    const [code, answer] = body.confirmed_schedules === 3 ? [200, { id: 'l1', zones: [] }] : [409, { error: 'x', code: 'ZONES_HAVE_SCHEDULES', schedules: 3 }];
    return { ok: code < 400, status: code, statusText: '', json: async () => answer };
  };
  try {
    for (const agree of [false, true]) {
      globalThis.confirm = (question) => { asked.push(question); return agree; };
      if (!agree) { document.querySelector('[data-zone-idx="0"]').click(); document.getElementById('deleteZoneBtn').click(); }
      document.getElementById('saveLayoutBtn').click();
      await settle();
      assert.deepEqual(toasts('error'), []);
      assert.equal(toasts('success').length, agree ? 1 : 0);
    }
  } finally {
    Object.assign(globalThis, { fetch, confirm });
  }
  assert.match(asked[0], /^3 schedules /);
  assert.deepEqual(sent.map((b) => b.confirmed_schedules), [undefined, undefined, 3]);
  assert.deepEqual(sent[2].zones, []);
});

test('layouts: a layout whose zones have schedules is deleted only after a confirmation', async () => {
  const { fetch, confirm } = globalThis;
  answers['/api/layouts'] = [200, [{ id: 'l1', name: 'L', zones: [], zone_count: 1, is_template: 0 }]];
  await open('layout-editor', '#/layouts');
  const sent = [];
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    if (options.method !== 'DELETE') return fetch(url, options);
    sent.push(url);
    const [code, answer] = url.endsWith('?confirmed_schedules=3') ? [200, { success: true }] : [409, { error: 'x', code: 'ZONES_HAVE_SCHEDULES', schedules: 3 }];
    return { ok: code < 400, status: code, statusText: '', json: async () => answer };
  };
  try {
    for (const agree of [false, true]) {
      globalThis.confirm = (question) => { asked.push(question); return agree || !/^3 schedules/.test(question); };
      document.querySelector('[data-delete-layout="l1"]').click();
      await settle();
      assert.deepEqual(toasts('error'), []);
      assert.equal(document.querySelectorAll('#toastContainer .toast').length, agree ? 1 : 0);
    }
  } finally {
    Object.assign(globalThis, { fetch, confirm });
  }
  assert.match(asked[1], /^3 schedules use a zone of this layout/);
  assert.deepEqual(sent, ['/api/layouts/l1', '/api/layouts/l1', '/api/layouts/l1?confirmed_schedules=3']);
});

test('teams: the page says that Teams is switched off', async () => {
  answers['/api/teams'] = [503, { error: 'Teams temporarily unavailable' }];
  await open('teams', '#/teams');
  assert.match(app.textContent, /Teams is switched off/);
  assert.equal(document.getElementById('newTeamBtn'), null);
  answers['/api/teams/undefined'] = [503, { error: 'Teams temporarily unavailable' }];
  answers['/api/teams/undefined/devices'] = answers['/api/teams/undefined'];
  await open('teams', '#/team/undefined');
  assert.match(app.textContent, /Teams is switched off/);
  assert.deepEqual(errors, []);
  assert.deepEqual(toasts('error'), []);
});

test('texts: new passwords need 8 characters, and SSO-only ends other sessions', () => {
  for (const lang of LANGUAGES) {
    for (const key of ['auth.placeholder_register_password', 'auth.error_password_min_8']) {
      const line = texts(lang).split('\n').find((l) => l.includes(key));
      assert.ok(line && / 8 /.test(line.split(key)[1]), `${lang}: ${key}`);
    }
  }
  assert.match(fs.readFileSync(path.join(JS, 'views/login.js'), 'utf8'), /password\.length < 8/);
  assert.doesNotMatch(texts('en'), /stay valid until they expire/);
});

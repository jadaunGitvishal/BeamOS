'use strict';

// The Designer (frontend/js/views/designer.js) and the check every design goes through
// (frontend/js/design-clean.js). The real code runs in jsdom, and the published HTML is
// executed there. fixtures/designer-before-*.html is what the Designer produced for
// fixtures/designer-normal-design.json before the check existed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const JS = path.join(__dirname, '../../frontend/js');
const readFile = (f) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const fixture = (f) => readFile(path.join(__dirname, 'fixtures', f));
const source = ['utils.js', 'design-clean.js', 'views/designer.js']
  .map((f) => readFile(path.join(JS, f)).replace(/^import .*$/gm, '').replace(/^export /gm, '')).join('\n');

const NORMAL = JSON.parse(fixture('designer-normal-design.json'));
const byType = (type) => NORMAL.elements.find((el) => el.type === type);
const TYPES = [...new Set(NORMAL.elements.map((el) => el.type))];
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const MARKUP = 'x"\'><img src=y onerror="window.hit=1"><script>window.hit=1</script>';
const HARMFUL = [
  MARKUP,
  "');window.hit=1;//",
  '</script><script>window.hit=1</script>',
  '</style><script>window.hit=1</script>',
  'red;background:url(https://evil.example/x)',
  'javascript:window.hit=1',
  'java\nscript:window.hit=1',
  'data:text/html,<script>window.hit=1</script>',
  'data:image/svg+xml,<svg onload="window.hit=1"/>',
  '//evil.example/x',
  '\ud800',
  [MARKUP], { toString: MARKUP }, Infinity, NaN, -1e9, 1e9,
];
const FREE_TEXT = { text: ['text'], weather: ['location'], qr: ['data'], countdown: ['label'] };

const wait = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(check) {
  for (let i = 0; i < 200 && !check(); i++) await wait(10);
  assert.ok(check(), 'timed out');
}

// The Designer page, opened. run(code) runs in the module's scope.
function open(t, { aiAnswer } = {}) {
  const dom = new JSDOM('<div id="app"></div>', { runScripts: 'outside-only', url: 'http://localhost/app' });
  const { window } = dom;
  t.after(() => window.close());
  Object.assign(window, {
    toasts: [], answer: null, picked: null, saved: null,
    t: (key, vars) => key + (vars ? JSON.stringify(vars) : ''),
    showToast: (message, type) => window.toasts.push({ message, type }),
    api: { aiGenerateDesign: async () => aiAnswer },
    prompt: () => window.answer,
    fetch: async () => ({ json: async () => ({}) }),
  });
  window.HTMLInputElement.prototype.click = function click() { window.picked = this; };
  window.eval(`(() => { ${source}\nwindow.run = (code) => eval(code); })();`);
  const { run } = window;
  run("render(document.getElementById('app'))");
  const $ = (id) => window.document.getElementById(id);
  return {
    window, $, run,
    state: () => JSON.parse(run('JSON.stringify({ elements, bgValue, bgImageDataUrl })')),
    show(design, selected = -1) {
      window.input = design;
      run(`elements = input.elements; bgValue = input.bgValue || '#000000'; bgImageDataUrl = input.bgImageDataUrl || null; selectedIdx = ${selected}; redraw();`);
    },
    async pickFile(button, content, name = 'design.json', type = 'application/json') {
      $(button).onclick();
      const input = window.picked;
      Object.defineProperty(input, 'files', { value: [new window.File([content], name, { type })] });
      input.onchange({ target: input });
    },
    toast: () => window.toasts.at(-1),
  };
}

function assertHarmless(root, label) {
  for (const node of root.querySelectorAll('*')) {
    assert.notEqual(node.tagName, 'SCRIPT', `${label}: script`);
    for (const { name, value } of node.attributes) {
      assert.ok(!name.startsWith('on'), `${label}: ${name}`);
      if (name === 'src') assert.match(value, /^(https?:\/\/|\/api\/content\/|\/uploads\/content\/|data:image\/(png|jpeg|webp|gif);base64,)/, label);
    }
  }
}

// Runs published HTML as a display would, with a fixed clock. Timers fire once, at once.
async function runPublished(html) {
  const requests = [];
  const errors = [];
  const { window } = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, {
    runScripts: 'dangerously',
    beforeParse(w) {
      const RealDate = w.Date;
      w.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [1798000000000])); } };
      w.setInterval = (fn) => fn();
      w.onerror = (message) => errors.push(message);
      w.fetch = async (url) => {
        requests.push(url);
        return { json: async () => (url.includes('wttr.in')
          ? { current_condition: [{ temp_C: 20, temp_F: 68, weatherDesc: [{ value: 'Sunny' }] }] }
          : { items: [{ title: 'One' }, { title: 'Two' }] }) };
      };
    },
  });
  await wait();
  const { body } = window.document;
  const result = { hit: window.hit, requests, errors, scripts: body.querySelectorAll('script').length, elements: body.querySelectorAll('*').length };
  body.querySelectorAll('script').forEach((s) => s.remove());
  body.querySelectorAll('*').forEach((n) => { n.removeAttribute('data-url'); n.removeAttribute('data-date'); });
  Object.assign(result, { html: body.innerHTML.replace(/\s*\n\s*/g, ''), handlers: [...body.querySelectorAll('*')].flatMap((n) => [...n.attributes]).filter((a) => a.name.startsWith('on')).length });
  window.close();
  return result;
}

test('a normal design is unchanged by the check', (t) => {
  const page = open(t);
  page.window.input = NORMAL;
  const clean = JSON.parse(page.run('JSON.stringify(cleanDesign(input))'));
  assert.deepEqual(clean, { ...NORMAL, bgImageDataUrl: null, dropped: 0, backgroundDropped: false });
});

test('a normal design looks the same as before, in the preview and after publishing', async (t) => {
  const page = open(t);
  // The template output itself, before the page fills in clocks and news.
  page.run(`window.stand = { style: {}, innerHTML: '' }; const real = document.getElementById.bind(document);
    document.getElementById = (id) => id === 'designPreview' ? stand : id === 'layerList' || id.includes('_') ? null : real(id);`);
  page.show(NORMAL);
  assert.equal(page.window.stand.innerHTML.replace(' sandbox="allow-scripts"', ''), fixture('designer-before-preview.html'));
  assert.equal(page.window.stand.style.background, NORMAL.bgValue);

  const before = await runPublished(fixture('designer-before-published.html'));
  const after = await runPublished(page.run('generateInnerHTML()'));
  assert.deepEqual(after, before);
  assert.deepEqual(before.errors, []);
  assert.match(after.html, /68°F Sunny.*20°C Sunny.*One {2}• {2}Two.*\d+d \d+h \d+m/);
});

test('harmful values in every field of every element type are dropped or stay plain text', async (t) => {
  const page = open(t);
  const kept = [];
  for (const type of TYPES) {
    const good = byType(type);
    for (const field of Object.keys(good)) {
      for (const [i, value] of HARMFUL.entries()) {
        page.window.input = { ...good, [field]: value };
        const clean = page.run('cleanElement(input)');
        const allowed = FREE_TEXT[type]?.includes(field) && typeof value === 'string' && value !== '\ud800';
        assert.equal(!!clean, !!allowed, `${type}.${field}, harmful value ${i}`);
        if (clean) kept.push(JSON.parse(JSON.stringify(clean)));
      }
    }
    page.window.input = { ...good, onclick: MARKUP, extra: 1 };
    assert.deepEqual(Object.keys(page.run('cleanElement(input)')).sort(), Object.keys(good).sort(), `${type}: unknown fields`);
  }
  assert.equal(kept.length, 40);
  const design = { elements: kept };
  for (let i = 0; i < kept.length; i++) {
    page.show(design, i);
    assertHarmless(page.$('propFields'), `properties of ${kept[i].type}`);
  }
  assertHarmless(page.$('designPreview'), 'preview');
  assertHarmless(page.$('layerList'), 'layers');
  assert.equal(page.$('layerList').querySelectorAll('[data-layer]')[0].textContent.includes(MARKUP), true, 'shown as text');
  const out = await runPublished(page.run('generateInnerHTML()'));
  assert.equal(out.hit, undefined);
  assert.equal(out.handlers, 0);
  assert.deepEqual(out.errors, []);
  assert.equal(page.window.hit, undefined);
});

test('the templates escape by themselves, also without the check', async (t) => {
  const page = open(t);
  for (const type of TYPES) {
    const good = byType(type);
    const bad = Object.fromEntries(Object.entries(good).map(([k, v]) => [k, k === 'type' || typeof v === 'boolean' ? v : MARKUP]));
    const size = async (el) => {
      page.show({ elements: [el] }, 0);
      const nodes = ['designPreview', 'propFields', 'layerList'].map((id) => {
        const all = [...page.$(id).querySelectorAll('*')];
        assert.ok(!all.some((n) => n.tagName === 'SCRIPT' || [...n.attributes].some((a) => a.name.startsWith('on'))), `${type} in ${id}`);
        return all.length;
      });
      const out = await runPublished(page.run('generateInnerHTML()'));
      assert.equal(out.hit, undefined, type);
      return [...nodes, out.elements, out.scripts, out.handlers];
    };
    assert.deepEqual(await size(bad), await size(good), type);
  }
});

test('addresses, colours, dates and backgrounds', (t) => {
  const page = open(t);
  const valid = (type, field, value) => { page.window.input = value; return page.run(`isFieldValid('${type}', '${field}', input)`); };
  for (const [type, field] of [['webpage', 'url'], ['video', 'src'], ['ticker', 'feedUrl'], ['image', 'src']]) {
    for (const ok of ['https://example.com/a?b=1&c=2', 'HTTP://10.0.0.5:8080/x', '/api/content/1b2c-3d/file', '/uploads/content/a-b_1.mp4']) assert.equal(valid(type, field, ok), true, `${type} ${ok}`);
    for (const bad of ['', 'example.com', 'ftp://example.com/x', 'blob:http://x/y', 'file:///c:/x', 'https://', '/api/users', '/api/content/../users/file', '/uploads/content/..', '\\\\host\\x', `https://example.com/${'x'.repeat(2048)}`]) assert.equal(valid(type, field, bad), false, `${type} ${bad}`);
    assert.equal(valid(type, field, PNG), type === 'image', `${type} data image`);
  }
  for (const ok of ['jpeg', 'webp', 'gif']) assert.equal(valid('image', 'src', `data:image/${ok};base64,AAAA`), true);
  for (const bad of ['data:image/svg+xml;base64,AAAA', 'data:image/png,AAAA', 'data:image/png;base64,', 'data:image/png;base64,AA"A', `data:image/png;base64,${'A'.repeat(12 * 1024 * 1024)}`]) assert.equal(valid('image', 'src', bad), false, bad.slice(0, 40));
  for (const ok of ['#fff', '#ffff', '#A1b2C3', '#a1b2c3d4', 'Red', 'transparent', 'rgb(1,2,3)', 'rgba(0, 0, 0, 0.7)', 'rgba(0,0,0,.5)', 'hsl(120, 50%, 50%)']) assert.equal(valid('text', 'color', ok), true, ok);
  for (const bad of ['', '#12345', '#ggg', 'notacolour', 'constructor', 'url(x)', 'var(--x)', 'rgb(1,2)', 'red;x:y']) assert.equal(valid('text', 'color', bad), false, bad);
  for (const ok of ['2026-04-01', '2028-02-29', '2026-04-01T18:30', '2026-04-01 18:30:00', '2026-04-01T18:30:00Z']) assert.equal(valid('countdown', 'targetDate', ok), true, ok);
  for (const bad of ['', '2026-02-31', '2026-02-31 10:00', '2027-02-29', '2026-13-01', 'tomorrow', '2026-04-01 (x)']) assert.equal(valid('countdown', 'targetDate', bad), false, bad);

  const background = (raw) => { page.window.input = { elements: [], ...raw }; return page.run('cleanDesign(input)'); };
  for (const preset of page.run('BACKGROUNDS.map((b) => b.value)')) assert.equal(background({ bgValue: preset }).bgValue, preset);
  for (const [i, bad] of HARMFUL.entries()) {
    const design = background({ bgValue: bad, bgImageDataUrl: bad });
    assert.deepEqual([design.bgValue, design.bgImageDataUrl, design.backgroundDropped], Number.isNaN(bad) ? ['#000000', null, false] : ['#000000', null, true], `harmful value ${i}`);
  }
});

test('too many elements and a file that is too large', async (t) => {
  const page = open(t);
  page.window.input = { elements: Array(205).fill(byType('text')) };
  assert.equal(page.run('cleanDesign(input).dropped'), 5);
  page.show({ elements: Array.from({ length: 200 }, () => ({ ...byType('text') })) });
  page.$('addText').onclick();
  assert.equal(page.state().elements.length, 200);
  assert.match(page.toast().message, /^designer\.toast\.too_many/);
  await page.pickFile('loadDesignBtn', 'x'.repeat(16 * 1024 * 1024 + 1));
  assert.match(page.toast().message, /^designer\.toast\.file_too_large/);
});

test('loading a file: a normal one, a harmful one, and files that are not a design', async (t) => {
  const page = open(t);
  const load = async (content) => {
    const seen = page.window.toasts.length;
    await page.pickFile('loadDesignBtn', content);
    await until(() => page.window.toasts.length > seen);
    return page.toast();
  };
  assert.deepEqual({ ...(await load(JSON.stringify(NORMAL))) }, { message: 'designer.toast.loaded', type: 'success' });
  assert.deepEqual(page.state(), { ...NORMAL, bgImageDataUrl: null });

  for (const content of ['not json', '', '[]', 'null', '"x"', '{}', '{"name":"beamos","version":"1"}', '{"elements":"x"}', '{"elements":{"length":1}}', '{"elements":[1,null,{"type":"__proto__"},{"type":["text"]}]}']) {
    assert.deepEqual({ ...(await load(content)) }, { message: 'designer.toast.invalid_file', type: 'error' }, content);
    assert.deepEqual(page.state(), { ...NORMAL, bgImageDataUrl: null }, `${content}: design unchanged`);
  }

  const good = byType('text');
  const harmful = { elements: [{ ...good, x: MARKUP }, { ...good, text: MARKUP }, { ...byType('webpage'), url: 'javascript:window.hit=1' }, { type: 'script' }], bgValue: `red}</style>${MARKUP}` };
  assert.equal((await load(JSON.stringify(harmful))).message, 'designer.toast.loaded. designer.dropped{"n":3} designer.background_dropped');
  assert.deepEqual(page.state(), { elements: [{ ...good, text: MARKUP }], bgValue: '#000000', bgImageDataUrl: null });
  assertHarmless(page.$('designPreview'), 'preview');
  assert.equal(page.$('designPreview').querySelector('[data-idx]').textContent, MARKUP);
});

test('AI answers: a normal one, a harmful one, and one that is not a design', async (t) => {
  const ask = async (aiAnswer) => {
    const page = open(t, { aiAnswer });
    page.show(NORMAL);
    page.$('aiPrompt').value = 'a sign';
    await page.$('aiGenerateBtn').onclick();
    return { page, status: page.$('aiStatus').textContent, state: page.state() };
  };
  // The shape normalizeDesign() in routes/ai.js answers with.
  const answer = {
    background: '#112233',
    elements: [
      { type: 'shape', shape: 'rect', x: 0, y: 0, width: 100, height: 20, color: '#ff0000', opacity: 0.5, radius: 0 },
      { type: 'text', x: 5, y: 5, text: 'Sale', fontSize: 90, fontFamily: 'Arial', color: '#fff', bold: true, shadow: false },
    ],
  };
  const normal = await ask({ ...answer, backgroundImage: PNG });
  assert.equal(normal.status, 'designer.ai.done{"n":2}');
  assert.deepEqual(normal.state, { elements: answer.elements, bgValue: '#112233', bgImageDataUrl: PNG });
  assert.match(normal.page.$('designPreview').style.background, /iVBORw0KGgo=/);

  const harmful = await ask({ background: MARKUP, backgroundImage: `x)${MARKUP}`, elements: [answer.elements[1], { ...answer.elements[1], color: MARKUP }, { type: 'image', x: 1, y: 1, width: 5, height: 5, src: 'javascript:window.hit=1' }] });
  assert.equal(harmful.status, 'designer.ai.done{"n":1} designer.dropped{"n":2} designer.background_dropped');
  assert.equal(harmful.state.elements.length, 1);
  assert.equal(harmful.state.bgImageDataUrl, null);
  assertHarmless(harmful.page.$('designPreview'), 'preview');

  for (const wrong of [null, 'text', { elements: 'x' }, { elements: [{ type: 'x' }] }]) {
    const { status, state } = await ask(wrong);
    assert.equal(status, 'designer.ai.failed');
    assert.deepEqual(state, { ...NORMAL, bgImageDataUrl: null });
  }
});

test('values the user types: prompts, the properties panel and picked images', async (t) => {
  const page = open(t);
  const { window, $ } = page;
  for (const [button, bad, ok, message] of [
    ['addWebpage', 'javascript:window.hit=1', ' https://example.com ', 'invalid_address'],
    ['addVideo', 'data:text/html,x', 'https://example.com/a.mp4', 'invalid_address'],
    ['addTicker', 'ftp://x/y', 'https://example.com/rss', 'invalid_address'],
    ['addCountdown', "2026-04-01');window.hit=1;//", '2030-04-01', 'invalid_value'],
  ]) {
    const n = page.state().elements.length;
    window.answer = bad; $(button).onclick();
    assert.equal(page.state().elements.length, n, button);
    assert.equal(page.toast().message, `designer.toast.${message}`);
    window.answer = ok; $(button).onclick();
    assert.equal(page.state().elements.length, n + 1, button);
  }
  assert.equal($('designPreview').querySelector('iframe').getAttribute('sandbox'), 'allow-scripts');

  const edit = (index, prop, value, finished = true) => {
    page.run(`selectedIdx = ${index}; redraw();`);
    const input = $('propFields').querySelector(`[data-prop="${prop}"]`);
    input.value = value;
    if (!finished) input.oninput?.(); else input.onchange();
    return page.state().elements[index][prop];
  };
  const shown = window.toasts.length;
  assert.equal(edit(2, 'feedUrl', 'https://example.org/f', false), 'https://example.com/rss', 'not used while typing');
  assert.equal(edit(2, 'x', '', false), 0, 'an empty number is ignored while typing');
  assert.equal(window.toasts.length, shown);
  assert.equal(edit(2, 'feedUrl', 'https://example.org/f'), 'https://example.org/f');
  assert.equal(edit(2, 'feedUrl', 'javascript:window.hit=1'), 'https://example.org/f');
  assert.equal(page.toast().message, 'designer.toast.invalid_address');
  assert.equal($('propFields').querySelector('[data-prop="feedUrl"]').value, 'https://example.org/f', 'the valid value is shown again');
  assert.equal(edit(2, 'bgColor', 'red;background:url(x)'), 'rgba(0,0,0,0.7)');
  assert.equal(edit(2, 'x', '20', false), 20);
  assert.equal(edit(3, 'label', MARKUP), MARKUP);
  assertHarmless($('propFields'), 'properties');

  await page.pickFile('addImage', '<svg onload="window.hit=1"/>', 'a.svg', 'image/svg+xml');
  await until(() => page.toast().message === 'designer.toast.invalid_image');
  assert.equal(page.state().elements.length, 4);
  await page.pickFile('addImage', 'GIF89a', 'a.gif', 'image/gif');
  await until(() => page.state().elements.length === 5);

  // The saved file loads again as the same design.
  let blob; let name;
  window.URL.createObjectURL = (b) => { blob = b; return 'blob:x'; };
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function click() { name = this.download; };
  const state = page.state();
  $('saveDesignFile').onclick();
  assert.equal(name, 'design.json');
  const reader = new window.FileReader();
  const text = await new Promise((resolve) => { reader.onload = () => resolve(reader.result); reader.readAsText(blob); });
  page.run('elements = [];');
  window.input = text;
  page.run('loadDesignText(input)');
  assert.deepEqual(page.state(), state);
  assert.equal(window.hit, undefined);
});

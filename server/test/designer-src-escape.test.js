'use strict';

// frontend/js/views/designer.js: an image or video address with quotes must stay inside its
// src attribute, in the preview and in the published output. The module is run in Node with
// its real esc() and a minimal document; its imports are the only lines replaced.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const JS = path.join(__dirname, '../../frontend/js');
const read = (f) => fs.readFileSync(path.join(JS, f), 'utf8');
const EVIL = 'x"><script>alert(1)</script><img src="y" onerror="alert(2)';
const ESCAPED = 'x&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=&quot;y&quot; onerror=&quot;alert(2)';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function designer(elements, bgImage = null) {
  const escSource = read('utils.js').match(/export function esc\(str\) \{[\s\S]*?\n\}/)[0].replace('export ', '');
  const source = read('views/designer.js').replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const preview = { style: {}, innerHTML: '' };
  const context = vm.createContext({
    t: (key) => key, api: {}, showToast() {}, input: { elements, bgImage },
    document: { getElementById: (id) => (id === 'designPreview' ? preview : id === 'layerList' ? null : { style: {} }) },
  });
  vm.runInContext(`${escSource}\n${source}
    elements = input.elements; bgImageDataUrl = input.bgImage; redraw();
    this.output = { inner: generateInnerHTML(), page: generateHTML() };`, context);
  return { preview: preview.innerHTML, ...context.output };
}
const el = (type, src) => ({ type, src, x: 1, y: 2, width: 30, height: 40, muted: true });
const count = (html, text) => html.split(text).length - 1;

test('a src with quotes cannot add HTML', () => {
  const out = designer([el('image', EVIL), el('video', EVIL)]);
  for (const [name, html] of Object.entries(out)) {
    assert.equal(count(html, `<img src="${ESCAPED}" style=`), 1, `${name}: image`);
    assert.equal(count(html, `<video src="${ESCAPED}" muted`), 1, `${name}: video`);
    assert.equal(count(html, '<img'), 1, `${name}: no added image`);
    assert.ok(!html.includes('<script') && !html.includes('onerror="'), `${name}: no script`);
  }
});

test('the background image address is escaped in the published output', () => {
  const { inner } = designer([], EVIL);
  assert.equal(count(inner, `<img src="${ESCAPED}" style=`), 1);
  assert.equal(count(inner, '<'), 1);
});

test('a normal image and video address is unchanged', () => {
  const out = designer([el('image', PNG), el('video', '/api/content/1/file')], PNG);
  for (const html of [out.preview, out.inner]) {
    assert.ok(html.includes(`<img src="${PNG}" style=`));
    assert.ok(html.includes('<video src="/api/content/1/file" muted'));
  }
});

'use strict';

// frontend/js/components/auth-image.js keeps a content thumbnail's object URL for the
// page's lifetime. After "Replace file" or a delete, forgetContentImages(id) must drop
// that entry and release its object URL - also when the request for it is still
// running - so the old image is never shown again. Run in Node with a controllable
// fetch and a minimal document; object URLs are real (node:buffer resolves them, and
// stops resolving them once revoked).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { resolveObjectURL } = require('node:buffer');

// Pending fetches, resolved by the test: [{ url, opts, resolve }]
const calls = [];
const imgs = [];
let mod;

function makeImg(src) {
  const img = { dataset: { authSrc: src }, style: {}, src: '' };
  img.removeAttribute = (name) => { if (name === 'src') img.src = ''; };
  img.addEventListener = () => {};
  imgs.push(img);
  return img;
}
function respond(i, body, status = 200) {
  calls[i].resolve({ ok: status === 200, status, blob: async () => new Blob([body]) });
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const text = async (objUrl) => (objUrl ? resolveObjectURL(objUrl)?.text() : undefined);

test.before(async () => {
  global.localStorage = { getItem: () => 'tok' };
  global.document = { querySelectorAll: () => imgs };
  global.fetch = (url, opts) => new Promise((resolve) => calls.push({ url, opts, resolve }));
  // no IntersectionObserver: hydrateAuthImages loads at once
  mod = await import(pathToFileURL(path.join(__dirname, '../../frontend/js/components/auth-image.js')).href);
});

test('a thumbnail is fetched once and reused', async () => {
  const a = makeImg('/api/content/c1/thumbnail');
  mod.loadAuthImage(a);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok');
  respond(0, 'old-1');
  await tick(); await tick();
  assert.equal(await text(a.src), 'old-1');

  const b = makeImg('/api/content/c1/thumbnail');
  mod.hydrateAuthImages({ querySelectorAll: () => [b] });
  await tick();
  assert.equal(calls.length, 1, 'no second request');
  assert.equal(b.src, a.src);
});

test('after a replace: the old object URL is released and images on the page load the new one', async () => {
  const oldUrl = imgs[0].src;
  mod.forgetContentImages('c1');
  await tick(); await tick();
  assert.equal(resolveObjectURL(oldUrl), undefined, 'old object URL revoked');
  assert.equal(calls.length, 2, 'one new request for the images that showed it');
  assert.equal(calls[1].opts.cache, 'no-cache', 'revalidated, not served from the HTTP cache');
  respond(1, 'new-1');
  await tick(); await tick();
  for (const img of imgs.slice(0, 2)) assert.equal(await text(img.src), 'new-1');

  const later = makeImg('/api/content/c1/thumbnail');
  mod.loadAuthImage(later);
  await tick(); await tick();
  assert.equal(calls.length, 2, 'later renders use the new entry');
  assert.equal(await text(later.src), 'new-1');
});

test('forgotten while the request is still running: its result is dropped and the image gets the new one', async () => {
  const img = makeImg('/api/content/c2/thumbnail');
  mod.loadAuthImage(img);
  const first = calls.length - 1;
  mod.forgetContentImages('c2'); // replace finished before the old request came back
  respond(first, 'stale');
  await tick(); await tick(); await tick();
  assert.equal(calls.length, first + 2, 'the image asked again');
  assert.equal(calls[first + 1].opts.cache, 'no-cache');
  respond(first + 1, 'fresh');
  await tick(); await tick();
  assert.equal(await text(img.src), 'fresh');
});

test('after a delete: an image of the item fades out, with no retry loop', async () => {
  const img = makeImg('/api/content/c3/thumbnail');
  mod.loadAuthImage(img);
  const i = calls.length - 1;
  respond(i, 'c3');
  await tick(); await tick();
  mod.forgetContentImages('c3');
  await tick(); await tick();
  respond(i + 1, '', 404);
  await tick(); await tick(); await tick();
  assert.equal(img.style.opacity, '0.25');
  assert.equal(calls.length, i + 2, 'no further requests');
});

test('a failed request is not cached: the next render tries again', async () => {
  const img = makeImg('/api/content/c4/thumbnail');
  mod.loadAuthImage(img);
  const i = calls.length - 1;
  respond(i, '', 500);
  await tick(); await tick();
  assert.equal(img.style.opacity, '0.25');
  mod.loadAuthImage(makeImg('/api/content/c4/thumbnail'));
  assert.equal(calls.length, i + 2);
  respond(i + 1, 'ok');
});

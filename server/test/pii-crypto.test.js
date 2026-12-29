'use strict';

// lib/pii-crypto.js: encryption, lookup codes and settings. Keys are made here, per run.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const path = require('path');
const { createPiiCrypto, parseSettings, fileKeyIdOf } = require('../lib/pii-crypto');
const { generate } = require('../scripts/generate-pii-keys');
const { TEST_ONLY_KEYS } = require('./helpers/pii-test-keys');

const key = () => crypto.randomBytes(32);
const b64 = (k) => k.toString('base64');
const make = (encryptionKeys, activeKeyId, lookupKey, other) => createPiiCrypto(parseSettings({ encryptionKeys, activeKeyId, lookupKey }, other));
const code = (c) => (e) => e.name === 'PiiCryptoError' && e.code === c;

const K1 = key(), K2 = key(), LK = key();
const pii = make(`k1:${b64(K1)}`, 'k1', b64(LK));
const CTX = 'users.phone';

test('round trip; null stays null; a new IV every time', () => {
  for (const v of ['+919800000001', '', 'नमस्ते 😀', 'a:b:c', 'x'.repeat(5000)]) assert.equal(pii.decrypt(pii.encrypt(v, CTX), CTX), v);
  assert.equal(pii.encrypt(null, CTX), null);
  assert.equal(pii.decrypt(null, CTX), null);
  const a = pii.encrypt('same', CTX);
  assert.match(a, /^v1:k1:[A-Za-z0-9_-]+$/);
  assert.notEqual(a, pii.encrypt('same', CTX));
});

test('wrong key, unknown key and wrong context throw', () => {
  const stored = pii.encrypt('secret-value', CTX);
  assert.throws(() => make(`k1:${b64(K2)}`, 'k1', b64(LK)).decrypt(stored, CTX), code('PII_DECRYPT_FAILED'));
  assert.throws(() => make(`k2:${b64(K2)}`, 'k2', b64(LK)).decrypt(stored, CTX), code('PII_UNKNOWN_KEY'));
  assert.throws(() => pii.decrypt(stored, 'users.email'), code('PII_DECRYPT_FAILED'));
  // The key ID is authenticated too: the same key under another name does not open it.
  assert.throws(() => make(`kX:${b64(K1)}`, 'kX', b64(LK)).decrypt(stored.replace('v1:k1:', 'v1:kX:'), CTX), code('PII_DECRYPT_FAILED'));
  for (const ctx of [undefined, '', 'users', 'a.b.c', 'a:b.c']) {
    assert.throws(() => pii.encrypt('x', ctx), code('PII_BAD_INPUT'));
    assert.throws(() => pii.decrypt(stored, ctx), code('PII_BAD_INPUT'));
  }
});

test('any damage throws and never returns the stored text', () => {
  const stored = pii.encrypt('secret-value', CTX);
  const data = stored.split(':')[2];
  for (let i = 0; i < data.length; i++) {
    const bad = `v1:k1:${data.slice(0, i)}${data[i] === 'A' ? 'B' : 'A'}${data.slice(i + 1)}`;
    assert.throws(() => pii.decrypt(bad, CTX), (e) => e.name === 'PiiCryptoError' && !e.message.includes(data));
  }
  for (const bad of ['', 'plain text', 'v1:k1:', 'v1:k1', `v2:k1:${data}`, `${stored}:x`, `${stored}=`, `${stored} `, stored.slice(0, 20), 42, {}]) {
    assert.throws(() => pii.decrypt(bad, CTX), code('PII_MALFORMED'), String(bad));
  }
});

test('only text is encrypted', () => {
  for (const bad of [42, {}, true, 'broken \ud800']) assert.throws(() => pii.encrypt(bad, CTX), code('PII_BAD_INPUT'));
});

test('old and new key together: new values use the active key, old ones still open', () => {
  const old = pii.encrypt('before', CTX);
  const both = make(`k1:${b64(K1)}, k2:${K2.toString('hex')}`, 'k2', b64(LK));
  assert.equal(both.decrypt(old, CTX), 'before');
  const now = both.encrypt('after', CTX);
  assert.match(now, /^v1:k2:/);
  assert.equal(both.decrypt(now, CTX), 'after');
  assert.equal(both.lookup('a@b.com', 'email'), pii.lookup('a@b.com', 'email'));
});

test('lookup codes: stable, normalised as at sign-in, separate per type and key', () => {
  const email = pii.lookup('user@example.com', 'email');
  assert.match(email, /^[0-9a-f]{64}$/);
  assert.equal(pii.lookup('  User@Example.COM ', 'email'), email);
  // Pinned: a changed formula would make every stored code useless.
  assert.equal(email, crypto.createHmac('sha256', LK).update('v1:email:user@example.com').digest('hex'));
  // Unlike the database's comparison, an accent makes another address.
  assert.notEqual(pii.lookup('usér@example.com', 'email'), email);

  const phone = pii.lookup('+919800000001', 'phone');
  for (const same of ['98000 00001', '09800000001', '+91 98000-00001']) assert.equal(pii.lookup(same, 'phone'), phone);
  assert.notEqual(pii.lookup('+919800000002', 'phone'), phone);

  assert.notEqual(make(`k1:${b64(K1)}`, 'k1', b64(key())).lookup('user@example.com', 'email'), email);
  assert.equal(pii.lookup(null, 'email'), null);
  for (const [v, type] of [['', 'email'], ['  ', 'email'], ['98abc00000001', 'phone'], ['12', 'phone'], [5, 'email'], ['x', 'name'], ['x', 'toString']]) {
    assert.throws(() => pii.lookup(v, type), code('PII_BAD_INPUT'));
  }
});

test('files: round trip; bound to the ID, the column and the key; damage is found', () => {
  const id = 'photo-1', CONTEXT = 'field_visit_photos.file';
  for (const bytes of [Buffer.alloc(0), crypto.randomBytes(100000)]) assert.ok(pii.decryptBytes(pii.encryptBytes(bytes, CONTEXT, id), CONTEXT, id).equals(bytes));
  const file = pii.encryptBytes(Buffer.from('picture'), CONTEXT, id);
  assert.equal(file.subarray(0, 18).toString(), 'beamos-file:v1:k1\n');
  assert.equal(fileKeyIdOf(file), 'k1');
  assert.ok(!file.equals(pii.encryptBytes(Buffer.from('picture'), CONTEXT, id)));
  const both = make(`k1:${b64(K1)},k2:${b64(K2)}`, 'k2', b64(LK));
  assert.equal(fileKeyIdOf(both.encryptBytes(Buffer.from('x'), CONTEXT, id)), 'k2');
  assert.equal(both.decryptBytes(file, CONTEXT, id).toString(), 'picture');
  assert.throws(() => pii.decryptBytes(file, CONTEXT, 'photo-2'), code('PII_DECRYPT_FAILED'));
  assert.throws(() => pii.decryptBytes(file, CTX, id), code('PII_DECRYPT_FAILED'));
  // Another key ID with the same key, and every changed or missing byte.
  assert.throws(() => make(`k3:${b64(K1)}`, 'k3', b64(LK)).decryptBytes(Buffer.from(file.toString('latin1').replace('k1', 'k3'), 'latin1'), CONTEXT, id), code('PII_DECRYPT_FAILED'));
  assert.throws(() => make(`k2:${b64(K2)}`, 'k2', b64(LK)).decryptBytes(file, CONTEXT, id), code('PII_UNKNOWN_KEY'));
  for (let i = 0; i < file.length; i++) {
    const bad = Buffer.from(file);
    bad[i] ^= 1;
    assert.throws(() => pii.decryptBytes(bad, CONTEXT, id), { name: 'PiiCryptoError' });
    assert.throws(() => pii.decryptBytes(file.subarray(0, i), CONTEXT, id), { name: 'PiiCryptoError' });
  }
  assert.throws(() => pii.encryptBytes('text', CONTEXT, id), code('PII_BAD_INPUT'));
  assert.throws(() => pii.encryptBytes(file, CONTEXT, ''), code('PII_BAD_INPUT'));
});

test('settings: hex and base64 are the same key; none set = refused', () => {
  assert.equal(make(`k1:${K1.toString('hex')}`, 'k1', LK.toString('base64url')).decrypt(pii.encrypt('v', CTX), CTX), 'v');
  assert.throws(() => parseSettings({ encryptionKeys: '', activeKeyId: ' ', lookupKey: undefined }), code('PII_NOT_CONFIGURED'));
});

test('the keys of the tests are refused in production, in every form', () => {
  const [id, hex] = TEST_ONLY_KEYS.PII_ENCRYPTION_KEYS.split(':'), lookup = TEST_ONLY_KEYS.PII_LOOKUP_KEY;
  const parse = (e, a, l, production) => parseSettings({ encryptionKeys: e, activeKeyId: a, lookupKey: l }, [], { production });
  parse(`${id}:${hex}`, id, lookup, false);
  for (const text of [hex, Buffer.from(hex, 'hex').toString('base64')]) {
    assert.throws(() => parse(`k1:${b64(K1)},k2:${text}`, 'k1', b64(LK), true), /PII_ENCRYPTION_KEYS entry 2 is a public test-only key/);
  }
  assert.throws(() => parse(`k1:${b64(K1)}`, 'k1', lookup, true), /PII_LOOKUP_KEY is a public test-only key/);
  parse(`k1:${b64(K1)}`, 'k1', b64(LK), true);
});

test('bad settings are refused, naming the setting and never its value', () => {
  const k1 = b64(K1), k2 = b64(K2), lk = b64(LK), short = b64(crypto.randomBytes(16));
  const cases = [
    [`k1:${k1}`, 'k1', '', /PII_LOOKUP_KEY must be set/],
    [`k1:${k1}`, '', lk, /PII_ACTIVE_KEY_ID must be set/],
    ['', 'k1', lk, /PII_ENCRYPTION_KEYS must be set/],
    ['', '', lk, /PII_ENCRYPTION_KEYS and PII_ACTIVE_KEY_ID must be set/],
    [`k1:${short}`, 'k1', lk, /PII_ENCRYPTION_KEYS entry 1/],
    [`k1:${k1}`, 'k1', short, /PII_LOOKUP_KEY must be 32 bytes/],
    [k1, 'k1', lk, /PII_ENCRYPTION_KEYS entry 1/],
    [`${k1}:k1`, 'k1', lk, /PII_ENCRYPTION_KEYS entry 1/],
    [`k1:${k1},`, 'k1', lk, /PII_ENCRYPTION_KEYS entry 2/],
    [`k1:${k1},k1:${k2}`, 'k1', lk, /entry 2 repeats a key ID/],
    [`k1:${k1},k2:${K1.toString('hex')}`, 'k1', lk, /entry 2 is the same key as PII_ENCRYPTION_KEYS entry 1/],
    [`k1:${k1}`, 'k1', k1, /PII_LOOKUP_KEY is the same key as PII_ENCRYPTION_KEYS entry 1/],
    [`k1:${k1}`, k2, lk, /PII_ACTIVE_KEY_ID is not one of/],
  ];
  const refused = (args, re) => assert.throws(() => make(...args), (e) => {
    assert.equal(e.code, 'PII_BAD_SETTINGS');
    assert.match(e.message, re);
    for (const secret of [k1, k2, lk, short, K1.toString('hex')]) assert.ok(!e.message.includes(secret), 'the message shows a key');
    return true;
  });
  for (const [a, b, c, re] of cases) refused([a, b, c], re);
  const other = [{ name: 'DATA_ENCRYPTION_KEY', key: K2 }];
  refused([`k1:${k2}`, 'k1', lk, other], /same key as DATA_ENCRYPTION_KEY/);
  refused([`k1:${k1}`, 'k1', k2, other], /same key as DATA_ENCRYPTION_KEY/);
});

test('generate-pii-keys: usable keys, new every time, only to a terminal', () => {
  const read = (lines) => Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const s = read(generate(['2027a']));
  assert.doesNotThrow(() => make(s.PII_ENCRYPTION_KEYS, s.PII_ACTIVE_KEY_ID, s.PII_LOOKUP_KEY));
  assert.notEqual(read(generate(['2027a'])).PII_LOOKUP_KEY, s.PII_LOOKUP_KEY);
  const added = generate(['--add', '2027b']).at(-1);
  assert.doesNotThrow(() => make(`${s.PII_ENCRYPTION_KEYS},${added}`, '2027b', s.PII_LOOKUP_KEY));
  assert.match(generate(['--lookup']).join(), /^PII_NEW_LOOKUP_KEY=[\w+/]{43}=$/);
  for (const bad of [[], ['a:b'], ['--add'], ['a', 'b'], ['--lookup', 'a']]) assert.throws(() => generate(bad), /usage/);
  const piped = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'generate-pii-keys.js'), '2027a'], { encoding: 'utf8' });
  assert.equal(piped.status, 1);
  assert.equal(piped.stdout, '');
});

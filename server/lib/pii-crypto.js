'use strict';

// Encryption and lookup codes for personal data (docs/encryption.md, section 4d).
// Separate from lib/secretbox.js and its DATA_ENCRYPTION_KEY.
//
//   encrypt(value, 'users.phone')  -> "v1:<keyId>:<data>", with the active key
//   decrypt(stored, 'users.phone') -> the value, with the key named in it
//   lookup(value, 'email')         -> a code that is the same for the same email or phone,
//                                     to find or compare a value without decrypting
//   encryptBytes(bytes, 'table.column', id), decryptBytes(...)   the same for a whole file,
//                                     bound to its ID (lib/photo-files.js)
//
// null stays null. Nothing else that goes wrong is ever returned as a value: a wrong key,
// damaged data or a value moved to another column throws a PiiCryptoError with a `code`.
//
// Errors never contain a key, a setting's value or personal data.

const crypto = require('crypto');
const { normalizePhone } = require('./field-phone');
const { looksLikePhone } = require('./user-phone');

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const CONTEXT = /^[a-z0-9_]+\.[a-z0-9_]+$/;
// An encrypted file: "beamos-file:v1:<keyId>\n", then IV, tag and data.
const FILE_START = `beamos-file:${VERSION}:`;
const FILE_START_MAX = FILE_START.length + 32 + 1;

class PiiCryptoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PiiCryptoError';
    this.code = code;
  }
}
const fail = (code, message) => { throw new PiiCryptoError(code, message); };
const badSettings = (message) => fail('PII_BAD_SETTINGS', message);

// Keys for tests and GitHub checks (test/helpers/pii-test-keys.js) are 32 bytes that start with
// this text. They are public, so a production server refuses them.
const TEST_ONLY = Buffer.from('TEST-ONLY-');
const isTestOnly = (key) => key.subarray(0, TEST_ONLY.length).equals(TEST_ONLY);

// 32 bytes as 64 hex characters, base64 or base64url. null when it is anything else.
function parseKey(raw) {
  const s = String(raw).trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) return null;
  return Buffer.from(s, 'base64url');   // node accepts both alphabets
}

// Reads the three settings. Throws when one is missing or not usable.
//   otherKeys: [{ name, key }] keys the server uses for something else.
//   production: refuse the test-only keys. lookupName: the setting lookupKey comes from.
function parseSettings({ encryptionKeys, activeKeyId, lookupKey }, otherKeys = [], { production = false, lookupName = 'PII_LOOKUP_KEY' } = {}) {
  const settings = { PII_ENCRYPTION_KEYS: encryptionKeys, PII_ACTIVE_KEY_ID: activeKeyId, [lookupName]: lookupKey };
  const text = Object.fromEntries(Object.entries(settings).map(([name, v]) => [name, String(v || '').trim()]));
  const missing = Object.keys(text).filter((name) => !text[name]);
  if (missing.length === 3) {
    fail('PII_NOT_CONFIGURED', 'PII_ENCRYPTION_KEYS, PII_ACTIVE_KEY_ID and PII_LOOKUP_KEY are not set. They are required: BeamOS saves '
      + 'names, emails and phone numbers only encrypted. If this database was used with keys before, set those. '
      + 'For a first setup, "node scripts/generate-pii-keys.js <keyId>" in server/ makes them. See docs/encryption.md, section 4d');
  }
  if (missing.length) badSettings(`${missing.join(' and ')} must be set too: the PII_* settings work only together`);

  // Entries are named by position: a mistyped entry could have the key where the ID belongs.
  const keys = new Map();
  const used = otherKeys.map(({ name, key }) => ({ name, key }));
  const claim = (name, key) => {
    if (production && isTestOnly(key)) badSettings(`${name} is a public test-only key. Never use it in production: make your own with scripts/generate-pii-keys.js`);
    const same = used.find((u) => u.key.equals(key));
    if (same) badSettings(`${name} is the same key as ${same.name}: every key needs its own value`);
    used.push({ name, key });
  };
  text.PII_ENCRYPTION_KEYS.split(',').forEach((entry, i) => {
    const name = `PII_ENCRYPTION_KEYS entry ${i + 1}`;
    const at = entry.indexOf(':');
    const id = entry.slice(0, Math.max(at, 0)).trim();
    if (!KEY_ID.test(id)) badSettings(`${name} must be "keyId:key", with a key ID of 1-32 letters, digits, "-" or "_"`);
    const key = parseKey(entry.slice(at + 1));
    if (!key) badSettings(`${name}: the key must be 32 bytes, as 64 hex characters or base64`);
    if (keys.has(id)) badSettings(`${name} repeats a key ID`);
    claim(name, key);
    keys.set(id, key);
  });
  const lookup = parseKey(text[lookupName]);
  if (!lookup) badSettings(`${lookupName} must be 32 bytes, as 64 hex characters or base64`);
  claim(lookupName, lookup);
  if (!keys.has(text.PII_ACTIVE_KEY_ID)) badSettings('PII_ACTIVE_KEY_ID is not one of the key IDs in PII_ENCRYPTION_KEYS');
  return { keys, activeKeyId: text.PII_ACTIVE_KEY_ID, lookupKey: lookup };
}

// The one place that says when two emails or two numbers are the same for lookup().
// Same rules as sign-in (routes/auth.js parseLoginIdentifier): emails are trimmed and
// lowercased; numbers become E.164 (lib/field-phone.js).
const NORMALIZERS = {
  email: (v) => v.trim().toLowerCase() || null,
  phone: (v) => (looksLikePhone(v) ? normalizePhone(v) : null),
};

// The key ID in an encrypted value, or null when it isn't one.
function keyIdOf(stored) {
  const [version, keyId, data] = String(stored).split(':');
  return version === VERSION && data !== undefined && KEY_ID.test(keyId) ? keyId : null;
}

// The same for an encrypted file, from its first bytes (at least FILE_START_MAX, or all of it).
function fileKeyIdOf(bytes) {
  const start = bytes.subarray(0, FILE_START_MAX).toString('latin1');
  const end = start.indexOf('\n');
  const keyId = start.slice(FILE_START.length, Math.max(end, 0));
  return start.startsWith(FILE_START) && end > 0 && KEY_ID.test(keyId) ? keyId : null;
}

// parsed: what parseSettings returned.
function createPiiCrypto(parsed) {
  const checkContext = (context) => {
    if (typeof context !== 'string' || !CONTEXT.test(context)) fail('PII_BAD_INPUT', 'the context must be "table.column"');
  };
  const checkText = (value) => {
    // Unpaired surrogates would silently change on the way through UTF-8.
    if (typeof value !== 'string' || !value.isWellFormed()) fail('PII_BAD_INPUT', 'the value must be text');
  };
  // Version, key ID and context can't contain ":", so this is unambiguous.
  const aad = (keyId, context) => Buffer.from(`${VERSION}:${keyId}:${context}`, 'utf8');

  function encryptWith(keyId, value, context) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', parsed.keys.get(keyId), iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad(keyId, context));
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return `${VERSION}:${keyId}:${Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url')}`;
  }

  function encrypt(value, context) {
    checkContext(context);
    if (value === null || value === undefined) return null;
    checkText(value);
    return encryptWith(parsed.activeKeyId, value, context);
  }

  function decrypt(stored, context) {
    checkContext(context);
    if (stored === null || stored === undefined) return null;
    const { keys } = parsed;
    const parts = typeof stored === 'string' ? stored.split(':') : [];
    const [version, keyId, data] = parts;
    if (parts.length !== 3 || version !== VERSION || !KEY_ID.test(keyId)) fail('PII_MALFORMED', `not an encrypted value (${context})`);
    const key = keys.get(keyId);
    if (!key) fail('PII_UNKNOWN_KEY', `no key with ID "${keyId}" in PII_ENCRYPTION_KEYS (${context})`);
    const buf = Buffer.from(data, 'base64url');
    // Node skips characters it doesn't know; only the exact text we wrote is accepted.
    if (buf.length < IV_BYTES + TAG_BYTES || buf.toString('base64url') !== data) fail('PII_MALFORMED', `damaged encrypted value (${context})`);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(keyId, context));
      decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch (_) {
      return fail('PII_DECRYPT_FAILED', `cannot decrypt (${context}): wrong key, damaged data, or a value from another column`);
    }
  }

  // Files. The ID comes last, so this is unambiguous too, and it differs from every aad() above:
  // a file never decrypts as a value, or as the file of another ID.
  const fileAad = (keyId, context, id) => {
    checkContext(context);
    if (typeof id !== 'string' || !id || !id.isWellFormed()) fail('PII_BAD_INPUT', 'a file needs an ID');
    return Buffer.from(`file:${VERSION}:${keyId}:${context}:${id}`, 'utf8');
  };

  function encryptBytes(bytes, context, id) {
    if (!Buffer.isBuffer(bytes)) fail('PII_BAD_INPUT', 'a file must be a Buffer');
    const keyId = parsed.activeKeyId, iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', parsed.keys.get(keyId), iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(fileAad(keyId, context, id));
    const data = [cipher.update(bytes), cipher.final()];
    return Buffer.concat([Buffer.from(`${FILE_START}${keyId}\n`), iv, cipher.getAuthTag(), ...data]);
  }

  function decryptBytes(stored, context, id) {
    const keyId = fileKeyIdOf(stored);
    if (keyId === null) fail('PII_MALFORMED', `not an encrypted file (${context})`);
    const key = parsed.keys.get(keyId);
    if (!key) fail('PII_UNKNOWN_KEY', `no key with ID "${keyId}" in PII_ENCRYPTION_KEYS (${context})`);
    const body = stored.subarray(FILE_START.length + keyId.length + 1), at = IV_BYTES + TAG_BYTES;
    if (body.length < at) fail('PII_MALFORMED', `damaged encrypted file (${context})`);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, body.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(fileAad(keyId, context, id));
    decipher.setAuthTag(body.subarray(IV_BYTES, at));
    try {
      return Buffer.concat([decipher.update(body.subarray(at)), decipher.final()]);
    } catch (_) {
      return fail('PII_DECRYPT_FAILED', `cannot decrypt (${context}): wrong key, damaged data, or the file of another ID`);
    }
  }

  const code = (type, text) => crypto.createHmac('sha256', parsed.lookupKey).update(`${VERSION}:${type}:${text}`, 'utf8').digest('hex');

  function lookup(value, type) {
    if (!Object.hasOwn(NORMALIZERS, type)) fail('PII_BAD_INPUT', `lookup type must be one of: ${Object.keys(NORMALIZERS).join(', ')}`);
    if (value === null || value === undefined) return null;
    checkText(value);
    const normal = NORMALIZERS[type](value);
    if (!normal) fail('PII_BAD_INPUT', `not a valid ${type}`);
    return code(type, normal);
  }

  return {
    encrypt,
    decrypt,
    lookup,
    encryptBytes,
    decryptBytes,
    // For lib/pii-key-check.js.
    keyIds: [...parsed.keys.keys()],
    activeKeyId: parsed.activeKeyId,
    encryptWith,
    lookupCheck: () => code('key-check', 'beamos'),
  };
}

function fromConfig(lookupName, lookupKey, moreKeys = []) {
  const config = require('../config');
  const { resolveKey } = require('./secretbox')._internal;
  const secretbox = resolveKey(config.dataEncryptionKey, config.jwtSecret);
  const otherKeys = [{ name: secretbox.source === 'DATA_ENCRYPTION_KEY' ? 'DATA_ENCRYPTION_KEY' : 'the key made from JWT_SECRET', key: secretbox.key }, ...moreKeys];
  const jwt = parseKey(config.jwtSecret);
  if (jwt) otherKeys.push({ name: 'JWT_SECRET', key: jwt });
  return createPiiCrypto(parseSettings({
    encryptionKeys: config.piiEncryptionKeys,
    activeKeyId: config.piiActiveKeyId,
    lookupKey,
  }, otherKeys, { production: process.env.NODE_ENV === 'production', lookupName }));
}

// The server's own instance, from the environment. Made on first use; lib/pii-key-check.js
// makes it at startup, so missing or bad settings stop the start.
let instance = null;
function piiCrypto() {
  if (!instance) instance = fromConfig('PII_LOOKUP_KEY', require('../config').piiLookupKey);
  return instance;
}

// The same keys with PII_NEW_LOOKUP_KEY, for scripts/change-pii-lookup-key.js only.
function withNewLookupKey() {
  const { piiLookupKey, piiNewLookupKey } = require('../config');
  if (!piiNewLookupKey.trim()) badSettings('PII_NEW_LOOKUP_KEY is not set. Put the new lookup key there: "node scripts/generate-pii-keys.js --lookup" makes one');
  return fromConfig('PII_NEW_LOOKUP_KEY', piiNewLookupKey, [{ name: 'PII_LOOKUP_KEY', key: parseKey(piiLookupKey) }]);
}

module.exports = {
  encrypt: (value, context) => piiCrypto().encrypt(value, context),
  decrypt: (stored, context) => piiCrypto().decrypt(stored, context),
  lookup: (value, type) => piiCrypto().lookup(value, type),
  piiCrypto,
  withNewLookupKey,
  keyIdOf,
  fileKeyIdOf,
  FILE_START_MAX,
  createPiiCrypto,
  parseSettings,
  PiiCryptoError,
};

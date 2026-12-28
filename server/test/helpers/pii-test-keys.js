'use strict';

// TEST-ONLY PII keys. They are public: never use them for real data. Each one is 32 bytes of
// text that starts with "TEST-ONLY-", and a server with NODE_ENV=production refuses any key
// like that (lib/pii-crypto.js). scripts/run-tests.js sets them for every test.
// .github/workflows/ci.yml has the same three values.

const hex = (text) => Buffer.from(text).toString('hex');

const TEST_ONLY_KEYS = {
  PII_ENCRYPTION_KEYS: `test-only:${hex('TEST-ONLY-pii-encryption-key-001')}`,
  PII_ACTIVE_KEY_ID: 'test-only',
  PII_LOOKUP_KEY: hex('TEST-ONLY-pii-lookup-key-0000001'),
};

module.exports = { TEST_ONLY_KEYS };

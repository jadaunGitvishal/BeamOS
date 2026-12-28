#!/usr/bin/env node
'use strict';

// Makes new keys for personal data (docs/encryption.md, section 4d) and prints them once.
// Nothing is stored: copy them straight into the secret store.
//
//   node scripts/generate-pii-keys.js <keyId>          first setup: all three settings
//   node scripts/generate-pii-keys.js --add <keyId>    a new key to add to existing ones
//   node scripts/generate-pii-keys.js --lookup         a new lookup key, for change-pii-lookup-key.js
//
// <keyId>: a name for the key, e.g. "2027a". It is not secret. Never reuse one.
// Prints to a terminal only, so that keys don't end up in a file or a build log.

const crypto = require('crypto');

function generate(args) {
  if (args.length === 1 && args[0] === '--lookup') return [`PII_NEW_LOOKUP_KEY=${crypto.randomBytes(32).toString('base64')}`];
  const add = args[0] === '--add';
  const [keyId, ...rest] = add ? args.slice(1) : args;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId || '') || keyId.startsWith('--') || rest.length) {
    throw new Error('usage: generate-pii-keys.js [--add] <keyId>   (1-32 letters, digits, "-" or "_"), or --lookup');
  }
  const pair = `${keyId}:${crypto.randomBytes(32).toString('base64')}`;
  if (add) return [`Add to the end of PII_ENCRYPTION_KEYS, after a comma. Keep the existing keys.`, '', pair];
  return [
    `PII_ENCRYPTION_KEYS=${pair}`,
    `PII_ACTIVE_KEY_ID=${keyId}`,
    `PII_LOOKUP_KEY=${crypto.randomBytes(32).toString('base64')}`,
  ];
}

if (require.main === module) {
  try {
    if (!process.stdout.isTTY) throw new Error('this prints secret keys, so it runs only in a terminal: the output must not go to a file or another program');
    console.log(['', ...generate(process.argv.slice(2)), '', 'Shown once and stored nowhere. Save it in the secret store now, plus the second copy.', 'If it is lost, the data encrypted with it is lost.', ''].join('\n'));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}

module.exports = { generate };

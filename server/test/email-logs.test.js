'use strict';

// services/email.js, signupEmails.js and activationNudge.js never log a recipient's
// address, a name or the body.

const test = require('node:test');
const assert = require('node:assert/strict');
const { insertUser } = require('./helpers/pii-rows');
const crypto = require('node:crypto');
const https = require('node:https');
const { PassThrough } = require('node:stream');
const { inspect } = require('node:util');

process.env.HOSTED_INSTANCE = 'true';
process.env.ADMIN_NOTIFY_EMAIL = 'owner@log.test';
const config = require('../config');
const { db } = require('../db/database');
const { sendEmail } = require('../services/email');
const { sendSignupEmails } = require('../services/signupEmails');
const { runActivationNudgeSweep } = require('../services/activationNudge');
const { maskEmail, maskEmailsIn } = require('../lib/mask');

const id = `log-${crypto.randomBytes(4).toString('hex')}`;
const address = `${id}@log.test`;
let out;
test.beforeEach((t) => {
  out = [];
  for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, (...a) => out.push(a.map((x) => (typeof x === 'string' ? x : inspect(x))).join(' ')));
});
test.after(async () => {
  await db.prepare('DELETE FROM users WHERE id = ?').run(id);
  await db.close();
});
const clean = () => {
  const text = out.join('\n');
  assert.ok(text.length > 0);
  for (const s of [address, 'owner@log.test', 'Private Person', 'secret body']) assert.ok(!text.includes(s), `logs contain ${s}`);
  return text;
};

test('masking', () => {
  assert.equal(maskEmail('ann@example.com'), 'a***@example.com');
  assert.deepEqual([maskEmail(null), maskEmail('no-at'), maskEmail('@x')], ['none', '***', '***']);
  assert.equal(maskEmailsIn("bad <ann@example.com>, 'b@x.org': no"), "bad <a***@example.com>, 'b***@x.org': no");
});

test('sendEmail: not configured, restricted, sent and failed', async (t) => {
  const mail = { to: address, subject: `New signup: ${address}`, text: 'secret body' };
  assert.equal((await sendEmail(mail)).reason, 'not_configured');
  const saved = { ...config };
  t.after(() => Object.assign(config, saved));
  Object.assign(config, { graphTenantId: 't', graphClientId: 'c', graphClientSecret: 's', graphSenderEmail: 'sender@x.test', graphDevRestrictTo: 'other@x.test' });
  assert.equal((await sendEmail(mail)).reason, 'dev_restricted');
  config.graphDevRestrictTo = '';
  const msal = require('@azure/msal-node');
  t.mock.method(msal.ConfidentialClientApplication.prototype, 'acquireTokenByClientCredential', async () => ({ accessToken: 'x' }));
  let status = 202;
  t.mock.method(https, 'request', (o, cb) => ({
    on() {}, write() {},
    end() { const r = new PassThrough(); r.statusCode = status; cb(r); r.end(`{"error":"invalid recipient '${address}'"}`); },
  }));
  assert.equal((await sendEmail(mail)).sent, true);
  status = 400;
  const failed = await sendEmail(mail);
  assert.equal(failed.reason, 'graph_error');
  assert.ok(!failed.error.includes(address), 'callers log this');
  assert.match(clean(), /l\*\*\*@log\.test/);
});

test('welcome, signup notice and activation nudge log the user ID', async (t) => {
  const self = config.selfHosted;
  t.after(() => { config.selfHosted = self; });
  config.selfHosted = false;
  await insertUser(db, { id, email: address, name: 'Private Person', created_at: Math.floor(Date.now() / 1000) - 5 * 86400 });
  sendSignupEmails({ id }, { headers: {}, socket: {} });
  for (let i = 0; i < 100 && !(await db.prepare('SELECT welcome_email_sent_at AS at FROM users WHERE id = ?').get(id)).at; i++) await new Promise((r) => setTimeout(r, 20));
  await runActivationNudgeSweep();
  const text = clean();
  for (const s of [`welcome -> user ${id}`, `admin-notify for user ${id}`, `nudge -> user ${id}`]) assert.ok(text.includes(s), s);
});

'use strict';

// Sign in with Google: the OpenID Connect authorization code flow, run by the server.
//
//   1. begin()     a new state, nonce and PKCE verifier; the browser goes to Google.
//                  They wait in a sealed cookie (FLOW_COOKIE), so no server memory is
//                  needed and only the browser that started can finish.
//   2. complete()  Google sends the browser back with a code. The state must match the
//                  cookie; the code is exchanged server to server with the client secret
//                  and the PKCE verifier; the ID token is verified and its nonce compared.
//   3. The verified identity goes into a second sealed cookie (RESULT_COOKIE) for the
//      page to collect with one POST. A session token never appears in an address.
//
// Cookies are AES-256-GCM sealed (lib/secretbox.js), HttpOnly, SameSite=Lax, and sent
// only to /api/auth/google. The routes and account rules are in routes/auth.js.

const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const config = require('../config');
const secretbox = require('./secretbox');

const COOKIE_PATH = '/api/auth/google';
const CALLBACK_PATH = '/api/auth/google/callback';
const FLOW_COOKIE = 'beamos_google_flow';
const RESULT_COOKIE = 'beamos_google_result';
const FLOW_SECONDS = 10 * 60;
const RESULT_SECONDS = 2 * 60;

// Google's addresses. Not a setting; a local stand-in for tests replaces them in place.
const ENDPOINTS = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
};

// null when GOOGLE_REDIRECT_URI can be used, else why not.
function redirectProblem(uri) {
  let url;
  try { url = new URL(uri); } catch { return 'GOOGLE_REDIRECT_URI must be a full address'; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return 'GOOGLE_REDIRECT_URI must start with https:// (http:// only for localhost)';
  }
  if (url.pathname !== CALLBACK_PATH || url.search || url.hash) {
    return `GOOGLE_REDIRECT_URI must end with ${CALLBACK_PATH}`;
  }
  return null;
}

// null when Google sign-in is set up, else what is missing or wrong (for the server log).
function setupProblem() {
  const missing = [
    ['GOOGLE_CLIENT_ID', config.googleClientId],
    ['GOOGLE_CLIENT_SECRET', config.googleClientSecret],
    ['GOOGLE_REDIRECT_URI', config.googleRedirectUri],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return `not set: ${missing.join(', ')}`;
  return redirectProblem(config.googleRedirectUri);
}
const isConfigured = () => setupProblem() === null;
const partlyConfigured = () =>
  !!(config.googleClientId || config.googleClientSecret || config.googleRedirectUri) && !isConfigured();

// ---- sealed cookies ----

function setSealed(res, name, data, seconds) {
  const sealed = secretbox.encrypt(JSON.stringify({ ...data, for: name, exp: Date.now() + seconds * 1000 }));
  res.cookie(name, sealed, {
    path: COOKIE_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure: String(config.googleRedirectUri).startsWith('https:'),
    maxAge: seconds * 1000,
  });
}

function clearSealed(res, name) {
  res.clearCookie(name, { path: COOKIE_PATH });
}

// The cookie's contents, or null: absent, changed, expired, or made for the other cookie.
function readSealed(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    try {
      const data = JSON.parse(secretbox.decrypt(decodeURIComponent(part.slice(at + 1).trim())));
      if (data && data.for === name && data.exp > Date.now()) return data;
    } catch { /* not ours */ }
  }
  return null;
}

// ---- the flow ----

const random = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('base64url');
function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// purpose: 'login', or 'connect' with userId (the signed-in user connecting Google).
// Sets the flow cookie and returns the Google address to send the browser to.
function begin(res, purpose, userId = null) {
  const flow = { purpose, userId, state: random(32), nonce: random(32), verifier: random(48) };
  clearSealed(res, RESULT_COOKIE);
  setSealed(res, FLOW_COOKIE, flow, FLOW_SECONDS);
  const url = new URL(ENDPOINTS.authorize);
  url.search = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: config.googleRedirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: sha256(flow.verifier),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return url.toString();
}

// Google's answer. Returns null when it doesn't belong to a flow this browser started
// (nothing is changed then), else { purpose, userId } plus `identity` or `error`
// ('cancelled' | 'failed'). `reason` is for the server log and holds no secrets.
async function complete(req, res) {
  const flow = readSealed(req, FLOW_COOKIE);
  const { state, code, error } = req.query;
  if (!flow || typeof state !== 'string' || !same(state, flow.state)) return null;
  clearSealed(res, FLOW_COOKIE); // one answer per flow
  const out = { purpose: flow.purpose, userId: flow.userId };
  if (error === 'access_denied') return { ...out, error: 'cancelled' };
  if (typeof code !== 'string' || !code) return { ...out, error: 'failed', reason: 'no code from Google' };

  let idToken;
  try {
    const r = await fetch(ENDPOINTS.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        redirect_uri: config.googleRedirectUri,
        code_verifier: flow.verifier,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.id_token) {
      return { ...out, error: 'failed', reason: `token request: ${r.status} ${String(body.error || '').slice(0, 60)}` };
    }
    idToken = body.id_token;
  } catch (err) {
    return { ...out, error: 'failed', reason: `token request: ${err.name}` };
  }
  try {
    const claims = await verifyIdToken(idToken);
    if (!same(claims.nonce || '', flow.nonce)) return { ...out, error: 'failed', reason: 'nonce differs' };
    return { ...out, identity: claims };
  } catch (err) {
    return { ...out, error: 'failed', reason: rejectReason(err) };
  }
}

// The claims of a Google ID token: signed by Google, not expired, issued to this
// server's client ID. Throws for anything else.
async function verifyIdToken(idToken) {
  if (!config.googleClientId) throw new Error('GOOGLE_CLIENT_ID is not set');
  if (typeof idToken !== 'string') throw new Error('ID token must be a string');
  const ticket = await new OAuth2Client(config.googleClientId).verifyIdToken({
    idToken,
    audience: config.googleClientId,
  });
  const p = ticket.getPayload();
  if (!p || !p.sub || !p.email) throw new Error('ID token has no sub or email');
  return {
    sub: String(p.sub),
    email: String(p.email).trim().toLowerCase(),
    email_verified: p.email_verified === true,
    name: String(p.name || '').slice(0, 255),
    picture: String(p.picture || '').length <= 500 ? String(p.picture || '') : '',
    nonce: p.nonce,
  };
}

// Never err.message as it is: the library puts the whole token in it.
function rejectReason(err) {
  return /^Failed to retrieve verification certificates/.test(err.message)
    ? "ID token rejected (Google's signing certificates could not be fetched)"
    : 'ID token rejected';
}

// Each result is used once. Per server process; the cookie itself lasts 2 minutes.
const usedResults = new Map();
function giveResult(res, data) {
  setSealed(res, RESULT_COOKIE, { ...data, id: random(16) }, RESULT_SECONDS);
}
function takeResult(req, res) {
  const data = readSealed(req, RESULT_COOKIE);
  clearSealed(res, RESULT_COOKIE);
  const now = Date.now();
  for (const [k, exp] of usedResults) if (exp < now) usedResults.delete(k);
  if (!data || usedResults.has(data.id)) return null;
  usedResults.set(data.id, data.exp);
  return data;
}

module.exports = {
  ENDPOINTS, FLOW_COOKIE, RESULT_COOKIE,
  setupProblem, isConfigured, partlyConfigured,
  begin, complete, giveResult, takeResult, verifyIdToken, rejectReason,
};

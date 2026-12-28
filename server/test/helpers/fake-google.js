'use strict';

// A local stand-in for Google's sign-in: the authorize page (it approves at once, as
// `identity`) and the token endpoint, which checks what the real one checks - client ID
// and secret, redirect address, PKCE verifier, and each code used once. The ID tokens it
// issues are signed with a key made for the run; only the download of Google's signing
// certificates is replaced, the token check itself is the real library's.
//
//   const google = await startFakeGoogle({ clientId, clientSecret });
//   google.identity = { sub, email, email_verified: true, name, picture: '' };
//
// Call it in the process that runs the server: it points lib/google-oauth at itself.

const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { ENDPOINTS } = require('../../lib/google-oauth');

const KID = 'fake-google';

async function startFakeGoogle({ clientId, clientSecret, port = 0 }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  OAuth2Client.prototype.getFederatedSignonCertsAsync = async () => ({ certs: { [KID]: pem } });

  const codes = new Map();
  const google = {
    identity: null,
    claims: {}, // extra / replacement ID token claims, e.g. { nonce: 'x' }
    deny: false,
    tokenRequests: 0,
    idToken(claims, { key = privateKey, aud = clientId, iss = 'https://accounts.google.com', expiresIn = 3600 } = {}) {
      return jwt.sign({ email_verified: true, name: 'G User', picture: '', ...claims }, key, {
        algorithm: 'RS256', keyid: KID, audience: aud, issuer: iss, expiresIn,
      });
    },
  };
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake');
    if (url.pathname === '/authorize') {
      const q = Object.fromEntries(url.searchParams);
      const back = new URL(q.redirect_uri);
      back.searchParams.set('state', q.state);
      if (google.deny) back.searchParams.set('error', 'access_denied');
      else {
        const code = crypto.randomBytes(16).toString('hex');
        codes.set(code, { q, identity: { ...google.identity } });
        back.searchParams.set('code', code);
      }
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      google.tokenRequests++;
      let text = '';
      for await (const c of req) text += c;
      const b = Object.fromEntries(new URLSearchParams(text));
      const issued = codes.get(b.code);
      codes.delete(b.code);
      if (b.client_id !== clientId || b.client_secret !== clientSecret) return json(res, 401, { error: 'invalid_client' });
      const challenge = crypto.createHash('sha256').update(b.code_verifier || '').digest('base64url');
      if (!issued || b.grant_type !== 'authorization_code' || b.redirect_uri !== issued.q.redirect_uri
        || issued.q.code_challenge_method !== 'S256' || issued.q.code_challenge !== challenge) {
        return json(res, 400, { error: 'invalid_grant' });
      }
      return json(res, 200, {
        access_token: 'unused', token_type: 'Bearer',
        id_token: google.idToken({ ...issued.identity, nonce: issued.q.nonce, ...google.claims }),
      });
    }
    // For a browser run in another process: choose who signs in.
    if (url.pathname === '/identity' && req.method === 'POST') {
      let text = '';
      for await (const c of req) text += c;
      google.identity = JSON.parse(text);
      return json(res, 200, {});
    }
    return json(res, 404, {});
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  google.base = `http://127.0.0.1:${server.address().port}`;
  ENDPOINTS.authorize = `${google.base}/authorize`;
  ENDPOINTS.token = `${google.base}/token`;
  google.stop = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return google;
}

module.exports = { startFakeGoogle };

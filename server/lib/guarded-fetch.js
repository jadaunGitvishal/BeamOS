'use strict';

// Outgoing requests to an address that a user entered, or that came from a remote answer.
//
// - Only http/https to public addresses. A host on a private network must be in the
//   caller's allow list (AI_ALLOWED_PRIVATE_HOSTS). Link-local addresses, which include the
//   cloud metadata services, are never allowed, listed or not.
// - The host name is resolved here, every address it resolves to is checked, and the
//   connection goes to exactly those addresses: a second DNS answer cannot change the target.
// - Redirects are not followed: a 3xx answer is returned as it is.
// - The answer has a time and a size limit. Error messages never contain any of its text.
//
// Fixed addresses (YouTube, Google, Microsoft, Stripe) don't need this.

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const MB = 1024 * 1024;

class OutboundError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OutboundError';
    this.code = code;
  }
}
const notAllowed = () => new OutboundError('ADDRESS_NOT_ALLOWED', 'this address is not allowed');

function blockList(entries) {
  const list = new net.BlockList();
  for (const entry of entries) {
    const [address, prefix] = entry.split('/');
    list.addSubnet(address, Number(prefix), net.isIPv6(address) ? 'ipv6' : 'ipv4');
  }
  return list;
}

// Private networks: allowed only for a host in the allow list.
const PRIVATE_4 = blockList(['10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']);
const PRIVATE_6 = blockList(['::1/128', 'fc00::/7']);

// Never allowed: link-local, cloud provider services, multicast, reserved, documentation.
const NEVER_4 = blockList([
  '0.0.0.0/8',
  '100.100.100.200/32', // Alibaba Cloud metadata
  '168.63.129.16/32', // Azure platform service
  '169.254.0.0/16', // link-local: AWS, Azure, Google and ECS/EKS credentials
  '192.0.0.0/24', // includes the Oracle Cloud metadata address
  '192.0.2.0/24',
  '192.88.99.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3', // multicast, reserved, broadcast
]);
const NEVER_6 = blockList([
  'fd00:ec2::/32', // AWS metadata, DNS, time and EKS credentials
  'fd20:ce::/32', // Google Cloud metadata
  '2001::/23', // protocol assignments, Teredo
  '2001:db8::/32',
  '2002::/16', // 6to4: contains an IPv4 address
  '3fff::/20',
]);
const GLOBAL_6 = blockList(['2000::/3']);

// The IPv4 address inside ::ffff:a.b.c.d (mapped) or 64:ff9b::a.b.c.d (NAT64), or null.
function embeddedIPv4(address) {
  const v6 = new URL(`http://[${address}]/`).hostname.slice(1, -1); // shortest spelling
  const m = v6.match(/^(::ffff|64:ff9b:):([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!m) return null;
  const [hi, lo] = [parseInt(m[2], 16), parseInt(m[3], 16)];
  return { nat64: m[1] !== '::ffff', address: [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.') };
}

// 'public' | 'private' (needs the allow list) | 'never'
function classifyAddress(address) {
  if (net.isIPv4(address)) {
    if (NEVER_4.check(address)) return 'never';
    return PRIVATE_4.check(address) ? 'private' : 'public';
  }
  if (!net.isIPv6(address) || address.includes('%')) return 'never'; // a zone id is link-local
  const inner = embeddedIPv4(address);
  if (inner) {
    const kind = classifyAddress(inner.address);
    return inner.nat64 && kind !== 'public' ? 'never' : kind;
  }
  if (NEVER_6.check(address, 'ipv6')) return 'never';
  if (PRIVATE_6.check(address, 'ipv6')) return 'private';
  return GLOBAL_6.check(address, 'ipv6') ? 'public' : 'never';
}

const bareHost = (hostname) => hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
const portOf = (url) => url.port || (url.protocol === 'https:' ? '443' : '80');

// "localhost:11434, 192.168.1.20" -> [{ host, port }]. Without a port, every port of that
// host. An entry that isn't a host is left out; `onInvalid` is called with its position.
function parseAllowedHosts(raw, onInvalid = () => {}) {
  const out = [];
  String(raw || '').split(',').forEach((part, i) => {
    const entry = part.trim();
    if (!entry) return;
    const text = net.isIPv6(entry) ? `[${entry}]` : entry;
    try {
      if (/[/\\@?#\s*]/.test(text)) throw new Error('not a host');
      const url = new URL(`http://${text}`);
      const port = text.match(/:(\d+)$/);
      out.push({ host: bareHost(url.hostname), port: port ? String(Number(port[1])) : null });
    } catch { onInvalid(i + 1); }
  });
  return out;
}

const isListed = (url, allowed) => (allowed || []).some(
  (a) => a.host === bareHost(url.hostname) && (!a.port || a.port === portOf(url)));

function parseTarget(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  return url;
}

function addressOk(address, listed) {
  const kind = classifyAddress(address);
  return kind === 'public' || (kind === 'private' && listed);
}

// Checks the spelling only, without DNS. new URL() has already turned spellings such as
// 0x7f.1, 2130706433 or 127.1 into 127.0.0.1.
function urlAllowed(rawUrl, allowed) {
  const url = parseTarget(rawUrl);
  if (!url) return false;
  const host = bareHost(url.hostname);
  const listed = isListed(url, allowed);
  if (net.isIP(host)) return addressOk(host, listed);
  return listed || !/(^|\.)(localhost|local|internal)$/.test(host);
}

// The checked addresses of the URL's host: [{ address, family }]. Refused when any of them
// is not allowed.
async function resolveTarget(url, allowed) {
  if (!urlAllowed(url.href, allowed)) throw notAllowed();
  const host = bareHost(url.hostname);
  if (net.isIP(host)) return [{ address: host, family: net.isIP(host) }];
  let addresses;
  try { addresses = await dns.promises.lookup(host, { all: true, verbatim: true }); } catch { addresses = []; }
  if (!addresses.length) throw new OutboundError('UNREACHABLE', 'the address could not be found');
  const listed = isListed(url, allowed);
  if (!addresses.every((a) => addressOk(a.address, listed))) throw notAllowed();
  return addresses;
}

// For saving a setting: false only when the address is refused. A name that doesn't resolve
// right now can be saved; every request checks again.
async function targetAllowed(rawUrl, allowed) {
  const url = parseTarget(rawUrl);
  if (!url) return false;
  try { await resolveTarget(url, allowed); } catch (e) { return e.code !== 'ADDRESS_NOT_ALLOWED'; }
  return true;
}

function send(url, addresses, { method, headers, body, maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request({
      protocol: url.protocol,
      hostname: bareHost(url.hostname),
      port: portOf(url),
      path: url.pathname + url.search,
      method,
      headers: {
        Accept: '*/*',
        'User-Agent': 'BeamOS',
        ...headers,
        ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }),
      },
      agent: false,
      signal,
      lookup: (_host, options, done) => (options.all
        ? done(null, addresses)
        : done(null, addresses[0].address, addresses[0].family)),
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size <= maxBytes) return chunks.push(chunk);
        reject(new OutboundError('TOO_LARGE', 'the answer is too large'));
        return req.destroy();
      });
      res.on('error', reject);
      res.on('end', () => {
        const data = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          headers: res.headers,
          body: data,
          json() {
            try { return JSON.parse(data.toString('utf8')); } catch {
              throw new OutboundError('BAD_ANSWER', 'the answer is not valid JSON');
            }
          },
        });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// guardedFetch(url, opts) -> { status, ok, headers, body (Buffer), json() }
// opts: method, headers, body (string), timeoutMs (whole request), maxBytes, signal,
// allowedPrivateHosts (from parseAllowedHosts). Throws only OutboundError.
async function guardedFetch(rawUrl, opts = {}) {
  const url = parseTarget(rawUrl);
  if (!url) throw notAllowed();
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const timer = setTimeout(stop, opts.timeoutMs || 15000);
  if (opts.signal) {
    if (opts.signal.aborted) stop(); else opts.signal.addEventListener('abort', stop, { once: true });
  }
  const aborted = new Promise((_, reject) => {
    const fail = () => reject(new OutboundError('TIMEOUT', 'timed out'));
    if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
  });
  try {
    // DNS cannot be cancelled, so the time limit runs next to it.
    const addresses = await Promise.race([resolveTarget(url, opts.allowedPrivateHosts), aborted]);
    return await Promise.race([send(url, addresses, {
      method: opts.method || 'GET', headers: opts.headers, body: opts.body,
      maxBytes: opts.maxBytes || 5 * MB, signal,
    }), aborted]);
  } catch (e) {
    if (e instanceof OutboundError) throw e;
    if (signal.aborted) throw new OutboundError('TIMEOUT', 'timed out');
    throw new OutboundError('UNREACHABLE', 'the connection failed');
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', stop);
  }
}

// True when both URLs are the same scheme, host and port. A saved key may only go to the
// address it was saved for.
function sameOrigin(a, b) {
  const [x, y] = [parseTarget(a), parseTarget(b)];
  return !!x && !!y && x.origin === y.origin;
}

module.exports = {
  OutboundError, guardedFetch, targetAllowed, urlAllowed, parseAllowedHosts, classifyAddress, sameOrigin,
};

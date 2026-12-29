'use strict';

// Startup when a port is taken or not allowed (lib/port-conflict.js + server.js boot()):
// a clear message, exit code 1, the other process untouched - and, when the port is
// already busy at the check, no database connection and no started service.
// Real server.js processes on free ports, against the runner's test database.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startServer } = require('./helpers/spawn-server');
const { freePort } = require('./helpers/free-port');
const pc = require('../lib/port-conflict');

const TLS = path.join(__dirname, 'fixtures', 'tls');
const SSL_ENV = { SSL_CERT: path.join(TLS, 'cert.pem'), SSL_KEY: path.join(TLS, 'key.pem') };
const TRIGGER = ['--require', path.join(__dirname, 'helpers', 'shutdown-trigger.js')];

const cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

// A program that is not BeamOS, listening like the server does (all addresses).
async function occupy(port = 0) {
  const sockets = new Set();
  const s = net.createServer((c) => { sockets.add(c); c.on('error', () => {}); c.on('close', () => sockets.delete(c)); });
  s.connections = 0;
  s.on('connection', () => { s.connections++; });
  await new Promise((resolve, reject) => { s.once('error', reject); s.listen(port, '0.0.0.0', resolve); });
  s.stop = () => new Promise((r) => { for (const c of sockets) c.destroy(); s.close(r); });
  cleanups.push(() => (s.listening ? s.stop() : null));
  return s;
}

// Resolves once the server started as `name` has logged `re`, or has ended.
async function whenLogged(name, re, starting) {
  let ended = false;
  starting.then(() => { ended = true; }, () => { ended = true; });
  while (!ended) {
    for (const d of fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith(`beamos-spawn-${name}-`))) {
      try { if (re.test(fs.readFileSync(path.join(os.tmpdir(), d, 'server.log'), 'utf8'))) return; } catch (_) { /* not there yet */ }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

const noStack = (out) => assert.doesNotMatch(out, /^\s+at .+:\d+:\d+\)?$/m, 'no stack trace');

test('port used by another program: exit 1 before the database and services', async () => {
  const other = await occupy();
  const fakeDb = await occupy();
  const port = other.address().port;
  const r = await startServer({
    name: 'port-busy', port, expectExit: true,
    env: { MYSQL_HOST: '127.0.0.1', MYSQL_PORT: String(fakeDb.address().port), MYSQL_SOCKET_PATH: '', SCHEDULERS_ENABLED: 'true' },
  });
  assert.equal(r.code, 1);
  assert.match(r.output, new RegExp(`port ${port} \\(PORT\\) is already in use`));
  assert.match(r.output, /BeamOS: {3}no, /);
  assert.match(r.output, /No other process was stopped or changed/);
  noStack(r.output);
  assert.equal(fakeDb.connections, 0, 'no connection to the database');
  // The check's own line is the last thing the start logged: no [db] stage, no service.
  const before = r.output.slice(0, r.output.indexOf('[boot] BeamOS did not start')).trim().split(/\r?\n/);
  assert.match(before.pop(), /EADDRINUSE, trying again for 2 seconds/);
  assert.doesNotMatch(before.join('\n'), /^\[db\]|started/im);
  assert.doesNotMatch(r.output, /^\[(db|shutdown)\]/m);
  assert.ok(other.listening, 'the other program still listens');
});

test('port used by BeamOS: the message says so, and that server keeps running', async () => {
  const first = await startServer({ name: 'port-first' });
  try {
    const r = await startServer({ name: 'port-second', port: first.port, expectExit: true });
    assert.equal(r.code, 1);
    assert.match(r.output, new RegExp(`BeamOS: {3}yes, http://localhost:${first.port}/api/status`));
    assert.match(r.output, /Use the server that is already running/);
    if (process.platform === 'win32') assert.match(r.output, new RegExp(`node\\.exe \\(server\\.js\\), process ID ${first.pid}\\b`));
    noStack(r.output);
    assert.equal((await fetch(`${first.base}/api/status`)).status, 200, 'the first server still answers');
  } finally {
    await first.stop();
  }
});

test('port that becomes free during the retry: normal start and shutdown', async () => {
  const other = await occupy();
  const { port } = other.address();
  const starting = startServer({ name: 'port-freed', port, nodeArgs: TRIGGER });
  await whenLogged('port-freed', /trying again for 2 seconds/, starting);
  await other.stop();
  const srv = await starting;
  try {
    assert.match(srv.output(), /trying again for 2 seconds/);
    assert.doesNotMatch(srv.output(), /did not start/);
    if (process.platform === 'win32') fs.writeFileSync(path.join(srv.dataDir, 'shutdown-trigger'), '');
    else process.kill(srv.pid, 'SIGTERM');
    assert.equal((await srv.exited).code, 0, 'a normal shutdown still exits 0');
    assert.equal(await pc.findPortProblem(port, { retryMs: 0 }), null, 'the port is free again');
  } finally {
    await srv.stop();
  }
});

// The [db] stage lines come after the check and before the real listen.
async function takenAfterCheck(name, env, port) {
  const starting = startServer({ name, port, env, expectExit: true });
  await whenLogged(name, /^\[db\] /m, starting);
  const holder = await occupy(port);
  const r = await starting;
  assert.ok(holder.listening, 'the other program still listens');
  return r;
}

test('port taken after the check: same message, clean shutdown, exit 1', async () => {
  const port = await freePort();
  const r = await takenAfterCheck('port-late', {}, port);
  assert.equal(r.code, 1);
  assert.match(r.output, new RegExp(`port ${port} \\(PORT\\) is already in use`));
  assert.match(r.output, /\[shutdown\] audit drain/);
  assert.doesNotMatch(r.output, /FATAL/);
  noStack(r.output);
});

test('HTTPS redirect port: found by the check, and at the real start', async () => {
  const other = await occupy();
  const busy = other.address().port;
  const early = await startServer({ name: 'port-redirect', port: busy, expectExit: true, env: { ...SSL_ENV, HTTPS_PORT: String(await freePort()) } });
  assert.equal(early.code, 1);
  assert.match(early.output, new RegExp(`port ${busy} \\(PORT\\) is already in use`));
  assert.doesNotMatch(early.output, /^\[db\]/m);

  const httpsBusy = await startServer({ name: 'port-https', port: await freePort(), expectExit: true, env: { ...SSL_ENV, HTTPS_PORT: String(busy) } });
  assert.equal(httpsBusy.code, 1);
  assert.match(httpsBusy.output, new RegExp(`port ${busy} \\(HTTPS_PORT\\) is already in use`));

  const port = await freePort();
  const late = await takenAfterCheck('port-redirect-late', { ...SSL_ENV, HTTPS_PORT: String(await freePort()) }, port);
  assert.equal(late.code, 1);
  assert.match(late.output, new RegExp(`port ${port} \\(PORT\\) is already in use`));
  assert.doesNotMatch(late.output, /FATAL/);
  noStack(late.output);
});

test('EACCES at the check: exit 1 with the reasons, no database', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beamos-eacces-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preload = path.join(dir, 'deny.js');
  fs.writeFileSync(preload, `
    const net = require('net');
    const listen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (port, ...rest) {
      if (String(port) !== process.env.PORT) return listen.call(this, port, ...rest);
      process.nextTick(() => this.emit('error', Object.assign(new Error('listen EACCES'), { code: 'EACCES', syscall: 'listen' })));
      return this;
    };`);
  const r = await startServer({ name: 'port-eacces', expectExit: true, nodeArgs: ['--require', preload] });
  assert.equal(r.code, 1);
  assert.match(r.output, /does not allow it to use port \d+ \(PORT\)/);
  assert.match(r.output, process.platform === 'win32' ? /excludedportrange/ : /below 1024/);
  assert.doesNotMatch(r.output, /^\[db\]/m);
  noStack(r.output);
});

test('failed process search: the message comes without the process', async () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    assert.equal(await pc.findPortOwner(4000, { platform, exec: async () => null }), null);
    assert.equal(await pc.findPortOwner(4000, { platform, exec: async () => { throw new Error('no'); } }), null);
    const m = pc.portProblemMessage({ code: 'EADDRINUSE', port: 4000, setting: 'PORT', owner: null, protocol: null, platform });
    assert.match(m, /port 4000 \(PORT\) is already in use/);
    assert.match(m, /Process: {2}could not be found/);
    assert.match(m, /4001/);
    assert.doesNotMatch(m, /taskkill|kill \d/);
  }
  // The port owner is known, its details are not.
  const exec = async (file) => (/netstat/.test(file) ? '  TCP    0.0.0.0:4000   0.0.0.0:0   LISTENING   77\r\n' : null);
  assert.deepEqual(await pc.findPortOwner(4000, { platform: 'win32', exec }), { pid: 77 });
});

test('a "node --watch" child is recognised, and the watcher is what to stop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beamos-watch-'));
  const script = path.join(dir, 'stub.js');
  fs.writeFileSync(script, `
    const s = require('http').createServer((q, r) => r.end(JSON.stringify({ status: 'ok', version: 'x', uptime_human: '1m', devices_connected: 0 })));
    s.listen(0, '0.0.0.0', () => console.log('READY ' + s.address().port + ' ' + process.pid));`);
  const watcher = spawn(process.execPath, ['--watch', script, '--password=TOPSECRET'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const gone = new Promise((r) => watcher.on('exit', r));
  let childPid;
  try {
    const [, port, pid] = await new Promise((resolve) => {
      let out = '';
      watcher.stdout.on('data', (d) => { out += d; const m = /READY (\d+) (\d+)/.exec(out); if (m) resolve(m); });
    });
    childPid = Number(pid);
    const owner = await pc.findPortOwner(Number(port));
    assert.equal(owner.pid, childPid);
    assert.equal(owner.script, 'stub.js');
    assert.equal(owner.watcherPid, watcher.pid);
    assert.equal(await pc.beamosProtocol(Number(port)), 'http');
    const m = pc.portProblemMessage({ code: 'EADDRINUSE', port: Number(port), setting: 'PORT', owner, protocol: 'http' });
    assert.match(m, new RegExp(process.platform === 'win32' ? `taskkill /PID ${watcher.pid} /T /F` : `kill ${watcher.pid}\\b`));
    assert.doesNotMatch(m + JSON.stringify(owner), /TOPSECRET|password/);
    process.kill(childPid, 0);   // still running
  } finally {
    if (childPid) { try { process.kill(childPid); } catch (_) { /* already gone */ } }
    watcher.kill();
    await gone;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('command lines: only node, the watcher flag and the script name are read', () => {
  const read = pc.readNodeCommand;
  assert.deepEqual(read('"C:\\Program Files\\nodejs\\node.exe" --watch --env-file-if-exists=.env server.js --key SECRET'),
    { node: true, watch: true, script: 'server.js' });
  assert.deepEqual(read('/usr/bin/node --require ./x.js /opt/beamos/server.js'), { node: true, watch: false, script: 'server.js' });
  assert.deepEqual(read('node -e SECRET.js'), { node: true, watch: false, script: null });
  assert.deepEqual(read('node app --token SECRET.js --watch'), { node: true, watch: false, script: null });
  assert.deepEqual(read('mysqld --password=SECRET server.js'), { node: false, watch: false, script: null });
  assert.deepEqual(read(null), { node: false, watch: false, script: null });
});

test('netstat: the listener on all addresses wins, in any Windows language', () => {
  const text = [
    '  TCP    127.0.0.1:5010      0.0.0.0:0          ABHÖREN         11',
    '  TCP    0.0.0.0:50100       0.0.0.0:0          ABHÖREN         12',
    '  TCP    0.0.0.0:5010        0.0.0.0:0          ABHÖREN         13',
    '  TCP    192.168.1.5:5010    192.168.1.9:4711   HERGESTELLT     14',
  ].join('\r\n');
  assert.equal(pc.pidFromNetstat(text, 5010), 13);
  assert.equal(pc.pidFromNetstat(text, 4711), null);
});

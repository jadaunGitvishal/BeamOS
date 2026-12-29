'use strict';

// "Port already in use" at startup (server.js boot()):
//   findPortProblem()  tries the port the way the real listen does, for about 2 seconds
//   explainPortProblem()  the text to show: who holds the port and what to do
//
// The process search only reads (netstat / PowerShell CIM on Windows, ss / lsof / ps
// elsewhere): programs started directly, no shell, short time limit. It never stops or
// signals another process. A command line can hold secrets, so it stays in this file: only
// the program name and the script name ever leave it.

const net = require('net');
const http = require('http');
const https = require('https');
const path = require('path');
const { execFile } = require('child_process');

const HOST = '0.0.0.0';   // the address server.js listens on
const RETRY_MS = 2000;
const RETRY_EVERY_MS = 200;
const STATUS_TIMEOUT_MS = 1500;
const COMMAND_TIMEOUT_MS = 5000;   // PowerShell alone can need 1-2 s to start

const isPortProblem = (err) =>
  !!err && err.syscall === 'listen' && (err.code === 'EADDRINUSE' || err.code === 'EACCES');

// ---------------------------------------------------------------- the check

function tryListen(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer((socket) => socket.destroy());
    probe.once('error', reject);
    probe.listen(port, HOST, () => probe.close(() => resolve()));
  });
}

// null when the port can be used, else the last EADDRINUSE / EACCES error.
async function findPortProblem(port, { retryMs = RETRY_MS, onRetry = () => {} } = {}) {
  const until = Date.now() + retryMs;
  for (let first = true; ; first = false) {
    try {
      await tryListen(port);
      return null;
    } catch (err) {
      if (!isPortProblem(err)) throw err;
      if (Date.now() >= until) return err;
      if (first) onRetry(err);
    }
    await new Promise((r) => setTimeout(r, RETRY_EVERY_MS));
  }
}

// ---------------------------------------------------------------- who holds the port

// Output of a read-only command, or null if it fails or takes too long. The child gets
// only the few variables it needs, not the server's settings.
function run(file, args, extraEnv = {}) {
  const env = { ...extraEnv };
  for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP']) if (process.env[k]) env[k] = process.env[k];
  return new Promise((resolve) => {
    try {
      execFile(file, args, { env, timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => resolve(err ? null : String(stdout)));
    } catch (_) {
      resolve(null);
    }
  });
}

const system32 = (...p) => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...p);

// The state column is translated on some Windows versions: a listener is recognised by its
// remote address with port 0. The listener on all addresses is the one in our way.
function pidFromNetstat(text, port) {
  const found = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s.*?(\d+)\s*$/.exec(line);
    if (m && Number(m[2]) === port) found.push({ address: m[1], pid: Number(m[3]) });
  }
  const best = found.find((f) => f.address === '0.0.0.0') || found.find((f) => f.address === '[::]') || found[0];
  return best ? best.pid : null;
}

// Fixed text: the process ID comes in through an environment variable. A "parent" that is
// younger than the process only reuses the ID of the real one, which is gone.
const WINDOWS_PROCESS_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  "$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$env:BEAMOS_FIND_PID)",
  "$q=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ParentProcessId)",
  'if($q -and $q.CreationDate -gt $p.CreationDate){$q=$null}',
  'ConvertTo-Json -Compress @{name=$p.Name;command=$p.CommandLine;parentPid=$p.ParentProcessId;parentCommand=$q.CommandLine}',
].join(';');

async function windowsProcess(pid, exec) {
  const out = await exec(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SCRIPT], { BEAMOS_FIND_PID: String(pid) });
  try { return JSON.parse(out); } catch (_) { return null; }
}

async function posixProcess(pid, exec) {
  const field = async (id, name) => ((await exec('ps', ['-ww', '-o', `${name}=`, '-p', String(id)])) || '').trim();
  const [name, command, ppid] = await Promise.all([field(pid, 'comm'), field(pid, 'args'), field(pid, 'ppid')]);
  if (!name) return null;
  const parentPid = Number(ppid) || null;
  return { name, command, parentPid, parentCommand: parentPid ? await field(parentPid, 'args') : '' };
}

const baseName = (p) => String(p).split(/[\\/]/).pop();
const printable = (s) => String(s).replace(/\p{C}/gu, '?').slice(0, 60);
const isNode = (program) => /^node(\.exe)?$/i.test(baseName(program));

const OPTIONS_WITH_VALUE = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-exists', '--watch-path', '-C', '--conditions']);

// Only what is safe to use from a Node command line: is it node, is it a watcher, and the
// file name of the script. Everything after the script, and inline code, is ignored.
function readNodeCommand(command) {
  const words = (String(command || '').match(/(?:"[^"]*"|[^\s"])+/g) || []).map((w) => w.replace(/"/g, ''));
  const info = { node: words.length > 0 && isNode(words[0]), watch: false, script: null };
  if (!info.node) return info;
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (/^(-e|-p|-pe|--eval|--print|-)(=|$)/.test(w)) break;
    if (/^--watch(-path)?(=|$)/.test(w)) info.watch = true;
    if (OPTIONS_WITH_VALUE.has(w)) { i++; continue; }
    if (w.startsWith('-')) continue;
    if (/\.[cm]?[jt]s$/i.test(w)) info.script = printable(baseName(w));
    break;
  }
  return info;
}

// { pid, name, script, node, watcherPid }, or null when the process can't be found. Only
// the ID may be known: { pid }.
async function findPortOwner(port, { platform = process.platform, exec = run } = {}) {
  try {
    let pid = null;
    if (platform === 'win32') {
      pid = pidFromNetstat(await exec(system32('netstat.exe'), ['-ano']), port);
    } else {
      if (platform === 'linux') {
        const m = /\bpid=(\d+)/.exec((await exec('ss', ['-H', '-ltnp', `sport = :${port}`])) || '');
        if (m) pid = Number(m[1]);
      }
      if (!pid) {
        const m = /^p(\d+)$/m.exec((await exec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])) || '');
        if (m) pid = Number(m[1]);
      }
    }
    if (!pid) return null;
    const p = platform === 'win32' ? await windowsProcess(pid, exec) : await posixProcess(pid, exec);
    if (!p || !p.name) return { pid };
    const own = readNodeCommand(p.command);
    const parent = readNodeCommand(p.parentCommand);
    return {
      pid,
      // On Linux the short name of a Node process can be its thread name ("MainThread").
      name: own.node && platform !== 'win32' ? 'node' : printable(baseName(p.name)),
      script: own.script,
      node: own.node,
      watcherPid: parent.node && parent.watch ? Number(p.parentPid) : null,
    };
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------- is it BeamOS?

function statusLooksLikeBeamos(client, port) {
  return new Promise((resolve) => {
    let req;
    const done = (yes) => { clearTimeout(timer); if (req) req.destroy(); resolve(yes); };
    const timer = setTimeout(() => done(false), STATUS_TIMEOUT_MS);
    // The certificate is for the public name, not 127.0.0.1. This request stays on this
    // computer and sends nothing private.
    req = client.get({ host: '127.0.0.1', port, path: '/api/status', agent: false, rejectUnauthorized: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('error', () => done(false));
      res.on('data', (d) => { body += d; if (body.length > 65536) done(false); });
      res.on('end', () => {
        try {
          const s = JSON.parse(body);
          done(s.status === 'ok' && typeof s.version === 'string' && 'uptime_human' in s && 'devices_connected' in s);
        } catch (_) {
          done(false);
        }
      });
    });
    req.on('error', () => done(false));
  });
}

// 'http' or 'https' when BeamOS answers on the port, else null.
async function beamosProtocol(port) {
  const [plain, tls] = await Promise.all([statusLooksLikeBeamos(http, port), statusLooksLikeBeamos(https, port)]);
  return plain ? 'http' : tls ? 'https' : null;
}

// ---------------------------------------------------------------- the message

function portProblemMessage({ code, port, setting, owner, protocol, platform = process.platform, ownWatcherPid = null }) {
  const win = platform === 'win32';
  const denied = code === 'EACCES';
  const lines = ['', denied
    ? `[boot] BeamOS did not start: this computer does not allow it to use port ${port} (${setting}).`
    : `[boot] BeamOS did not start: port ${port} (${setting}) is already in use.`, ''];

  if (owner && owner.pid === process.pid) {
    return [...lines, '  This server already uses that port itself: PORT and HTTPS_PORT must be different.', ''].join('\n');
  }

  if (owner) {
    const name = owner.name ? `${owner.name}${owner.script ? ` (${owner.script})` : ''}` : 'name not found';
    lines.push(`  Process:  ${name}, process ID ${owner.pid}`);
    if (owner.name) {
      lines.push(owner.watcherPid
        ? `  Watcher:  yes, it was started by "node --watch", process ID ${owner.watcherPid}`
        : '  Watcher:  no, it was not started by "node --watch"');
    }
  } else {
    lines.push(denied ? '  Process:  no program was found on this port' : '  Process:  could not be found');
  }
  if (owner || !denied) {
    lines.push(protocol
      ? `  BeamOS:   yes, ${protocol}://localhost:${port}/api/status answers like BeamOS`
      : `  BeamOS:   no, /api/status on port ${port} does not answer like BeamOS`);
  }
  lines.push('');

  if (denied) {
    lines.push('Possible reasons:');
    if (win) {
      lines.push('  - Windows keeps the port reserved, often for Hyper-V, WSL or Docker. See the reserved ports:',
        '      netsh interface ipv4 show excludedportrange protocol=tcp',
        '  - Another program uses the port and does not share it.');
    } else {
      lines.push('  - Ports below 1024 need special rights on Linux. Use a higher port, with a web server',
        '    such as Nginx in front of it (see README.md), instead of running BeamOS as root.',
        '  - A security rule on this computer blocks the port.');
    }
    lines.push('');
  }

  const steps = [];
  if (protocol) steps.push([`Use the server that is already running: ${protocol}://localhost:${port}`]);
  if (protocol || (owner && owner.node)) {
    steps.push(['Stop it: press Ctrl+C in the terminal where it runs.']);
    const target = owner && (owner.watcherPid || (owner.node && owner.pid));
    if (target) {
      const why = owner.watcherPid
        ? "Can't find that terminal? Stop the WATCHER, not only the server, or a file change starts the server again:"
        : "Can't find that terminal? Stop the process, if you are sure that you don't need it:";
      steps.push([why, `     ${win ? `taskkill /PID ${target} /T /F` : `kill ${target}`}`]);
    }
  } else if (owner || !denied) {
    steps.push(['Close the program that uses the port, if you know it and do not need it.']);
  }
  const next = port < 1024 || port >= 65535 ? (setting === 'HTTPS_PORT' ? 3443 : 5001) : port + 1;
  const start = ownWatcherPid ? 'npm run dev' : 'npm start';
  steps.push(['Start this server on another free port, for example:', ...(win
    ? [`     PowerShell:      $env:${setting}=${next}; ${start}`, `     Command Prompt:  set "${setting}=${next}" && ${start}`]
    : [`     ${setting}=${next} ${start}`])]);

  lines.push('What you can do:');
  steps.forEach(([first, ...rest], i) => lines.push(`  ${i + 1}. ${first}`, ...rest));
  lines.push('');
  if (ownWatcherPid) {
    lines.push(`This terminal runs "node --watch" too (process ID ${ownWatcherPid}). It stays open and tries again`,
      'after every file change. Press Ctrl+C here to end it.', '');
  }
  lines.push('No other process was stopped or changed.', '');
  return lines.join('\n');
}

async function explainPortProblem(err, { port, setting }) {
  const n = Number(port);
  const [owner, protocol] = await Promise.all([findPortOwner(n), beamosProtocol(n)]);
  // Node sets this variable for the server that "node --watch" starts.
  const ownWatcherPid = process.env.WATCH_REPORT_DEPENDENCIES ? process.ppid : null;
  return portProblemMessage({ code: err.code, port: n, setting, owner, protocol, ownWatcherPid });
}

module.exports = {
  isPortProblem, findPortProblem, explainPortProblem,
  // for the tests
  findPortOwner, beamosProtocol, portProblemMessage, pidFromNetstat, readNodeCommand,
};

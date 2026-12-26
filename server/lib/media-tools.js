'use strict';

// ffmpeg + ffprobe are external programs, not npm packages. Video uploads and "Replace
// file" (lib/content-ingest.js), the playlist duration re-probe (routes/playlists.js) and
// the v1 import (routes/status.js) call them by name from PATH. Without them those steps
// fail quietly per file (null duration/size, no thumbnail), so check once at startup and
// say so clearly. The Docker image installs both (Dockerfile, runtime stage).

const { execFile } = require('child_process');

const TOOLS = ['ffprobe', 'ffmpeg'];

const MISSING_EFFECT =
  'video uploads and replacements get no duration, size or thumbnail, and playlists cannot read a video\'s real duration';

// Resolves to { ffprobe: bool, ffmpeg: bool }. Never rejects; never blocks startup.
async function checkMediaTools({ exec = execFile, log = console, timeoutMs = 5000 } = {}) {
  const found = {};
  await Promise.all(TOOLS.map((tool) => new Promise((resolve) => {
    try {
      exec(tool, ['-version'], { timeout: timeoutMs, windowsHide: true }, (err) => {
        found[tool] = !err;
        resolve();
      });
    } catch {
      found[tool] = false;
      resolve();
    }
  })));
  const missing = TOOLS.filter((t) => !found[t]);
  if (missing.length) {
    log.warn(
      `[media] WARNING: ${missing.join(' and ')} not found on PATH: ${MISSING_EFFECT}. ` +
      'Install ffmpeg (it includes ffprobe) and restart the server.',
    );
  } else {
    log.log('[media] ffmpeg and ffprobe found');
  }
  return found;
}

// ---- running ffprobe / ffmpeg without blocking the server ----
// Asynchronous (never execFileSync: a 15 s probe would stop every other request), with a
// timeout per call and a limit on how many run at once, so a burst of uploads can't start
// dozens of decoders. Over the limit, calls wait their turn in order.
const DEFAULT_TIMEOUT_MS = 15000;
let timeoutMsDefault = DEFAULT_TIMEOUT_MS;
let maxConcurrent = Math.max(1, parseInt(process.env.MEDIA_TOOL_CONCURRENCY, 10) || 2);
let running = 0;
const waiting = [];
let execImpl = execFile; // tests swap this (setExecForTests)

function acquire() {
  if (running < maxConcurrent) { running++; return Promise.resolve(); }
  return new Promise((resolve) => waiting.push(resolve));
}
function release() {
  const next = waiting.shift();
  if (next) next(); else running--;
}

// Resolves to stdout (string). Rejects on a non-zero exit, a missing program, or the
// timeout (err.timedOut = true; the process is killed).
async function runTool(tool, args, { timeoutMs = timeoutMsDefault } = {}) {
  await acquire();
  try {
    return await new Promise((resolve, reject) => {
      execImpl(tool, args, { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout) => {
        if (err) {
          if ((err.killed || err.signal === 'SIGKILL') && err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') err.timedOut = true;
          return reject(err);
        }
        resolve(String(stdout));
      });
    });
  } finally {
    release();
  }
}

function setExecForTests(fn) { execImpl = fn || execFile; }
function setConcurrencyForTests(n) { maxConcurrent = n; }
function setTimeoutForTests(ms) { timeoutMsDefault = ms || DEFAULT_TIMEOUT_MS; }
const stats = () => ({ running, waiting: waiting.length, maxConcurrent });

module.exports = { checkMediaTools, TOOLS, runTool, setExecForTests, setConcurrencyForTests, setTimeoutForTests, stats, DEFAULT_TIMEOUT_MS };

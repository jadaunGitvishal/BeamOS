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

module.exports = { checkMediaTools, TOOLS };

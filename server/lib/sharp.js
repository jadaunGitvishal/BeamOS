'use strict';

// The one place sharp is loaded (uploads and replacements both go through
// lib/content-ingest.js, which gets it here).
//
// libvips keeps a cache of recently opened files, and keeps their handles open. On
// Windows a file with an open handle can't be deleted, so replacing or deleting
// content that was just uploaded failed with EPERM until the server restarted (Linux
// can delete an open file, so it didn't show there). Each image is read once or twice
// per upload, so the cache saves nothing; it is switched off.

let sharp = null;

function getSharp() {
  if (!sharp) {
    sharp = require('sharp');
    sharp.cache(false);
  }
  return sharp;
}

module.exports = { getSharp };

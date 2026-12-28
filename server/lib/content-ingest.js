'use strict';

// #73: shared content-ingest core. Extracted from routes/content.js POST / so the agency
// upload (routes/agency.js) produces BYTE-IDENTICAL first-class content (same thumbnail/
// dimensions/duration/insert) - an agency asset is indistinguishable from a dashboard
// upload. routes/content.js POST / is now a thin caller; behavior is unchanged (its
// existing tests are the regression guard).

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { db } = require('../db/database');
const config = require('../config');
const { sanitizeString } = require('../middleware/sanitize');
const { getSharp } = require('./sharp');
const { runTool } = require('./media-tools');

// Multer takes file.originalname from the multipart header, bypassing sanitizeBody, so
// HTML-escape here (renders as text in every UI sink). .normalize('NFC') first: macOS
// sends NFD-decomposed names; Linux/renderers expect NFC. Single point - every filename
// storage site flows through here.
function safeFilename(name) {
  return sanitizeString((name || '').normalize('NFC'));
}

// Thumbnail + dimensions + duration for a multer-uploaded file, shared by upload
// (ingestUploadedFile) and Replace file (routes/content.js). The thumbnail is named
// after the uploaded file, so it never overwrites another item's. Best-effort:
// failures are logged and leave the fields null, as before.
async function describeUploadedFile(file) {
  const filepath = file.filename;
  let width = null, height = null, durationSec = null, thumbnailPath = null;

  try {
    if (file.mimetype.startsWith('image/')) {
      const sharp = getSharp();
      const metadata = await sharp(file.path).metadata();
      // Ref 46: photos can be stored sideways with an EXIF orientation (5-8 = quarter turn).
      // Players show them upright, so record and thumbnail them that way.
      const turned = metadata.orientation >= 5;
      width = turned ? metadata.height : metadata.width;
      height = turned ? metadata.width : metadata.height;
      thumbnailPath = `thumb_${filepath}`;
      await sharp(file.path)
        .rotate() // applies the EXIF orientation
        .resize(config.thumbnailWidth)
        .jpeg({ quality: 70 })
        .toFile(path.join(config.contentDir, thumbnailPath));
    } else if (file.mimetype.startsWith('video/')) {
      ({ width, height, durationSec, thumbnailPath } = await describeVideo(file.path, filepath));
    }
  } catch (e) {
    console.warn('Thumbnail/metadata generation failed:', e.message);
  }
  return { width, height, durationSec, thumbnailPath };
}

// Where to take the thumbnail frame: 2 s in, or the middle of a shorter video.
function thumbnailSeekSec(durationSec) {
  if (!(durationSec > 0)) return 0;
  return durationSec > 2 ? 2 : Math.max(0, durationSec / 2);
}

// Duration, size and thumbnail of a video with ffprobe + ffmpeg, asynchronously (never
// blocks the server) through lib/media-tools.js (timeout per call, limited concurrency).
// Best-effort: a failure or timeout leaves the fields null and never fails the upload.
async function describeVideo(srcPath, filepath) {
  let width = null, height = null, durationSec = null, thumbnailPath = null;
  try {
    const out = await runTool('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', srcPath]);
    const info = JSON.parse(out);
    if (info.format?.duration) durationSec = parseFloat(info.format.duration);
    const videoStream = info.streams?.find(s => s.codec_type === 'video');
    if (videoStream) {
      width = videoStream.width;
      height = videoStream.height;
    }
  } catch (e) {
    console.warn(`ffprobe failed${e.timedOut ? ' (timed out)' : ''}:`, e.message);
  }
  const name = `thumb_${filepath.replace(/\.[^.]+$/, '.jpg')}`;
  const dest = path.join(config.contentDir, name);
  try {
    // -ss before -i: seek in the input (fast on large files) instead of decoding up to it.
    await runTool('ffmpeg', ['-y', '-v', 'error', '-ss', String(thumbnailSeekSec(durationSec)), '-i', srcPath,
      '-frames:v', '1', '-vf', `scale=${config.thumbnailWidth}:-1`, dest]);
  } catch (e) {
    console.warn(`thumbnail failed${e.timedOut ? ' (timed out)' : ''}:`, e.message);
  }
  // Only keep a path to a thumbnail that was actually written.
  let size = 0;
  try { size = fs.statSync(dest).size; } catch { /* not created */ }
  if (size > 0) thumbnailPath = name;
  else { try { fs.unlinkSync(dest); } catch { /* none */ } }
  return { width, height, durationSec, thumbnailPath };
}

// Process a multer-uploaded file and insert a content row. Returns the content row.
// Throws on a hard failure (the caller maps to 500).
async function ingestUploadedFile({ file, userId, workspaceId }) {
  const id = uuidv4();
  const filepath = file.filename;
  const { width, height, durationSec, thumbnailPath } = await describeUploadedFile(file);

  await db.prepare(`
    INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type, file_size, duration_sec, thumbnail_path, width, height)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, workspaceId, safeFilename(file.originalname), filepath, file.mimetype, file.size, durationSec, thumbnailPath, width, height);

  return db.prepare('SELECT * FROM content WHERE id = ?').get(id);
}

module.exports = { ingestUploadedFile, describeUploadedFile, safeFilename, thumbnailSeekSec };

const express = require('express');
const { loggable } = require('../lib/pii-fields');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const { db } = require('../db/database');
const upload = require('../middleware/upload');
const config = require('../config');
const { checkStorageLimit, checkRemoteUrl } = require('../middleware/subscription');
const { sanitizeString } = require('../middleware/sanitize');
const { PLATFORM_ROLES, ELEVATED_ROLES } = require('../middleware/auth');
// Phase 2.2b: workspace-aware access. Mirrors the pattern from devices.js.
const { accessContext } = require('../lib/tenancy');
const { can } = require('../lib/workspace-permissions'); // Ref 7: granular permissions
const { checkFields, text, orEmpty } = require('../lib/check-input');
const { requirePermission } = require('../lib/permissions');
// #73: the upload ingest (processing + insert) is now shared with the agency router.
const { ingestUploadedFile, describeUploadedFile } = require('../lib/content-ingest');
const { asyncHandler } = require('../lib/async-handler');
const { toCsvRow } = require('../lib/csv');
const { renderXlsx, renderPdf } = require('../lib/report-export');

function formatTimestamp(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  return new Date(epochSeconds * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

// Content libraries are open-ended (grow with every upload) unlike a roster
// such as workspace members, so - matching the activity-log export precedent -
// exports use a fixed ceiling well above the UI's 500-row page cap instead of
// that same cap, to keep a busy workspace's export from trying to buffer an
// unbounded xlsx/pdf in memory.
const EXPORT_ROW_CAP = 10000;

// Multer captures file.originalname directly from the multipart filename header,
// bypassing sanitizeBody. Apply the same HTML-escape here so a filename like
// `"><img src=x onerror=alert(1)>.jpg` is stored as `&quot;&gt;&lt;img...` and
// renders as text in every UI sink. Umlauts, spaces, dots, and other unicode are
// preserved - sanitizeString only touches `& < > " '`.
//
// .normalize('NFC') first: macOS clients send NFD-decomposed filenames (an
// umlaut like "u" + combining diaeresis U+0308 instead of the precomposed
// "u-umlaut" U+00FC). Linux + most renderers expect NFC; without this, names
// like "Begrussungsscreens.jpg" arrive with the combining char floating and
// display as mojibake. Single-point fix - every user-facing filename storage
// site (POST /, POST /remote, POST /embed, PUT /:id rename) flows through
// safeFilename, so normalizing here covers all paths.
function safeFilename(name) {
  return sanitizeString((name || '').normalize('NFC'));
}

// SSRF gate for remote_url. Returns null if valid, else { status, error }.
// Used by both POST /remote and PUT /:id so a user can't bypass the check by
// uploading a benign URL and then PUT-updating it to file:///etc/passwd.
function validateRemoteUrl(url) {
  let parsed;
  try { parsed = new URL(url); }
  catch { return { status: 400, error: 'Invalid URL format' }; }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { status: 400, error: 'URL must use http or https' };
  }
  const hostname = parsed.hostname.toLowerCase();
  const isPrivate = hostname === 'localhost' || hostname === '0.0.0.0' ||
    hostname.startsWith('127.') || hostname.startsWith('10.') ||
    hostname.startsWith('192.168.') || hostname.startsWith('169.254.') ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
    hostname.startsWith('fc') || hostname.startsWith('fd') || hostname === '::1' ||
    hostname.endsWith('.local') || hostname.endsWith('.internal');
  if (isPrivate) return { status: 400, error: 'Internal URLs are not allowed' };
  return null;
}

// List content in the caller's current workspace, plus any platform-template
// rows (workspace_id IS NULL) that are shared with all workspaces.
// Phase 2.2b: workspace-scoped. Cross-workspace visibility comes from
// switch-workspace, not a special list filter.
// folder_id filter: omit for everything; "root" or "" for root-level only; <uuid> for that folder.
router.get('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.json([]);
  const folder = req.query.folder;
  const folderId = req.query.folder_id;
  let sql = 'SELECT * FROM content WHERE (workspace_id = ? OR workspace_id IS NULL)';
  const params = [req.workspaceId];
  if (folder) { sql += ' AND folder = ?'; params.push(folder); }
  if (folderId !== undefined) {
    if (folderId === 'root' || folderId === '') {
      sql += ' AND folder_id IS NULL';
    } else {
      sql += ' AND folder_id = ?';
      params.push(folderId);
    }
  }
  sql += ' ORDER BY folder, created_at DESC LIMIT ? OFFSET ?';
  params.push(Math.min(parseInt(req.query.limit) || 100, 500), parseInt(req.query.offset) || 0);
  const content = await db.prepare(sql).all(...params);
  res.json(content);
}));

// GET /export?format=csv|xlsx|pdf|json - same scoping as GET / (workspace_id = ?
// OR workspace_id IS NULL - own workspace's content plus platform-template
// rows shared with every workspace; intentional, not a bug, see GET / above)
// plus the same optional folder/folder_id filters. Mirrors GET /'s "no
// workspace context" behavior too: rather than erroring, it exports an empty
// (headers-only) file, matching GET /'s res.json([]).
router.get('/export', requirePermission('data.export'), asyncHandler(async (req, res) => {
  const folder = req.query.folder;
  const folderId = req.query.folder_id;
  let content = [];
  if (req.workspaceId) {
    let sql = 'SELECT * FROM content WHERE (workspace_id = ? OR workspace_id IS NULL)';
    const params = [req.workspaceId];
    if (folder) { sql += ' AND folder = ?'; params.push(folder); }
    if (folderId !== undefined) {
      if (folderId === 'root' || folderId === '') {
        sql += ' AND folder_id IS NULL';
      } else {
        sql += ' AND folder_id = ?';
        params.push(folderId);
      }
    }
    sql += ' ORDER BY folder, created_at DESC LIMIT ?';
    params.push(EXPORT_ROW_CAP);
    content = await db.prepare(sql).all(...params);
  }

  const format = ['csv', 'xlsx', 'pdf', 'json'].includes(req.query.format) ? req.query.format : 'csv';

  const headers = ['Filename', 'Folder', 'MIME Type', 'File Size', 'Duration (sec)', 'Width', 'Height', 'Remote URL', 'Created At (UTC)', 'Shared Template'];
  const dataRows = content.map((c) => [
    c.filename,
    c.folder || '',
    c.mime_type,
    c.file_size || 0,
    c.duration_sec ?? '',
    c.width ?? '',
    c.height ?? '',
    c.remote_url || '',
    formatTimestamp(c.created_at),
    c.workspace_id ? 'No' : 'Yes',
  ]);

  const date = new Date().toISOString().slice(0, 10);
  const filenameBase = `content-library-${date}`;

  if (format === 'json') {
    res.json({ columns: headers, rows: dataRows });
    return;
  }

  if (format === 'xlsx') {
    const buffer = await renderXlsx('Content Library', headers, dataRows);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${filenameBase}.xlsx"`);
    res.send(buffer);
    return;
  }

  if (format === 'pdf') {
    const buffer = await renderPdf('Content Library', headers, dataRows);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${filenameBase}.pdf"`);
    res.send(buffer);
    return;
  }

  const header = toCsvRow(headers);
  const csvRows = dataRows.map((row) => toCsvRow(row));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filenameBase}.csv"`);
  res.send('﻿' + [header, ...csvRows].join('\r\n'));
}));

// Get folders list for the caller's current workspace.
router.get('/folders', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.json([]);
  const folders = await db.prepare(
    'SELECT folder, COUNT(*) as count FROM content WHERE folder IS NOT NULL AND (workspace_id = ? OR workspace_id IS NULL) GROUP BY folder ORDER BY folder'
  ).all(req.workspaceId);
  res.json(folders);
}));

// Upload content
router.post('/', checkStorageLimit, upload.single('file'), async (req, res) => {
  try {
    if (!req.workspaceId) return res.status(403).json({ error: 'No workspace context. Switch to a workspace before uploading.' });
    const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(req.workspaceId);
    const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
    if (!ctx) return res.status(403).json({ error: 'Access denied' });
    if (!can(ctx, 'content.create')) {
      return res.status(403).json({ error: 'Read-only access' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    // #73: shared ingest - identical processing + insert for dashboard and agency uploads.
    const content = await ingestUploadedFile({ file: req.file, userId: req.user.id, workspaceId: req.workspaceId });
    res.status(201).json(content);
  } catch (err) {
    console.error('Upload error:', loggable(err));
    res.status(500).json({ error: 'Upload failed' });
  }
});

// Add remote URL content
router.post('/remote', checkRemoteUrl, asyncHandler(async (req, res) => {
  try {
    if (!req.workspaceId) return res.status(403).json({ error: 'No workspace context. Switch to a workspace before adding remote content.' });
    const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(req.workspaceId);
    const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
    if (!ctx) return res.status(403).json({ error: 'Access denied' });
    if (!can(ctx, 'content.create')) {
      return res.status(403).json({ error: 'Read-only access' });
    }
    const { url, name, mime_type } = req.body;
    if (!url) return res.status(400).json({ error: 'url is required' });
    const urlErr = validateRemoteUrl(url);
    if (urlErr) return res.status(urlErr.status).json({ error: urlErr.error });
    const problem = checkFields(req.body, { name: orEmpty(text()), mime_type: orEmpty(text(100)) });
    if (problem) return res.status(400).json({ error: problem });

    const id = uuidv4();
    const filename = name || url.split('/').pop()?.split('?')[0].slice(0, 255) || 'remote_content';
    const mimeType = mime_type || (url.match(/\.(mp4|webm|mkv|avi|mov)/i) ? 'video/mp4' : 'image/jpeg');

    await db.prepare(`
      INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type, file_size, remote_url)
      VALUES (?, ?, ?, ?, '', ?, 0, ?)
    `).run(id, req.user.id, req.workspaceId, safeFilename(filename), mimeType, url);

    const content = await db.prepare('SELECT * FROM content WHERE id = ?').get(id);
    res.status(201).json(content);
  } catch (err) {
    console.error('Remote URL add error:', loggable(err));
    res.status(500).json({ error: 'Failed to add remote URL' });
  }
}));

// Add YouTube content (available to all plans - no storage used)
router.post('/youtube', async (req, res) => {
  try {
    if (!req.workspaceId) return res.status(403).json({ error: 'No workspace context. Switch to a workspace before adding YouTube content.' });
    const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(req.workspaceId);
    const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
    if (!ctx) return res.status(403).json({ error: 'Access denied' });
    if (!can(ctx, 'content.create')) {
      return res.status(403).json({ error: 'Read-only access' });
    }
    const { url, name } = req.body;
    if (!url) return res.status(400).json({ error: 'url is required' });
    const problem = checkFields(req.body, { url: text(2000), name: orEmpty(text()) });
    if (problem) return res.status(400).json({ error: problem });

    // Extract YouTube video ID from various URL formats
    const videoId = extractYoutubeId(url);
    if (!videoId) return res.status(400).json({ error: 'Invalid YouTube URL' });

    // Fetch video title from YouTube oEmbed if no name provided
    let filename = name;
    if (!filename) {
      try {
        const oembedRes = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
        if (oembedRes.ok) {
          const oembed = await oembedRes.json();
          filename = oembed.title;
        }
      } catch {}
    }
    if (!filename) filename = `YouTube: ${videoId}`;

    const id = uuidv4();
    const embedUrl = `https://www.youtube.com/embed/${videoId}?autoplay=1&mute=1&controls=0&rel=0&modestbranding=1&loop=1&playlist=${videoId}&enablejsapi=1`;
    // thumbnail_path is a REMOTE URL here; the /api/content/:id/thumbnail route proxies
    // remote thumbnails server-side (so this isn't a local-file path). Future option for
    // CDN independence: download the thumbnail at ingest into contentDir + backfill
    // existing rows, then this would store a local filename like image uploads do.
    const thumbnailUrl = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;

    await db.prepare(`
      INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type, file_size, remote_url, thumbnail_path)
      VALUES (?, ?, ?, ?, '', 'video/youtube', 0, ?, ?)
    `).run(id, req.user.id, req.workspaceId, safeFilename(filename), embedUrl, thumbnailUrl);

    const content = await db.prepare('SELECT * FROM content WHERE id = ?').get(id);
    res.status(201).json(content);
  } catch (err) {
    console.error('YouTube add error:', loggable(err));
    res.status(500).json({ error: 'Failed to add YouTube video' });
  }
});

function extractYoutubeId(url) {
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/v\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
    /^([a-zA-Z0-9_-]{11})$/ // bare video ID
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

// Phase 2.2b: workspace-aware access. Mirrors the device check pattern.
// Platform-template content (workspace_id IS NULL) is readable by anyone
// and writable only by platform_admin.
async function checkContentRead(req, res) {
  const content = await db.prepare('SELECT * FROM content WHERE id = ?').get(req.params.id);
  if (!content) { res.status(404).json({ error: 'Content not found' }); return null; }
  // Platform-template row: readable by anyone authenticated.
  if (!content.workspace_id) return content;
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(content.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) { res.status(403).json({ error: 'Access denied' }); return null; }
  return content;
}

async function checkContentWrite(req, res, permission) {
  const content = await db.prepare('SELECT * FROM content WHERE id = ?').get(req.params.id);
  if (!content) { res.status(404).json({ error: 'Content not found' }); return null; }
  // Platform-template row: only platform_admin may write.
  if (!content.workspace_id) {
    if (!PLATFORM_ROLES.includes(req.user.role)) {
      res.status(403).json({ error: 'Platform admin required to modify shared content' }); return null;
    }
    return content;
  }
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(content.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) { res.status(403).json({ error: 'Access denied' }); return null; }
  if (!can(ctx, permission)) {
    res.status(403).json({ error: 'Read-only access' }); return null;
  }
  return content;
}

// Get content metadata
router.get('/:id', asyncHandler(async (req, res) => {
  const content = await checkContentRead(req, res);
  if (!content) return;
  res.json(content);
}));

// Update content metadata
router.put('/:id', asyncHandler(async (req, res) => {
  const content = await checkContentWrite(req, res, 'content.edit');
  if (!content) return;

  const { filename, mime_type, remote_url, folder, folder_id } = req.body;
  const problem = checkFields({ ...req.body, ...(typeof filename === 'string' && { filename: safeFilename(filename) }) },
    { filename: text(), mime_type: text(100), folder: orEmpty(text()) }, content);
  if (problem) return res.status(400).json({ error: problem });
  const updates = [];
  const values = [];
  if (filename !== undefined) { updates.push('filename = ?'); values.push(safeFilename(filename)); }
  if (mime_type !== undefined) { updates.push('mime_type = ?'); values.push(mime_type); }
  if (remote_url !== undefined) {
    if (remote_url) {
      const urlErr = validateRemoteUrl(remote_url);
      if (urlErr) return res.status(urlErr.status).json({ error: urlErr.error });
    }
    updates.push('remote_url = ?');
    values.push(remote_url || null);
  }
  if (folder !== undefined) { updates.push('folder = ?'); values.push(folder || null); }
  if (folder_id !== undefined) {
    // Phase 2.2c: target folder must live in the same workspace as the
    // content row being modified. Strict same-workspace check - no
    // platform_admin override, because cross-workspace folder references
    // break the isolation model. To move content across workspaces, switch
    // workspace first.
    if (folder_id) {
      const target = await db.prepare('SELECT workspace_id FROM content_folders WHERE id = ?').get(folder_id);
      if (!target) return res.status(400).json({ error: 'Invalid folder_id' });
      if (target.workspace_id !== content.workspace_id) {
        return res.status(403).json({ error: 'Cannot move content to a folder in another workspace' });
      }
    }
    updates.push('folder_id = ?');
    values.push(folder_id || null);
  }

  if (updates.length > 0) {
    values.push(req.params.id);
    await db.prepare(`UPDATE content SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  }

  res.json(await db.prepare('SELECT * FROM content WHERE id = ?').get(req.params.id));
}));

// Replace content file
// Best-effort removal of a file in the content directory (a stored filepath or
// thumbnail_path). Remote thumbnails (http URLs) and empty values are skipped; a file
// that can't be removed is logged, never fatal - it is only left over on disk.
function removeContentFile(name) {
  if (!name || /^https?:\/\//i.test(name)) return;
  const p = path.resolve(config.contentDir, path.basename(name));
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (e) {
    console.warn(`Could not remove ${path.basename(p)}: ${e.code || e.message}`);
  }
}

router.put('/:id/replace', upload.single('file'), asyncHandler(async (req, res) => {
  const content = await checkContentWrite(req, res, 'content.edit');
  if (!content) { removeContentFile(req.file && req.file.filename); return; }
  if (!req.file) return res.status(400).json({ error: 'No file provided' });

  // Order matters: the new file and its thumbnail are processed and the row is pointed
  // at them first; the old file and thumbnail are removed only after that. If anything
  // before the update fails, the new files are removed and the item keeps its old
  // file, so a failure can't lose both.
  const media = await describeUploadedFile(req.file); // same processing as an upload
  // Displays play the published version of a playlist, which keeps its own copy of each
  // item's file fields. In the same transaction as the content row, point those copies at
  // the new file (only that content's file fields: other draft changes stay unpublished),
  // so no display is left pointing at a file that is about to be deleted.
  const file = { filepath: req.file.filename, mime_type: req.file.mimetype, file_size: req.file.size, content_duration: media.durationSec };
  let playlistIds;
  try {
    playlistIds = await db.transaction(async (tx) => {
      await tx.prepare(`UPDATE content SET filepath = ?, mime_type = ?, file_size = ?, thumbnail_path = ?, width = ?, height = ?, duration_sec = ? WHERE id = ?`)
        .run(file.filepath, file.mime_type, file.file_size, media.thumbnailPath, media.width, media.height, file.content_duration, req.params.id);
      return patchPublishedFile(tx, content, file);
    })();
  } catch (e) {
    removeContentFile(req.file.filename);
    removeContentFile(media.thumbnailPath);
    throw e;
  }
  // Committed: send the update to the displays (a display that is offline gets it from
  // the command queue / on reconnect, as for a publish).
  await pushPlaylistsToDevices(req, playlistIds);
  // The thumbnail is only read by the dashboard, by content id: remove the old one now.
  // The old file is kept a little longer for a player still streaming or downloading it.
  removeContentFile(content.thumbnail_path);
  removeContentFileLater(content.filepath);

  res.json(await db.prepare('SELECT * FROM content WHERE id = ?').get(req.params.id));
}));

// Point every published playlist version that plays this content at its new file. Runs in
// the caller's transaction; returns the ids of the playlists it changed. Same approach as
// the mute change in assignments.js: only the matching items' fields are patched.
async function patchPublishedFile(tx, content, file) {
  const like = '%' + String(content.id).replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const rows = await tx.prepare(
    'SELECT id, published_snapshot FROM playlists WHERE workspace_id = ? AND published_snapshot LIKE ? FOR UPDATE'
  ).all(content.workspace_id, like);
  const changed = [];
  for (const pl of rows) {
    let snap;
    try { snap = JSON.parse(pl.published_snapshot); } catch (e) { continue; } // corrupt: leave it
    if (!Array.isArray(snap)) continue;
    let hit = false;
    for (const it of snap) {
      if (it && it.content_id === content.id) { Object.assign(it, file); hit = true; }
    }
    if (!hit) continue;
    await tx.prepare('UPDATE playlists SET published_snapshot = ? WHERE id = ?').run(JSON.stringify(snap), pl.id);
    changed.push(pl.id);
  }
  return changed;
}

async function pushPlaylistsToDevices(req, playlistIds) {
  if (!playlistIds.length) return;
  try {
    const io = req.app.get('io');
    if (!io) return;
    const { buildPlaylistPayload } = require('../ws/deviceSocket'); // lazy: route<->ws cycle
    const commandQueue = require('../lib/command-queue');
    const deviceNs = io.of('/device');
    const devices = await db.prepare(
      `SELECT id FROM devices WHERE playlist_id IN (${playlistIds.map(() => '?').join(',')})`
    ).all(...playlistIds);
    for (const d of devices) {
      await commandQueue.queueOrEmitPlaylistUpdate(deviceNs, d.id, buildPlaylistPayload);
    }
  } catch (e) {
    console.warn(`[content] replace: could not notify displays: ${e.message}`);
  }
}

function removeContentFileLater(name) {
  const ms = config.contentReplaceGraceMs;
  if (!ms) return removeContentFile(name);
  setTimeout(() => removeContentFile(name), ms).unref();
}

// Serve content file
router.get('/:id/file', asyncHandler(async (req, res) => {
  const content = await checkContentRead(req, res);
  if (!content) return;
  if (!content.filepath) return res.status(404).json({ error: 'No file (remote URL content)' });
  // Prevent path traversal
  const safePath = path.resolve(config.contentDir, path.basename(content.filepath));
  if (!safePath.startsWith(path.resolve(config.contentDir))) return res.status(403).json({ error: 'Invalid path' });
  res.sendFile(safePath);
}));

// Serve thumbnail
router.get('/:id/thumbnail', asyncHandler(async (req, res) => {
  const content = await checkContentRead(req, res);
  if (!content) return;
  if (!content.thumbnail_path) return res.status(404).json({ error: 'Thumbnail not found' });
  const safePath = path.resolve(config.contentDir, path.basename(content.thumbnail_path));
  if (!safePath.startsWith(path.resolve(config.contentDir))) return res.status(403).json({ error: 'Invalid path' });
  res.sendFile(safePath);
}));

// Delete content
router.delete('/:id', asyncHandler(async (req, res) => {
  const content = await checkContentWrite(req, res, 'content.delete');
  if (!content) return;

  // Delete file from disk (skip for remote URL content)
  if (content.filepath) {
    const filePath = path.join(config.contentDir, content.filepath);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }

  // Delete thumbnail
  if (content.thumbnail_path) {
    const thumbPath = path.join(config.contentDir, content.thumbnail_path);
    if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
  }

  // Get devices that have this content in their playlist (via playlist_items)
  const affectedDevices = await db.prepare(`
    SELECT DISTINCT d.id as device_id FROM devices d
    JOIN playlists p ON d.playlist_id = p.id
    JOIN playlist_items pi ON pi.playlist_id = p.id
    WHERE pi.content_id = ?
  `).all(req.params.id);

  // Scrub published snapshots that reference this content
  // Validate UUID format to prevent LIKE wildcard injection
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid content ID format' });
  // Phase 2.2k: scope snapshot scrubbing by content.workspace_id (was content.user_id).
  // Playlists referencing this content live in the same workspace; user_id-keying missed
  // cross-user playlists in the same workspace once playlists became workspace-scoped.
  const snapshotPlaylists = await db.prepare(
    "SELECT id, published_snapshot FROM playlists WHERE workspace_id = ? AND published_snapshot LIKE ?"
  ).all(content.workspace_id, `%${req.params.id}%`);
  for (const pl of snapshotPlaylists) {
    try {
      const items = JSON.parse(pl.published_snapshot);
      const filtered = items.filter(item => item.content_id !== req.params.id);
      if (filtered.length !== items.length) {
        await db.prepare('UPDATE playlists SET published_snapshot = ? WHERE id = ?')
          .run(JSON.stringify(filtered), pl.id);
      }
    } catch (e) { /* corrupt snapshot, skip */ }
  }

  // Delete from DB (cascades to playlist_items via ON DELETE CASCADE)
  await db.prepare('DELETE FROM content WHERE id = ?').run(req.params.id);

  // Push updated snapshots to affected devices
  try {
    const io = req.app.get('io');
    if (io) {
      const { buildPlaylistPayload } = require('../ws/deviceSocket');
      const commandQueue = require('../lib/command-queue');
      const deviceNs = io.of('/device');
      // Ref 39: an Android display can still be playing its previous playlist while a new
      // one downloads, so any display of this workspace may be showing the item, not only
      // those whose current playlist has it. Sent before the playlists. Apps that don't
      // know this event ignore it.
      const wsDevices = content.workspace_id
        ? await db.prepare('SELECT id FROM devices WHERE workspace_id = ?').all(content.workspace_id)
        : [];
      for (const d of wsDevices) deviceNs.to(d.id).emit('device:content-removed', { content_id: req.params.id });
      for (const d of affectedDevices) {
        await commandQueue.queueOrEmitPlaylistUpdate(deviceNs, d.device_id, buildPlaylistPayload);
      }
    }
  } catch (e) { /* silent */ }

  res.json({ success: true, affectedDevices: affectedDevices.map(d => d.device_id) });
}));

module.exports = router;

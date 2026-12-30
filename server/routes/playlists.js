const express = require('express');
const { loggable } = require('../lib/pii-fields');
const router = express.Router();
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { db } = require('../db/database');
const config = require('../config');
const { asyncHandler } = require('../lib/async-handler');
// Phase 2.2k: workspace-aware access. requirePlaylistOwnership is replaced
// by read/write helpers gated on the playlist's workspace_id.
const { accessContext } = require('../lib/tenancy');
const { can } = require('../lib/workspace-permissions'); // Ref 7: granular permissions
const { checkFields, text, orEmpty } = require('../lib/check-input');
const { requirePermission } = require('../lib/permissions');
const { toCsvRow } = require('../lib/csv');
const { renderXlsx, renderPdf } = require('../lib/report-export');
const { itemBlockWindowError } = require('../lib/schedule-window');
const { assignDevice } = require('../lib/schedule-overrides'); // saved under a running schedule

function formatTimestamp(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  return new Date(epochSeconds * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

// Unlike Content Library/Activity Log (unbounded, grow forever), playlists per
// workspace are a small roster - GET / itself has no LIMIT. This cap is just a
// safety net against a pathological workspace, set well above any real usage.
const EXPORT_ROW_CAP = 5000;

// Re-probe video duration with ffprobe if content.duration_sec is missing
async function probeAndUpdateDuration(content) {
  if (content.duration_sec) return content.duration_sec;
  if (!content.mime_type || !content.mime_type.startsWith('video/')) return null;
  if (!content.filepath) return null;
  try {
    const fullPath = path.join(config.contentDir, content.filepath);
    // shared limit + timeout with uploads (lib/media-tools.js)
    const probe = await require('../lib/media-tools').runTool('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_format', fullPath
    ]);
    const info = JSON.parse(probe);
    if (info.format?.duration) {
      const dur = parseFloat(info.format.duration);
      await db.prepare('UPDATE content SET duration_sec = ? WHERE id = ?').run(dur, content.id);
      return dur;
    }
  } catch (e) {
    console.warn('ffprobe re-probe failed for', content.id, e.message);
  }
  return null;
}

// Phase 2.2k: workspace-aware playlist access. Returns the playlist row (with
// req.playlistCtx populated) or sends 403/404. permission: what a write needs (Ref 7); null for reads.
async function loadPlaylistAccess(req, res, permission) {
  const playlist = await db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id);
  if (!playlist) { res.status(404).json({ error: 'playlist not found' }); return null; }
  if (!playlist.workspace_id) { res.status(403).json({ error: 'Playlist not assigned to a workspace' }); return null; }
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(playlist.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) { res.status(403).json({ error: 'Access denied' }); return null; }
  if (permission && !can(ctx, permission)) {
    res.status(403).json({ error: 'Read-only access' }); return null;
  }
  req.playlist = playlist;
  req.playlistCtx = ctx;
  return playlist;
}

const requirePlaylistRead = asyncHandler(async (req, res, next) => {
  if (!await loadPlaylistAccess(req, res, null)) return;
  next();
});

const requirePlaylistWrite = (permission) => asyncHandler(async (req, res, next) => {
  if (!await loadPlaylistAccess(req, res, permission)) return;
  next();
});

// Build the snapshot item list for a playlist (denormalized for device payload)
async function buildSnapshotItems(playlistId) {
  const items = await db.prepare(`
    SELECT pi.id AS _iid, pi.content_id, pi.widget_id, pi.zone_id, pi.sort_order, pi.duration_sec, pi.muted,
           COALESCE(c.filename, w.name) as filename, c.mime_type, c.filepath, c.file_size,
           c.duration_sec as content_duration, c.remote_url,
           w.name as widget_name, w.widget_type, w.config as widget_config
    FROM playlist_items pi
    LEFT JOIN content c ON pi.content_id = c.id
    LEFT JOIN widgets w ON pi.widget_id = w.id
    WHERE pi.playlist_id = ?
    ORDER BY pi.sort_order ASC
  `).all(playlistId);
  // #74/#75: attach per-item schedule blocks (the player honours these in its own
  // local time via the shared evaluator). An item with zero blocks gets no
  // `schedules` field -> always on. Additive: old players ignore the field. _iid is
  // only used here to fetch blocks and is then dropped (snapshot stays id-free).
  for (const it of items) {
    const blocks = await schedulesForItem(it._iid);
    if (blocks.length) it.schedules = blocks;
    delete it._iid;
  }
  return items;
}

// #104: a playlist isn't bound to a device, so it has no intrinsic layout. Derive
// one from the playlist's own zone-bound items via the FK chain
// playlist_items.zone_id -> layout_zones.id -> layout_zones.layout_id. 0 zoned items
// -> fullscreen (null); 1 distinct layout -> use it; >1 (rare/legacy: zones from
// different layouts) -> the layout covering the MOST items, flagged ambiguous so the
// dashboard can caption it. Never throws.
async function derivePreviewLayout(assignments) {
  const zoneIds = [...new Set((assignments || []).map(a => a && a.zone_id).filter(Boolean))];
  if (zoneIds.length === 0) return null;
  const ph = zoneIds.map(() => '?').join(',');
  const zoneRows = await db.prepare(`SELECT id, layout_id FROM layout_zones WHERE id IN (${ph})`).all(...zoneIds);
  if (zoneRows.length === 0) return null; // dangling zone_ids -> fullscreen
  const layoutIds = [...new Set(zoneRows.map(r => r.layout_id))];
  let layoutId = layoutIds[0];
  let ambiguous = false;
  if (layoutIds.length > 1) {
    ambiguous = true;
    const z2l = new Map(zoneRows.map(r => [r.id, r.layout_id]));
    const tally = {};
    for (const a of assignments) { const l = z2l.get(a && a.zone_id); if (l) tally[l] = (tally[l] || 0) + 1; }
    layoutId = Object.entries(tally).sort((x, y) => y[1] - x[1])[0][0];
  }
  const layout = await db.prepare('SELECT * FROM layouts WHERE id = ?').get(layoutId);
  if (!layout) return null;
  layout.zones = await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order').all(layoutId);
  if (ambiguous) layout._preview_ambiguous = true;
  return layout;
}

// Map an item's schedule rows into the evaluator's block shape.
function toBlock(r) {
  return {
    days: String(r.active_days || '').split(',').filter(s => s !== '').map(Number),
    start: r.start_time,
    end: r.end_time,
    start_date: r.start_date || null,
    end_date: r.end_date || null,
  };
}
async function schedulesForItem(itemId, q = db) {
  const rows = await q.prepare(
    'SELECT active_days, start_time, end_time, start_date, end_date FROM playlist_item_schedules WHERE playlist_item_id = ? ORDER BY sort_order ASC, created_at ASC'
  ).all(itemId);
  return rows.map(toBlock);
}

// Items as the playlist editor renders them: the item row, its content/widget fields
// and its time blocks (`schedules`, [] when it has none). Every response the editor
// renders items from goes through editorItems/editorItem, so no response can leave
// the blocks out; the blocks of all the items come from one query.
const EDITOR_ITEM_SELECT = `
    SELECT pi.*,
           COALESCE(c.filename, w.name) as filename,
           c.mime_type, c.filepath, c.thumbnail_path,
           c.duration_sec as content_duration, c.file_size, c.remote_url,
           w.name as widget_name, w.widget_type, w.config as widget_config
    FROM playlist_items pi
    LEFT JOIN content c ON pi.content_id = c.id
    LEFT JOIN widgets w ON pi.widget_id = w.id`;
async function attachSchedules(items) {
  if (!items.length) return items;
  const ids = items.map(it => it.id);
  const rows = await db.prepare(
    `SELECT playlist_item_id, active_days, start_time, end_time, start_date, end_date FROM playlist_item_schedules WHERE playlist_item_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order ASC, created_at ASC`
  ).all(...ids);
  const byItem = new Map();
  for (const r of rows) {
    const key = String(r.playlist_item_id);
    if (!byItem.has(key)) byItem.set(key, []);
    byItem.get(key).push(toBlock(r));
  }
  for (const it of items) it.schedules = byItem.get(String(it.id)) || [];
  return items;
}
async function editorItems(playlistId) {
  return attachSchedules(await db.prepare(`${EDITOR_ITEM_SELECT}
    WHERE pi.playlist_id = ?
    ORDER BY pi.sort_order ASC`).all(playlistId));
}
async function editorItem(itemId) {
  const item = await db.prepare(`${EDITOR_ITEM_SELECT}
    WHERE pi.id = ?`).get(itemId);
  if (item) await attachSchedules([item]);
  return item;
}

// Mark playlist as draft (called after item mutations from the playlist detail UI)
async function markDraft(playlistId) {
  await db.prepare("UPDATE playlists SET status = 'draft', updated_at = UNIX_TIMESTAMP() WHERE id = ?").run(playlistId);
}

// Push playlist update to all devices using this playlist
async function pushToDevices(playlistId, req) {
  try {
    const io = req.app.get('io');
    if (!io) return;
    const { buildPlaylistPayload } = require('../ws/deviceSocket');
    const commandQueue = require('../lib/command-queue');
    const deviceNs = io.of('/device');
    const devices = await db.prepare('SELECT id FROM devices WHERE playlist_id = ?').all(playlistId);
    for (const d of devices) {
      commandQueue.queueOrEmitPlaylistUpdate(deviceNs, d.id, buildPlaylistPayload);
    }
  } catch (e) { /* silent */ }
}

// #73: the shared publish path - snapshot current items into published_snapshot (what
// devices actually consume) + push to devices. POST /:id/publish AND the agency
// auto-publish path both call this, so they can never drift (a "published" playlist that
// wasn't snapshotted would be live-on-no-screen).
async function publishPlaylist(playlistId, req) {
  const snapshotItems = await buildSnapshotItems(playlistId);
  await db.prepare("UPDATE playlists SET status = 'published', published_snapshot = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
    .run(JSON.stringify(snapshotItems), playlistId);
  await pushToDevices(playlistId, req);
}

// Phase 2.2k: list scoped to caller's current workspace. No platform_admin
// bypass - cross-workspace view comes from switch-workspace, matching the
// precedent established across all other migrated routes.
router.get('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.json([]);
  const playlists = await db.prepare(`
    SELECT p.*, COUNT(DISTINCT pi.id) as item_count, COUNT(DISTINCT d.id) as display_count,
           EXISTS(SELECT 1 FROM playlist_items z WHERE z.playlist_id = p.id AND z.zone_id IS NOT NULL) as zoned
    FROM playlists p
    LEFT JOIN playlist_items pi ON p.id = pi.playlist_id
    LEFT JOIN devices d ON d.playlist_id = p.id
    WHERE p.workspace_id = ?
    GROUP BY p.id
    ORDER BY p.name ASC
  `).all(req.workspaceId);
  res.json(playlists);
}));

// GET /export?format=csv|xlsx|pdf|json - mirrors GET /'s exact scoping
// (p.workspace_id = ? - no shared/platform-template exception for playlists)
// and source aggregation query, just adds format branching on top.
router.get('/export', requirePermission('data.export'), asyncHandler(async (req, res) => {
  let playlists = [];
  if (req.workspaceId) {
    playlists = await db.prepare(`
      SELECT p.*, COUNT(DISTINCT pi.id) as item_count, COUNT(DISTINCT d.id) as display_count,
             EXISTS(SELECT 1 FROM playlist_items z WHERE z.playlist_id = p.id AND z.zone_id IS NOT NULL) as zoned
      FROM playlists p
      LEFT JOIN playlist_items pi ON p.id = pi.playlist_id
      LEFT JOIN devices d ON d.playlist_id = p.id
      WHERE p.workspace_id = ?
      GROUP BY p.id
      ORDER BY p.name ASC
      LIMIT ?
    `).all(req.workspaceId, EXPORT_ROW_CAP);
  }

  const format = ['csv', 'xlsx', 'pdf', 'json'].includes(req.query.format) ? req.query.format : 'csv';

  const headers = ['Name', 'Description', 'Item Count', 'Display Count', 'Zoned', 'Created At (UTC)'];
  // description is TEXT and nullable - auto-generated playlists (device-groups.js,
  // assignments.js, status.js) never set it, unlike the manual-create path
  // (POST /, which always stores at least '') - so it can be a real NULL here.
  const dataRows = playlists.map((p) => [
    p.name,
    p.description || '',
    p.item_count,
    p.display_count,
    p.zoned ? 'Yes' : 'No',
    formatTimestamp(p.created_at),
  ]);

  const date = new Date().toISOString().slice(0, 10);
  const filenameBase = `playlists-${date}`;

  if (format === 'json') {
    res.json({ columns: headers, rows: dataRows });
    return;
  }

  if (format === 'xlsx') {
    const buffer = await renderXlsx('Playlists', headers, dataRows);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${filenameBase}.xlsx"`);
    res.send(buffer);
    return;
  }

  if (format === 'pdf') {
    const buffer = await renderPdf('Playlists', headers, dataRows);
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

// Phase 2.2k: create stamps workspace_id from req.workspaceId. Viewer-deny
// gate so workspace_viewers cannot create playlists in their workspace.
router.post('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.status(400).json({ error: 'No active workspace' });
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(req.workspaceId);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });
  if (!can(ctx, 'playlists.create')) {
    return res.status(403).json({ error: 'Read-only access' });
  }
  const { name, description } = req.body;
  const problem = checkFields(req.body, { name: orEmpty(text()), description: orEmpty(text(16000)) });
  if (problem) return res.status(400).json({ error: problem });
  if (!name || !name.trim()) return res.status(400).json({ error: 'name required' });
  const id = uuidv4();
  await db.prepare('INSERT INTO playlists (id, user_id, workspace_id, name, description) VALUES (?, ?, ?, ?, ?)')
    .run(id, req.user.id, req.workspaceId, name.trim(), (description || '').trim());
  res.status(201).json(await db.prepare(`
    SELECT p.*, 0 as item_count, 0 as display_count FROM playlists p WHERE p.id = ?
  `).get(id));
}));

// Get single playlist with items
router.get('/:id', requirePlaylistRead, asyncHandler(async (req, res) => {
  const items = await editorItems(req.params.id);
  const displayRow = await db.prepare('SELECT COUNT(*) as count FROM devices WHERE playlist_id = ?').get(req.params.id);
  res.json({ ...req.playlist, items, item_count: items.length, display_count: displayRow.count });
}));

// #104: device-free draft preview payload. Same shape the device player consumes
// (via assemblePayload, so it can't drift), but built from LIVE items (draft-aware,
// not published_snapshot) with a layout derived from the playlist's own zones. JWT-
// gated + workspace-scoped by requirePlaylistRead. The dashboard iframes /player
// with ?preview=1&playlist=:id and renders this with the unmodified player renderer.
const PREVIEW_ORIENTATIONS = new Set(['landscape', 'portrait', 'landscape-flipped', 'portrait-flipped']);
router.get('/:id/preview-payload', requirePlaylistRead, asyncHandler(async (req, res) => {
  const { assemblePayload } = require('../ws/deviceSocket');
  const assignments = await buildSnapshotItems(req.params.id);
  const layout = await derivePreviewLayout(assignments);
  const orientation = PREVIEW_ORIENTATIONS.has(req.query.orientation) ? req.query.orientation : 'landscape';
  res.json(assemblePayload({ assignments, layout, orientation, wall_config: null, timezone: null }));
}));

// Update playlist
router.put('/:id', requirePlaylistWrite('playlists.edit'), asyncHandler(async (req, res) => {
  const { name, description } = req.body;
  const problem = checkFields(req.body, { name: text(), description: orEmpty(text(16000)) });
  if (problem) return res.status(400).json({ error: problem });
  const updates = [];
  const values = [];
  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
    updates.push('name = ?');
    values.push(name.trim());
  }
  if (description !== undefined) {
    updates.push('description = ?');
    values.push((description || '').trim());
  }
  if (updates.length > 0) {
    updates.push("updated_at = UNIX_TIMESTAMP()");
    values.push(req.params.id);
    await db.prepare(`UPDATE playlists SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  }
  res.json(await db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id));
}));

// Publish playlist — snapshot current items and push to devices
router.post('/:id/publish', requirePlaylistWrite('playlists.publish'), asyncHandler(async (req, res) => {
  // Snapshot shape (no pi.id) is intentional — published_snapshot is consumed
  // by devices and stored as JSON; row IDs there would be misleading.
  await publishPlaylist(req.params.id, req);
  // UI response shape must include pi.id so the post-publish render can wire
  // per-row delete/duration listeners (editorItems, shared with GET /:id).
  const items = await editorItems(req.params.id);
  res.json({ ...await db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id), items });
}));

// Discard draft — revert playlist_items to match published_snapshot
router.post('/:id/discard', requirePlaylistWrite('playlists.edit'), asyncHandler(async (req, res) => {
  const playlist = req.playlist;
  if (!playlist.published_snapshot) {
    return res.status(400).json({ error: 'No published version to revert to' });
  }
  if (playlist.status === 'published') {
    return res.status(400).json({ error: 'Playlist has no unpublished changes' });
  }

  let publishedItems;
  try { publishedItems = JSON.parse(playlist.published_snapshot); } catch (e) {
    return res.status(500).json({ error: 'Corrupt published snapshot' });
  }

  const transaction = db.transaction(async (tx) => {
    // Clear current draft items (their time blocks go with them: ON DELETE CASCADE)
    await tx.prepare('DELETE FROM playlist_items WHERE playlist_id = ?').run(req.params.id);
    // Re-insert from snapshot, skipping items whose content/widget was deleted. Each
    // item gets back what the published version had: mute setting and time blocks
    // (the snapshot carries `schedules` for items that have blocks).
    const insert = tx.prepare('INSERT INTO playlist_items (playlist_id, content_id, widget_id, zone_id, sort_order, duration_sec, muted) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertBlock = tx.prepare('INSERT INTO playlist_item_schedules (id, playlist_item_id, active_days, start_time, end_time, start_date, end_date, sort_order) VALUES (?,?,?,?,?,?,?,?)');
    for (const item of publishedItems) {
      try {
        const r = await insert.run(req.params.id, item.content_id || null, item.widget_id || null, item.zone_id || null, item.sort_order, item.duration_sec, item.muted ? 1 : 0);
        const blocks = Array.isArray(item.schedules) ? item.schedules : [];
        for (let i = 0; i < blocks.length; i++) {
          const b = blocks[i];
          await insertBlock.run(uuidv4(), r.lastInsertRowid, (b.days || []).join(','), b.start, b.end, b.start_date || null, b.end_date || null, i);
        }
      } catch (e) {
        if (e.code === 'ER_NO_REFERENCED_ROW' || e.code === 'ER_NO_REFERENCED_ROW_2') {
          console.warn(`Discard: skipping snapshot item (content_id=${item.content_id}, widget_id=${item.widget_id}) — referenced entity was deleted`);
          continue;
        }
        throw e;
      }
    }
    await tx.prepare("UPDATE playlists SET status = 'published', updated_at = UNIX_TIMESTAMP() WHERE id = ?").run(req.params.id);
  });
  await transaction();

  const items = await editorItems(req.params.id);
  res.json({ ...await db.prepare('SELECT * FROM playlists WHERE id = ?').get(req.params.id), items });
}));

// Delete playlist
router.delete('/:id', requirePlaylistWrite('playlists.delete'), asyncHandler(async (req, res) => {
  await db.prepare('DELETE FROM playlists WHERE id = ?').run(req.params.id);
  res.json({ success: true });
}));

// --- Playlist Items ---

// List items
router.get('/:id/items', requirePlaylistRead, asyncHandler(async (req, res) => {
  const items = await editorItems(req.params.id);
  res.json(items);
}));

// --- Per-item schedule blocks (#74 dayparting + #75 expiry) ---
// Same permission as editing items (requirePlaylistWrite). Block shape mirrors the
// evaluator: { days:[0-6], start:"HH:MM", end:"HH:MM"|"24:00", start_date, end_date }.
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Returns null, an error string, or { error, code, block } (block = 0-based index).
function validateBlocks(blocks) {
  if (!Array.isArray(blocks)) return 'blocks must be an array';
  for (const [i, b] of blocks.entries()) {
    if (!b || typeof b !== 'object') return 'each block must be an object';
    if (!Array.isArray(b.days) || b.days.length === 0 || !b.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) return 'days must be a non-empty array of integers 0-6';
    if (!TIME_RE.test(b.start)) return 'start must be HH:MM (00:00-23:59)';
    if (!(TIME_RE.test(b.end) || b.end === '24:00')) return 'end must be HH:MM or 24:00';
    for (const k of ['start_date', 'end_date']) if (b[k] != null && !DATE_RE.test(b[k])) return `${k} must be YYYY-MM-DD or null`;
    const w = itemBlockWindowError(b);
    if (w) return { ...w, error: `Block ${i + 1}: ${w.error}`, block: i };
  }
  return null;
}
// Order-sensitive comparison key for a block list (days compared as a set).
function blocksKey(blocks) {
  return JSON.stringify((blocks || []).map(b => [
    [...(b.days || [])].map(Number).sort((x, y) => x - y), b.start, b.end, b.start_date || null, b.end_date || null,
  ]));
}
async function itemInPlaylist(itemId, playlistId) {
  return db.prepare('SELECT id FROM playlist_items WHERE id = ? AND playlist_id = ?').get(itemId, playlistId);
}

router.get('/:id/items/:itemId/schedules', requirePlaylistRead, asyncHandler(async (req, res) => {
  const item = await itemInPlaylist(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  res.json(await schedulesForItem(item.id));
}));

// Replace an item's schedule blocks wholesale ([] = no schedule = always on).
router.put('/:id/items/:itemId/schedules', requirePlaylistWrite('playlists.edit'), asyncHandler(async (req, res) => {
  const item = await itemInPlaylist(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const blocks = req.body.blocks;
  const err = validateBlocks(blocks);
  if (err) return res.status(400).json(typeof err === 'string' ? { error: err } : err);
  // Optional previous_blocks: the blocks the caller showed the user. When given and
  // the stored blocks are no longer those, nothing is written (409), so a save can't
  // remove blocks the user never saw. The playlist editor always sends it.
  const previous = req.body.previous_blocks;
  if (previous !== undefined && !Array.isArray(previous)) return res.status(400).json({ error: 'previous_blocks must be an array' });
  const transaction = db.transaction(async (tx) => {
    // Lock the item row first, for every save of its blocks: a second save of the same
    // item waits here until this one commits, so a previous_blocks check always
    // compares against what was last written.
    await tx.prepare('SELECT id FROM playlist_items WHERE id = ? FOR UPDATE').get(item.id);
    if (previous !== undefined) {
      const current = await schedulesForItem(item.id, tx);
      if (blocksKey(current) !== blocksKey(previous)) return current;
    }
    await tx.prepare('DELETE FROM playlist_item_schedules WHERE playlist_item_id = ?').run(item.id);
    const ins = tx.prepare('INSERT INTO playlist_item_schedules (id, playlist_item_id, active_days, start_time, end_time, start_date, end_date, sort_order) VALUES (?,?,?,?,?,?,?,?)');
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      await ins.run(uuidv4(), item.id, b.days.join(','), b.start, b.end, b.start_date || null, b.end_date || null, i);
    }
    return null;
  });
  const changed = await transaction();
  if (changed) {
    return res.status(409).json({
      code: 'ITEM_BLOCKS_CHANGED',
      error: "This item's time blocks were changed since they were loaded. Nothing was saved; reopen the schedule to see the current blocks.",
      blocks: changed,
    });
  }
  await markDraft(req.params.id); // schedule changes affect playback -> draft until re-published
  res.json(await schedulesForItem(item.id));
}));

// Phase 2.2k: add item closes 2 pre-existing cross-tenant leaks:
//   1. Content gate: today checks content.user_id == caller. A workspace_admin
//      who owns content in another workspace could push it into a playlist
//      in this workspace. Now: content must be in playlist's workspace (or
//      be a platform-template, workspace_id IS NULL).
//   2. Widget gate: today checks ONLY existence - any user could attach any
//      widget UUID to a playlist they could reach. Now: widget must be in
//      playlist's workspace (or be a platform-template).
router.post('/:id/items', requirePlaylistWrite('playlists.edit'), async (req, res) => {
  try {
    const { content_id, widget_id, sort_order, zone_id } = req.body;
    let { duration_sec } = req.body;

    if (!content_id && !widget_id) return res.status(400).json({ error: 'content_id or widget_id required' });
    // Exactly one of content_id/widget_id must end up set - a row with both would
    // resolve a real filename via COALESCE(c.filename, w.name) (content wins) while
    // ALSO carrying a widget_id, and the Android player treats any non-empty
    // widget_id as "this is a widget" (isWidget check) BEFORE it ever looks at
    // content_id - so it'd render the wrong widget URL and never touch the actual
    // video. Mirrors the same check already enforced on PUT .../items/:itemId.
    if (content_id && widget_id) return res.status(400).json({ error: 'provide only one of content_id / widget_id' });
    if (duration_sec !== undefined && duration_sec !== null && (typeof duration_sec !== 'number' || duration_sec < 1)) {
      return res.status(400).json({ error: 'duration_sec must be a positive integer' });
    }

    if (content_id) {
      const content = await db.prepare('SELECT id, workspace_id, duration_sec, mime_type, filepath FROM content WHERE id = ?').get(content_id);
      if (!content) return res.status(404).json({ error: 'Content not found' });
      if (content.workspace_id && content.workspace_id !== req.playlist.workspace_id) {
        return res.status(403).json({ error: 'Content is not in this playlist\'s workspace' });
      }
      if (duration_sec === undefined || duration_sec === null) {
        const contentDur = await probeAndUpdateDuration(content);
        if (contentDur) duration_sec = Math.ceil(contentDur);
      }
    }
    if (duration_sec === undefined || duration_sec === null) duration_sec = 10;
    if (widget_id) {
      const widget = await db.prepare('SELECT id, workspace_id FROM widgets WHERE id = ?').get(widget_id);
      if (!widget) return res.status(404).json({ error: 'Widget not found' });
      if (widget.workspace_id && widget.workspace_id !== req.playlist.workspace_id) {
        return res.status(403).json({ error: 'Widget is not in this playlist\'s workspace' });
      }
    }

    // #public-api: optional multi-zone placement. Validate the zone belongs to a
    // template or a layout in this playlist's workspace (the agency portal needs this).
    if (zone_id) {
      const zone = await db.prepare('SELECT lz.id FROM layout_zones lz JOIN layouts l ON l.id = lz.layout_id WHERE lz.id = ? AND (l.is_template = 1 OR l.workspace_id = ?)').get(zone_id, req.playlist.workspace_id);
      if (!zone) return res.status(400).json({ error: 'zone_id not found in this workspace' });
    }

    // Auto-increment sort_order if not specified
    let order = sort_order;
    if (order === undefined || order === null) {
      const max = await db.prepare('SELECT MAX(sort_order) as max_order FROM playlist_items WHERE playlist_id = ?')
        .get(req.params.id);
      order = (max.max_order || 0) + 1;
    }

    const result = await db.prepare(`
      INSERT INTO playlist_items (playlist_id, content_id, widget_id, zone_id, sort_order, duration_sec)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(req.params.id, content_id || null, widget_id || null, zone_id || null, order, duration_sec);

    // Mark as draft (items changed since last publish)
    await markDraft(req.params.id);

    const item = await editorItem(result.lastInsertRowid);

    res.status(201).json(item);
  } catch (err) {
    console.error('Failed to add playlist item:', loggable(err));
    res.status(500).json({ error: 'Failed to add item' });
  }
});

// Update item
router.put('/:id/items/:itemId', requirePlaylistWrite('playlists.edit'), asyncHandler(async (req, res) => {
  const item = await db.prepare('SELECT * FROM playlist_items WHERE id = ? AND playlist_id = ?')
    .get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'item not found' });

  const { sort_order, duration_sec, zone_id } = req.body;
  const updates = [];
  const values = [];

  if (sort_order !== undefined) { updates.push('sort_order = ?'); values.push(sort_order); }
  // #public-api: multi-zone placement (zone_id null clears it). Undefined = no change.
  if (zone_id !== undefined) {
    if (zone_id !== null) {
      const zone = await db.prepare('SELECT lz.id FROM layout_zones lz JOIN layouts l ON l.id = lz.layout_id WHERE lz.id = ? AND (l.is_template = 1 OR l.workspace_id = ?)').get(zone_id, req.playlist.workspace_id);
      if (!zone) return res.status(400).json({ error: 'zone_id not found in this workspace' });
    }
    updates.push('zone_id = ?'); values.push(zone_id || null);
  }
  if (duration_sec !== undefined) {
    if (typeof duration_sec !== 'number' || duration_sec < 1) {
      return res.status(400).json({ error: 'duration_sec must be a positive integer' });
    }
    updates.push('duration_sec = ?');
    values.push(duration_sec);
  }

  // #105 replace: swap the item's content/widget in place while preserving zone_id,
  // duration, sort_order and schedule rows. playlist_items is normalized (no
  // type-specific columns — mime_type/remote_url/filepath/widget_type are JOINed at
  // read time), so this is a clean FK swap across ANY content type (image<->video<->
  // youtube<->widget). Exactly one of content_id/widget_id ends up set; the other is
  // nulled. Only acts when the request explicitly carries content_id or widget_id, so
  // partial PUTs (duration/zone/sort) are unaffected.
  const replacingContent = Object.prototype.hasOwnProperty.call(req.body, 'content_id');
  const replacingWidget = Object.prototype.hasOwnProperty.call(req.body, 'widget_id');
  if (replacingContent || replacingWidget) {
    const newContentId = replacingContent ? req.body.content_id : null;
    const newWidgetId = replacingWidget ? req.body.widget_id : null;
    if (!newContentId && !newWidgetId) return res.status(400).json({ error: 'content_id or widget_id required to replace' });
    if (newContentId && newWidgetId) return res.status(400).json({ error: 'provide only one of content_id / widget_id' });
    if (newContentId) {
      const content = await db.prepare('SELECT id, workspace_id FROM content WHERE id = ?').get(newContentId);
      if (!content) return res.status(404).json({ error: 'Content not found' });
      if (content.workspace_id && content.workspace_id !== req.playlist.workspace_id) {
        return res.status(403).json({ error: 'Content is not in this playlist\'s workspace' });
      }
    } else {
      const widget = await db.prepare('SELECT id, workspace_id FROM widgets WHERE id = ?').get(newWidgetId);
      if (!widget) return res.status(404).json({ error: 'Widget not found' });
      if (widget.workspace_id && widget.workspace_id !== req.playlist.workspace_id) {
        return res.status(403).json({ error: 'Widget is not in this playlist\'s workspace' });
      }
    }
    updates.push('content_id = ?'); values.push(newContentId || null);
    updates.push('widget_id = ?'); values.push(newWidgetId || null);
  }

  if (updates.length > 0) {
    updates.push("updated_at = UNIX_TIMESTAMP()");
    values.push(req.params.itemId);
    await db.prepare(`UPDATE playlist_items SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    await markDraft(req.params.id);
  }

  const updated = await editorItem(req.params.itemId);
  res.json(updated);
}));

// Delete item
router.delete('/:id/items/:itemId', requirePlaylistWrite('playlists.edit'), asyncHandler(async (req, res) => {
  const item = await db.prepare('SELECT * FROM playlist_items WHERE id = ? AND playlist_id = ?')
    .get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'item not found' });

  await db.prepare('DELETE FROM playlist_items WHERE id = ?').run(req.params.itemId);
  await markDraft(req.params.id);
  res.json({ success: true });
}));

// #105 duplicate: append a copy of an item (same content/widget + zone + duration + mute)
// plus its schedule rows (new ids). One transaction so a half-copied item can't exist.
router.post('/:id/items/:itemId/duplicate', requirePlaylistWrite('playlists.edit'), asyncHandler(async (req, res) => {
  const item = await db.prepare('SELECT * FROM playlist_items WHERE id = ? AND playlist_id = ?')
    .get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'item not found' });

  const copy = db.transaction(async (tx) => {
    const max = await tx.prepare('SELECT MAX(sort_order) as m FROM playlist_items WHERE playlist_id = ?').get(req.params.id);
    const order = (max.m || 0) + 1;
    const result = await tx.prepare(`
      INSERT INTO playlist_items (playlist_id, content_id, widget_id, zone_id, sort_order, duration_sec, muted)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(req.params.id, item.content_id, item.widget_id, item.zone_id, order, item.duration_sec, item.muted);
    const newId = result.lastInsertRowid;
    const scheds = await tx.prepare('SELECT active_days, start_time, end_time, start_date, end_date, sort_order FROM playlist_item_schedules WHERE playlist_item_id = ?').all(req.params.itemId);
    const insSched = tx.prepare('INSERT INTO playlist_item_schedules (id, playlist_item_id, active_days, start_time, end_time, start_date, end_date, sort_order) VALUES (?,?,?,?,?,?,?,?)');
    for (const s of scheds) await insSched.run(uuidv4(), newId, s.active_days, s.start_time, s.end_time, s.start_date, s.end_date, s.sort_order);
    return newId;
  });
  const newId = await copy();
  await markDraft(req.params.id);

  const newItem = await editorItem(newId);
  res.status(201).json(newItem);
}));

// Reorder items
router.post('/:id/items/reorder', requirePlaylistWrite('playlists.edit'), asyncHandler(async (req, res) => {
  const { order } = req.body;
  if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be an array of item IDs' });

  const transaction = db.transaction(async (tx) => {
    const updateStmt = tx.prepare('UPDATE playlist_items SET sort_order = ? WHERE id = ? AND playlist_id = ?');
    for (let index = 0; index < order.length; index++) {
      await updateStmt.run(index, order[index], req.params.id);
    }
  });
  await transaction();

  await markDraft(req.params.id);

  const items = await editorItems(req.params.id);
  res.json(items);
}));

// Assign playlist to a device. Phase 2.2k: closes a pre-existing cross-tenant
// leak. Today checks device.user_id only; a caller with reach into a foreign
// workspace could assign their own playlist to a device in that workspace
// (or vice versa). Now: device must be in the playlist's workspace.
router.post('/:id/assign', requirePlaylistWrite('devices.assign'), asyncHandler(async (req, res) => {
  const { device_id } = req.body;
  if (!device_id) return res.status(400).json({ error: 'device_id required' });

  const device = await db.prepare('SELECT id, workspace_id FROM devices WHERE id = ?').get(device_id);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  if (device.workspace_id !== req.playlist.workspace_id) {
    return res.status(403).json({ error: 'Device is not in this playlist\'s workspace' });
  }

  // Under a running schedule this becomes the playlist to return to; the schedule
  // keeps playing until it ends (held_by_schedule lists what it kept).
  const { held } = await assignDevice(device_id, { playlist_id: req.params.id });

  // Push update to device
  try {
    const io = req.app.get('io');
    if (io) {
      const { buildPlaylistPayload } = require('../ws/deviceSocket');
      const commandQueue = require('../lib/command-queue');
      commandQueue.queueOrEmitPlaylistUpdate(io.of('/device'), device_id, buildPlaylistPayload);
    }
  } catch (e) { /* silent */ }

  res.json({ success: true, held_by_schedule: held });
}));

module.exports = router;
module.exports.publishPlaylist = publishPlaylist; // #73: shared with the agency auto-publish path

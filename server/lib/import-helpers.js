'use strict';

// Helpers for POST /api/status/import (routes/status.js).

const YOUTUBE_PICTURE = /^https:\/\/img\.youtube\.com\/vi\/[\w-]{11}\/\w+\.jpg$/;
const ORIENTATIONS = ['landscape', 'portrait', 'landscape-flipped', 'portrait-flipped'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Counts what an import could not take over: lost(what, reason, how many).
function importReport() {
  const entries = new Map();
  return {
    lost(what, reason, count = 1) {
      const key = `${what}|${reason}`;
      const entry = entries.get(key) || { what, reason, count: 0 };
      entry.count += count;
      entries.set(key, entry);
    },
    list: () => [...entries.values()],
  };
}

// The published version of a playlist, for the imported playlist. Only the order, durations,
// zones, mute and time blocks come from the file; everything about the content and the widgets
// is read from the rows that were just imported. Same fields as buildSnapshotItems
// (routes/playlists.js). Returns { items, complete }, or null when it can't be read.
async function importedSnapshot(tx, text, idMap, lost) {
  let published;
  try { published = typeof text === 'string' ? JSON.parse(text) : text; } catch { published = null; }
  if (!Array.isArray(published)) {
    lost('published versions of playlists', 'they can\'t be read');
    return null;
  }
  const items = [];
  let complete = true;
  for (const p of published) {
    const contentId = (p.content_id && idMap.content[p.content_id]) || null;
    const widgetId = (p.widget_id && idMap.widgets[p.widget_id]) || null;
    if (!contentId && !widgetId) {
      lost('published playlist items', 'their content or widget is not in the file');
      complete = false;
      continue;
    }
    const c = contentId && await tx.prepare('SELECT filename, mime_type, filepath, file_size, duration_sec, remote_url FROM content WHERE id = ?').get(contentId);
    const w = widgetId && await tx.prepare('SELECT name, widget_type, config FROM widgets WHERE id = ?').get(widgetId);
    const zoneId = p.zone_id ? idMap.zones[p.zone_id] || null : null;
    if (p.zone_id && !zoneId) {
      lost('zones of published playlist items', 'they are not in the file');
      complete = false;
    }
    const item = {
      content_id: contentId,
      widget_id: widgetId,
      zone_id: zoneId,
      sort_order: Number(p.sort_order) || 0,
      duration_sec: Number(p.duration_sec) || 10,
      muted: p.muted ? 1 : 0,
      filename: c ? c.filename : w.name,
      mime_type: c ? c.mime_type : null,
      filepath: c ? c.filepath : null,
      file_size: c ? c.file_size : null,
      content_duration: c ? c.duration_sec : null,
      remote_url: c ? c.remote_url : null,
      widget_name: w ? w.name : null,
      widget_type: w ? w.widget_type : null,
      widget_config: w ? w.config : null,
    };
    if (Array.isArray(p.schedules) && p.schedules.length) item.schedules = p.schedules;
    items.push(item);
  }
  return { items, complete };
}

module.exports = { importReport, importedSnapshot, YOUTUBE_PICTURE, ORIENTATIONS, DATE };

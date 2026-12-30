'use strict';

// Media and screenshot files of deleted records.
//
// collect*() runs inside the transaction that deletes the rows and returns the file names;
// removeFiles() runs after that transaction has committed, so a failed delete never loses a
// file. A file that another record still uses stays. Photos of field visits are not handled
// here.

const fs = require('fs');
const path = require('path');
const config = require('../config');

const CHUNK = 50;
const local = (name) => name && !/^[a-z][a-z0-9+.-]*:\/\//i.test(name);
const chunks = (list) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));
const marks = (list) => list.map(() => '?').join(',');

// Texts that can name a media file by its address (/uploads/content/<file>).
const TEXTS = [
  ['playlists', 'published_snapshot'], ['widgets', 'config'], ['kiosk_pages', 'config'],
  ['white_labels', 'logo_url'], ['white_labels', 'favicon_url'], ['white_labels', 'custom_css'],
];

const contentNames = (rows) => [...new Set(rows.flatMap((r) => [r.filepath, r.thumbnail_path]).filter(local))];

// The files of every content item and display in these workspaces. The rows are locked, so no
// file can be added between this and the delete.
async function collectWorkspaceFiles(tx, workspaceIds, deviceIds) {
  const content = await tx.prepare(`SELECT filepath, thumbnail_path FROM content WHERE workspace_id IN (${marks(workspaceIds)}) FOR UPDATE`).all(...workspaceIds);
  return { content: contentNames(content), ...(await collectDeviceFiles(tx, deviceIds)) };
}

async function collectDeviceFiles(tx, deviceIds) {
  if (!deviceIds.length) return { screenshots: [], deviceIds };
  const rows = await tx.prepare(`SELECT filepath FROM screenshots WHERE device_id IN (${marks(deviceIds)}) FOR UPDATE`).all(...deviceIds);
  return { screenshots: [...new Set(rows.map((r) => r.filepath).filter(local))], deviceIds };
}

// The names that a row still uses.
async function stillUsed(db, names, queries) {
  const used = new Set();
  for (const part of chunks(names)) for (const q of queries) await q(db, part, used);
  return used;
}
const byColumn = (table, column) => async (db, part, used) => {
  for (const r of await db.prepare(`SELECT ${column} AS name FROM ${table} WHERE ${column} IN (${marks(part)})`).all(...part)) used.add(r.name);
};
const byText = (table, column) => async (db, part, used) => {
  const rows = await db.prepare(`SELECT ${column} AS text FROM ${table} WHERE ${part.map(() => `INSTR(${column}, ?) > 0`).join(' OR ')}`).all(...part);
  for (const r of rows) for (const name of part) if (r.text.includes(name)) used.add(name);
};
const CONTENT_USES = [byColumn('content', 'filepath'), byColumn('content', 'thumbnail_path'), ...TEXTS.map(([t, c]) => byText(t, c))];
const SCREENSHOT_USES = [byColumn('screenshots', 'filepath')];

async function unlinkUnused(db, dir, names, uses) {
  const used = await stillUsed(db, names, uses);
  for (const name of names) {
    if (used.has(name)) continue;
    try {
      await fs.promises.unlink(path.join(dir, path.basename(name)));
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn(`Could not remove ${path.basename(name)}: ${e.code || e.message}`);
    }
  }
}

const removeContentFiles = (db, names) => unlinkUnused(db, config.contentDir, names.filter(local), CONTENT_USES);
const removeScreenshotFiles = (db, names) => unlinkUnused(db, config.screenshotsDir, names.filter(local), SCREENSHOT_USES);

// Never throws: the records are gone, a file that can't be removed is only left over.
async function removeFiles(db, { content = [], screenshots = [], deviceIds = [] }) {
  try {
    await removeContentFiles(db, content);
    // Screenshot files are named <display>_...: also take those that no row names any more.
    const ids = new Set(deviceIds);
    const onDisk = ids.size ? await fs.promises.readdir(config.screenshotsDir).catch(() => []) : [];
    const own = onDisk.filter((f) => f.includes('_') && ids.has(f.slice(0, f.lastIndexOf('_'))));
    await removeScreenshotFiles(db, [...new Set([...screenshots, ...own])]);
  } catch (e) {
    console.warn('Could not remove the files of deleted records:', e.message);
  }
}

module.exports = { collectWorkspaceFiles, collectDeviceFiles, removeFiles, removeContentFiles, removeScreenshotFiles, contentNames };

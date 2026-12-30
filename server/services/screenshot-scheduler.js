const path = require('path');
const fs = require('fs');
const { db } = require('../db/database');
const config = require('../config');
const heartbeat = require('./heartbeat');
const { removeScreenshotFiles } = require('../lib/stored-files');

// Ref 36: periodic live screen preview.
//
// On-demand previews (dashboard:request-screenshot) only stream the image to the
// dashboard - no disk write, no DB row. This sweep adds an automatic cadence: every
// screenshotPreviewIntervalMs it asks every currently-connected device for a
// screenshot and PERSISTS the reply (file + screenshots row), so the dashboard has a
// recent-ish thumbnail even for devices nobody is actively watching.
//
// Follows scheduler.js's setInterval pattern (async tick, .catch so a rejection can't
// become a fatal unhandled rejection).

let io = null;

// device_id -> requestedAtMs. An entry is added when the sweep asks a device for a
// screenshot and consumed (cleared) when that device's next device:screenshot arrives -
// that's the signal deviceSocket.js uses to decide "persist this one". On-demand
// requests never populate this map, so their screenshots stay relay-only (unchanged).
const pendingCaptures = new Map();

function startScreenshotScheduler(socketIo) {
  io = socketIo;
  const interval = config.screenshotPreviewIntervalMs;
  if (!interval || interval < 1000) {
    console.log('Screenshot preview scheduler disabled (SCREENSHOT_PREVIEW_INTERVAL_MS not set)');
    return;
  }
  setInterval(() => {
    sweep().catch((e) => console.error('[screenshot-scheduler] tick failed:', e.message));
  }, interval);
  console.log(`Screenshot preview scheduler started (every ${Math.round(interval / 1000)}s)`);
}

async function sweep() {
  const deviceNs = io && io.of('/device');
  if (!deviceNs) return;

  // Drop stale pending entries so a late reply - or an on-demand shot that lands after
  // we gave up waiting - is never mistaken for this cycle's capture and persisted.
  const ttl = Math.max(config.screenshotPreviewIntervalMs, 60000);
  const cutoff = Date.now() - ttl;
  for (const [id, ts] of pendingCaptures) {
    if (ts < cutoff) pendingCaptures.delete(id);
  }

  // heartbeat's in-memory presence map is the authoritative "connected right now" set
  // (heartbeat.js itself trusts it over devices.status). Only poll devices we actually
  // hold a live socket for.
  for (const [deviceId, conn] of heartbeat.getAllConnections()) {
    if (!deviceNs.sockets.has(conn.socketId)) continue;
    pendingCaptures.set(deviceId, Date.now());
    deviceNs.to(deviceId).emit('device:screenshot-request', {});
  }
}

// Called by deviceSocket.js for every incoming device:screenshot. When this device has
// a pending periodic request, writes the file + a screenshots row and returns true;
// otherwise does nothing and returns false, so on-demand previews stay relay-only.
async function persistScreenshotIfPending(deviceId, imageB64) {
  if (!pendingCaptures.has(deviceId)) return false;
  pendingCaptures.delete(deviceId);
  try {
    await saveScreenshot(deviceId, imageB64);
    return true;
  } catch (e) {
    console.error(`[screenshot-scheduler] failed to persist screenshot for ${deviceId}: ${e.message}`);
    return false;
  }
}

// Adds one screenshot: its own file and its own row. Older ones keep theirs until the
// retention below removes them.
async function saveScreenshot(deviceId, imageB64) {
  const filename = `${deviceId}_${Date.now()}.jpg`;
  await fs.promises.writeFile(path.join(config.screenshotsDir, filename), Buffer.from(imageB64, 'base64'));
  try {
    await db.prepare('INSERT INTO screenshots (device_id, filepath) VALUES (?, ?)').run(deviceId, filename);
  } catch (e) {
    await removeScreenshotFiles(db, [filename]); // the display was deleted in the meantime
    throw e;
  }
  await pruneOldPreviews(deviceId);
}

// Keep only the newest screenshotPreviewRetention rows per device, and delete the
// files of the ones we drop once no row uses them.
async function pruneOldPreviews(deviceId) {
  const keep = config.screenshotPreviewRetention;
  if (!keep || keep < 1) return;
  const rows = await db
    .prepare('SELECT id, filepath FROM screenshots WHERE device_id = ? ORDER BY captured_at DESC, id DESC')
    .all(deviceId);
  const stale = rows.slice(keep);
  if (!stale.length) return;
  await db.prepare(`DELETE FROM screenshots WHERE id IN (${stale.map(() => '?').join(',')})`).run(...stale.map((r) => r.id));
  await removeScreenshotFiles(db, [...new Set(stale.map((r) => r.filepath))]);
}

module.exports = {
  startScreenshotScheduler,
  persistScreenshotIfPending,
  saveScreenshot,
  // exposed for tests
  _pendingCaptures: pendingCaptures,
  _sweep: sweep,
  _setIo: (x) => { io = x; },
};

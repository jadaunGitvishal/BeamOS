const { can } = require('../lib/workspace-permissions'); // Ref 7: granular permissions
const { loggable } = require('../lib/pii-fields');
const { requirePermission, canAdminWorkspace } = require('../lib/permissions');
const express = require("express");
const router = express.Router();
const { db } = require("../db/database");
const os = require("os");
const path = require("path");
const fs = require("fs");
const config = require("../config");
const VERSION = require("../version");
const { requireAuth, requirePlatformAdmin } = require("../middleware/auth");
const { resolveTenancy } = require("../lib/tenancy");
const loopLag = require("../services/loop-lag");
// #146 P3.8: soak observability — internal limiter/maintenance states.
const flapLimiter = require("../lib/flap-limiter");
const otaBreaker = require("../lib/ota-breaker");
const otaDownloadGuard = require("../lib/ota-download-guard");
const logCoalescer = require("../lib/log-coalescer");
const { getMaintenanceStats } = require("../db/database");
const heartbeat = require("../services/heartbeat");
const appSettings = require("../lib/app-settings");
const { asyncHandler } = require("../lib/async-handler");
const { pick, open } = require("../lib/pii-read");
const { applyWhiteLabel } = require("../lib/white-label");
const { importedUseZoneFit, FIT_MODES } = require("../lib/fit-mode");
const { importReport, importedSnapshot, YOUTUBE_PICTURE, ORIENTATIONS, DATE } = require("../lib/import-helpers");
const { AuditUnavailableError } = require("../services/activity");

// Public status page
router.get("/", (req, res) => {
  const uptime = process.uptime();
  const version = VERSION;

  const body = {
    status: "ok",
    version,
    uptime_human: formatUptime(uptime),
    timestamp: new Date().toISOString(),
    // #142: current event-loop lag snapshot, so site lag is diagnosable from the
    // health endpoint independent of any throttling. Cheap (in-memory read).
    loop_lag: loopLag.getLag(),
    // #146: ALWAYS-ON live-fleet gauge — devices with a live WS socket THIS INSTANT
    // (from the heartbeat connection map), NOT devices.status='online' (which lags by
    // the offline-timeout). The single most-glanced operational number; never gated.
    devices_connected: heartbeat.getConnectedCount(),
  };

  // #146: the debug block is admin-toggleable (app_settings.status_debug_enabled),
  // defaulting to the STATUS_DEBUG_ENABLED env behavior. Cheap cached boolean. When off,
  // the `debug` key is omitted entirely. Aggregate counts only (no ids/secrets).
  if (appSettings.getBool("status_debug_enabled", config.statusDebugEnabled)) {
    body.debug = {
      flap: flapLimiter.stats(), // buckets, quarantined, refused{Total,LastWindow}, quarantineStarts{Total,LastWindow}
      ota_breaker: otaBreaker.stats(), // rateBackoff{Total,LastWindow}
      ota_download: otaDownloadGuard.stats(), // inFlight, served/shed ThisWindow + Total
      maintenance: getMaintenanceStats(), // deleted, ms, at, running, sweepsTotal
      log_coalescer_buffer: logCoalescer._size(),
    };
  }

  res.json(body);
});

function formatUptime(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// Full database backup (superadmin only). Was res.download(config.dbPath, ...) - a
// straight file copy of the SQLite file. MySQL has no equivalent single file; this
// shells out to mysqldump and streams the .sql dump instead (same tool/approach as
// db/database.js's pre-migration snapshotDatabase()).
router.get("/backup", requireAuth, requirePlatformAdmin, asyncHandler(async (req, res) => {
  const { spawn } = require("child_process");
  // Ref 2: same verified TLS as the app's pool ([] when MYSQL_SSL=off).
  let tlsArgs;
  try {
    tlsArgs = await require("../lib/mysql-tls").resolveMysqldumpTlsArgs(config);
  } catch (e) {
    console.error("[backup] mysqldump TLS setup failed:", e.message);
    return res.status(500).json({ error: "Backup failed" });
  }
  const dateStr = new Date().toISOString().split("T")[0];
  res.setHeader("Content-Type", "application/sql");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename=beamos-backup-${dateStr}.sql`,
  );
  const dump = spawn(
    "mysqldump",
    [
      `--host=${config.mysqlHost}`,
      `--port=${config.mysqlPort}`,
      `--user=${config.mysqlUser}`,
      ...tlsArgs,
      "--single-transaction",
      "--routines",
      "--triggers",
      config.mysqlDatabase,
    ],
    { env: { ...process.env, MYSQL_PWD: config.mysqlPassword } },
  );
  dump.stdout.pipe(res);
  let stderr = "";
  dump.stderr.on("data", (d) => { stderr += d; });
  dump.on("error", (e) => {
    console.error("[backup] mysqldump spawn failed:", e.message);
    if (!res.headersSent) res.status(500).json({ error: "Backup failed" });
  });
  dump.on("close", (code) => {
    if (code !== 0) console.error(`[backup] mysqldump exited ${code}: ${stderr}`);
  });
}));

// Files with this revision or later hold everything the import below can restore. Older
// files use the same format name; the import says what they don't hold.
const EXPORT_REVISION = 3;

// The folders of these content rows, with the folders they are in.
async function exportFolders(content) {
  const found = new Map();
  let wanted = [...new Set(content.map((c) => c.folder_id).filter(Boolean))];
  while (wanted.length) {
    const rows = await db
      .prepare(`SELECT id, parent_id, name, created_at FROM content_folders WHERE id IN (${wanted.map(() => "?").join(",")})`)
      .all(...wanted);
    for (const f of rows) found.set(f.id, f);
    wanted = [...new Set(rows.map((f) => f.parent_id).filter((id) => id && !found.has(id)))];
  }
  return [...found.values()];
}

// User data export (own data only)
router.get("/export", requireAuth, resolveTenancy, requirePermission("data.export"), asyncHandler(async (req, res) => {
  const userId = req.user.id;
  // resolveTenancy already re-validates any candidate workspace against live
  // membership/accessContext (and applies the same first-accessible-workspace
  // fallback the old manual lookup here used to do) - no need to re-derive it.
  const workspaceId = req.workspaceId;

  const user = open(await db
    .prepare(
      `SELECT id, ${pick("users", "", ["email", "name"])}, role, auth_provider, plan_id, created_at FROM users WHERE id = ?`,
    )
    .get(userId));
  if (!user) return res.status(404).json({ error: "User not found" });

  const devices = await db
    .prepare(
      `SELECT id, name, status, ip_address, android_version, app_version, screen_width, screen_height, created_at,
              playlist_id, layout_id, orientation, fit_mode, render_mode, timezone, notes, default_content_id,
              installed_at, warranty_expiry_date, sort_order
         FROM devices WHERE user_id = ?`,
    )
    .all(userId);

  const content = (await db
    .prepare(
      "SELECT id, filename, mime_type, file_size, duration_sec, remote_url, width, height, folder, folder_id, thumbnail_path, created_at FROM content WHERE user_id = ?",
    )
    .all(userId)).map(({ thumbnail_path, ...c }) => ({
    ...c,
    // A picture on another server (YouTube). Pictures on this one are files in the ZIP.
    thumbnail_url: /^https:\/\//.test(thumbnail_path || "") ? thumbnail_path : null,
  }));
  const folders = await exportFolders(content);
  const widgets = await db
    .prepare(
      "SELECT id, widget_type, name, config, created_at FROM widgets WHERE user_id = ?",
    )
    .all(userId);
  const layouts = await db
    .prepare(
      "SELECT id, name, width, height, is_template, template_category, use_zone_fit, created_at FROM layouts WHERE user_id = ? AND is_template = 0",
    )
    .all(userId);
  const layoutIds = layouts.map((l) => l.id);
  const layoutPlaceholders = layoutIds.map(() => "?").join(",") || "'__none__'";
  const layoutZones = layoutIds.length
    ? await db
        .prepare(
          `SELECT * FROM layout_zones WHERE layout_id IN (${layoutPlaceholders})`,
        )
        .all(...layoutIds)
    : [];

  const playlists = await db
    .prepare(
      "SELECT id, name, description, is_auto_generated, status, published_snapshot, created_at, updated_at FROM playlists WHERE user_id = ?",
    )
    .all(userId);
  const playlistIds = playlists.map((p) => p.id);
  const playlistPlaceholders =
    playlistIds.map(() => "?").join(",") || "'__none__'";
  const playlistItems = playlistIds.length
    ? await db
        .prepare(
          `SELECT id, playlist_id, content_id, widget_id, zone_id, sort_order, duration_sec, muted FROM playlist_items WHERE playlist_id IN (${playlistPlaceholders})`,
        )
        .all(...playlistIds)
    : [];
  const playlistItemSchedules = playlistIds.length
    ? await db
        .prepare(
          `SELECT s.playlist_item_id, s.active_days, s.start_time, s.end_time, s.start_date, s.end_date, s.sort_order
             FROM playlist_item_schedules s JOIN playlist_items i ON i.id = s.playlist_item_id
            WHERE i.playlist_id IN (${playlistPlaceholders}) ORDER BY s.playlist_item_id, s.sort_order`,
        )
        .all(...playlistIds)
    : [];

  const schedules = await db
    .prepare(
      "SELECT id, device_id, group_id, zone_id, content_id, widget_id, layout_id, playlist_id, title, start_time, end_time, timezone, recurrence, recurrence_end, priority, enabled, color, created_at FROM schedules WHERE user_id = ?",
    )
    .all(userId);
  const videoWalls = await db
    .prepare("SELECT * FROM video_walls WHERE user_id = ?")
    .all(userId);
  const wallIds = videoWalls.map((w) => w.id);
  const wallPlaceholders = wallIds.map(() => "?").join(",") || "'__none__'";
  const wallDevices = wallIds.length
    ? await db
        .prepare(
          `SELECT * FROM video_wall_devices WHERE wall_id IN (${wallPlaceholders})`,
        )
        .all(...wallIds)
    : [];

  const kioskPages = await db
    .prepare(
      "SELECT id, name, config, created_at FROM kiosk_pages WHERE user_id = ?",
    )
    .all(userId);
  const deviceGroups = await db
    .prepare(
      "SELECT id, name, color, playlist_id, created_at FROM device_groups WHERE user_id = ?",
    )
    .all(userId);
  const groupIds = deviceGroups.map((g) => g.id);
  const groupPlaceholders = groupIds.map(() => "?").join(",") || "'__none__'";
  const groupMembers = groupIds.length
    ? await db
        .prepare(
          `SELECT * FROM device_group_members WHERE group_id IN (${groupPlaceholders})`,
        )
        .all(...groupIds)
    : [];
  const alertConfigs = await db
    .prepare(
      "SELECT id, alert_type, enabled, config, created_at FROM alert_configs WHERE user_id = ?",
    )
    .all(userId);
  const whiteLabel = workspaceId
    ? await db
        .prepare("SELECT * FROM white_labels WHERE workspace_id = ?")
        .get(workspaceId)
    : null;

  const exportData = {
    format: "screentinker-export-v2",
    revision: EXPORT_REVISION,
    exported_at: new Date().toISOString(),
    user,
    devices,
    content_folders: folders,
    content,
    widgets: widgets.map((w) => ({
      ...w,
      config: JSON.parse(w.config || "{}"),
    })),
    layouts,
    layout_zones: layoutZones,
    playlists,
    playlist_items: playlistItems,
    playlist_item_schedules: playlistItemSchedules,
    schedules,
    video_walls: videoWalls,
    video_wall_devices: wallDevices,
    kiosk_pages: kioskPages.map((k) => ({
      ...k,
      config: JSON.parse(k.config || "{}"),
    })),
    device_groups: deviceGroups,
    device_group_members: groupMembers,
    alert_configs: alertConfigs.map((a) => ({
      ...a,
      config: JSON.parse(a.config || "{}"),
    })),
    white_label: whiteLabel || null,
  };

  // If include_files requested, bundle as ZIP with content files
  if (req.query.include_files === "true") {
    const archiver = require("archiver");
    const dateStr = new Date().toISOString().split("T")[0];
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=screentinker-export-${dateStr}.zip`,
    );

    const archive = archiver("zip", { zlib: { level: 5 } });
    archive.pipe(res);

    // Collect file info and add files to archive
    const filesToInclude = [];
    for (const c of exportData.content) {
      if (c.remote_url || !c.filename) continue;
      const row = await db
        .prepare("SELECT filepath, thumbnail_path FROM content WHERE id = ?")
        .get(c.id);
      if (row?.filepath) {
        const filePath = path.join(
          config.contentDir,
          path.basename(row.filepath),
        );
        if (fs.existsSync(filePath)) {
          c.original_filepath = path.basename(row.filepath);
          archive.file(filePath, {
            name: `files/${c.id}/${c.original_filepath}`,
          });
        }
      }
      if (row?.thumbnail_path) {
        const thumbPath = path.join(
          config.contentDir,
          path.basename(row.thumbnail_path),
        );
        if (fs.existsSync(thumbPath)) {
          c.original_thumbnail = path.basename(row.thumbnail_path);
          archive.file(thumbPath, {
            name: `files/${c.id}/${c.original_thumbnail}`,
          });
        }
      }
    }

    // Add JSON manifest (after filepath fields are populated)
    archive.append(JSON.stringify(exportData, null, 2), {
      name: "export.json",
    });
    archive.finalize();
    return;
  }

  res.setHeader("Content-Type", "application/json");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename=screentinker-export-${new Date().toISOString().split("T")[0]}.json`,
  );
  res.json(exportData);
}));

// User data import (JSON or ZIP with files)
const multer = require("multer");
const importUpload = multer({
  dest: path.join(os.tmpdir(), "screentinker-import"),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
}); // 2GB max

// The import writes devices/content/widgets/playlists/... into the resolved
// workspace, so a read-only caller (workspace_viewer, or a synthetic viewer such as
// an org-wide field_technician) is refused with the same check every other write
// route uses. Runs as middleware BEFORE multer, so a refused upload is never
// stored in the import temp dir.
function denyReadOnlyImport(req, res, next) {
  if (req.workspaceId && !can(req, 'data.import')) {
    return res.status(403).json({ error: "Read-only access" });
  }
  next();
}

router.post("/import", requireAuth, resolveTenancy, denyReadOnlyImport, importUpload.single("file"), async (req, res) => {
  const userId = req.user.id;
  // resolveTenancy already re-validates any candidate workspace against live
  // membership/accessContext (and applies the same first-accessible-workspace
  // fallback the old manual lookup here used to do) - no need to re-derive it.
  const workspaceId = req.workspaceId;

  const user = await db
    .prepare("SELECT id, role FROM users WHERE id = ?")
    .get(userId);
  if (!user) return res.status(404).json({ error: "User not found" });

  if (!workspaceId)
    return res
      .status(403)
      .json({
        error: "No workspace context for import. Switch to a workspace first.",
      });

  let data;
  let extractedFiles = {}; // Map of old content ID -> { filepath, thumbnail }

  if (req.file) {
    // ZIP upload — extract export.json and files/
    try {
      const unzipper = require("unzipper");
      const extractDir = path.join(
        os.tmpdir(),
        `screentinker-import-${Date.now()}`,
      );
      fs.mkdirSync(extractDir, { recursive: true });

      await new Promise((resolve, reject) => {
        fs.createReadStream(req.file.path)
          .pipe(unzipper.Extract({ path: extractDir }))
          .on("close", resolve)
          .on("error", reject);
      });

      // Read the JSON manifest
      const jsonPath = path.join(extractDir, "export.json");
      if (!fs.existsSync(jsonPath)) {
        fs.unlinkSync(req.file.path);
        return res
          .status(400)
          .json({ error: "ZIP does not contain export.json" });
      }
      data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));

      // Map extracted files by content ID, with path traversal validation
      const filesDir = path.join(extractDir, "files");
      const resolvedExtractDir = path.resolve(extractDir);
      if (fs.existsSync(filesDir)) {
        for (const contentDir of fs.readdirSync(filesDir)) {
          const contentPath = path.resolve(filesDir, contentDir);
          // Validate path is within extractDir to prevent directory traversal
          if (!contentPath.startsWith(resolvedExtractDir)) continue;
          if (!fs.statSync(contentPath).isDirectory()) continue;
          const files = fs.readdirSync(contentPath);
          extractedFiles[contentDir] = files
            .map((f) => {
              const filePath = path.resolve(contentPath, f);
              // Validate each file path is within extractDir
              if (!filePath.startsWith(resolvedExtractDir)) return null;
              return { name: f, path: filePath };
            })
            .filter(Boolean);
        }
      }

      // Cleanup uploaded zip
      fs.unlinkSync(req.file.path);
    } catch (err) {
      if (req.file?.path)
        try {
          fs.unlinkSync(req.file.path);
        } catch {}
      return res
        .status(400)
        .json({ error: "Failed to extract ZIP: " + err.message });
    }
  } else {
    data = req.body;
  }
  if (!data || !data.format || !data.format.startsWith("screentinker-export")) {
    return res
      .status(400)
      .json({ error: "Invalid export file. Must be a BeamOS export JSON." });
  }

  const isV2 = data.format === "screentinker-export-v2";
  const report = importReport();
  const lost = report.lost;
  if (isV2 && !(data.revision >= EXPORT_REVISION)) {
    const older = "the file is from an older version that did not save this";
    if (data.devices?.length) lost("display settings (layout, orientation, fit, notes, default content, dates)", older, data.devices.length);
    if (data.playlists?.length) lost("published versions of playlists (publish them again)", older, data.playlists.length);
    if (data.playlist_items?.length) lost("zone, mute and time blocks of playlist items", older, data.playlist_items.length);
    if (data.device_groups?.length) lost("playlists of groups", older, data.device_groups.length);
  }
  const uuid = require("uuid");
  const stats = {
    devices: 0,
    content: 0,
    widgets: 0,
    layouts: 0,
    playlists: 0,
    schedules: 0,
    video_walls: 0,
    kiosk_pages: 0,
    device_groups: 0,
  };

  // Map old IDs to new IDs
  const idMap = {
    devices: {},
    folders: {},
    content: {},
    widgets: {},
    layouts: {},
    zones: {},
    playlists: {},
    items: {},
    groups: {},
    walls: {},
    kiosk: {},
  };

  // The new ID of something the file points at; what isn't in the file is reported.
  const mapped = (map, id, what) => {
    if (!id) return null;
    if (map[id]) return map[id];
    lost(what, "it points at something that is not in the file");
    return null;
  };
  const allowed = (value, list, otherwise, what) => {
    if (value == null || value === "") return otherwise;
    if (list.includes(value)) return value;
    lost(what, "the value is not known");
    return otherwise;
  };
  const dateOrNull = (value, what) => {
    if (!value) return null;
    if (DATE.test(value)) return value;
    lost(what, "it is not a date");
    return null;
  };
  // Widgets and kiosk pages name content by its address.
  const remapMedia = (text, what) => text.replace(/\/api\/content\/([\w-]+)\/(file|thumbnail)/g, (m, id, kind) => {
    const to = mapped(idMap.content, id, what);
    return to ? `/api/content/${to}/${kind}` : m;
  });

  // The render mode needs the same permissions as PUT /api/devices/:id/render-mode.
  const workspace = await db.prepare("SELECT * FROM workspaces WHERE id = ?").get(workspaceId);
  const maySetRenderMode = can(req, "devices.control") && (await canAdminWorkspace(db, req.user, workspace, "devices.render_mode"));
  const renderMode = (value) => {
    const mode = allowed(value, ["legacy", "auto"], "legacy", "render mode of a display");
    if (mode === "legacy" || maySetRenderMode) return mode;
    lost("render mode of a display", "you may not change this");
    return "legacy";
  };

  const copiedFiles = [];
  let whiteLabel = null;
  const importDb = db.transaction(async (tx) => {
    // The shared layout templates are the same on every server and are not in the file.
    for (const l of await tx.prepare("SELECT id FROM layouts WHERE is_template = 1 AND workspace_id IS NULL").all()) idMap.layouts[l.id] = l.id;
    for (const z of await tx.prepare("SELECT z.id FROM layout_zones z JOIN layouts l ON l.id = z.layout_id WHERE l.is_template = 1 AND l.workspace_id IS NULL").all()) idMap.zones[z.id] = z.id;

    // Import devices (as offline, unlinked - they'll need re-pairing). What they point at
    // (layout, playlist, default content, wall) is set below, once it exists.
    for (const d of data.devices || []) {
      const newId = uuid.v4();
      idMap.devices[d.id] = newId;
      const pairingCode = String(Math.floor(100000 + Math.random() * 900000));
      await tx.prepare(
        `INSERT INTO devices (id, user_id, workspace_id, name, pairing_code, status, screen_width, screen_height, created_at,
                              orientation, fit_mode, render_mode, timezone, notes, installed_at, warranty_expiry_date, sort_order)
         VALUES (?, ?, ?, ?, ?, 'provisioning', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        d.name,
        pairingCode,
        d.screen_width || null,
        d.screen_height || null,
        d.created_at || Math.floor(Date.now() / 1000),
        allowed(d.orientation, ORIENTATIONS, "landscape", "orientation of a display"),
        allowed(d.fit_mode, FIT_MODES, "contain", "fit of a display"),
        renderMode(d.render_mode),
        d.timezone || "UTC",
        d.notes || null,
        dateOrNull(d.installed_at, "installation date of a display"),
        dateOrNull(d.warranty_expiry_date, "warranty date of a display"),
        d.sort_order || 0,
      );
      stats.devices++;
    }

    // Import folders, the outer ones first
    let folders = data.content_folders || [];
    while (folders.length) {
      const known = new Set(folders.map((f) => f.id));
      const ready = folders.filter((f) => !known.has(f.parent_id));
      if (!ready.length) { lost("folders", "they are inside each other", folders.length); break; }
      for (const f of ready) {
        const parentId = mapped(idMap.folders, f.parent_id, "place of a folder");
        const newId = uuid.v4();
        idMap.folders[f.id] = newId;
        await tx.prepare(
          "INSERT INTO content_folders (id, user_id, workspace_id, parent_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(newId, userId, workspaceId, parentId, f.name, f.created_at || Math.floor(Date.now() / 1000));
      }
      folders = folders.filter((f) => !ready.includes(f));
    }

    // Import content metadata + files from ZIP if available
    for (const c of data.content || []) {
      const newId = uuid.v4();
      idMap.content[c.id] = newId;

      let newFilepath = "";
      let newThumbnail = null;

      // Copy files from ZIP extract if available
      const files = extractedFiles[c.id];
      if (files && files.length > 0) {
        for (const f of files) {
          const ext = path.extname(f.name);
          // The picture gets its own name: a JPEG and its picture have the same ending.
          const isThumbnail = f.name === c.original_thumbnail;
          const destName = isThumbnail ? `thumb_${newId}${ext}` : `${newId}${ext}`;
          const destPath = path.join(config.contentDir, destName);
          try {
            fs.copyFileSync(f.path, destPath);
            copiedFiles.push(destPath);
            // Match original filepath vs thumbnail
            if (c.original_filepath && f.name === c.original_filepath) {
              newFilepath = destName;
            } else if (
              c.original_thumbnail &&
              f.name === c.original_thumbnail
            ) {
              newThumbnail = destName;
            } else if (!newFilepath) {
              // Fallback: first non-thumbnail file is the content
              newFilepath = destName;
            }
            stats.files_restored = (stats.files_restored || 0) + 1;
          } catch (err) {
            // File copy failed, content will need re-upload
          }
        }
      }

      if (!c.remote_url && !newFilepath) lost("media files", "they are not in the file: upload them again, or export with media files");
      if (!newThumbnail && c.thumbnail_url) {
        // Only the address this server makes itself for YouTube content.
        if (YOUTUBE_PICTURE.test(c.thumbnail_url)) newThumbnail = c.thumbnail_url;
        else lost("preview pictures", "their address is not accepted");
      }

      await tx.prepare(
        `INSERT INTO content (id, user_id, workspace_id, filename, filepath, mime_type, file_size, duration_sec, remote_url, thumbnail_path, width, height, created_at, folder, folder_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        c.filename,
        newFilepath,
        c.mime_type,
        c.file_size || 0,
        c.duration_sec || null,
        c.remote_url || null,
        newThumbnail,
        c.width || null,
        c.height || null,
        c.created_at || Math.floor(Date.now() / 1000),
        c.folder || null,
        mapped(idMap.folders, c.folder_id, "folder of a content item"),
      );
      stats.content++;
    }

    // Import widgets
    for (const w of data.widgets || []) {
      const newId = uuid.v4();
      idMap.widgets[w.id] = newId;
      const config =
        typeof w.config === "string"
          ? w.config
          : JSON.stringify(w.config || {});
      await tx.prepare(
        `INSERT INTO widgets (id, user_id, workspace_id, widget_type, name, config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        w.widget_type,
        w.name,
        remapMedia(config, "media in a widget"),
        w.created_at || Math.floor(Date.now() / 1000),
      );
      stats.widgets++;
    }

    // Import layouts and zones
    for (const l of data.layouts || []) {
      const newId = uuid.v4();
      idMap.layouts[l.id] = newId;
      await tx.prepare(
        `INSERT INTO layouts (id, user_id, workspace_id, name, width, height, is_template, use_zone_fit, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        l.name,
        l.width || 1920,
        l.height || 1080,
        importedUseZoneFit(l, data.layout_zones),
        l.created_at || Math.floor(Date.now() / 1000),
      );
      stats.layouts++;
    }
    for (const z of data.layout_zones || []) {
      const newLayoutId = idMap.layouts[z.layout_id];
      if (!newLayoutId) { lost("layout zones", "their layout is not in the file"); continue; }
      const newId = uuid.v4();
      idMap.zones[z.id] = newId;
      await tx.prepare(
        `INSERT INTO layout_zones (id, layout_id, name, x_percent, y_percent, width_percent, height_percent, z_index, zone_type, fit_mode, background_color, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        newLayoutId,
        z.name,
        z.x_percent,
        z.y_percent,
        z.width_percent,
        z.height_percent,
        z.z_index || 0,
        z.zone_type || "content",
        z.fit_mode || "cover",
        z.background_color || "#000000",
        z.sort_order || 0,
      );
    }

    // Import playlists (v2) or convert assignments to playlists (v1)
    if (isV2) {
      for (const p of data.playlists || []) {
        const newId = uuid.v4();
        idMap.playlists[p.id] = newId;
        await tx.prepare(
          "INSERT INTO playlists (id, user_id, workspace_id, name, description, is_auto_generated, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          newId,
          userId,
          workspaceId,
          p.name,
          p.description || "",
          p.is_auto_generated || 0,
          p.created_at || Math.floor(Date.now() / 1000),
          p.updated_at || Math.floor(Date.now() / 1000),
        );
        stats.playlists++;
      }
      for (const pi of data.playlist_items || []) {
        const playlistId = idMap.playlists[pi.playlist_id];
        const contentId = pi.content_id ? idMap.content[pi.content_id] : null;
        const widgetId = pi.widget_id ? idMap.widgets[pi.widget_id] : null;
        if (!playlistId || (!contentId && !widgetId)) {
          lost("playlist items", "their playlist, content or widget is not in the file");
          continue;
        }
        const added = await tx.prepare(
          "INSERT INTO playlist_items (playlist_id, content_id, widget_id, zone_id, sort_order, duration_sec, muted) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(
          playlistId,
          contentId || null,
          widgetId || null,
          mapped(idMap.zones, pi.zone_id, "zone of a playlist item"),
          pi.sort_order || 0,
          pi.duration_sec || 10,
          pi.muted ? 1 : 0,
        );
        idMap.items[pi.id] = added.lastInsertRowid;
      }
      for (const b of data.playlist_item_schedules || []) {
        const itemId = idMap.items[b.playlist_item_id];
        if (!itemId) { lost("time blocks of playlist items", "their item was not imported"); continue; }
        await tx.prepare(
          "INSERT INTO playlist_item_schedules (id, playlist_item_id, active_days, start_time, end_time, start_date, end_date, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(uuid.v4(), itemId, b.active_days, b.start_time, b.end_time, b.start_date || null, b.end_date || null, b.sort_order || 0);
      }
      // What displays play is the published version: made again from the imported content.
      for (const p of data.playlists || []) {
        if (!p.published_snapshot) continue;
        const snapshot = await importedSnapshot(tx, p.published_snapshot, idMap, lost);
        if (!snapshot) continue;
        await tx.prepare("UPDATE playlists SET published_snapshot = ?, status = ? WHERE id = ?")
          .run(JSON.stringify(snapshot.items), p.status === "published" && snapshot.complete ? "published" : "draft", idMap.playlists[p.id]);
      }
      // What the displays point at
      for (const d of data.devices || []) {
        await tx.prepare("UPDATE devices SET playlist_id = ?, layout_id = ?, default_content_id = ? WHERE id = ?").run(
          mapped(idMap.playlists, d.playlist_id, "playlist of a display"),
          mapped(idMap.layouts, d.layout_id, "layout of a display"),
          mapped(idMap.content, d.default_content_id, "default content of a display"),
          idMap.devices[d.id],
        );
      }
    } else {
      // v1: defer playlist creation to after the transaction so we can async-probe videos
      // Just stash the mapping for now; actual insertion happens below after importDb()
    }

    // Import device groups (before the schedules: a schedule can belong to a group)
    for (const g of data.device_groups || []) {
      const newId = uuid.v4();
      idMap.groups[g.id] = newId;
      await tx.prepare(
        `INSERT INTO device_groups (id, user_id, workspace_id, name, color, playlist_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        g.name,
        g.color || "#3B82F6",
        mapped(idMap.playlists, g.playlist_id, "playlist of a group"),
        g.created_at || Math.floor(Date.now() / 1000),
      );
      stats.device_groups++;
    }
    for (const gm of data.device_group_members || []) {
      const groupId = idMap.groups[gm.group_id];
      const devId = idMap.devices[gm.device_id];
      if (!groupId || !devId) { lost("displays of groups", "the display or the group is not in the file"); continue; }
      await tx.prepare(
        `INSERT IGNORE INTO device_group_members (group_id, device_id) VALUES (?, ?)`,
      ).run(groupId, devId);
    }

    // Import schedules
    for (const s of data.schedules || []) {
      const devId = s.device_id ? idMap.devices[s.device_id] || null : null;
      const grpId = s.group_id ? idMap.groups[s.group_id] || null : null;
      // Must have either a mapped device or group target
      if (!devId && !grpId) { lost("schedules", "their display or group is not in the file"); continue; }
      const target = {
        content: mapped(idMap.content, s.content_id, "content of a schedule"),
        widget: mapped(idMap.widgets, s.widget_id, "widget of a schedule"),
        layout: mapped(idMap.layouts, s.layout_id, "layout of a schedule"),
        playlist: mapped(idMap.playlists, s.playlist_id, "playlist of a schedule"),
      };
      const hadTarget = s.content_id || s.widget_id || s.layout_id || s.playlist_id;
      if (hadTarget && !Object.values(target).some(Boolean)) { lost("schedules", "what they play is not in the file"); continue; }
      const newId = uuid.v4();
      await tx.prepare(
        `INSERT INTO schedules (id, user_id, workspace_id, device_id, group_id, zone_id, content_id, widget_id, layout_id, playlist_id, title, start_time, end_time, timezone, recurrence, recurrence_end, priority, enabled, color, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        devId,
        grpId,
        mapped(idMap.zones, s.zone_id, "zone of a schedule"),
        target.content,
        target.widget,
        target.layout,
        target.playlist,
        s.title || "",
        s.start_time,
        s.end_time,
        s.timezone || "UTC",
        s.recurrence || null,
        s.recurrence_end || null,
        s.priority || 0,
        s.enabled !== undefined ? s.enabled : 1,
        s.color || "#3B82F6",
        s.created_at || Math.floor(Date.now() / 1000),
      );
      stats.schedules++;
    }

    // Import video walls
    for (const w of data.video_walls || []) {
      const newId = uuid.v4();
      idMap.walls[w.id] = newId;
      await tx.prepare(
        `INSERT INTO video_walls (id, user_id, workspace_id, name, grid_cols, grid_rows, bezel_h_mm, bezel_v_mm, screen_w_mm, screen_h_mm, sync_mode, content_id, created_at,
                                  playlist_id, leader_device_id, player_x, player_y, player_width, player_height)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        w.name,
        w.grid_cols,
        w.grid_rows,
        w.bezel_h_mm || 0,
        w.bezel_v_mm || 0,
        w.screen_w_mm || 400,
        w.screen_h_mm || 225,
        w.sync_mode || "leader",
        mapped(idMap.content, w.content_id, "content of a video wall"),
        w.created_at || Math.floor(Date.now() / 1000),
        mapped(idMap.playlists, w.playlist_id, "playlist of a video wall"),
        mapped(idMap.devices, w.leader_device_id, "main display of a video wall"),
        w.player_x ?? null,
        w.player_y ?? null,
        w.player_width ?? null,
        w.player_height ?? null,
      );
      stats.video_walls++;
    }
    for (const wd of data.video_wall_devices || []) {
      const wallId = idMap.walls[wd.wall_id];
      const devId = idMap.devices[wd.device_id];
      if (!wallId || !devId) { lost("displays of video walls", "the display or the wall is not in the file"); continue; }
      await tx.prepare(
        `INSERT INTO video_wall_devices (wall_id, device_id, grid_col, grid_row, rotation, canvas_x, canvas_y, canvas_width, canvas_height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(wallId, devId, wd.grid_col, wd.grid_row, wd.rotation || 0,
        wd.canvas_x ?? null, wd.canvas_y ?? null, wd.canvas_width ?? null, wd.canvas_height ?? null);
      await tx.prepare("UPDATE devices SET wall_id = ? WHERE id = ?").run(wallId, devId);
    }

    // Import kiosk pages
    for (const k of data.kiosk_pages || []) {
      const newId = uuid.v4();
      idMap.kiosk[k.id] = newId;
      const config =
        typeof k.config === "string"
          ? k.config
          : JSON.stringify(k.config || {});
      await tx.prepare(
        `INSERT INTO kiosk_pages (id, user_id, workspace_id, name, config, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        k.name,
        remapMedia(config, "media in a kiosk page"),
        k.created_at || Math.floor(Date.now() / 1000),
      );
      stats.kiosk_pages++;
    }

    // Import alert configs
    for (const a of data.alert_configs || []) {
      const newId = uuid.v4();
      const config =
        typeof a.config === "string"
          ? a.config
          : JSON.stringify(a.config || {});
      await tx.prepare(
        `INSERT INTO alert_configs (id, user_id, workspace_id, alert_type, enabled, config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        userId,
        workspaceId,
        a.alert_type,
        a.enabled !== undefined ? a.enabled : 1,
        config,
        a.created_at || Math.floor(Date.now() / 1000),
      );
    }

    // White label: the same rules as POST /api/white-label (lib/white-label.js).
    // Without workspace admin or workspace.settings the section is skipped; without platform admin
    // custom_domain / custom_css are skipped. Both are reported in the response.
    // Kept LAST in this transaction: it writes the audit row (auditInTx rule 1).
    if (data.white_label && workspaceId) {
      whiteLabel = await applyWhiteLabel(tx, req, data.white_label, { mode: "import" });
    }
  });

  let imported = false;
  try {
    await importDb();
    imported = true;

    // v1: convert assignments to per-device playlists AFTER transaction (content files now on disk)
    if (!isV2 && data.assignments?.length) {

      async function probeImportedContent(newContentId) {
        const c = await db
          .prepare(
            "SELECT id, mime_type, filepath, duration_sec FROM content WHERE id = ?",
          )
          .get(newContentId);
        if (!c || !c.mime_type?.startsWith("video/") || !c.filepath)
          return c?.duration_sec ? Math.ceil(c.duration_sec) : null;
        if (c.duration_sec) return Math.ceil(c.duration_sec);
        try {
          const fullPath = path.join(config.contentDir, c.filepath);
          // shared limit + timeout with uploads (lib/media-tools.js)
          const stdout = await require("../lib/media-tools").runTool("ffprobe", [
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            fullPath,
          ]);
          const info = JSON.parse(stdout);
          if (info.format?.duration) {
            const dur = parseFloat(info.format.duration);
            await db.prepare("UPDATE content SET duration_sec = ? WHERE id = ?").run(
              dur,
              c.id,
            );
            return Math.ceil(dur);
          }
        } catch (e) {
          /* probe failed, fall back to default */
        }
        return null;
      }

      const assignmentsByDevice = {};
      for (const a of data.assignments || []) {
        if (!assignmentsByDevice[a.device_id])
          assignmentsByDevice[a.device_id] = [];
        assignmentsByDevice[a.device_id].push(a);
      }

      for (const [oldDevId, assignments] of Object.entries(
        assignmentsByDevice,
      )) {
        const devId = idMap.devices[oldDevId];
        if (!devId) { lost("playlist items", "their display is not in the file", assignments.length); continue; }
        const devName =
          (data.devices || []).find((d) => d.id === oldDevId)?.name ||
          "Display";
        const playlistId = uuid.v4();

        const items = [];
        for (const a of assignments) {
          const contentId = a.content_id ? idMap.content[a.content_id] : null;
          const widgetId = a.widget_id ? idMap.widgets[a.widget_id] : null;
          if (!contentId && !widgetId) { lost("playlist items", "their content or widget is not in the file"); continue; }
          let duration = a.duration_sec || 10;
          if (contentId) {
            const probed = await probeImportedContent(contentId);
            if (probed) duration = probed;
          }
          items.push({
            contentId,
            widgetId,
            zoneId: mapped(idMap.zones, a.zone_id, "zone of a playlist item"),
            sort_order: a.sort_order || 0,
            duration,
            muted: a.muted ? 1 : 0,
          });
        }

        await db.prepare(
          "INSERT INTO playlists (id, user_id, workspace_id, name, description, is_auto_generated) VALUES (?, ?, ?, ?, ?, 1)",
        ).run(
          playlistId,
          userId,
          workspaceId,
          `${devName} (imported)`,
          "Converted from v1 assignments",
        );
        for (const item of items) {
          await db.prepare(
            "INSERT INTO playlist_items (playlist_id, content_id, widget_id, zone_id, sort_order, duration_sec, muted) VALUES (?, ?, ?, ?, ?, ?, ?)",
          ).run(
            playlistId,
            item.contentId || null,
            item.widgetId || null,
            item.zoneId,
            item.sort_order,
            item.duration,
            item.muted,
          );
        }
        await db.prepare("UPDATE devices SET playlist_id = ? WHERE id = ?").run(
          playlistId,
          devId,
        );
        stats.playlists++;
      }
    }

    // Collect pairing codes for imported devices
    const devicePairings = (await Promise.all(
      (data.devices || []).map(async (d) => {
        const newId = idMap.devices[d.id];
        const dev = await db
          .prepare("SELECT name, pairing_code FROM devices WHERE id = ?")
          .get(newId);
        return dev ? { name: dev.name, pairing_code: dev.pairing_code } : null;
      }),
    )).filter(Boolean);

    const skipped = whiteLabel ? whiteLabel.skipped : [];
    for (const s of skipped) lost(s, "you may not change this");
    const notImported = report.list();
    res.json({
      // true only when everything in the file was imported
      success: notImported.length === 0,
      message: notImported.length ? "Import finished, but some data was not imported" : "Import complete",
      stats,
      device_pairings: devicePairings,
      skipped,
      not_imported: notImported,
      notes: [
        ...(skipped.length
          ? [`Not imported (needs ${skipped.includes("white_label") ? "workspace admin or workspace.settings" : "platform admin"}): ${skipped.join(", ")}.`]
          : []),
        "Devices need to be re-paired. Use the pairing codes below or re-pair from the Displays page.",
        stats.files_restored
          ? `${stats.files_restored} content files restored from export.`
          : null,
        "All IDs have been regenerated to avoid conflicts.",
      ].filter(Boolean),
    });
  } catch (err) {
    // Nothing was saved in the database: take the copied files away again.
    if (!imported) for (const f of copiedFiles) fs.rmSync(f, { force: true });
    if (err instanceof AuditUnavailableError) {
      return res.status(503).json({ error: err.message, code: err.code });
    }
    console.error("Import error:", loggable(err));
    res.status(500).json({ error: "Import failed: " + err.message });
  }
});

module.exports = router;

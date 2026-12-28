const express = require("express");
const router = express.Router();
const { requirePermission } = require("../lib/permissions"); // Ref 7
const { db } = require("../db/database");
const { asyncHandler } = require("../lib/async-handler");
const { stripDeviceSecrets } = require("../lib/device-sanitize");
const { accessContext } = require("../lib/tenancy");
const { getWorkspaceDeviceFilter } = require("../lib/workspace-scope");
const { toCsvRow } = require("../lib/csv");
const { renderXlsx, renderPdf } = require("../lib/report-export");
const { buildDeviceAuditTrail, buildStatusHeatmap } = require("../lib/device-audit");

// Ref 38 — device status category, computed (not stored) from the existing
// `status` ('online'/'offline') and `blocked` columns:
//   active   = online AND not blocked
//   inactive = blocked (regardless of connectivity)
//   offline  = not blocked but not connected
// Kept as one string so the SELECT alias and the WHERE filter (MySQL can't
// reference a SELECT alias in WHERE) stay in lockstep.
const STATUS_CATEGORY_SQL =
  "CASE WHEN d.blocked = 1 THEN 'inactive' WHEN d.status = 'online' THEN 'active' ELSE 'offline' END";
const STATUS_CATEGORY_VALUES = ["active", "inactive", "offline"];

// Shared gate for the per-device sub-resources (status-history, audit-trail,
// status-heatmap): load the device, require it to be in a workspace the caller
// can access. Returns the device row, or null after having sent the 404/403.
async function resolveDeviceForRead(req, res) {
  const device = await db
    .prepare("SELECT id, workspace_id FROM devices WHERE id = ?")
    .get(req.params.id);
  if (!device) {
    res.status(404).json({ error: "Device not found" });
    return null;
  }
  if (!device.workspace_id) {
    res.status(403).json({ error: "Device not assigned to a workspace" });
    return null;
  }
  const ws = await db.prepare("SELECT * FROM workspaces WHERE id = ?").get(device.workspace_id);
  const ctx = ws && (await accessContext(req.user.id, req.user.role, ws));
  if (!ctx) {
    res.status(403).json({ error: "Access denied" });
    return null;
  }
  return device;
}

// Merged in from BeamOS-Dashboard's routes/devices.js. Its standalone-app
// GET /:id/screenshot proxy (which forwarded a dash_token cookie to BeamOS's
// real screenshot endpoint over HTTP because the two apps ran on separate
// servers/filesystems) is dropped — the frontend now calls BeamOS's own
// GET /api/devices/:id/screenshot directly, same origin, same auth.

// GET /api/dashboard/devices?at_risk=1&weak_signal=1
// 2.1, ported/trimmed from BeamOS's server/routes/devices.js GET / (same
// latest-telemetry + latest-screenshot join pattern). 2.5 (storage/RAM/
// battery risk) and the 8.1-style weak-signal flag are folded in as filters
// on that same join, per the blueprint's "extend, don't duplicate" note.
router.get(
  "/",
  asyncHandler(async (req, res) => {
    if (!req.workspaceId) return res.json([]);

    let sql = `
    SELECT d.*,
      ${STATUS_CATEGORY_SQL} AS status_category,
      t.battery_level, t.battery_charging, t.storage_free_mb, t.storage_total_mb, t.content_cache_mb,
      t.ram_free_mb, t.ram_total_mb, t.wifi_ssid, t.wifi_rssi, t.uptime_seconds,
      t.cpu_usage, t.battery_temperature_c, t.latitude, t.longitude, t.reported_at AS last_heartbeat,
      s.filepath as screenshot_path, s.captured_at as screenshot_at
    FROM devices d
    LEFT JOIN (
      SELECT * FROM (
        SELECT dt.*, ROW_NUMBER() OVER (
          PARTITION BY dt.device_id ORDER BY dt.reported_at DESC, dt.id DESC
        ) as rn
        FROM device_telemetry dt
      ) ranked WHERE rn = 1
    ) t ON d.id = t.device_id
    LEFT JOIN (
      SELECT * FROM (
        SELECT sc.*, ROW_NUMBER() OVER (
          PARTITION BY sc.device_id ORDER BY sc.captured_at DESC, sc.id DESC
        ) as rn
        FROM screenshots sc
      ) ranked WHERE rn = 1
    ) s ON d.id = s.device_id
    WHERE d.workspace_id = ?
  `;
    const params = [req.workspaceId];

    if (req.query.at_risk === "1") {
      sql += " AND (t.storage_free_mb < 500 OR (t.ram_total_mb > 0 AND t.ram_free_mb / t.ram_total_mb < 0.1))";
    }
    if (req.query.weak_signal === "1") {
      sql += " AND t.wifi_rssi < -75";
    }
    if (STATUS_CATEGORY_VALUES.includes(req.query.status_category)) {
      sql += ` AND ${STATUS_CATEGORY_SQL} = ?`;
      params.push(req.query.status_category);
    }

    sql += " ORDER BY d.sort_order ASC, d.created_at ASC";

    const devices = await db.prepare(sql).all(...params);
    res.json(devices.map(stripDeviceSecrets));
  }),
);

// GET /api/dashboard/devices/export?workspace_id=
// Device inventory as a CSV download. Scoped the same way reports.js scopes
// its own device-joined queries (getWorkspaceDeviceFilter), not the inline
// `WHERE d.workspace_id = ?` GET / uses — no new scoping logic. No
// screenshot join / cpu_usage here; neither is a CSV column.
function formatTimestamp(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return "";
  return new Date(epochSeconds * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}
function formatUptime(seconds) {
  if (seconds === null || seconds === undefined) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h === 0 ? `${m}m` : `${h}h ${m}m`;
}
// PDF-only: blank telemetry reads as "device has never reported" rather
// than "field forgot to render" - CSV/XLSX keep true empty cells since
// those are consumed by spreadsheets/scripts that expect blank = null.
function dashIfBlank(value) {
  return value === null || value === undefined || value === "" ? "—" : value;
}
function formatStatusCategory(value) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "";
}
function formatMergedPair(free, total) {
  if (free === null || free === undefined || total === null || total === undefined) return "—";
  return `${free} / ${total}`;
}

router.get(
  "/export",
  requirePermission("data.export"),
  asyncHandler(async (req, res) => {
    const scope = getWorkspaceDeviceFilter(req);
    const sql = `
    SELECT d.id, d.name, d.status,
      ${STATUS_CATEGORY_SQL} AS status_category,
      t.battery_level, t.battery_charging, t.storage_free_mb, t.storage_total_mb,
      t.ram_free_mb, t.ram_total_mb, t.wifi_ssid, t.wifi_rssi, t.uptime_seconds,
      t.reported_at AS last_heartbeat
    FROM devices d
    LEFT JOIN (
      SELECT * FROM (
        SELECT dt.*, ROW_NUMBER() OVER (
          PARTITION BY dt.device_id ORDER BY dt.reported_at DESC, dt.id DESC
        ) as rn
        FROM device_telemetry dt
      ) ranked WHERE rn = 1
    ) t ON d.id = t.device_id
    WHERE 1=1${scope.sql}
    ORDER BY d.sort_order ASC, d.created_at ASC
  `;
    const devices = await db.prepare(sql).all(...scope.params);

    const format = ["csv", "xlsx", "pdf", "json"].includes(req.query.format)
      ? req.query.format
      : "csv";

    const headers = [
      "Name",
      "Status",
      "Status Category",
      "Last Heartbeat (UTC)",
      "Battery (%)",
      "Charging",
      "Storage Free (MB)",
      "Storage Total (MB)",
      "RAM Free (MB)",
      "RAM Total (MB)",
      "Wi-Fi SSID",
      "Wi-Fi Signal (dBm)",
      "Uptime",
      "Device ID",
    ];
    const dataRows = devices.map((d) => [
      d.name,
      d.status,
      formatStatusCategory(d.status_category),
      formatTimestamp(d.last_heartbeat),
      d.battery_level,
      d.battery_level === null || d.battery_level === undefined ? "" : d.battery_charging ? "Yes" : "No",
      d.storage_free_mb,
      d.storage_total_mb,
      d.ram_free_mb,
      d.ram_total_mb,
      d.wifi_ssid,
      d.wifi_rssi,
      formatUptime(d.uptime_seconds),
      d.id,
    ]);

    const date = new Date().toISOString().slice(0, 10);

    if (format === "json") {
      res.json({ columns: headers, rows: dataRows });
      return;
    }

    if (format === "xlsx") {
      const buffer = await renderXlsx("Devices", headers, dataRows);
      res.set(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.set("Content-Disposition", `attachment; filename="devices-${date}.xlsx"`);
      res.send(buffer);
      return;
    }

    if (format === "pdf") {
      // PDF-only column layout: 13 columns of even width made most of them
      // unreadable (long names/headers all ellipsis-truncated to the point
      // of being ambiguous between devices). Merge the free/total pairs
      // into one column each and shorten verbose headers so Name - the
      // actual identifier - can get real width instead of an even 1/13th.
      const pdfHeaders = [
        "Name",
        "Status",
        "Category",
        "Last Seen",
        "Battery (%)",
        "Charging",
        "Storage (MB)",
        "RAM (MB)",
        "Wi-Fi SSID",
        "Signal (dBm)",
        "Uptime",
        "Device ID",
      ];
      const pdfRows = devices.map((d) => [
        d.name,
        d.status,
        formatStatusCategory(d.status_category),
        dashIfBlank(formatTimestamp(d.last_heartbeat)),
        dashIfBlank(d.battery_level),
        d.battery_level === null || d.battery_level === undefined ? "—" : d.battery_charging ? "Yes" : "No",
        formatMergedPair(d.storage_free_mb, d.storage_total_mb),
        formatMergedPair(d.ram_free_mb, d.ram_total_mb),
        dashIfBlank(d.wifi_ssid),
        dashIfBlank(d.wifi_rssi),
        dashIfBlank(formatUptime(d.uptime_seconds)),
        d.id,
      ]);
      // Column widths auto-fit to the actual header/data lengths (see
      // renderPdf) - no more hand-tuned weights to keep in sync as columns
      // or typical content change.
      const buffer = await renderPdf("Devices", pdfHeaders, pdfRows);
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `attachment; filename="devices-${date}.pdf"`);
      res.send(buffer);
      return;
    }

    const header = toCsvRow(headers);
    const csvRows = dataRows.map((row) => toCsvRow(row));
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="devices-${date}.csv"`);
    res.send("﻿" + [header, ...csvRows].join("\r\n"));
  }),
);

// GET /api/dashboard/devices/:id/status-history?start=&end=
// 2.2 — online/offline timeline strip for one device. Rides the existing
// idx_device_status_log_device_ts(device_id, timestamp) index.
router.get(
  "/:id/status-history",
  asyncHandler(async (req, res) => {
    if (!(await resolveDeviceForRead(req, res))) return;

    const { start, end } = req.query;
    const startEpoch = start
      ? Math.floor(new Date(start).getTime() / 1000)
      : Math.floor(Date.now() / 1000) - 86400;
    const endEpoch = end ? Math.floor(new Date(end).getTime() / 1000) : Math.floor(Date.now() / 1000);

    const rows = await db
      .prepare(
        `
      SELECT status, timestamp
      FROM device_status_log
      WHERE device_id = ? AND timestamp BETWEEN ? AND ?
      ORDER BY timestamp ASC
    `,
      )
      .all(req.params.id, startEpoch, endEpoch);
    res.json(rows);
  }),
);

// GET /api/dashboard/devices/:id/audit-trail?limit=&since=
// Phase 2 Stage A — one plain-language, reverse-chronological feed for a device,
// merging status_log transitions + reported device_events + on-read Wi-Fi/storage
// threshold crossings (see lib/device-audit.js). Same RBAC as /:id/status-history.
router.get(
  "/:id/audit-trail",
  asyncHandler(async (req, res) => {
    if (!(await resolveDeviceForRead(req, res))) return;

    const sinceEpoch = req.query.since
      ? Math.floor(new Date(req.query.since).getTime() / 1000)
      : undefined;
    const trail = await buildDeviceAuditTrail(db, req.params.id, {
      limit: req.query.limit,
      sinceEpoch: Number.isFinite(sinceEpoch) ? sinceEpoch : undefined,
    });
    res.json(trail);
  }),
);

// GET /api/dashboard/devices/:id/status-heatmap?days=7
// Phase 2 Stage C — device_status_log bucketed server-side into a day x hour
// online-% grid + a simple "bad on 3+ consecutive days at the same hours"
// pattern flag (see lib/device-audit.js buildStatusHeatmap). Same RBAC.
router.get(
  "/:id/status-heatmap",
  asyncHandler(async (req, res) => {
    if (!(await resolveDeviceForRead(req, res))) return;
    res.json(await buildStatusHeatmap(db, req.params.id, { days: req.query.days }));
  }),
);

// GET /api/dashboard/devices/:id/telemetry-history?hours=24
// Ref 45 Stage B (final piece) — RAM/CPU/battery-temperature history for the
// Device Detail trend charts. Reads device_telemetry directly (the same table
// the RAM/Storage/CPU/Battery-temperature tiles already read the LATEST row
// from — this is just its history). Windowed by `hours` (default 24, capped
// at 168 = 7 days so a caller can't ask for the whole table) and capped at
// TELEMETRY_HISTORY_ROW_CAP rows within that window (a chart doesn't benefit
// from thousands of points, and real heartbeat cadence can be as tight as
// HEARTBEAT_INTERVAL) — oldest-first (ASC) so the chart data is already in
// the order it should render, same shape as :id/status-history.
const TELEMETRY_HISTORY_ROW_CAP = 500;
router.get(
  "/:id/telemetry-history",
  asyncHandler(async (req, res) => {
    if (!(await resolveDeviceForRead(req, res))) return;

    const hoursReq = parseInt(req.query.hours, 10);
    const hours = Number.isFinite(hoursReq) && hoursReq > 0 ? Math.min(hoursReq, 168) : 24;
    const sinceEpoch = Math.floor(Date.now() / 1000) - hours * 3600;

    const rows = await db
      .prepare(
        `
      SELECT reported_at, ram_free_mb, ram_total_mb, cpu_usage, battery_temperature_c
      FROM (
        SELECT reported_at, ram_free_mb, ram_total_mb, cpu_usage, battery_temperature_c
        FROM device_telemetry
        WHERE device_id = ? AND reported_at >= ?
        ORDER BY reported_at DESC
        LIMIT ?
      ) recent
      ORDER BY reported_at ASC
    `,
      )
      .all(req.params.id, sinceEpoch, TELEMETRY_HISTORY_ROW_CAP);
    res.json(rows);
  }),
);

// GET /api/dashboard/devices/:id/network-usage-history?days=30
// Ref 44 — daily SIM/network data-usage trend for Device Detail, same shape
// and same RBAC gate as :id/telemetry-history above (daily rows instead of
// per-heartbeat readings, so `days` instead of `hours`; capped at 90 days).
// device_network_usage only ever has rows the device itself reported (see
// ws/deviceSocket.js device:network-usage) - a device that is not Device
// Owner has none, ever, which the dashboard tells apart from "no data yet"
// via the separate devices.is_device_owner column, not anything read here.
router.get(
  "/:id/network-usage-history",
  asyncHandler(async (req, res) => {
    if (!(await resolveDeviceForRead(req, res))) return;

    const daysReq = parseInt(req.query.days, 10);
    const days = Number.isFinite(daysReq) && daysReq > 0 ? Math.min(daysReq, 90) : 30;
    const sinceDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

    const rows = await db
      .prepare(
        `
      SELECT date, bytes_received, bytes_sent, sim_provider
      FROM device_network_usage
      WHERE device_id = ? AND date >= ?
      ORDER BY date ASC
    `,
      )
      .all(req.params.id, sinceDate);
    res.json(rows);
  }),
);

module.exports = router;

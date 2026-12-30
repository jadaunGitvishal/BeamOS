const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { db } = require('../db/database');
const { asyncHandler } = require('../lib/async-handler');
// Phase 2.2m: workspace-aware schedule access. Schedules inherit workspace_id
// from their target (device or device_group). All polymorphic references
// (content / widget / layout / playlist) must live in the same workspace as
// the target. This closes a long-standing leak where POST accepted those
// payload refs with no ownership check at all (only the target was checked).
const { accessContext } = require('../lib/tenancy');
const { can } = require('../lib/workspace-permissions'); // Ref 7: granular permissions
const { checkFields, text, whole, orEmpty, forNew } = require('../lib/check-input');
const { requirePermission } = require('../lib/permissions');
const { toCsvRow } = require('../lib/csv');
const { scheduleWindowError, oneOffEndedError, displayZone } = require('../lib/schedule-window');
const { renderXlsx, renderPdf } = require('../lib/report-export');
// Re-checks the affected displays at once instead of waiting for the next tick.
const { reevaluateSchedule } = require('../services/scheduler');

function formatTimestamp(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  return new Date(epochSeconds * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

// Mirrors the other export routes' EXPORT_ROW_CAP rationale - GET / has no
// LIMIT, this is just a safety net against a pathological workspace.
const EXPORT_ROW_CAP = 5000;

// Helper: build the expanded schedule query for a device (device-level + group-level)
function getDeviceSchedulesQuery() {
  return `
    SELECT s.*, c.filename as content_name, w.name as widget_name, p.name as playlist_name,
           dg.name as group_name, dg.color as group_color
    FROM schedules s
    LEFT JOIN content c ON s.content_id = c.id
    LEFT JOIN widgets w ON s.widget_id = w.id
    LEFT JOIN playlists p ON s.playlist_id = p.id
    LEFT JOIN device_groups dg ON s.group_id = dg.id
    WHERE s.enabled = 1
      AND (
        s.device_id = ?
        OR s.group_id IN (
          SELECT group_id FROM device_group_members WHERE device_id = ?
        )
      )
    ORDER BY
      CASE WHEN s.device_id IS NOT NULL THEN 1 ELSE 0 END DESC,
      s.priority DESC,
      s.created_at ASC
  `;
}

// Load a schedule + access context, sending 403/404 on failure.
async function loadScheduleAccess(req, res, permission) {
  const schedule = await db.prepare('SELECT * FROM schedules WHERE id = ?').get(req.params.id);
  if (!schedule) { res.status(404).json({ error: 'Schedule not found' }); return null; }
  if (!schedule.workspace_id) { res.status(403).json({ error: 'Schedule not assigned to a workspace' }); return null; }
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(schedule.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) { res.status(403).json({ error: 'Access denied' }); return null; }
  if (permission && !can(ctx, permission)) {
    res.status(403).json({ error: 'Read-only access' }); return null;
  }
  req.schedule = schedule;
  req.scheduleCtx = ctx;
  return schedule;
}

const requireSchedule = (permission) => asyncHandler(async (req, res, next) => {
  if (!await loadScheduleAccess(req, res, permission)) return;
  next();
});

// Verify caller has at least read access to the given workspace (used when
// resolving the target's workspace before stamping a new schedule).
async function workspaceAccess(req, workspaceId) {
  if (!workspaceId) return null;
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId);
  if (!ws) return null;
  return accessContext(req.user.id, req.user.role, ws);
}

// Verify a referenced row exists and lives in the given workspace. Returns
// null on success, or { status, error } on failure. Used for content / widget
// / layout / playlist refs (where workspace_id IS NULL is the platform-template
// path and is always allowed) and for devices / device_groups (where
// workspace_id is required - those tables never carry template rows).
async function checkRefInWorkspace(table, id, workspaceId, opts = { allowNullWorkspace: false }) {
  const row = await db.prepare(`SELECT workspace_id FROM ${table} WHERE id = ?`).get(id);
  if (!row) return { status: 404, error: `${table.replace(/_/g, ' ').slice(0, -1)} not found` };
  if (row.workspace_id === workspaceId) return null;
  if (opts.allowNullWorkspace && row.workspace_id == null) return null;
  return { status: 403, error: `${table.replace(/_/g, ' ').slice(0, -1)} is not in this workspace` };
}

// List schedules (filterable). Phase 2.2m: workspace-scoped.
router.get('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.json([]);
  const { device_id, group_id, start, end } = req.query;
  let sql = `SELECT s.*, c.filename as content_name, w.name as widget_name, p.name as playlist_name,
             dg.name as group_name, dg.color as group_color
             FROM schedules s
             LEFT JOIN content c ON s.content_id = c.id
             LEFT JOIN widgets w ON s.widget_id = w.id
             LEFT JOIN playlists p ON s.playlist_id = p.id
             LEFT JOIN device_groups dg ON s.group_id = dg.id
             WHERE s.workspace_id = ?`;
  const params = [req.workspaceId];

  if (device_id) {
    sql += ` AND (s.device_id = ? OR s.group_id IN (SELECT group_id FROM device_group_members WHERE device_id = ?))`;
    params.push(device_id, device_id);
  }
  if (group_id) { sql += ' AND s.group_id = ?'; params.push(group_id); }
  if (start) { sql += ' AND s.end_time >= ?'; params.push(start); }
  if (end) { sql += ' AND s.start_time <= ?'; params.push(end); }

  sql += ' ORDER BY s.start_time ASC';
  res.json(await db.prepare(sql).all(...params));
}));

// GET /export?format=csv|xlsx|pdf|json - mirrors GET /'s exact scoping
// (s.workspace_id = ?) and the same optional device_id/group_id/start/end
// filters, using the identical JOIN query as the source (just format
// branching added on top).
//
// content_id/widget_id/playlist_id are NOT mutually exclusive at either the
// DB level (only device_id/group_id has a CHECK constraint - see schema.sql)
// or the UI level (schedule.js's modal has independent Content/Playlist/
// Layout selectors with no client-side exclusion, so a schedule can carry a
// playlist override AND a content override at once). Collapsing them into a
// single "Content" column would silently hide that. Separate Content Name /
// Widget Name / Playlist Name columns (blank when unset) represent this
// safely instead of guessing at exclusivity that isn't actually enforced.
router.get('/export', requirePermission('data.export'), asyncHandler(async (req, res) => {
  let schedules = [];
  if (req.workspaceId) {
    const { device_id, group_id, start, end } = req.query;
    let sql = `SELECT s.*, c.filename as content_name, w.name as widget_name, p.name as playlist_name,
               dg.name as group_name
               FROM schedules s
               LEFT JOIN content c ON s.content_id = c.id
               LEFT JOIN widgets w ON s.widget_id = w.id
               LEFT JOIN playlists p ON s.playlist_id = p.id
               LEFT JOIN device_groups dg ON s.group_id = dg.id
               WHERE s.workspace_id = ?`;
    const params = [req.workspaceId];

    if (device_id) {
      sql += ` AND (s.device_id = ? OR s.group_id IN (SELECT group_id FROM device_group_members WHERE device_id = ?))`;
      params.push(device_id, device_id);
    }
    if (group_id) { sql += ' AND s.group_id = ?'; params.push(group_id); }
    if (start) { sql += ' AND s.end_time >= ?'; params.push(start); }
    if (end) { sql += ' AND s.start_time <= ?'; params.push(end); }

    sql += ' ORDER BY s.start_time ASC LIMIT ?';
    params.push(EXPORT_ROW_CAP);
    schedules = await db.prepare(sql).all(...params);
  }

  const format = ['csv', 'xlsx', 'pdf', 'json'].includes(req.query.format) ? req.query.format : 'csv';

  const headers = ['Content Name', 'Widget Name', 'Playlist Name', 'Group Name', 'Start Time', 'End Time', 'Device ID', 'Group ID', 'Created At (UTC)'];
  const dataRows = schedules.map((s) => [
    s.content_name || '',
    s.widget_name || '',
    s.playlist_name || '',
    s.group_name || '',
    s.start_time || '',
    s.end_time || '',
    s.device_id || '',
    s.group_id || '',
    formatTimestamp(s.created_at),
  ]);

  const date = new Date().toISOString().slice(0, 10);
  const filenameBase = `schedules-${date}`;

  if (format === 'json') {
    res.json({ columns: headers, rows: dataRows });
    return;
  }

  if (format === 'xlsx') {
    const buffer = await renderXlsx('Schedules', headers, dataRows);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${filenameBase}.xlsx"`);
    res.send(buffer);
    return;
  }

  if (format === 'pdf') {
    const buffer = await renderPdf('Schedules', headers, dataRows);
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

// Get schedules for a device. Phase 2.2m: device access via workspace_id.
router.get('/device/:deviceId', asyncHandler(async (req, res) => {
  const device = await db.prepare('SELECT workspace_id FROM devices WHERE id = ?').get(req.params.deviceId);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  if (!device.workspace_id) return res.status(403).json({ error: 'Device not assigned to a workspace' });
  const ctx = await workspaceAccess(req, device.workspace_id);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });

  const schedules = await db.prepare(getDeviceSchedulesQuery()).all(req.params.deviceId, req.params.deviceId);
  res.json(schedules);
}));

// Expanded week view (resolves recurrences). Phase 2.2m: device access via workspace.
router.get('/week', asyncHandler(async (req, res) => {
  const { date, device_id } = req.query;
  if (!device_id) return res.status(400).json({ error: 'device_id required' });

  const device = await db.prepare('SELECT workspace_id FROM devices WHERE id = ?').get(device_id);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  if (!device.workspace_id) return res.status(403).json({ error: 'Device not assigned to a workspace' });
  const ctx = await workspaceAccess(req, device.workspace_id);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });

  const weekStart = date ? new Date(date) : new Date();
  weekStart.setHours(0, 0, 0, 0);
  weekStart.setDate(weekStart.getDate() - weekStart.getDay());
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 7);

  const schedules = await db.prepare(getDeviceSchedulesQuery()).all(device_id, device_id);
  const events = [];
  for (const s of schedules) {
    const expanded = expandSchedule(s, weekStart, weekEnd);
    events.push(...expanded);
  }
  res.json(events);
}));

// A repeat rule the scheduler understands (services/scheduler.js), e.g.
// "FREQ=WEEKLY;BYDAY=MO,TU". Anything else would be stored and then not do what it says.
const DAY = '(?:SU|MO|TU|WE|TH|FR|SA)';
const REPEAT_RE = new RegExp(`^FREQ=(?:DAILY|WEEKLY|MONTHLY)(?:;(?:INTERVAL=[1-9]\\d*|COUNT=[1-9]\\d*|UNTIL=[0-9TZ:-]+|BYDAY=${DAY}(?:,${DAY})*))*$`);
const repeatRule = (v) => text()(v) || (REPEAT_RE.test(v) ? null : 'must be a repeat rule like FREQ=DAILY or FREQ=WEEKLY;BYDAY=MO,TU');
const SCHEDULE_RULES = {
  title: text(), timezone: text(100), color: orEmpty(text(20)), recurrence: orEmpty(repeatRule),
  recurrence_end: orEmpty(text(20)), priority: whole(-1000000, 1000000),
};
// Something to play: at least one of these.
const PLAYS = ['playlist_id', 'layout_id', 'content_id', 'widget_id'];
const NOTHING_TO_PLAY = 'Choose what to play: a playlist, a layout or content.';

// Create schedule. Phase 2.2m: schedule.workspace_id is inherited from the
// target (device or group). Single workspace lookup also enforces caller's
// write access. Closes 4 pre-existing leaks: content / widget / layout /
// playlist were accepted with NO ownership check at all.
router.post('/', asyncHandler(async (req, res) => {
  const { device_id, group_id, zone_id, content_id, widget_id, layout_id, playlist_id, title, start_time, end_time,
          timezone, recurrence, recurrence_end, priority, color } = req.body;

  if (!start_time || !end_time) {
    return res.status(400).json({ error: 'start_time and end_time required' });
  }
  const problem = checkFields(req.body, forNew(SCHEDULE_RULES));
  if (problem) return res.status(400).json({ error: problem });
  const windowErr = scheduleWindowError({ start_time, end_time, recurrence });
  if (windowErr) return res.status(400).json(windowErr);
  if (device_id && group_id) {
    return res.status(400).json({ error: 'Cannot set both device_id and group_id. A schedule applies to one device OR one group.' });
  }
  if (!device_id && !group_id) {
    return res.status(400).json({ error: 'Either device_id or group_id is required' });
  }
  if (!PLAYS.some((f) => req.body[f])) return res.status(400).json({ error: NOTHING_TO_PLAY });

  // Resolve target's workspace_id and verify caller has write access there.
  let targetWorkspaceId = null;
  if (device_id) {
    const device = await db.prepare('SELECT workspace_id FROM devices WHERE id = ?').get(device_id);
    if (!device) return res.status(404).json({ error: 'Device not found' });
    if (!device.workspace_id) return res.status(403).json({ error: 'Device not assigned to a workspace' });
    targetWorkspaceId = device.workspace_id;
  }
  if (group_id) {
    const group = await db.prepare('SELECT workspace_id FROM device_groups WHERE id = ?').get(group_id);
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (!group.workspace_id) return res.status(403).json({ error: 'Group not assigned to a workspace' });
    targetWorkspaceId = group.workspace_id;
  }
  const ctx = await workspaceAccess(req, targetWorkspaceId);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });
  if (!can(ctx, 'schedules.edit')) {
    return res.status(403).json({ error: 'Read-only access' });
  }

  // A new one-off schedule that has already ended on every target display is refused
  // (each display runs schedules in its own zone - see lib/schedule-window.js).
  if (!recurrence) {
    const displays = device_id
      ? await db.prepare('SELECT timezone, reported_timezone FROM devices WHERE id = ?').all(device_id)
      : await db.prepare(`SELECT d.timezone, d.reported_timezone FROM devices d
                          JOIN device_group_members m ON m.device_id = d.id WHERE m.group_id = ?`).all(group_id);
    const endedErr = oneOffEndedError({ end_time, recurrence }, displays.map(displayZone));
    if (endedErr) return res.status(400).json(endedErr);
  }

  // Payload refs must live in the same workspace. Platform templates
  // (workspace_id IS NULL) on content / widget / layout / playlist are allowed.
  const refChecks = [
    ['content',   content_id,  true],
    ['widgets',   widget_id,   true],
    ['layouts',   layout_id,   true],
    ['playlists', playlist_id, true],
  ];
  for (const [table, id, allowNull] of refChecks) {
    if (!id) continue;
    const err = await checkRefInWorkspace(table, id, targetWorkspaceId, { allowNullWorkspace: allowNull });
    if (err) return res.status(err.status).json({ error: err.error });
  }

  const id = uuidv4();
  await db.prepare(`
    INSERT INTO schedules (id, user_id, workspace_id, device_id, group_id, zone_id, content_id, widget_id, layout_id, playlist_id, title,
      start_time, end_time, timezone, recurrence, recurrence_end, priority, color)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.user.id, targetWorkspaceId, device_id || null, group_id || null, zone_id || null, content_id || null, widget_id || null,
    layout_id || null, playlist_id || null, title || '', start_time, end_time, timezone || 'UTC',
    recurrence || null, recurrence_end || null, priority || 0, color || '#3B82F6');

  const schedule = await db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
  void reevaluateSchedule(id, [schedule]);
  res.status(201).json(schedule);
}));

// Update schedule. Phase 2.2m: every polymorphic target that is changing must
// live in the schedule's workspace. Closes the pre-existing leak where
// verifyOwnership keyed only on user_id (workspace-blind).
router.put('/:id', requireSchedule('schedules.edit'), asyncHandler(async (req, res) => {
  const schedule = req.schedule;

  const newDeviceId = req.body.device_id !== undefined ? req.body.device_id : schedule.device_id;
  const newGroupId = req.body.group_id !== undefined ? req.body.group_id : schedule.group_id;
  if (newDeviceId && newGroupId) {
    return res.status(400).json({ error: 'Cannot set both device_id and group_id' });
  }
  if (!newDeviceId && !newGroupId) {
    return res.status(400).json({ error: 'Either device_id or group_id is required' });
  }

  const problem = checkFields(req.body, SCHEDULE_RULES, schedule);
  if (problem) return res.status(400).json({ error: problem });
  if (PLAYS.some((f) => req.body[f] !== undefined) && !PLAYS.some((f) => (req.body[f] !== undefined ? req.body[f] : schedule[f]))) {
    return res.status(400).json({ error: NOTHING_TO_PLAY });
  }

  // The time window, checked on the values the row would end up with. Only when the
  // request touches it, so an existing row with a bad window can still be renamed or
  // disabled without being forced to change its times.
  if (['start_time', 'end_time', 'recurrence'].some((f) => req.body[f] !== undefined)) {
    const pick = (f) => (req.body[f] !== undefined ? req.body[f] : schedule[f]);
    const windowErr = scheduleWindowError({ start_time: pick('start_time'), end_time: pick('end_time'), recurrence: pick('recurrence') });
    if (windowErr) return res.status(400).json(windowErr);
  }

  // For each field changing to a non-null value, verify the referenced row
  // lives in the schedule's workspace. Devices and groups must match exactly
  // (no NULL workspace path); content / widget / layout / playlist may be
  // platform templates (NULL workspace_id).
  const ownershipChecks = [
    ['devices',       req.body.device_id,   schedule.device_id,   false],
    ['device_groups', req.body.group_id,    schedule.group_id,    false],
    ['content',       req.body.content_id,  schedule.content_id,  true],
    ['widgets',       req.body.widget_id,   schedule.widget_id,   true],
    ['layouts',       req.body.layout_id,   schedule.layout_id,   true],
    ['playlists',     req.body.playlist_id, schedule.playlist_id, true],
  ];
  for (const [table, newVal, oldVal, allowNull] of ownershipChecks) {
    if (newVal === undefined || newVal === oldVal || !newVal) continue;
    const err = await checkRefInWorkspace(table, newVal, schedule.workspace_id, { allowNullWorkspace: allowNull });
    if (err) return res.status(err.status).json({ error: err.error });
  }

  const fields = ['device_id', 'group_id', 'zone_id', 'content_id', 'widget_id', 'layout_id', 'playlist_id', 'title',
    'start_time', 'end_time', 'timezone', 'recurrence', 'recurrence_end', 'priority', 'enabled', 'color'];
  const updates = [];
  const values = [];
  fields.forEach(f => {
    if (req.body[f] !== undefined) { updates.push(`${f} = ?`); values.push(req.body[f]); }
  });

  if (req.body.group_id && !updates.some(u => u.startsWith('device_id'))) {
    updates.push('device_id = ?'); values.push(null);
  }
  if (req.body.device_id && !updates.some(u => u.startsWith('group_id'))) {
    updates.push('group_id = ?'); values.push(null);
  }

  if (updates.length > 0) {
    updates.push("updated_at = UNIX_TIMESTAMP()");
    values.push(req.params.id);
    await db.prepare(`UPDATE schedules SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  }

  const updated = await db.prepare('SELECT * FROM schedules WHERE id = ?').get(req.params.id);
  void reevaluateSchedule(req.params.id, [schedule, updated]);
  res.json(updated);
}));

// Delete schedule. Displays it was overriding return to their saved playlist/layout.
router.delete('/:id', requireSchedule('schedules.delete'), asyncHandler(async (req, res) => {
  await db.prepare('DELETE FROM schedules WHERE id = ?').run(req.params.id);
  void reevaluateSchedule(req.params.id, [req.schedule]);
  res.json({ success: true });
}));

// Helper: expand a schedule with recurrence into individual events for a date range
function expandSchedule(schedule, rangeStart, rangeEnd) {
  const events = [];
  const start = new Date(schedule.start_time);
  const end = new Date(schedule.end_time);
  const durationMs = end - start;

  if (!schedule.recurrence) {
    if (end >= rangeStart && start <= rangeEnd) {
      events.push({ ...schedule, instance_start: schedule.start_time, instance_end: schedule.end_time });
    }
    return events;
  }

  const rule = parseRRule(schedule.recurrence);
  if (!rule) {
    events.push({ ...schedule, instance_start: schedule.start_time, instance_end: schedule.end_time });
    return events;
  }

  const recEnd = schedule.recurrence_end ? new Date(schedule.recurrence_end) : rangeEnd;
  let current = new Date(start);
  let count = 0;
  const maxIterations = 366;

  while (current <= rangeEnd && current <= recEnd && count < maxIterations) {
    const instanceEnd = new Date(current.getTime() + durationMs);

    if (current >= rangeStart || instanceEnd >= rangeStart) {
      const dayOfWeek = current.getDay();
      const matchesDay = !rule.byDay || rule.byDay.includes(dayOfWeek);

      if (matchesDay) {
        events.push({
          ...schedule,
          instance_start: current.toISOString(),
          instance_end: instanceEnd.toISOString()
        });
      }
    }

    switch (rule.freq) {
      case 'DAILY': current.setDate(current.getDate() + (rule.interval || 1)); break;
      case 'WEEKLY': current.setDate(current.getDate() + 7 * (rule.interval || 1)); break;
      case 'MONTHLY': current.setMonth(current.getMonth() + (rule.interval || 1)); break;
      default: current.setDate(current.getDate() + 1);
    }
    count++;
  }

  return events;
}

function parseRRule(rrule) {
  if (!rrule) return null;
  const parts = rrule.split(';');
  const rule = {};
  const dayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

  for (const part of parts) {
    const [key, val] = part.split('=');
    switch (key) {
      case 'FREQ': rule.freq = val; break;
      case 'INTERVAL': rule.interval = parseInt(val); break;
      case 'BYDAY': rule.byDay = val.split(',').map(d => dayMap[d]).filter(d => d !== undefined); break;
      case 'COUNT': rule.count = parseInt(val); break;
      case 'UNTIL': rule.until = val; break;
    }
  }
  return rule;
}

module.exports = router;

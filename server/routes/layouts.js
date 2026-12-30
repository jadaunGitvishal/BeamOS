const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { db } = require('../db/database');
const { PLATFORM_ROLES, ELEVATED_ROLES } = require('../middleware/auth');
const { asyncHandler } = require('../lib/async-handler');
// Phase 2.2h: workspace-aware access. Templates (is_template=1) are the
// platform-shared pair (NULL user_id, NULL workspace_id) and are visible
// everywhere, writable only by platform_admin.
const { accessContext } = require('../lib/tenancy');
const { can } = require('../lib/workspace-permissions'); // Ref 7: granular permissions
const { checkFields, text, whole, number, numberAbove0, oneOf, object, orEmpty, forNew } = require('../lib/check-input');
const { FIT_MODES } = require('../lib/fit-mode');
const { requirePermission } = require('../lib/permissions');
const { toCsvRow } = require('../lib/csv');
const { renderXlsx, renderPdf } = require('../lib/report-export');
const { assignDevice } = require('../lib/schedule-overrides'); // saved under a running schedule
const { reevaluateSchedule } = require('../services/scheduler');

function formatTimestamp(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return '';
  return new Date(epochSeconds * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

// Mirrors the other export routes' EXPORT_ROW_CAP rationale - GET / has no
// LIMIT, this is just a safety net against a pathological workspace.
const EXPORT_ROW_CAP = 5000;

// List layouts in the caller's current workspace plus all templates.
// Phase 2.2h: workspace-scoped. Templates (is_template=1) remain visible to
// everyone; cross-workspace owned-layout visibility comes from switch-workspace.
router.get('/', asyncHandler(async (req, res) => {
  const showTemplates = req.query.templates === 'true';

  let layouts;
  if (showTemplates) {
    layouts = await db.prepare('SELECT * FROM layouts WHERE is_template = 1 ORDER BY template_category, name').all();
  } else if (!req.workspaceId) {
    // No workspace context -> only templates are visible.
    layouts = await db.prepare('SELECT * FROM layouts WHERE is_template = 1 ORDER BY template_category, name').all();
  } else {
    layouts = await db.prepare(
      'SELECT * FROM layouts WHERE (workspace_id = ? OR is_template = 1) ORDER BY is_template DESC, created_at DESC'
    ).all(req.workspaceId);
  }

  // Attach zones to each layout
  const zonesStmt = db.prepare('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order');
  for (const l of layouts) { l.zones = await zonesStmt.all(l.id); }

  res.json(layouts);
}));

// GET /export?format=csv|xlsx|pdf|json - mirrors GET /'s exact scoping, including
// its 3-way branch: ?templates=true (or no workspace context) -> templates
// only; otherwise workspace_id = ? OR is_template = 1. Zone data is
// summarized as a count (Zone Count column) rather than exported row-by-row -
// the full zones array is nested detail data, not summary table data, and
// doesn't fit a flat export row.
router.get('/export', requirePermission('data.export'), asyncHandler(async (req, res) => {
  const showTemplates = req.query.templates === 'true';

  let layouts;
  if (showTemplates || !req.workspaceId) {
    layouts = await db.prepare(`
      SELECT l.*, COUNT(z.id) as zone_count
      FROM layouts l
      LEFT JOIN layout_zones z ON z.layout_id = l.id
      WHERE l.is_template = 1
      GROUP BY l.id
      ORDER BY l.template_category, l.name
      LIMIT ?
    `).all(EXPORT_ROW_CAP);
  } else {
    layouts = await db.prepare(`
      SELECT l.*, COUNT(z.id) as zone_count
      FROM layouts l
      LEFT JOIN layout_zones z ON z.layout_id = l.id
      WHERE (l.workspace_id = ? OR l.is_template = 1)
      GROUP BY l.id
      ORDER BY l.is_template DESC, l.created_at DESC
      LIMIT ?
    `).all(req.workspaceId, EXPORT_ROW_CAP);
  }

  const format = ['csv', 'xlsx', 'pdf', 'json'].includes(req.query.format) ? req.query.format : 'csv';

  const headers = ['Name', 'Template Category', 'Zone Count', 'Is Template', 'Created At (UTC)'];
  const dataRows = layouts.map((l) => [
    l.name,
    l.is_template ? (l.template_category || '') : '',
    l.zone_count,
    l.is_template ? 'Yes' : 'No',
    formatTimestamp(l.created_at),
  ]);

  const date = new Date().toISOString().slice(0, 10);
  const filenameBase = `layouts-${date}`;

  if (format === 'json') {
    res.json({ columns: headers, rows: dataRows });
    return;
  }

  if (format === 'xlsx') {
    const buffer = await renderXlsx('Layouts', headers, dataRows);
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${filenameBase}.xlsx"`);
    res.send(buffer);
    return;
  }

  if (format === 'pdf') {
    const buffer = await renderPdf('Layouts', headers, dataRows);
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

// Phase 2.2h: workspace-aware access. Mirrors content/widget/kiosk helpers.
// Templates (is_template=1) are readable by anyone authenticated; writable
// only by platform_admin (kept layered with the existing L78/L94 guards).
async function checkLayoutRead(req, res) {
  const layout = await db.prepare('SELECT * FROM layouts WHERE id = ?').get(req.params.id);
  if (!layout) { res.status(404).json({ error: 'Layout not found' }); return null; }
  if (layout.is_template) return layout;
  if (!layout.workspace_id) {
    // Owned row with no workspace - treat as inaccessible (shouldn't exist post-migration).
    res.status(403).json({ error: 'Layout not assigned to a workspace' }); return null;
  }
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(layout.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) { res.status(403).json({ error: 'Access denied' }); return null; }
  return layout;
}

async function checkLayoutWrite(req, res, permission = 'layouts.edit') {
  const layout = await db.prepare('SELECT * FROM layouts WHERE id = ?').get(req.params.id);
  if (!layout) { res.status(404).json({ error: 'Layout not found' }); return null; }
  if (layout.is_template) {
    // Templates: only platform_admin may write. Existing L78/L94 also check
    // is_template explicitly with the same intent; this is the layered gate.
    if (!PLATFORM_ROLES.includes(req.user.role)) {
      res.status(403).json({ error: 'Platform admin required to modify templates' }); return null;
    }
    return layout;
  }
  if (!layout.workspace_id) {
    res.status(403).json({ error: 'Layout not assigned to a workspace' }); return null;
  }
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(layout.workspace_id);
  const ctx = ws && await accessContext(req.user.id, req.user.role, ws);
  if (!ctx) { res.status(403).json({ error: 'Access denied' }); return null; }
  if (!can(ctx, permission)) {
    res.status(403).json({ error: 'Read-only access' }); return null;
  }
  return layout;
}

// Get layout with zones
router.get('/:id', asyncHandler(async (req, res) => {
  const layout = await checkLayoutRead(req, res);
  if (!layout) return;

  layout.zones = await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order').all(layout.id);
  res.json(layout);
}));

// What a layout's and a zone's columns take. Positions and sizes are percent of the screen.
const LAYOUT_RULES = { name: orEmpty(text()), width: orEmpty(whole(1, 100000)), height: orEmpty(whole(1, 100000)) };
const ZONE_RULES = {
  name: text(),
  x_percent: number(0, 100), y_percent: number(0, 100),
  width_percent: numberAbove0(100), height_percent: numberAbove0(100),
  z_index: whole(-1000000, 1000000), sort_order: whole(-1000000, 1000000),
  zone_type: oneOf(['content', 'widget']), fit_mode: oneOf(FIT_MODES), background_color: orEmpty(text(20)),
};
// The first problem in a list of zones; `before` = the layout's stored zones.
function zonesProblem(zones, before = []) {
  const was = new Map(before.map((z) => [z.id, z]));
  for (const [i, z] of zones.entries()) {
    const problem = object(z) || checkFields(z, forNew(ZONE_RULES), was.get(z.id));
    if (problem) return `zone ${i + 1}: ${problem}`;
  }
  return null;
}

// A zone ID may be sent once, and must not be a zone of another layout.
async function zoneIdsProblem(zones, layoutId) {
  const ids = zones.map((z) => z.id).filter(Boolean);
  for (const [i, z] of zones.entries()) {
    const problem = checkFields(z, { id: orEmpty(text(64)) });
    if (problem) return `zone ${i + 1}: ${problem}`;
    if (z.id && ids.indexOf(z.id) !== ids.lastIndexOf(z.id)) return `zone ${i + 1}: its id is used twice`;
  }
  if (!ids.length) return null;
  const other = await db.prepare(`SELECT id FROM layout_zones WHERE id IN (${ids.map(() => '?').join(',')}) AND layout_id <> ? LIMIT 1`).get(...ids, layoutId);
  return other ? `zone ${zones.findIndex((z) => z.id === other.id) + 1}: its id belongs to another layout` : null;
}

// Deletes zones, and with them their schedules (foreign key). That needs the caller's
// confirmation: `confirmed` = the number of schedules they agreed to delete. Without it, or
// when there are more by now, nothing is saved. The zones are locked by the caller's
// transaction or here, so no schedule can be added in between. Returns the deleted schedules.
class ZoneSchedulesError extends Error {
  constructor(count) {
    super(`${count} schedule(s) use a zone that would be removed. They would be deleted too.`);
    this.answer = { error: this.message, code: 'ZONES_HAVE_SCHEDULES', schedules: count };
  }
}
async function removeZones(tx, ids, confirmed) {
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  await tx.prepare(`SELECT id FROM layout_zones WHERE id IN (${marks}) FOR UPDATE`).all(...ids);
  const schedules = await tx.prepare(`SELECT * FROM schedules WHERE zone_id IN (${marks}) FOR UPDATE`).all(...ids);
  if (schedules.length > (Number(confirmed) || 0)) throw new ZoneSchedulesError(schedules.length);
  await tx.prepare(`DELETE FROM layout_zones WHERE id IN (${marks})`).run(...ids);
  return schedules;
}
// Runs a transaction that may remove zones. False when the confirmation is missing (answered).
async function saveZones(res, txn) {
  try {
    await db.retryOnDeadlock(() => txn());
    return true;
  } catch (err) {
    if (!(err instanceof ZoneSchedulesError)) throw err;
    res.status(409).json(err.answer);
    return false;
  }
}

// Create layout in the caller's current workspace.
router.post('/', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.status(403).json({ error: 'No workspace context. Switch to a workspace before creating layouts.' });
  // Ref 43: create was the one layouts write route missing the viewer guard that
  // checkLayoutWrite() (PUT/DELETE/zones) already has - so a workspace_viewer
  // (and, once org-wide field_technician resolves to a viewer-equivalent
  // context, a technician) could create layouts. Match the sibling routes.
  if (!can(req, 'layouts.edit')) {
    return res.status(403).json({ error: 'Read-only access' });
  }
  const { name, width, height, zones } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const problem = checkFields(req.body, LAYOUT_RULES) || (Array.isArray(zones) && zonesProblem(zones));
  if (problem) return res.status(400).json({ error: problem });

  const id = uuidv4();
  await db.prepare('INSERT INTO layouts (id, user_id, workspace_id, name, width, height) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, req.user.id, req.workspaceId, name, width || 1920, height || 1080);

  // Create zones if provided
  if (zones && Array.isArray(zones)) {
    const stmt = db.prepare(`
      INSERT INTO layout_zones (id, layout_id, name, x_percent, y_percent, width_percent, height_percent, z_index, zone_type, fit_mode, background_color, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      await stmt.run(uuidv4(), id, z.name || `Zone ${i + 1}`, z.x_percent || 0, z.y_percent || 0,
        z.width_percent || 100, z.height_percent || 100, z.z_index || 0,
        z.zone_type || 'content', z.fit_mode || 'contain', z.background_color || '#000000', i);
    }
  }

  const layout = await db.prepare('SELECT * FROM layouts WHERE id = ?').get(id);
  layout.zones = await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order').all(id);
  res.status(201).json(layout);
}));

// Update layout
router.put('/:id', asyncHandler(async (req, res) => {
  const layout = await checkLayoutWrite(req, res);
  if (!layout) return;
  if (layout.is_template && !PLATFORM_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Cannot edit templates' });

  const { name, width, height, zones, use_zone_fit } = req.body;
  const problem = checkFields(req.body, LAYOUT_RULES, layout)
    || (Array.isArray(zones) && zonesProblem(zones, await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ?').all(layout.id)))
    || (Array.isArray(zones) && await zoneIdsProblem(zones, layout.id));
  if (problem) return res.status(400).json({ error: problem });
  let removedSchedules = [];
  const txn = db.transaction(async (tx) => {
    if (name) await tx.prepare('UPDATE layouts SET name = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?').run(name, req.params.id);
    if (width) await tx.prepare('UPDATE layouts SET width = ? WHERE id = ?').run(width, req.params.id);
    if (height) await tx.prepare('UPDATE layouts SET height = ? WHERE id = ?').run(height, req.params.id);

    // The editor sends the FULL desired set, so the layout ends up with EXACTLY those
    // zones. A zone that stays is updated in place: deleting and re-inserting it would
    // clear the zone of its playlist items and delete its schedules (foreign keys).
    // Ref 46: a fit that was chosen now counts for a layout from before it was applied
    // (use_zone_fit = 0): either a zone's fit changed, or the caller says so.
    let fitChosen = use_zone_fit === true || use_zone_fit === 1;
    if (Array.isArray(zones)) {
      const before = await tx.prepare('SELECT id, fit_mode FROM layout_zones WHERE layout_id = ? FOR UPDATE').all(req.params.id);
      const was = new Map(before.map((z) => [z.id, z.fit_mode]));
      if (zones.some((z) => z.fit_mode && was.has(z.id) && was.get(z.id) !== z.fit_mode)) fitChosen = true;
      const kept = new Set(zones.map((z) => z.id));
      removedSchedules = await removeZones(tx, before.map((z) => z.id).filter((id) => !kept.has(id)), req.body.confirmed_schedules);
      for (let i = 0; i < zones.length; i++) {
        const z = zones[i];
        const values = [z.name || `Zone ${i + 1}`,
          z.x_percent || 0, z.y_percent || 0, z.width_percent || 100, z.height_percent || 100,
          z.z_index || 0, z.zone_type || 'content', z.fit_mode || 'contain',
          z.background_color || '#000000', i];
        if (was.has(z.id)) {
          await tx.prepare(`
            UPDATE layout_zones SET name = ?, x_percent = ?, y_percent = ?, width_percent = ?, height_percent = ?,
              z_index = ?, zone_type = ?, fit_mode = ?, background_color = ?, sort_order = ? WHERE id = ?
          `).run(...values, z.id);
        } else {
          await tx.prepare(`
            INSERT INTO layout_zones (name, x_percent, y_percent, width_percent, height_percent, z_index, zone_type, fit_mode, background_color, sort_order, id, layout_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(...values, z.id || uuidv4(), req.params.id);
        }
      }
      await tx.prepare('UPDATE layouts SET updated_at = UNIX_TIMESTAMP() WHERE id = ?').run(req.params.id);
    }
    if (fitChosen) await tx.prepare('UPDATE layouts SET use_zone_fit = 1 WHERE id = ?').run(req.params.id);
  });
  if (!await saveZones(res, txn)) return;
  for (const s of removedSchedules) void reevaluateSchedule(s.id, [s]);

  const updated = await db.prepare('SELECT * FROM layouts WHERE id = ?').get(req.params.id);
  updated.zones = await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order').all(req.params.id);
  res.json(updated);
}));

// Delete layout
router.delete('/:id', asyncHandler(async (req, res) => {
  const layout = await checkLayoutWrite(req, res, 'layouts.delete');
  if (!layout) return;
  if (layout.is_template && !PLATFORM_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Cannot delete templates' });

  let removedSchedules = [];
  const txn = db.transaction(async (tx) => {
    // Locks the layout first, so no zone can be added in between.
    await tx.prepare('SELECT id FROM layouts WHERE id = ? FOR UPDATE').get(layout.id);
    const zones = await tx.prepare('SELECT id FROM layout_zones WHERE layout_id = ? FOR UPDATE').all(layout.id);
    removedSchedules = await removeZones(tx, zones.map((z) => z.id), req.query.confirmed_schedules);
    await tx.prepare('DELETE FROM layouts WHERE id = ?').run(layout.id);
  });
  if (!await saveZones(res, txn)) return;
  for (const s of removedSchedules) void reevaluateSchedule(s.id, [s]);
  res.json({ success: true });
}));

// Add zone to layout. Phase 2.2h: tightened to write-access; workspace_viewer
// can read the layout via GET but cannot add zones.
router.post('/:id/zones', asyncHandler(async (req, res) => {
  const layout = await checkLayoutWrite(req, res);
  if (!layout) return;

  const { name, x_percent, y_percent, width_percent, height_percent, z_index, zone_type, fit_mode, background_color } = req.body;
  const problem = checkFields(req.body, forNew(ZONE_RULES));
  if (problem) return res.status(400).json({ error: problem });
  const maxRow = await db.prepare('SELECT MAX(sort_order) as m FROM layout_zones WHERE layout_id = ?').get(req.params.id);
  const maxOrder = maxRow.m || 0;

  const id = uuidv4();
  await db.prepare(`
    INSERT INTO layout_zones (id, layout_id, name, x_percent, y_percent, width_percent, height_percent, z_index, zone_type, fit_mode, background_color, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.params.id, name || 'New Zone', x_percent || 0, y_percent || 0,
    width_percent || 50, height_percent || 50, z_index || 0,
    zone_type || 'content', fit_mode || 'contain', background_color || '#000000', maxOrder + 1);

  await db.prepare("UPDATE layouts SET updated_at = UNIX_TIMESTAMP() WHERE id = ?").run(req.params.id);

  const zone = await db.prepare('SELECT * FROM layout_zones WHERE id = ?').get(id);
  res.status(201).json(zone);
}));

// Update zone
router.put('/:id/zones/:zoneId', asyncHandler(async (req, res) => {
  const layout = await checkLayoutWrite(req, res);
  if (!layout) return;
  const zone = await db.prepare('SELECT * FROM layout_zones WHERE id = ? AND layout_id = ?').get(req.params.zoneId, req.params.id);
  if (!zone) return res.status(404).json({ error: 'Zone not found' });
  const problem = checkFields(req.body, ZONE_RULES, zone);
  if (problem) return res.status(400).json({ error: problem });

  const fields = ['name', 'x_percent', 'y_percent', 'width_percent', 'height_percent', 'z_index', 'zone_type', 'fit_mode', 'background_color', 'sort_order'];
  const updates = [];
  const values = [];
  fields.forEach(f => {
    if (req.body[f] !== undefined) { updates.push(`${f} = ?`); values.push(req.body[f]); }
  });

  if (updates.length > 0) {
    values.push(req.params.zoneId);
    await db.prepare(`UPDATE layout_zones SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    // Ref 46: setting a zone's fit makes it count (see PUT /:id).
    await db.prepare(`UPDATE layouts SET ${req.body.fit_mode !== undefined ? 'use_zone_fit = 1, ' : ''}updated_at = UNIX_TIMESTAMP() WHERE id = ?`).run(req.params.id);
  }

  const updated = await db.prepare('SELECT * FROM layout_zones WHERE id = ?').get(req.params.zoneId);
  res.json(updated);
}));

// Delete zone
router.delete('/:id/zones/:zoneId', asyncHandler(async (req, res) => {
  const layout = await checkLayoutWrite(req, res);
  if (!layout) return;
  let removedSchedules = [];
  const txn = db.transaction(async (tx) => {
    const zone = await tx.prepare('SELECT id FROM layout_zones WHERE id = ? AND layout_id = ? FOR UPDATE').get(req.params.zoneId, req.params.id);
    removedSchedules = zone ? await removeZones(tx, [zone.id], req.query.confirmed_schedules) : [];
    await tx.prepare('UPDATE layouts SET updated_at = UNIX_TIMESTAMP() WHERE id = ?').run(req.params.id);
  });
  if (!await saveZones(res, txn)) return;
  for (const s of removedSchedules) void reevaluateSchedule(s.id, [s]);
  res.json({ success: true });
}));

// Duplicate layout (for using templates). Source needs read-access only;
// destination lands in the caller's current workspace.
router.post('/:id/duplicate', asyncHandler(async (req, res) => {
  if (!req.workspaceId) return res.status(403).json({ error: 'No workspace context. Switch to a workspace before duplicating a layout.' });
  // The copy is CREATED in the caller's workspace, so this is a write there - the
  // same viewer guard as POST / (create). The source only needs read access
  // (checkLayoutRead): "Use template" duplicates a platform template, which
  // checkLayoutWrite would reserve for platform admins.
  if (!can(req, 'layouts.edit')) {
    return res.status(403).json({ error: 'Read-only access' });
  }
  const source = await checkLayoutRead(req, res);
  if (!source) return;
  const problem = checkFields(req.body, { name: orEmpty(text()) });
  if (problem) return res.status(400).json({ error: problem });

  const newId = uuidv4();
  const name = req.body.name || `${source.name} (Copy)`;

  // use_zone_fit is copied so the copy looks like the original (Ref 46).
  await db.prepare('INSERT INTO layouts (id, user_id, workspace_id, name, width, height, use_zone_fit) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(newId, req.user.id, req.workspaceId, name, source.width, source.height, source.use_zone_fit);

  // Copy zones, keeping an old->new zone-id map. The copy gets fresh zone ids, so any
  // playlist_items still pointing at the SOURCE zones would be orphaned if a device is
  // moved onto this copy. We return the map (zone_id_map) so a follow-up remap can run.
  // NOTE for review: we intentionally do NOT auto-rewrite playlist_items.zone_id here —
  // the source layout's own assignments must keep pointing at the source. A safe remap is
  // a scoped op ("migrate playlist P from layout A to its copy B"), best done explicitly;
  // see find-orphan-zone-items.js + the player fallback, which already de-risk the runtime.
  const zones = await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ?').all(req.params.id);
  const stmt = db.prepare(`
    INSERT INTO layout_zones (id, layout_id, name, x_percent, y_percent, width_percent, height_percent, z_index, zone_type, fit_mode, background_color, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const zone_id_map = {};
  for (const z of zones) {
    const nz = uuidv4();
    zone_id_map[z.id] = nz;
    await stmt.run(nz, newId, z.name, z.x_percent, z.y_percent, z.width_percent, z.height_percent,
      z.z_index, z.zone_type, z.fit_mode, z.background_color, z.sort_order);
  }

  const layout = await db.prepare('SELECT * FROM layouts WHERE id = ?').get(newId);
  layout.zones = await db.prepare('SELECT * FROM layout_zones WHERE layout_id = ? ORDER BY sort_order').all(newId);
  res.status(201).json({ ...layout, zone_id_map });
}));

// Assign layout to device.
// Phase 2.2h: closes a pre-existing cross-tenant leak. Today the route only
// gated by device-ownership and didn't verify the layout_id at all, so any
// caller with write access to a device could assign another workspace's
// layout to it - the player would then render foreign zones/dimensions.
//
// New rules:
//   1. Caller must have write access to the DEVICE's workspace.
//   2. The layout must be either a template (is_template=1) or live in the
//      same workspace as the device.
router.put('/device/:deviceId', asyncHandler(async (req, res) => {
  const device = await db.prepare('SELECT user_id, workspace_id FROM devices WHERE id = ?').get(req.params.deviceId);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  if (!device.workspace_id) return res.status(403).json({ error: 'Device not assigned to a workspace' });

  const deviceWs = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(device.workspace_id);
  const ctx = deviceWs && await accessContext(req.user.id, req.user.role, deviceWs);
  if (!ctx) return res.status(403).json({ error: 'Access denied' });
  if (!can(ctx, 'devices.assign')) {
    return res.status(403).json({ error: 'Read-only access' });
  }

  const { layout_id } = req.body;
  if (layout_id) {
    const layout = await db.prepare('SELECT is_template, workspace_id FROM layouts WHERE id = ?').get(layout_id);
    if (!layout) return res.status(400).json({ error: 'Invalid layout_id' });
    // Layout must be a template, or live in the device's workspace.
    if (!layout.is_template && layout.workspace_id !== device.workspace_id) {
      return res.status(403).json({ error: 'Layout is not in this device\'s workspace and is not a template' });
    }
  }

  const { held } = await assignDevice(req.params.deviceId, { layout_id: layout_id || null });
  res.json({ success: true, held_by_schedule: held });
}));

module.exports = router;

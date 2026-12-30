#!/usr/bin/env node
'use strict';
// Sets workspace_id on schedules, video walls and alert settings that have none. An import or
// the deletion of a group could leave them without one; no workspace shows such a row.
//
// Usage (from server/):
//   node --env-file=.env scripts/set-missing-workspaces.js           Dry run: only counts.
//   node --env-file=.env scripts/set-missing-workspaces.js --yes     Writes. Make a backup first.
//
// A row is only changed when its workspace is certain:
//   schedules      the workspace of the display or group it belongs to
//   video_walls    the one workspace of all its displays
//   alert_configs  the only workspace its owner is a member of (and the owner has no wider role)
// and only when everything else the row points at is in that workspace or shared with all.
// All other rows are listed with the reason and stay as they are. Safe to run again.

const REFS = {
  schedules: [['device_id', 'devices'], ['group_id', 'device_groups'], ['content_id', 'content'], ['widget_id', 'widgets'], ['layout_id', 'layouts'], ['playlist_id', 'playlists']],
  video_walls: [['leader_device_id', 'devices'], ['content_id', 'content'], ['playlist_id', 'playlists']],
  alert_configs: [],
};

const only = (rows) => {
  const ids = [...new Set(rows.map((r) => r.workspace_id))];
  return ids.length === 1 && ids[0] ? ids[0] : null;
};

const OWNER_WORKSPACE = {
  async schedules(db, row) {
    const table = row.device_id ? 'devices' : 'device_groups';
    const id = only(await db.prepare(`SELECT workspace_id FROM ${table} WHERE id = ?`).all(row.device_id || row.group_id));
    return id ? { id } : { why: 'its display or group has no workspace' };
  },
  async video_walls(db, row) {
    const id = only(await db.prepare('SELECT d.workspace_id FROM video_wall_devices w JOIN devices d ON d.id = w.device_id WHERE w.wall_id = ?').all(row.id));
    return id ? { id } : { why: 'it has no displays, or they are not in one workspace' };
  },
  async alert_configs(db, row) {
    const wider = await db.prepare(`
      SELECT 1 AS x FROM users WHERE id = ? AND role <> 'user'
      UNION SELECT 1 FROM organization_members WHERE user_id = ? LIMIT 1`).get(row.user_id, row.user_id);
    const id = wider ? null : only(await db.prepare('SELECT workspace_id FROM workspace_members WHERE user_id = ?').all(row.user_id));
    return id ? { id } : { why: 'its owner can use more than one workspace, or none' };
  },
};

async function workspaceFor(db, table, row) {
  const owner = await OWNER_WORKSPACE[table](db, row);
  if (!owner.id) return owner;
  for (const [column, refTable] of REFS[table]) {
    if (!row[column]) continue;
    const ref = await db.prepare(`SELECT workspace_id FROM ${refTable} WHERE id = ?`).get(row[column]);
    if (ref && ref.workspace_id && ref.workspace_id !== owner.id) return { why: `its ${column} is in another workspace` };
  }
  return owner;
}

// Returns { table: { missing, certain, changed, unclear: { reason: [ids] } } }.
async function setMissingWorkspaces(db, { write }) {
  const result = {};
  for (const table of Object.keys(REFS)) {
    const rows = await db.prepare(`SELECT * FROM ${table} WHERE workspace_id IS NULL ORDER BY id`).all();
    const r = result[table] = { missing: rows.length, certain: 0, changed: 0, unclear: {} };
    for (const row of rows) {
      const { id, why } = await workspaceFor(db, table, row);
      if (!id) { (r.unclear[why] ||= []).push(row.id); continue; }
      r.certain++;
      if (write) r.changed += (await db.prepare(`UPDATE ${table} SET workspace_id = ? WHERE id = ? AND workspace_id IS NULL`).run(id, row.id)).changes;
    }
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--yes' && a !== '--dry-run');
  if (unknown.length) { console.error(`Unknown option: ${unknown.join(' ')}`); process.exit(1); }
  const write = args.includes('--yes') && !args.includes('--dry-run');
  const config = require('../config');
  const { db } = require('../db/database');
  try {
    console.log(`Database: ${config.mysqlDatabase} (${write ? 'WRITING' : 'dry run, nothing is changed'})`);
    for (const [table, r] of Object.entries(await setMissingWorkspaces(db, { write }))) {
      console.log(`${table}: ${r.missing} without a workspace, ${r.certain} certain${write ? `, ${r.changed} changed` : ''}`);
      for (const [why, ids] of Object.entries(r.unclear)) console.log(`  ${ids.length} left as is, ${why}: ${ids.join(', ')}`);
    }
  } finally {
    await db.close();
  }
}

module.exports = { setMissingWorkspaces };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

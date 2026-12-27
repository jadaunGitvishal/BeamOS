'use strict';

// Scheduled playlists and layouts, saved so they survive a restart.
//
// While a schedule overrides a display's playlist or layout, schedule_overrides holds
// one row for that display: the playlist and layout to return to (original_*) and what
// the schedule put on the display (applied_*, null = that field is not overridden).
// The scheduler (services/scheduler.js) writes the row in the same transaction that
// changes the display and deletes it in the transaction that reverts it, so a restart,
// a deleted/disabled/edited schedule or a display that was offline at the end time
// all end up back on the right playlist and layout.

const { db } = require('../db/database');

const FIELDS = ['playlist_id', 'layout_id'];

const same = (a, b) => (a ?? null) === (b ?? null);

// What the display should show now. Pure: no DB access.
//   device: { playlist_id, layout_id }  - current values on the display row
//   row:    schedule_overrides row or null
//   active: the schedule active now or null (only its playlist_id/layout_id count)
// Returns null when there is nothing to do (no row and no schedule to apply), else
//   { original, applied, scheduleId } where `applied` is null when the row should go
//   (the display returns to `original`). The display's wanted values are
//   applied[f] ?? original[f] - see wantedValues().
//
// Changes made to the display by a path that did not go through assignDevice() are
// taken as the user's choice and become the value to return to:
//   - a field the schedule overrides: the display no longer shows what the schedule
//     applied, and is not empty (empty = the applied playlist was deleted);
//   - a field the schedule does not override: the display differs from `original`.
function planScheduleState(device, row, active) {
  const target = active && (active.playlist_id || active.layout_id) ? active : null;
  if (!row && !target) return null;

  const original = {};
  for (const f of FIELDS) {
    const cur = device[f] ?? null;
    if (!row) { original[f] = cur; continue; }
    const applied = row[`applied_${f}`] ?? null;
    const saved = row[`original_${f}`] ?? null;
    if (applied !== null) original[f] = (cur !== null && cur !== applied) ? cur : saved;
    else original[f] = same(cur, saved) ? saved : cur;
  }

  if (!target) return { original, applied: null, scheduleId: null };
  const applied = {};
  for (const f of FIELDS) applied[f] = target[f] || null;
  return { original, applied, scheduleId: target.id };
}

function wantedValues(plan) {
  const out = {};
  for (const f of FIELDS) out[f] = (plan.applied && plan.applied[f]) || plan.original[f] || null;
  return out;
}

// A user's playlist/layout choice for one display, made inside the caller's
// transaction `tx`. Where a schedule overrides that field the choice is saved as the
// one to return to and the schedule keeps playing until it ends; otherwise it is
// written to the display (and, under a schedule, saved as the one to return to too).
// `fields`: { playlist_id?, layout_id? }; undefined = leave alone, null/'' = none.
// Returns { held: [...fields kept by a schedule] }.
// Locks the device row first, as the scheduler does; that serializes every change to
// the display's override row.
async function assignDeviceTx(tx, deviceId, fields) {
  const device = await tx.prepare('SELECT id FROM devices WHERE id = ? FOR UPDATE').get(deviceId);
  if (!device) return { held: [] };
  const row = await tx.prepare('SELECT * FROM schedule_overrides WHERE device_id = ?').get(deviceId);
  const set = [], vals = [], rowSet = [], rowVals = [], held = [];
  for (const f of FIELDS) {
    if (fields[f] === undefined) continue;
    const v = fields[f] || null;
    if (row) { rowSet.push(`original_${f} = ?`); rowVals.push(v); }
    if (row && row[`applied_${f}`]) { held.push(f); continue; }
    set.push(`${f} = ?`); vals.push(v);
  }
  if (set.length) {
    await tx.prepare(`UPDATE devices SET ${set.join(', ')}, updated_at = UNIX_TIMESTAMP() WHERE id = ?`).run(...vals, deviceId);
  }
  if (rowSet.length) {
    await tx.prepare(`UPDATE schedule_overrides SET ${rowSet.join(', ')}, updated_at = UNIX_TIMESTAMP() WHERE device_id = ?`)
      .run(...rowVals, deviceId);
  }
  return { held };
}

// Same, in its own transaction.
function assignDevice(deviceId, fields) {
  return db.transaction((tx) => assignDeviceTx(tx, deviceId, fields))();
}

module.exports = { FIELDS, planScheduleState, wantedValues, assignDeviceTx, assignDevice };

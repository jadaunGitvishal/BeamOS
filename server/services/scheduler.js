const { db } = require('../db/database');
const { _localParts } = require('../lib/schedule-eval');
const { displayZone } = require('../lib/schedule-window');
const { planScheduleState, wantedValues } = require('../lib/schedule-overrides');

let io = null;

function startScheduler(socketIo) {
  io = socketIo;
  // Check schedules every 60 seconds. evaluateSchedules is async; setInterval doesn't
  // await it, so .catch() prevents a rejection from becoming an unhandled rejection
  // (server.js's crash handler treats that as fatal).
  setInterval(() => { evaluateSchedules().catch((e) => console.error('[scheduler] tick failed:', e.message)); }, 60000);
  console.log('Scheduler service started');
}

// Each display under a schedule has a schedule_overrides row holding the playlist and
// layout to return to (lib/schedule-overrides.js). It is written in the same
// transaction that applies the schedule and deleted in the one that reverts it, so a
// restart in the middle of a schedule still returns the display afterwards.

const SCHEDULES_FOR_DEVICE = `
  SELECT s.*
  FROM schedules s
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

// Online displays, plus any display still holding a saved playlist/layout - one that
// was offline when its schedule ended is reverted too (the update is queued for it).
async function devicesToEvaluate() {
  const rows = await db.prepare(`
    SELECT id FROM devices WHERE status = 'online'
    UNION
    SELECT device_id AS id FROM schedule_overrides
  `).all();
  return rows.map((r) => r.id);
}

async function evaluateSchedules(opts = {}) {
  const deviceNs = io?.of('/device');
  const push = opts.push || (deviceNs && ((id) => pushPlaylistToDevice(id, deviceNs)));
  if (!push) return;
  const now = opts.now || new Date();
  const ids = opts.deviceIds || await devicesToEvaluate();
  for (const id of ids) {
    try {
      await evaluateDevice(id, { now, push });
    } catch (e) {
      console.error(`[scheduler] device ${id}: ${e.message}`);
    }
  }
}

// One display, in one transaction: lock the display row, read its saved state and
// schedules, then write the display and the saved state together. Every writer of a
// schedule_overrides row locks its device row first, so the override row needs no lock. Pushes the new
// playlist after the commit when the display changed. Returns true when it changed.
async function evaluateDevice(deviceId, { now = new Date(), push } = {}) {
  const changed = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    const device = await tx.prepare('SELECT * FROM devices WHERE id = ? FOR UPDATE').get(deviceId);
    if (!device) return false;
    const row = await tx.prepare('SELECT * FROM schedule_overrides WHERE device_id = ?').get(deviceId);
    const schedules = await tx.prepare(SCHEDULES_FOR_DEVICE).all(deviceId, deviceId);
    // Only schedules that set a playlist or layout count: one with neither (content- or
    // widget-only) changes nothing here and must not block a lower-priority schedule.
    const active = schedules.find((s) => (s.playlist_id || s.layout_id) && isScheduleActiveNow(s, now, deviceTz(device))) || null;

    const plan = planScheduleState(device, row, active);
    if (!plan) return false;

    // A playlist or layout to return to that was deleted meanwhile: return to none.
    if (plan.original.playlist_id && !(await tx.prepare('SELECT id FROM playlists WHERE id = ?').get(plan.original.playlist_id))) {
      plan.original.playlist_id = null;
    }
    if (plan.original.layout_id && !(await tx.prepare('SELECT id FROM layouts WHERE id = ?').get(plan.original.layout_id))) {
      plan.original.layout_id = null;
    }

    const want = wantedValues(plan);
    const differs = (want.playlist_id !== (device.playlist_id ?? null)) || (want.layout_id !== (device.layout_id ?? null));
    if (differs) {
      await tx.prepare('UPDATE devices SET playlist_id = ?, layout_id = ? WHERE id = ?')
        .run(want.playlist_id, want.layout_id, deviceId);
    }

    if (plan.applied) {
      await tx.prepare(`
        INSERT INTO schedule_overrides
          (device_id, schedule_id, original_playlist_id, original_layout_id, applied_playlist_id, applied_layout_id)
        VALUES (?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          schedule_id = VALUES(schedule_id),
          original_playlist_id = VALUES(original_playlist_id),
          original_layout_id = VALUES(original_layout_id),
          applied_playlist_id = VALUES(applied_playlist_id),
          applied_layout_id = VALUES(applied_layout_id),
          updated_at = UNIX_TIMESTAMP()
      `).run(deviceId, plan.scheduleId, plan.original.playlist_id, plan.original.layout_id,
        plan.applied.playlist_id, plan.applied.layout_id);
    } else if (row) {
      await tx.prepare('DELETE FROM schedule_overrides WHERE device_id = ?').run(deviceId);
    }
    return differs;
  })());

  if (changed && push) await push(deviceId);
  return changed;
}

// After a schedule is created, edited, disabled or deleted: re-check the displays it
// targets (before and after the change) and any display it currently overrides,
// without waiting for the next tick. Best effort - the tick catches anything missed.
async function reevaluateSchedule(scheduleId, targets = []) {
  if (!io) return;
  try {
    const ids = new Set();
    for (const t of targets) {
      if (!t) continue;
      if (t.device_id) ids.add(t.device_id);
      if (t.group_id) {
        const members = await db.prepare('SELECT device_id FROM device_group_members WHERE group_id = ?').all(t.group_id);
        for (const m of members) ids.add(m.device_id);
      }
    }
    const held = await db.prepare('SELECT device_id FROM schedule_overrides WHERE schedule_id = ?').all(scheduleId);
    for (const h of held) ids.add(h.device_id);
    if (!ids.size) return;
    const online = await devicesToEvaluate();
    const keep = new Set(online);
    await evaluateSchedules({ deviceIds: [...ids].filter((id) => keep.has(id)) });
  } catch (e) {
    console.error(`[scheduler] re-check after schedule ${scheduleId} changed failed: ${e.message}`);
  }
}

// #74/#75 Part B: device-level schedules are evaluated in the DEVICE's effective
// timezone, not the server's. We reuse the canonical UTC->local conversion
// (_localParts from schedule-eval.js) - no second conversion path. start_time/end_time
// are stored as device-local wall-clock datetimes, so we compare them to a device-local
// "now". tz === null (no override AND no reported zone) falls back to the server clock,
// preserving the pre-existing behaviour for un-migrated / non-reporting devices.
// Same rule as the one-off "already ended" check on create (lib/schedule-window.js).
function deviceTz(device) {
  return displayZone(device);
}

function localStamp(parts) {
  const p2 = (n) => (n < 10 ? '0' : '') + n;
  const hh = Math.floor(parts.min / 60), mm = parts.min % 60;
  return `${parts.y}-${p2(parts.mo)}-${p2(parts.day)}T${p2(hh)}:${p2(mm)}`;
}

function isScheduleActiveNow(schedule, now, tz) {
  const L = _localParts(now, tz);
  const nowStamp = localStamp(L);                   // device-local "YYYY-MM-DDTHH:MM"
  const startStamp = String(schedule.start_time).slice(0, 16);
  const endStamp = String(schedule.end_time).slice(0, 16);

  if (!schedule.recurrence) {
    return nowStamp >= startStamp && nowStamp <= endStamp;
  }

  const rule = parseSimpleRRule(schedule.recurrence);
  if (!rule) return nowStamp >= startStamp && nowStamp <= endStamp;

  // Day-of-week in the device's local zone.
  if (rule.byDay && !rule.byDay.includes(L.dow)) return false;

  // Time-of-day window in the device's local zone (HH:MM string compare).
  const nowHM = nowStamp.slice(11), startHM = startStamp.slice(11), endHM = endStamp.slice(11);
  return nowHM >= startHM && nowHM <= endHM;
}

function parseSimpleRRule(rrule) {
  if (!rrule) return null;
  const parts = rrule.split(';');
  const rule = {};
  const dayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
  for (const part of parts) {
    const [key, val] = part.split('=');
    if (key === 'FREQ') rule.freq = val;
    if (key === 'BYDAY') rule.byDay = val.split(',').map(d => dayMap[d]).filter(d => d !== undefined);
    if (key === 'INTERVAL') rule.interval = parseInt(val);
  }
  return rule;
}

async function pushPlaylistToDevice(deviceId, deviceNs) {
  // Use the single-source buildPlaylistPayload from deviceSocket
  const { buildPlaylistPayload } = require('../ws/deviceSocket');
  const commandQueue = require('../lib/command-queue');
  await commandQueue.queueOrEmitPlaylistUpdate(deviceNs, deviceId, buildPlaylistPayload);
}

// _isScheduleActiveNow, _evaluateDevice, _devicesToEvaluate: exported for tests only.
module.exports = {
  startScheduler, pushPlaylistToDevice, evaluateSchedules, reevaluateSchedule,
  _isScheduleActiveNow: isScheduleActiveNow, _evaluateDevice: evaluateDevice, _devicesToEvaluate: devicesToEvaluate,
};

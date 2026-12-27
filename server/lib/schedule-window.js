'use strict';

// Is a schedule's time window one the scheduler can ever match?
//
// services/scheduler.js isScheduleActiveNow compares "YYYY-MM-DDTHH:MM" stamps (the
// first 16 characters of start_time / end_time):
//   - one-off schedule (no recurrence): active while start <= now <= end, so an end
//     at or before the start never matches;
//   - repeating schedule: only the time of day is compared (start HH:MM <= now <= end
//     HH:MM), so an end time of day at or before the start's never matches either -
//     a repeating window can't cross midnight.
// The same rule is applied on create and update (routes/schedules.js), to the final
// values a row would have. Existing rows are not touched.

const STAMP_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/;

// Returns null when the window is usable, else { error, code } for a 400.
function scheduleWindowError({ start_time, end_time, recurrence }) {
  const s = STAMP_RE.exec(String(start_time ?? ''));
  const e = STAMP_RE.exec(String(end_time ?? ''));
  if (!s || !e) {
    return { code: 'SCHEDULE_TIME_INVALID', error: 'start_time and end_time must be date-times like 2026-01-31T09:00' };
  }
  const start = `${s[1]}T${s[2]}`, end = `${e[1]}T${e[2]}`;
  if (end <= start) {
    return { code: 'SCHEDULE_END_NOT_AFTER_START', error: 'The end time must be after the start time.' };
  }
  if (recurrence && e[2] <= s[2]) {
    return {
      code: 'SCHEDULE_END_NOT_AFTER_START',
      error: 'For a repeating schedule the end time must be later in the day than the start time (a repeating schedule cannot run past midnight).',
    };
  }
  return null;
}

// Playlist item time blocks (lib/schedule-eval.js): the window is [start, end), with
// "24:00" as the end of the day, and start > end means it runs past midnight (an
// overnight block, which is fine). Two shapes are accepted by format but never play:
//   - start equal to end: an empty window;
//   - an end date before the start date (both inclusive).
// Call after the format checks. Returns null or { error, code } for a 400.
function itemBlockWindowError({ start, end, start_date, end_date }) {
  if (start === end) {
    return {
      code: 'ITEM_BLOCK_START_EQUALS_END',
      error: 'start and end are the same time, so the block would never play. For the whole day use start 00:00 and end 24:00.',
    };
  }
  if (start_date && end_date && end_date < start_date) {
    return {
      code: 'ITEM_BLOCK_END_DATE_BEFORE_START',
      error: 'end_date is before start_date, so the block would never play.',
    };
  }
  return null;
}

// The time zone a display's schedules run in: its timezone override (anything but 'UTC'),
// else the zone it reports, else null (the server clock). services/scheduler.js uses this
// same rule to evaluate schedules.
function displayZone(device) {
  if (!device) return null;
  const override = (device.timezone && device.timezone !== 'UTC') ? device.timezone : null;
  return override || device.reported_timezone || null;
}

// "YYYY-MM-DDTHH:MM" for `now` in `tz` (null = the server's own clock).
function localStamp(now, tz) {
  const { _localParts } = require('./schedule-eval');
  const L = _localParts(now, tz);
  const p2 = (n) => (n < 10 ? '0' : '') + n;
  return `${L.y}-${p2(L.mo)}-${p2(L.day)}T${p2(Math.floor(L.min / 60))}:${p2(L.min % 60)}`;
}

// A NEW one-off schedule (no recurrence) that has already ended. Schedule times are the
// display's local wall-clock time and every display judges them in its own zone, so the
// schedule has ended only when its end is past on EVERY display it targets: a group with
// displays in different zones is accepted while the end is still ahead in any of them
// (the displays where it has ended simply never show it). zones = the target displays'
// zones (displayZone); null or no displays = the server clock. Repeating schedules are not
// checked here. Returns null or { error, code } for a 400.
function oneOffEndedError({ end_time, recurrence }, zones, now = new Date()) {
  if (recurrence) return null;
  const e = STAMP_RE.exec(String(end_time ?? ''));
  if (!e) return null;
  const end = `${e[1]}T${e[2]}`;
  const list = Array.isArray(zones) && zones.length ? zones : [null];
  if (list.some((tz) => localStamp(now, tz) <= end)) return null;
  return {
    code: 'SCHEDULE_ALREADY_ENDED',
    error: list.length > 1
      ? "This one-off schedule has already ended on every display in the group (times are each display's local time). Pick a later date or time."
      : "This one-off schedule has already ended (times are the display's local time). Pick a later date or time.",
  };
}

module.exports = { scheduleWindowError, itemBlockWindowError, oneOffEndedError, displayZone, localStamp };

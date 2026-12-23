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

module.exports = { scheduleWindowError, itemBlockWindowError };

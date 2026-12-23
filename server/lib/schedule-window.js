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

module.exports = { scheduleWindowError };

// Schedule form dates (frontend/js/views/schedule.js). Pure, so the Node tests can
// check them with a fixed clock and time zone.
//
// A schedule's start_time/end_time are wall-clock date-times ("YYYY-MM-DDTHH:MM:SS")
// that each display reads in its own time zone. A "No repeat" schedule runs on the date
// chosen in the form; a repeating one only uses the time of day (and weekday), so its
// date part is saved as before.

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date on this computer's clock (local), never the UTC date. */
export function localDateString(now = new Date()) {
  const p2 = (n) => (n < 10 ? '0' : '') + n;
  return `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
}

/** The date a saved schedule is on ("YYYY-MM-DD" from its start_time), or null. */
export function savedDate(startTime) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(startTime ?? ''));
  return m ? m[1] : null;
}

/**
 * The date to show in the form's date field: the schedule's saved date when editing,
 * today's local date for a new schedule (or a saved one without a readable date).
 */
export function initialDate(editingStartTime, now = new Date()) {
  return savedDate(editingStartTime) || localDateString(now);
}

/**
 * The date to show when the user switches a schedule to "No repeat": a repeating
 * schedule's saved date is usually long past, so a date before today (or no valid
 * date) becomes today's local date; today or later is kept.
 */
export function dateForNoRepeat(dateField, now = new Date()) {
  const today = localDateString(now);
  const d = String(dateField ?? '');
  return DAY_RE.test(d) && d >= today ? d : today;
}

/**
 * The date part to save start_time/end_time on.
 *  - No repeat: the date in the form (null when it isn't a valid date: the form says so).
 *  - Repeating: unchanged from before this field existed (the UTC date, as it was).
 */
export function dayToSave({ repeat, dateField, now = new Date() }) {
  if (!repeat) return DAY_RE.test(String(dateField ?? '')) ? dateField : null;
  return now.toISOString().split('T')[0];
}

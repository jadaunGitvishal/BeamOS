'use strict';

// PR B: the schedule form's date for "No repeat" schedules
// (frontend/js/components/schedule-date.js, used by frontend/js/views/schedule.js).
// Runs the browser module in Node with a fixed clock and the process time zone set to
// India (02:00 IST) and to New York.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

let mod;
const ORIGINAL_TZ = process.env.TZ;
test.before(async () => {
  mod = await import(pathToFileURL(path.join(__dirname, '../../frontend/js/components/schedule-date.js')).href);
});
test.after(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ;
});

// 02:00 IST on 28 Dec 2026 = 20:30 UTC on 27 Dec.
const AT_0200_IST = new Date(Date.UTC(2026, 11, 27, 20, 30));

test('a new schedule defaults to the local date, not the UTC date (02:00 IST)', () => {
  process.env.TZ = 'Asia/Kolkata';
  assert.equal(AT_0200_IST.toISOString().slice(0, 10), '2026-12-27', 'the UTC date is still the 27th');
  assert.equal(mod.localDateString(AT_0200_IST), '2026-12-28');
  assert.equal(mod.initialDate(null, AT_0200_IST), '2026-12-28');
});

test('on a computer in another time zone, its own local date', () => {
  process.env.TZ = 'America/New_York';
  assert.equal(mod.localDateString(AT_0200_IST), '2026-12-27'); // 15:30 on the 27th there
  process.env.TZ = 'Asia/Tokyo';
  assert.equal(mod.localDateString(AT_0200_IST), '2026-12-28'); // 05:30 on the 28th there
});

test('editing keeps the saved date unless the user changes it', () => {
  process.env.TZ = 'Asia/Kolkata';
  assert.equal(mod.initialDate('2027-01-15T09:00:00', AT_0200_IST), '2027-01-15');
  assert.equal(mod.initialDate('2026-12-01 18:00:00', AT_0200_IST), '2026-12-01', 'a past saved date is kept too');
  // Saving an unchanged no-repeat form uses the field's value: the saved date.
  assert.equal(mod.dayToSave({ repeat: null, dateField: '2027-01-15', now: AT_0200_IST }), '2027-01-15');
  // A changed date is saved.
  assert.equal(mod.dayToSave({ repeat: '', dateField: '2027-02-01', now: AT_0200_IST }), '2027-02-01');
  // No readable saved date: today's local date.
  assert.equal(mod.initialDate('', AT_0200_IST), '2026-12-28');
});

test('a missing or bad date is refused for a no-repeat schedule', () => {
  for (const v of ['', null, undefined, '28/12/2026', '2026-12-28T09:00']) {
    assert.equal(mod.dayToSave({ repeat: null, dateField: v, now: AT_0200_IST }), null, String(v));
  }
});

test('repeating schedules save their date exactly as before (the date field is ignored)', () => {
  process.env.TZ = 'Asia/Kolkata';
  for (const repeat of ['FREQ=DAILY', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'FREQ=WEEKLY']) {
    assert.equal(mod.dayToSave({ repeat, dateField: '2030-05-05', now: AT_0200_IST }), new Date(AT_0200_IST).toISOString().split('T')[0]);
  }
});

test('the form shows the date field for "No repeat" and saves with it', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../frontend/js/views/schedule.js'), 'utf8');
  assert.match(src, /<input type="date" id="schedDate"/);
  assert.match(src, /schedDateGroup'\)\.style\.display = document\.getElementById\('schedRepeat'\)\.value \? 'none' : ''/);
  assert.match(src, /initialDate\(ev\.start_time\)/);
  assert.match(src, /initialDate\(null\)/);
  assert.match(src, /start_time: `\$\{day\}T\$\{startTime\}:00`/);
  assert.doesNotMatch(src, /new Date\(\)\.toISOString\(\)\.split\('T'\)\[0\]/, 'the view no longer builds the date from UTC itself');
  for (const lang of ['en', 'de', 'es', 'fr', 'it', 'pt']) {
    const l = fs.readFileSync(path.join(__dirname, `../../frontend/js/i18n/${lang}.js`), 'utf8');
    for (const k of ['schedule.date', 'schedule.date_hint', 'schedule.error.date_required']) {
      assert.ok(l.includes(`'${k}'`) || l.includes(`"${k}"`), `${lang} has ${k}`);
    }
  }
});

test('changing a repeating schedule to "No repeat": a past saved date becomes today', () => {
  process.env.TZ = 'Asia/Kolkata';
  // 02:00 IST on the 28th: "today" is the local date, not the UTC 27th.
  assert.equal(mod.dateForNoRepeat('2026-03-02', AT_0200_IST), '2026-12-28', 'a repeating schedule saved in March');
  assert.equal(mod.dateForNoRepeat('2026-12-27', AT_0200_IST), '2026-12-28', 'yesterday (the UTC date) is in the past');
  assert.equal(mod.dateForNoRepeat('2026-12-28', AT_0200_IST), '2026-12-28', 'today is kept');
  assert.equal(mod.dateForNoRepeat('2027-01-15', AT_0200_IST), '2027-01-15', 'a future date is kept');
  assert.equal(mod.dateForNoRepeat('', AT_0200_IST), '2026-12-28', 'no date: today');
  assert.equal(mod.dateForNoRepeat('not-a-date', AT_0200_IST), '2026-12-28');

  const src = fs.readFileSync(path.join(__dirname, '../../frontend/js/views/schedule.js'), 'utf8');
  assert.match(src, /dateEl\.value = dateForNoRepeat\(dateEl\.value\)/, 'the repeat selector applies it when set to "No repeat"');
});

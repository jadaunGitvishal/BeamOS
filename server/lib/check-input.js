'use strict';

// Checks the values of a create or update request before anything is written, so a wrong
// value is refused with a message instead of being cut, turned into 0 or stored as text
// (MySQL without strict mode does that silently).
//
//   const problem = checkFields(req.body, { name: text(), grid_cols: whole(1, 100) }, wall);
//   if (problem) return res.status(400).json({ error: problem });
//
// Only fields that were sent are checked. With `stored` (the row being changed), a value
// that is stored already passes, so an old value never blocks saving something else.

// Text of at most `max` characters, counted as MySQL counts them (an emoji is one).
const text = (max = 255) => (v) => {
  if (typeof v !== 'string') return 'must be text';
  return [...v].length > max ? `is too long (at most ${max} characters)` : null;
};

// A number may also come as text ("12"), as before.
const toNumber = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);

const whole = (min, max) => (v) => {
  const n = toNumber(v);
  return Number.isInteger(n) && n >= min && n <= max ? null : `must be a whole number from ${min} to ${max}`;
};
const number = (min, max) => (v) => {
  const n = toNumber(v);
  return Number.isFinite(n) && n >= min && n <= max ? null : `must be a number from ${min} to ${max}`;
};
const numberAbove0 = (max) => (v) => {
  const n = toNumber(v);
  return n > 0 && n <= max ? null : `must be a number above 0 and at most ${max}`;
};
const oneOf = (list) => (v) => (list.includes(v) ? null : `must be one of: ${list.join(', ')}`);
const object = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? null : 'must be an object');

// For a field that may be left empty: null and '' pass.
const orEmpty = (rule) => (v) => (v === null || v === '' ? null : rule(v));
// The same rules for a new row, where an empty field gets its default.
const forNew = (rules) => Object.fromEntries(Object.entries(rules).map(([field, rule]) => [field, orEmpty(rule)]));

// The first problem as "<field> <problem>", or null.
function checkFields(body, rules, stored) {
  for (const [field, rule] of Object.entries(rules)) {
    const v = body[field];
    if (v === undefined || (stored && v === stored[field])) continue;
    const problem = rule(v);
    if (problem) return `${field} ${problem}`;
  }
  return null;
}

module.exports = { text, whole, number, numberAbove0, oneOf, object, orEmpty, forNew, checkFields };

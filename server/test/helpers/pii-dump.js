'use strict';

// A full mysqldump of a database, made by scripts/backup-mysql.js, and a search in it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { FIELDS } = require('../../lib/pii-fields');

async function dumpText(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-dump-'));
  try {
    const file = path.join(dir, 'dump.sql.gz');
    await require('../../scripts/backup-mysql').backupDatabase(config, file);
    return zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Which of `values` are in which table, in any letter case: { table: [values] }. Encrypted
// values and lookup codes are taken out first: random text can contain a short name.
function findInDump(dump, values) {
  const found = {}, rows = {};
  for (const m of dump.matchAll(/^INSERT INTO `(\w+)` .*$/gm)) rows[m[1]] = (rows[m[1]] || '') + m[0];
  for (const [table, text] of Object.entries(rows)) {
    const plain = text.replace(/v1:[\w-]+:[\w-]+/g, '').replace(/'[0-9a-f]{64}'/g, '').toLowerCase();
    const hits = values.filter((v) => plain.includes(v.toLowerCase()));
    if (hits.length) found[table] = hits;
  }
  return { found, tables: Object.keys(rows) };
}

const PII_TABLES = Object.keys(FIELDS);

module.exports = { dumpText, findInDump, PII_TABLES };

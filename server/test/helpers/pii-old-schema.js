'use strict';

// The tables with personal data as they were before scripts/remove-readable-pii.js: readable
// columns with their unique keys. For tests that convert such a database.

const { FIELDS, copyColumns } = require('../../lib/pii-fields');

const READABLE = {
  users: "ADD COLUMN email VARCHAR(255) NOT NULL UNIQUE, ADD COLUMN name VARCHAR(255) NOT NULL DEFAULT '', ADD COLUMN avatar_url VARCHAR(500), ADD COLUMN phone VARCHAR(32) UNIQUE, ADD COLUMN scim_user_name VARCHAR(255)",
  workspace_invites: 'ADD COLUMN email VARCHAR(255) NOT NULL',
  team_invites: 'ADD COLUMN email VARCHAR(255) NOT NULL',
  workspaces: 'ADD COLUMN billing_notes TEXT, ADD COLUMN billing_contact_email VARCHAR(255)',
  outage_escalations: 'ADD COLUMN recipient_email VARCHAR(500) NOT NULL',
  ticket_escalations: 'ADD COLUMN recipient_email VARCHAR(500) NOT NULL',
  warranty_alerts: 'ADD COLUMN recipient_email VARCHAR(500) NOT NULL',
  activity_log: 'ADD COLUMN details TEXT, ADD COLUMN ip_address VARCHAR(45)',
  field_visit_photos: 'ADD COLUMN latitude DOUBLE, ADD COLUMN longitude DOUBLE, ADD COLUMN gps_accuracy_meters DOUBLE, ADD COLUMN place_name VARCHAR(255)',
  player_debug_logs: 'ADD COLUMN ip VARCHAR(45)',
};

// exec(sql): the tables must be empty. tables: only these.
async function makeOldSchema(exec, tables = Object.keys(FIELDS)) {
  for (const table of tables) {
    await exec(`ALTER TABLE ${table} ${copyColumns(table).map((c) => `DROP COLUMN ${c.column}`).join(', ')}, ${READABLE[table]}`);
  }
}

// { columns, indexes } of these tables, to compare two databases.
async function shapeOf(all) {
  const tables = Object.keys(FIELDS).map((t) => `'${t}'`).join(', ');
  return {
    columns: await all(`SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tables}) ORDER BY 1, 2`),
    indexes: await all(`SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tables}) ORDER BY 1, 2, 3`),
  };
}

module.exports = { makeOldSchema, shapeOf };

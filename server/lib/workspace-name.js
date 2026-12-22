'use strict';

// Workspace names: one validation rule and one uniqueness rule, shared by
// POST /api/organizations/:orgId/workspaces (create) and PATCH /api/workspaces/:id
// (rename), so the two can never disagree.
//
// Uniqueness is per organization, ignoring case and surrounding whitespace
// ("Delhi North" = " delhi north "). There is no unique index behind it (the column
// is free text and existing data may already hold duplicates), so callers run the
// check inside their transaction after lockOrgForWorkspaceNames: two concurrent
// creates/renames in one org queue on the org row, and the second sees the first's
// name. The comparison is done here in JS, not by the column collation, which would
// also ignore accents ("Cafe" = "Café").

const WORKSPACE_NAME_MAX = 80;
const DUP_WORKSPACE_NAME = "A workspace with that name already exists in this organization";

// Trimmed name, or { error } for a 400.
function validateWorkspaceName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return { error: 'Name cannot be empty' };
  if (name.length > WORKSPACE_NAME_MAX) return { error: `Name must be ${WORKSPACE_NAME_MAX} characters or fewer` };
  return { name };
}

function workspaceNameKey(name) {
  return String(name ?? '').trim().toLowerCase();
}

// Serializes name changes within one org. Take it first in the transaction.
async function lockOrgForWorkspaceNames(tx, orgId) {
  return tx.prepare('SELECT id FROM organizations WHERE id = ? FOR UPDATE').get(orgId);
}

// True if another workspace of orgId (not exceptId) already has this name.
async function workspaceNameTaken(handle, orgId, name, exceptId = null) {
  const key = workspaceNameKey(name);
  const rows = await handle
    .prepare('SELECT id, name FROM workspaces WHERE organization_id = ?')
    .all(orgId);
  return rows.some((r) => r.id !== exceptId && workspaceNameKey(r.name) === key);
}

module.exports = {
  WORKSPACE_NAME_MAX,
  DUP_WORKSPACE_NAME,
  validateWorkspaceName,
  workspaceNameKey,
  lockOrgForWorkspaceNames,
  workspaceNameTaken,
};

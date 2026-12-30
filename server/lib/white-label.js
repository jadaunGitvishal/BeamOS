'use strict';

// Workspace white-label (branding) changes: the one place their rules live, shared
// by POST /api/white-label (routes/white-label.js) and the white_label section of
// POST /api/status/import (routes/status.js).
//
// Rules:
//   - Any branding change needs workspace admin (lib/permissions canAdmin: workspace
//     admin, org owner/admin, platform admin) or the workspace.settings permission
//     (Ref 7 custom roles) - the same rule as the POST route's
//     requireWorkspaceAdminOr('workspace.settings'). data.import alone is not enough.
//   - custom_domain and custom_css need a platform admin: custom_domain drives the
//     PUBLIC, pre-auth branding resolver (GET /api/branding) and custom_css is
//     injected into the login page's <style>, so both affect visitors outside the
//     workspace.
//   - Every applied change writes a white_label:updated audit row in the SAME
//     transaction (no row, no change: 503 AUDIT_UNAVAILABLE).
//
// Two modes:
//   'update' (POST): partial - only keys present in the input change. A caller
//     without the right is refused: WhiteLabelRefusal (403), nothing written.
//   'import': full replace of the brand fields (absent -> defaults), the way an
//     export restores. A caller without the right is not refused - the import
//     carries on and the part it may not apply is SKIPPED and reported:
//       no branding right   -> the whole section ('white_label');
//       not platform admin  -> 'custom_domain' / 'custom_css' (existing values kept).

const { v4: uuidv4 } = require('uuid');
const { canAdmin, can } = require('./permissions');
const { auditInTx, getClientIp } = require('../services/activity');

const BRAND_FIELDS = ['brand_name', 'logo_url', 'favicon_url', 'primary_color', 'secondary_color', 'bg_color', 'hide_branding'];
const RESTRICTED_FIELDS = ['custom_domain', 'custom_css'];
const ALL_FIELDS = [...BRAND_FIELDS, ...RESTRICTED_FIELDS];

// Defaults for a new row and for fields an import leaves out.
const DEFAULTS = {
  brand_name: 'BeamOS',
  logo_url: null,
  favicon_url: null,
  primary_color: '#3B82F6',
  secondary_color: '#1E293B',
  bg_color: '#111827',
  custom_domain: null,
  custom_css: null,
  hide_branding: 0,
};

// Who may change a workspace's branding at all (custom_domain / custom_css need a
// platform admin on top of this).
const canChangeBranding = (req) => canAdmin(req) || can(req, 'workspace.settings');

class WhiteLabelRefusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isSet = (v) => v !== undefined && v !== null && v !== '';

// Normalises one field the way the existing routes stored it.
function value(field, v) {
  if (field === 'hide_branding') return v ? 1 : 0;
  if (field === 'brand_name') return v || DEFAULTS.brand_name;
  if (field === 'primary_color' || field === 'secondary_color' || field === 'bg_color') return v || DEFAULTS[field];
  return v || null;
}

// h: a transaction handle (auditInTx must run on it, as its last statement).
// Returns { applied, changed: [fields], skipped: [names] }.
async function applyWhiteLabel(h, req, input, { mode = 'update' } = {}) {
  const workspaceId = req.workspaceId;
  const skipped = [];
  if (!workspaceId) {
    if (mode === 'update') throw new WhiteLabelRefusal(403, 'No workspace context. Switch to a workspace before configuring branding.');
    return { applied: false, changed: [], skipped: ['white_label'] };
  }
  if (!canChangeBranding(req)) {
    if (mode === 'update') throw new WhiteLabelRefusal(403, 'Workspace admin required');
    return { applied: false, changed: [], skipped: ['white_label'] };
  }

  // The fields this request writes, with their values.
  const writes = {};
  if (mode === 'import') {
    // The import has always replaced these; secondary_color only when the file has it.
    for (const f of ALL_FIELDS) {
      if (f === 'secondary_color' && input[f] === undefined) continue;
      writes[f] = value(f, input[f]);
    }
  } else {
    for (const f of ALL_FIELDS) if (input[f] !== undefined) writes[f] = input[f];
  }

  if (!req.isPlatformAdmin) {
    const wantsRestricted = RESTRICTED_FIELDS.filter((f) => isSet(input[f]));
    if (mode === 'update' && wantsRestricted.length) {
      throw new WhiteLabelRefusal(403, 'custom_domain and custom_css can only be set by a platform administrator.');
    }
    // import: never write them (the workspace keeps whatever a platform admin set);
    // report only the ones the file actually tried to set. (update mode may still
    // CLEAR them - empty values - as POST always allowed.)
    if (mode === 'import') {
      for (const f of RESTRICTED_FIELDS) delete writes[f];
      skipped.push(...wantsRestricted);
    }
  }

  const existing = await h.prepare('SELECT id FROM white_labels WHERE workspace_id = ?').get(workspaceId);
  const changed = Object.keys(writes);
  if (existing) {
    if (!changed.length) return { applied: false, changed: [], skipped };
    await h.prepare(
      `UPDATE white_labels SET ${changed.map((k) => `${k} = ?`).join(', ')}, updated_at = UNIX_TIMESTAMP() WHERE workspace_id = ?`,
    ).run(...changed.map((k) => writes[k]), workspaceId);
  } else {
    const row = {};
    for (const f of ALL_FIELDS) row[f] = f in writes ? value(f, writes[f]) : DEFAULTS[f];
    await h.prepare(
      `INSERT INTO white_labels (id, user_id, workspace_id, ${ALL_FIELDS.join(', ')}) VALUES (?, ?, ?, ${ALL_FIELDS.map(() => '?').join(', ')})`,
    ).run(uuidv4(), req.user.id, workspaceId, ...ALL_FIELDS.map((f) => row[f]));
  }

  await auditInTx(h, {
    userId: req.user.id,
    action: 'white_label:updated',
    details: `${mode === 'import' ? 'import' : 'update'}; fields: ${changed.join(', ') || '(defaults)'}${skipped.length ? `; skipped: ${skipped.join(', ')}` : ''}`,
    ipAddress: getClientIp(req),
    workspaceId,
    actingAs: req.actingAs,
  });
  return { applied: true, changed, skipped };
}

module.exports = { applyWhiteLabel, WhiteLabelRefusal, canChangeBranding, BRAND_FIELDS, RESTRICTED_FIELDS };

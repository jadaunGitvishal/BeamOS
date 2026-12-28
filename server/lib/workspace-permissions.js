'use strict';

// Ref 7: the granular workspace permission catalogue. Pure (no DB).
//
// SINGLE SOURCE OF TRUTH for permission keys and for what each BUILT-IN workspace
// role may do. A custom role (lib/custom-roles.js) is a subset of this catalogue.
//
// Access is an ALLOW list: lib/tenancy.accessContext returns { permissions: Set } and
// a write route asks can(ctx, 'playlists.delete'). A role nobody recognises holds
// nothing but workspace.view, so a new or misspelt role is read-only, never writable.
// (Before Ref 7 the write gates asked "is it workspace_viewer?" and let everything
// else through.)
//
// min: the lowest built-in role holding the permission - it defines the built-in sets
// below and is what the UI shows as "included in".
//
// workspace.view is implied by membership and is not selectable: every member can open
// the workspace and read its screens, content, playlists and tickets.
const VIEW = 'workspace.view';

const CATALOGUE = [
  // group, key, min, label, description
  ['screens', 'devices.edit', 'workspace_editor', 'Edit screens', 'Rename and reorder screens; change notes, timezone, orientation and image fit'],
  ['screens', 'devices.delete', 'workspace_editor', 'Delete screens', 'Remove a screen from the workspace'],
  ['screens', 'devices.pair', 'workspace_editor', 'Pair screens', 'Claim a new screen with its pairing code'],
  ['screens', 'devices.assign', 'workspace_editor', 'Choose what screens play', 'Assign playlists, layouts and default content to screens and groups'],
  ['screens', 'devices.control', 'workspace_editor', 'Control screens remotely', 'Reboot, block, remote touch and other commands; show or clear overlays'],
  ['screens', 'devices.lockdown', 'workspace_admin', 'Kiosk lockdown', 'Turn kiosk lockdown on or off (also needs "Control screens remotely")'],
  ['screens', 'devices.render_mode', 'workspace_admin', 'Rendering mode', 'Switch an Android screen between legacy and the new 4K rendering (also needs "Control screens remotely")'],
  ['screens', 'registration_codes.manage', 'workspace_admin', 'Registration codes', 'Create, view and revoke device registration codes and QR codes'],
  ['screens', 'groups.edit', 'workspace_editor', 'Create and edit groups', 'Create screen groups and change their members'],
  ['screens', 'groups.delete', 'workspace_editor', 'Delete groups', 'Delete screen groups'],
  ['screens', 'walls.edit', 'workspace_editor', 'Create and edit video walls', 'Create video walls and change their screens and content'],
  ['screens', 'walls.delete', 'workspace_editor', 'Delete video walls', 'Delete video walls'],

  ['content', 'content.create', 'workspace_editor', 'Add content', 'Upload files, add links and create folders'],
  ['content', 'content.edit', 'workspace_editor', 'Edit content', 'Rename, move and replace content and folders'],
  ['content', 'content.delete', 'workspace_editor', 'Delete content', 'Delete content and folders'],
  ['content', 'playlists.create', 'workspace_editor', 'Create playlists', 'Create new playlists'],
  ['content', 'playlists.edit', 'workspace_editor', 'Edit playlists', 'Change playlist items as a draft'],
  ['content', 'playlists.publish', 'workspace_editor', 'Publish playlists', 'Push playlist changes live to screens'],
  ['content', 'playlists.delete', 'workspace_editor', 'Delete playlists', 'Delete playlists'],
  ['content', 'schedules.edit', 'workspace_editor', 'Create and edit schedules', 'Schedule what plays and when'],
  ['content', 'schedules.delete', 'workspace_editor', 'Delete schedules', 'Delete schedules'],
  ['content', 'layouts.edit', 'workspace_editor', 'Create and edit layouts', 'Create layouts and change their zones'],
  ['content', 'layouts.delete', 'workspace_editor', 'Delete layouts', 'Delete layouts'],
  ['content', 'widgets.edit', 'workspace_editor', 'Create and edit widgets', 'Create and change widgets'],
  ['content', 'widgets.delete', 'workspace_editor', 'Delete widgets', 'Delete widgets'],
  ['content', 'kiosk.edit', 'workspace_editor', 'Create and edit kiosk pages', 'Create and change kiosk pages'],
  ['content', 'kiosk.delete', 'workspace_editor', 'Delete kiosk pages', 'Delete kiosk pages'],
  ['content', 'ai.generate', 'workspace_editor', 'Generate designs with AI', 'Use the AI designer'],

  ['operations', 'tickets.manage', 'workspace_editor', 'Manage tickets', 'Create tickets and change their status, owner and priority'],
  ['operations', 'campaigns.manage', 'workspace_editor', 'Manage campaigns', 'Create, change and delete campaigns'],
  ['operations', 'field_visits.log', 'workspace_editor', 'Log field visits', 'Record site visits and upload photos'],
  ['operations', 'sim_inventory.manage', 'workspace_admin', 'Manage SIM inventory', 'Add SIMs and change their status'],

  ['data', 'reports.view', 'workspace_viewer', 'View reports', 'Open proof-of-play, uptime, SLA and custom reports'],
  ['data', 'data.export', 'workspace_viewer', 'Export data', 'Download lists and reports as CSV, Excel or PDF'],
  ['data', 'data.import', 'workspace_editor', 'Import a workspace backup', 'Creates screens, content and playlists in bulk, whatever the other permissions say'],

  ['admin', 'members.view', 'workspace_viewer', 'View members', 'See who has access, including email addresses'],
  ['admin', 'members.manage', 'workspace_admin', 'Manage members', 'Invite, add and remove members, and give them roles no stronger than your own'],
  ['admin', 'workspace.settings', 'workspace_admin', 'Workspace settings', 'Rename the workspace and change its branding'],
  ['admin', 'ai.settings', 'workspace_admin', 'AI settings', 'Change the AI provider and key'],
  ['admin', 'api_tokens.manage', 'workspace_editor', 'API tokens', 'Create API tokens. A token can never do more than its owner'],
  ['admin', 'integrations.manage', 'workspace_admin', 'Data platform export', 'See the export status and run it now'],
].map(([group, key, min, label, description]) => ({ group, key, min, label, description }));

const RANK = { workspace_viewer: 1, workspace_editor: 2, workspace_admin: 3 };
const BUILTIN_ROLES = ['workspace_admin', 'workspace_editor', 'workspace_viewer'];
const PERMISSION_KEYS = CATALOGUE.map((p) => p.key);
const KNOWN = new Set(PERMISSION_KEYS);

const setFor = (role) => new Set([VIEW, ...CATALOGUE.filter((p) => RANK[p.min] <= RANK[role]).map((p) => p.key)]);
const BUILTIN_PERMISSIONS = Object.fromEntries(BUILTIN_ROLES.map((r) => [r, setFor(r)]));
const ALL_PERMISSIONS = BUILTIN_PERMISSIONS.workspace_admin;
// platform_operator acting in a workspace: an editor's write access and, as before
// Ref 7, the AI settings. Never the other admin-tier permissions (#13).
const OPERATOR_PERMISSIONS = new Set([...BUILTIN_PERMISSIONS.workspace_editor, 'ai.settings']);
const VIEW_ONLY = new Set([VIEW]);

const builtinPermissions = (role) => (Object.prototype.hasOwnProperty.call(BUILTIN_PERMISSIONS, role) ? BUILTIN_PERMISSIONS[role] : VIEW_ONLY);

// A stored permission list -> Set: unknown keys (e.g. retired ones) are dropped.
const customPermissions = (keys) => new Set([VIEW, ...(keys || []).filter((k) => KNOWN.has(k))]);

// Everything in `inner` is also in `outer`.
const isSubset = (inner, outer) => [...inner].every((p) => outer.has(p));
// before -> after strictly removes rights: a demotion for the audit policy
// (lib/grant-direction.js). Equal or not comparable sets count as a grant.
const isPermissionDemotion = (before, after) => after.size < before.size && isSubset(after, before);

// The one question every gate asks. ctx: an accessContext result, or req (after
// resolveTenancy, which sets req.permissions). No context = no.
const can = (ctx, permission) => !!(ctx && ctx.permissions && ctx.permissions.has(permission));

module.exports = {
  VIEW, CATALOGUE, PERMISSION_KEYS, BUILTIN_ROLES, BUILTIN_PERMISSIONS, ALL_PERMISSIONS, OPERATOR_PERMISSIONS,
  builtinPermissions, customPermissions, isSubset, isPermissionDemotion, can,
};

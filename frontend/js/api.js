const API_BASE = '/api';

function getAuthHeaders() {
  const token = localStorage.getItem('token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Removes the session and the saved user details (name, email, number) from this browser.
export function clearSession() {
  localStorage.removeItem('token');
  localStorage.removeItem('user');
}

// Saves the user details for the open session. An answer that arrives after sign-out is dropped.
export function saveUser(user) {
  if (localStorage.getItem('token')) localStorage.setItem('user', JSON.stringify(user));
}

// When the session ends, in milliseconds. null: unknown, the server decides.
export function sessionEndsAt() {
  try {
    const claims = localStorage.getItem('token').split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(claims)).exp * 1000 || null;
  } catch {
    return null;
  }
}

// At page load: a session that ended while the page was closed leaves nothing behind.
export function clearEndedSession() {
  const end = sessionEndsAt();
  if (!localStorage.getItem('token') || (end && end <= Date.now())) clearSession();
}

// Signs out and returns to the sign-in page. `message` (optional) is shown there, e.g.
// why the session ended (views/login.js reads it from sessionStorage).
export function signOut(message = null, code = null) {
  clearSession();
  // With a time: the sign-in page may render more than once (the hash change, then the
  // reload), so it shows the reason for a minute instead of removing it on first read.
  if (message) sessionStorage.setItem('signout_reason', JSON.stringify({ message, code, at: Date.now() }));
  window.location.hash = '#/login';
  window.location.reload();
}

// A refused request is thrown with the server's message, so a page shows it and never
// reports success.
export async function request(url, options = {}) {
  const res = await fetch(API_BASE + url, {
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders(), ...options.headers },
    ...options,
  });
  if (res.status === 401) {
    // Token expired or invalid - redirect to login. SSO_REQUIRED: the organization now
    // requires Microsoft sign-in for this session; SESSION_ENDED: an admin reset this
    // account's two-factor authentication. Either way, say so on the sign-in page.
    const body = await res.json().catch(() => ({}));
    const explained = body.code === 'SSO_REQUIRED' || body.code === 'SESSION_ENDED';
    signOut(explained ? body.error : null, explained ? body.code : null);
    throw new Error('Session expired');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw Object.assign(new Error(err.error || 'Request failed'), { status: res.status, code: err.code, answer: err });
  }
  return res.json();
}

export const api = {
  // Devices
  getDevices: () => request('/devices'),
  reorderDevices: (order) => request('/devices/reorder', { method: 'POST', body: JSON.stringify({ order }) }),
  getDevice: (id) => request(`/devices/${id}`),
  updateDevice: (id, data) => request(`/devices/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteDevice: (id) => request(`/devices/${id}`, { method: 'DELETE' }),
  // #146 Item D: operator block/unblock — refuses the device at its next register with
  // no restart. Server enforces via the SNAT-safe identity chain (deviceSocket).
  blockDevice: (id) => request(`/devices/${id}/block`, { method: 'POST' }),
  unblockDevice: (id) => request(`/devices/${id}/unblock`, { method: 'POST' }),

  // #109 PiP overlay: push/clear a floating overlay on a device or group. `id` may be a
  // device id OR a group id (the server resolves + expands). Needs full scope (no-op for JWT).
  sendPip: (id, opts) => request('/pip', { method: 'POST', body: JSON.stringify({ device_id: id, ...opts }) }),
  clearPip: (id, pipId) => request('/pip/clear', { method: 'POST', body: JSON.stringify({ device_id: id, pip_id: pipId || undefined }) }),

  // Provisioning
  pairDevice: (pairing_code, name) => request('/provision/pair', {
    method: 'POST',
    body: JSON.stringify({ pairing_code, name })
  }),

  // Device registration codes (Ref 30 Stage 1). Workspace-admin only server-side
  // (canAdminWorkspace gate). The QR image is fetched separately (blob) below.
  getRegistrationCodes: (workspaceId) => request(`/provisioning/registration-codes?workspace_id=${encodeURIComponent(workspaceId)}`),
  createRegistrationCode: (workspace_id, planned_device_name) => request('/provisioning/registration-codes', {
    method: 'POST',
    body: JSON.stringify({ workspace_id, planned_device_name: planned_device_name || null }),
  }),
  // Mint a fresh code (+ expiry) from an expired-but-unused one, reusing its
  // workspace + planned name. The old row stays put (expired) for the audit trail.
  regenerateRegistrationCode: (id) => request(`/provisioning/registration-codes/${id}/regenerate`, { method: 'POST' }),
  // Delete a code. An unused code goes freely; a claimed one is refused unless
  // force=true (the UI passes it after a sterner confirm, since it's history).
  deleteRegistrationCode: (id, force) => request(`/provisioning/registration-codes/${id}${force ? '?force=true' : ''}`, { method: 'DELETE' }),
  getRegistrationCodeQrUrl: async (id) => {
    const res = await fetch(`${API_BASE}/provisioning/registration-codes/${id}/qr`, { headers: getAuthHeaders() });
    if (!res.ok) throw new Error('Failed to load QR image');
    return URL.createObjectURL(await res.blob());
  },
  // Ref 35 Stage B: the Device Owner provisioning variant - same code row, a
  // different QR payload (Android's device-owner QR provisioning JSON schema
  // instead of the plain /activate/<code> link).
  getRegistrationCodeDeviceOwnerQrUrl: async (id) => {
    const res = await fetch(`${API_BASE}/provisioning/registration-codes/${id}/qr-device-owner`, { headers: getAuthHeaders() });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error((body && body.error) || 'Failed to load Device Owner QR image');
    }
    return URL.createObjectURL(await res.blob());
  },

  // Regions (Phase 3 Stage A). Org-level: org_owner/org_admin (or platform admin)
  // of the org, enforced server-side (canManageOrgRegions).
  getOrgRegions: (orgId) => request(`/organizations/${encodeURIComponent(orgId)}/regions`),
  // Create a named workspace in an org (same gate as regions). region_id optional.
  createOrgWorkspace: (orgId, name, region_id) => request(`/organizations/${encodeURIComponent(orgId)}/workspaces`, {
    method: 'POST',
    body: JSON.stringify({ name, region_id: region_id || null }),
  }),
  // Refs 49/67: level (region > cluster > area > territory) and parent_id are
  // optional; omitted = a top-level 'region'.
  createOrgRegion: (orgId, name, level, parent_id) => request(`/organizations/${encodeURIComponent(orgId)}/regions`, {
    method: 'POST',
    body: JSON.stringify({ name, level: level || undefined, parent_id: parent_id || null }),
  }),
  // patch: any of { name, level, parent_id } (parent_id null = top level).
  updateOrgRegion: (orgId, id, patch) => request(`/organizations/${encodeURIComponent(orgId)}/regions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  }),
  deleteOrgRegion: (orgId, id) => request(`/organizations/${encodeURIComponent(orgId)}/regions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Ref 5: org SSO-only mode. Same org-admin gate as regions.
  getOrgAuthPolicy: (orgId) => request(`/organizations/${encodeURIComponent(orgId)}/auth-policy`),
  setOrgAuthPolicy: (orgId, sso_only) => request(`/organizations/${encodeURIComponent(orgId)}/auth-policy`, {
    method: 'PATCH',
    body: JSON.stringify({ sso_only }),
  }),
  // Ref 7: Entra app role -> org/workspace role mappings. Same org-admin gate.
  // Ref 7: custom roles (org owner / admin)
  getOrgRoles: (orgId) => request(`/organizations/${encodeURIComponent(orgId)}/roles`),
  createOrgRole: (orgId, role) => request(`/organizations/${encodeURIComponent(orgId)}/roles`, { method: 'POST', body: JSON.stringify(role) }),
  updateOrgRole: (orgId, id, role) => request(`/organizations/${encodeURIComponent(orgId)}/roles/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(role) }),
  deleteOrgRole: (orgId, id) => request(`/organizations/${encodeURIComponent(orgId)}/roles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getEntraRoleMappings: (orgId) => request(`/organizations/${encodeURIComponent(orgId)}/entra-role-mappings`),
  createEntraRoleMapping: (orgId, { claim_value, role, workspace_id }) => request(`/organizations/${encodeURIComponent(orgId)}/entra-role-mappings`, {
    method: 'POST',
    body: JSON.stringify({ claim_value, role, workspace_id: workspace_id || null }),
  }),
  deleteEntraRoleMapping: (orgId, id) => request(`/organizations/${encodeURIComponent(orgId)}/entra-role-mappings/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // region_id: a region id, or null to unassign.
  setWorkspaceRegion: (workspaceId, region_id) => request(`/workspaces/${encodeURIComponent(workspaceId)}/region`, {
    method: 'PATCH',
    body: JSON.stringify({ region_id }),
  }),

  // Content
  getContent: (folderId) => {
    if (folderId === undefined) return request('/content');
    const q = folderId === null ? 'root' : encodeURIComponent(folderId);
    return request(`/content?folder_id=${q}`);
  },
  getContentItem: (id) => request(`/content/${id}`),
  deleteContent: (id) => request(`/content/${id}`, { method: 'DELETE' }),
  updateContent: (id, data) => request(`/content/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  moveContent: (id, folderId) => request(`/content/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ folder_id: folderId })
  }),

  // Folders
  getFolders: () => request('/folders'),
  createFolder: (name, parentId) => request('/folders', {
    method: 'POST',
    body: JSON.stringify({ name, parent_id: parentId || null })
  }),
  renameFolder: (id, name) => request(`/folders/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ name })
  }),
  moveFolder: (id, parentId) => request(`/folders/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ parent_id: parentId || null })
  }),
  deleteFolder: (id) => request(`/folders/${id}`, { method: 'DELETE' }),
  uploadContent: async (file, onProgress) => {
    const formData = new FormData();
    formData.append('file', file);

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_BASE}/content`);
      const token = localStorage.getItem('token');
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      if (onProgress) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
        };
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(JSON.parse(xhr.responseText));
        } else {
          reject(new Error('Upload failed'));
        }
      };
      xhr.onerror = () => reject(new Error('Upload failed'));
      xhr.send(formData);
    });
  },

  addRemoteContent: (url, name, mime_type) => request('/content/remote', {
    method: 'POST',
    body: JSON.stringify({ url, name, mime_type })
  }),

  addYoutubeContent: (url, name) => request('/content/youtube', {
    method: 'POST',
    body: JSON.stringify({ url, name })
  }),

  // Assignments
  getAssignments: (deviceId) => request(`/assignments/device/${deviceId}`),
  addAssignment: (deviceId, data) => request(`/assignments/device/${deviceId}`, {
    method: 'POST',
    body: JSON.stringify(data)
  }),
  updateAssignment: (id, data) => request(`/assignments/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteAssignment: (id) => request(`/assignments/${id}`, { method: 'DELETE' }),
  reorderAssignments: (deviceId, order) => request(`/assignments/device/${deviceId}/reorder`, {
    method: 'POST',
    body: JSON.stringify({ order })
  }),

  // Widgets
  getWidgets: () => request('/widgets'),

  // Device Groups
  getGroups: () => request('/groups'),
  createGroup: (name, color) => request('/groups', { method: 'POST', body: JSON.stringify({ name, color }) }),
  deleteGroup: (id) => request(`/groups/${id}`, { method: 'DELETE' }),
  getGroupDevices: (id) => request(`/groups/${id}/devices`),
  addDeviceToGroup: (groupId, device_id) => request(`/groups/${groupId}/devices`, { method: 'POST', body: JSON.stringify({ device_id }) }),
  removeDeviceFromGroup: (groupId, deviceId) => request(`/groups/${groupId}/devices/${deviceId}`, { method: 'DELETE' }),
  sendGroupCommand: (groupId, type, payload) => request(`/groups/${groupId}/command`, { method: 'POST', body: JSON.stringify({ type, payload }) }),
  // Ref 47: single-device REST command route (POST /api/devices/:id/command). Used only by
  // the kiosk lockdown buttons; the other device controls stay on the socket path.
  // Ref 38: Android rendering mode ('legacy' | 'auto'), workspace admins only.
  setDeviceRenderMode: (deviceId, render_mode) => request(`/devices/${encodeURIComponent(deviceId)}/render-mode`, { method: 'PUT', body: JSON.stringify({ render_mode }) }),
  sendDeviceCommand: (deviceId, type, payload) => request(`/devices/${encodeURIComponent(deviceId)}/command`, { method: 'POST', body: JSON.stringify({ type, payload: payload || {} }) }),

  // Video walls
  getWalls: () => request('/walls'),
  createWall: (data) => request('/walls', { method: 'POST', body: JSON.stringify(data) }),
  setWallDevices: (id, devices) => request(`/walls/${id}/devices`, { method: 'PUT', body: JSON.stringify({ devices }) }),
  updateWall: (id, data) => request(`/walls/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteWall: (id) => request(`/walls/${id}`, { method: 'DELETE' }),

  // Playlists
  getPlaylists: () => request('/playlists'),
  createPlaylist: (name, description) => request('/playlists', { method: 'POST', body: JSON.stringify({ name, description }) }),
  getPlaylist: (id) => request(`/playlists/${id}`),
  updatePlaylist: (id, data) => request(`/playlists/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deletePlaylist: (id) => request(`/playlists/${id}`, { method: 'DELETE' }),
  getPlaylistItems: (id) => request(`/playlists/${id}/items`),
  addPlaylistItem: (id, data) => request(`/playlists/${id}/items`, { method: 'POST', body: JSON.stringify(data) }),
  updatePlaylistItem: (id, itemId, data) => request(`/playlists/${id}/items/${itemId}`, { method: 'PUT', body: JSON.stringify(data) }),
  deletePlaylistItem: (id, itemId) => request(`/playlists/${id}/items/${itemId}`, { method: 'DELETE' }),
  duplicatePlaylistItem: (id, itemId) => request(`/playlists/${id}/items/${itemId}/duplicate`, { method: 'POST' }),
  reorderPlaylistItems: (id, order) => request(`/playlists/${id}/items/reorder`, { method: 'POST', body: JSON.stringify({ order }) }),
  // #74/#75 per-item schedule blocks
  getItemSchedules: (id, itemId) => request(`/playlists/${id}/items/${itemId}/schedules`),
  // previous_blocks: the blocks the user was shown; the server refuses (409) if they changed since.
  setItemSchedules: (id, itemId, blocks, previousBlocks) => request(`/playlists/${id}/items/${itemId}/schedules`, { method: 'PUT', body: JSON.stringify(previousBlocks ? { blocks, previous_blocks: previousBlocks } : { blocks }) }),
  assignPlaylistToDevice: (playlistId, device_id) => request(`/playlists/${playlistId}/assign`, { method: 'POST', body: JSON.stringify({ device_id }) }),
  publishPlaylist: (id) => request(`/playlists/${id}/publish`, { method: 'POST' }),
  discardPlaylistDraft: (id) => request(`/playlists/${id}/discard`, { method: 'POST' }),

  // Device Groups - Playlist
  groupAssignPlaylist: (groupId, playlist_id) => request(`/groups/${groupId}/assign-playlist`, { method: 'POST', body: JSON.stringify({ playlist_id }) }),

  // API Tokens (personal access tokens, workspace-scoped)
  getTokens: () => request('/tokens'),
  createToken: (data) => request('/tokens', { method: 'POST', body: JSON.stringify(data) }),
  revokeToken: (id) => request('/tokens/' + id, { method: 'DELETE' }),
  setTokenTargets: (id, target_playlist_ids) => request('/tokens/' + id + '/targets', { method: 'PUT', body: JSON.stringify({ target_playlist_ids }) }), // #73: re-designate agency token playlists

  // Current user
  getMe: () => request('/auth/me'),
  // A password change ends the user's other sessions and returns a replacement token
  // for this one: store it, or the next request (still on the old token) signs out.
  updateMe: async (data) => {
    const res = await request('/auth/me', { method: 'PUT', body: JSON.stringify(data) });
    if (res && res.token) {
      localStorage.setItem('token', res.token);
      delete res.token;
    }
    return res;
  },
  // Google in Settings (components/google-account.js)
  googleConnect: (current_password) => request('/auth/google/connect', { method: 'POST', body: JSON.stringify({ current_password }) }),
  googleConnectFinish: () => request('/auth/google/connect/finish', { method: 'POST', body: '{}' }),
  googleDisconnect: (current_password) => request('/auth/google/disconnect', { method: 'POST', body: JSON.stringify({ current_password }) }),
  // Two-factor authentication (components/two-factor-settings.js)
  totpStatus: () => request('/auth/totp/status'),
  totpSetup: () => request('/auth/totp/setup', { method: 'POST', body: '{}' }),
  totpEnable: (code) => request('/auth/totp/enable', { method: 'POST', body: JSON.stringify({ code }) }),
  totpDisable: (code) => request('/auth/totp/disable', { method: 'POST', body: JSON.stringify({ code }) }),
  totpRegenerateRecoveryCodes: (code) => request('/auth/totp/recovery-codes/regenerate', { method: 'POST', body: JSON.stringify({ code }) }),
  switchWorkspace: (workspaceId) => request('/auth/switch-workspace', { method: 'POST', body: JSON.stringify({ workspace_id: workspaceId }) }),
  renameWorkspace: (id, data) => request(`/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),

  // Workspace members + invites (slice 2A read-only)
  getWorkspaceMembers: (id) => request(`/workspaces/${id}/members`),
  getWorkspaceRoles: (id) => request(`/workspaces/${id}/roles`), // Ref 7
  getWorkspaceInvites: (id) => request(`/workspaces/${id}/invites`),

  // Workspace member/invite mutations (slice 2B). All admin-only server-side
  // (canAdminWorkspace gate). Server returns translated English error messages
  // mapped to i18n keys via mapMutationError() in workspace-members.js.
  inviteWorkspaceMember: (workspaceId, data) => request(`/workspaces/${workspaceId}/invites`, { method: 'POST', body: JSON.stringify(data) }),
  cancelWorkspaceInvite: (workspaceId, inviteId) => request(`/workspaces/${workspaceId}/invites/${inviteId}`, { method: 'DELETE' }),
  updateWorkspaceMemberRole: (workspaceId, userId, role) => request(`/workspaces/${workspaceId}/members/${userId}`, { method: 'PUT', body: JSON.stringify({ role }) }),
  removeWorkspaceMember: (workspaceId, userId) => request(`/workspaces/${workspaceId}/members/${userId}`, { method: 'DELETE' }),

  // Slice 2C - accept a workspace invite by id (post-auth flow)
  acceptInvite: (inviteId) => request(`/auth/accept-invite/${inviteId}`, { method: 'POST' }),

  // Organization members (org_owner/org_admin). Owner-tier only server-side
  // (canAdminOrg gate) for mutations; GET is any org member or platform staff.
  // Adds an EXISTING user by email - no account creation, no email invite.
  getOrgMembers: (orgId) => request(`/organizations/${orgId}/members`),
  addOrgMember: (orgId, email, role) => request(`/organizations/${orgId}/members`, { method: 'POST', body: JSON.stringify({ email, role }) }),
  updateOrgMemberRole: (orgId, userId, role) => request(`/organizations/${orgId}/members/${userId}`, { method: 'PUT', body: JSON.stringify({ role }) }),
  removeOrgMember: (orgId, userId) => request(`/organizations/${orgId}/members/${userId}`, { method: 'DELETE' }),
  // Refs 49/67: a regional_viewer's region scopes (org_owner/org_admin). PUT replaces the set.
  getMemberRegionScopes: (orgId, userId) => request(`/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}/region-scopes`),
  setMemberRegionScopes: (orgId, userId, region_ids) => request(`/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}/region-scopes`, {
    method: 'PUT',
    body: JSON.stringify({ region_ids }),
  }),

  // Admin-provisioned user creation (#10). data: { email, name, password,
  // workspaceId, role, mustChangePassword }
  adminCreateUser: (data) => request('/admin/users', { method: 'POST', body: JSON.stringify(data) }),
  adminCreateOrg: (name) => request('/admin/orgs', { method: 'POST', body: JSON.stringify({ name }) }),
  adminListOrgs: () => request('/admin/orgs'),
  adminDeleteOrg: (id) => request(`/admin/orgs/${id}`, { method: 'DELETE' }),
  adminDeleteWorkspace: (id) => request(`/admin/workspaces/${id}`, { method: 'DELETE' }),
  // Ref 9: Entra ID Service Principal client_id -> workspace+scope registrations.
  adminListEntraSPs: () => request('/admin/entra-service-principals'),
  adminCreateEntraSP: (data) => request('/admin/entra-service-principals', { method: 'POST', body: JSON.stringify(data) }),
  adminRevokeEntraSP: (id) => request(`/admin/entra-service-principals/${id}`, { method: 'DELETE' }),
  aiGetSettings: () => request('/ai/settings'),
  aiSaveSettings: (data) => request('/ai/settings', { method: 'PUT', body: JSON.stringify(data) }),
  aiGenerateDesign: (prompt) => request('/ai/generate-design', { method: 'POST', body: JSON.stringify({ prompt }) }),
  aiListModels: (base_url, api_key) => request('/ai/models', { method: 'POST', body: JSON.stringify({ base_url, api_key }) }),

  // Instance-level default branding (#15, platform admin).
  adminGetBranding: () => request('/admin/branding'),
  adminSetBranding: (data) => request('/admin/branding', { method: 'PUT', body: JSON.stringify(data) }),
  // #146: toggle the /api/status debug block exposure (platform-admin only).
  adminGetStatusDebug: () => request('/admin/status-debug'),
  adminSetStatusDebug: (enabled) => request('/admin/status-debug', { method: 'PUT', body: JSON.stringify({ enabled }) }),

  // Per-user workspace membership management (platform Users page modal).
  adminGetUserWorkspaces: (id) => request(`/admin/users/${id}/workspaces`),
  adminAddUserWorkspace: (id, workspaceId, role) => request(`/admin/users/${id}/workspaces`, { method: 'POST', body: JSON.stringify({ workspaceId, role }) }),
  adminSetUserWorkspaceRole: (id, workspaceId, role) => request(`/admin/users/${id}/workspaces/${workspaceId}`, { method: 'PUT', body: JSON.stringify({ role }) }),
  adminRemoveUserWorkspace: (id, workspaceId) => request(`/admin/users/${id}/workspaces/${workspaceId}`, { method: 'DELETE' }),

  // Admin - Users
  getUsers: () => request('/auth/users'),
  deleteUser: (id) => request(`/auth/users/${id}`, { method: 'DELETE' }),
  // Platform admin: turn off another user's two-factor authentication (and end their sessions).
  resetUserTwoFactor: (id) => request(`/admin/users/${encodeURIComponent(id)}/two-factor`, { method: 'DELETE' }),
  disconnectUserGoogle: (id) => request(`/admin/users/${encodeURIComponent(id)}/google`, { method: 'DELETE' }),
  resetUserPassword: (id, password) => request(`/auth/users/${id}/password`, {
    method: 'PUT',
    body: JSON.stringify({ password }),
  }),
  assignPlan: (user_id, plan_id) => request('/subscription/assign', {
    method: 'POST',
    body: JSON.stringify({ user_id, plan_id })
  }),
};

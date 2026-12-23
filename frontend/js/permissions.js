// Ref 7: granular permissions in the UI. ADVISORY ONLY - the server re-checks every action.
//
// The cached /me carries `permissions`, the caller's list in the current workspace. Any
// element tagged data-perm="<key>" is hidden while that key isn't in it. One rule in one
// constructed stylesheet covers everything a view renders later, so views only tag.
//
// An unknown list (older server, /me not loaded yet) hides nothing.

const sheet = new CSSStyleSheet();
document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

export function applyPermissions(user) {
  const held = user?.permissions;
  if (!Array.isArray(held)) return sheet.replaceSync('');
  const keep = held.filter(k => /^[a-z_.]+$/.test(k)).map(k => `:not([data-perm="${k}"])`).join('');
  sheet.replaceSync(`[data-perm]${keep} { display: none !important; }`);
}

function cachedUser() {
  try { return JSON.parse(localStorage.getItem('user') || '{}'); } catch { return {}; }
}

// May the caller do `key` in the current workspace?
export function can(key, user = cachedUser()) {
  return !Array.isArray(user?.permissions) || user.permissions.includes(key);
}

// The same for one entry of /me's accessible_workspaces: can_admin covers the built-in
// admin tier; a custom role there carries its own list.
export const canInWorkspace = (w, key) => !!w && (!!w.can_admin || (w.permissions || []).includes(key));

applyPermissions(cachedUser());

export class UnauthenticatedError extends Error {
  constructor() {
    super("unauthenticated");
    this.name = "UnauthenticatedError";
  }
}

// Auth: Authorization header + localStorage token, same as BeamOS's own
// frontend/js/api.js getAuthHeaders(). Now that the merged Dashboard runs on
// the same origin/server as BeamOS, there's no separate dash_token cookie
// session and no per-request X-Workspace-Id override - workspace context
// travels in the JWT's current_workspace_id claim instead (set by
// POST /api/auth/switch-workspace, see SessionContext's switchWorkspace).
// The 401-redirect-to-login behavior stays out of here - callers catch
// UnauthenticatedError and flip session state instead, see useApi/useSession.
export function getAuthHeaders() {
  const token = localStorage.getItem("token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Removes the session and the saved user details (written by the main app).
export function clearSession() {
  localStorage.removeItem("token");
  localStorage.removeItem("user");
}

// True when there is no session any more: signed out in another tab, or expired.
export function sessionOver() {
  const token = localStorage.getItem("token");
  if (!token) return true;
  try {
    const { exp } = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return exp * 1000 <= Date.now();
  } catch {
    return false; // not readable here: the server decides
  }
}

// A 401: clears the stored session and returns the error to throw. When the session
// was refused because the organization requires Microsoft sign-in (SSO_REQUIRED), the
// server's message is kept for the sign-in page (frontend/js/views/login.js).
export async function unauthenticated(resp) {
  const body = await resp.json().catch(() => ({}));
  clearSession();
  if (body && body.code === "SSO_REQUIRED" && body.error) {
    // Same format as frontend/js/api.js signOut: { message, at }.
    sessionStorage.setItem("signout_reason", JSON.stringify({ message: body.error, at: Date.now() }));
  }
  return new UnauthenticatedError();
}

// Fetch a binary resource (e.g. a field-visit photo or a device screenshot) as an
// object URL. An <img> tag can't carry the Authorization header, so pull the bytes
// with a normal authed fetch and hand back a blob: URL. Caller must revokeObjectURL it.
export async function apiObjectUrl(path, { signal } = {}) {
  const resp = await fetch(path, { headers: getAuthHeaders(), signal });
  if (resp.status === 401) throw await unauthenticated(resp);
  if (!resp.ok) throw new Error(`${path} -> ${resp.status}`);
  return URL.createObjectURL(await resp.blob());
}

export async function apiFetch(path, { signal } = {}) {
  const resp = await fetch(path, { headers: getAuthHeaders(), signal });
  if (resp.status === 401) throw await unauthenticated(resp);
  if (!resp.ok) throw new Error(`${path} -> ${resp.status}`);
  return resp.json();
}

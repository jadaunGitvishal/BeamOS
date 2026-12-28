const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { db } = require('../db/database');
const { asyncHandler } = require('../lib/async-handler');
// Required lazily (lib/session-policy -> lib/sso-policy -> this file).
const sessionPolicy = () => require('../lib/session-policy');
const clientIp = (req) => require('../services/activity').getClientIp(req);

// Phase 2.1: JWT now optionally carries the user's current workspace_id so
// the tenancy middleware can resolve scope without an extra DB lookup on
// every request. Callers that don't know the workspace yet (legacy paths,
// recovery tokens) pass null and the tenancy resolver falls back to the
// user's first accessible workspace.
//
// Session lifetime and sign-in method (lib/session-policy.js):
// - authMethod: how the session was signed in, as claim auth_method.
// - sid: the session's id. New at sign-in; /switch-workspace passes the old one on.
// - exp: a fixed end (epoch seconds). Sign-in leaves it out (config.jwtExpiry from
//   now, or the shorter config.ssoSessionHours for a verified Microsoft sign-in);
//   /switch-workspace passes the current token's exp, so switching never extends a
//   session.
// - issuedAtMs: when the session began (claim iat_ms). Sign-in leaves it out (now);
//   /switch-workspace passes the current session's, so a switched token is as old as
//   the session it continues and a two-factor reset (sessions_valid_after) still ends it.
function generateToken(user, currentWorkspaceId, { authMethod = null, sid = null, exp = null, issuedAtMs = null } = {}) {
  const claims = {
    id: user.id,
    email: user.email,
    role: user.role,
    current_workspace_id: currentWorkspaceId || null,
    sid: sid || crypto.randomBytes(16).toString('hex'),
    // Session start in milliseconds (iat is whole seconds), so a session issued just
    // before users.sessions_valid_after is told apart from one issued just after.
    iat_ms: Number.isFinite(issuedAtMs) ? issuedAtMs : Date.now(),
  };
  if (authMethod) claims.auth_method = authMethod;
  if (exp) return jwt.sign({ ...claims, exp }, config.jwtSecret, { algorithm: 'HS256' });
  return jwt.sign(claims, config.jwtSecret, { algorithm: 'HS256', expiresIn: config.jwtExpiry });
}

// #100: issued after password verification but BEFORE the TOTP step, so the client
// can complete MFA. It is NOT a session token - it carries mfa_pending:true and is
// accepted ONLY by POST /api/auth/totp/verify. requireAuth/optionalAuth reject it
// (see below) - otherwise password-alone would yield a usable token and TOTP would
// be decorative. Short-lived.
// via_mobile: the password step used the mobile number, so the session issued after
// the code step is audited the same way as a mobile sign-in without two-factor.
// authMethod: the first step when it wasn't a password ('google'), so the session issued
// after the code step records it as its sign-in method.
function generateMfaPendingToken(user, { viaMobile = false, authMethod = null } = {}) {
  return jwt.sign(
    {
      id: user.id,
      mfa_pending: true,
      ...(viaMobile ? { via_mobile: true } : {}),
      ...(authMethod ? { auth_method: authMethod } : {}),
    },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: '5m' }
  );
}

function verifyToken(token) {
  return jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
}

// Synthetic user record for recovery tokens (scripts/reset-admin.js). Not
// persisted; only exists for the lifetime of the request.
function recoveryUser(decoded) {
  return {
    id: decoded.id,
    email: decoded.email || 'admin@localhost',
    name: 'Recovery Admin',
    role: decoded.role || 'platform_admin',
    auth_provider: 'recovery',
    avatar_url: null,
    plan_id: 'enterprise'
  };
}

// Express middleware - requires valid JWT
const requireAuth = asyncHandler(async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  let decoded;
  try {
    const token = authHeader.split(' ')[1];
    decoded = verifyToken(token);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  if (decoded.recovery) {
    req.user = recoveryUser(decoded);
    req.jwtWorkspaceId = null;
    return next();
  }
  // #100 (tightening #1): an mfa_pending token has cleared the password but NOT the
  // TOTP step. It must never authorize a protected route - only /api/auth/totp/verify
  // accepts it. If this check is removed, password-alone yields a working session and
  // TOTP is bypassed. (Covered by the mfa_pending bite-test.)
  if (decoded.mfa_pending) return res.status(401).json({ error: 'mfa_required' });
  const { deactivated_at, sessions_valid_after, ...user } = await db.prepare('SELECT id, email, name, role, auth_provider, avatar_url, plan_id, email_alerts, must_change_password, deactivated_at, sessions_valid_after FROM users WHERE id = ?').get(decoded.id) || {};
  if (!user.id) return res.status(401).json({ error: 'User not found' });
  // Ref 5/8: deactivation is checked HERE, on every request, against the row just
  // read - not baked into the JWT - so a deactivated user's still-unexpired session
  // dies on its very next request (the RFP's "IdP revokes -> access ends"
  // requirement), not at its 7-day expiry or next login. Same place and style as
  // the must_change_password gate below. deactivated_at is stripped from req.user
  // so its shape is unchanged for every downstream handler.
  if (deactivated_at) return res.status(401).json({ error: 'account_deactivated' });
  // The session rule (lib/session-policy.js): e.g. an SSO-only organization's member
  // holding a password session. Checked on every request, so it applies as soon as
  // the organization turns SSO-only on or the user joins one.
  const refusal = await sessionPolicy().sessionRefusal(db, { ...user, sessions_valid_after }, decoded, { ip: clientIp(req) });
  if (refusal) return res.status(401).json(refusal);
  req.user = user;
  // This session's sign-in method, id and fixed end, for /switch-workspace.
  req.authMethod = decoded.auth_method || null;
  req.sessionId = sessionPolicy().sessionIdOf(decoded);
  req.sessionExp = decoded.exp || null;
  // When the session began (iat_ms, or iat for an older token): carried by
  // /switch-workspace and signed into screenshot links, so neither outlives a reset.
  req.sessionIssuedAt = sessionPolicy().issuedAtMs(decoded);
  // Tenancy middleware reads this on the resolver step.
  req.jwtWorkspaceId = decoded.current_workspace_id || null;
  // #7: enforce the forced first-login password change SERVER-SIDE (was a
  // frontend-only redirect, so a provisioned temp password worked indefinitely
  // via the API). While the flag is set, allow only reading/updating one's own
  // profile (the password change is PUT /api/auth/me, which clears the flag)
  // and logout; block everything else.
  if (user.must_change_password) {
    const url = (req.originalUrl || '').split('?')[0].replace(/\/$/, '');
    const allowed = url === '/api/auth/me' || url === '/api/auth/logout';
    if (!allowed) return res.status(403).json({ error: 'password_change_required' });
  }
  next();
});

// Ref 7: the user behind a session JWT, for the entry points that can't run requireAuth
// (an <img> URL, public content, the dashboard socket). One place for the rules they
// each used to copy: the role comes from the DB on every call, never from the token (a
// demoted admin's token still says platform_admin until it expires), and a deactivated
// user or a pre-TOTP token is no session. The session rule applies as in requireAuth.
// Returns { user, claims } or { user: null, error[, code] }.
async function sessionUser(token, { ip = null } = {}) {
  let decoded;
  try {
    decoded = verifyToken(token);
  } catch {
    return { user: null, error: 'Invalid or expired token' };
  }
  return sessionUserFromClaims(decoded, { ip });
}

// The checks of sessionUser for claims already verified by the caller: a session JWT,
// or the session a signed screenshot link was issued from (lib/screenshot-url.js).
async function sessionUserFromClaims(decoded, { ip = null } = {}) {
  if (decoded.recovery) return { user: recoveryUser(decoded), claims: decoded };
  if (decoded.mfa_pending || !decoded.id) return { user: null, error: 'mfa_required' };
  const row = await db.prepare('SELECT id, email, role, must_change_password, deactivated_at, sessions_valid_after FROM users WHERE id = ?').get(decoded.id);
  if (!row) return { user: null, error: 'User not found' };
  if (row.deactivated_at) return { user: null, error: 'account_deactivated' };
  // As in requireAuth (#7): until the forced password change is done, the session opens
  // nothing but the profile routes - none of which come through here.
  if (row.must_change_password) return { user: null, error: 'password_change_required' };
  const refusal = await sessionPolicy().sessionRefusal(db, row, decoded, { ip });
  if (refusal) return { user: null, error: refusal.error, code: refusal.code };
  return { user: { id: row.id, email: row.email, role: row.role }, claims: decoded };
}

// Ref 5/8: shared message for LOGIN routes refusing a deactivated account (password,
// TOTP verify, Google, Microsoft, field-tech OTP). Only ever returned AFTER the
// caller has proven possession of a valid credential, so it's not an account-
// enumeration oracle. Session requests get the terse 'account_deactivated' above.
const ACCOUNT_DEACTIVATED_MESSAGE = 'This account has been deactivated. Contact your administrator.';

// Optional auth - sets req.user if token present, continues either way. A session the
// session rule refuses gets the same 401 as in requireAuth, so the client signs out.
const optionalAuth = asyncHandler(async function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    let decoded;
    try {
      decoded = verifyToken(authHeader.split(' ')[1]);
    } catch (err) {
      return next(); // Token invalid, continue without user
    }
    if (decoded.mfa_pending) return next(); // #100: pre-TOTP token is not a session
    let user;
    if (decoded.recovery) user = recoveryUser(decoded);
    else {
      const { deactivated_at, sessions_valid_after, ...row } = await db.prepare('SELECT id, email, name, role, auth_provider, avatar_url, plan_id, deactivated_at, sessions_valid_after FROM users WHERE id = ?').get(decoded.id) || {};
      // Ref 5/8: a deactivated user's token is treated as no token at all.
      if (!row.id || deactivated_at) return next();
      const refusal = await sessionPolicy().sessionRefusal(db, { ...row, sessions_valid_after }, decoded, { ip: clientIp(req) });
      if (refusal) return res.status(401).json(refusal);
      user = row;
    }
    req.user = user;
    req.jwtWorkspaceId = decoded.current_workspace_id || null;
  }
  next();
});

// Phase 2.1: role rename. Phase 1 renamed 'superadmin' to 'platform_admin' and
// dropped the in-between 'admin' role. These two guards are widened to accept
// either spelling so existing callers keep working without per-route edits.
// New code should prefer requirePlatformAdmin / requireOrgAdmin / workspace
// role guards from server/lib/permissions.js.
//
// Issue #14 (role normalization): the data migration in db/database.js collapses
// any legacy 'superadmin' -> 'platform_admin' and 'admin' -> 'user'. 'superadmin'
// is kept in PLATFORM_ROLES purely as back-compat belt-and-suspenders (recovery
// tokens, stray strings) - no row should carry it post-migration. Owner-level
// power lives here in PLATFORM_ROLES; anything not in this set is denied.

const PLATFORM_ROLES = ['superadmin', 'platform_admin'];
const ELEVATED_ROLES = ['admin', 'superadmin', 'platform_admin'];

// isPlatformRole: single predicate for "is this string a platform-owner role".
// Use this instead of a bare `role === 'platform_admin'` so a stray 'superadmin'
// is never silently treated as lower-privileged (the act-as bug fixed in #14).
// NOTE: this is the OWNER tier only - it deliberately does NOT include
// 'platform_operator' (issue #13), which is cross-org staff, not an owner.
function isPlatformRole(role) {
  return PLATFORM_ROLES.includes(role);
}

// Issue #13: platform_operator is cross-org STAFF - it can see and act-as into
// every org and read/write workspace-scoped resources there, but holds NO
// owner-level power (no billing, no org/workspace deletion, no user/role
// management, no shared/template asset curation, no branding). The owner powers
// stay gated on PLATFORM_ROLES / isPlatformRole, which operator is deliberately
// NOT a member of - so every owner capability is deny-by-default for operators,
// and any NEW owner endpoint added later inherits that denial automatically.
//
// PLATFORM_STAFF / isPlatformStaff is the union used ONLY for cross-org
// VISIBILITY + act-as + workspace-scoped read/write. It must never gate an
// owner action.
const PLATFORM_STAFF = ['superadmin', 'platform_admin', 'platform_operator'];
function isPlatformStaff(role) {
  return PLATFORM_STAFF.includes(role);
}

function requireAdmin(req, res, next) {
  if (!req.user || !ELEVATED_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || !PLATFORM_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: 'Platform admin access required' });
  }
  next();
}

// Preferred alias for new code.
const requirePlatformAdmin = requireSuperAdmin;

module.exports = { ACCOUNT_DEACTIVATED_MESSAGE, generateToken, generateMfaPendingToken, verifyToken, requireAuth, sessionUser, sessionUserFromClaims, optionalAuth, requireAdmin, requireSuperAdmin, requirePlatformAdmin, isPlatformRole, isPlatformStaff, PLATFORM_ROLES, PLATFORM_STAFF, ELEVATED_ROLES };

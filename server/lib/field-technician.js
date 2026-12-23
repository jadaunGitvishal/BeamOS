'use strict';

// Who counts as a technician-only account: the users who may sign in with the field
// OTP (routes/field-auth.js) and whose sessions the session policy treats as field-OTP
// sessions (lib/session-policy.js).
//
// Returns null when the user is technician-only, else a short reason for the audit log
// (never shown to the caller). Technician-only means: plain 'user' platform role,
// >= 1 org membership, ALL of them field_technician, no workspace membership at all,
// and no TOTP (the same users.totp_enabled flag /api/auth/login gates on).
// user: { id, role, totp_enabled? } - totp_enabled is read here when not given.
async function technicianOnlyRefusal(db, user) {
  const membership = await technicianMembershipRefusal(db, user);
  if (membership) return membership;
  let totp = user.totp_enabled;
  if (totp === undefined) {
    const row = await db.prepare('SELECT totp_enabled FROM users WHERE id = ?').get(user.id);
    totp = row && row.totp_enabled;
  }
  if (totp) return 'TOTP enabled';
  return null;
}

// The membership half of technicianOnlyRefusal (no TOTP condition): null when the
// user's only roles are field_technician ones, else the reason.
async function technicianMembershipRefusal(db, user) {
  if (user.role !== 'user') return 'platform role';
  const orgRoles = await db
    .prepare('SELECT role FROM organization_members WHERE user_id = ?')
    .all(user.id);
  if (!orgRoles.some((r) => r.role === 'field_technician')) return 'not a field technician';
  if (orgRoles.some((r) => r.role !== 'field_technician')) return 'has another org role';
  const ws = await db
    .prepare('SELECT 1 AS hit FROM workspace_members WHERE user_id = ? LIMIT 1')
    .get(user.id);
  if (ws) return 'has a workspace membership';
  return null;
}

// Which screens the field-tech app shows this user, decided from their roles on the
// server, never from which sign-in form they used: 'technician' (visit logging) for a
// user whose only roles are field_technician ones, else 'management' (reports).
async function fieldAppMode(db, user) {
  return (await technicianMembershipRefusal(db, user)) ? 'management' : 'technician';
}

module.exports = { technicianOnlyRefusal, technicianMembershipRefusal, fieldAppMode };

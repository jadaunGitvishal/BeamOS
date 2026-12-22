// Ref 7: may the caller do `key` in the current workspace? From /api/auth/me's
// `permissions`. Advisory - the server re-checks.
export function can(me, key) {
  if (!me) return false;
  if (me.is_platform_admin || me.current_org_role === "org_owner" || me.current_org_role === "org_admin") return true;
  return (me.permissions || []).includes(key);
}

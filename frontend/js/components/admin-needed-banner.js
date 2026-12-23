// Ref 7: warns org owners and org admins about workspaces the Entra role sync left
// without a workspace_admin.
//
// The sync always applies a removal or demotion, even of a workspace's last admin, and
// then flags the workspace. /api/auth/me marks flagged workspaces `needs_admin: true`,
// and only for callers who are org owner or org admin of the workspace's organization
// (they can still manage it). A workspace that never had an admin is not flagged.
// Re-rendered on every /me refresh, so the banner clears once an admin is appointed.
//
// The same card warns about SSO-only organizations whose members can't sign in because
// the server can't verify Microsoft sign-ins (SSO_TENANT_ID unset):
// /api/auth/me `sso_unverified_organizations`, sent to platform admins and to that
// organization's owners and admins.
import { t, tn } from '../i18n.js';
import { esc } from '../utils.js';

const ID = 'adminNeededBanner';
const MAX_LISTED = 5;

export function renderAdminNeededBanner(user) {
  const app = document.getElementById('app');
  if (!app) return;
  let el = document.getElementById(ID);
  const list = (Array.isArray(user?.accessible_workspaces) ? user.accessible_workspaces : [])
    .filter((w) => w && w.needs_admin);
  const ssoOrgs = Array.isArray(user?.sso_unverified_organizations) ? user.sso_unverified_organizations : [];
  if (!list.length && !ssoOrgs.length) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = ID;
    el.setAttribute('role', 'alert');
    // Fixed, not in the flow: #app sits in the sidebar | content flex row, so an
    // element placed beside it would become a column. Bottom-right, on every page.
    el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:900;max-width:440px;'
      + 'padding:12px 14px;border:1px solid var(--warning, #d97706);border-left-width:4px;border-radius:8px;'
      + 'background:var(--bg-card, var(--surface, #1e1e2a));color:var(--text, inherit);'
      + 'box-shadow:0 6px 24px rgba(0,0,0,0.35);font-size:13px;line-height:1.5';
    document.body.appendChild(el);
  }
  const link = (w) => `<a href="#/workspace/${encodeURIComponent(w.id)}/members" style="color:var(--primary, #3b82f6);text-decoration:underline">${esc(w.name)}</a>`
    + (w.organization_name ? ` <span style="color:var(--text-muted)">(${esc(w.organization_name)})</span>` : '');
  const more = (n) => (n > MAX_LISTED ? ` ${esc(t('admin_needed.more', { n: n - MAX_LISTED }))}` : '');
  const parts = [];
  if (ssoOrgs.length) {
    const names = ssoOrgs.slice(0, MAX_LISTED).map((o) => `<strong>${esc(o.name)}</strong>`).join(', ');
    parts.push(`<div><strong>${esc(tn('sso_unverified.title', ssoOrgs.length))}</strong> `
      + `${esc(t("sso_unverified.body"))} ${names}${more(ssoOrgs.length)} `
      + `<a href="#/settings" style="color:var(--primary, #3b82f6);text-decoration:underline">${esc(t('sso_unverified.settings'))}</a></div>`);
  }
  if (list.length) {
    const shown = list.slice(0, MAX_LISTED).map(link).join(', ');
    parts.push(`<div><strong>${esc(tn('admin_needed.title', list.length))}</strong> `
      + `${esc(t('admin_needed.body'))} ${shown}${more(list.length)}</div>`);
  }
  el.innerHTML = parts.join('<div style="height:8px"></div>');
}

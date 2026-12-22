// Ref 7: warns org owners and org admins about workspaces that have no workspace_admin.
//
// The Entra role sync always applies a removal or demotion, even of a workspace's last
// admin, so a workspace can be left without one. /api/auth/me marks those workspaces
// `needs_admin: true`, and only for callers who are org owner or org admin of the
// workspace's organization (they can still manage it). Re-rendered on every /me refresh,
// so the banner clears as soon as an admin is appointed.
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
  if (!list.length) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = ID;
    el.setAttribute('role', 'alert');
    el.style.cssText = 'margin:12px 24px 0;padding:10px 14px;border:1px solid var(--warning, #d97706);'
      + 'border-radius:8px;background:rgba(217,119,6,0.08);font-size:13px;line-height:1.5';
    app.parentNode.insertBefore(el, app);
  }
  const link = (w) => `<a href="#/workspace/${encodeURIComponent(w.id)}/members">${esc(w.name)}</a>`
    + (w.organization_name ? ` <span style="color:var(--text-muted)">(${esc(w.organization_name)})</span>` : '');
  const shown = list.slice(0, MAX_LISTED).map(link).join(', ');
  const more = list.length > MAX_LISTED ? ` ${esc(t('admin_needed.more', { n: list.length - MAX_LISTED }))}` : '';
  el.innerHTML = `<strong>${esc(tn('admin_needed.title', list.length))}</strong> `
    + `${esc(t('admin_needed.body'))} ${shown}${more}`;
}

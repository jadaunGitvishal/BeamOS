// Ref 7: <option>s for a workspace role select. Roles come from GET /workspaces/:id/roles
// (built-in + the org's custom ones, each with `assignable` for this caller); a role's
// `value` is exactly what the member / invite routes take.
import { t } from '../i18n.js';
import { esc } from '../utils.js';

const BUILTIN = ['workspace_viewer', 'workspace_editor', 'workspace_admin']; // least first

export const roleValue = (m) => (m.custom_role_id ? `custom:${m.custom_role_id}` : m.role);
export const roleName = (m) => m.custom_role_name || t('members.role.' + m.role);

// selected: a role value; currentName labels it when it isn't in the list any more.
// Roles the caller can't assign are left out, except the current one (disabled).
export function roleOptionsHtml(roles, selected, currentName) {
  const list = roles || BUILTIN.map(value => ({ value, builtin: true, assignable: true }));
  const shown = list.filter(r => r.assignable || r.value === selected);
  if (selected && !shown.some(r => r.value === selected)) shown.push({ value: selected, name: currentName || selected, assignable: false });
  const option = (r) => `<option value="${esc(r.value)}"${r.value === selected ? ' selected' : ''}${r.assignable ? '' : ' disabled'}>${
    esc(r.builtin ? t('members.role.' + r.value) : r.name)}</option>`;
  const builtin = shown.filter(r => r.builtin).sort((a, b) => BUILTIN.indexOf(a.value) - BUILTIN.indexOf(b.value));
  const custom = shown.filter(r => !r.builtin);
  return builtin.map(option).join('')
    + (custom.length ? `<optgroup label="${esc(t('roles.custom_group'))}">${custom.map(option).join('')}</optgroup>` : '');
}

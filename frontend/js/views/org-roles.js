// Ref 7: custom roles of an organization (#/organizations/:id/roles). For org owners and
// admins (server: canManageOrgRegions). Lists the built-in roles (read-only) and the org's
// own; create / edit / copy opens a grouped permission checklist.
import { api } from '../api.js';
import { t } from '../i18n.js';
import { esc } from '../utils.js';
import { showToast } from '../components/toast.js';

const GROUPS = ['screens', 'content', 'operations', 'data', 'admin'];

export async function render(container, orgId) {
  const orgName = new URLSearchParams(location.hash.split('?')[1] || '').get('name') || '';
  const back = `#/organizations/${encodeURIComponent(orgId)}/members${orgName ? `?name=${encodeURIComponent(orgName)}` : ''}`;
  container.innerHTML = `
    <div class="page-header">
      <div>
        <h1>${esc(t('roles.title'))}</h1>
        <div class="subtitle">${esc(t('roles.subtitle'))}</div>
      </div>
      <div style="display:flex;gap:8px">
        <a class="btn btn-secondary" href="${esc(back)}" style="text-decoration:none">${esc(t('roles.back'))}</a>
        <button class="btn btn-primary" type="button" id="newRoleBtn" disabled>${esc(t('roles.new'))}</button>
      </div>
    </div>
    <div id="rolesContent" style="color:var(--text-muted);font-size:13px">${esc(t('common.loading'))}</div>`;
  const content = container.querySelector('#rolesContent');
  let data;
  try {
    data = await api.getOrgRoles(orgId);
  } catch (err) {
    content.innerHTML = `<p role="alert" style="color:var(--danger)">${esc(err.message)}</p>`;
    return;
  }
  const reload = () => render(container, orgId);
  const edit = (role) => openRoleModal({ orgId, catalogue: data.permissions, role, onSaved: reload });
  const newBtn = container.querySelector('#newRoleBtn');
  newBtn.disabled = false;
  newBtn.addEventListener('click', () => edit(null));

  const total = data.permissions.length;
  const count = (r) => (r.permissions.length === total ? t('roles.count_all') : t('roles.count', { n: r.permissions.length, total }));
  const cell = 'padding:10px 12px;vertical-align:top';
  const head = (keys) => `<thead><tr style="border-bottom:1px solid var(--border);text-align:left">${
    keys.map(k => `<th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${esc(t(k))}</th>`).join('')}</tr></thead>`;
  const customRow = (r) => `
    <tr style="border-bottom:1px solid var(--border)">
      <td style="${cell}"><strong>${esc(r.name)}</strong>${r.description ? `<div style="color:var(--text-muted);font-size:12px">${esc(r.description)}</div>` : ''}</td>
      <td style="${cell}">${esc(count(r))}</td>
      <td style="${cell}">${esc(String(r.member_count))}</td>
      <td style="${cell};white-space:nowrap">
        <button class="btn btn-secondary btn-sm" type="button" data-edit="${esc(r.id)}">${esc(t('common.edit'))}</button>
        <button class="btn btn-secondary btn-sm" type="button" data-copy="${esc(r.value)}">${esc(t('roles.copy'))}</button>
        <button class="btn btn-danger btn-sm" type="button" data-delete="${esc(r.id)}">${esc(t('common.delete'))}</button>
      </td>
    </tr>`;
  content.style.cssText = '';
  content.innerHTML = `
    <div class="settings-section">
      <h3>${esc(t('roles.custom'))}</h3>
      ${data.custom.length ? `<div class="table-wrap"><table style="width:100%;border-collapse:collapse;font-size:13px;min-width:560px">
        ${head(['roles.col_name', 'roles.col_permissions', 'roles.col_members', 'roles.col_actions'])}
        <tbody>${data.custom.map(customRow).join('')}</tbody></table></div>`
        : `<p style="color:var(--text-muted);font-size:13px">${esc(t('roles.none'))}</p>`}
    </div>
    <div class="settings-section">
      <h3>${esc(t('roles.builtin'))}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${esc(t('roles.builtin_note'))}</p>
      <div class="table-wrap"><table style="width:100%;border-collapse:collapse;font-size:13px;min-width:420px">
        ${head(['roles.col_name', 'roles.col_permissions', 'roles.col_actions'])}
        <tbody>${data.builtin.map(r => `
          <tr style="border-bottom:1px solid var(--border)">
            <td style="${cell}">${esc(t('members.role.' + r.value))}</td>
            <td style="${cell}">${esc(count(r))}</td>
            <td style="${cell}"><button class="btn btn-secondary btn-sm" type="button" data-copy="${esc(r.value)}">${esc(t('roles.copy'))}</button></td>
          </tr>`).join('')}</tbody></table></div>
    </div>`;

  content.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => edit(data.custom.find(r => r.id === b.dataset.edit))));
  content.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', () => {
    const src = [...data.custom, ...data.builtin].find(r => r.value === b.dataset.copy);
    const name = src.name || t('members.role.' + src.value);
    edit({ name: t('roles.copy_name', { name }), description: src.description || '', permissions: src.permissions });
  }));
  content.querySelectorAll('[data-delete]').forEach(b => b.addEventListener('click', async () => {
    const role = data.custom.find(r => r.id === b.dataset.delete);
    if (!confirm(t('roles.delete_confirm', { name: role.name }))) return;
    b.disabled = true;
    try {
      await api.deleteOrgRole(orgId, role.id);
      showToast(t('roles.deleted'), 'success');
      reload();
    } catch (err) {
      showToast(err.message, 'error');
      b.disabled = false;
    }
  }));
}

// role: null (new), { id, ... } (edit) or { name, permissions } without id (a copy).
function openRoleModal({ orgId, catalogue, role, onSaved }) {
  const held = new Set(role?.permissions || []);
  const opener = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const group = (g) => `
    <fieldset data-group="${g}" style="border:1px solid var(--border);border-radius:6px;padding:10px 12px;margin:0 0 12px">
      <legend style="padding:0 6px;font-weight:600;font-size:13px">${esc(t('roles.group.' + g))}
        <button type="button" class="btn btn-secondary btn-sm" data-all style="margin-left:8px;padding:1px 8px;font-size:11px"></button></legend>
      ${catalogue.filter(p => p.group === g).map(p => `
        <label style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;cursor:pointer">
          <input type="checkbox" value="${esc(p.key)}"${held.has(p.key) ? ' checked' : ''} style="margin-top:3px">
          <span><span style="font-size:13px">${esc(p.label)}</span><br><span style="color:var(--text-muted);font-size:12px">${esc(p.description)}</span></span>
        </label>`).join('')}
    </fieldset>`;
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="roleModalTitle" style="max-width:640px;width:calc(100% - 32px)">
      <div class="modal-header"><h3 id="roleModalTitle">${esc(t(role?.id ? 'roles.edit_title' : 'roles.new_title'))}</h3></div>
      <div class="modal-body" style="max-height:65vh;overflow:auto">
        <div class="form-group"><label for="roleName">${esc(t('roles.col_name'))}</label>
          <input id="roleName" class="input" maxlength="80" style="width:100%" value="${esc(role?.name || '')}" autocomplete="off"></div>
        <div class="form-group"><label for="roleDesc">${esc(t('roles.description'))}</label>
          <input id="roleDesc" class="input" maxlength="500" style="width:100%" value="${esc(role?.description || '')}" autocomplete="off"></div>
        <p style="color:var(--text-muted);font-size:12px;margin:4px 0 12px">${esc(t('roles.view_note'))}</p>
        ${role?.id && role.member_count ? `<p style="font-size:12px;margin:0 0 12px">${esc(t('roles.live_note', { n: role.member_count }))}</p>` : ''}
        ${GROUPS.map(group).join('')}
      </div>
      <div class="modal-footer">
        <div id="roleError" role="alert" style="color:var(--danger);font-size:13px;margin-right:auto"></div>
        <button class="btn btn-secondary" type="button" id="roleCancel">${esc(t('common.cancel'))}</button>
        <button class="btn btn-primary" type="button" id="roleSave">${esc(t('common.save'))}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const $ = (s) => overlay.querySelector(s);
  const boxes = (el) => [...el.querySelectorAll('input[type=checkbox]')];
  const syncAll = (fs) => {
    fs.querySelector('[data-all]').textContent = t(boxes(fs).every(b => b.checked) ? 'roles.clear_all' : 'roles.select_all');
  };
  overlay.querySelectorAll('fieldset').forEach(fs => {
    syncAll(fs);
    fs.addEventListener('change', () => syncAll(fs));
    fs.querySelector('[data-all]').addEventListener('click', () => {
      const on = !boxes(fs).every(b => b.checked);
      boxes(fs).forEach(b => { b.checked = on; });
      syncAll(fs);
    });
  });
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); opener?.focus?.(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  $('#roleCancel').addEventListener('click', close);
  $('#roleName').focus();
  $('#roleSave').addEventListener('click', async () => {
    const body = { name: $('#roleName').value.trim(), description: $('#roleDesc').value.trim(), permissions: boxes(overlay).filter(b => b.checked).map(b => b.value) };
    if (!body.name) { $('#roleError').textContent = t('roles.name_required'); $('#roleName').focus(); return; }
    $('#roleSave').disabled = true;
    $('#roleError').textContent = '';
    try {
      if (role?.id) await api.updateOrgRole(orgId, role.id, body);
      else await api.createOrgRole(orgId, body);
      close();
      showToast(t('roles.saved'), 'success');
      onSaved();
    } catch (err) {
      $('#roleError').textContent = err.message;
      $('#roleSave').disabled = false;
    }
  });
}

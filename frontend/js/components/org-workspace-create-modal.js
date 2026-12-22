// Create-Workspace modal: a named workspace in an organization (PMI: one per
// territory), via POST /api/organizations/:orgId/workspaces. Opened from the
// organization page (views/org-members.js) for platform admins and the org's
// owners/admins; the server re-checks (canManageOrgRegions).
//
// Region is optional. With no region picked a warning is shown (not a block):
// regional viewers only see workspaces that sit in a region. Styled like
// org-member-add-modal.js / admin-create-org-modal.js.
import { api } from '../api.js';
import { t } from '../i18n.js';

const NAME_MAX = 80; // server: lib/workspace-name.js WORKSPACE_NAME_MAX

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

// Regions come back flat (id, name, level, parent_id); list them as a tree,
// parents first, children indented under them.
function regionOptions(regions) {
  const byParent = new Map();
  for (const r of regions) {
    const key = r.parent_id || '';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(r);
  }
  const ids = new Set(regions.map(r => r.id));
  const out = [];
  const walk = (parentKey, depth) => {
    for (const r of (byParent.get(parentKey) || []).sort((a, b) => a.name.localeCompare(b.name))) {
      const level = r.level ? ` · ${t('regions.level.' + r.level)}` : '';
      out.push(`<option value="${esc(r.id)}">${'  '.repeat(depth)}${esc(r.name)}${esc(level)}</option>`);
      walk(r.id, depth + 1);
    }
  };
  walk('', 0);
  // Orphans (parent not in the list) - shouldn't happen, but never hide a region.
  for (const r of regions) {
    if (r.parent_id && !ids.has(r.parent_id)) out.push(`<option value="${esc(r.id)}">${esc(r.name)}</option>`);
  }
  return out.join('');
}

export function openCreateWorkspaceModal(org, opts = {}) {
  const { onSuccess } = opts;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <h3>${org.name ? t('org_workspace.modal.title_in', { org: esc(org.name) }) : t('org_workspace.modal.title')}</h3>
        <button class="btn-icon" type="button" data-ws-create-close aria-label="Close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label for="wsCreateName">${t('org_workspace.modal.name_label')}</label>
          <input id="wsCreateName" type="text" class="input" maxlength="${NAME_MAX}" placeholder="${esc(t('org_workspace.modal.name_placeholder'))}" style="width:100%" autocomplete="off">
          <div style="color:var(--text-muted);font-size:11px;margin-top:4px">${esc(t('org_workspace.modal.name_hint'))}</div>
        </div>
        <div class="form-group">
          <label for="wsCreateRegion">${t('org_workspace.modal.region_label')}</label>
          <select id="wsCreateRegion" class="input" style="width:100%;background:var(--bg-input)" disabled>
            <option value="">${esc(t('org_workspace.modal.region_none'))}</option>
          </select>
          <div id="wsCreateRegionError" style="display:none;color:var(--text-muted);font-size:12px;margin-top:4px"></div>
        </div>
        <div id="wsCreateNoRegion" role="status" style="color:var(--warning);font-size:12px;margin-top:4px">${esc(t('org_workspace.modal.no_region_warning'))}</div>
        <div id="wsCreateError" style="display:none;color:var(--danger);font-size:13px;margin-top:8px"></div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" type="button" data-ws-create-close>${t('common.cancel')}</button>
        <button class="btn btn-primary" type="button" id="wsCreateSave">${t('org_workspace.modal.create')}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const nameInput = overlay.querySelector('#wsCreateName');
  const regionSelect = overlay.querySelector('#wsCreateRegion');
  const regionError = overlay.querySelector('#wsCreateRegionError');
  const noRegion = overlay.querySelector('#wsCreateNoRegion');
  const errorEl = overlay.querySelector('#wsCreateError');
  const saveBtn = overlay.querySelector('#wsCreateSave');
  nameInput.focus();

  const syncWarning = () => { noRegion.style.display = regionSelect.value ? 'none' : 'block'; };
  regionSelect.addEventListener('change', syncWarning);
  syncWarning();

  api.getOrgRegions(org.id).then((regions) => {
    if (!overlay.isConnected) return;
    regionSelect.insertAdjacentHTML('beforeend', regionOptions(regions || []));
    regionSelect.disabled = false;
  }).catch((err) => {
    if (!overlay.isConnected) return;
    regionError.textContent = t('org_workspace.modal.region_load_error', { error: err.message || '' });
    regionError.style.display = 'block';
  });

  function close() { overlay.remove(); document.removeEventListener('keydown', onKey); }
  function onKey(e) {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && e.target === nameInput) save();
  }
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelectorAll('[data-ws-create-close]').forEach(b => b.addEventListener('click', close));

  function showError(msg) { errorEl.textContent = msg; errorEl.style.display = 'block'; }
  function mapError(err) {
    const msg = err?.message || '';
    if (/already exists in this organization/i.test(msg)) return t('org_workspace.error.duplicate');
    return t('org_workspace.error.generic', { error: msg });
  }

  async function save() {
    errorEl.style.display = 'none';
    const name = nameInput.value.trim();
    if (!name) { showError(t('org_workspace.error.empty')); return; }
    if (name.length > NAME_MAX) { showError(t('org_workspace.error.too_long')); return; }
    saveBtn.disabled = true;
    saveBtn.textContent = t('org_workspace.modal.creating');
    try {
      const result = await api.createOrgWorkspace(org.id, name, regionSelect.value || null);
      close();
      if (typeof onSuccess === 'function') onSuccess(result);
    } catch (err) {
      saveBtn.disabled = false;
      saveBtn.textContent = t('org_workspace.modal.create');
      showError(mapError(err));
    }
  }

  saveBtn.addEventListener('click', save);
}

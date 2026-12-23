// Platform admin: set, correct or clear another user's mobile number
// (PUT /api/admin/users/:id/phone - platform_admin only on the server). Clearing a
// number never affects the user's email sign-in.
import { t } from '../i18n.js';
import { phoneFieldHtml, readPhone, validPhone, defaultCountryCode } from './phone-input.js';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function putPhone(userId, body) {
  const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/phone`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${localStorage.getItem('token')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// user: { id, email, phone }. onSaved(): called after a change.
export async function openAdminPhoneModal(user, { onSaved } = {}) {
  const cc = await defaultCountryCode();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <h3>${esc(t('phone.admin_edit_title', { email: user.email }))}</h3>
        <button class="btn-icon" type="button" data-phone-close aria-label="Close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
      <div class="modal-body">
        <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${esc(t('phone.admin_edit_desc'))}</p>
        ${phoneFieldHtml({ idPrefix: 'adminPhone', label: t('phone.label'), cc, value: user.phone || '', required: false })}
        <div id="adminPhoneError" style="display:none;color:var(--danger);font-size:13px;margin-top:8px"></div>
      </div>
      <div class="modal-footer">
        ${user.phone ? `<button class="btn btn-danger" type="button" id="adminPhoneClear" style="margin-right:auto">${esc(t('phone.admin_clear'))}</button>` : ''}
        <button class="btn btn-secondary" type="button" data-phone-close>${esc(t('members.modal.cancel'))}</button>
        <button class="btn btn-primary" type="button" id="adminPhoneSave">${esc(t('phone.settings_save'))}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const errorEl = overlay.querySelector('#adminPhoneError');
  const showError = (msg) => { errorEl.textContent = msg; errorEl.style.display = 'block'; };
  function close() { overlay.remove(); document.removeEventListener('keydown', onKey); }
  function onKey(e) { if (e.key === 'Escape') close(); }
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelectorAll('[data-phone-close]').forEach((b) => b.addEventListener('click', close));
  overlay.querySelector('#adminPhoneNumber').focus();

  async function save(body) {
    errorEl.style.display = 'none';
    try {
      await putPhone(user.id, body);
      close();
      if (typeof onSaved === 'function') onSaved();
    } catch (err) {
      showError(err.message);
    }
  }

  overlay.querySelector('#adminPhoneSave').addEventListener('click', () => {
    const mobile = readPhone('adminPhone', overlay);
    if (!mobile.phone) return showError(t('auth.error_phone_required'));
    if (!validPhone(mobile)) return showError(t('auth.error_phone_invalid'));
    save({ phone: mobile.phone, phoneCountryCode: mobile.countryCode });
  });
  overlay.querySelector('#adminPhoneClear')?.addEventListener('click', () => save({ phone: '' }));
}

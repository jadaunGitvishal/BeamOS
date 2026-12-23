// Reminds a password (local) account without a mobile number to add one, so they can
// also sign in with it. A reminder only: nothing is blocked, and it can be dismissed
// for the rest of the browser session. Re-rendered on every /me refresh, so it goes
// away once a number is saved.
import { t } from '../i18n.js';
import { esc } from '../utils.js';

const ID = 'phoneReminder';
const DISMISSED = 'phone_reminder_dismissed';

export function renderPhoneReminder(user) {
  let el = document.getElementById(ID);
  let dismissed = false;
  try { dismissed = sessionStorage.getItem(DISMISSED) === '1'; } catch { /* storage off */ }
  const show = user && user.auth_provider === 'local' && !user.phone && !user.must_change_password && !dismissed;
  if (!show) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = ID;
    el.setAttribute('role', 'status');
    // Fixed bottom-left (the admin-needed card uses bottom-right).
    el.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:890;max-width:360px;'
      + 'padding:10px 12px;border:1px solid var(--border);border-left:4px solid var(--accent, #3b82f6);border-radius:8px;'
      + 'background:var(--bg-card, #1e1e2a);color:var(--text, inherit);box-shadow:0 6px 24px rgba(0,0,0,0.3);'
      + 'font-size:13px;line-height:1.5;display:flex;gap:10px;align-items:flex-start';
    document.body.appendChild(el);
  }
  el.innerHTML = `<div style="flex:1">${esc(t('phone.reminder'))} `
    + `<a href="#/settings" style="color:var(--accent, #3b82f6);text-decoration:underline">${esc(t('phone.reminder_action'))}</a></div>`
    + `<button type="button" class="btn-icon" aria-label="${esc(t('phone.reminder_dismiss'))}" style="padding:0;line-height:1">&times;</button>`;
  el.querySelector('button').addEventListener('click', () => {
    try { sessionStorage.setItem(DISMISSED, '1'); } catch { /* storage off */ }
    el.remove();
  });
}

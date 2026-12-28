// Mobile number field with a country code selector, shared by the sign-up / first
// setup form, the Add User modal, Settings and the platform admin's Users page.
//
// The preselected country code comes from the server (GET /api/auth/config
// phone_default_country_code, i.e. FIELD_AUTH_DEFAULT_CC), never a value hard-coded
// here. A number typed with a leading "+" keeps its own country code; the selector is
// used only for a number typed without one. The server normalises and validates
// again (server/lib/field-phone.js); validPhone() below is only for a quick message
// before the request.
import { t } from '../i18n.js';

// Common calling codes. The server's default is added if it is not in this list.
const COUNTRY_CODES = [
  ['91', 'IN'], ['1', 'US/CA'], ['44', 'GB'], ['971', 'AE'], ['966', 'SA'], ['974', 'QA'],
  ['965', 'KW'], ['968', 'OM'], ['973', 'BH'], ['65', 'SG'], ['60', 'MY'], ['61', 'AU'],
  ['64', 'NZ'], ['49', 'DE'], ['33', 'FR'], ['39', 'IT'], ['34', 'ES'], ['31', 'NL'],
  ['41', 'CH'], ['353', 'IE'], ['27', 'ZA'], ['234', 'NG'], ['254', 'KE'], ['20', 'EG'],
  ['977', 'NP'], ['880', 'BD'], ['94', 'LK'], ['92', 'PK'], ['86', 'CN'], ['81', 'JP'],
  ['82', 'KR'], ['62', 'ID'], ['63', 'PH'], ['66', 'TH'], ['84', 'VN'], ['55', 'BR'],
  ['52', 'MX'],
];

let configPromise = null;
// The server's default country code (digits), fetched once per page load.
export function defaultCountryCode() {
  return authConfig().then((c) => String(c.phone_default_country_code || '').replace(/\D/g, ''));
}

// GET /api/auth/config, once per page load.
export function authConfig() {
  if (!configPromise) {
    configPromise = fetch('/api/auth/config')
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}));
  }
  return configPromise;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Markup for the field. idPrefix: element ids are `${idPrefix}Cc` and `${idPrefix}Number`.
// cc: the preselected country code (await defaultCountryCode()). value: an existing
// E.164 number to show (typed as-is, so its "+" country code wins over the selector).
export function phoneFieldHtml({ idPrefix, label, cc, value = '', required = true, hint = '' }) {
  const codes = COUNTRY_CODES.some(([c]) => c === cc) || !cc ? COUNTRY_CODES : [[cc, ''], ...COUNTRY_CODES];
  const options = codes
    .map(([c, name]) => `<option value="${esc(c)}"${c === cc ? ' selected' : ''}>+${esc(c)}${name ? ` ${esc(name)}` : ''}</option>`)
    .join('');
  return `
    <div class="form-group">
      <label for="${esc(idPrefix)}Number">${esc(label)}${required ? ' *' : ''}</label>
      <div style="display:flex;gap:8px">
        <select id="${esc(idPrefix)}Cc" class="input" style="width:auto;flex:0 0 auto" aria-label="${esc(t('phone.country_code'))}">${options}</select>
        <input id="${esc(idPrefix)}Number" type="tel" inputmode="tel" autocomplete="tel-national" class="input" style="flex:1;min-width:0"
          placeholder="${esc(t('phone.placeholder'))}" value="${esc(value)}">
      </div>
      ${hint ? `<p style="color:var(--text-muted);font-size:11px;margin-top:4px">${esc(hint)}</p>` : ''}
    </div>`;
}

// { phone, countryCode } as typed, for the request body.
export function readPhone(idPrefix, root = document) {
  const num = root.querySelector(`#${idPrefix}Number`);
  const cc = root.querySelector(`#${idPrefix}Cc`);
  return { phone: num ? num.value.trim() : '', countryCode: cc ? cc.value : '' };
}

// Mirrors server/lib/field-phone.js normalizePhone: the canonical "+<digits>" form,
// or null when the number can't be valid. For an early message only.
export function normalizePhone(raw, cc) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[\s().-]/g, '');
  const CC = String(cc || '').replace(/\D/g, '');
  let e164;
  if (trimmed.startsWith('+')) {
    e164 = '+' + trimmed.slice(1).replace(/\D/g, '');
  } else {
    const digits = trimmed.replace(/\D/g, '').replace(/^0+/, '');
    if (digits.length < 7) return null;
    if (CC && digits.startsWith(CC) && digits.length >= CC.length + 10) e164 = '+' + digits;
    else if (CC) e164 = '+' + CC + digits;
    else e164 = '+' + digits;
  }
  return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null;
}

export function validPhone({ phone, countryCode }) {
  // Same character rule as the server (lib/user-phone.js looksLikePhone).
  if (!/^\+?[\d\s().-]+$/.test(String(phone || '').trim())) return false;
  return !!normalizePhone(phone, countryCode);
}

// For a form rendered before the server's default was known: select it once fetched
// (adding it to the list if missing), unless the user already picked another code.
export async function applyDefaultCountryCode(idPrefix, root = document) {
  const cc = await defaultCountryCode();
  const sel = root.querySelector(`#${idPrefix}Cc`);
  if (!sel || !cc || sel.dataset.touched) return;
  if (![...sel.options].some((o) => o.value === cc)) {
    const opt = document.createElement('option');
    opt.value = cc;
    opt.textContent = `+${cc}`;
    sel.prepend(opt);
  }
  sel.value = cc;
}

export function trackCountryCodeChoice(idPrefix, root = document) {
  const sel = root.querySelector(`#${idPrefix}Cc`);
  if (sel) sel.addEventListener('change', () => { sel.dataset.touched = '1'; });
}

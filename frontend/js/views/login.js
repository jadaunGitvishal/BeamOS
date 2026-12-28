import { showToast } from "../components/toast.js";
import { t } from "../i18n.js";
import { phoneFieldHtml, readPhone, validPhone } from "../components/phone-input.js";
import { takeGoogleReturn } from "../components/google-account.js";
import { cleanCode, isCode, otpErrorText, postOtp, resendCountdown } from "../components/mobile-code.js";

let authConfig = null;

async function loadAuthConfig() {
  if (authConfig) return authConfig;
  const res = await fetch("/api/auth/config");
  authConfig = await res.json();
  return authConfig;
}

// #15: resolve instance/default branding for the (pre-login) login page.
// Public endpoint: custom-domain match -> platform default -> ScreenTinker.
async function loadLoginBranding() {
  try {
    const res = await fetch(
      "/api/branding?domain=" + encodeURIComponent(location.hostname),
    );
    if (!res.ok) return {};
    return await res.json();
  } catch {
    return {};
  }
}

function brandEsc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

// Apply document-level branding (colors, favicon, title, custom CSS) for login.
function applyLoginBrandingDoc(b) {
  const root = document.documentElement;
  if (b.primary_color) root.style.setProperty("--accent", b.primary_color);
  if (b.bg_color) root.style.setProperty("--bg-primary", b.bg_color);
  if (b.brand_name) document.title = b.brand_name;
  if (b.favicon_url) {
    document
      .querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')
      .forEach((l) => l.setAttribute("href", b.favicon_url));
  }
  if (b.custom_css) {
    let style = document.getElementById("wl-custom-css");
    if (!style) {
      style = document.createElement("style");
      style.id = "wl-custom-css";
      document.head.appendChild(style);
    }
    style.textContent = b.custom_css;
  }
}

// Microsoft sign-in is hidden on this page. The server side is unchanged.
const SHOW_MICROSOFT = false;

// A light color (#rgb or #rrggbb), so text on it has to be dark.
function isLight(color) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color || "").trim());
  if (!m) return false;
  const hex = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 > 160;
}

// A typed value that is a mobile number, not an email.
const isNumber = (value) => /^\+?[\d\s().-]+$/.test(value) && value.replace(/\D/g, "").length >= 7;

export async function render(container) {
  const [config, branding] = await Promise.all([
    loadAuthConfig(),
    loadLoginBranding(),
  ]);
  const isSetup = config.needsSetup;
  // The country code the mobile number selectors preselect: the server's setting.
  const defaultCc = String(config.phone_default_country_code || "").replace(/\D/g, "");
  // // registration_enabled may be absent on older servers — treat as enabled for back-compat
  // const canRegister = config.registration_enabled !== false;

  // Registration is permanently disabled at the code level for BeamOS. This
  // is intentionally hardcoded to false, ignoring whatever the server config
  // says - so the "Create Account" option can never reappear even if
  // DISABLE_REGISTRATION were ever accidentally unset.
  const canRegister = false;

  // The first setup creates the first account: only what works without one.
  const otpOn = config.otp_enabled === true;
  const showGoogle = !isSetup || config.googleEnabled;
  const unavailable = `<span class="login-option-note">${t("login.unavailable")}</span>`;
  const divider = `
          <div class="login-divider"><hr><span>${t("auth.divider_or")}</span><hr></div>`;

  applyLoginBrandingDoc(branding);
  const brandName = branding.brand_name || "BeamOS";
  // Branded logo if set, else the default ScreenTinker glyph.
  // const logoHtml = branding.logo_url
  //   ? `<img src="${brandEsc(branding.logo_url)}" alt="${brandEsc(brandName)}" style="max-height:48px;max-width:200px;margin:0 auto 12px;display:block">`
  //   : `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2" style="margin:0 auto 12px">
  //           <rect x="2" y="3" width="20" height="14" rx="2" ry="2"/>
  //           <line x1="8" y1="21" x2="16" y2="21"/>
  //           <line x1="12" y1="17" x2="12" y2="21"/>
  //         </svg>`;
  const logoHtml = `<img src="/assets/icon-192-v2.png" alt="${brandEsc(brandName)}" style="max-height:48px;max-width:200px;margin:0 auto 12px;display:block">`;

  container.innerHTML = `
    <div class="login-page${isLight(branding.bg_color) ? " login-light-bg" : ""}${isLight(branding.primary_color) ? " login-light-accent" : ""}">
      <div style="width:400px;max-width:100%">
        <div style="text-align:center;margin-bottom:32px">
          ${logoHtml}
          <h1 style="font-size:24px;font-weight:700;color:var(--accent)">${brandEsc(brandName)}</h1>
          <p class="login-outside" style="font-size:13px;margin-top:4px">
            ${isSetup ? t("auth.subtitle_setup") : t("auth.subtitle_signin")}
          </p>
          ${!isSetup && canRegister ? `<p style="color:var(--warning);font-size:12px;margin-top:8px">${t("auth.trial_notice")}</p>` : ""}
        </div>

        <div style="background:var(--bg-card);border:1px solid var(--border);border-radius:var(--radius-lg);padding:24px">
          <div id="googleOption">
          ${
            showGoogle
              ? `
            <button class="btn btn-secondary login-option" id="googleSignInBtn" ${config.googleEnabled ? "" : "disabled"}>
              <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/>
                <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
                <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/>
                <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
              </svg>
              <span>${t("login.google")}</span>${config.googleEnabled ? "" : unavailable}
            </button>
            ${divider}`
              : ""
          }
          </div>

          <!-- Local Auth Form -->
          <div id="localAuthForm">
            ${
              isSetup
                ? `
            <div class="form-group">
              <label for="loginEmail">${t("auth.email")} *</label>
              <input type="email" id="loginEmail" class="input" placeholder="${t("auth.placeholder_email")}" autocomplete="email">
            </div>
            ${phoneFieldHtml({ idPrefix: "setupPhone", label: t("phone.label"), cc: defaultCc, hint: t("phone.signin_hint") })}
            `
                : `
            <div class="form-group">
              <label for="loginIdentifier">${t("auth.email")}</label>
              <input type="text" id="loginIdentifier" class="input" inputmode="email" placeholder="${t("auth.placeholder_email")}" autocomplete="username" autocapitalize="off" spellcheck="false">
              <div id="numberOffer" class="login-offer" role="status" hidden>
                <span>${t(otpOn ? "login.number_typed" : "login.use_email")}</span>
                ${otpOn ? `<button type="button" id="numberOfferBtn">${t("otp.signin")}</button>` : ""}
              </div>
            </div>
            `
            }
            <div class="form-group">
              <label for="loginPassword">${t("auth.password")}</label>
              <input type="password" id="loginPassword" class="input" placeholder="${t("auth.placeholder_password")}" autocomplete="current-password">
              ${isSetup ? "" : `<p class="login-hint">${t("login.password_hint")}</p>`}
            </div>
            ${
              isSetup
                ? `
            <div class="form-group">
              <label>${t("auth.name")}</label>
              <input type="text" id="loginName" class="input" placeholder="${t("auth.placeholder_name")}">
            </div>
            `
                : ""
            }
            <button class="btn btn-primary" id="loginBtn" style="width:100%;justify-content:center;padding:10px">
              ${isSetup ? t("auth.create_admin_account") : t("auth.sign_in")}
            </button>
            ${
              !isSetup && canRegister
                ? `
            <button class="btn btn-secondary" id="showRegisterBtn" style="width:100%;justify-content:center;padding:10px;margin-top:8px">
              ${t("auth.create_account")}
            </button>
            `
                : ""
            }
          </div>

          <!-- Register form (hidden by default) -->
          <div id="registerForm" style="display:none">
            <div class="form-group">
              <label>${t("auth.name")}</label>
              <input type="text" id="regName" class="input" placeholder="${t("auth.placeholder_name")}">
            </div>
            <div class="form-group">
              <label>${t("auth.email")} *</label>
              <input type="email" id="regEmail" class="input" placeholder="${t("auth.placeholder_email")}">
            </div>
            ${phoneFieldHtml({ idPrefix: "regPhone", label: t("phone.label"), cc: defaultCc, hint: t("phone.signin_hint") })}
            <div class="form-group">
              <label>${t("auth.password")}</label>
              <input type="password" id="regPassword" class="input" placeholder="${t("auth.placeholder_register_password")}">
            </div>
            <button class="btn btn-primary" id="registerBtn" style="width:100%;justify-content:center;padding:10px">
              ${t("auth.create_account")}
            </button>
            <button class="btn btn-secondary" id="showLoginBtn" style="width:100%;justify-content:center;padding:10px;margin-top:8px">
              ${t("auth.back_to_signin")}
            </button>
          </div>

          <!-- Sign in with a code sent to a verified mobile number: the number, then the code -->
          <div id="otpPhoneForm" style="display:none">
            <h2 style="font-size:16px;margin-bottom:6px">${t("otp.signin")}</h2>
            <p style="color:var(--text-secondary);font-size:12px;margin-bottom:12px">${t("otp.signin_hint")}</p>
            ${config.otp_enabled ? phoneFieldHtml({ idPrefix: "otpPhone", label: t("otp.phone_label"), cc: defaultCc, required: false }) : ""}
            <button class="btn btn-primary" id="otpSendBtn" style="width:100%;justify-content:center;padding:10px">${t("otp.send")}</button>
            <button class="btn btn-secondary" id="otpPhoneBackBtn" style="width:100%;justify-content:center;padding:10px;margin-top:8px">${t("auth.back_to_signin")}</button>
          </div>
          <div id="otpCodeForm" style="display:none">
            <h2 style="font-size:16px;margin-bottom:6px">${t("otp.signin")}</h2>
            <p id="otpSentText" style="color:var(--text-secondary);font-size:12px;margin-bottom:12px"></p>
            <div class="form-group">
              <label for="otpCode">${t("otp.code_label")}</label>
              <input type="text" id="otpCode" class="input" inputmode="numeric" autocomplete="one-time-code" maxlength="10" style="font-family:monospace;letter-spacing:1px">
            </div>
            <button class="btn btn-primary" id="otpVerifyBtn" style="width:100%;justify-content:center;padding:10px">${t("auth.sign_in")}</button>
            <button class="btn btn-secondary" id="otpResendBtn" style="width:100%;justify-content:center;padding:10px;margin-top:8px">${t("otp.resend")}</button>
            <button class="btn btn-secondary" id="otpCodeBackBtn" style="width:100%;justify-content:center;padding:10px;margin-top:8px">${t("auth.back_to_signin")}</button>
          </div>

          <!-- Two-factor code step (shown after the first step when the account uses it) -->
          <div id="mfaForm" style="display:none">
            <h2 style="font-size:16px;margin-bottom:6px">${t("mfa.title")}</h2>
            <p style="color:var(--text-secondary);font-size:12px;margin-bottom:12px">${t("mfa.desc")}</p>
            <div class="form-group">
              <label for="mfaCode">${t("mfa.code_label")}</label>
              <input type="text" id="mfaCode" class="input" placeholder="${t("mfa.code_placeholder")}" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="32" style="font-family:monospace;letter-spacing:1px">
            </div>
            <button class="btn btn-primary" id="mfaVerifyBtn" style="width:100%;justify-content:center;padding:10px">${t("mfa.verify")}</button>
            <button class="btn btn-secondary" id="mfaBackBtn" style="width:100%;justify-content:center;padding:10px;margin-top:8px">${t("mfa.back")}</button>
          </div>

          <!-- After a recovery-code sign-in: how many codes are left -->
          <div id="mfaRecoveryNotice" style="display:none">
            <h2 style="font-size:16px;margin-bottom:6px">${t("mfa.recovery_used_title")}</h2>
            <p id="mfaRecoveryText" style="font-size:13px;margin-bottom:8px"></p>
            <p id="mfaRecoveryAdvice" style="color:var(--warning);font-size:12px;margin-bottom:12px"></p>
            <button class="btn btn-primary" id="mfaContinueBtn" style="width:100%;justify-content:center;padding:10px">${t("mfa.continue")}</button>
          </div>

          <div id="altSignIn">
          ${
            isSetup
              ? ""
              : `${divider}
          <button class="btn btn-secondary login-option" id="otpSignInBtn" ${otpOn ? "" : "disabled"}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2"/><line x1="11" y1="18" x2="13" y2="18"/></svg>
            <span>${t("login.phone")}</span>${otpOn ? "" : unavailable}
          </button>
          `
          }

          ${
            SHOW_MICROSOFT && config.microsoftEnabled
              ? `
          <button class="btn btn-secondary" id="microsoftSignInBtn" style="width:100%;justify-content:center;padding:10px;gap:8px;margin-top:8px">
            <svg width="18" height="18" viewBox="0 0 21 21">
              <rect x="1" y="1" width="9" height="9" fill="#f25022"/>
              <rect x="11" y="1" width="9" height="9" fill="#7fba00"/>
              <rect x="1" y="11" width="9" height="9" fill="#00a4ef"/>
              <rect x="11" y="11" width="9" height="9" fill="#ffb900"/>
            </svg>
            ${t("auth.signin_microsoft")}
          </button>
          `
              : ""
          }
          </div>
        </div>

        <!-- Support Access (collapsible) -->
        <details id="supportAccess" style="margin-top:16px">
          <summary class="login-outside" style="font-size:11px;cursor:pointer;text-align:center">${t("auth.support_access")}</summary>
          <div style="margin-top:8px">
            <input type="text" id="supportToken" class="input" placeholder="${t("auth.support_token_placeholder")}" style="font-family:monospace">
            <button class="btn btn-secondary" id="supportLoginBtn" style="width:100%;justify-content:center;padding:8px;margin-top:6px;font-size:12px">${t("auth.support_authenticate")}</button>
          </div>
        </details>

        <p id="loginError" style="color:var(--danger);font-size:12px;text-align:center;margin-top:12px;display:none"></p>
        <p class="login-outside" style="text-align:center;margin-top:16px;font-size:11px">
          <a href="/legal/terms.html" target="_blank" style="text-decoration:underline">${t("auth.terms")}</a>
          &nbsp;&middot;&nbsp;
          <a href="/legal/privacy.html" target="_blank" style="text-decoration:underline">${t("auth.privacy")}</a>
        </p>
      </div>
    </div>
  `;

  setupHandlers(config, isSetup);
}

function setupHandlers(config, isSetup) {
  const showError = (msg) => {
    const el = document.getElementById("loginError");
    el.textContent = msg;
    el.style.display = "block";
  };
  // Ref 5: the user's organization is SSO-only - show the server's message and
  // point at the Microsoft button by promoting it to the primary button style.
  const showAuthError = (data) => {
    showError(data.error);
    if (data.code !== "SSO_REQUIRED") return;
    const msBtn = document.getElementById("microsoftSignInBtn");
    if (!msBtn) return;
    msBtn.classList.replace("btn-secondary", "btn-primary");
    msBtn.scrollIntoView({ block: "center", behavior: "smooth" });
    msBtn.focus();
  };

  // The previous session was ended by the server because the organization requires
  // Microsoft sign-in (js/api.js signOut, stored as { message, at }). Shown for a minute
  // after sign-out: this page can render more than once on the way here.
  try {
    const stored = JSON.parse(sessionStorage.getItem("signout_reason") || "null");
    if (stored && stored.message && Date.now() - stored.at < 60000) {
      showAuthError({ code: stored.code || "SSO_REQUIRED", error: stored.message });
    } else if (stored) {
      sessionStorage.removeItem("signout_reason");
    }
  } catch {
    sessionStorage.removeItem("signout_reason");
  }

  // Support token login
  document
    .getElementById("supportLoginBtn")
    ?.addEventListener("click", async () => {
      const token = document.getElementById("supportToken")?.value.trim();
      if (!token) {
        showError(t("auth.error_paste_support_token"));
        return;
      }
      try {
        const res = await fetch("/api/auth/support", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
        });
        const data = await res.json();
        if (!res.ok) {
          showError(data.error);
          return;
        }
        onAuthSuccess(data);
      } catch (err) {
        showError(t("auth.error_support_failed"));
      }
    });

  // Local login/register
  if (isSetup) {
    document
      .getElementById("loginBtn")
      ?.addEventListener("click", () => doRegister(true));
  } else {
    document.getElementById("loginBtn")?.addEventListener("click", doLogin);
    document
      .getElementById("showRegisterBtn")
      ?.addEventListener("click", () => {
        document.getElementById("localAuthForm").style.display = "none";
        document.getElementById("registerForm").style.display = "block";
      });
    document.getElementById("showLoginBtn")?.addEventListener("click", () => {
      document.getElementById("localAuthForm").style.display = "block";
      document.getElementById("registerForm").style.display = "none";
    });
    document
      .getElementById("registerBtn")
      ?.addEventListener("click", () => doRegister(false));
  }

  // Enter key on password field
  document.getElementById("loginPassword")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") isSetup ? doRegister(true) : doLogin();
  });

  // A mobile number has no password sign-in: typed into the email field, it goes to the
  // mobile code step, or the person is told to use the email when that is off.
  const typed = document.getElementById("loginIdentifier");
  typed?.addEventListener("input", () => {
    document.getElementById("numberOffer").hidden = !isNumber(typed.value.trim());
  });
  document.getElementById("numberOfferBtn")?.addEventListener("click", () => openOtp(typed.value.trim()));

  async function doLogin() {
    const identifier = typed.value.trim();
    const password = document.getElementById("loginPassword").value;
    if (isNumber(identifier)) {
      if (config.otp_enabled) openOtp(identifier);
      else showError(t("login.use_email"));
      return;
    }
    if (!identifier || !password) {
      showError(t("auth.error_email_password_required"));
      return;
    }

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        showAuthError(data);
        return;
      }
      onAuthSuccess(data);
    } catch (err) {
      showError(t("auth.error_login_failed"));
    }
  }

  async function doRegister(isFirstUser) {
    const email = document
      .getElementById(isFirstUser ? "loginEmail" : "regEmail")
      .value.trim();
    const password = document.getElementById(
      isFirstUser ? "loginPassword" : "regPassword",
    ).value;
    const name =
      document
        .getElementById(isFirstUser ? "loginName" : "regName")
        ?.value.trim() || "";
    if (!email || !password) {
      showError(t("auth.error_email_password_required"));
      return;
    }
    // A mobile number is required with the email.
    const mobile = readPhone(isFirstUser ? "setupPhone" : "regPhone");
    if (!mobile.phone) {
      showError(t("auth.error_phone_required"));
      return;
    }
    if (!validPhone(mobile)) {
      showError(t("auth.error_phone_invalid"));
      return;
    }
    if (password.length < 6) {
      showError(t("auth.error_password_min_6"));
      return;
    }

    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          password,
          name,
          phone: mobile.phone,
          phone_country_code: mobile.countryCode,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showError(data.error);
        return;
      }
      onAuthSuccess(data);
    } catch (err) {
      showError(t("auth.error_registration_failed"));
    }
  }

  // Mobile number + one-time code. The answers are the same whether the number belongs to
  // an account or not, so the texts don't promise that a code was sent.
  let otpRequest = null; // { id, phone, countryCode }
  const byId = (id) => document.getElementById(id);
  const sendOtp = async (btn, mobile) => {
    showLoginError("");
    btn.disabled = true;
    try {
      const r = await postOtp("/otp/send", { phone: mobile.phone, phone_country_code: mobile.countryCode });
      if (!r.ok) {
        btn.disabled = false;
        showError(otpErrorText(r.data));
        return;
      }
      btn.disabled = false;
      otpRequest = { ...mobile, id: r.data.request_id };
      showPanel("otpCode");
      byId("otpSentText").textContent = t("otp.sent");
      byId("otpCode").value = "";
      byId("otpCode").focus();
      resendCountdown(byId("otpResendBtn"), r.data.resend_after);
    } catch {
      btn.disabled = false;
      showError(t("otp.error_failed"));
    }
  };
  const sendFromForm = () => {
    const mobile = readPhone("otpPhone");
    if (!validPhone(mobile)) return showError(t("auth.error_phone_invalid"));
    sendOtp(byId("otpSendBtn"), mobile);
  };
  const verifyOtp = async () => {
    const code = cleanCode(byId("otpCode").value);
    if (!isCode(code)) return showError(t("otp.error_code"));
    showLoginError("");
    const btn = byId("otpVerifyBtn");
    btn.disabled = true;
    try {
      const r = await postOtp("/otp/verify", { request_id: otpRequest.id, code });
      if (r.ok) return onAuthSuccess(r.data);
      // The code was right, but this account can't sign in this way: offer the others.
      if (r.status === 403) showPanel("password");
      if (r.data.code === "SSO_REQUIRED") showAuthError(r.data);
      else showError(otpErrorText(r.data));
    } catch {
      showError(t("otp.error_failed"));
    } finally {
      btn.disabled = false;
    }
  };
  const leaveOtp = () => {
    showLoginError("");
    showPanel("password");
  };
  // number: typed into the email field, or "" to start empty.
  function openOtp(number) {
    showLoginError("");
    showPanel("otpPhone");
    if (number) {
      byId("otpPhoneNumber").value = number;
      byId("loginPassword").value = "";
    }
    byId("otpPhoneNumber").focus();
  }
  byId("otpSignInBtn")?.addEventListener("click", () => openOtp(""));
  byId("otpSendBtn").addEventListener("click", sendFromForm);
  byId("otpPhoneNumber")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendFromForm();
  });
  byId("otpVerifyBtn").addEventListener("click", verifyOtp);
  byId("otpCode").addEventListener("keydown", (e) => {
    if (e.key === "Enter") verifyOtp();
  });
  byId("otpResendBtn").addEventListener("click", (e) => sendOtp(e.currentTarget, otpRequest));
  byId("otpPhoneBackBtn").addEventListener("click", leaveOtp);
  byId("otpCodeBackBtn").addEventListener("click", leaveOtp);

  // Google sign-in: the server gives the Google address to go to. Google sends the
  // browser back to the server, which returns it here with ?google=login; the session is
  // then collected with one request (it is never in an address).
  document
    .getElementById("googleSignInBtn")
    ?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await fetch("/api/auth/google/start", { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        window.location.assign(data.url);
      } catch {
        btn.disabled = false;
        showError(t("auth.error_google_failed"));
      }
    });
  if (takeGoogleReturn("login")) {
    (async () => {
      try {
        const res = await fetch("/api/auth/google/finish", { method: "POST" });
        const data = await res.json();
        if (res.ok) onAuthSuccess(data);
        else showAuthError(data);
      } catch {
        showError(t("auth.error_google_failed"));
      }
    })();
  }

  // Microsoft Sign-In
  if (SHOW_MICROSOFT && config.microsoftEnabled) {
    document
      .getElementById("microsoftSignInBtn")
      ?.addEventListener("click", async () => {
        try {
          const msalConfig = {
            auth: {
              clientId: config.microsoftClientId,
              authority: `https://login.microsoftonline.com/${config.microsoftTenantId}`,
              redirectUri: window.location.origin,
            },
          };
          const msalInstance = new msal.PublicClientApplication(msalConfig);
          await msalInstance.initialize();
          const loginResponse = await msalInstance.loginPopup({
            scopes: ["User.Read"],
          });
          if (loginResponse.accessToken) {
            const res = await fetch("/api/auth/microsoft", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              // Ref 5: id_token is required by the server when it's restricted
              // to one Entra tenant (ENTRA_TENANT_ID); ignored otherwise.
              body: JSON.stringify({
                access_token: loginResponse.accessToken,
                id_token: loginResponse.idToken,
              }),
            });
            const data = await res.json();
            if (res.ok) onAuthSuccess(data);
            else showError(data.error);
          }
        } catch (err) {
          showError(t("auth.error_microsoft_failed"));
        }
      });
  }
}

// A session from any sign-in route. A password, Google or mobile code sign-in to an
// account with two-factor authentication returns { mfa_required, mfa_token } instead: ask for the code first.
function onAuthSuccess(data) {
  if (data.mfa_required && data.mfa_token) {
    showCodeStep(data.mfa_token);
    return;
  }
  if (!data.token) {
    showLoginError(t("auth.error_login_failed"));
    return;
  }
  storeSession(data);
}

function storeSession(data) {
  localStorage.setItem("token", data.token);
  localStorage.setItem("user", JSON.stringify(data.user));
  window.location.hash = "#/";
  window.location.reload();
}

function showLoginError(msg) {
  const el = document.getElementById("loginError");
  if (!el) return;
  el.textContent = msg;
  el.style.display = msg ? "block" : "none";
}

// The panels of the sign-in card: the password form, the mobile code sign-in (number,
// then code), the two-factor step, the recovery-code notice. The other sign-in options show only with the password form.
function showPanel(name) {
  const show = (id, on) => {
    const el = document.getElementById(id);
    if (el) el.style.display = on ? "" : "none";
  };
  show("localAuthForm", name === "password");
  show("registerForm", false);
  show("googleOption", name === "password");
  show("altSignIn", name === "password");
  show("supportAccess", name === "password");
  show("otpPhoneForm", name === "otpPhone");
  show("otpCodeForm", name === "otpCode");
  show("mfaForm", name === "code");
  show("mfaRecoveryNotice", name === "recovery");
}

// The code step. Works the same after a password, Google or a mobile code:
// the server has already checked that first step, and the mfa_token (valid 5 minutes)
// names the account. POST /api/auth/totp/verify checks deactivation, SSO-only and
// the code, and returns the full session.
function showCodeStep(mfaToken) {
  showLoginError("");
  showPanel("code");
  const input = document.getElementById("mfaCode");
  const btn = document.getElementById("mfaVerifyBtn");
  input.value = "";
  input.focus();

  // Back to the password form, e.g. when the 5 minutes ran out. `sso`: the
  // organization now requires Microsoft sign-in, so point at that button (Ref 5).
  const backToPassword = (msg, { sso = false } = {}) => {
    mfaToken = null;
    showPanel("password");
    const pw = document.getElementById("loginPassword");
    if (pw) pw.value = "";
    showLoginError(msg || "");
    const msBtn = document.getElementById("microsoftSignInBtn");
    if (sso && msBtn) {
      msBtn.classList.replace("btn-secondary", "btn-primary");
      msBtn.focus();
    } else {
      pw?.focus();
    }
  };

  const verify = async () => {
    if (!mfaToken) return;
    // Spaces are allowed for readability (e.g. "123 456"); recovery codes keep their dash.
    const code = input.value.replace(/\s+/g, "");
    if (!code) {
      showLoginError(t("mfa.error_code_required"));
      return;
    }
    btn.disabled = true;
    try {
      const res = await fetch("/api/auth/totp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mfa_token: mfaToken, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.token) {
        if (data.via_recovery) showRecoveryNotice(data);
        else storeSession(data);
        return;
      }
      if (res.status === 401 && data.error === "Invalid code") {
        input.value = "";
        input.focus();
        showLoginError(t("mfa.error_invalid"));
      } else if (res.status === 401) {
        backToPassword(t("mfa.error_expired"));
      } else if (res.status === 429) {
        // The per-account lockout (15 minutes) or the per-address request limit.
        showLoginError(data.error === "Too many requests, try again later" ? t("mfa.error_rate") : t("mfa.error_locked"));
      } else if (res.status === 403) {
        // Deactivated, or the organization became SSO-only, since the password step.
        backToPassword(data.error || t("mfa.error_failed"), { sso: data.code === "SSO_REQUIRED" });
      } else {
        showLoginError(data.error || t("mfa.error_failed"));
      }
    } catch {
      showLoginError(t("mfa.error_failed"));
    } finally {
      btn.disabled = false;
    }
  };

  btn.onclick = verify;
  input.onkeydown = (e) => {
    if (e.key === "Enter") verify();
  };
  document.getElementById("mfaBackBtn").onclick = () => backToPassword("");
}

// Signed in with a recovery code: say it is used up and how many are left before
// going on, since the page reloads into the app.
function showRecoveryNotice(data) {
  showLoginError("");
  showPanel("recovery");
  const left = Number(data.recovery_codes_remaining) || 0;
  document.getElementById("mfaRecoveryText").textContent = t("mfa.recovery_used", { count: left });
  document.getElementById("mfaRecoveryAdvice").textContent =
    left === 0 ? t("mfa.recovery_none_left") : left <= 3 ? t("mfa.recovery_low") : "";
  const btn = document.getElementById("mfaContinueBtn");
  btn.onclick = () => storeSession(data);
  btn.focus();
}

export function cleanup() {}

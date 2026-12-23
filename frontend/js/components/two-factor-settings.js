// Two-factor authentication in Settings (password accounts only).
// Uses the server's existing routes and checks:
//   GET  /api/auth/totp/status                    -> { enabled, eligible, recovery_codes_remaining }
//   POST /api/auth/totp/setup                     -> { otpauth_uri, secret } (not saved as on yet)
//   POST /api/auth/totp/enable   { code }         -> { enabled, recovery_codes } (codes shown once)
//   POST /api/auth/totp/disable  { code }         -> authenticator or recovery code
//   POST /api/auth/totp/recovery-codes/regenerate { code } -> { recovery_codes }
// The QR code is drawn here from the otpauth URI (frontend/vendor/qrcode.js): the
// secret is never sent to another service.
import { api } from "../api.js";
import { showToast } from "./toast.js";
import { t } from "../i18n.js";
import { esc } from "../utils.js";

export async function renderTwoFactorSection(el) {
  if (!el) return;
  let status;
  try {
    status = await api.totpStatus();
  } catch (err) {
    el.innerHTML = `<p style="color:var(--danger);font-size:12px">${esc(t("twofa.load_failed"))}</p>`;
    return;
  }
  if (!status.eligible) {
    el.innerHTML = "";
    return;
  }
  showStatus(el, status);
}

function header() {
  return `
    <h4 style="font-size:14px;margin-bottom:8px">${t("twofa.title")}</h4>
    <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${t("twofa.desc")}</p>`;
}

function codeInput(id, label) {
  return `
    <div class="form-group" style="max-width:260px">
      <label for="${id}">${label}</label>
      <input type="text" id="${id}" class="input" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="32" style="font-family:monospace;letter-spacing:1px">
    </div>`;
}

const readCode = (id) => (document.getElementById(id)?.value || "").replace(/\s+/g, "");

function showStatus(el, status) {
  el.innerHTML = `
    ${header()}
    <p style="font-size:13px;margin-bottom:10px" id="twofaStatus">
      <strong>${status.enabled ? t("twofa.status_on") : t("twofa.status_off")}</strong>
      ${status.enabled ? ` &middot; <span style="color:var(--text-muted)">${esc(t("twofa.recovery_remaining", { count: status.recovery_codes_remaining }))}</span>` : ""}
    </p>
    ${
      status.enabled
        ? `<button class="btn btn-secondary btn-sm" id="twofaOffBtn">${t("twofa.turn_off")}</button>
           <button class="btn btn-secondary btn-sm" id="twofaRegenBtn" style="margin-left:6px">${t("twofa.new_recovery_codes")}</button>`
        : `<button class="btn btn-primary btn-sm" id="twofaOnBtn">${t("twofa.turn_on")}</button>`
    }`;
  document.getElementById("twofaOnBtn")?.addEventListener("click", () => startSetup(el));
  document.getElementById("twofaOffBtn")?.addEventListener("click", () =>
    askCode(el, {
      desc: t("twofa.off_desc"),
      label: t("twofa.off_code_label"),
      button: t("twofa.turn_off"),
      danger: true,
      run: async (code) => {
        await api.totpDisable(code);
        showToast(t("twofa.toast_off"), "success");
        renderTwoFactorSection(el);
      },
    }),
  );
  document.getElementById("twofaRegenBtn")?.addEventListener("click", () =>
    askCode(el, {
      desc: t("twofa.regen_desc"),
      label: t("twofa.code_label"),
      button: t("twofa.regen_confirm"),
      run: async (code) => {
        const res = await api.totpRegenerateRecoveryCodes(code);
        showToast(t("twofa.toast_regen"), "success");
        showRecoveryCodes(el, res.recovery_codes);
      },
    }),
  );
}

// Turn on: the server makes a new secret (not active yet), the user scans it and
// confirms with a code from the app. Only then is two-factor on.
async function startSetup(el) {
  const btn = document.getElementById("twofaOnBtn");
  if (btn) btn.disabled = true;
  let setup;
  let qrSvg = "";
  try {
    setup = await api.totpSetup();
    try {
      const { toSvg } = await import("/vendor/qrcode.js");
      qrSvg = toSvg(setup.otpauth_uri, { margin: 2, width: 180, errorCorrectionLevel: "M" });
    } catch {
      qrSvg = ""; // the key below still works
    }
  } catch (err) {
    showToast(err.message, "error");
    if (btn) btn.disabled = false;
    return;
  }
  // The key in groups of four, as authenticator apps show it.
  const groupedKey = String(setup.secret).replace(/(.{4})/g, "$1 ").trim();
  el.innerHTML = `
    ${header()}
    <p style="font-size:13px;margin-bottom:8px">${t("twofa.setup_step1")}</p>
    <div id="twofaQr" style="background:#fff;display:inline-block;padding:6px;border-radius:6px;line-height:0;min-width:180px;min-height:180px">${qrSvg}</div>
    <p style="color:var(--text-muted);font-size:12px;margin:8px 0 4px">${t("twofa.setup_manual")}</p>
    <code id="twofaSecret" style="display:inline-block;font-size:13px;padding:4px 8px;background:var(--bg-secondary, rgba(127,127,127,.12));border-radius:4px;user-select:all">${esc(groupedKey)}</code>
    <p style="font-size:13px;margin:14px 0 8px">${t("twofa.setup_step2")}</p>
    ${codeInput("twofaEnableCode", t("twofa.code_label"))}
    <button class="btn btn-primary btn-sm" id="twofaConfirmBtn">${t("twofa.confirm")}</button>
    <button class="btn btn-secondary btn-sm" id="twofaCancelBtn" style="margin-left:6px">${t("twofa.cancel")}</button>`;
  const confirmBtn = document.getElementById("twofaConfirmBtn");
  const confirm = async () => {
    const code = readCode("twofaEnableCode");
    if (!code) return showToast(t("twofa.error_code_required"), "error");
    confirmBtn.disabled = true;
    try {
      const res = await api.totpEnable(code);
      showToast(t("twofa.toast_on"), "success");
      showRecoveryCodes(el, res.recovery_codes);
    } catch (err) {
      showToast(err.message, "error");
      document.getElementById("twofaEnableCode").value = "";
      document.getElementById("twofaEnableCode").focus();
    } finally {
      confirmBtn.disabled = false;
    }
  };
  confirmBtn.addEventListener("click", confirm);
  document.getElementById("twofaEnableCode").addEventListener("keydown", (e) => {
    if (e.key === "Enter") confirm();
  });
  // Cancel leaves two-factor off: the unconfirmed secret is replaced at the next setup.
  document.getElementById("twofaCancelBtn").addEventListener("click", () => renderTwoFactorSection(el));
  document.getElementById("twofaEnableCode").focus();
}

// A code-confirmed action (turn off, new recovery codes).
function askCode(el, { desc, label, button, danger = false, run }) {
  el.innerHTML = `
    ${header()}
    <p style="font-size:13px;margin-bottom:8px">${desc}</p>
    ${codeInput("twofaActionCode", label)}
    <button class="btn ${danger ? "btn-danger" : "btn-primary"} btn-sm" id="twofaActionBtn">${button}</button>
    <button class="btn btn-secondary btn-sm" id="twofaCancelBtn" style="margin-left:6px">${t("twofa.cancel")}</button>`;
  const btn = document.getElementById("twofaActionBtn");
  const go = async () => {
    const code = readCode("twofaActionCode");
    if (!code) return showToast(t("twofa.error_code_required"), "error");
    btn.disabled = true;
    try {
      await run(code);
    } catch (err) {
      showToast(err.message, "error");
      const input = document.getElementById("twofaActionCode");
      if (input) {
        input.value = "";
        input.focus();
      }
    } finally {
      btn.disabled = false;
    }
  };
  btn.addEventListener("click", go);
  document.getElementById("twofaActionCode").addEventListener("keydown", (e) => {
    if (e.key === "Enter") go();
  });
  document.getElementById("twofaCancelBtn").addEventListener("click", () => renderTwoFactorSection(el));
  document.getElementById("twofaActionCode").focus();
}

// Shown once, straight from the server's response; never stored by the page.
function showRecoveryCodes(el, codes) {
  const list = (codes || []).map(String);
  el.innerHTML = `
    ${header()}
    <h4 style="font-size:13px;margin-bottom:6px">${t("twofa.codes_title")}</h4>
    <p style="color:var(--warning);font-size:12px;margin-bottom:10px">${t("twofa.codes_desc")}</p>
    <ul id="twofaCodes" style="list-style:none;padding:0;margin:0 0 12px;display:grid;grid-template-columns:repeat(2,max-content);gap:4px 24px;font-family:monospace;font-size:14px">
      ${list.map((c) => `<li>${esc(c)}</li>`).join("")}
    </ul>
    <button class="btn btn-secondary btn-sm" id="twofaCopyBtn">${t("twofa.codes_copy")}</button>
    <button class="btn btn-secondary btn-sm" id="twofaDownloadBtn" style="margin-left:6px">${t("twofa.codes_download")}</button>
    <button class="btn btn-primary btn-sm" id="twofaDoneBtn" style="margin-left:6px">${t("twofa.codes_done")}</button>`;
  const text = list.join("\n") + "\n";
  document.getElementById("twofaCopyBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(t("twofa.codes_copied"), "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
  document.getElementById("twofaDownloadBtn").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "recovery-codes.txt";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  document.getElementById("twofaDoneBtn").addEventListener("click", () => renderTwoFactorSection(el));
}

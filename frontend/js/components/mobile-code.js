// One-time codes sent to a mobile number (server/lib/otp.js):
//   on the sign-in page  POST /api/auth/otp/send, /api/auth/otp/verify
//   in Settings          POST /api/auth/phone/send-code, /api/auth/phone/verify - the
//                        user proves that the number on their account is theirs, which is
//                        needed before it can be used to sign in with a code.
import { saveUser } from "../api.js";
import { showToast } from "./toast.js";
import { t } from "../i18n.js";
import { esc } from "../utils.js";
import { authConfig } from "./phone-input.js";

export const cleanCode = (value) => String(value || "").replace(/\s+/g, "");
export const isCode = (value) => /^\d{6}$/.test(value);

// POST a JSON body. Resolves { ok, status, data }; throws only when the server can't be reached.
export async function postOtp(path, body, token) {
  const res = await fetch(`/api/auth${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

export function otpErrorText(data) {
  if (data.code === "OTP_INVALID") return t("otp.error_invalid");
  if (data.code === "OTP_WAIT") {
    return t("otp.error_wait", { minutes: Math.max(1, Math.ceil((Number(data.retry_after) || 60) / 60)) });
  }
  return data.error || t("otp.error_failed");
}

// Keeps a "Send a new code" button disabled for `seconds`, counting down.
export function resendCountdown(btn, seconds) {
  clearInterval(btn._countdown);
  const until = Date.now() + (Number(seconds) || 60) * 1000;
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    btn.disabled = left > 0;
    btn.textContent = left > 0 ? t("otp.resend_wait", { seconds: left }) : t("otp.resend");
    if (left <= 0 || !btn.isConnected) clearInterval(btn._countdown);
  };
  btn._countdown = setInterval(tick, 1000);
  tick();
}

// Settings, under the mobile number: is it verified, and if not, verify it.
export async function renderPhoneVerification(el, user) {
  if (!el || !user.phone) return;
  if (!(await authConfig()).otp_enabled) return;
  const status = (on) =>
    `<p id="phoneVerifyStatus" style="font-size:13px;margin:12px 0 8px"><strong>${esc(t(on ? "otp.status_on" : "otp.status_off"))}</strong></p>`;
  if (user.phone_verified) {
    el.innerHTML = status(true);
    return;
  }
  el.innerHTML = `${status(false)}
    <button class="btn btn-secondary btn-sm" id="phoneSendCodeBtn">${esc(t("otp.settings_send"))}</button>
    <div id="phoneCodeStep" style="display:none;margin-top:10px">
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:8px">${esc(t("otp.settings_sent", { phone: user.phone }))}</p>
      <div class="form-group" style="max-width:260px">
        <label for="phoneCode">${esc(t("otp.code_label"))}</label>
        <input type="text" id="phoneCode" class="input" inputmode="numeric" autocomplete="one-time-code" maxlength="10">
      </div>
      <button class="btn btn-primary btn-sm" id="phoneVerifyBtn">${esc(t("otp.settings_confirm"))}</button>
    </div>`;
  const sendBtn = el.querySelector("#phoneSendCodeBtn");
  const verifyBtn = el.querySelector("#phoneVerifyBtn");
  const input = el.querySelector("#phoneCode");
  let requestId = null;

  const verified = () => {
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem("user") || "{}"); } catch { /* keep going */ }
    saveUser({ ...stored, phone_verified: true });
    document.getElementById("phoneReminder")?.remove();
    el.innerHTML = status(true);
    showToast(t("otp.toast_verified"), "success");
  };
  const call = async (path, body) => {
    try {
      const r = await postOtp(path, body, localStorage.getItem("token"));
      if (r.ok) return r.data;
      showToast(otpErrorText(r.data), "error");
    } catch {
      showToast(t("otp.error_failed"), "error");
    }
    return null;
  };

  sendBtn.addEventListener("click", async () => {
    sendBtn.disabled = true;
    const data = await call("/phone/send-code", {});
    if (!data) {
      sendBtn.disabled = false;
      return;
    }
    if (data.phone_verified) return verified();
    requestId = data.request_id;
    el.querySelector("#phoneCodeStep").style.display = "";
    input.value = "";
    input.focus();
    resendCountdown(sendBtn, data.resend_after);
  });
  const verify = async () => {
    const code = cleanCode(input.value);
    if (!isCode(code)) return showToast(t("otp.error_code"), "error");
    verifyBtn.disabled = true;
    const data = await call("/phone/verify", { request_id: requestId, code });
    verifyBtn.disabled = false;
    if (data) verified();
  };
  verifyBtn.addEventListener("click", verify);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") verify();
  });
}

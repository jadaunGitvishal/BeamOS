// Google sign-in in Settings: connect a Google account to this one, or disconnect it.
//   POST /api/auth/google/connect        { current_password } -> { url } (go to Google)
//   POST /api/auth/google/connect/finish  back from Google     -> { google_connected }
//   POST /api/auth/google/disconnect     { current_password }
// An account without a password sends none; the server then asks for a recent sign-in.
import { api } from "../api.js";
import { showToast } from "./toast.js";
import { t } from "../i18n.js";
import { esc } from "../utils.js";
import { authConfig } from "./phone-input.js";

// The server returns the browser from Google with ?google=login or ?google=connect. True
// once for `purpose`; the address is cleaned so a reload doesn't try again.
export function takeGoogleReturn(purpose) {
  const params = new URLSearchParams(window.location.search);
  if (params.get("google") !== purpose) return false;
  params.delete("google");
  const query = params.toString();
  history.replaceState(null, "", window.location.pathname + (query ? `?${query}` : "") + window.location.hash);
  return true;
}

export async function renderGoogleSection(el, user) {
  if (!el) return;
  const returned = takeGoogleReturn("connect");
  const config = await authConfig();
  let connected = !!user.google_connected;
  if (returned) {
    try {
      connected = (await api.googleConnectFinish()).google_connected;
      showToast(t("google.toast_connected"), "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  }
  show(el, user, connected, !!config.googleEnabled);
}

function show(el, user, connected, enabled) {
  // Created with Google: that is how it signs in, there is nothing to connect.
  if (user.auth_provider === "google" || (!enabled && !connected)) {
    el.innerHTML = "";
    return;
  }
  const hasPassword = user.auth_provider === "local";
  el.innerHTML = `
    <div style="border-top:1px solid var(--border);margin-top:20px;padding-top:16px">
      <h4 style="font-size:14px;margin-bottom:8px">${esc(t("google.title"))}</h4>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:8px">${esc(t("google.desc"))}</p>
      <p style="font-size:13px;margin-bottom:10px" id="googleStatus"><strong>${esc(t(connected ? "google.status_on" : "google.status_off"))}</strong></p>
      ${
        hasPassword
          ? `<div class="form-group" style="max-width:260px"><label for="googlePw">${esc(t("settings.current_password"))}</label><input type="password" id="googlePw" class="input" autocomplete="current-password"></div>`
          : ""
      }
      <button class="btn btn-secondary btn-sm" id="googleToggleBtn">${esc(t(connected ? "google.disconnect" : "google.connect"))}</button>
    </div>`;
  const btn = document.getElementById("googleToggleBtn");
  btn.addEventListener("click", async () => {
    const pw = document.getElementById("googlePw")?.value;
    if (hasPassword && !pw) {
      showToast(t("google.password_needed"), "error");
      return;
    }
    btn.disabled = true;
    try {
      if (connected) {
        await api.googleDisconnect(pw);
        showToast(t("google.toast_disconnected"), "success");
        show(el, user, false, enabled);
      } else {
        window.location.assign((await api.googleConnect(pw)).url);
      }
    } catch (err) {
      btn.disabled = false;
      showToast(err.message, "error");
    }
  });
}

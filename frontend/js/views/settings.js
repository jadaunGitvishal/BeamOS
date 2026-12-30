import { api, saveUser } from "../api.js";
import { showToast } from "../components/toast.js";
import {
  getLanguage,
  setLanguage,
  getAvailableLanguages,
  t,
  tn,
} from "../i18n.js";
import { esc, isPlatformAdmin } from "../utils.js";
import { resetBranding } from "../branding.js";
import { canInWorkspace } from "../permissions.js"; // Ref 7
import { roleOptionsHtml } from "../components/role-options.js";
import { phoneFieldHtml, readPhone, validPhone, defaultCountryCode } from "../components/phone-input.js";
import { renderTwoFactorSection } from "../components/two-factor-settings.js";
import { renderGoogleSection } from "../components/google-account.js";
import { renderPhoneVerification } from "../components/mobile-code.js";

// Ref 30: blob URLs for the Device Provisioning QR images, revoked on view exit.
let provObjectUrls = [];

export async function render(container) {
  const serverUrl = `${window.location.protocol}//${window.location.host}`;
  // Fetch fresh user from the server — plan_id and role may have been changed
  // by an admin since login. Fall back to localStorage if the request fails.
  let user;
  try {
    user = await api.getMe();
    saveUser(user);
  } catch {
    user = JSON.parse(localStorage.getItem("user") || "{}");
  }
  const isSuperAdmin = isPlatformAdmin(user);
  // Mobile number section: the selector preselects the server's default country code.
  const phoneCc = await defaultCountryCode();
  const isLocalAccount = user.auth_provider === "local";
  // Ref 30: workspaces the caller may administer (can_admin comes from /me).
  // Drives the Device Provisioning section — generating registration codes is
  // workspace-admin+ only, enforced again server-side (canAdminWorkspace).
  const adminWorkspaces = (user.accessible_workspaces || []).filter(
    (w) => canInWorkspace(w, "registration_codes.manage"),
  );
  // #14: the legacy 'admin' platform role was normalized away; platform-level
  // admin is now just isPlatformAdmin. (Elevated capability otherwise comes from
  // org/workspace membership, gated in the members views, not users.role.)
  const isAdmin = isSuperAdmin;

  // Phase 3 Stage A: Regions section — org-level, so gated on org_owner/org_admin
  // of the current org (or a platform admin). The current org's own workspaces
  // are the ones assignable to its regions. Server re-checks via canManageOrgRegions.
  const regionOrg = user.current_organization || null;
  const canManageRegions =
    !!regionOrg &&
    (isSuperAdmin ||
      user.current_org_role === "org_owner" ||
      user.current_org_role === "org_admin");
  const regionOrgWorkspaces = (user.accessible_workspaces || []).filter(
    (w) => regionOrg && w.organization_id === regionOrg.id,
  );

  // #83: the "About" version was hardcoded (showed v1.4.1 regardless of the build).
  // Read it from the server (/api/version) the same way the admin view does.
  let appVersion = "";
  try {
    appVersion =
      (await fetch("/api/version").then((r) => r.json())).version || "";
  } catch {
    /* leave blank on failure */
  }

  container.innerHTML = `
    <div class="page-header">
      <div>
        <h1>${t("settings.title")}</h1>
        <div class="subtitle">${t("settings.subtitle")}</div>
      </div>
    </div>

    <div class="settings-section">
      <h3>${t("settings.account")}</h3>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
        <div class="form-group"><label>${t("auth.email")}</label><input type="email" class="input" value="${esc(user.email || "")}" disabled></div>
        <div class="form-group"><label>${t("auth.name")}</label><input type="text" id="acctName" class="input" value="${esc(user.name || "")}"></div>
      </div>
      <div class="form-group" style="margin-top:12px">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="acctEmailAlerts" ${user.email_alerts ? "checked" : ""}>
          <span>${t("settings.email_alerts")}</span>
        </label>
      </div>
      <button class="btn btn-secondary btn-sm" id="saveAcctBtn">${t("settings.save_profile")}</button>

      <div style="border-top:1px solid var(--border);margin-top:20px;padding-top:16px" id="phoneSection">
        <h4 style="font-size:14px;margin-bottom:8px">${t("phone.settings_title")}</h4>
        <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${
          isLocalAccount
            ? t("phone.settings_desc")
            : esc(t("phone.settings_desc_sso", { provider: user.auth_provider || "SSO" }))
        }</p>
        ${user.phone ? "" : `<p style="font-size:12px;margin-bottom:8px">${t("phone.settings_none")}</p>`}
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
          ${phoneFieldHtml({ idPrefix: "acctPhone", label: t("phone.label"), cc: phoneCc, value: user.phone || "", required: false })}
          ${
            isLocalAccount
              ? `<div class="form-group"><label for="acctPhonePw">${t("phone.settings_current_password")}</label><input type="password" id="acctPhonePw" class="input" autocomplete="current-password"></div>`
              : ""
          }
        </div>
        <button class="btn btn-primary btn-sm" id="savePhoneBtn">${t("phone.settings_save")}</button>
        ${
          user.phone && !isLocalAccount
            ? `<button class="btn btn-secondary btn-sm" id="removePhoneBtn" style="margin-left:6px">${t("phone.settings_remove")}</button>`
            : ""
        }
        ${
          user.phone && isLocalAccount
            ? `<p style="color:var(--text-muted);font-size:11px;margin-top:6px">${t("phone.settings_remove_locked")}</p>`
            : ""
        }
        <div id="phoneVerifySection"></div>
      </div>

      <div id="googleSection"></div>

      ${
        user.auth_provider === "local"
          ? `
      <div style="border-top:1px solid var(--border);margin-top:20px;padding-top:16px">
        <h4 style="font-size:14px;margin-bottom:8px">${t("settings.change_password")}</h4>
        <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${t("settings.password_min_8")}</p>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px">
          <div class="form-group"><label>${t("settings.current_password")}</label><input type="password" id="acctCurrentPw" class="input" autocomplete="current-password"></div>
          <div class="form-group"><label>${t("settings.new_password")}</label><input type="password" id="acctNewPw" class="input" autocomplete="new-password"></div>
          <div class="form-group"><label>${t("settings.confirm_new_password")}</label><input type="password" id="acctConfirmPw" class="input" autocomplete="new-password"></div>
        </div>
        <button class="btn btn-primary btn-sm" id="changePwBtn">${t("settings.change_password")}</button>
      </div>
      <div style="border-top:1px solid var(--border);margin-top:20px;padding-top:16px" id="twofaSection"></div>
      `
          : `
      <p style="color:var(--text-muted);font-size:12px;margin-top:16px">${t("settings.sso_note", { provider: esc(user.auth_provider || "SSO") })}</p>
      <p style="color:var(--text-muted);font-size:12px;margin-top:6px" id="twofaSsoNote">${t("twofa.sso_note", { provider: esc(user.auth_provider || "SSO") })}</p>
      `
      }
    </div>

    ${
      user.current_org_role === "org_owner" ||
      user.current_org_role === "org_admin"
        ? `
    <div class="settings-section">
      <h3>${t("settings.organization")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${t("settings.organization_desc", { org: esc(user.current_organization?.name || "") })}</p>
      <a href="#/organizations/${esc(user.current_organization?.id || "")}/members?name=${encodeURIComponent(user.current_organization?.name || "")}" class="btn btn-secondary btn-sm" style="text-decoration:none">${t("settings.manage_org_members")}</a>
      <a href="#/organizations/${esc(user.current_organization?.id || "")}/roles?name=${encodeURIComponent(user.current_organization?.name || "")}" class="btn btn-secondary btn-sm" style="text-decoration:none">${t("roles.manage")}</a>
    </div>
    `
        : ""
    }

    <div class="settings-section">
      <h3>${t("apitoken.title")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:8px">${t("apitoken.desc")}</p>
      <p style="font-size:13px;margin-bottom:16px"><a href="/docs" target="_blank" rel="noopener" style="color:var(--accent)">${t("apitoken.docs_link")}</a></p>
      <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin-bottom:16px">
        <div class="form-group" style="margin-bottom:0;flex:1;min-width:180px">
          <label>${t("apitoken.col_name")}</label>
          <input type="text" id="tokName" class="input" placeholder="${esc(t("apitoken.name_placeholder"))}">
        </div>
        <div class="form-group" style="margin-bottom:0;min-width:200px">
          <label>${t("apitoken.col_scope")}</label>
          <select id="tokScope" class="input" style="background:var(--bg-input)">
            <option value="read">${esc(t("apitoken.scope_read"))}</option>
            <option value="write">${esc(t("apitoken.scope_write"))}</option>
            <option value="full">${esc(t("apitoken.scope_full"))}</option>
            <option value="agency">${esc(t("apitoken.scope_agency"))}</option>
          </select>
        </div>
        <button class="btn btn-primary btn-sm" id="createTokenBtn" data-perm="api_tokens.manage">${t("apitoken.create")}</button>
      </div>
      <div id="agencyPlaylistPicker" style="display:none;margin-bottom:16px;padding:12px;border:1px solid var(--border);border-radius:var(--radius);background:var(--bg-secondary)">
        <label style="display:block;font-weight:500;margin-bottom:4px">${t("apitoken.agency_playlists_label")}</label>
        <p style="color:var(--text-muted);font-size:12px;margin-bottom:8px">${t("apitoken.agency_playlists_hint")}</p>
        <div id="agencyPlaylistList" style="display:flex;flex-direction:column;gap:6px;max-height:200px;overflow:auto"></div>
        <label style="display:flex;gap:8px;align-items:center;margin-top:12px;font-weight:500">
          <input type="checkbox" id="tokAutoPublish"> ${t("apitoken.auto_publish_label")}
        </label>
        <p style="color:var(--text-muted);font-size:12px;margin:4px 0 0">${t("apitoken.auto_publish_hint")}</p>
      </div>
      <div id="tokenSecretBox" style="display:none"></div>
      <div id="tokenList"><p style="color:var(--text-muted);font-size:13px">${t("settings.loading_users")}</p></div>
      <div id="tokenEditPanel" style="display:none"></div>
    </div>

    ${
      adminWorkspaces.length
        ? `
    <div class="settings-section" id="provisioningSection">
      <h3>${t("provisioning.title")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:16px">${t("provisioning.desc")}</p>
      <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin-bottom:16px">
        <div class="form-group" style="margin-bottom:0;min-width:200px">
          <label>${t("provisioning.workspace")}</label>
          <select id="provWorkspace" class="input" style="background:var(--bg-input)">
            ${adminWorkspaces
              .map(
                (w) =>
                  `<option value="${esc(String(w.id))}">${esc(w.name || w.id)}${w.organization_name ? " · " + esc(w.organization_name) : ""}</option>`,
              )
              .join("")}
          </select>
        </div>
        <div class="form-group" style="margin-bottom:0;flex:1;min-width:200px">
          <label>${t("provisioning.planned_name")}</label>
          <input type="text" id="provName" class="input" placeholder="${esc(t("provisioning.planned_name_placeholder"))}" maxlength="255">
        </div>
        <button class="btn btn-primary btn-sm" id="provGenerateBtn">${t("provisioning.generate")}</button>
      </div>
      <div id="provList"><p style="color:var(--text-muted);font-size:13px">${t("settings.loading_users")}</p></div>
    </div>
    `
        : ""
    }

    ${
      canManageRegions
        ? `
    <div class="settings-section" id="regionsSection" data-org-id="${esc(regionOrg.id)}">
      <h3>${t("regions.title")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:16px">${esc(t("regions.desc"))}</p>
      <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin-bottom:16px">
        <div class="form-group" style="margin-bottom:0;flex:1;min-width:200px">
          <label>${t("regions.col_name")}</label>
          <input type="text" id="regionName" class="input" placeholder="${esc(t("regions.name_placeholder"))}" maxlength="80">
        </div>
        <div class="form-group" style="margin-bottom:0;min-width:160px">
          <label>${t("regions.col_level")}</label>
          <select id="regionLevel" class="input" style="background:var(--bg-input)"></select>
        </div>
        <div class="form-group" style="margin-bottom:0;min-width:200px">
          <label>${t("regions.col_parent")}</label>
          <select id="regionParent" class="input" style="background:var(--bg-input)"></select>
        </div>
        <button class="btn btn-primary btn-sm" id="regionCreateBtn">${t("regions.create")}</button>
      </div>
      <div id="regionList"><p style="color:var(--text-muted);font-size:13px">${t("settings.loading_users")}</p></div>
      <h4 style="font-size:14px;margin:20px 0 8px">${t("regions.assign_heading")}</h4>
      <div id="regionAssignList"><p style="color:var(--text-muted);font-size:13px">${t("settings.loading_users")}</p></div>
    </div>

    <div class="settings-section" id="authPolicySection">
      <h3>${t("authpolicy.title")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:16px">${esc(t("authpolicy.desc"))}</p>
      <div class="form-group"><label style="display:flex;align-items:center;gap:8px"><input type="checkbox" id="ssoOnlyToggle" disabled> ${t("authpolicy.sso_only_label")}</label></div>
      <p id="ssoOnlyNote" style="color:var(--text-muted);font-size:12px;display:none"></p>
    </div>

    <div class="settings-section" id="entraRolesSection">
      <h3>${t("entraroles.title")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:8px">${esc(t("entraroles.desc"))}</p>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:16px">${esc(t("entraroles.note"))}</p>
      <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin-bottom:16px">
        <div class="form-group" style="margin-bottom:0;flex:1;min-width:180px">
          <label>${t("entraroles.col_value")}</label>
          <input type="text" id="entraRoleValue" class="input" placeholder="${esc(t("entraroles.value_placeholder"))}" maxlength="255">
        </div>
        <div class="form-group" style="margin-bottom:0;min-width:180px">
          <label>${t("entraroles.col_target")}</label>
          <select id="entraRoleTarget" class="input" style="background:var(--bg-input)">
            <option value="">${esc(t("entraroles.target_org", { name: regionOrg.name || regionOrg.id }))}</option>
            ${regionOrgWorkspaces.map((w) => `<option value="${esc(w.id)}">${esc(w.name || w.id)}</option>`).join("")}
          </select>
        </div>
        <div class="form-group" style="margin-bottom:0;min-width:140px">
          <label>${t("entraroles.col_role")}</label>
          <select id="entraRoleRole" class="input" style="background:var(--bg-input)"></select>
        </div>
        <button class="btn btn-primary btn-sm" id="entraRoleAddBtn">${t("entraroles.add")}</button>
      </div>
      <div id="entraRoleList"><p style="color:var(--text-muted);font-size:13px">${t("settings.loading_users")}</p></div>
    </div>
    `
        : ""
    }

    ${
      isAdmin
        ? `
    <div class="settings-section">
      <h3>${t("settings.license")}</h3>
      <div id="licenseSection"><p style="color:var(--text-muted);font-size:13px">${t("settings.license_mit")}</p></div>
    </div>

    ${isSuperAdmin ? `<p style="font-size:12px;color:var(--text-muted);margin-bottom:12px">${t("settings.platform_admin_link")} <a href="#/admin" style="color:var(--accent)">${t("nav.admin")}</a> ${t("settings.platform_admin_page_suffix")}</p>` : ""}

    <div class="settings-section">
      <h3>${t("settings.user_management")}</h3>
      <div id="userManagement"><p style="color:var(--text-muted)">${t("settings.loading_users")}</p></div>
    </div>

    <div class="settings-section" id="whiteLabelSection">
      <h3>${t("settings.white_label")}</h3>
      <div id="whiteLabelForm">
        <p style="color:var(--text-muted);font-size:12px;margin-bottom:16px">${t("settings.white_label_desc")}</p>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div class="form-group"><label>${t("settings.brand_name")}</label><input type="text" id="wlBrandName" class="input" placeholder=""></div>
          <div class="form-group"><label>${t("settings.logo_url")}</label><input type="text" id="wlLogoUrl" class="input" placeholder="https://..."></div>
          <div class="form-group"><label>${t("settings.primary_color")}</label><input type="color" id="wlPrimaryColor" value="#3B82F6" style="width:100%;height:36px;border:none;cursor:pointer;border-radius:var(--radius)"></div>
          <div class="form-group"><label>${t("settings.bg_color")}</label><input type="color" id="wlBgColor" value="#111827" style="width:100%;height:36px;border:none;cursor:pointer;border-radius:var(--radius)"></div>
          <div class="form-group"><label>${t("settings.custom_domain")}</label><input type="text" id="wlDomain" class="input" placeholder="signage.yourcompany.com"></div>
          <div class="form-group"><label>${t("settings.favicon_url")}</label><input type="text" id="wlFavicon" class="input" placeholder="https://..."></div>
        </div>
        <div class="form-group"><label>${t("settings.custom_css")}</label><textarea id="wlCustomCss" class="input" rows="3" style="font-family:monospace;font-size:12px" placeholder=":root { --accent: #ff6600; }"></textarea></div>
        <div class="form-group"><label style="display:flex;align-items:center;gap:8px"><input type="checkbox" id="wlHideBranding"> ${t("settings.hide_branding")}</label></div>
        <button class="btn btn-primary btn-sm" id="saveWhiteLabelBtn">${t("settings.save_branding")}</button>
        <button class="btn btn-secondary btn-sm" id="previewWhiteLabelBtn" style="margin-left:8px">${t("settings.preview")}</button>
      </div>
    </div>
    `
        : ""
    }

    <div class="settings-section">
      <h3>${t("settings.server_info")}</h3>
      <div class="info-grid">
        <div class="info-card">
          <div class="info-card-label">${t("settings.server_url")}</div>
          <div class="info-card-value small">${serverUrl}</div>
          <p style="font-size:11px;color:var(--text-muted);margin-top:4px">${t("settings.server_url_hint")}</p>
        </div>
        <div class="info-card">
          <div class="info-card-label">${t("settings.api_endpoint")}</div>
          <div class="info-card-value small">${serverUrl}/api</div>
        </div>
      </div>
    </div>

    <div class="settings-section">
      <h3>${t("settings.setup_guide")}</h3>
      <div style="color:var(--text-secondary);font-size:13px;line-height:1.8">
        <ol style="padding-left:20px;list-style:decimal">
          <li>${t("settings.setup_step_1")}</li>
          <li>${t("settings.setup_step_2_prefix")} <code style="background:var(--bg-input);padding:2px 6px;border-radius:4px">${serverUrl}</code></li>
          <li>${t("settings.setup_step_3")}</li>
          <li>${t("settings.setup_step_4")}</li>
          <li>${t("settings.setup_step_5")}</li>
          <li>${t("settings.setup_step_6")}</li>
        </ol>
      </div>
    </div>

    <div class="settings-section">
      <h3>${t("settings.your_data")}</h3>
      <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px">${t("settings.your_data_desc")}</p>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="btn btn-secondary btn-sm" id="exportDataBtn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
          </svg>
          ${t("settings.export_my_data")}
        </button>
        <label style="display:flex;align-items:center;gap:4px;font-size:12px;color:var(--text-secondary);cursor:pointer">
          <input type="checkbox" id="exportIncludeFiles"> ${t("settings.include_media_zip")}
        </label>
        <button class="btn btn-secondary btn-sm" id="importDataBtn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          ${t("settings.import_data")}
        </button>
        <input type="file" id="importFileInput" accept=".json,.zip" style="display:none">
      </div>
      <div id="importStatus" style="display:none;margin-top:12px;padding:12px;border-radius:var(--radius);font-size:13px"></div>
    </div>

    <div class="settings-section">
      <h3>${t("settings.language")}</h3>
      <select id="langSelect" class="input" style="width:200px;background:var(--bg-input)">
        ${getAvailableLanguages()
          .map(
            (l) =>
              `<option value="${l.code}" ${l.code === getLanguage() ? "selected" : ""}>${l.name}</option>`,
          )
          .join("")}
      </select>
    </div>

    <div class="settings-section">
      <h3>${t("settings.about")}</h3>
      <div style="color:var(--text-secondary);font-size:13px">
        <p><strong>BeamOS</strong>${appVersion ? ` v${esc(appVersion)}` : ""}</p>
        <p style="margin-top:4px">${t("settings.about_tagline")}</p>
        <p style="margin-top:12px">
          <a href="/legal/terms.html" target="_blank" style="color:var(--accent);font-size:12px">${t("auth.terms")}</a>
          &nbsp;&middot;&nbsp;
          <a href="/legal/privacy.html" target="_blank" style="color:var(--accent);font-size:12px">${t("auth.privacy")}</a>
          &nbsp;&middot;&nbsp;
          <a href="/legal/third-party.html" target="_blank" style="color:var(--accent);font-size:12px">${t("settings.third_party_licenses")}</a>
        </p>
      </div>
    </div>
  `;

  if (isAdmin) {
    loadUsers();
    loadWhiteLabel();

    // Support token generator
    document
      .getElementById("generateSupportBtn")
      ?.addEventListener("click", async () => {
        const org =
          document.getElementById("supportOrg").value.trim() || "Customer";
        const hours =
          parseInt(document.getElementById("supportHours").value) || 4;
        try {
          const token = localStorage.getItem("token");
          const res = await fetch("/api/auth/support/generate", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ org, hours, reason: "Support session" }),
          });
          const data = await res.json();
          if (res.ok) {
            document.getElementById("supportTokenOutput").value = data.token;
            document.getElementById("supportTokenResult").style.display =
              "block";
            showToast(
              t("settings.toast.support_token_generated", { hours }),
              "success",
            );
          } else showToast(data.error, "error");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
  }

  // Export data handler
  document.getElementById("exportDataBtn")?.addEventListener("click", async () => {
    const includeFiles = document.getElementById("exportIncludeFiles")?.checked;
    const token = localStorage.getItem("token");
    const url = `/api/status/export${includeFiles ? "?include_files=true" : ""}`;

    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      showToast(error.error || "Export failed", "error");
      return;
    }

    const blob = await res.blob();
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = downloadUrl;
    a.download = `screentinker-export-${new Date().toISOString().split("T")[0]}.${includeFiles ? "zip" : "json"}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(downloadUrl);
  });

  // Import data handler
  document.getElementById("importDataBtn")?.addEventListener("click", () => {
    document.getElementById("importFileInput").click();
  });
  document
    .getElementById("importFileInput")
    ?.addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const isZip =
        file.name.endsWith(".zip") || file.type === "application/zip";
      const statusEl = document.getElementById("importStatus");
      statusEl.style.display = "block";
      statusEl.style.background = "var(--bg-secondary)";
      statusEl.style.border = "1px solid var(--border)";
      statusEl.style.color = "var(--text-secondary)";
      statusEl.textContent = t("settings.import.reading_file");
      try {
        let data;
        if (isZip) {
          // For ZIP, show basic info and skip preview parsing
          data = { _isZip: true };
          statusEl.innerHTML = `${t("settings.import.zip_detected", { name: esc(file.name), size: (file.size / 1048576).toFixed(1) })}<br><br><button class="btn btn-primary btn-sm" id="confirmImportBtn">${t("settings.import.confirm")}</button> <button class="btn btn-secondary btn-sm" id="cancelImportBtn">${t("common.cancel")}</button>`;
        } else {
          const text = await file.text();
          data = JSON.parse(text);
          // The same rule as POST /api/status/import.
          if (!String(data?.format || "").startsWith("screentinker-export")) {
            statusEl.style.color = "var(--danger)";
            statusEl.textContent = t("settings.import.invalid_file");
            return;
          }
          const summary = [
            data.devices?.length
              ? t("settings.import.summary_devices", { n: data.devices.length })
              : null,
            data.content?.length
              ? t("settings.import.summary_content", { n: data.content.length })
              : null,
            data.widgets?.length
              ? t("settings.import.summary_widgets", { n: data.widgets.length })
              : null,
            data.layouts?.length
              ? t("settings.import.summary_layouts", { n: data.layouts.length })
              : null,
            data.schedules?.length
              ? t("settings.import.summary_schedules", {
                  n: data.schedules.length,
                })
              : null,
            data.video_walls?.length
              ? t("settings.import.summary_walls", {
                  n: data.video_walls.length,
                })
              : null,
            data.kiosk_pages?.length
              ? t("settings.import.summary_kiosk", {
                  n: data.kiosk_pages.length,
                })
              : null,
          ]
            .filter(Boolean)
            .join(", ");
          statusEl.innerHTML = `${t("settings.import.found_summary", { summary: esc(summary) || t("settings.import.empty_export"), email: esc(data.user?.email) || t("common.unknown"), date: esc(data.exported_at?.split("T")[0]) || t("common.unknown") })}<br><br><button class="btn btn-primary btn-sm" id="confirmImportBtn">${t("settings.import.confirm")}</button> <button class="btn btn-secondary btn-sm" id="cancelImportBtn">${t("common.cancel")}</button>`;
        }
        document.getElementById("cancelImportBtn").onclick = () => {
          statusEl.style.display = "none";
          e.target.value = "";
        };
        document.getElementById("confirmImportBtn").onclick = async () => {
          statusEl.innerHTML = isZip
            ? t("settings.import.uploading_zip")
            : t("settings.import.importing");
          try {
            const token = localStorage.getItem("token");
            let res;
            if (isZip) {
              const formData = new FormData();
              formData.append("file", file);
              res = await fetch("/api/status/import", {
                method: "POST",
                headers: { Authorization: `Bearer ${token}` },
                body: formData,
              });
            } else {
              res = await fetch("/api/status/import", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify(data),
              });
            }
            const result = await res.json();
            if (res.ok) {
              const imported = Object.entries(result.stats)
                .filter(([k, v]) => v > 0 && k !== "files_restored")
                .map(([k, v]) => `${v} ${k}`)
                .join(", ");
              const missing = result.not_imported || [];
              statusEl.style.color = missing.length ? "var(--warning)" : "var(--success)";
              let html = missing.length
                ? `<strong>${t("settings.import.incomplete", { imported: esc(imported) })}</strong><br>${t("settings.import.not_imported")}<br>` +
                  missing.map((m) => `&bull; ${esc(m.what)}: ${esc(m.count)} (${esc(m.reason)})`).join("<br>")
                : t("settings.import.complete", { imported: esc(imported) });
              if (result.device_pairings?.length) {
                html +=
                  `<br><br><strong>${t("settings.import.pairing_codes_title")}</strong><br><table style="margin-top:8px;font-size:12px;border-collapse:collapse">` +
                  result.device_pairings
                    .map(
                      (d) =>
                        `<tr><td style="padding:4px 12px 4px 0">${esc(d.name)}</td><td style="font-family:monospace;font-weight:700;font-size:14px;letter-spacing:2px">${esc(d.pairing_code)}</td></tr>`,
                    )
                    .join("") +
                  `</table><br>${t("settings.import.pairing_codes_hint")}`;
              }
              html += `<br><br>${(result.notes || []).map((n) => "&bull; " + esc(n)).join("<br>")}`;
              statusEl.innerHTML = html;
              if (missing.length) showToast(t("settings.toast.import_incomplete"), "error");
              else showToast(t("settings.toast.import_success"), "success");
            } else {
              statusEl.style.color = "var(--danger)";
              statusEl.textContent =
                result.error || t("settings.import.failed");
            }
          } catch (err) {
            statusEl.style.color = "var(--danger)";
            statusEl.textContent = t("settings.import.failed_with_error", {
              error: err.message,
            });
          }
          e.target.value = "";
        };
      } catch (err) {
        statusEl.style.color = "var(--danger)";
        statusEl.textContent = t("settings.import.read_failed", {
          error: err.message,
        });
      }
    });

  document.getElementById("langSelect")?.addEventListener("change", (e) => {
    // setLanguage dispatches hashchange so the router re-renders the current
    // view (including this settings page) with new strings — no refresh needed.
    setLanguage(e.target.value);
  });

  // API Tokens — available to every user (manages their own, workspace-scoped).
  const fmtTokenDate = (ts) => {
    if (!ts) return "";
    try {
      return new Date(ts * 1000).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    } catch {
      return String(ts);
    }
  };
  const scopeLabel = (s) =>
    ({
      read: t("apitoken.scope_read"),
      write: t("apitoken.scope_write"),
      full: t("apitoken.scope_full"),
      agency: t("apitoken.scope_agency"),
    })[s] || s;

  async function loadTokens() {
    const el = document.getElementById("tokenList");
    if (!el) return;
    const tokens = await api.getTokens().catch(() => []);
    if (!tokens.length) {
      el.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t("apitoken.none")}</p>`;
      return;
    }
    el.innerHTML = `
      <div class="table-wrap">
      <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:560px">
        <thead>
          <tr style="border-bottom:1px solid var(--border);text-align:left">
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("apitoken.col_token")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("apitoken.col_name")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("apitoken.col_scope")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("apitoken.col_created")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("apitoken.col_last_used")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500"></th>
          </tr>
        </thead>
        <tbody>
          ${tokens
            .map(
              (tok) => `
            <tr style="border-bottom:1px solid var(--border)${tok.revoked_at ? ";opacity:0.55" : ""}">
              <td style="padding:10px 12px;font-family:monospace">${esc(tok.prefix)}&hellip;</td>
              <td style="padding:10px 12px">${esc(tok.name || "")}</td>
              <td style="padding:10px 12px">${esc(scopeLabel(tok.scope))}${
                tok.scope === "agency" && Array.isArray(tok.targets)
                  ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px">${t("apitoken.targets_label")} ${tok.targets.length ? tok.targets.map((p) => esc(p.name)).join(", ") : "—"}${tok.auto_publish ? " · " + esc(t("apitoken.auto_publish_on")) : ""}</div>`
                  : ""
              }</td>
              <td style="padding:10px 12px">${esc(fmtTokenDate(tok.created_at))}</td>
              <td style="padding:10px 12px">${tok.last_used_at ? esc(fmtTokenDate(tok.last_used_at)) : t("apitoken.never")}</td>
              <td style="padding:10px 12px;white-space:nowrap;text-align:right">
                ${
                  tok.revoked_at
                    ? `<span style="color:var(--text-muted);font-size:12px">${t("apitoken.revoked")}</span>`
                    : `${tok.scope === "agency" ? `<button class="btn btn-secondary btn-sm edit-targets-btn" data-id="${esc(String(tok.id))}" data-targets="${esc((tok.targets || []).map((p) => p.id).join(","))}">${t("apitoken.edit_targets")}</button> ` : ""}<button class="btn btn-secondary btn-sm revoke-token-btn" data-id="${esc(String(tok.id))}">${t("apitoken.revoke")}</button>`
                }
              </td>
            </tr>
          `,
            )
            .join("")}
        </tbody>
      </table>
      </div>
    `;

    el.querySelectorAll(".revoke-token-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm(t("apitoken.revoke_confirm"))) return;
        try {
          await api.revokeToken(btn.dataset.id);
          showToast(t("apitoken.revoked_toast"), "success");
          loadTokens();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });

    // #73: edit an agency token's playlist designations -> PUT /:id/targets (atomic re-designate).
    el.querySelectorAll(".edit-targets-btn").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        const current = new Set(
          (btn.dataset.targets || "").split(",").filter(Boolean),
        );
        const panel = document.getElementById("tokenEditPanel");
        const pls = await api.getPlaylists().catch(() => []);
        panel.style.display = "block";
        panel.innerHTML = `
        <div style="border:1px solid var(--accent);border-radius:var(--radius);padding:16px;margin-top:12px">
          <h4 style="font-size:14px;margin-bottom:8px">${t("apitoken.edit_targets")}</h4>
          <div style="display:flex;flex-direction:column;gap:6px;max-height:200px;overflow:auto;margin-bottom:12px">
            ${
              pls.length
                ? pls
                    .map((p) =>
                      p.zoned
                        ? `<label style="display:flex;gap:8px;align-items:center;font-size:13px;opacity:.5"><input type="checkbox" disabled> ${esc(p.name)} <span style="font-size:11px;color:var(--text-muted)">— ${esc(t("apitoken.zoned_playlist_reason"))}</span></label>`
                        : `<label style="display:flex;gap:8px;align-items:center;font-size:13px"><input type="checkbox" class="edit-pl" value="${esc(String(p.id))}"${current.has(String(p.id)) ? " checked" : ""}> ${esc(p.name)}</label>`,
                    )
                    .join("")
                : `<p style="color:var(--text-muted);font-size:12px">${t("apitoken.agency_no_playlists")}</p>`
            }
          </div>
          <button class="btn btn-primary btn-sm" id="saveTargetsBtn">${t("common.save")}</button>
          <button class="btn btn-secondary btn-sm" id="cancelTargetsBtn">${t("common.cancel")}</button>
        </div>`;
        document.getElementById("saveTargetsBtn").onclick = async () => {
          const ids = [...panel.querySelectorAll(".edit-pl:checked")].map(
            (c) => c.value,
          );
          if (!ids.length)
            return showToast(t("apitoken.agency_needs_playlists"), "error");
          try {
            await api.setTokenTargets(id, ids);
            showToast(t("apitoken.targets_updated"), "success");
            panel.style.display = "none";
            loadTokens();
          } catch (err) {
            showToast(err.message, "error");
          }
        };
        document.getElementById("cancelTargetsBtn").onclick = () => {
          panel.style.display = "none";
        };
      }),
    );
  }

  loadTokens();

  // ---- Ref 30: Device Provisioning (registration codes) ----
  if (adminWorkspaces.length) {
    const provList = document.getElementById("provList");
    const provWsSel = document.getElementById("provWorkspace");
    // Blob URLs for the lazily-loaded QR images; revoked in cleanup() so leaving
    // the view doesn't leak them.
    provObjectUrls.forEach((u) => URL.revokeObjectURL(u));
    provObjectUrls = [];
    const objectUrls = provObjectUrls;

    const statusBadge = (c) => {
      let label, color;
      if (c.status === "claimed") {
        label = t("provisioning.status_claimed");
        color = "var(--text-muted)";
      } else if (c.status === "replaced") {
        label = t("provisioning.status_replaced");
        color = "var(--text-muted)";
      } else if (c.expired) {
        label = t("provisioning.status_expired");
        color = "var(--danger)";
      } else {
        label = t("provisioning.status_unused");
        color = "var(--success)";
      }
      return `<span style="color:${color};font-size:12px;font-weight:500">${esc(label)}</span>`;
    };

    async function loadProvisioning() {
      const wsId = provWsSel.value;
      if (!wsId) return;
      provList.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t("settings.loading_users")}</p>`;
      let codes;
      try {
        codes = await api.getRegistrationCodes(wsId);
      } catch (err) {
        provList.innerHTML = `<p style="color:var(--danger);font-size:13px">${esc(err.message)}</p>`;
        return;
      }
      if (!codes.length) {
        provList.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t("provisioning.none")}</p>`;
        return;
      }
      provList.innerHTML = `
        <div class="table-wrap">
        <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:620px">
          <thead>
            <tr style="border-bottom:1px solid var(--border);text-align:left">
              <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("provisioning.col_code")}</th>
              <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("provisioning.col_planned_name")}</th>
              <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("provisioning.col_status")}</th>
              <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("provisioning.col_created")}</th>
              <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("provisioning.col_expires")}</th>
              <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("provisioning.col_device")}</th>
              <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("provisioning.col_actions")}</th>
            </tr>
          </thead>
          <tbody>
            ${codes
              .map(
                (c) => `
              <tr style="border-bottom:1px solid var(--border)">
                <td style="padding:10px 12px;font-family:monospace;font-weight:700;font-size:16px;letter-spacing:2px">${esc(c.code)}</td>
                <td style="padding:10px 12px">${esc(c.planned_device_name || "—")}</td>
                <td style="padding:10px 12px">${statusBadge(c)}</td>
                <td style="padding:10px 12px">${esc(fmtTokenDate(c.created_at))}</td>
                <td style="padding:10px 12px${c.expired ? ";color:var(--danger)" : ""}">${c.expires_at ? esc(fmtTokenDate(c.expires_at)) : "—"}</td>
                <td style="padding:10px 12px">${esc(c.claimed_by_device_name || "—")}</td>
                <td style="padding:10px 12px;white-space:nowrap">
                  ${
                    c.expired
                      ? `<button class="btn btn-secondary btn-sm prov-regen-btn" data-id="${esc(String(c.id))}">${t("provisioning.regenerate")}</button> `
                      : c.status === "unused"
                        ? `<button class="btn btn-secondary btn-sm prov-qr-btn" data-id="${esc(String(c.id))}" data-code="${esc(c.code)}">${t("provisioning.show_qr")}</button> ` +
                          `<button class="btn btn-secondary btn-sm prov-qr-do-btn" data-id="${esc(String(c.id))}" data-code="${esc(c.code)}">${t("provisioning.show_qr_device_owner")}</button> `
                        : ""
                  }<button class="btn btn-danger btn-sm prov-del-btn" data-id="${esc(String(c.id))}" data-status="${esc(c.status)}" data-device="${esc(c.claimed_by_device_name || "")}">${t("provisioning.delete")}</button>
                  <div class="prov-qr-slot" data-id="${esc(String(c.id))}"></div>
                  <div class="prov-qr-do-slot" data-id="${esc(String(c.id))}"></div>
                </td>
              </tr>
            `,
              )
              .join("")}
          </tbody>
        </table>
        </div>
      `;

      provList.querySelectorAll(".prov-qr-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const slot = provList.querySelector(
            `.prov-qr-slot[data-id="${CSS.escape(btn.dataset.id)}"]`,
          );
          if (slot.dataset.loaded) {
            slot.style.display = slot.style.display === "none" ? "" : "none";
            return;
          }
          btn.disabled = true;
          try {
            const url = await api.getRegistrationCodeQrUrl(btn.dataset.id);
            objectUrls.push(url);
            const img = document.createElement("img");
            img.src = url;
            img.alt = t("provisioning.qr_alt", { code: btn.dataset.code });
            img.style.cssText =
              "display:block;width:160px;height:160px;margin-top:8px;background:#fff;padding:6px;border-radius:6px";
            slot.appendChild(img);
            slot.dataset.loaded = "1";
          } catch (err) {
            showToast(err.message, "error");
          } finally {
            btn.disabled = false;
          }
        });
      });

      // Ref 35 Stage B: Device Owner provisioning QR - a different payload
      // (Android's device-owner QR provisioning JSON), scanned from a
      // factory-reset device's setup wizard rather than a phone camera, so it
      // gets its own note explaining that distinction inline.
      provList.querySelectorAll(".prov-qr-do-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const slot = provList.querySelector(
            `.prov-qr-do-slot[data-id="${CSS.escape(btn.dataset.id)}"]`,
          );
          if (slot.dataset.loaded) {
            slot.style.display = slot.style.display === "none" ? "" : "none";
            return;
          }
          btn.disabled = true;
          try {
            const url = await api.getRegistrationCodeDeviceOwnerQrUrl(btn.dataset.id);
            objectUrls.push(url);
            const note = document.createElement("p");
            note.textContent = t("provisioning.device_owner_qr_note");
            note.style.cssText =
              "max-width:260px;margin:8px 0 4px;font-size:12px;color:var(--text-muted)";
            const img = document.createElement("img");
            img.src = url;
            img.alt = t("provisioning.qr_device_owner_alt", { code: btn.dataset.code });
            img.style.cssText =
              "display:block;width:160px;height:160px;background:#fff;padding:6px;border-radius:6px";
            slot.appendChild(note);
            slot.appendChild(img);
            slot.dataset.loaded = "1";
          } catch (err) {
            showToast(err.message, "error");
          } finally {
            btn.disabled = false;
          }
        });
      });

      provList.querySelectorAll(".prov-regen-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            await api.regenerateRegistrationCode(btn.dataset.id);
            showToast(t("provisioning.regenerated_toast"), "success");
            await loadProvisioning();
          } catch (err) {
            showToast(err.message, "error");
            btn.disabled = false;
          }
        });
      });

      provList.querySelectorAll(".prov-del-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const claimed = btn.dataset.status === "claimed";
          const confirmMsg = claimed
            ? t("provisioning.delete_confirm_claimed", {
                device: btn.dataset.device || t("provisioning.a_device"),
              })
            : t("provisioning.delete_confirm");
          if (!confirm(confirmMsg)) return;
          btn.disabled = true;
          try {
            // A claimed code is a history record — the server refuses it unless
            // we pass force, which we do only after the sterner confirm above.
            await api.deleteRegistrationCode(btn.dataset.id, claimed);
            showToast(t("provisioning.deleted_toast"), "success");
            await loadProvisioning();
          } catch (err) {
            showToast(err.message, "error");
            btn.disabled = false;
          }
        });
      });
    }

    provWsSel.addEventListener("change", loadProvisioning);

    document
      .getElementById("provGenerateBtn")
      ?.addEventListener("click", async () => {
        const btn = document.getElementById("provGenerateBtn");
        const wsId = provWsSel.value;
        const name = document.getElementById("provName").value.trim();
        btn.disabled = true;
        try {
          await api.createRegistrationCode(wsId, name);
          document.getElementById("provName").value = "";
          showToast(t("provisioning.generated_toast"), "success");
          await loadProvisioning();
        } catch (err) {
          showToast(err.message, "error");
        } finally {
          btn.disabled = false;
        }
      });

    loadProvisioning();
  }

  // ---- Phase 3 Stage A: Regions (Refs 49/67: a tree) ----
  if (canManageRegions) {
    const regionsSection = document.getElementById("regionsSection");
    const orgId = regionsSection.dataset.orgId;
    const regionList = document.getElementById("regionList");
    const assignList = document.getElementById("regionAssignList");
    const levelSel = document.getElementById("regionLevel");
    const parentSel = document.getElementById("regionParent");
    // Highest first. A parent must be a strictly higher level; levels can be skipped.
    const REGION_LEVELS = ["region", "cluster", "area", "territory"];
    const levelRank = (l) => REGION_LEVELS.indexOf(l || "region");
    const levelLabel = (l) => t(`regions.level.${l || "region"}`);
    let regions = [];
    let editingId = null;

    const byId = () => new Map(regions.map((r) => [r.id, r]));
    // "North › Central › Lahore" - the region's path from the top of its tree.
    function regionPath(r, map = byId()) {
      const names = [];
      let cur = r;
      for (let i = 0; cur && i < REGION_LEVELS.length; i++) {
        names.unshift(cur.name);
        cur = cur.parent_id ? map.get(cur.parent_id) : null;
      }
      return names.join(" › ");
    }
    // Depth-first, siblings by name: [{ r, depth }].
    function treeOrder() {
      const kids = new Map();
      for (const r of regions) {
        const k = r.parent_id || "";
        if (!kids.has(k)) kids.set(k, []);
        kids.get(k).push(r);
      }
      for (const list of kids.values()) list.sort((a, b) => a.name.localeCompare(b.name));
      const out = [];
      const walk = (pid, depth) => {
        for (const r of kids.get(pid) || []) {
          out.push({ r, depth });
          if (depth < REGION_LEVELS.length) walk(r.id, depth + 1);
        }
      };
      walk("", 0);
      // anything unreachable (shouldn't happen) still gets listed
      for (const r of regions) if (!out.some((x) => x.r.id === r.id)) out.push({ r, depth: 0 });
      return out;
    }
    function descendantIds(id) {
      const ids = new Set();
      let frontier = [id];
      while (frontier.length) {
        const next = regions.filter((r) => frontier.includes(r.parent_id) && !ids.has(r.id)).map((r) => r.id);
        next.forEach((x) => ids.add(x));
        frontier = next;
      }
      return ids;
    }
    // <option>s for a parent picker: top level + every strictly-higher region,
    // never the region itself or one of its descendants.
    function parentOptions(level, selected, selfId) {
      const exclude = selfId ? descendantIds(selfId).add(selfId) : new Set();
      const map = byId();
      const opts = regions
        .filter((r) => !exclude.has(r.id) && levelRank(r.level) < levelRank(level))
        .map((r) => ({ id: r.id, label: `${regionPath(r, map)} (${levelLabel(r.level)})` }))
        .sort((a, b) => a.label.localeCompare(b.label));
      return (
        `<option value="">${esc(t("regions.parent_top"))}</option>` +
        opts.map((o) => `<option value="${esc(o.id)}"${o.id === selected ? " selected" : ""}>${esc(o.label)}</option>`).join("")
      );
    }
    const levelOptions = (selected) =>
      REGION_LEVELS.map((l) => `<option value="${l}"${l === selected ? " selected" : ""}>${esc(levelLabel(l))}</option>`).join("");

    function renderCreateForm() {
      const level = levelSel.value || "region";
      levelSel.innerHTML = levelOptions(level);
      const parent = parentSel.value || "";
      parentSel.innerHTML = parentOptions(level, parent, null);
      if (![...parentSel.options].some((o) => o.value === parent)) parentSel.value = "";
    }
    levelSel.addEventListener("change", renderCreateForm);

    function renderRegionList() {
      if (!regions.length) {
        regionList.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t("regions.none")}</p>`;
        return;
      }
      const cell = "padding:8px 12px";
      regionList.innerHTML = `
        <div class="table-wrap">
        <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:520px">
          <thead><tr style="border-bottom:1px solid var(--border);text-align:left">
            <th style="${cell};color:var(--text-muted);font-weight:500">${t("regions.col_name")}</th>
            <th style="${cell};color:var(--text-muted);font-weight:500">${t("regions.col_level")}</th>
            <th style="${cell};color:var(--text-muted);font-weight:500">${t("regions.col_workspaces")}</th>
            <th style="${cell};color:var(--text-muted);font-weight:500">${t("regions.col_actions")}</th>
          </tr></thead>
          <tbody>
            ${treeOrder()
              .map(({ r, depth }) =>
                r.id === editingId
                  ? `
              <tr style="border-bottom:1px solid var(--border)" data-edit-row="${esc(r.id)}">
                <td style="${cell}" colspan="2">
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <input type="text" class="input region-edit-name" value="${esc(r.name)}" maxlength="80" style="min-width:140px;flex:1">
                    <select class="input region-edit-level" style="background:var(--bg-input)">${levelOptions(r.level || "region")}</select>
                    <select class="input region-edit-parent" style="background:var(--bg-input);min-width:160px">${parentOptions(r.level || "region", r.parent_id || "", r.id)}</select>
                  </div>
                </td>
                <td style="${cell}">${r.workspace_count}</td>
                <td style="${cell};white-space:nowrap">
                  <button class="btn btn-primary btn-sm region-save-btn" data-id="${esc(r.id)}">${t("regions.save")}</button>
                  <button class="btn btn-secondary btn-sm region-cancel-btn">${t("regions.cancel")}</button>
                </td>
              </tr>`
                  : `
              <tr style="border-bottom:1px solid var(--border)">
                <td style="${cell};padding-left:${12 + depth * 20}px">${depth ? '<span style="color:var(--text-muted)">└ </span>' : ""}${esc(r.name)}</td>
                <td style="${cell};color:var(--text-muted)">${esc(levelLabel(r.level))}</td>
                <td style="${cell}">${r.workspace_count}</td>
                <td style="${cell};white-space:nowrap">
                  <button class="btn btn-secondary btn-sm region-edit-btn" data-id="${esc(r.id)}">${t("regions.edit")}</button>
                  <button class="btn btn-danger btn-sm region-del-btn" data-id="${esc(r.id)}" data-count="${r.workspace_count}">${t("regions.delete")}</button>
                </td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table></div>`;

      regionList.querySelectorAll(".region-edit-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          editingId = btn.dataset.id;
          renderRegionList();
        });
      });
      regionList.querySelector(".region-cancel-btn")?.addEventListener("click", () => {
        editingId = null;
        renderRegionList();
      });
      const editRow = regionList.querySelector("[data-edit-row]");
      if (editRow) {
        const lvl = editRow.querySelector(".region-edit-level");
        const par = editRow.querySelector(".region-edit-parent");
        lvl.addEventListener("change", () => {
          const keep = par.value;
          par.innerHTML = parentOptions(lvl.value, keep, editingId);
          if (![...par.options].some((o) => o.value === keep)) par.value = "";
        });
        editRow.querySelector(".region-save-btn").addEventListener("click", async (e) => {
          const name = editRow.querySelector(".region-edit-name").value.trim();
          if (!name) return;
          e.currentTarget.disabled = true;
          try {
            await api.updateOrgRegion(orgId, editingId, { name, level: lvl.value, parent_id: par.value || null });
            editingId = null;
            showToast(t("regions.updated_toast"), "success");
            await loadRegions();
          } catch (err) {
            showToast(err.message, "error");
            e.currentTarget.disabled = false;
          }
        });
      }
      regionList.querySelectorAll(".region-del-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (!confirm(t("regions.delete_confirm", { count: btn.dataset.count }))) return;
          btn.disabled = true;
          try {
            await api.deleteOrgRegion(orgId, btn.dataset.id);
            showToast(t("regions.deleted_toast"), "success");
            await loadRegions();
          } catch (err) {
            showToast(/child regions/i.test(err.message || "") ? t("regions.delete_has_children") : err.message, "error");
            btn.disabled = false;
          }
        });
      });
    }

    // Workspace -> region. The current value comes from /me (accessible_workspaces
    // carries region_id since Refs 49/67).
    function renderAssignList() {
      if (!regionOrgWorkspaces.length) {
        assignList.innerHTML = `<p style="color:var(--text-muted);font-size:13px">—</p>`;
        return;
      }
      const map = byId();
      const choices = treeOrder().map(({ r }) => ({ id: r.id, label: regionPath(r, map) }));
      const opts = (selected) =>
        `<option value="">${esc(t("regions.unassigned"))}</option>` +
        choices
          .map((c) => `<option value="${esc(c.id)}"${c.id === selected ? " selected" : ""}>${esc(c.label)}</option>`)
          .join("");
      assignList.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px">
          ${regionOrgWorkspaces
            .map(
              (w) => `
            <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
              <span style="flex:1;min-width:160px">${esc(w.name || w.id)}</span>
              <select class="input region-assign-sel" data-ws="${esc(w.id)}" style="min-width:200px;background:var(--bg-input)">
                ${opts(w.region_id || "")}
              </select>
            </div>`,
            )
            .join("")}
        </div>`;

      assignList.querySelectorAll(".region-assign-sel").forEach((sel) => {
        sel.addEventListener("change", async () => {
          const prev = sel.dataset.prev || "";
          try {
            await api.setWorkspaceRegion(sel.dataset.ws, sel.value || null);
            const w = regionOrgWorkspaces.find((x) => x.id === sel.dataset.ws);
            if (w) w.region_id = sel.value || null;
            showToast(t("regions.assigned_toast"), "success");
            await loadRegions(); // refresh the per-region workspace counts
          } catch (err) {
            showToast(err.message, "error");
            sel.value = prev; // revert on failure
          }
        });
        sel.dataset.prev = sel.value;
      });
    }

    async function loadRegions() {
      try {
        regions = await api.getOrgRegions(orgId);
      } catch (err) {
        regionList.innerHTML = `<p style="color:var(--danger);font-size:13px">${esc(err.message)}</p>`;
        assignList.innerHTML = "";
        return;
      }
      if (editingId && !regions.some((r) => r.id === editingId)) editingId = null;
      renderCreateForm();
      renderRegionList();
      renderAssignList();
    }

    document.getElementById("regionCreateBtn")?.addEventListener("click", async () => {
      const input = document.getElementById("regionName");
      const name = input.value.trim();
      if (!name) return;
      const btn = document.getElementById("regionCreateBtn");
      btn.disabled = true;
      try {
        await api.createOrgRegion(orgId, name, levelSel.value, parentSel.value || null);
        input.value = "";
        showToast(t("regions.created_toast"), "success");
        await loadRegions();
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });

    renderCreateForm();
    loadRegions();

    // ---- Ref 5: SSO-only mode (same org-admin gate as Regions) ----
    const ssoToggle = document.getElementById("ssoOnlyToggle");
    const ssoNote = document.getElementById("ssoOnlyNote");
    let authPolicy = null;

    function renderAuthPolicy() {
      ssoToggle.checked = authPolicy.sso_only;
      let note = "";
      if (!authPolicy.sso_tenant_configured && !authPolicy.sso_only) note = t("authpolicy.no_tenant");
      else if (!authPolicy.caller_can_enable && !authPolicy.sso_only) note = t("authpolicy.must_use_microsoft");
      // Turning it off is always allowed; turning it on only when the server would accept it.
      ssoToggle.disabled = !authPolicy.sso_only && !!note;
      ssoNote.textContent = note;
      ssoNote.style.display = note ? "block" : "none";
    }

    async function loadAuthPolicy() {
      try {
        authPolicy = await api.getOrgAuthPolicy(orgId);
      } catch (err) {
        ssoNote.textContent = err.message;
        ssoNote.style.color = "var(--danger)";
        ssoNote.style.display = "block";
        return;
      }
      renderAuthPolicy();
    }

    ssoToggle.addEventListener("change", async () => {
      const next = ssoToggle.checked;
      if (next && !confirm(t("authpolicy.enable_confirm"))) {
        ssoToggle.checked = false;
        return;
      }
      ssoToggle.disabled = true;
      try {
        authPolicy = await api.setOrgAuthPolicy(orgId, next);
        showToast(t(next ? "authpolicy.enabled_toast" : "authpolicy.disabled_toast"), "success");
      } catch (err) {
        showToast(err.message, "error");
      }
      renderAuthPolicy();
    });

    loadAuthPolicy();

    // ---- Ref 7: Entra role mappings (same org-admin gate as Regions) ----
    const entraList = document.getElementById("entraRoleList");
    const entraTarget = document.getElementById("entraRoleTarget");
    const entraRole = document.getElementById("entraRoleRole");
    const ORG_TARGET_ROLES = ["org_admin"];
    const WS_TARGET_ROLES = ["workspace_admin", "workspace_editor", "workspace_viewer"];
    const roleLabel = (r) => t(`members.role.${r}`);
    // Custom roles can be mapped like a workspace role; without them the built-in ones stay.
    let customRoles = [];
    api.getOrgRoles(orgId).then((r) => {
      customRoles = r.custom;
      if (entraTarget.value) renderEntraRoleOptions();
    }).catch(() => {});

    function renderEntraRoleOptions() {
      if (entraTarget.value) {
        const all = [
          ...WS_TARGET_ROLES.map((value) => ({ value, builtin: true, assignable: true })),
          ...customRoles.map((r) => ({ value: r.value, name: r.name, assignable: true })),
        ];
        entraRole.innerHTML = roleOptionsHtml(all, "workspace_viewer");
      } else {
        entraRole.innerHTML = ORG_TARGET_ROLES
          .map((r) => `<option value="${esc(r)}">${esc(roleLabel(r))}</option>`)
          .join("");
      }
    }

    async function loadEntraMappings() {
      let rows;
      try {
        rows = await api.getEntraRoleMappings(orgId);
      } catch (err) {
        entraList.innerHTML = `<p style="color:var(--danger);font-size:13px">${esc(err.message)}</p>`;
        return;
      }
      if (!rows.length) {
        entraList.innerHTML = `<p style="color:var(--text-muted);font-size:13px">${t("entraroles.none")}</p>`;
        return;
      }
      const orgName = regionOrg.name || regionOrg.id;
      entraList.innerHTML = `
        <div class="table-wrap">
        <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:480px">
          <thead><tr style="border-bottom:1px solid var(--border);text-align:left">
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("entraroles.col_value")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("entraroles.col_target")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("entraroles.col_role")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("entraroles.col_actions")}</th>
          </tr></thead>
          <tbody>
            ${rows
              .map(
                (m) => `
              <tr style="border-bottom:1px solid var(--border)">
                <td style="padding:8px 12px;font-family:monospace">${esc(m.claim_value)}</td>
                <td style="padding:8px 12px">${esc(m.workspace_id ? m.workspace_name || m.workspace_id : t("entraroles.target_org", { name: orgName }))}</td>
                <td style="padding:8px 12px">${esc(m.custom_role_name || roleLabel(m.role))}</td>
                <td style="padding:8px 12px">
                  <button class="btn btn-danger btn-sm entra-role-del-btn" data-id="${esc(String(m.id))}">${t("entraroles.remove")}</button>
                </td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table></div>`;
      entraList.querySelectorAll(".entra-role-del-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (!confirm(t("entraroles.remove_confirm"))) return;
          btn.disabled = true;
          try {
            await api.deleteEntraRoleMapping(orgId, btn.dataset.id);
            showToast(t("entraroles.removed_toast"), "success");
            await loadEntraMappings();
          } catch (err) {
            showToast(err.message, "error");
            btn.disabled = false;
          }
        });
      });
    }

    entraTarget.addEventListener("change", renderEntraRoleOptions);
    document.getElementById("entraRoleAddBtn").addEventListener("click", async () => {
      const input = document.getElementById("entraRoleValue");
      const claimValue = input.value.trim();
      if (!claimValue) return;
      const btn = document.getElementById("entraRoleAddBtn");
      btn.disabled = true;
      try {
        await api.createEntraRoleMapping(orgId, {
          claim_value: claimValue,
          role: entraRole.value,
          workspace_id: entraTarget.value || null,
        });
        input.value = "";
        showToast(t("entraroles.added_toast"), "success");
        await loadEntraMappings();
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });

    renderEntraRoleOptions();
    loadEntraMappings();
  }

  // #73: agency scope reveals a playlist picker (the token's allowlist). Loaded lazily once.
  const tokScopeSel = document.getElementById("tokScope");
  let agencyPlaylistsLoaded = false;
  tokScopeSel?.addEventListener("change", async () => {
    const picker = document.getElementById("agencyPlaylistPicker");
    const isAgency = tokScopeSel.value === "agency";
    picker.style.display = isAgency ? "block" : "none";
    if (isAgency && !agencyPlaylistsLoaded) {
      agencyPlaylistsLoaded = true;
      const list = document.getElementById("agencyPlaylistList");
      const pls = await api.getPlaylists().catch(() => []);
      list.innerHTML = pls.length
        ? pls
            .map((p) =>
              p.zoned
                ? `<label style="display:flex;gap:8px;align-items:center;font-size:13px;opacity:.5"><input type="checkbox" disabled> ${esc(p.name)} <span style="font-size:11px;color:var(--text-muted)">— ${esc(t("apitoken.zoned_playlist_reason"))}</span></label>`
                : `<label style="display:flex;gap:8px;align-items:center;font-size:13px"><input type="checkbox" class="agency-pl" value="${esc(String(p.id))}"> ${esc(p.name)}</label>`,
            )
            .join("")
        : `<p style="color:var(--text-muted);font-size:12px">${t("apitoken.agency_no_playlists")}</p>`;
    }
  });

  document
    .getElementById("createTokenBtn")
    ?.addEventListener("click", async () => {
      const name = document.getElementById("tokName").value.trim();
      const scope = document.getElementById("tokScope").value;
      const payload = { name, scope };
      if (scope === "agency") {
        const ids = [
          ...document.querySelectorAll(
            "#agencyPlaylistList .agency-pl:checked",
          ),
        ].map((c) => c.value);
        if (!ids.length)
          return showToast(t("apitoken.agency_needs_playlists"), "error");
        payload.target_playlist_ids = ids;
        payload.auto_publish =
          !!document.getElementById("tokAutoPublish")?.checked;
      }
      const btn = document.getElementById("createTokenBtn");
      btn.disabled = true;
      try {
        const r = await api.createToken(payload);
        const box = document.getElementById("tokenSecretBox");
        box.style.display = "block";
        // #73: for agency tokens, surface the handoff (portal URL + a copyable invite). The key
        // is in the invite TEXT, never in a URL (Cloudflare logs query strings + chat apps unfurl
        // links). window.location.origin is the real public host the admin is on (correct behind CF).
        const portalUrl = window.location.origin + "/agency";
        const inviteText = t("apitoken.invite_text", {
          url: portalUrl,
          key: r.token,
        });
        box.innerHTML = `
        <div style="background:var(--bg-secondary);border:1px solid var(--accent);border-radius:var(--radius);padding:16px;margin-bottom:16px">
          <h4 style="font-size:14px;margin-bottom:8px">${t("apitoken.secret_title")}</h4>
          <p style="color:var(--danger);font-size:12px;margin-bottom:12px"><strong>${t("apitoken.secret_warning")}</strong></p>
          <div style="display:flex;gap:8px;align-items:center">
            <input type="text" class="input" readonly value="${esc(r.token)}" style="font-family:monospace;flex:1" onclick="this.select()">
            <button class="btn btn-secondary btn-sm" id="copyTokenBtn">${t("apitoken.copy")}</button>
          </div>
          ${
            scope === "agency"
              ? `
          <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:12px">
            <label style="font-size:12px;color:var(--text-muted)">${t("apitoken.portal_url_label")}</label>
            <input type="text" class="input" readonly value="${esc(portalUrl)}" style="width:100%;margin-top:4px" onclick="this.select()">
            <label style="font-size:12px;color:var(--text-muted);display:block;margin-top:10px">${t("apitoken.invite_label")}</label>
            <textarea class="input" readonly rows="2" style="width:100%;margin-top:4px;font-size:13px;font-family:inherit" onclick="this.select()">${esc(inviteText)}</textarea>
            <button class="btn btn-secondary btn-sm" id="copyInviteBtn" style="margin-top:8px">${t("apitoken.copy_invite")}</button>
          </div>`
              : ""
          }
        </div>
      `;
        document
          .getElementById("copyTokenBtn")
          ?.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(r.token);
              showToast(t("apitoken.copied"), "success");
            } catch {
              /* clipboard may be unavailable; the field is selectable */
            }
          });
        document
          .getElementById("copyInviteBtn")
          ?.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(inviteText); // full "go here + paste key" text
              showToast(t("apitoken.copied"), "success");
            } catch {
              /* field is selectable as a fallback */
            }
          });
        document.getElementById("tokName").value = "";
        showToast(t("apitoken.created_toast"), "success");
        loadTokens();
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });

  document
    .getElementById("saveAcctBtn")
    ?.addEventListener("click", async () => {
      const name = document.getElementById("acctName").value.trim();
      if (!name) return showToast(t("settings.toast.name_required"), "error");
      const email_alerts =
        !!document.getElementById("acctEmailAlerts")?.checked;
      const btn = document.getElementById("saveAcctBtn");
      btn.disabled = true;
      try {
        const updated = await api.updateMe({ name, email_alerts });
        const stored = JSON.parse(localStorage.getItem("user") || "{}");
        saveUser({ ...stored, ...updated });
        showToast(t("settings.toast.profile_saved"), "success");
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });

  // Mobile number: add / change (a password account confirms with its current
  // password; it can't remove the number once set - the server enforces both).
  async function savePhone(body, okMsg) {
    const btn = document.getElementById("savePhoneBtn");
    btn.disabled = true;
    try {
      const updated = await api.updateMe(body);
      const stored = JSON.parse(localStorage.getItem("user") || "{}");
      saveUser({ ...stored, phone: updated.phone });
      showToast(okMsg, "success");
      render(container); // re-draw the section with the saved number
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      btn.disabled = false;
    }
  }
  document.getElementById("savePhoneBtn")?.addEventListener("click", () => {
    const mobile = readPhone("acctPhone");
    if (!mobile.phone) return showToast(t("auth.error_phone_required"), "error");
    if (!validPhone(mobile)) return showToast(t("auth.error_phone_invalid"), "error");
    const body = { phone: mobile.phone, phone_country_code: mobile.countryCode };
    if (isLocalAccount) {
      const pw = document.getElementById("acctPhonePw")?.value || "";
      if (!pw) return showToast(t("settings.toast.current_password_required"), "error");
      body.current_password = pw;
    }
    savePhone(body, t("phone.toast_saved"));
  });
  document.getElementById("removePhoneBtn")?.addEventListener("click", () =>
    savePhone({ phone: "" }, t("phone.toast_removed")),
  );

  // Two-factor authentication: password accounts only (the section exists only for them).
  renderTwoFactorSection(document.getElementById("twofaSection"));
  renderGoogleSection(document.getElementById("googleSection"), user);
  renderPhoneVerification(document.getElementById("phoneVerifySection"), user);

  document
    .getElementById("changePwBtn")
    ?.addEventListener("click", async () => {
      const current = document.getElementById("acctCurrentPw").value;
      const next = document.getElementById("acctNewPw").value;
      const confirm = document.getElementById("acctConfirmPw").value;
      if (!current)
        return showToast(
          t("settings.toast.current_password_required"),
          "error",
        );
      if (next.length < 8)
        return showToast(t("settings.toast.new_password_min_8"), "error");
      if (next !== confirm)
        return showToast(t("settings.toast.passwords_dont_match"), "error");
      const btn = document.getElementById("changePwBtn");
      btn.disabled = true;
      try {
        await api.updateMe({ current_password: current, password: next });
        document.getElementById("acctCurrentPw").value = "";
        document.getElementById("acctNewPw").value = "";
        document.getElementById("acctConfirmPw").value = "";
        showToast(t("settings.toast.password_changed"), "success");
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });
}

async function loadWhiteLabel() {
  const token = localStorage.getItem("token");
  const headers = { Authorization: `Bearer ${token}` };

  // Only show white-label for enterprise plans or platform admins.
  // Use the fresh user cached by render() above, which called api.getMe().
  const user = JSON.parse(localStorage.getItem("user") || "{}");
  const section = document.getElementById("whiteLabelSection");
  if (section && user.plan_id !== "enterprise" && !isPlatformAdmin(user)) {
    section.innerHTML = `
      <h3>${t("settings.white_label")}</h3>
      <div style="background:var(--bg-secondary);border:1px solid var(--border);border-radius:var(--radius);padding:16px;text-align:center">
        <p style="color:var(--text-secondary);font-size:14px;margin-bottom:8px">${t("settings.white_label_enterprise_only")}</p>
        <a href="#/billing" class="btn btn-secondary btn-sm" style="text-decoration:none">${t("settings.view_plans")}</a>
      </div>
    `;
    return;
  }

  try {
    const res = await fetch("/api/white-label", { headers });
    const wl = await res.json();

    if (wl.brand_name)
      document.getElementById("wlBrandName").value = wl.brand_name;
    if (wl.logo_url) document.getElementById("wlLogoUrl").value = wl.logo_url;
    if (wl.primary_color)
      document.getElementById("wlPrimaryColor").value = wl.primary_color;
    if (wl.bg_color) document.getElementById("wlBgColor").value = wl.bg_color;
    if (wl.custom_domain)
      document.getElementById("wlDomain").value = wl.custom_domain;
    if (wl.favicon_url)
      document.getElementById("wlFavicon").value = wl.favicon_url;
    if (wl.custom_css)
      document.getElementById("wlCustomCss").value = wl.custom_css;
    if (wl.hide_branding)
      document.getElementById("wlHideBranding").checked = true;
  } catch {}

  document
    .getElementById("saveWhiteLabelBtn")
    ?.addEventListener("click", async () => {
      try {
        await fetch("/api/white-label", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            brand_name: document.getElementById("wlBrandName").value,
            logo_url: document.getElementById("wlLogoUrl").value,
            primary_color: document.getElementById("wlPrimaryColor").value,
            bg_color: document.getElementById("wlBgColor").value,
            custom_domain: document.getElementById("wlDomain").value,
            favicon_url: document.getElementById("wlFavicon").value,
            custom_css: document.getElementById("wlCustomCss").value,
            hide_branding: document.getElementById("wlHideBranding").checked
              ? 1
              : 0,
          }),
        });
        await resetBranding();
        showToast(t("settings.toast.branding_saved"), "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });

  document
    .getElementById("previewWhiteLabelBtn")
    ?.addEventListener("click", () => {
      const primary = document.getElementById("wlPrimaryColor").value;
      const bg = document.getElementById("wlBgColor").value;
      document.documentElement.style.setProperty("--accent", primary);
      document.documentElement.style.setProperty("--bg-primary", bg);
      showToast(t("settings.toast.preview_applied"), "info");
    });
}

async function loadUsers() {
  const el = document.getElementById("userManagement");
  if (!el) return;

  try {
    const [users, plans] = await Promise.all([
      api.getUsers(),
      fetch("/api/subscription/plans").then((r) => r.json()),
    ]);

    const currentUser = JSON.parse(localStorage.getItem("user") || "{}");

    el.innerHTML = `
      <div class="table-wrap">
      <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:520px">
        <thead>
          <tr style="border-bottom:1px solid var(--border);text-align:left">
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("settings.user.col_user")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("settings.user.col_auth")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("settings.user.col_role")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("settings.user.col_plan")}</th>
            <th style="padding:8px 12px;color:var(--text-muted);font-weight:500">${t("settings.user.col_actions")}</th>
          </tr>
        </thead>
        <tbody>
          ${users
            .map(
              (u) => `
            <tr style="border-bottom:1px solid var(--border)" data-user-id="${u.id}">
              <td style="padding:10px 12px">
                <div style="font-weight:500">${u.name || u.email}</div>
                <div style="font-size:11px;color:var(--text-muted)">${u.email}</div>
              </td>
              <td style="padding:10px 12px">
                <span style="background:var(--bg-primary);padding:2px 8px;border-radius:10px;font-size:11px">${u.auth_provider}</span>
              </td>
              <td style="padding:10px 12px">
                <span style="color:${isPlatformAdmin(u) ? "var(--accent)" : "var(--text-secondary)"}">${u.role}</span>
              </td>
              <td style="padding:10px 12px">
                <select class="input plan-select" data-user-id="${u.id}" style="padding:4px 8px;font-size:12px;width:auto">
                  ${plans.map((p) => `<option value="${p.id}" ${u.plan_id === p.id ? "selected" : ""}>${p.display_name}</option>`).join("")}
                </select>
              </td>
              <td style="padding:10px 12px;white-space:nowrap">
                ${u.auth_provider === "local" && u.id !== currentUser.id ? `<button class="btn btn-secondary btn-sm reset-user-pw-btn" data-user-id="${u.id}" data-user-email="${u.email}" style="margin-right:4px">${t("settings.user.reset_password")}</button>` : ""}
                ${u.id !== currentUser.id ? `<button class="btn btn-danger btn-sm delete-user-btn" data-user-id="${u.id}">${t("settings.user.remove")}</button>` : `<span style="color:var(--text-muted);font-size:11px">${t("settings.user.you")}</span>`}
              </td>
            </tr>
          `,
            )
            .join("")}
        </tbody>
      </table>
      </div>
      <p style="color:var(--text-muted);font-size:11px;margin-top:12px">${tn("settings.user.count", users.length)}</p>
    `;

    // Plan change handlers
    el.querySelectorAll(".plan-select").forEach((select) => {
      select.addEventListener("change", async () => {
        const userId = select.dataset.userId;
        const planId = select.value;
        try {
          await api.assignPlan(userId, planId);
          showToast(t("settings.toast.plan_updated"), "success");
        } catch (err) {
          showToast(err.message, "error");
          loadUsers(); // Revert
        }
      });
    });

    // Reset password handlers
    el.querySelectorAll(".reset-user-pw-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const email = btn.dataset.userEmail;
        const pw = prompt(t("settings.user.prompt_reset_password", { email }));
        if (pw === null) return;
        if (pw.length < 8) {
          showToast(t("settings.toast.new_password_min_8"), "error");
          return;
        }
        try {
          await api.resetUserPassword(btn.dataset.userId, pw);
          showToast(t("settings.toast.password_reset_for_user"), "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });

    // Delete user handlers
    el.querySelectorAll(".delete-user-btn").forEach((btn) => {
      let confirming = false;
      btn.addEventListener("click", async () => {
        if (confirming) {
          try {
            await api.deleteUser(btn.dataset.userId);
            showToast(t("settings.toast.user_removed"), "success");
            loadUsers();
          } catch (err) {
            showToast(err.message, "error");
          }
          return;
        }
        confirming = true;
        btn.textContent = t("settings.user.confirm");
        btn.style.background = "var(--danger)";
        btn.style.color = "white";
        setTimeout(() => {
          confirming = false;
          btn.textContent = t("settings.user.remove");
          btn.style.background = "";
          btn.style.color = "";
        }, 3000);
      });
    });
  } catch (err) {
    el.innerHTML = `<p style="color:var(--danger)">${esc(err.message)}</p>`;
  }
}

export function cleanup() {
  provObjectUrls.forEach((u) => URL.revokeObjectURL(u));
  provObjectUrls = [];
}

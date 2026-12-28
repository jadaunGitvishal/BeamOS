import { api } from "../api.js";
import { showToast } from "../components/toast.js";
import { esc, isPlatformAdmin } from "../utils.js";
import { t } from "../i18n.js";
import { openAddUserModal } from "../components/workspace-members-add-user-modal.js";
import { openManageWorkspacesModal } from "../components/admin-user-workspaces-modal.js";
import { openCreateOrgModal } from "../components/admin-create-org-modal.js";
import { openTypeToConfirmModal } from "../components/type-to-confirm-modal.js";
import { openAdminPhoneModal } from "../components/admin-user-phone-modal.js";
// Reuse the members view's server-error -> friendly-string mapper (handles the
// 409 duplicate-email / weak-password / invalid-email cases) so we don't fork a
// second mapper.
import { mapMutationError } from "./workspace-members.js";

const headers = () => ({
  Authorization: `Bearer ${localStorage.getItem("token")}`,
  "Content-Type": "application/json",
});
const API = (url, opts = {}) =>
  fetch("/api" + url, { headers: headers(), ...opts }).then((r) => r.json());

// #14: the platform user-management dropdown manages users.role (the
// PLATFORM-level role) only. Workspace roles are managed in the workspace
// members view; org roles (org_owner/org_admin) are managed in the
// organization members view (views/org-members.js), reached from the
// Organizations list below. Options are the current model; the legacy
// 'admin'/'superadmin' strings were normalized away. #13 adds
// 'platform_operator' (cross-org staff).
const PLATFORM_ROLE_OPTIONS = ["user", "platform_operator", "platform_admin"];

// Platform staff have cross-org access (no single workspace), so the Workspace
// column shows read-only "Platform (all)" for them. Note utils.isPlatformAdmin
// only covers admin/superadmin; operators are staff here too.
function isPlatformStaffRole(role) {
  return (
    role === "platform_admin" ||
    role === "superadmin" ||
    role === "platform_operator"
  );
}

// Short summary of a user's workspace membership for the Users-table cell.
// Platform staff have cross-org access (not per-workspace membership) -> "Platform
// (all)". Otherwise: Unassigned (0), the workspace name (1), or "N workspaces".
function workspaceSummary(u) {
  if (isPlatformStaffRole(u.role)) return t("admin.workspace.platform_all");
  const count = u.workspace_count || 0;
  if (count === 0) return t("admin.workspace.unassigned");
  if (count === 1) return esc(u.workspace_name || "");
  return t("admin.workspace.multi", { n: count });
}

// Workspace cell: a summary + a "Manage" button that opens the full membership
// modal (add/remove workspaces, set per-workspace role). Manage is offered for
// everyone, including staff (you can grant them explicit memberships too).
function workspaceCell(u) {
  return `<td style="padding:8px">
    <div style="display:flex;align-items:center;gap:8px">
      <span style="color:var(--text-muted);font-size:12px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${workspaceSummary(u)}</span>
      <button class="btn btn-secondary btn-sm" type="button" data-ws-manage="${esc(u.id)}">${t("admin.workspace.manage")}</button>
    </div>
  </td>`;
}

export async function render(container) {
  const user = JSON.parse(localStorage.getItem("user") || "{}");
  if (!isPlatformAdmin(user)) {
    container.innerHTML = `<div class="empty-state"><h3>${t("admin.access_denied")}</h3><p>${t("admin.access_denied_desc")}</p></div>`;
    return;
  }

  container.innerHTML = `
    <div class="page-header">
      <div><h1>${t("admin.title")}</h1><div class="subtitle">${t("admin.subtitle")}</div></div>
      <div style="display:flex;gap:8px">
        <button class="btn btn-secondary" id="adminCreateOrgBtn">${t("admin.create_org.button")}</button>
        <button class="btn btn-primary" id="adminAddUserBtn">${t("admin.add_user")}</button>
      </div>
    </div>

    <div class="settings-section">
      <h3>${t("admin.all_users")}</h3>
      <div id="allUsersTable"><p style="color:var(--text-muted)">${t("common.loading")}</p></div>
    </div>

    <div class="settings-section">
      <h3>${t("admin.orgs.title")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${t("admin.orgs.desc")}</p>
      <div id="orgsTable"><p style="color:var(--text-muted)">${t("common.loading")}</p></div>
    </div>

    <div class="settings-section">
      <h3>${t("admin.branding.title")}</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">${t("admin.branding.desc")}</p>
      <div id="brandingForm"><p style="color:var(--text-muted)">${t("common.loading")}</p></div>
    </div>

    <div class="settings-section">
         </div>

    <div class="settings-section">
      <h3>Entra ID Service Principals</h3>
      <p style="color:var(--text-muted);font-size:12px;margin-bottom:12px">
        Machine-to-machine API access (Ref 9). Register the Application (client) ID of an Entra ID Service Principal against a workspace + scope, matching the same read/write/full/billing:read/agency scopes an API token uses. See docs/entra-auth.md for how to create the Entra app registration this expects.
      </p>
      <div id="entraSpForm" style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:12px">
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px">Client ID (GUID)</label>
          <input type="text" id="entraSpClientId" class="input" placeholder="00001111-aaaa-2222-bbbb-3333cccc4444" style="width:280px">
        </div>
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px">Name</label>
          <input type="text" id="entraSpName" class="input" placeholder="Acme ERP integration" style="width:200px">
        </div>
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px">Workspace ID</label>
          <input type="text" id="entraSpWorkspaceId" class="input" placeholder="workspace UUID (see Organizations above)" style="width:280px">
        </div>
        <div>
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:4px">Scope</label>
          <select id="entraSpScope" class="input" style="background:var(--bg-input)">
            <option value="read">read</option>
            <option value="write">write</option>
            <option value="full">full</option>
            <option value="agency">agency</option>
            <option value="billing:read">billing:read</option>
          </select>
        </div>
        <button class="btn btn-primary btn-sm" id="entraSpCreateBtn">Register</button>
      </div>
      <div id="entraSpError" style="color:var(--danger);font-size:12px;margin-bottom:8px"></div>
      <div id="entraSpTable"><p style="color:var(--text-muted)">${t("common.loading")}</p></div>
    </div>

    <div class="settings-section">
      <h3>${t("admin.system")}</h3>
      <div id="systemInfo"><p style="color:var(--text-muted)">${t("common.loading")}</p></div>
    </div>

    <div class="settings-section">
      <h3>Status endpoint</h3>
      <div id="statusDebugForm"><p style="color:var(--text-muted)">${t("common.loading")}</p></div>
    </div>
  `;

  // Add User (#10): platform admin provisions a user into ANY workspace. The
  // page is platform_admin-gated; the modal opens in picker mode (no fixed
  // workspace) so the admin chooses the target org/workspace. The endpoint
  // additionally enforces canAdminWorkspace (platform_admin passes everywhere).
  document.getElementById("adminAddUserBtn")?.addEventListener("click", () => {
    openAddUserModal(null, {
      onSuccess: (result) => {
        showToast(
          t("members.success.user_created", { email: result.email }),
          "success",
        );
        loadUsers();
      },
      mapError: mapMutationError,
    });
  });

  // Create Organization (#35): platform admin provisions a new customer org +
  // its first workspace (owned by the admin). The modal reloads on success so
  // the new org shows up in the switcher.
  document
    .getElementById("adminCreateOrgBtn")
    ?.addEventListener("click", () => {
      openCreateOrgModal({
        onSuccess: (result) =>
          showToast(
            t("admin.create_org.success", { name: result.name }),
            "success",
          ),
      });
    });

  document.getElementById("entraSpCreateBtn")?.addEventListener("click", async () => {
    const errEl = document.getElementById("entraSpError");
    errEl.textContent = "";
    const client_id = document.getElementById("entraSpClientId").value.trim();
    const name = document.getElementById("entraSpName").value.trim();
    const workspace_id = document.getElementById("entraSpWorkspaceId").value.trim();
    const scope = document.getElementById("entraSpScope").value;
    try {
      await api.adminCreateEntraSP({ client_id, name, workspace_id, scope });
      document.getElementById("entraSpClientId").value = "";
      document.getElementById("entraSpName").value = "";
      document.getElementById("entraSpWorkspaceId").value = "";
      showToast(`Service Principal "${name}" registered`, "success");
      loadEntraSPs();
    } catch (err) {
      errEl.textContent = err.message || "Failed to register Service Principal";
    }
  });

  loadUsers();
  loadOrgs();
  loadBranding();
  loadSystem();
  loadStatusDebug();
  loadEntraSPs();
}

// Ref 9: list + revoke registered Entra ID Service Principals. Same list/revoke
// shape as the self-service API-token settings page (frontend/js/views/settings.js),
// but platform-admin-only and cross-workspace (shows every registration, not just
// the caller's own workspace).
async function loadEntraSPs() {
  const el = document.getElementById("entraSpTable");
  if (!el) return;
  let rows;
  try {
    rows = await api.adminListEntraSPs();
  } catch (err) {
    el.innerHTML = `<p style="color:var(--danger)">${esc(err.message || "Failed to load Service Principals")}</p>`;
    return;
  }
  if (!rows.length) {
    el.innerHTML = `<p style="color:var(--text-muted)">No Service Principals registered yet.</p>`;
    return;
  }
  el.innerHTML = `
    <table class="data-table">
      <thead><tr>
        <th>Name</th><th>Client ID</th><th>Workspace</th><th>Scope</th>
        <th>Registered by</th><th>Last used</th><th></th>
      </tr></thead>
      <tbody>
        ${rows.map((r) => `
          <tr>
            <td>${esc(r.name)}</td>
            <td style="font-family:monospace;font-size:12px">${esc(r.client_id)}</td>
            <td>${esc(r.workspace_name || r.workspace_id)}</td>
            <td>${esc(r.scope)}</td>
            <td>${esc(r.created_by_email || "—")}</td>
            <td>${r.last_used_at ? new Date(r.last_used_at * 1000).toLocaleString() : "Never"}</td>
            <td>${r.revoked_at
              ? `<span style="color:var(--text-muted)">Revoked</span>`
              : `<button class="btn btn-danger btn-sm" data-revoke-entra-sp="${esc(r.id)}" data-name="${esc(r.name)}">Revoke</button>`}</td>
          </tr>`).join("")}
      </tbody>
    </table>`;

  el.querySelectorAll("[data-revoke-entra-sp]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const id = btn.dataset.revokeEntraSp, name = btn.dataset.name;
      if (!confirm(`Revoke "${name}"? It will immediately lose API access.`)) return;
      await api.adminRevokeEntraSP(id);
      showToast(`"${name}" revoked`, "success");
      loadEntraSPs();
    }),
  );
}

// #36: list organizations with owner + resource counts; platform admin can
// cascade-delete an org or an individual workspace (type-the-name confirm).
async function loadOrgs() {
  const el = document.getElementById("orgsTable");
  if (!el) return;
  let orgs;
  try {
    orgs = await api.adminListOrgs();
  } catch (err) {
    el.innerHTML = `<p style="color:var(--danger)">${esc(err.message || "Failed to load organizations")}</p>`;
    return;
  }
  if (!orgs.length) {
    el.innerHTML = `<p style="color:var(--text-muted)">${t("admin.orgs.empty")}</p>`;
    return;
  }
  el.innerHTML = orgs
    .map((o) => {
      const wsRows = (o.workspaces || [])
        .map(
          (w) => `
      <div style="display:flex;align-items:center;justify-content:space-between;padding:6px 10px;border-top:1px solid var(--border)">
        <div style="font-size:13px">${esc(w.name)}
          <span style="color:var(--text-muted);font-size:11px">· ${w.device_count} ${t("admin.orgs.devices")} · ${w.member_count} ${t("admin.orgs.members")}</span>
        </div>
        <button class="btn btn-danger btn-sm" data-del-ws="${esc(w.id)}" data-ws-name="${esc(w.name)}">${t("admin.orgs.delete_ws")}</button>
      </div>`,
        )
        .join("");
      return `
      <div style="border:1px solid var(--border);border-radius:var(--radius);margin-bottom:10px">
        <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 12px;background:var(--bg-secondary)">
          <div>
            <div style="font-weight:600">${esc(o.name)}</div>
            <div style="color:var(--text-muted);font-size:11px">
              ${t("admin.orgs.owner")}: ${esc(o.owner_email || "—")} ·
              ${o.workspace_count} ${t("admin.orgs.workspaces")} · ${o.device_count} ${t("admin.orgs.devices")} · ${o.member_count} ${t("admin.orgs.members")}
            </div>
          </div>
          <div style="display:flex;gap:8px">
            <button class="btn btn-secondary btn-sm" data-manage-org="${esc(o.id)}" data-org-name="${esc(o.name)}">${t("admin.orgs.manage_members")}</button>
            <button class="btn btn-danger btn-sm" data-del-org="${esc(o.id)}" data-org-name="${esc(o.name)}">${t("admin.orgs.delete_org")}</button>
          </div>
        </div>
        ${wsRows}
      </div>`;
    })
    .join("");

  el.querySelectorAll("[data-manage-org]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const id = btn.dataset.manageOrg,
        name = btn.dataset.orgName;
      location.hash = `#/organizations/${id}/members?name=${encodeURIComponent(name)}`;
    }),
  );
  el.querySelectorAll("[data-del-org]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const id = btn.dataset.delOrg,
        name = btn.dataset.orgName;
      openTypeToConfirmModal({
        title: t("admin.orgs.delete_org_title"),
        body: t("admin.orgs.delete_org_body", { name: esc(name) }),
        expected: name,
        confirmLabel: t("admin.orgs.delete_org"),
        onConfirm: async () => {
          await api.adminDeleteOrg(id);
          showToast(t("admin.orgs.org_deleted", { name }), "success");
          loadOrgs();
          loadUsers();
        },
      });
    }),
  );
  el.querySelectorAll("[data-del-ws]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const id = btn.dataset.delWs,
        name = btn.dataset.wsName;
      openTypeToConfirmModal({
        title: t("admin.orgs.delete_ws_title"),
        body: t("admin.orgs.delete_ws_body", { name: esc(name) }),
        expected: name,
        confirmLabel: t("admin.orgs.delete_ws"),
        onConfirm: async () => {
          await api.adminDeleteWorkspace(id);
          showToast(t("admin.orgs.ws_deleted", { name }), "success");
          loadOrgs();
        },
      });
    }),
  );
}

// #15: instance-level default branding form (platform default; every workspace
// without its own white-label inherits this, as does the login page).
async function loadBranding() {
  const el = document.getElementById("brandingForm");
  if (!el) return;
  let b = {};
  try {
    b = await api.adminGetBranding();
  } catch (e) {
    el.innerHTML = `<p style="color:var(--danger)">${esc(e.message || "Failed to load")}</p>`;
    return;
  }
  const v = (x) => esc(x == null ? "" : x);
  el.innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;max-width:640px">
      <div class="form-group" style="grid-column:1/-1"><label>${t("admin.branding.brand_name")}</label><input type="text" id="brBrandName" class="input" placeholder="BeamOS" value="${v(b.brand_name)}"></div>
      <div class="form-group"><label>${t("admin.branding.primary_color")}</label><input type="text" id="brPrimary" class="input" placeholder="#3B82F6" value="${v(b.primary_color)}"></div>
      <div class="form-group"><label>${t("admin.branding.bg_color")}</label><input type="text" id="brBg" class="input" placeholder="#111827" value="${v(b.bg_color)}"></div>
      <div class="form-group" style="grid-column:1/-1"><label>${t("admin.branding.logo_url")}</label><input type="text" id="brLogo" class="input" placeholder="https://…/logo.png" value="${v(b.logo_url)}"></div>
      <div class="form-group" style="grid-column:1/-1"><label>${t("admin.branding.favicon_url")}</label><input type="text" id="brFavicon" class="input" placeholder="https://…/favicon.ico" value="${v(b.favicon_url)}"></div>
      <div class="form-group" style="grid-column:1/-1"><label>${t("admin.branding.custom_css")}</label><textarea id="brCss" class="input" rows="3" placeholder="/* optional */">${v(b.custom_css)}</textarea></div>
      <label style="grid-column:1/-1;display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer">
        <input type="checkbox" id="brHide" ${b.hide_branding ? "checked" : ""}> ${t("admin.branding.hide_branding")}
      </label>
    </div>
    <button class="btn btn-primary btn-sm" id="brSave" style="margin-top:12px">${t("admin.branding.save")}</button>
  `;
  document.getElementById("brSave").onclick = async () => {
    try {
      await api.adminSetBranding({
        brand_name:
          document.getElementById("brBrandName").value.trim() || "BeamOS",
        primary_color:
          document.getElementById("brPrimary").value.trim() || null,
        bg_color: document.getElementById("brBg").value.trim() || null,
        logo_url: document.getElementById("brLogo").value.trim() || null,
        favicon_url: document.getElementById("brFavicon").value.trim() || null,
        custom_css: document.getElementById("brCss").value.trim() || null,
        hide_branding: document.getElementById("brHide").checked,
      });
      showToast(t("admin.branding.saved"), "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  };
}

async function loadUsers() {
  const el = document.getElementById("allUsersTable");
  try {
    const [users, plans] = await Promise.all([
      API("/auth/users"),
      fetch("/api/subscription/plans").then((r) => r.json()),
    ]);
    const currentUser = JSON.parse(localStorage.getItem("user") || "{}");

    el.innerHTML = `
      <div class="table-wrap">
      <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:720px">
        <thead><tr style="border-bottom:1px solid var(--border)">
          <th style="padding:8px;text-align:left;color:var(--text-muted)">${t("admin.col.user")}</th>
          <th style="padding:8px;text-align:left;color:var(--text-muted)">${t("admin.col.auth")}</th>
          <th style="padding:8px;text-align:left;color:var(--text-muted)">${t("admin.col.last_login")}</th>
          <th style="padding:8px;text-align:left;color:var(--text-muted)">${t("admin.col.role")}</th>
          <th style="padding:8px;text-align:left;color:var(--text-muted)">${t("admin.col.workspace")}</th>
          <th style="padding:8px;text-align:left;color:var(--text-muted)">${t("admin.col.actions")}</th>
        </tr></thead>
        <tbody>
          ${users
            .map(
              (u) => `
            <tr style="border-bottom:1px solid var(--border)">
              <td style="padding:8px"><div style="font-weight:500">${u.name || u.email}</div><div style="font-size:11px;color:var(--text-muted)">${u.email}</div>${u.phone ? `<div style="font-size:11px;color:var(--text-muted);white-space:nowrap">${esc(u.phone)}${u.phone_verified ? ` <span title="${esc(t("otp.admin_verified"))}" aria-label="${esc(t("otp.admin_verified"))}" style="color:var(--success, #22c55e)">&#10003;</span>` : ""}</div>` : ""}</td>
              <td style="padding:8px"><span style="background:var(--bg-primary);padding:2px 8px;border-radius:10px;font-size:11px">${u.auth_provider}</span>${u.totp_enabled ? ` <span data-twofa-badge="${esc(u.id)}" title="${esc(t("twofa.admin_badge_title"))}" style="background:var(--bg-primary);padding:2px 8px;border-radius:10px;font-size:11px;color:var(--success, #22c55e)">${t("twofa.admin_badge")}</span>` : ""}${u.google_connected ? ` <span data-google-badge="${esc(u.id)}" title="${esc(t("google.admin_badge_title"))}" style="background:var(--bg-primary);padding:2px 8px;border-radius:10px;font-size:11px">Google</span>` : ""}</td>
              <td style="padding:8px;font-size:11px;color:var(--text-muted)">${u.last_login ? new Date(u.last_login * 1000).toLocaleString() : t("common.never")}</td>
              <td style="padding:8px">
                <select class="input" style="max-width:120px;width:100%;background:var(--bg-input);font-size:12px;padding:4px" data-role-user="${u.id}">
                  ${PLATFORM_ROLE_OPTIONS.map((r) => `<option value="${r}" ${u.role === r ? "selected" : ""}>${t("admin.role." + r)}</option>`).join("")}
                </select>
              </td>
              
              ${workspaceCell(u)}
              <td style="padding:8px;white-space:nowrap">
                ${isPlatformAdmin(currentUser) && u.id !== currentUser.id ? `<button class="btn btn-secondary btn-sm" data-phone-user="${esc(u.id)}" style="margin-right:4px">${t("phone.admin_edit")}</button>` : ""}
                ${isPlatformAdmin(currentUser) && u.id !== currentUser.id && u.totp_enabled ? `<button class="btn btn-secondary btn-sm" data-reset-twofa-user="${esc(u.id)}" style="margin-right:4px">${t("twofa.admin_reset")}</button>` : ""}
                ${isPlatformAdmin(currentUser) && u.id !== currentUser.id && u.google_connected && u.auth_provider !== "google" ? `<button class="btn btn-secondary btn-sm" data-disconnect-google-user="${esc(u.id)}" style="margin-right:4px">${t("google.disconnect")}</button>` : ""}
                ${u.auth_provider === "local" && u.id !== currentUser.id ? `<button class="btn btn-secondary btn-sm" data-reset-pw-user="${u.id}" data-user-email="${u.email}" style="margin-right:4px">${t("admin.reset_password")}</button>` : ""}
                ${!isPlatformAdmin(u) ? `<button class="btn btn-danger btn-sm" data-delete-user="${u.id}">${t("admin.remove")}</button>` : `<span style="color:var(--text-muted);font-size:11px">${t("admin.owner")}</span>`}
              </td>
            </tr>
          `,
            )
            .join("")}
        </tbody>
      </table>
      </div>
      <p style="color:var(--text-muted);font-size:11px;margin-top:8px">${t("admin.total_users", { n: users.length })}</p>
    `;

    el.querySelectorAll("[data-role-user]").forEach((select) => {
      select.onchange = async () => {
        try {
          await API(`/auth/users/${select.dataset.roleUser}/role`, {
            method: "PUT",
            body: JSON.stringify({ role: select.value }),
          });
          showToast(t("admin.toast.role_updated"), "success");
          loadUsers();
        } catch (err) {
          showToast(err.message, "error");
          loadUsers();
        }
      };
    });

    el.querySelectorAll("[data-plan-user]").forEach((select) => {
      select.onchange = async () => {
        try {
          await API("/subscription/assign", {
            method: "POST",
            body: JSON.stringify({
              user_id: select.dataset.planUser,
              plan_id: select.value,
            }),
          });
          showToast(t("admin.toast.plan_updated"), "success");
          loadUsers();
        } catch (err) {
          showToast(err.message, "error");
          loadUsers();
        }
      };
    });

    // Manage workspaces: open the per-user membership modal (add/remove
    // workspaces, set per-workspace role). Refresh the table on close only if
    // something changed (the modal calls onClose then).
    el.querySelectorAll("[data-ws-manage]").forEach((btn) => {
      btn.onclick = () => {
        const u = users.find((x) => x.id === btn.dataset.wsManage);
        if (!u) return;
        openManageWorkspacesModal(u, { onClose: () => loadUsers() });
      };
    });

    // Platform admin: set / correct / clear another user's mobile number.
    el.querySelectorAll("[data-phone-user]").forEach((btn) => {
      btn.onclick = () => {
        const u = users.find((x) => x.id === btn.dataset.phoneUser);
        if (!u) return;
        openAdminPhoneModal(u, {
          onSaved: () => {
            showToast(t("phone.admin_saved"), "success");
            loadUsers();
          },
        });
      };
    });

    // Platform admin: turn off another user's two-factor authentication (lost phone
    // and recovery codes). The server also ends that user's sessions.
    el.querySelectorAll("[data-reset-twofa-user]").forEach((btn) => {
      btn.onclick = async () => {
        const u = users.find((x) => x.id === btn.dataset.resetTwofaUser);
        if (!u) return;
        if (!confirm(t("twofa.admin_reset_confirm", { email: u.email }))) return;
        btn.disabled = true;
        try {
          const r = await api.resetUserTwoFactor(u.id);
          showToast(
            t(r.changed ? "twofa.admin_reset_done" : "twofa.admin_reset_already_off", { email: u.email }),
            "success",
          );
          loadUsers();
        } catch (err) {
          showToast(err.message, "error");
          btn.disabled = false;
        }
      };
    });

    // Platform admin: disconnect another user's Google account. A password reset leaves
    // Google sign-in working. The server also ends that user's sessions.
    el.querySelectorAll("[data-disconnect-google-user]").forEach((btn) => {
      btn.onclick = async () => {
        const u = users.find((x) => x.id === btn.dataset.disconnectGoogleUser);
        if (!u) return;
        if (!confirm(t("google.admin_confirm", { email: u.email }))) return;
        btn.disabled = true;
        try {
          await api.disconnectUserGoogle(u.id);
          showToast(t("google.admin_done", { email: u.email }), "success");
          loadUsers();
        } catch (err) {
          showToast(err.message, "error");
          btn.disabled = false;
        }
      };
    });

    // Reset password handlers
    el.querySelectorAll("[data-reset-pw-user]").forEach((btn) => {
      btn.onclick = async () => {
        const email = btn.dataset.userEmail;
        const pw = prompt(t("admin.prompt_reset_password", { email }));
        if (pw === null) return;
        if (pw.length < 8) {
          showToast(t("admin.toast.password_min_8"), "error");
          return;
        }
        try {
          await api.resetUserPassword(btn.dataset.resetPwUser, pw);
          showToast(t("admin.toast.password_reset"), "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    });

    el.querySelectorAll("[data-delete-user]").forEach((btn) => {
      let confirming = false;
      btn.onclick = async () => {
        if (confirming) {
          try {
            await api.deleteUser(btn.dataset.deleteUser);
            showToast(t("admin.toast.user_removed"), "success");
            loadUsers();
          } catch (err) {
            showToast(err.message, "error");
          }
          return;
        }
        confirming = true;
        btn.textContent = t("admin.confirm");
        btn.style.background = "var(--danger)";
        btn.style.color = "white";
        setTimeout(() => {
          confirming = false;
          btn.textContent = t("admin.remove");
          btn.style.background = "";
          btn.style.color = "";
        }, 3000);
      };
    });
  } catch (err) {
    el.innerHTML = `<p style="color:var(--danger)">${esc(err.message)}</p>`;
  }
}

// #146: toggle /api/status debug-metrics exposure. Mirrors loadBranding's
// load-then-save pattern; takes effect on the next status poll (no restart).
async function loadStatusDebug() {
  const el = document.getElementById("statusDebugForm");
  if (!el) return;
  let enabled = false;
  try {
    enabled = (await api.adminGetStatusDebug()).enabled;
  } catch (e) {
    el.innerHTML = `<p style="color:var(--danger)">${esc(e.message || "Failed to load")}</p>`;
    return;
  }
  el.innerHTML = `
    <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer">
      <input type="checkbox" id="statusDebugChk" ${enabled ? "checked" : ""}> Expose /api/status debug metrics
    </label>
    <p style="color:var(--text-muted);font-size:12px;margin:4px 0 0 24px">Adds internal limiter/prune/OTA counters to the public status endpoint. Off by default.</p>
  `;
  document.getElementById("statusDebugChk").onchange = async (e) => {
    const chk = e.target;
    chk.disabled = true;
    try {
      await api.adminSetStatusDebug(chk.checked);
      showToast(
        "Status debug " + (chk.checked ? "enabled" : "disabled"),
        "success",
      );
    } catch (err) {
      showToast(err.message, "error");
      chk.checked = !chk.checked;
    } finally {
      chk.disabled = false;
    }
  };
}

async function loadSystem() {
  const el = document.getElementById("systemInfo");
  try {
    const version = await fetch("/api/version").then((r) => r.json());
    el.innerHTML = `
      <div class="info-grid">
        <div class="info-card"><div class="info-card-label">${t("admin.version")}</div><div class="info-card-value small">${version.version}</div></div>
        <div class="info-card"><div class="info-card-label">${t("admin.frontend_hash")}</div><div class="info-card-value small">${version.hash}</div></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:16px">
        <button id="downloadBackupBtn" class="btn btn-secondary btn-sm">${t("admin.download_db_backup")}</button>
        <a href="/api/status" target="_blank" class="btn btn-secondary btn-sm" style="text-decoration:none">${t("admin.server_status")}</a>
      </div>
    `;
    document.getElementById("downloadBackupBtn").onclick = async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await fetch("/api/status/backup", { headers: headers() });
        if (!res.ok) {
          const error = await res.json().catch(() => ({}));
          showToast(error.error || "Backup failed", "error");
          return;
        }
        const blob = await res.blob();
        const downloadUrl = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = downloadUrl;
        a.download = `beamos-backup-${new Date().toISOString().split("T")[0]}.sql`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(downloadUrl);
      } finally {
        btn.disabled = false;
      }
    };
  } catch (err) {
    el.innerHTML = `<p style="color:var(--danger)">${esc(err.message)}</p>`;
  }
}

export function cleanup() {}

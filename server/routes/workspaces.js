const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const path = require("path");
const config = require("../config");
const { db } = require("../db/database");
const { canAdminWorkspace, canAccessWorkspace, canWriteWorkspace, canManageOrgRegions, canLogFieldVisit, canReadFieldVisits, hasWorkspacePermission, workspacePermissionsOf } = require("../lib/permissions");
const { fieldVisitUpload, extensionOf } = require("../middleware/fieldVisitUpload");
const { sanitizeString } = require("../middleware/sanitize");
const { sanitizeCoords } = require("../lib/geo");
const { isDuplicateKeyError } = require("../lib/outage-format");
const piiFields = require("../lib/pii-fields");
const { pick, where, open, openRow, isUnavailable, emailForAudit } = require("../lib/pii-read");
const { piiCrypto } = require("../lib/pii-crypto");
const photoFiles = require("../lib/photo-files");
const {
  validateWorkspaceName, workspaceNameKey, lockOrgForWorkspaceNames, workspaceNameTaken, DUP_WORKSPACE_NAME,
} = require("../lib/workspace-name");
const { reverseGeocode } = require("../lib/reverse-geocode");
const {
  ticketSlaTargets,
  summariseTicketSla,
} = require("../lib/ticket-sla");
const {
  TICKET_OWNER_CATEGORIES,
  TICKET_STATUSES,
  TICKET_PRIORITIES,
  TICKET_CATEGORIES,
  ticketSelect,
  ticketRow,
} = require("../lib/ticket-query");
const { campaignStatus, todayStr } = require("../lib/campaign-status");
const { computeCampaignDelivery } = require("../lib/campaign-delivery");
const { logActivity, auditOrWarn, auditInTx, getClientIp, auditRead } = require("../services/activity");
// Ref 7: custom roles + granular permissions
const { BUILTIN_ROLES, CATALOGUE, BUILTIN_PERMISSIONS, isSubset } = require("../lib/workspace-permissions");
const { resolveRow, PREFIX, ESCALATION_ERROR } = require("../lib/custom-roles");
const { loadRoleToGrant, compareRole } = require("../lib/member-roles");
const { clearAdminLostIfAdmin } = require("../lib/workspace-admin-flag"); // Ref 7: needs_admin flag
const { sendEmail } = require("../services/email");
const { asyncHandler } = require("../lib/async-handler");
const { toCsvRow } = require("../lib/csv");
const { renderXlsx, renderPdf } = require("../lib/report-export");
const { runDataPlatformExport, getExportStatus } = require("../services/data-platform-export");

function formatTimestamp(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return "";
  return new Date(epochSeconds * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

// Workspace management routes. Operates on a target workspace specified by
// URL param, NOT the caller's currently active workspace - so this router
// does NOT use resolveTenancy. Permission is gated via canAdminWorkspace() /
// canAccessWorkspace() which evaluate against the target workspace, not
// req.workspaceRole.

// Workspace name length + per-org uniqueness: lib/workspace-name.js (WORKSPACE_NAME_MAX = 80).
const SLUG_MAX = 60;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Operational policy - env-configurable with conservative defaults. Restart
// required to take effect. The guarded parseInt rejects garbage strings
// (e.g. INVITE_RATE_LIMIT_PER_HOUR=fifty) so an operator typo surfaces as
// "default fired" rather than silently sticking. Future cleanup: DB-backed
// platform_settings + admin UI for runtime tuning; env vars become fallback
// defaults when that lands. See handoff doc.
const INVITE_RATE_LIMIT_PER_HOUR = (() => {
  const parsed = parseInt(process.env.INVITE_RATE_LIMIT_PER_HOUR, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 50;
})();
const INVITE_EXPIRY_DAYS = (() => {
  const parsed = parseInt(process.env.INVITE_EXPIRY_DAYS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 7;
})();

// Rename a workspace. MVP scope: name + slug only. Permission: platform_admin,
// org_owner/admin of the parent org, or workspace_admin of the target ws.
router.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    const ws = await db
      .prepare("SELECT * FROM workspaces WHERE id = ?")
      .get(req.params.id);
    if (!ws) return res.status(404).json({ error: "Workspace not found" });
    if (!(await canAdminWorkspace(db, req.user, ws, "workspace.settings"))) {
      return res.status(403).json({ error: "Admin access required" });
    }

    // Stamp the target workspace_id so activityLogger captures the right
    // tenant attribution. This route doesn't use resolveTenancy (operates on
    // a URL-param target, not the caller's active workspace), so req.workspaceId
    // would otherwise be undefined and the audit row would have NULL workspace.
    req.workspaceId = ws.id;

    const updates = [];
    const values = [];

    // Set when the name really changes (not just its case/spacing of itself): only
    // then is it checked against the org's other workspaces (lib/workspace-name.js).
    let checkName = null;
    if (req.body.name !== undefined) {
      const { name, error } = validateWorkspaceName(req.body.name);
      if (error) return res.status(400).json({ error });
      updates.push("name = ?");
      values.push(name);
      if (workspaceNameKey(name) !== workspaceNameKey(ws.name)) checkName = name;
    }

    if (req.body.slug !== undefined) {
      // Empty string -> NULL (workspace has no slug). Otherwise normalize +
      // validate against the URL-safe segment pattern.
      const raw = String(req.body.slug || "")
        .trim()
        .toLowerCase();
      if (raw === "") {
        updates.push("slug = NULL");
      } else {
        if (raw.length > SLUG_MAX)
          return res
            .status(400)
            .json({ error: `Slug must be ${SLUG_MAX} characters or fewer` });
        if (!SLUG_RE.test(raw)) {
          return res.status(400).json({
            error:
              "Slug must be lowercase letters, digits, and hyphens (no leading/trailing/double hyphens)",
          });
        }
        updates.push("slug = ?");
        values.push(raw);
      }
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: "No fields to update" });
    }

    updates.push("updated_at = UNIX_TIMESTAMP()");
    values.push(req.params.id);

    // One transaction: the org row is locked before the name check, so a concurrent
    // create/rename in the same org can't take the same name in between.
    let nameTaken = false;
    try {
      nameTaken = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
        if (checkName) {
          await lockOrgForWorkspaceNames(tx, ws.organization_id);
          if (await workspaceNameTaken(tx, ws.organization_id, checkName, ws.id)) return true;
        }
        await tx
          .prepare(`UPDATE workspaces SET ${updates.join(", ")} WHERE id = ?`)
          .run(...values);
        return false;
      })());
    } catch (e) {
      // MySQL's duplicate-key error code (ER_DUP_ENTRY), replacing SQLite's SQLITE_CONSTRAINT_UNIQUE.
      if (e.code === "ER_DUP_ENTRY" || /Duplicate entry/i.test(e.message)) {
        return res
          .status(409)
          .json({ error: "Slug already used in this organization" });
      }
      throw e;
    }
    if (nameTaken) return res.status(409).json({ error: DUP_WORKSPACE_NAME });

    const updated = await db
      .prepare(
        "SELECT id, name, slug, organization_id FROM workspaces WHERE id = ?",
      )
      .get(req.params.id);
    res.json(updated);
  }),
);

// ==================== Members / invites ====================

// Load workspace by req.params.id and verify caller has the required level
// of access. Returns the workspace row on success. On failure, sends the
// appropriate response and returns null - caller bails on null. Also stamps
// req.workspaceId so the activityLogger middleware captures the right
// tenant attribution (mirrors the rename pattern).
//
// Ref 7: requireAdmin may be a permission key - a custom role holding it is admitted
// alongside the admin tier; `true` stays admin tier only.
async function loadWorkspace(req, res, requireAdmin) {
  const ws = await db
    .prepare("SELECT * FROM workspaces WHERE id = ?")
    .get(req.params.id);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return null;
  }
  const allowed = requireAdmin
    ? await canAdminWorkspace(db, req.user, ws, typeof requireAdmin === "string" ? requireAdmin : null)
    : await canAccessWorkspace(db, req.user, ws);
  if (!allowed) {
    res.status(403).json({
      error: requireAdmin
        ? "Admin access required"
        : "Workspace access required",
    });
    return null;
  }
  req.workspaceId = ws.id;
  return ws;
}

// Members listing: direct workspace_members + the org_owner/admin users who
// reach this workspace via org-level access.
//
// Response shape contract: entries with via_org=true are READ-ONLY from the
// workspace context. They cannot have their role changed or be removed via
// these endpoints because they aren't managed via workspace_members - their
// access lives in organization_members. UI must render them with reduced
// affordances (no role select, no remove button). The role field on a
// via_org entry reflects their ORG role (org_owner / org_admin), not a
// workspace role - it's display-only.
async function listMembers(workspaceId, organizationId) {
  const direct = open(await db
    .prepare(
      `
    SELECT u.id AS user_id, ${pick("users", "u", ["email", "name"])}, u.role AS platform_role, wm.role, wm.custom_role_id, cr.name AS custom_role_name, wm.joined_at, om.role AS org_role
    FROM workspace_members wm
    LEFT JOIN custom_roles cr ON cr.id = wm.custom_role_id
    JOIN users u ON u.id = wm.user_id
    LEFT JOIN organization_members om ON om.organization_id = ? AND om.user_id = u.id
    WHERE wm.workspace_id = ?
    ORDER BY wm.joined_at ASC
  `,
    )
    .all(organizationId, workspaceId));
  const directIds = new Set(direct.map((r) => r.user_id));

  const viaOrg = open(await db
    .prepare(
      `
    SELECT u.id AS user_id, ${pick("users", "u", ["email", "name"])}, u.role AS platform_role, om.role, om.joined_at
    FROM organization_members om
    JOIN users u ON u.id = om.user_id
    WHERE om.organization_id = ? AND om.role IN ('org_owner', 'org_admin')
  `,
    )
    .all(organizationId));

  const out = direct.map((r) => ({ ...r, via_org: false }));
  for (const r of viaOrg) {
    if (directIds.has(r.user_id)) continue;
    out.push({ ...r, via_org: true });
  }
  return out;
}

function buildInviteEmail({
  workspaceName,
  organizationName,
  inviterName,
  role,
  acceptUrl,
}) {
  const subject = `You've been invited to ${workspaceName} on BeamOS`;
  const roleLabel = role.replace(/^workspace_/, "");
  const text = [
    `${inviterName || "A BeamOS user"} invited you to join ${workspaceName}` +
      (organizationName ? ` (${organizationName})` : "") +
      ` as ${roleLabel}.`,
    "",
    `To accept, sign in to BeamOS and open:`,
    acceptUrl,
    "",
    `This invite expires in ${INVITE_EXPIRY_DAYS} days.`,
  ].join("\n");
  return { subject, text };
}

const denyView = (res) => res.status(403).json({ error: "Your role does not allow this" });

// GET /:id/roles - the roles a workspace can use, for the people who assign them. Each
// carries `assignable`: whether the CALLER may give it here (no more permissions than
// their own). `value` is what the member / invite routes take as `role`.
router.get(
  "/:id/roles",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "members.manage");
    if (!ws) return;
    const mine = await workspacePermissionsOf(db, req.user, ws);
    const custom = await db
      .prepare(
        `SELECT r.id, r.name, r.description, p.permission FROM custom_roles r
         LEFT JOIN custom_role_permissions p ON p.role_id = r.id
         WHERE r.organization_id = ? ORDER BY r.name, r.id`,
      )
      .all(ws.organization_id);
    const byId = new Map();
    for (const r of custom) {
      if (!byId.has(r.id)) byId.set(r.id, { value: PREFIX + r.id, name: r.name, description: r.description, builtin: false, permissions: [] });
      if (r.permission) byId.get(r.id).permissions.push(r.permission);
    }
    const builtin = BUILTIN_ROLES.map((r) => ({
      value: r, name: r, description: null, builtin: true,
      permissions: CATALOGUE.filter((p) => BUILTIN_PERMISSIONS[r].has(p.key)).map((p) => p.key),
    }));
    res.json([...builtin, ...byId.values()].map((r) => ({ ...r, assignable: isSubset(r.permissions, mine) })));
  }),
);

// GET /:id/members - any member (or org-level/platform admin) of the workspace
router.get(
  "/:id/members",
  auditRead,
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, false);
    if (!ws) return;
    if (!(await hasWorkspacePermission(db, req.user, ws, "members.view"))) return denyView(res);
    const members = await listMembers(ws.id, ws.organization_id);
    // Mobile numbers are shown only to callers who can manage this workspace's members.
    if (await hasWorkspacePermission(db, req.user, ws, "members.manage")) {
      const ids = members.map((m) => m.user_id);
      const phones = ids.length
        ? open(await db.prepare(`SELECT id, ${pick("users", "", ["phone"])} FROM users WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids))
        : [];
      const byId = new Map(phones.map((p) => [p.id, p.phone || null]));
      for (const m of members) m.phone = byId.get(m.user_id) ?? null;
    }
    res.json(members);
  }),
);

// GET /:id/members/export?format=csv|xlsx|pdf|json - same membership data (direct
// + via_org) and same access tier as GET /:id/members, rendered as a
// downloadable file via the shared report-export lib.
router.get(
  "/:id/members/export",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, false);
    if (!ws) return;
    for (const p of ["members.view", "data.export"]) {
      if (!(await hasWorkspacePermission(db, req.user, ws, p))) return denyView(res);
    }
    const members = await listMembers(ws.id, ws.organization_id);

    const format = ["csv", "xlsx", "pdf", "json"].includes(req.query.format)
      ? req.query.format
      : "csv";

    const headers = ["Name", "Email", "Role", "Membership", "Joined (UTC)", "User ID"];
    const dataRows = members.map((m) => [
      m.name || "",
      m.email,
      m.custom_role_name || m.role,
      m.via_org ? "Via Org" : "Direct",
      formatTimestamp(m.joined_at),
      m.user_id,
    ]);

    const date = new Date().toISOString().slice(0, 10);
    const filenameBase = `workspace-members-${ws.id}-${date}`;

    if (format === "json") {
      res.json({ columns: headers, rows: dataRows });
      return;
    }

    if (format === "xlsx") {
      const buffer = await renderXlsx("Workspace Members", headers, dataRows);
      res.set(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.set("Content-Disposition", `attachment; filename="${filenameBase}.xlsx"`);
      res.send(buffer);
      return;
    }

    if (format === "pdf") {
      const buffer = await renderPdf(`Workspace Members - ${ws.name}`, headers, dataRows);
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `attachment; filename="${filenameBase}.pdf"`);
      res.send(buffer);
      return;
    }

    const header = toCsvRow(headers);
    const csvRows = dataRows.map((row) => toCsvRow(row));
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${filenameBase}.csv"`);
    res.send("﻿" + [header, ...csvRows].join("\r\n"));
  }),
);

// GET /:id/invites - admin only. Pending (non-expired) rows.
router.get(
  "/:id/invites",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "members.manage");
    if (!ws) return;
    const invites = open(await db
      .prepare(
        `
    SELECT i.id, ${pick("workspace_invites", "i", ["email"])}, i.role, i.custom_role_id, cr.name AS custom_role_name, i.expires_at, i.created_at,
           ${pick("users", "inv", [["email", "invited_by_email"]])}
    FROM workspace_invites i
    LEFT JOIN users inv ON inv.id = i.invited_by
    LEFT JOIN custom_roles cr ON cr.id = i.custom_role_id
    WHERE i.workspace_id = ? AND i.expires_at > UNIX_TIMESTAMP()
    ORDER BY i.created_at DESC
  `,
      )
      .all(ws.id));
    res.json(invites);
  }),
);

// POST /:id/invites - admin only. Rate-limited (per-user, per-workspace,
// hour window). Idempotent against in-flight duplicate invites via a
// transaction-bounded collision check (workspace_invites has no UNIQUE
// constraint on (workspace_id, email), so the txn is what prevents the
// TOCTOU race between two simultaneous POSTs).
router.post(
  "/:id/invites",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "members.manage");
    if (!ws) return;

    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: "Valid email required" });
    }
    const role = await loadRoleToGrant(req, res, ws, req.body?.role);
    if (!role) return;

    // Block invite to existing direct member of this workspace. (Org-level
    // members are not "members" of this specific workspace via workspace_members,
    // so they're allowed to also be invited as direct members if desired.)
    const member = where("users.email", email, "u");
    const existingMember = await db
      .prepare(
        `
    SELECT 1 FROM workspace_members wm
    JOIN users u ON u.id = wm.user_id
    WHERE wm.workspace_id = ? AND ${member.sql}
  `,
      )
      .get(ws.id, member.param);
    if (existingMember) {
      return res
        .status(400)
        .json({ error: "User is already a member of this workspace" });
    }

    // Rate limit: per-(inviter, workspace), hour window, counts rows actually
    // created. Generic 429 message - don't echo the configured limit value
    // (info leak about deployment policy).
    const recentCount = (
      await db
        .prepare(
          `
    SELECT COUNT(*) AS c FROM workspace_invites
    WHERE invited_by = ? AND workspace_id = ?
      AND created_at > UNIX_TIMESTAMP() - 3600
  `,
        )
        .get(req.user.id, ws.id)
    ).c;
    if (recentCount >= INVITE_RATE_LIMIT_PER_HOUR) {
      return res
        .status(429)
        .json({ error: "Invite rate limit reached - try again later" });
    }

    // Transaction-bounded collision-check-then-insert. Closes the race where
    // two simultaneous POSTs both pass the SELECT and both INSERT. db.transaction()'s
    // callback gets a transaction-scoped handle (tx) - statements must be prepared
    // from it, not the outer db, to actually participate in the transaction.
    const inviteId = crypto.randomUUID();
    const expiresAt =
      Math.floor(Date.now() / 1000) + INVITE_EXPIRY_DAYS * 86400;
    // Phase 1C: an invite is a grant - its audit row is written in this transaction, last
    // (no row, no invite: 503, and no email is sent). Never the invite id: it is the
    // accept link. The email goes out only after the commit, never inside it.
    const inviteAudit = {
      userId: req.user.id,
      details: `workspace: ${ws.name} (${ws.id}), email: ${email}, role: ${role.label}, expires_at: ${expiresAt}`,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    };
    const pii = piiFields.write("workspace_invites", { email });
    const pending = where("workspace_invites.email", email);
    const txn = db.transaction(async (tx) => {
      const dupe = await tx
        .prepare(
          `
      SELECT id FROM workspace_invites
      WHERE workspace_id = ? AND ${pending.sql} AND expires_at > UNIX_TIMESTAMP()
    `,
        )
        .get(ws.id, pending.param);
      if (dupe) return { collision: true };
      await tx
        .prepare(
          `
      INSERT INTO workspace_invites (id, workspace_id, ${pii.columns}, role, custom_role_id, invited_by, expires_at)
      VALUES (?, ?, ${pii.marks}, ?, ?, ?, ?)
    `,
        )
        .run(inviteId, ws.id, ...pii.values, role.role, role.custom_role_id, req.user.id, expiresAt);
      await auditInTx(tx, { ...inviteAudit, action: "workspace_invite_created" });
      return { collision: false };
    });
    const txnResult = await db.retryOnDeadlock(() => txn());
    if (txnResult.collision) {
      return res
        .status(409)
        .json({ error: "An invite for this email is already pending" });
    }

    // Build accept URL. APP_URL env var (when set) pins the public-facing
    // origin regardless of how the request arrived - recommended in prod so
    // invites triggered from non-browser sources (curl, future API automation)
    // always carry the canonical origin. Same env var the rest of the codebase
    // uses for Stripe callbacks (see README env-var table). Falls back to
    // request-derived for local dev and when APP_URL isn't set; with trust
    // proxy on, req.protocol + req.get('host') reflect Cloudflare-forwarded
    // X-Forwarded-Proto + Host. Path is /app#/accept-invite/<id> - the SPA
    // lives at /app, so a bare /#/accept-invite/<id> would land on the
    // marketing landing page in dev (and rely on the DISABLE_HOMEPAGE
    // redirect in prod). /app is explicit.
    const publicBase =
      process.env.APP_URL || `${req.protocol}://${req.get("host")}`;
    const acceptUrl = `${publicBase}/app#/accept-invite/${inviteId}`;
    const org = await db
      .prepare("SELECT name FROM organizations WHERE id = ?")
      .get(ws.organization_id);
    const { subject, text } = buildInviteEmail({
      workspaceName: ws.name,
      organizationName: org?.name || "",
      inviterName: [req.user.name, req.user.email].find((v) => v && !isUnavailable(v)),
      role: role.name || role.value,
      acceptUrl,
    });

    const sendResult = await sendEmail({ to: email, subject, text });

    // Rollback rule: only graph_error (real send attempted, Graph rejected)
    // deletes the row. not_configured and dev_restricted are intentional
    // non-sends - keep the row, count against the rate limit, allow local
    // accept-invite testing to proceed.
    if (sendResult.reason === "graph_error") {
      await db
        .prepare("DELETE FROM workspace_invites WHERE id = ?")
        .run(inviteId);
      // The invite was created (and audited) above; record that it was withdrawn.
      await auditOrWarn({ ...inviteAudit, action: "workspace_invite_send_failed", target: email });
      return res
        .status(502)
        .json({ error: "Email send failed - invite not created" });
    }

    res.status(201).json({ id: inviteId, email, role: role.value, expires_at: expiresAt });
  }),
);

// DELETE /:id/invites/:inviteId - admin only. Cancels a pending invite.
router.delete(
  "/:id/invites/:inviteId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "members.manage");
    if (!ws) return;
    const invite = open(await db
      .prepare(
        `SELECT id, ${pick("workspace_invites", "", ["email"])}, role, custom_role_id FROM workspace_invites WHERE id = ? AND workspace_id = ?`,
      )
      .get(req.params.inviteId, ws.id));
    if (!invite) return res.status(404).json({ error: "Invite not found" });
    // Ref 7: no reaching up - an invite stronger than the caller's own role is not theirs.
    const invited = await resolveRow(db, invite, ws.organization_id);
    if (!isSubset(invited.permissions, await workspacePermissionsOf(db, req.user, ws))) {
      return res.status(403).json({ error: ESCALATION_ERROR });
    }
    await db
      .prepare("DELETE FROM workspace_invites WHERE id = ?")
      .run(invite.id);
    const invitee = isUnavailable(invite.email) ? "(unreadable)" : invite.email; // the invite ID is never logged
    // Explicit audit row (awaited; a revocation - the cancel stands, a failed write
    // prints the NOT AUDITED marker). Never the invite id.
    await auditOrWarn({
      userId: req.user.id,
      action: "workspace_invite_cancelled",
      details: `workspace: ${ws.name} (${ws.id}), email: ${invitee}, role: ${invited.label}`,
      target: invitee,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    });
    res.json({ success: true });
  }),
);

// PUT /:id/members/:userId - admin only. Change role.
router.put(
  "/:id/members/:userId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "members.manage");
    if (!ws) return;
    const newRole = await loadRoleToGrant(req, res, ws, req.body?.role);
    if (!newRole) return;
    const mine = await workspacePermissionsOf(db, req.user, ws);
    // Checks + change in ONE transaction that first locks all of this workspace's
    // member rows (FOR UPDATE): the last-admin count and the audited "before" role are
    // then exact, so two concurrent demotions can't both see "2 admins".
    // Phase 1C: the direction is decided here, from the locked "before" role. A change
    // that is not strictly lower is a grant - its audit row is this transaction's last
    // statement (no row, no change: 503). A demotion keeps the awaited row after commit.
    const target = await emailForAudit(db, req.params.userId);
    const memberAudit = (before) => ({
      userId: req.user.id,
      action: "workspace_member_role_changed",
      details: `workspace: ${ws.name} (${ws.id}), target: ${target}, role: ${before} -> ${newRole.label}`,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    });
    const outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const rows = await tx
        .prepare("SELECT user_id, role, custom_role_id FROM workspace_members WHERE workspace_id = ? FOR UPDATE")
        .all(ws.id);
      const member = rows.find((r) => r.user_id === req.params.userId);
      if (!member) return { status: 404, body: { error: "Member not found" } };
      const change = await compareRole(tx, member, newRole, ws.organization_id);
      // Ref 7: nor may the caller change someone stronger than themselves.
      if (!isSubset(change.before.permissions, mine)) return { status: 403, body: { error: ESCALATION_ERROR } };
      if (member.role === "workspace_admin" && newRole.role !== "workspace_admin"
        && rows.filter((r) => r.role === "workspace_admin").length <= 1) {
        return { status: 409, body: { error: "Cannot demote the last admin" } };
      }
      // Ref 7: a manual role change makes the membership manual (source NULL), so
      // the Entra role sync never changes or removes it afterwards.
      await tx
        .prepare("UPDATE workspace_members SET role = ?, custom_role_id = ?, source = NULL WHERE workspace_id = ? AND user_id = ?")
        .run(newRole.role, newRole.custom_role_id, ws.id, req.params.userId);
      await clearAdminLostIfAdmin(tx, ws.id, newRole.role);
      if (change.grant) await auditInTx(tx, memberAudit(change.before.label));
      return { before: change.before.label, changed: change.changed, grant: change.grant };
    })());
    if (outcome.status) return res.status(outcome.status).json(outcome.body);
    if (outcome.changed && !outcome.grant) {
      await auditOrWarn({ ...memberAudit(outcome.before), target: req.params.userId });
    }
    res.json({ user_id: req.params.userId, role: newRole.value });
  }),
);

// DELETE /:id/members/:userId - admin only. Removes the workspace_members
// row. Blocks (a) removing the parent-org's org_owner via the workspace path,
// since their access comes from org_members anyway, and (b) removing the
// last workspace_admin which would leave the workspace headless.
router.delete(
  "/:id/members/:userId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "members.manage");
    if (!ws) return;
    const mine = await workspacePermissionsOf(db, req.user, ws);
    // Same locked check-then-act as PUT: the last-admin count is taken with every
    // member row of this workspace locked, in the transaction that deletes.
    const outcome = await db.transaction(async (tx) => {
      const rows = await tx
        .prepare("SELECT user_id, role, custom_role_id FROM workspace_members WHERE workspace_id = ? FOR UPDATE")
        .all(ws.id);
      const member = rows.find((r) => r.user_id === req.params.userId);
      if (!member) return { status: 404, body: { error: "Member not found" } };
      const held = await resolveRow(tx, member, ws.organization_id);
      if (!isSubset(held.permissions, mine)) return { status: 403, body: { error: ESCALATION_ERROR } };
      const orgOwner = await tx
        .prepare(
          "SELECT 1 FROM organization_members WHERE organization_id = ? AND user_id = ? AND role = 'org_owner'",
        )
        .get(ws.organization_id, req.params.userId);
      if (orgOwner) return { status: 403, body: { error: "Cannot remove the organization owner" } };
      if (member.role === "workspace_admin" && rows.filter((r) => r.role === "workspace_admin").length <= 1) {
        return { status: 409, body: { error: "Cannot remove the last admin" } };
      }
      await tx
        .prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
        .run(ws.id, req.params.userId);
      return { role: held.label };
    })();
    if (outcome.status) return res.status(outcome.status).json(outcome.body);
    const target = await emailForAudit(db, req.params.userId);
    // Explicit audit row (awaited; a revocation - the removal stands, a failed write
    // prints the NOT AUDITED marker).
    await auditOrWarn({
      userId: req.user.id,
      action: "workspace_member_removed",
      details: `workspace: ${ws.name} (${ws.id}), target: ${target}, role: ${outcome.role}`,
      target: req.params.userId,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    });
    res.json({ success: true });
  }),
);

// PATCH /:id/region  { region_id: <id> | null } — assign/unassign a workspace to
// one of its ORG's regions. Phase 3 Stage A. Regions are an org-level concept:
// gated on canManageOrgRegions (org_owner/org_admin of the workspace's org, or
// platform owner-role) — a plain workspace_admin CANNOT change this.
router.patch(
  "/:id/region",
  asyncHandler(async (req, res) => {
    const ws = await db.prepare("SELECT * FROM workspaces WHERE id = ?").get(req.params.id);
    if (!ws) return res.status(404).json({ error: "Workspace not found" });
    const org = await db.prepare("SELECT * FROM organizations WHERE id = ?").get(ws.organization_id);
    if (!(await canManageOrgRegions(db, req.user, org))) {
      return res.status(403).json({ error: "Organization admin access required" });
    }
    req.workspaceId = ws.id; // audit attribution (no resolveTenancy on this router)

    if (!("region_id" in (req.body || {}))) {
      return res.status(400).json({ error: "region_id required (send null to unassign)" });
    }
    let regionId = req.body.region_id;
    if (regionId !== null) {
      regionId = String(regionId);
      const region = await db
        .prepare("SELECT id FROM regions WHERE id = ? AND organization_id = ?")
        .get(regionId, ws.organization_id);
      if (!region) {
        return res.status(400).json({ error: "Region not found in this workspace's organization" });
      }
    }

    // "before" from a locked read in the UPDATE's transaction, so concurrent changes
    // are recorded in the order they applied.
    // The audit row says which regional viewers can see this workspace. Phase 1C: assigning
    // or changing the region exposes it to new viewers - a grant, audited in this
    // transaction (no row, no change: 503). Unassigning only hides it: awaited row after.
    const regionAudit = (before) => ({
      userId: req.user.id,
      action: "workspace_region_changed",
      details: `workspace: ${ws.name} (${ws.id}), region: ${before || "none"} -> ${regionId || "none"}`,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    });
    const before = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const cur = await tx.prepare("SELECT region_id FROM workspaces WHERE id = ? FOR UPDATE").get(ws.id);
      const prev = cur ? cur.region_id || null : null;
      await tx
        .prepare("UPDATE workspaces SET region_id = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
        .run(regionId, ws.id);
      if (regionId && prev !== regionId) await auditInTx(tx, regionAudit(prev));
      return prev;
    })());
    if (!regionId && before !== regionId) {
      await auditOrWarn({ ...regionAudit(before), target: ws.id });
    }
    res.json({ id: ws.id, region_id: regionId });
  }),
);

// ==================== Tickets (Phase 4 Stage A) ====================
//
// Manual operational ticketing against a workspace (optionally a device). No
// automatic creation, no Operations UI yet - those are later Phase 4 stages.
// Read = any workspace member (canAccessWorkspace). Create/update =
// workspace_editor+ (canWriteWorkspace). Cross-workspace access is denied by
// those same checks (they evaluate against the URL-param workspace, and this
// router has no resolveTenancy). Every mutation also writes activity_log.

// owner_category/status/priority/ticket_category validation lists and the
// ticketSelect/ticketRow read-shaping now live in lib/ticket-query.js -
// shared with routes/tickets-readonly.js (Ref 73's read-only public API-token
// surface) so the two never drift into different shapes for the same data.
const TICKET_TITLE_MAX = 255;
const TICKET_DESC_MAX = 10000;
// Entering one of these stamps resolved_at; leaving it (back to open/in_progress) clears it.
const TICKET_DONE_STATUSES = new Set(["resolved", "closed"]);

// 404 unknown workspace, 403 unless caller is workspace_editor+ (or org/platform).
// Stamps req.workspaceId for audit attribution (no resolveTenancy on this
// router). Shared by the ticket (Phase 4) and campaign (Phase 5) write routes.
async function loadWorkspaceForWrite(req, res, permission) {
  const ws = await db.prepare("SELECT * FROM workspaces WHERE id = ?").get(req.params.id);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return null;
  }
  if (!(await canWriteWorkspace(db, req.user, ws, permission))) {
    res.status(403).json({ error: "Workspace editor or admin required" });
    return null;
  }
  req.workspaceId = ws.id;
  return ws;
}

// POST /:id/tickets - create a ticket. workspace_editor+.
router.post(
  "/:id/tickets",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForWrite(req, res, "tickets.manage");
    if (!ws) return;

    const title = String(req.body?.title || "").trim();
    if (!title) return res.status(400).json({ error: "title is required" });
    if (title.length > TICKET_TITLE_MAX) {
      return res.status(400).json({ error: `title must be ${TICKET_TITLE_MAX} characters or fewer` });
    }

    let description = req.body?.description;
    if (description === undefined || description === null || description === "") {
      description = null;
    } else {
      description = String(description);
      if (description.length > TICKET_DESC_MAX) {
        return res.status(400).json({ error: `description must be ${TICKET_DESC_MAX} characters or fewer` });
      }
    }

    const ownerCategory =
      req.body?.owner_category === undefined ? "unassigned" : String(req.body.owner_category);
    if (!TICKET_OWNER_CATEGORIES.includes(ownerCategory)) {
      return res.status(400).json({ error: `owner_category must be one of: ${TICKET_OWNER_CATEGORIES.join(", ")}` });
    }
    const priority = req.body?.priority === undefined ? "medium" : String(req.body.priority);
    if (!TICKET_PRIORITIES.includes(priority)) {
      return res.status(400).json({ error: `priority must be one of: ${TICKET_PRIORITIES.join(", ")}` });
    }
    // Ref 58: manual tickets default to 'reactive' (a human filed it); the
    // creator may explicitly set 'emergency' (or 'proactive') at create time.
    const ticketCategory =
      req.body?.ticket_category === undefined ? "reactive" : String(req.body.ticket_category);
    if (!TICKET_CATEGORIES.includes(ticketCategory)) {
      return res.status(400).json({ error: `ticket_category must be one of: ${TICKET_CATEGORIES.join(", ")}` });
    }

    let deviceId = req.body?.device_id;
    if (deviceId === undefined || deviceId === null || deviceId === "") {
      deviceId = null;
    } else {
      deviceId = String(deviceId);
      const device = await db.prepare("SELECT id, workspace_id FROM devices WHERE id = ?").get(deviceId);
      if (!device) return res.status(404).json({ error: "Device not found" });
      if (device.workspace_id !== ws.id) {
        return res.status(400).json({ error: "Device is not in this workspace" });
      }
    }

    const id = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO tickets (id, workspace_id, device_id, title, description, owner_category, status, priority, ticket_category, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      )
      .run(id, ws.id, deviceId, title, description, ownerCategory, priority, ticketCategory, req.user.id);

    logActivity(
      req.user.id,
      "ticket_created",
      `workspace: ${ws.name} (${ws.id}), ticket: ${title}, priority: ${priority}, owner: ${ownerCategory}, category: ${ticketCategory}` +
        (deviceId ? `, device: ${deviceId}` : ""),
      deviceId,
      getClientIp(req),
      ws.id,
    );

    const row = await db.prepare(`${ticketSelect()} WHERE t.id = ?`).get(id);
    res.status(201).json(ticketRow(row));
  }),
);

// GET /:id/tickets - list tickets in a workspace. Any workspace member.
// Optional filters: ?status= ?owner_category= ?priority=
router.get(
  "/:id/tickets",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, false);
    if (!ws) return;

    const filters = ["t.workspace_id = ?"];
    const params = [ws.id];

    if (req.query.status !== undefined) {
      if (!TICKET_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ error: `status filter must be one of: ${TICKET_STATUSES.join(", ")}` });
      }
      filters.push("t.status = ?");
      params.push(req.query.status);
    }
    if (req.query.priority !== undefined) {
      if (!TICKET_PRIORITIES.includes(req.query.priority)) {
        return res.status(400).json({ error: `priority filter must be one of: ${TICKET_PRIORITIES.join(", ")}` });
      }
      filters.push("t.priority = ?");
      params.push(req.query.priority);
    }
    // owner_category is open-ended - an unknown value simply matches nothing.
    if (req.query.owner_category !== undefined) {
      filters.push("t.owner_category = ?");
      params.push(String(req.query.owner_category));
    }
    if (req.query.ticket_category !== undefined) {
      if (!TICKET_CATEGORIES.includes(req.query.ticket_category)) {
        return res.status(400).json({ error: `ticket_category filter must be one of: ${TICKET_CATEGORIES.join(", ")}` });
      }
      filters.push("t.ticket_category = ?");
      params.push(req.query.ticket_category);
    }

    const rows = await db
      .prepare(`${ticketSelect()} WHERE ${filters.join(" AND ")} ORDER BY t.created_at DESC, t.id DESC`)
      .all(...params);
    const nowSec = Math.floor(Date.now() / 1000);
    res.json(rows.map((r) => ticketRow(r, nowSec)));
  }),
);

// GET /:id/tickets/sla-summary - workspace-wide response-time rollup for the
// "Service discipline" tile. Own endpoint, not a query param on the list:
//   - it's a different shape (a rollup, not a list) and use case (the tile
//     renders 3 numbers without needing the tickets);
//   - it's over ALL open/in_progress tickets, never the list's filtered subset;
//   - keeps the list response a bare array for existing callers.
// Any workspace member (read).
router.get(
  "/:id/tickets/sla-summary",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, false);
    if (!ws) return;
    const openTickets = await db
      .prepare(
        "SELECT priority, status, created_at FROM tickets WHERE workspace_id = ? AND status IN ('open', 'in_progress')",
      )
      .all(ws.id);
    const nowSec = Math.floor(Date.now() / 1000);
    const counts = summariseTicketSla(openTickets, nowSec);
    res.json({
      workspace_id: ws.id,
      targets: ticketSlaTargets(),
      counts,
      total_open: counts.breached + counts.due_today + counts.within_sla,
    });
  }),
);

// GET /:id/tickets/:ticketId - single ticket. Any workspace member.
router.get(
  "/:id/tickets/:ticketId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, false);
    if (!ws) return;
    const row = await db
      .prepare(`${ticketSelect()} WHERE t.id = ? AND t.workspace_id = ?`)
      .get(req.params.ticketId, ws.id);
    if (!row) return res.status(404).json({ error: "Ticket not found" });
    res.json(ticketRow(row));
  }),
);

// PATCH /:id/tickets/:ticketId - update status / owner_category / priority.
// workspace_editor+. resolved_at is managed off the status change.
router.patch(
  "/:id/tickets/:ticketId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForWrite(req, res, "tickets.manage");
    if (!ws) return;
    const ticket = await db
      .prepare("SELECT * FROM tickets WHERE id = ? AND workspace_id = ?")
      .get(req.params.ticketId, ws.id);
    if (!ticket) return res.status(404).json({ error: "Ticket not found" });

    const sawKey = ["status", "owner_category", "priority", "ticket_category"].some(
      (k) => req.body?.[k] !== undefined,
    );
    if (!sawKey) {
      return res.status(400).json({ error: "Send at least one of: status, owner_category, priority, ticket_category" });
    }

    const updates = [];
    const values = [];
    const changed = [];

    if (req.body?.status !== undefined) {
      const status = String(req.body.status);
      if (!TICKET_STATUSES.includes(status)) {
        return res.status(400).json({ error: `status must be one of: ${TICKET_STATUSES.join(", ")}` });
      }
      if (status !== ticket.status) {
        updates.push("status = ?");
        values.push(status);
        changed.push(`status: ${ticket.status} -> ${status}`);
        const wasDone = TICKET_DONE_STATUSES.has(ticket.status);
        const nowDone = TICKET_DONE_STATUSES.has(status);
        if (nowDone && !wasDone) updates.push("resolved_at = UNIX_TIMESTAMP()");
        else if (!nowDone && wasDone) updates.push("resolved_at = NULL");
      }
    }
    if (req.body?.owner_category !== undefined) {
      const oc = String(req.body.owner_category);
      if (!TICKET_OWNER_CATEGORIES.includes(oc)) {
        return res.status(400).json({ error: `owner_category must be one of: ${TICKET_OWNER_CATEGORIES.join(", ")}` });
      }
      if (oc !== ticket.owner_category) {
        updates.push("owner_category = ?");
        values.push(oc);
        changed.push(`owner: ${ticket.owner_category} -> ${oc}`);
      }
    }
    if (req.body?.priority !== undefined) {
      const p = String(req.body.priority);
      if (!TICKET_PRIORITIES.includes(p)) {
        return res.status(400).json({ error: `priority must be one of: ${TICKET_PRIORITIES.join(", ")}` });
      }
      if (p !== ticket.priority) {
        updates.push("priority = ?");
        values.push(p);
        changed.push(`priority: ${ticket.priority} -> ${p}`);
      }
    }
    // Ref 58: a human can override ANY ticket's category, regardless of how it
    // was created - e.g. escalating a proactive (auto-created) ticket to
    // emergency.
    if (req.body?.ticket_category !== undefined) {
      const tc = String(req.body.ticket_category);
      if (!TICKET_CATEGORIES.includes(tc)) {
        return res.status(400).json({ error: `ticket_category must be one of: ${TICKET_CATEGORIES.join(", ")}` });
      }
      if (tc !== ticket.ticket_category) {
        updates.push("ticket_category = ?");
        values.push(tc);
        changed.push(`category: ${ticket.ticket_category} -> ${tc}`);
      }
    }

    if (!updates.length) {
      // Valid keys, but every value already matches - return the row unchanged.
      return res.json(ticketRow(await db.prepare(`${ticketSelect()} WHERE t.id = ?`).get(ticket.id)));
    }

    updates.push("updated_at = UNIX_TIMESTAMP()");
    values.push(ticket.id);
    await db.prepare(`UPDATE tickets SET ${updates.join(", ")} WHERE id = ?`).run(...values);

    logActivity(
      req.user.id,
      "ticket_updated",
      `workspace: ${ws.name} (${ws.id}), ticket: ${ticket.title}, ${changed.join(", ")}`,
      ticket.device_id,
      getClientIp(req),
      ws.id,
    );

    const row = await db.prepare(`${ticketSelect()} WHERE t.id = ?`).get(ticket.id);
    res.json(ticketRow(row));
  }),
);

// ==================== Campaigns (Phase 5 Stage A + B) ====================
//
// A campaign is a scheduling / tracking WRAPPER around an existing playlist
// (playlist_id, nullable). It never owns or duplicates content. Read = any
// workspace member; create/update/delete = workspace_editor+ (canWriteWorkspace,
// via loadWorkspaceForWrite). status is derived on read from the date range
// (lib/campaign-status.js), not stored. DELETE removes only the wrapper row -
// the playlist and its content are left untouched (they may be assigned to
// devices or reused elsewhere). Every mutation writes activity_log.
//
// Stage B: campaignPayload() also attaches computed delivery fields
// (actual_plays / expected_plays / delivery_pct / delivery_days_elapsed) off
// play_logs vs. the playlist's published_snapshot - see lib/campaign-delivery.js.
// Also compute-on-read, never stored.

const CAMPAIGN_NAME_MAX = 255;
const CAMPAIGN_DESC_MAX = 10000;
const CAMPAIGN_TARGET_MAX = 100000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// true only for a real calendar date in YYYY-MM-DD form (rejects 2026-13-40).
function isValidDateStr(s) {
  if (typeof s !== "string" || !ISO_DATE_RE.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const campaignSelect = () => `
  SELECT c.*, ${pick("users", "u", [["email", "created_by_email"]])}, p.name AS playlist_name, p.published_snapshot AS playlist_snapshot
  FROM campaigns c
  LEFT JOIN users u ON u.id = c.created_by
  LEFT JOIN playlists p ON p.id = c.playlist_id
`;

function campaignRow(row) {
  const c = open(row);
  return {
    id: c.id,
    workspace_id: c.workspace_id,
    playlist_id: c.playlist_id ?? null,
    playlist_name: c.playlist_name ?? null,
    name: c.name,
    description: c.description ?? null,
    start_date: c.start_date,
    end_date: c.end_date,
    target_plays_per_day: c.target_plays_per_day ?? null,
    status: campaignStatus(c),
    created_by: c.created_by ?? null,
    created_by_email: c.created_by_email ?? null,
    created_at: c.created_at,
    updated_at: c.updated_at,
  };
}

// campaignRow + the Stage B computed delivery fields. Needs a row that came
// through campaignSelect() (for playlist_snapshot). `today` is threaded so a
// whole list response uses one consistent day.
async function campaignPayload(c, today = todayStr()) {
  const delivery = await computeCampaignDelivery(db, c, c.playlist_snapshot, today);
  return { ...campaignRow(c), ...delivery };
}

// Validate a playlist_id belongs to this workspace. Returns { ok, value } or
// sends a response and returns { ok:false }. null/"" -> no playlist (ok).
async function resolveCampaignPlaylist(res, raw, ws) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  const id = String(raw);
  const playlist = await db.prepare("SELECT id, workspace_id FROM playlists WHERE id = ?").get(id);
  if (!playlist) {
    res.status(404).json({ error: "Playlist not found" });
    return { ok: false };
  }
  if (playlist.workspace_id !== ws.id) {
    res.status(400).json({ error: "Playlist is not in this workspace" });
    return { ok: false };
  }
  return { ok: true, value: id };
}

// Shared numeric validation for target_plays_per_day. Returns { ok, value }.
function parseTarget(res, raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > CAMPAIGN_TARGET_MAX) {
    res.status(400).json({ error: `target_plays_per_day must be an integer between 1 and ${CAMPAIGN_TARGET_MAX}` });
    return { ok: false };
  }
  return { ok: true, value: n };
}

// POST /:id/campaigns
router.post(
  "/:id/campaigns",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForWrite(req, res, "campaigns.manage");
    if (!ws) return;

    const name = String(req.body?.name || "").trim();
    if (!name) return res.status(400).json({ error: "name is required" });
    if (name.length > CAMPAIGN_NAME_MAX) {
      return res.status(400).json({ error: `name must be ${CAMPAIGN_NAME_MAX} characters or fewer` });
    }

    let description = req.body?.description;
    if (description === undefined || description === null || description === "") {
      description = null;
    } else {
      description = String(description);
      if (description.length > CAMPAIGN_DESC_MAX) {
        return res.status(400).json({ error: `description must be ${CAMPAIGN_DESC_MAX} characters or fewer` });
      }
    }

    const startDate = req.body?.start_date;
    const endDate = req.body?.end_date;
    if (!isValidDateStr(startDate) || !isValidDateStr(endDate)) {
      return res.status(400).json({ error: "start_date and end_date are required, as YYYY-MM-DD" });
    }
    if (endDate < startDate) {
      return res.status(400).json({ error: "end_date must not be before start_date" });
    }

    const target = parseTarget(res, req.body?.target_plays_per_day);
    if (!target.ok) return;
    const playlist = await resolveCampaignPlaylist(res, req.body?.playlist_id, ws);
    if (!playlist.ok) return;

    const id = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO campaigns (id, workspace_id, playlist_id, name, description, start_date, end_date, target_plays_per_day, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ws.id, playlist.value, name, description, startDate, endDate, target.value, req.user.id);

    logActivity(
      req.user.id,
      "campaign_created",
      `workspace: ${ws.name} (${ws.id}), campaign: ${name}, ${startDate}..${endDate}` +
        (playlist.value ? `, playlist: ${playlist.value}` : ""),
      null,
      getClientIp(req),
      ws.id,
    );

    res.status(201).json(await campaignPayload(await db.prepare(`${campaignSelect()} WHERE c.id = ?`).get(id)));
  }),
);

// GET /:id/campaigns - list. Any workspace member. Optional ?status= filter.
router.get(
  "/:id/campaigns",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, false);
    if (!ws) return;
    if (req.query.status !== undefined && !["draft", "live", "completed"].includes(req.query.status)) {
      return res.status(400).json({ error: "status filter must be one of: draft, live, completed" });
    }
    const rows = await db
      .prepare(`${campaignSelect()} WHERE c.workspace_id = ? ORDER BY c.start_date DESC, c.id DESC`)
      .all(ws.id);
    const today = todayStr();
    let out = await Promise.all(rows.map((r) => campaignPayload(r, today)));
    if (req.query.status !== undefined) out = out.filter((c) => c.status === req.query.status);
    res.json(out);
  }),
);

// GET /:id/campaigns/:campaignId - detail. Any workspace member.
router.get(
  "/:id/campaigns/:campaignId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, false);
    if (!ws) return;
    const row = await db
      .prepare(`${campaignSelect()} WHERE c.id = ? AND c.workspace_id = ?`)
      .get(req.params.campaignId, ws.id);
    if (!row) return res.status(404).json({ error: "Campaign not found" });
    res.json(await campaignPayload(row));
  }),
);

// PATCH /:id/campaigns/:campaignId - update name / description / playlist_id /
// start_date / end_date / target_plays_per_day. workspace_editor+.
router.patch(
  "/:id/campaigns/:campaignId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForWrite(req, res, "campaigns.manage");
    if (!ws) return;
    const campaign = await db
      .prepare("SELECT * FROM campaigns WHERE id = ? AND workspace_id = ?")
      .get(req.params.campaignId, ws.id);
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    const b = req.body || {};
    const fields = ["name", "description", "playlist_id", "start_date", "end_date", "target_plays_per_day"];
    if (!fields.some((k) => b[k] !== undefined)) {
      return res.status(400).json({ error: `Send at least one of: ${fields.join(", ")}` });
    }

    const updates = [];
    const values = [];
    const changed = [];

    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) return res.status(400).json({ error: "name cannot be empty" });
      if (name.length > CAMPAIGN_NAME_MAX) {
        return res.status(400).json({ error: `name must be ${CAMPAIGN_NAME_MAX} characters or fewer` });
      }
      if (name !== campaign.name) {
        updates.push("name = ?");
        values.push(name);
        changed.push(`name: ${campaign.name} -> ${name}`);
      }
    }

    if (b.description !== undefined) {
      let d = b.description;
      if (d === null || d === "") d = null;
      else {
        d = String(d);
        if (d.length > CAMPAIGN_DESC_MAX) {
          return res.status(400).json({ error: `description must be ${CAMPAIGN_DESC_MAX} characters or fewer` });
        }
      }
      updates.push("description = ?");
      values.push(d);
      changed.push("description updated");
    }

    if (b.target_plays_per_day !== undefined) {
      const t = parseTarget(res, b.target_plays_per_day);
      if (!t.ok) return;
      updates.push("target_plays_per_day = ?");
      values.push(t.value);
      changed.push(`target/day: ${campaign.target_plays_per_day ?? "none"} -> ${t.value ?? "none"}`);
    }

    if (b.playlist_id !== undefined) {
      const p = await resolveCampaignPlaylist(res, b.playlist_id, ws);
      if (!p.ok) return;
      updates.push("playlist_id = ?");
      values.push(p.value);
      changed.push(`playlist: ${campaign.playlist_id ?? "none"} -> ${p.value ?? "none"}`);
    }

    // Validate the resulting date window (whichever of the two is being changed
    // is checked against the other's new-or-existing value).
    let newStart = campaign.start_date;
    let newEnd = campaign.end_date;
    if (b.start_date !== undefined) {
      if (!isValidDateStr(b.start_date)) return res.status(400).json({ error: "start_date must be YYYY-MM-DD" });
      newStart = b.start_date;
    }
    if (b.end_date !== undefined) {
      if (!isValidDateStr(b.end_date)) return res.status(400).json({ error: "end_date must be YYYY-MM-DD" });
      newEnd = b.end_date;
    }
    if (newEnd < newStart) {
      return res.status(400).json({ error: "end_date must not be before start_date" });
    }
    if (b.start_date !== undefined && newStart !== campaign.start_date) {
      updates.push("start_date = ?");
      values.push(newStart);
      changed.push(`start: ${campaign.start_date} -> ${newStart}`);
    }
    if (b.end_date !== undefined && newEnd !== campaign.end_date) {
      updates.push("end_date = ?");
      values.push(newEnd);
      changed.push(`end: ${campaign.end_date} -> ${newEnd}`);
    }

    if (!updates.length) {
      return res.json(await campaignPayload(await db.prepare(`${campaignSelect()} WHERE c.id = ?`).get(campaign.id)));
    }

    updates.push("updated_at = UNIX_TIMESTAMP()");
    values.push(campaign.id);
    await db.prepare(`UPDATE campaigns SET ${updates.join(", ")} WHERE id = ?`).run(...values);

    logActivity(
      req.user.id,
      "campaign_updated",
      `workspace: ${ws.name} (${ws.id}), campaign: ${campaign.name}, ${changed.join(", ")}`,
      null,
      getClientIp(req),
      ws.id,
    );

    res.json(await campaignPayload(await db.prepare(`${campaignSelect()} WHERE c.id = ?`).get(campaign.id)));
  }),
);

// DELETE /:id/campaigns/:campaignId - removes ONLY the campaign wrapper row.
// The playlist and its content are deliberately left intact: a campaign is a
// schedule/tracking layer over content that lives on its own and may be
// assigned to devices or wrapped by another campaign. Mirrors the region
// delete, which unassigns workspaces rather than deleting them.
router.delete(
  "/:id/campaigns/:campaignId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForWrite(req, res, "campaigns.manage");
    if (!ws) return;
    const campaign = await db
      .prepare("SELECT * FROM campaigns WHERE id = ? AND workspace_id = ?")
      .get(req.params.campaignId, ws.id);
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    await db.prepare("DELETE FROM campaigns WHERE id = ?").run(campaign.id);

    logActivity(
      req.user.id,
      "campaign_deleted",
      `workspace: ${ws.name} (${ws.id}), campaign: ${campaign.name}` +
        (campaign.playlist_id ? `, playlist ${campaign.playlist_id} left intact` : ""),
      null,
      getClientIp(req),
      ws.id,
    );

    res.json({ success: true });
  }),
);

// ==================== Field Visit Inspections (Ref 43 Stage A) ====================
//
// A technician's on-site visit to a device: POST to start (auto-snapshots the
// device's latest telemetry), PATCH to fill in the collected details + mark
// complete, POST .../photos to attach geotagged photos.
//
// Access (read AND write): lib/permissions.canLogFieldVisit - EITHER
// field_technician / org_admin / org_owner on the workspace's PARENT ORG (org-
// wide, works across every workspace with no per-workspace membership), OR a
// regular workspace_editor+ of THIS workspace. This router has no resolveTenancy;
// the check evaluates against the URL-param workspace. Every mutation writes
// activity_log.
//
// visit_type / device_status are validated for length only (open-ended VARCHAR,
// same as tickets.owner_category / device_events.event_type).

const FV_VISIT_TYPE_MAX = 50;
const FV_STR_MAX = 255; // serial_number / mac_address / device_model / sim_network_info
const FV_DEVICE_STATUS_MAX = 50;
const FV_REMARKS_MAX = 10000;
const FV_PHOTO_CATEGORY_MAX = 100;
const FV_CLIENT_UUID_MAX = 64;
const FV_STATUSES = ["in_progress", "completed"];
// Ref 43: installation-date field, technician-set on the COMPLETION form.
// 'YYYY-MM-DD' only - matches devices.installed_at's storage format exactly,
// so the value here can be written straight through with no conversion.
const FV_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A GPS "accuracy" beyond this (metres) isn't a fix, it's a placeholder/garbage.
const FV_GPS_ACCURACY_MAX_M = 100000;
const FV_LIST_CAP = 500;

const fvSelect = () => `
  SELECT fv.*, ${pick("users", "u", [["email", "technician_email"]])}, d.name AS device_name
  FROM field_visits fv
  LEFT JOIN users u ON u.id = fv.technician_user_id
  LEFT JOIN devices d ON d.id = fv.device_id
`;

// Snapshot the device's most recent telemetry row into a plain object for the
// field_visits.technical_metrics JSON column. null when the device has never
// reported telemetry.
async function snapshotDeviceTelemetry(deviceId) {
  const t = await db
    .prepare(
      `SELECT battery_level, battery_charging, storage_free_mb, storage_total_mb,
              ram_free_mb, ram_total_mb, cpu_usage, wifi_ssid, wifi_rssi,
              uptime_seconds, reported_at
       FROM device_telemetry WHERE device_id = ? ORDER BY reported_at DESC LIMIT 1`,
    )
    .get(deviceId);
  if (!t) return null;
  return {
    battery_level: t.battery_level ?? null,
    battery_charging: t.battery_charging == null ? null : !!t.battery_charging,
    storage_free_mb: t.storage_free_mb ?? null,
    storage_total_mb: t.storage_total_mb ?? null,
    ram_free_mb: t.ram_free_mb ?? null,
    ram_total_mb: t.ram_total_mb ?? null,
    cpu_usage: t.cpu_usage ?? null,
    wifi_ssid: t.wifi_ssid ?? null,
    wifi_rssi: t.wifi_rssi ?? null,
    uptime_seconds: t.uptime_seconds ?? null,
    telemetry_reported_at: t.reported_at ?? null,
    snapshot_at: Math.floor(Date.now() / 1000),
  };
}

function fieldVisitPhotoRow(stored) {
  const p = openRow("field_visit_photos", stored);
  return {
    id: p.id,
    visit_id: p.visit_id,
    photo_category: p.photo_category ?? null,
    latitude: p.latitude,
    longitude: p.longitude,
    gps_accuracy_meters: p.gps_accuracy_meters,
    place_name: p.place_name ?? null,
    captured_at: p.captured_at,
  };
}

// Ref 43: fire-and-forget reverse geocode of a just-uploaded photo. Runs AFTER
// the 201 response, fully self-contained (every error swallowed), so it can
// never block or fail the upload. Leaves place_name NULL on any failure.
async function geocodePhotoPlace(photoId, lat, lon) {
  try {
    const name = await reverseGeocode(lat, lon);
    if (name) {
      const w = piiFields.write("field_visit_photos", { place_name: name });
      await db.prepare(`UPDATE field_visit_photos SET ${w.set} WHERE id = ?`).run(...w.values, photoId);
    }
  } catch (e) {
    console.warn(`[field-visit-photo] place-name lookup failed for ${photoId}: ${piiFields.logReason(e)}`);
  }
}

function fieldVisitRow(stored, photos) {
  const v = open(stored);
  let metrics = null;
  if (v.technical_metrics) {
    try {
      metrics = JSON.parse(v.technical_metrics);
    } catch {
      metrics = null;
    }
  }
  const row = {
    id: v.id,
    device_id: v.device_id,
    device_name: v.device_name ?? null,
    workspace_id: v.workspace_id,
    technician_user_id: v.technician_user_id ?? null,
    technician_email: v.technician_email ?? null,
    client_visit_uuid: v.client_visit_uuid ?? null,
    visit_type: v.visit_type,
    serial_number: v.serial_number ?? null,
    mac_address: v.mac_address ?? null,
    device_model: v.device_model ?? null,
    sim_network_info: v.sim_network_info ?? null,
    device_status: v.device_status ?? null,
    remarks: v.remarks ?? null,
    technical_metrics: metrics,
    status: v.status,
    created_at: v.created_at,
    completed_at: v.completed_at ?? null,
  };
  if (photos) row.photos = photos.map(fieldVisitPhotoRow);
  return row;
}

// 404 unknown workspace, 403 unless caller can log field visits here (write
// gate). Stamps req.workspaceId for audit attribution. Used by the mutating
// field-visit routes (POST / PATCH / photo upload).
async function loadWorkspaceForFieldVisit(req, res) {
  const ws = await db.prepare("SELECT * FROM workspaces WHERE id = ?").get(req.params.id);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return null;
  }
  if (!(await canLogFieldVisit(db, req.user, ws))) {
    res.status(403).json({ error: "Field-visit access required for this workspace" });
    return null;
  }
  req.workspaceId = ws.id;
  return ws;
}

// Read gate for the GET field-visit routes: anyone who can LOG a visit here, OR
// any ordinary workspace member (workspace_viewer+) - inspection history is
// read-only reference material, same tier as the tickets / activity views.
async function loadWorkspaceForFieldVisitRead(req, res) {
  const ws = await db.prepare("SELECT * FROM workspaces WHERE id = ?").get(req.params.id);
  if (!ws) {
    res.status(404).json({ error: "Workspace not found" });
    return null;
  }
  if (!(await canReadFieldVisits(db, req.user, ws))) {
    res.status(403).json({ error: "Field-visit access required for this workspace" });
    return null;
  }
  req.workspaceId = ws.id;
  return ws;
}

// Coerce a multipart/JSON value to a finite number in [min, max], else null.
// Treats '', null, undefined, booleans and non-numeric strings as null (a
// missing GPS field must fail validation, not silently become 0).
function fvFiniteInRange(v, min, max) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  if (n < min || n > max) return null;
  return n;
}

function fvTrimOrNull(v, max) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

// 'YYYY-MM-DD' -> the same string if it's a real calendar date not in the
// future, else null (caller turns null into a 400 - installed_at is either a
// genuine confirmed date or rejected outright, never silently clamped/dropped
// the way a free-text field would be).
function fvInstallDateOrNull(v) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim();
  if (!FV_DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (s > today) return null;
  return s;
}

// 'YYYY-MM-DD' -> the same string if it's a real calendar date, else null.
// Ref 52: warranty_expiry_date shares installed_at's format/real-date checks
// but deliberately NOT its "not in the future" rule - a warranty expiry is
// normally set well ahead of the date it lapses, so rejecting future dates
// would make the field unusable for its actual purpose.
function fvCalendarDateOrNull(v) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim();
  if (!FV_DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return s;
}

// POST /:id/field-visits - start a visit. Body: { device_id, visit_type,
// client_visit_uuid? }. Auto-snapshots the device's current telemetry.
router.post(
  "/:id/field-visits",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForFieldVisit(req, res);
    if (!ws) return;

    const deviceId = fvTrimOrNull(req.body?.device_id, 64);
    if (!deviceId) return res.status(400).json({ error: "device_id is required" });

    const visitType = fvTrimOrNull(req.body?.visit_type, FV_VISIT_TYPE_MAX);
    if (!visitType) return res.status(400).json({ error: "visit_type is required" });
    if (String(req.body.visit_type).trim().length > FV_VISIT_TYPE_MAX) {
      return res.status(400).json({ error: `visit_type must be ${FV_VISIT_TYPE_MAX} characters or fewer` });
    }

    const device = await db.prepare("SELECT id, workspace_id FROM devices WHERE id = ?").get(deviceId);
    if (!device) return res.status(404).json({ error: "Device not found" });
    if (device.workspace_id !== ws.id) {
      return res.status(400).json({ error: "Device is not in this workspace" });
    }

    // Idempotency: a client-generated UUID, unique-constrained (same pattern as
    // play_logs.session_id). A retried "start visit" returns the existing row
    // instead of creating a duplicate.
    let clientUuid = req.body?.client_visit_uuid;
    if (clientUuid !== undefined && clientUuid !== null && clientUuid !== "") {
      clientUuid = String(clientUuid).trim();
      if (clientUuid.length > FV_CLIENT_UUID_MAX) {
        return res.status(400).json({ error: `client_visit_uuid must be ${FV_CLIENT_UUID_MAX} characters or fewer` });
      }
      const existing = await db.prepare(`${fvSelect()} WHERE fv.client_visit_uuid = ?`).get(clientUuid);
      if (existing) {
        if (existing.workspace_id !== ws.id) {
          return res.status(409).json({ error: "client_visit_uuid already used for another workspace" });
        }
        return res.status(200).json(fieldVisitRow(existing));
      }
    } else {
      clientUuid = null;
    }

    const metrics = await snapshotDeviceTelemetry(deviceId);
    const id = crypto.randomUUID();
    try {
      await db
        .prepare(
          `INSERT INTO field_visits
             (id, device_id, workspace_id, technician_user_id, client_visit_uuid,
              visit_type, technical_metrics, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress')`,
        )
        .run(id, deviceId, ws.id, req.user.id, clientUuid, visitType, metrics ? JSON.stringify(metrics) : null);
    } catch (e) {
      // Lost an idempotency race with a concurrent identical POST - return the
      // row the winner inserted.
      if (isDuplicateKeyError(e) && clientUuid) {
        const winner = await db.prepare(`${fvSelect()} WHERE fv.client_visit_uuid = ?`).get(clientUuid);
        if (winner) return res.status(200).json(fieldVisitRow(winner));
      }
      throw e;
    }

    logActivity(
      req.user.id,
      "field_visit_started",
      `workspace: ${ws.name} (${ws.id}), device: ${deviceId}, type: ${visitType}`,
      deviceId,
      getClientIp(req),
      ws.id,
    );

    const row = await db.prepare(`${fvSelect()} WHERE fv.id = ?`).get(id);
    res.status(201).json(fieldVisitRow(row));
  }),
);

// GET /:id/field-visits?device_id=&status=&limit=&offset= - list visits.
router.get(
  "/:id/field-visits",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForFieldVisitRead(req, res);
    if (!ws) return;

    const filters = ["fv.workspace_id = ?"];
    const params = [ws.id];
    if (req.query.device_id) {
      filters.push("fv.device_id = ?");
      params.push(String(req.query.device_id));
    }
    if (req.query.status) {
      if (!FV_STATUSES.includes(String(req.query.status))) {
        return res.status(400).json({ error: `status must be one of: ${FV_STATUSES.join(", ")}` });
      }
      filters.push("fv.status = ?");
      params.push(String(req.query.status));
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, FV_LIST_CAP);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const rows = await db
      .prepare(
        `${fvSelect()} WHERE ${filters.join(" AND ")} ORDER BY fv.created_at DESC, fv.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    res.json(rows.map((r) => fieldVisitRow(r)));
  }),
);

// GET /:id/field-visits/:visitId - single visit + its photos.
router.get(
  "/:id/field-visits/:visitId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForFieldVisitRead(req, res);
    if (!ws) return;
    const visit = await db.prepare(`${fvSelect()} WHERE fv.id = ? AND fv.workspace_id = ?`).get(req.params.visitId, ws.id);
    if (!visit) return res.status(404).json({ error: "Field visit not found" });
    const photos = await db
      .prepare("SELECT * FROM field_visit_photos WHERE visit_id = ? ORDER BY captured_at ASC, id ASC")
      .all(visit.id);
    res.json(fieldVisitRow(visit, photos));
  }),
);

// PATCH /:id/field-visits/:visitId - update collected details / mark complete.
router.patch(
  "/:id/field-visits/:visitId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForFieldVisit(req, res);
    if (!ws) return;
    const visit = await db.prepare("SELECT * FROM field_visits WHERE id = ? AND workspace_id = ?").get(req.params.visitId, ws.id);
    if (!visit) return res.status(404).json({ error: "Field visit not found" });

    const updates = [];
    const values = [];
    const changed = [];

    const stringFields = [
      ["serial_number", FV_STR_MAX],
      ["mac_address", FV_STR_MAX],
      ["device_model", FV_STR_MAX],
      ["sim_network_info", FV_STR_MAX],
      ["device_status", FV_DEVICE_STATUS_MAX],
      ["remarks", FV_REMARKS_MAX],
    ];
    for (const [field, max] of stringFields) {
      if (!(field in req.body)) continue;
      const raw = req.body[field];
      if (raw !== null && raw !== undefined && String(raw).length > max) {
        return res.status(400).json({ error: `${field} must be ${max} characters or fewer` });
      }
      const val = raw === null || raw === undefined || raw === "" ? null : String(raw);
      updates.push(`${field} = ?`);
      values.push(val);
      changed.push(field);
    }

    if ("visit_type" in req.body) {
      const vt = fvTrimOrNull(req.body.visit_type, FV_VISIT_TYPE_MAX);
      if (!vt) return res.status(400).json({ error: "visit_type cannot be blank" });
      if (String(req.body.visit_type).trim().length > FV_VISIT_TYPE_MAX) {
        return res.status(400).json({ error: `visit_type must be ${FV_VISIT_TYPE_MAX} characters or fewer` });
      }
      updates.push("visit_type = ?");
      values.push(vt);
      changed.push("visit_type");
    }

    if ("status" in req.body) {
      const status = String(req.body.status);
      if (!FV_STATUSES.includes(status)) {
        return res.status(400).json({ error: `status must be one of: ${FV_STATUSES.join(", ")}` });
      }
      if (status !== visit.status) {
        updates.push("status = ?");
        values.push(status);
        changed.push(`status: ${visit.status} -> ${status}`);
        // completed_at tracks the first move into 'completed'; cleared on a move back.
        if (status === "completed") {
          updates.push("completed_at = UNIX_TIMESTAMP()");
        } else {
          updates.push("completed_at = NULL");
        }
      }
    }

    // Ref 43: installed_at lives on devices, NOT field_visits (like the other 5
    // hardware fields on the Hardware card - it stays visible on the device
    // regardless of visit history, rather than being scoped to one visit's
    // record). So this writes straight to the devices row instead of joining
    // the field_visits `updates`/`values` above, and isn't gated by the
    // `updates.length === 0` early-return below (an installed_at-only PATCH
    // must still take effect even though it changes nothing on field_visits).
    if ("installed_at" in req.body) {
      const raw = req.body.installed_at;
      if (raw === null || raw === undefined || raw === "") {
        await db.prepare("UPDATE devices SET installed_at = NULL WHERE id = ?").run(visit.device_id);
        changed.push("device.installed_at: cleared");
      } else {
        const installedAt = fvInstallDateOrNull(raw);
        if (!installedAt) {
          return res.status(400).json({ error: "installed_at must be a real calendar date (YYYY-MM-DD), not in the future" });
        }
        await db.prepare("UPDATE devices SET installed_at = ? WHERE id = ?").run(installedAt, visit.device_id);
        changed.push(`device.installed_at: ${installedAt}`);
      }
    }

    // Ref 52: warranty_expiry_date lives on devices, NOT field_visits - same
    // reasoning and same write path as installed_at directly above (stays
    // visible on the device regardless of visit history; not gated by the
    // `updates.length === 0` early-return below).
    if ("warranty_expiry_date" in req.body) {
      const raw = req.body.warranty_expiry_date;
      if (raw === null || raw === undefined || raw === "") {
        await db.prepare("UPDATE devices SET warranty_expiry_date = NULL WHERE id = ?").run(visit.device_id);
        changed.push("device.warranty_expiry_date: cleared");
      } else {
        const warrantyExpiry = fvCalendarDateOrNull(raw);
        if (!warrantyExpiry) {
          return res.status(400).json({ error: "warranty_expiry_date must be a real calendar date (YYYY-MM-DD)" });
        }
        await db.prepare("UPDATE devices SET warranty_expiry_date = ? WHERE id = ?").run(warrantyExpiry, visit.device_id);
        changed.push(`device.warranty_expiry_date: ${warrantyExpiry}`);
      }
    }

    if (updates.length === 0) {
      if (changed.length > 0) {
        logActivity(
          req.user.id,
          "field_visit_updated",
          `workspace: ${ws.name} (${ws.id}), visit: ${visit.id}, ${changed.join(", ")}`,
          visit.device_id,
          getClientIp(req),
          ws.id,
        );
      }
      const row = await db.prepare(`${fvSelect()} WHERE fv.id = ?`).get(visit.id);
      return res.json(fieldVisitRow(row));
    }

    values.push(visit.id);
    await db.prepare(`UPDATE field_visits SET ${updates.join(", ")} WHERE id = ?`).run(...values);

    logActivity(
      req.user.id,
      "field_visit_updated",
      `workspace: ${ws.name} (${ws.id}), visit: ${visit.id}, ${changed.join(", ")}`,
      visit.device_id,
      getClientIp(req),
      ws.id,
    );

    const row = await db.prepare(`${fvSelect()} WHERE fv.id = ?`).get(visit.id);
    res.json(fieldVisitRow(row));
  }),
);

// Permission + visit gate that runs BEFORE multer, so an unauthorized or bad
// request never lands a file on disk.
const fieldVisitPhotoGate = asyncHandler(async (req, res, next) => {
  const ws = await loadWorkspaceForFieldVisit(req, res);
  if (!ws) return;
  const visit = await db.prepare("SELECT * FROM field_visits WHERE id = ? AND workspace_id = ?").get(req.params.visitId, ws.id);
  if (!visit) return res.status(404).json({ error: "Field visit not found" });
  req.fvWorkspace = ws;
  req.fvVisit = visit;
  next();
});

// Multer with its errors (wrong type, too large) surfaced as 400, not 500.
function fieldVisitPhotoUpload(req, res, next) {
  fieldVisitUpload.single("photo")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}

// POST /:id/field-visits/:visitId/photos - upload ONE photo (multipart, field
// name "photo") with latitude / longitude / gps_accuracy_meters form fields.
// The GPS trio is REQUIRED and range-checked: a missing or out-of-range value
// REJECTS the upload (nothing is saved), it is never merely
// warned about - backend-enforced, matching every permission check here.
// The picture is encrypted in memory, then saved (lib/photo-files.js).
router.post(
  "/:id/field-visits/:visitId/photos",
  fieldVisitPhotoGate,
  fieldVisitPhotoUpload,
  asyncHandler(async (req, res) => {
    const { fvWorkspace: ws, fvVisit: visit } = req;

    if (!req.file) {
      return res.status(400).json({ error: "A photo file is required (multipart field 'photo')" });
    }

    const coords = sanitizeCoords(req.body?.latitude, req.body?.longitude);
    if (!coords) {
      return res.status(400).json({
        error: "latitude and longitude are required and must be valid coordinates (lat -90..90, lon -180..180, not 0,0)",
      });
    }
    const accuracy = fvFiniteInRange(req.body?.gps_accuracy_meters, 0, FV_GPS_ACCURACY_MAX_M);
    if (accuracy === null || accuracy <= 0) {
      return res.status(400).json({
        error: `gps_accuracy_meters is required and must be a number > 0 and <= ${FV_GPS_ACCURACY_MAX_M}`,
      });
    }

    let category = fvTrimOrNull(req.body?.photo_category, FV_PHOTO_CATEGORY_MAX);
    if (category) category = sanitizeString(category);

    const id = crypto.randomUUID();
    const w = piiFields.write("field_visit_photos", {
      latitude: coords.latitude,
      longitude: coords.longitude,
      gps_accuracy_meters: accuracy,
    });
    // The file first: a row never points to a file that isn't there.
    await photoFiles.savePhoto(piiCrypto(), id, req.file.buffer);
    try {
      await db
        .prepare(
          `INSERT INTO field_visit_photos (id, visit_id, filepath, ${w.columns}, photo_category)
           VALUES (?, ?, ?, ${w.marks}, ?)`,
        )
        .run(id, visit.id, id + extensionOf(req.file), ...w.values, category);
    } catch (e) {
      await photoFiles.deletePhoto(id).catch(() => {});
      throw e;
    }

    logActivity(
      req.user.id,
      "field_visit_photo_added",
      `workspace: ${ws.name} (${ws.id}), visit: ${visit.id}, photo: ${id}` +
        (category ? `, category: ${category}` : ""),
      visit.device_id,
      getClientIp(req),
      ws.id,
    );

    const row = await db.prepare("SELECT * FROM field_visit_photos WHERE id = ?").get(id);
    res.status(201).json(fieldVisitPhotoRow(row));

    // Best-effort, non-blocking: the upload is already done + responded.
    geocodePhotoPlace(id, coords.latitude, coords.longitude);
  }),
);

// GET /:id/field-visits/:visitId/photos/:photoId - the picture, decrypted after the permission
// check. No other route reaches the folder (test/field-visit-photo-files.test.js).
router.get(
  "/:id/field-visits/:visitId/photos/:photoId",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspaceForFieldVisitRead(req, res);
    if (!ws) return;
    const photo = await db
      .prepare(
        `SELECT p.* FROM field_visit_photos p
         JOIN field_visits fv ON fv.id = p.visit_id
         WHERE p.id = ? AND p.visit_id = ? AND fv.workspace_id = ?`,
      )
      .get(req.params.photoId, req.params.visitId, ws.id);
    if (!photo) return res.status(404).json({ error: "Photo not found" });

    let picture;
    try {
      picture = await photoFiles.readPhoto(piiCrypto(), photo.id);
    } catch (e) {
      if (!(e instanceof photoFiles.PhotoFileError)) throw e;
      console.error(`[field-visit-photo] the file of photo ${photo.id} can't be read: ${e.reason}`);
      return e.kind === "missing"
        ? res.status(404).json({ error: e.message, code: "PHOTO_FILE_MISSING" })
        : res.status(503).json({ error: e.message, code: "PHOTO_UNREADABLE" });
    }
    res.type(path.extname(photo.filepath) || ".bin");
    if (!/^image\//.test(res.get("Content-Type"))) res.type("application/octet-stream");
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    res.send(picture);
  }),
);

// --- Ref 28: data-platform export - admin visibility ----------------------
// (The "Extensibility & integrations" Ref 28 - unrelated to the earlier Android
// offline-resilience Ref 28 work.) Operational surface for the S3 landing-zone
// connector (services/data-platform-export.js, docs/data-platform-integration.md).
// Admin-only via loadWorkspace(req, res, true) - canAdminWorkspace, the same gate
// as this router's invites/members routes. This router is JWT_ONLY
// (config/api-surface.js), so an st_ API token can't reach either route: this is
// operational/admin surface, not BI data.

// GET /:id/data-platform-export/status - per-domain watermarks, enabled flag,
// last error. Readable even when the feature is off (reports enabled: false).
router.get(
  "/:id/data-platform-export/status",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "integrations.manage");
    if (!ws) return;
    res.json(await getExportStatus(db, ws.id));
  }),
);

// POST /:id/data-platform-export/run-now - one immediate sweep for THIS workspace
// only, so an admin can verify the S3 / Snowflake / Databricks setup without
// waiting for the interval. 409 when the feature is off or a sweep of this
// workspace is already in flight; 502 when the S3 write (or the run) failed.
router.post(
  "/:id/data-platform-export/run-now",
  asyncHandler(async (req, res) => {
    const ws = await loadWorkspace(req, res, "integrations.manage");
    if (!ws) return;
    if (!config.dataPlatformExport.enabled) {
      return res.status(409).json({
        error: "Data-platform export is not enabled on this instance (DATA_PLATFORM_EXPORT_ENABLED)",
      });
    }

    const run = await runDataPlatformExport(db, null, { workspaceIds: [ws.id] });
    if (!run.ran) return res.status(502).json({ error: run.error });
    const result = run.results[0];
    if (result.skipped) {
      return res.status(409).json({ error: "An export for this workspace is already running" });
    }

    logActivity(
      req.user.id,
      "data_platform_export_run",
      `workspace: ${ws.name} (${ws.id}), objects: ${result.written.length}` +
        (result.error ? `, error: ${result.error}` : ""),
      null,
      getClientIp(req),
      ws.id,
    );

    const status = await getExportStatus(db, ws.id);
    if (result.error) {
      return res.status(502).json({ error: result.error, written: result.written, status });
    }
    res.json({ ...result, status });
  }),
);

module.exports = router;

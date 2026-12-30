const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const { db } = require("../db/database");
const { canAdminOrg, canAccessOrg, canManageOrgRegions } = require("../lib/permissions");
const { accessibleWorkspaceIds, permissionsByWorkspace } = require("../lib/tenancy");
const { can } = require("../lib/workspace-permissions"); // Ref 7
const { isoDate, slaUptimeTarget, deviceAvailabilityRows, meanAvailability, slaStatus } = require("../lib/sla");
const { isPlatformRole } = require("../middleware/auth");
const { logActivity, auditOrWarn, auditInTx, getClientIp, auditRead } = require("../services/activity");
const { isOrgDemotion } = require("../lib/grant-direction"); // Phase 1C
const { asyncHandler } = require("../lib/async-handler");
const { pick, where, open, nameFor, emailForAudit } = require("../lib/pii-read");
const { toCsvRow } = require("../lib/csv");
const { renderXlsx, renderPdf } = require("../lib/report-export");
const { parseLifetimeDays } = require("../lib/token-lifetime"); // Ref 34
const config = require("../config"); // Ref 5: ssoTenantId gates SSO-only mode
const { closeRefusedSockets } = require("../lib/session-policy");
const { MAPPABLE_ROLES, MAX_CLAIM_LENGTH } = require("../lib/entra-role-sync"); // Ref 7
const { parseRole, resolveRow, PREFIX } = require("../lib/custom-roles"); // Ref 7: custom roles
const { REGION_LEVELS, MAX_REGION_DEPTH, REGIONAL_VIEWER, levelRank } = require("../lib/region-scope"); // Refs 49/67
const { isDuplicateKeyError } = require("../lib/outage-format");
const {
  validateWorkspaceName, lockOrgForWorkspaceNames, workspaceNameTaken, DUP_WORKSPACE_NAME,
} = require("../lib/workspace-name");

function formatTimestamp(epochSeconds) {
  if (epochSeconds === null || epochSeconds === undefined) return "";
  return new Date(epochSeconds * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

// Organization-member management. Operates on a target org specified by URL
// param, NOT the caller's currently active org - so this router does NOT use
// resolveTenancy. Permission is gated via canAdminOrg()/canAccessOrg() (mirrors
// routes/workspaces.js exactly, one tenancy layer up).
//
// Authorization tiers (see canAdminOrg/canAccessOrg in lib/permissions.js):
//   - platform_admin (owner tier, NOT platform_operator): full control, incl.
//     granting/revoking org_owner.
//   - org_owner of THIS org: can add/promote/demote/remove org_admin members
//     only. Cannot grant org_owner to anyone, cannot touch another org_owner
//     row (grantOwnerRole below gates this).
//   - org_admin: read-only (GET only - canAccessOrg, not canAdminOrg).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Ref 43: field_technician is a NON-privileged org membership - it grants
// org-wide field-visit logging (lib/permissions.canLogFieldVisit) and nothing
// else (canAccessOrg / canAdminOrg / canManageOrgRegions all still exclude it).
// Grantable by an org_owner or platform_admin here, same as org_admin;
// callerMayGrantRole only special-cases org_owner.
// Refs 49/67: regional_viewer is likewise non-privileged - read-only access to
// the workspaces inside its region scopes (GET/PUT .../region-scopes below), and
// nothing org-wide (canAccessOrg / canAdminOrg / canManageOrgRegions exclude it).
const ORG_ROLES = ["org_owner", "org_admin", "field_technician", "regional_viewer"];

// Load org by req.params.id and verify caller has the required level of
// access. Returns the org row on success. On failure, sends the appropriate
// response and returns null - caller bails on null. Mirrors loadWorkspace.
async function loadOrg(req, res, requireAdmin) {
  const org = await db
    .prepare("SELECT * FROM organizations WHERE id = ?")
    .get(req.params.id);
  if (!org) {
    res.status(404).json({ error: "Organization not found" });
    return null;
  }
  const allowed = requireAdmin
    ? await canAdminOrg(db, req.user, org)
    : await canAccessOrg(db, req.user, org);
  if (!allowed) {
    res.status(403).json({
      error: requireAdmin ? "Organization owner access required" : "Organization access required",
    });
    return null;
  }
  return org;
}

// Only platform_admin may grant/hold the org_owner role via this router - an
// org_owner caller is restricted to org_admin (see module doc above).
function callerMayGrantRole(req, role) {
  if (role !== "org_owner") return true;
  return isPlatformRole(req.user.role);
}

// GET /:id/members - any org member (org_owner/org_admin) or platform staff.
router.get(
  "/:id/members",
  auditRead,
  asyncHandler(async (req, res) => {
    const org = await loadOrg(req, res, false);
    if (!org) return;
    const members = open(await db
      .prepare(
        `
    SELECT u.id AS user_id, ${pick("users", "u", ["email", "name"])}, u.role AS platform_role, om.role, om.joined_at,
           ${pick("users", "inv", [["email", "invited_by_email"]])}
    FROM organization_members om
    JOIN users u ON u.id = om.user_id
    LEFT JOIN users inv ON inv.id = om.invited_by
    WHERE om.organization_id = ?
    ORDER BY om.joined_at ASC
  `,
      )
      .all(org.id));
    res.json(members);
  }),
);

// GET /:id/members/export?format=csv|xlsx|pdf|json - same membership data as
// GET /:id/members, same access tier (any org member may read/export the
// roster), rendered as a downloadable file via the shared report-export lib.
router.get(
  "/:id/members/export",
  asyncHandler(async (req, res) => {
    const org = await loadOrg(req, res, false);
    if (!org) return;
    const members = open(await db
      .prepare(
        `
    SELECT u.id AS user_id, ${pick("users", "u", ["email", "name"])}, u.role AS platform_role, om.role, om.joined_at,
           ${pick("users", "inv", [["email", "invited_by_email"]])}
    FROM organization_members om
    JOIN users u ON u.id = om.user_id
    LEFT JOIN users inv ON inv.id = om.invited_by
    WHERE om.organization_id = ?
    ORDER BY om.joined_at ASC
  `,
      )
      .all(org.id));

    const format = ["csv", "xlsx", "pdf", "json"].includes(req.query.format)
      ? req.query.format
      : "csv";

    const headers = ["Name", "Email", "Role", "Joined (UTC)", "Invited By", "User ID"];
    const dataRows = members.map((m) => [
      m.name || "",
      m.email,
      m.role,
      formatTimestamp(m.joined_at),
      m.invited_by_email || "",
      m.user_id,
    ]);

    const date = new Date().toISOString().slice(0, 10);
    const filenameBase = `org-members-${org.id}-${date}`;

    if (format === "json") {
      res.json({ columns: headers, rows: dataRows });
      return;
    }

    if (format === "xlsx") {
      const buffer = await renderXlsx("Org Members", headers, dataRows);
      res.set(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.set("Content-Disposition", `attachment; filename="${filenameBase}.xlsx"`);
      res.send(buffer);
      return;
    }

    if (format === "pdf") {
      const buffer = await renderPdf(`Org Members - ${org.name}`, headers, dataRows);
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

// POST /:id/members - add an EXISTING user (by email) to the org with a role.
// Owner-tier only (canAdminOrg). Does not create accounts and does not send an
// email invite - the target must already have a BeamOS account.
router.post(
  "/:id/members",
  asyncHandler(async (req, res) => {
    const org = await loadOrg(req, res, true);
    if (!org) return;

    const email = String(req.body?.email || "").trim().toLowerCase();
    const role = String(req.body?.role || "").trim();
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: "Valid email required" });
    }
    if (!ORG_ROLES.includes(role)) {
      return res.status(400).json({ error: `Role must be one of: ${ORG_ROLES.join(", ")}` });
    }
    if (!callerMayGrantRole(req, role)) {
      return res.status(403).json({ error: "Only a platform admin can grant the organization owner role" });
    }

    const by = where("users.email", email);
    const target = await db
      .prepare(`SELECT id FROM users WHERE ${by.sql}`)
      .get(by.param);
    if (!target) {
      return res.status(404).json({ error: "User not found" });
    }

    // A grant (Phase 1C): one transaction - this org's member rows locked (so a concurrent
    // add of the same user waits and then sees it: 409, not a duplicate-key 500), the
    // INSERT, and the audit row last. No audit row, no membership (503 AUDIT_UNAVAILABLE).
    const ALREADY_MEMBER = { error: "User is already a member of this organization" };
    let exists;
    try {
      exists = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
        const rows = await tx
          .prepare("SELECT user_id FROM organization_members WHERE organization_id = ? FOR UPDATE")
          .all(org.id);
        if (rows.some((r) => r.user_id === target.id)) return true;
        await tx
          .prepare("INSERT INTO organization_members (organization_id, user_id, role, invited_by) VALUES (?, ?, ?, ?)")
          .run(org.id, target.id, role, req.user.id);
        await auditInTx(tx, {
          userId: req.user.id,
          action: "org_member_added",
          details: `org: ${org.name} (${org.id}), target: ${email}, role: ${role}`,
          ipAddress: getClientIp(req),
          organizationId: org.id,
        });
        return false;
      })());
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      exists = true;
    }
    if (exists) return res.status(409).json(ALREADY_MEMBER);

    res.status(201).json({ user_id: target.id, email, role });
  }),
);

// PUT /:id/members/:userId - change an existing member's role. Owner-tier only.
router.put(
  "/:id/members/:userId",
  asyncHandler(async (req, res) => {
    const org = await loadOrg(req, res, true);
    if (!org) return;

    const newRole = String(req.body?.role || "").trim();
    if (!ORG_ROLES.includes(newRole)) {
      return res.status(400).json({ error: `Role must be one of: ${ORG_ROLES.join(", ")}` });
    }

    // Every check and the change run in ONE transaction that first locks all of this
    // org's member rows (FOR UPDATE): the last-owner count is then exact, so two
    // concurrent demotions can't both see "2 owners" and leave none. Refusals return
    // { status, body } and commit nothing.
    // Phase 1C: the direction is decided here, from the locked "before" role. A change that
    // is not strictly lower is a grant - its audit row is this transaction's last statement
    // (no row, no change: 503). A demotion keeps the awaited row after commit.
    const target = await emailForAudit(db, req.params.userId);
    const details = (before) => `org: ${org.name} (${org.id}), target: ${target}, role: ${before} -> ${newRole}`;
    const outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const rows = await tx
        .prepare("SELECT user_id, role FROM organization_members WHERE organization_id = ? FOR UPDATE")
        .all(org.id);
      const member = rows.find((r) => r.user_id === req.params.userId);
      if (!member) return { status: 404, body: { error: "Member not found" } };

      // Primary-owner lock: organizations.owner_user_id is a separate NOT NULL FK
      // (billing/cascade-delete authority - see lib/user-deletion.js) that this
      // router does not manage. Changing the role of that specific member would
      // desync RBAC from it, so it's blocked here regardless of caller tier.
      // Ownership transfer is a deliberately separate, not-yet-built feature.
      if (req.params.userId === org.owner_user_id) {
        return { status: 403, body: { error: "Cannot change the organization's primary owner - transfer ownership first" } };
      }

      if (!callerMayGrantRole(req, newRole)) {
        return { status: 403, body: { error: "Only a platform admin can grant the organization owner role" } };
      }
      // An org_owner caller may only touch org_admin rows (not other org_owner
      // rows) - canAdminOrg already let them in, but role-scope them here too.
      if (member.role === "org_owner" && !isPlatformRole(req.user.role)) {
        return { status: 403, body: { error: "Only a platform admin can change another organization owner" } };
      }

      if (member.role === "org_owner" && newRole !== "org_owner" && rows.filter((r) => r.role === "org_owner").length <= 1) {
        return { status: 409, body: { error: "Cannot demote the last organization owner" } };
      }

      // Ref 7: a manual role change makes the membership manual (source NULL), so
      // the Entra role sync never changes or removes it afterwards.
      await tx
        .prepare("UPDATE organization_members SET role = ?, source = NULL WHERE organization_id = ? AND user_id = ?")
        .run(newRole, org.id, req.params.userId);
      // Refs 49/67: leaving regional_viewer drops the member's region scopes in the
      // same transaction, so old scopes can never come back with the role.
      if (member.role === REGIONAL_VIEWER && newRole !== REGIONAL_VIEWER) {
        await tx
          .prepare("DELETE FROM region_viewer_scopes WHERE organization_id = ? AND user_id = ?")
          .run(org.id, req.params.userId);
      }
      const grant = member.role !== newRole && !isOrgDemotion(member.role, newRole);
      if (grant) {
        await auditInTx(tx, {
          userId: req.user.id, action: "org_member_role_changed", details: details(member.role),
          ipAddress: getClientIp(req), organizationId: org.id,
        });
      }
      return { before: member.role, grant };
    })());
    if (outcome.status) return res.status(outcome.status).json(outcome.body);
    if (outcome.before !== newRole && !outcome.grant) {
      await auditOrWarn({
        userId: req.user.id, action: "org_member_role_changed", details: details(outcome.before),
        target: req.params.userId, ipAddress: getClientIp(req), organizationId: org.id,
      });
    }

    res.json({ user_id: req.params.userId, role: newRole });
  }),
);

// DELETE /:id/members/:userId - remove a member. Owner-tier only.
router.delete(
  "/:id/members/:userId",
  asyncHandler(async (req, res) => {
    const org = await loadOrg(req, res, true);
    if (!org) return;

    // Same locked check-then-act as PUT: the last-owner count is taken with every
    // member row of this org locked, in the transaction that deletes.
    const outcome = await db.transaction(async (tx) => {
      const rows = await tx
        .prepare("SELECT user_id, role FROM organization_members WHERE organization_id = ? FOR UPDATE")
        .all(org.id);
      const member = rows.find((r) => r.user_id === req.params.userId);
      if (!member) return { status: 404, body: { error: "Member not found" } };

      // Same primary-owner lock as PUT.
      if (req.params.userId === org.owner_user_id) {
        return { status: 403, body: { error: "Cannot remove the organization's primary owner - transfer ownership first" } };
      }

      if (member.role === "org_owner" && !isPlatformRole(req.user.role)) {
        return { status: 403, body: { error: "Only a platform admin can remove another organization owner" } };
      }

      if (member.role === "org_owner" && rows.filter((r) => r.role === "org_owner").length <= 1) {
        return { status: 409, body: { error: "Cannot remove the last organization owner" } };
      }

      await tx
        .prepare("DELETE FROM organization_members WHERE organization_id = ? AND user_id = ?")
        .run(org.id, req.params.userId);
      return null;
    })();
    if (outcome) return res.status(outcome.status).json(outcome.body);

    const target = await emailForAudit(db, req.params.userId);
    logActivity(
      req.user.id,
      "org_member_removed",
      `org: ${org.name} (${org.id}), target: ${target}`,
      null,
      getClientIp(req),
      null,
      org.id,
    );

    res.json({ success: true });
  }),
);

// ===================== Regions (Phase 3 Stage A) =====================
// Per-org regional structure. Tier: org_owner / org_admin of THIS org, or a
// platform owner-role (canManageOrgRegions — deliberately broader than the
// owner-only canAdminOrg used for membership, narrower than canAccessOrg which
// also admits platform_operator). URL param is :orgId here (nested resource);
// the members routes above use :id — both resolve on this one router fine.

const REGION_NAME_MAX = 80;

async function loadOrgForRegions(req, res) {
  const org = await db
    .prepare("SELECT * FROM organizations WHERE id = ?")
    .get(req.params.orgId);
  if (!org) {
    res.status(404).json({ error: "Organization not found" });
    return null;
  }
  if (!(await canManageOrgRegions(db, req.user, org))) {
    res.status(403).json({ error: "Organization admin access required" });
    return null;
  }
  return org;
}

function validRegionName(res, raw) {
  const name = String(raw || "").trim();
  if (!name) {
    res.status(400).json({ error: "Name required" });
    return null;
  }
  if (name.length > REGION_NAME_MAX) {
    res.status(400).json({ error: `Name must be ${REGION_NAME_MAX} characters or fewer` });
    return null;
  }
  return name;
}

// GET /:orgId/regions — list this org's regions + how many workspaces each holds.
// Refs 49/67: a flat list carrying level and parent_id; the UI builds the tree.
router.get(
  "/:orgId/regions",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const regions = await db
      .prepare(
        `SELECT r.id, r.name, r.level, r.parent_id, r.created_at, r.updated_at,
                (SELECT COUNT(*) FROM workspaces w WHERE w.region_id = r.id) AS workspace_count
         FROM regions r WHERE r.organization_id = ? ORDER BY r.name, r.id`,
      )
      .all(org.id);
    res.json(regions);
  }),
);

// GET /:orgId/regions/sla-overview?start=YYYY-MM-DD&end=YYYY-MM-DD
// Phase 3 Stage B — per-region SLA rollup. Spans workspaces, so it is NOT gated
// on a single-workspace role: any user who can reach at least one workspace in
// this org sees it, and the numbers are scoped to exactly the workspaces they
// can reach (accessibleWorkspaceIds — the same cross-org access logic /me and
// socket-room scoping use). Not org-admin-only: a plain workspace_member gets a
// correct rollup covering only their workspace(s), never a leak of the rest.
// Uses the shared lib/sla.js uptime calc so the numbers agree with the
// per-device SLA overview. "Unassigned" is a bucket for region-less workspaces
// (only shown if the caller can see one). A region with no visible workspace is
// omitted entirely. Ref 7: "can reach" also means holding reports.view there
// (lib/tenancy.permissionsByWorkspace); with no such workspace the answer is 403.
router.get(
  "/:orgId/regions/sla-overview",
  asyncHandler(async (req, res) => {
    const org = await db
      .prepare("SELECT id, name FROM organizations WHERE id = ?")
      .get(req.params.orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    const accessible = new Set(await accessibleWorkspaceIds(req.user.id, req.user.role));
    const orgWorkspaces = await db
      .prepare(
        `SELECT w.id, w.region_id, r.name AS region_name
         FROM workspaces w LEFT JOIN regions r ON r.id = w.region_id
         WHERE w.organization_id = ?`,
      )
      .all(org.id);
    // Ref 7: SLA figures are a report - only the workspaces where the caller holds
    // reports.view count (every built-in path holds it; a custom role may not).
    const reachable = orgWorkspaces.filter((w) => accessible.has(w.id));
    const perms = await permissionsByWorkspace(
      req.user.id, req.user.role, reachable.map((w) => ({ id: w.id, organization_id: org.id })),
    );
    const visible = reachable.filter((w) => can({ permissions: perms.get(w.id) }, "reports.view"));
    if (!visible.length) {
      return res.status(403).json({ error: "No workspaces in this organization where you can view reports" });
    }

    const startDate = req.query.start || isoDate(new Date(Date.now() - 30 * 86400000));
    const endDate = req.query.end || isoDate(new Date());
    const target = slaUptimeTarget();

    const visibleIds = visible.map((w) => w.id);
    const ph = visibleIds.map(() => "?").join(",");

    const deviceRows = await db
      .prepare(`SELECT id, workspace_id FROM devices WHERE workspace_id IN (${ph})`)
      .all(...visibleIds);
    const availRows = await deviceAvailabilityRows(db, {
      startDate,
      endDate,
      scope: {
        sql: ` AND device_id IN (SELECT id FROM devices WHERE workspace_id IN (${ph}))`,
        params: visibleIds,
      },
    });
    const availByDevice = new Map(availRows.map((r) => [r.device_id, r]));
    const wsRegionKey = new Map(visible.map((w) => [w.id, w.region_id || "__unassigned__"]));

    const buckets = new Map();
    for (const w of visible) {
      const key = w.region_id || "__unassigned__";
      if (!buckets.has(key)) {
        buckets.set(key, {
          region_id: w.region_id || null,
          region_name: w.region_id ? w.region_name : "Unassigned",
          workspaceCount: 0,
          deviceIds: [],
        });
      }
      buckets.get(key).workspaceCount += 1;
    }
    for (const d of deviceRows) {
      buckets.get(wsRegionKey.get(d.workspace_id)).deviceIds.push(d.id);
    }

    const regions = [...buckets.values()]
      .map((b) => {
        const rows = b.deviceIds.map((id) => availByDevice.get(id)).filter(Boolean);
        const { avgPct, devicesWithData } = meanAvailability(rows);
        return {
          region_id: b.region_id,
          region_name: b.region_name,
          workspace_count: b.workspaceCount,
          device_count: b.deviceIds.length,
          devices_with_data: devicesWithData,
          avg_uptime_pct: avgPct,
          sla_status: slaStatus(avgPct, target),
        };
      })
      .sort(
        (a, b) =>
          (a.region_id === null) - (b.region_id === null) ||
          a.region_name.localeCompare(b.region_name),
      );

    res.json({
      organization_id: org.id,
      target: { uptime_target_pct: target },
      period: { start: startDate, end: endDate },
      regions,
    });
  }),
);

// ---- Refs 49/67: region tree ----
// level: region > cluster > area > territory (PMI: RTMM, CM, ASM, TSE). A parent
// must be a strictly HIGHER level (skipping levels is fine), so a tree is at most
// four deep and a cycle can't be built. Names are unique among siblings (same
// parent, same org). The checks below run in the app; the schema backs them up
// (composite same-org parent FK, UNIQUE(organization_id, parent_key, name)).
const isBlank = (v) => v === undefined || v === null || v === "";

function validRegionLevel(res, raw) {
  const level = isBlank(raw) ? "region" : raw;
  if (!REGION_LEVELS.includes(level)) {
    res.status(400).json({ error: `level must be one of: ${REGION_LEVELS.join(", ")}` });
    return null;
  }
  return level;
}

// The refusal message when `parent` can't hold a region of `level`, else null.
function parentLevelError(parent, level) {
  if (levelRank(parent.level || "region") < levelRank(level)) return null;
  return `A ${level} cannot sit under a ${parent.level || "region"}: the parent must be a higher level (${REGION_LEVELS.join(" > ")})`;
}

// `handle`: db, or a transaction's tx (the region PATCH reads it inside its transaction).
async function siblingNameTaken(orgId, parentId, name, exceptId = null, handle = db) {
  const row = await handle
    .prepare(
      "SELECT 1 AS hit FROM regions WHERE organization_id = ? AND COALESCE(parent_id, '') = ? AND name = ? AND id <> ?",
    )
    .get(orgId, parentId || "", name, exceptId || "");
  return !!row;
}

const DUP_REGION_NAME = "A region with that name already exists under this parent";

// POST /:orgId/regions  { name, level?, parent_id? } - level defaults to 'region'
// (top level), which keeps the original { name }-only callers working.
router.post(
  "/:orgId/regions",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const body = req.body || {};
    const name = validRegionName(res, body.name);
    if (!name) return;
    const level = validRegionLevel(res, body.level);
    if (!level) return;
    const parentId = isBlank(body.parent_id) ? null : body.parent_id;
    if (parentId !== null && typeof parentId !== "string") {
      return res.status(400).json({ error: "parent_id must be a region id or null" });
    }
    // One transaction: the parent is read locked before its level is checked, so a
    // concurrent level change of the parent (PATCH, which locks the same row) can't slip in
    // between the check and the insert and leave a child at or above its parent's level.
    const id = crypto.randomUUID();
    let refused;
    try {
      refused = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
        if (parentId) {
          const parent = await tx
            .prepare("SELECT id, level FROM regions WHERE id = ? AND organization_id = ? FOR UPDATE")
            .get(parentId, org.id);
          if (!parent) return { status: 400, body: { error: "parent_id is not a region of this organization" } };
          const levelError = parentLevelError(parent, level);
          if (levelError) return { status: 400, body: { error: levelError } };
        }
        if (await siblingNameTaken(org.id, parentId, name, null, tx)) return { status: 409, body: { error: DUP_REGION_NAME } };
        await tx
          .prepare("INSERT INTO regions (id, organization_id, name, level, parent_id) VALUES (?, ?, ?, ?, ?)")
          .run(id, org.id, name, level, parentId);
        return null;
      })());
    } catch (e) {
      if (isDuplicateKeyError(e)) return res.status(409).json({ error: DUP_REGION_NAME });
      throw e;
    }
    if (refused) return res.status(refused.status).json(refused.body);
    // Not a grant (an empty region exposes nothing): awaited row after the change.
    await auditOrWarn({
      userId: req.user.id,
      action: "region_created",
      details: `org: ${org.name} (${org.id}), region: ${name}, level: ${level}${parentId ? `, parent: ${parentId}` : ""}`,
      target: id,
      ipAddress: getClientIp(req),
      organizationId: org.id,
    });
    res.status(201).json({ id, organization_id: org.id, name, level, parent_id: parentId, workspace_count: 0 });
  }),
);

// PATCH /:orgId/regions/:id  { name?, level?, parent_id? } - rename and/or move.
// Re-validated against the (new) parent, which must stay higher, and against every
// child, which must stay lower. A region can't move under itself or a descendant.
router.patch(
  "/:orgId/regions/:id",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const found = await db
      .prepare("SELECT id FROM regions WHERE id = ? AND organization_id = ?")
      .get(req.params.id, org.id);
    if (!found) return res.status(404).json({ error: "Region not found" });

    const body = req.body || {};
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    if (!has("name") && !has("level") && !has("parent_id")) {
      return res.status(400).json({ error: "Nothing to update: send name, level and/or parent_id" });
    }
    let newName;
    if (has("name")) {
      newName = validRegionName(res, body.name);
      if (!newName) return;
    }
    let newLevel;
    if (has("level")) {
      newLevel = validRegionLevel(res, body.level);
      if (!newLevel) return;
    }
    let newParentId;
    if (has("parent_id")) {
      newParentId = isBlank(body.parent_id) ? null : body.parent_id;
      if (newParentId !== null && typeof newParentId !== "string") {
        return res.status(400).json({ error: "parent_id must be a region id or null" });
      }
    }

    // One transaction: the region, its (new) parent and its children are read locked, so
    // the parent-higher / child-lower / no-cycle checks can't be undone by a concurrent
    // move or level change of a neighbour before this one commits (two such changes are
    // serialized; a deadlock between them is retried and the loser re-checks).
    // Phase 1C: a move (parent or level change) is a grant - regional viewers scoped to an
    // ancestor can see different workspaces - so its audit row is this transaction's last
    // statement (no row, no change: 503). A rename is not: awaited row after commit.
    let outcome;
    try {
      outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
        const region = await tx
          .prepare("SELECT * FROM regions WHERE id = ? AND organization_id = ? FOR UPDATE")
          .get(req.params.id, org.id);
        if (!region) return { status: 404, body: { error: "Region not found" } };
        const name = newName !== undefined ? newName : region.name;
        const level = newLevel !== undefined ? newLevel : region.level || "region";
        const parentId = newParentId !== undefined ? newParentId : region.parent_id || null;

        if (parentId) {
          if (parentId === region.id) return { status: 400, body: { error: "A region cannot be its own parent" } };
          const parent = await tx
            .prepare("SELECT id, level FROM regions WHERE id = ? AND organization_id = ? FOR UPDATE")
            .get(parentId, org.id);
          if (!parent) return { status: 400, body: { error: "parent_id is not a region of this organization" } };
          const descendant = await tx
            .prepare(
              `WITH RECURSIVE sub (id, depth) AS (
                 SELECT id, 1 FROM regions WHERE parent_id = ? AND organization_id = ?
                 UNION ALL
                 SELECT c.id, sub.depth + 1 FROM regions c JOIN sub ON c.parent_id = sub.id
                  WHERE c.organization_id = ? AND sub.depth < ${MAX_REGION_DEPTH}
               )
               SELECT 1 AS hit FROM sub WHERE id = ? LIMIT 1`,
            )
            .get(region.id, org.id, org.id, parentId);
          if (descendant) return { status: 400, body: { error: "A region cannot move under one of its own descendants" } };
          const levelError = parentLevelError(parent, level);
          if (levelError) return { status: 400, body: { error: levelError } };
        }

        const children = await tx
          .prepare("SELECT name, level FROM regions WHERE parent_id = ? AND organization_id = ? FOR UPDATE")
          .all(region.id, org.id);
        const blocking = children.find((c) => levelRank(c.level || "region") <= levelRank(level));
        if (blocking) {
          return {
            status: 400,
            body: { error: `A ${level} would not be above its child "${blocking.name}" (${blocking.level || "region"}): every child must stay a lower level` },
          };
        }

        if ((name !== region.name || parentId !== (region.parent_id || null)) && (await siblingNameTaken(org.id, parentId, name, region.id, tx))) {
          return { status: 409, body: { error: DUP_REGION_NAME } };
        }

        await tx
          .prepare("UPDATE regions SET name = ?, level = ?, parent_id = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
          .run(name, level, parentId, region.id);
        const moved = level !== (region.level || "region") || parentId !== (region.parent_id || null);
        if (moved) {
          await auditInTx(tx, {
            userId: req.user.id,
            action: "region_moved",
            details: `org: ${org.name} (${org.id}), region: ${name} (${region.id}), level: ${region.level || "region"} -> ${level}, parent: ${region.parent_id || "none"} -> ${parentId || "none"}`,
            ipAddress: getClientIp(req),
            organizationId: org.id,
          });
        }
        return { oldName: region.name, name, level, parentId };
      })());
    } catch (e) {
      if (isDuplicateKeyError(e)) return res.status(409).json({ error: DUP_REGION_NAME });
      throw e;
    }
    if (outcome.status) return res.status(outcome.status).json(outcome.body);
    const { oldName, name, level, parentId } = outcome;
    if (name !== oldName) {
      await auditOrWarn({
        userId: req.user.id,
        action: "region_renamed",
        details: `org: ${org.name} (${org.id}), region: ${oldName} -> ${name}`,
        target: req.params.id,
        ipAddress: getClientIp(req),
        organizationId: org.id,
      });
    }
    res.json({ id: req.params.id, organization_id: org.id, name, level, parent_id: parentId });
  }),
);

// DELETE /:orgId/regions/:id — refused (409) while the region has child regions.
// Otherwise workspaces assigned to it are UNASSIGNED (region_id -> NULL), never
// deleted, and any regional_viewer scope on it goes too (FK cascade - access
// fails closed). The explicit UPDATE below is the contract; the
// workspaces.region_id ON DELETE SET NULL FK is a backstop for other delete
// paths (e.g. org cascade).
router.delete(
  "/:orgId/regions/:id",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const region = await db
      .prepare("SELECT * FROM regions WHERE id = ? AND organization_id = ?")
      .get(req.params.id, org.id);
    if (!region) return res.status(404).json({ error: "Region not found" });
    const child = await db
      .prepare("SELECT 1 AS hit FROM regions WHERE parent_id = ? AND organization_id = ? LIMIT 1")
      .get(region.id, org.id);
    if (child) {
      return res.status(409).json({ error: "This region has child regions. Delete or move them first." });
    }

    const unassigned = (
      await db.prepare("SELECT COUNT(*) AS c FROM workspaces WHERE region_id = ?").get(region.id)
    ).c;
    await db.prepare("UPDATE workspaces SET region_id = NULL WHERE region_id = ?").run(region.id);
    await db.prepare("DELETE FROM regions WHERE id = ?").run(region.id);

    logActivity(
      req.user.id,
      "region_deleted",
      `org: ${org.name} (${org.id}), region: ${region.name}, workspaces unassigned: ${unassigned}`,
      null,
      getClientIp(req),
      null,
      org.id,
    );
    res.json({ success: true, workspaces_unassigned: unassigned });
  }),
);

// ---- Workspaces ----
// POST /:orgId/workspaces  { name, region_id? } - create a named workspace in this org
// (PMI: one per territory). Same gate as regions: platform owner-role, or org_owner /
// org_admin of THIS org (canManageOrgRegions); platform_operator, field_technician,
// regional_viewer and workspace-level roles get 403. No workspace_members row is
// added: org owners/admins already administer every workspace of their org, and
// platform admins see them all.
//
// Names are unique per org, ignoring case and surrounding spaces (lib/workspace-name.js,
// shared with PATCH /api/workspaces/:id). One transaction: the org row is locked so a
// concurrent create/rename can't take the same name, region_id (optional) must be a
// region of this org, and the workspace_created audit row comes last. Creating a
// workspace is a grant - in a region it is visible to that region's viewers, and it
// is visible to the org's admins either way - so no audit row means no workspace (503).
router.post(
  "/:orgId/workspaces",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const body = req.body || {};
    const { name, error } = validateWorkspaceName(body.name);
    if (error) return res.status(400).json({ error });
    const regionId = isBlank(body.region_id) ? null : body.region_id;
    if (regionId !== null && typeof regionId !== "string") {
      return res.status(400).json({ error: "region_id must be a region id or null" });
    }

    const id = crypto.randomUUID();
    const refused = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      await lockOrgForWorkspaceNames(tx, org.id);
      if (await workspaceNameTaken(tx, org.id, name)) {
        return { status: 409, body: { error: DUP_WORKSPACE_NAME } };
      }
      if (regionId) {
        const region = await tx
          .prepare("SELECT id FROM regions WHERE id = ? AND organization_id = ? FOR UPDATE")
          .get(regionId, org.id);
        if (!region) return { status: 400, body: { error: "Region not found in this organization" } };
      }
      await tx
        .prepare("INSERT INTO workspaces (id, organization_id, name, created_by, region_id) VALUES (?, ?, ?, ?, ?)")
        .run(id, org.id, name, req.user.id, regionId);
      await auditInTx(tx, {
        userId: req.user.id,
        action: "workspace_created",
        details: `org: ${org.name} (${org.id}), workspace: ${name} (${id}), region: ${regionId || "none"}`,
        ipAddress: getClientIp(req),
        workspaceId: id,
        organizationId: org.id,
      });
      return null;
    })());
    if (refused) return res.status(refused.status).json(refused.body);

    req.workspaceId = id; // attribute the generic request row to the new workspace
    res.status(201).json({ id, organization_id: org.id, name, region_id: regionId });
  }),
);

// ---- Refs 49/67: regional_viewer scopes ----
// GET/PUT /:orgId/members/:userId/region-scopes. Same gate as regions (org_owner /
// org_admin of THIS org, or a platform owner-role). PUT replaces the whole set in
// one transaction; the member must hold regional_viewer in this org, and every
// region must belong to this org. An empty list is allowed (no access).
const MAX_REGION_SCOPES = 500;

async function loadRegionalMember(req, res, org) {
  const member = open(await db
    .prepare(
      `SELECT om.role, ${pick("users", "u", ["email"])} FROM organization_members om JOIN users u ON u.id = om.user_id
       WHERE om.organization_id = ? AND om.user_id = ?`,
    )
    .get(org.id, req.params.userId));
  if (!member) {
    res.status(404).json({ error: "Member not found" });
    return null;
  }
  return member;
}

async function scopeView(orgId, userId, role) {
  const regions = await db
    .prepare(
      `SELECT r.id, r.name, r.level, r.parent_id FROM region_viewer_scopes s
       JOIN regions r ON r.id = s.region_id AND r.organization_id = s.organization_id
       WHERE s.organization_id = ? AND s.user_id = ? ORDER BY r.name, r.id`,
    )
    .all(orgId, userId);
  return { organization_id: orgId, user_id: userId, role, region_ids: regions.map((r) => r.id), regions };
}

router.get(
  "/:orgId/members/:userId/region-scopes",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const member = await loadRegionalMember(req, res, org);
    if (!member) return;
    res.json(await scopeView(org.id, req.params.userId, member.role));
  }),
);

router.put(
  "/:orgId/members/:userId/region-scopes",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const member = await loadRegionalMember(req, res, org);
    if (!member) return;
    if (member.role !== REGIONAL_VIEWER) {
      return res.status(400).json({ error: "Region scopes apply only to members with the regional_viewer role" });
    }
    const raw = req.body?.region_ids;
    if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || !v)) {
      return res.status(400).json({ error: "region_ids must be an array of region ids (it may be empty)" });
    }
    const regionIds = [...new Set(raw)];
    if (regionIds.length > MAX_REGION_SCOPES) {
      return res.status(400).json({ error: `At most ${MAX_REGION_SCOPES} region scopes per member` });
    }
    if (regionIds.length) {
      const found = new Set(
        (await db
          .prepare(`SELECT id FROM regions WHERE organization_id = ? AND id IN (${regionIds.map(() => "?").join(",")})`)
          .all(org.id, ...regionIds)).map((r) => r.id),
      );
      const foreign = regionIds.filter((id) => !found.has(id));
      if (foreign.length) {
        return res.status(400).json({ error: `Not regions of this organization: ${foreign.join(", ")}` });
      }
    }

    // One transaction: the member's row is locked and the role re-checked HERE (a role
    // change away from regional_viewer deletes the scopes in its own transaction, so a
    // check made before this transaction could let old-role scopes come back), then the
    // current scopes are read locked ("before") and replaced.
    // Phase 1C: adding any region is a grant - its audit row is this transaction's last
    // statement (no row, no change: 503). Pure narrowing (or no change) keeps the awaited
    // row after commit.
    const list = (ids) => `[${[...ids].sort().join(", ")}]`;
    const details = (before) => `org: ${org.name} (${org.id}), target: ${nameFor(member.email, req.params.userId)}, regions: ${before} -> ${list(regionIds)}`;
    const outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const cur = await tx
        .prepare("SELECT role FROM organization_members WHERE organization_id = ? AND user_id = ? FOR UPDATE")
        .get(org.id, req.params.userId);
      if (!cur) return { status: 404, body: { error: "Member not found" } };
      if (cur.role !== REGIONAL_VIEWER) {
        return { status: 400, body: { error: "Region scopes apply only to members with the regional_viewer role" } };
      }
      const prev = (await tx
        .prepare("SELECT region_id FROM region_viewer_scopes WHERE organization_id = ? AND user_id = ? FOR UPDATE")
        .all(org.id, req.params.userId)).map((r) => r.region_id);
      await tx.prepare("DELETE FROM region_viewer_scopes WHERE organization_id = ? AND user_id = ?").run(org.id, req.params.userId);
      const ins = tx.prepare(
        "INSERT INTO region_viewer_scopes (organization_id, user_id, region_id, created_by) VALUES (?, ?, ?, ?)",
      );
      for (const id of regionIds) await ins.run(org.id, req.params.userId, id, req.user.id);
      const grant = regionIds.some((id) => !prev.includes(id));
      if (grant) {
        await auditInTx(tx, {
          userId: req.user.id, action: "region_scopes_set", details: details(list(prev)),
          ipAddress: getClientIp(req), organizationId: org.id,
        });
      }
      return { before: list(prev), grant };
    })());
    if (outcome.status) return res.status(outcome.status).json(outcome.body);
    if (!outcome.grant) {
      await auditOrWarn({
        userId: req.user.id, action: "region_scopes_set", details: details(outcome.before),
        target: req.params.userId, ipAddress: getClientIp(req), organizationId: org.id,
      });
    }
    res.json(await scopeView(org.id, req.params.userId, REGIONAL_VIEWER));
  }),
);

// ===================== TOKEN LIFETIME POLICY (Ref 34) =====================
// Admin-defined maximum lifetime of programmatic access: one org-level cap,
// organizations.max_token_lifetime_days (NULL = no cap), that apiTokenAuth and
// scimAuth check against each st_ / scim_ token's AGE on every request - so a
// change here is retroactive and immediate (lib/token-lifetime.js has the full
// rationale and what is deliberately out of scope).
//
// Authorization: org-level config, so the same tier as regions -
// canManageOrgRegions (platform owner-role, or org_owner / org_admin of THIS
// org; NOT platform_operator, NOT workspace roles) via loadOrgForRegions. That
// is the same tier lib/permissions.requireOrgAdmin enforces, but requireOrgAdmin
// itself can't be used on this router: it reads req.orgRole / req.isPlatformAdmin,
// which resolveTenancy sets for the caller's ACTIVE workspace's org - this router
// runs without resolveTenancy and targets the org in the URL, so requireOrgAdmin
// would 403 everyone here (and, if tenancy were added, would authorize against
// the wrong org).
function tokenPolicyView(org) {
  return { organization_id: org.id, max_token_lifetime_days: org.max_token_lifetime_days ?? null };
}

// GET /:orgId/token-policy
router.get(
  "/:orgId/token-policy",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    res.json(tokenPolicyView(org));
  }),
);

// PATCH /:orgId/token-policy  { max_token_lifetime_days: 1..3650 | null }
router.patch(
  "/:orgId/token-policy",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, "max_token_lifetime_days")) {
      return res.status(400).json({ error: "max_token_lifetime_days is required (an integer number of days, or null for no cap)" });
    }
    const parsed = parseLifetimeDays(req.body.max_token_lifetime_days);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    // "before" is read under a row lock in the same transaction as the UPDATE (not from
    // the org row loaded above, which a concurrent change can make stale - that let a
    // real change go unlogged), so changes are recorded in the order they applied.
    // Phase 1C: raising or removing the cap retroactively revives tokens it had expired -
    // a grant, audited in this transaction (no row, no change: 503). Setting or lowering it
    // only restricts - the awaited row after commit.
    const audit = (before) => ({
      userId: req.user.id,
      action: "org_token_lifetime_changed",
      details: `org: ${org.name} (${org.id}), max_token_lifetime_days: ${before ?? "none"} -> ${parsed.value ?? "none"}`,
      ipAddress: getClientIp(req),
      organizationId: org.id,
    });
    const loosens = (before) => before != null && (parsed.value == null || parsed.value > before);
    const before = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const cur = await tx
        .prepare("SELECT max_token_lifetime_days FROM organizations WHERE id = ? FOR UPDATE")
        .get(org.id);
      const prev = cur ? cur.max_token_lifetime_days ?? null : null;
      await tx
        .prepare("UPDATE organizations SET max_token_lifetime_days = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
        .run(parsed.value, org.id);
      if (loosens(prev)) await auditInTx(tx, audit(prev));
      return prev;
    })());
    if (before !== parsed.value && !loosens(before)) {
      await auditOrWarn({ ...audit(before), target: org.id });
    }
    res.json(tokenPolicyView({ ...org, max_token_lifetime_days: parsed.value }));
  }),
);

// ---- Ref 5: SSO-only mode (organizations.sso_only) ----
// Same gate as token-policy (loadOrgForRegions). Enforcement lives in
// routes/auth.js via lib/sso-policy.js. Enabling needs SSO_TENANT_ID (otherwise
// there is no verified Microsoft login to require), and - so an admin can't lock
// themselves out - a caller whose current session is a verified Microsoft sign-in
// (the only kind an SSO-only organization keeps: lib/session-policy.js). Platform
// admins are exempt from that check (they are exempt from enforcement too).
// Disabling is always allowed, from any session the policy still accepts. The
// tenant id itself is never returned.
function authPolicyView(org, req) {
  const ssoTenantConfigured = !!config.ssoTenantId;
  return {
    organization_id: org.id,
    sso_only: !!org.sso_only,
    sso_tenant_configured: ssoTenantConfigured,
    caller_can_enable:
      ssoTenantConfigured && (isPlatformRole(req.user.role) || req.authMethod === "microsoft"),
  };
}

// GET /:orgId/auth-policy
router.get(
  "/:orgId/auth-policy",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    res.json(authPolicyView(org, req));
  }),
);

// PATCH /:orgId/auth-policy  { sso_only: boolean }
router.patch(
  "/:orgId/auth-policy",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    if (!req.body || typeof req.body.sso_only !== "boolean") {
      return res.status(400).json({ error: "sso_only is required (true or false)" });
    }
    const next = req.body.sso_only;
    if (next) {
      if (!config.ssoTenantId) {
        return res.status(400).json({
          error: "SSO-only mode needs Microsoft sign-in restricted to your tenant. Ask the server administrator to set SSO_TENANT_ID first.",
        });
      }
      if (!isPlatformRole(req.user.role) && req.authMethod !== "microsoft") {
        return res.status(403).json({
          error: "Sign in with Microsoft before enabling SSO-only, so you don't lock yourself out.",
        });
      }
    }

    // "before" from a locked read in the UPDATE's transaction (see token-policy above).
    // Phase 1C: disabling SSO-only re-opens password / Google sign-in - a grant, audited
    // in this transaction (no row, no change: 503). Enabling only restricts - the awaited
    // row after commit.
    const audit = (before) => ({
      userId: req.user.id,
      action: "org_sso_only_changed",
      details: `org: ${org.name} (${org.id}), sso_only: ${before} -> ${next}`,
      ipAddress: getClientIp(req),
      organizationId: org.id,
    });
    const before = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const cur = await tx.prepare("SELECT sso_only FROM organizations WHERE id = ? FOR UPDATE").get(org.id);
      const prev = !!(cur && cur.sso_only);
      await tx
        .prepare("UPDATE organizations SET sso_only = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
        .run(next ? 1 : 0, org.id);
      if (prev && !next) await auditInTx(tx, audit(prev));
      return prev;
    })());
    if (!before && next) {
      await auditOrWarn({ ...audit(before), target: org.id });
      // HTTP requests meet the session rule on their next call; an open dashboard socket
      // was authenticated once, at connect, so the ones it now refuses are closed here.
      await closeRefusedSockets(req.app.get("io"), db);
    }
    res.json(authPolicyView({ ...org, sso_only: next ? 1 : 0 }, req));
  }),
);

// ---- Ref 7: Entra ID app role -> org/workspace role mappings ----
// Same gate as auth-policy (loadOrgForRegions: org_owner / org_admin of THIS org,
// or a platform owner-role). Applied by lib/entra-role-sync.js at each user's next
// verified Microsoft sign-in. Mutations are audit-logged by activityLogger.
// claim_value is the Entra app role VALUE (the `roles` claim), matched exactly.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

// GET /:orgId/entra-role-mappings
router.get(
  "/:orgId/entra-role-mappings",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const rows = await db
      .prepare(
        `SELECT m.id, m.claim_value, m.workspace_id, w.name AS workspace_name, m.role,
                m.custom_role_id, cr.name AS custom_role_name, m.created_at
         FROM entra_role_mappings m
         LEFT JOIN workspaces w ON w.id = m.workspace_id
         LEFT JOIN custom_roles cr ON cr.id = m.custom_role_id
         WHERE m.organization_id = ?
         ORDER BY m.claim_value, m.workspace_id IS NOT NULL, w.name, m.id`,
      )
      .all(org.id);
    res.json(rows);
  }),
);

// POST /:orgId/entra-role-mappings  { claim_value, role, workspace_id? }
router.post(
  "/:orgId/entra-role-mappings",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const body = req.body || {};

    const claimValue = typeof body.claim_value === "string" ? body.claim_value.trim() : "";
    if (!claimValue || claimValue.length > MAX_CLAIM_LENGTH || CONTROL_CHARS.test(claimValue)) {
      return res.status(400).json({
        error: `claim_value must be the Entra app role value: 1-${MAX_CLAIM_LENGTH} characters, no control characters`,
      });
    }

    const role = typeof body.role === "string" ? body.role : "";
    // A custom role of this org ('custom:<id>') maps like a workspace role.
    const custom = role.startsWith(PREFIX) ? await parseRole(db, role, org.id) : null;
    const level = custom ? "workspace" : Object.prototype.hasOwnProperty.call(MAPPABLE_ROLES, role) ? MAPPABLE_ROLES[role] : null;
    if (!level) {
      return res.status(400).json({ error: `role must be one of: ${Object.keys(MAPPABLE_ROLES).join(", ")}, or a custom role of this organization` });
    }

    const rawWs = body.workspace_id;
    const hasWs = rawWs !== undefined && rawWs !== null && rawWs !== "";
    if (hasWs && typeof rawWs !== "string") {
      return res.status(400).json({ error: "workspace_id must be a string" });
    }
    if (level === "org" && hasWs) {
      return res.status(400).json({ error: "org_admin is an organization role - omit workspace_id" });
    }
    if (level === "workspace" && !hasWs) {
      return res.status(400).json({ error: `${role} needs a workspace_id` });
    }

    let ws = null;
    if (hasWs) {
      ws = await db
        .prepare("SELECT id, name FROM workspaces WHERE id = ? AND organization_id = ?")
        .get(rawWs, org.id);
      if (!ws) return res.status(400).json({ error: "workspace_id is not a workspace of this organization" });
    }

    const dup = await db
      .prepare(
        "SELECT 1 FROM entra_role_mappings WHERE organization_id = ? AND claim_value = ? AND workspace_key = ?",
      )
      .get(org.id, claimValue, ws ? ws.id : "");
    if (dup) return res.status(409).json({ error: "A mapping for this app role and target already exists" });

    // A grant (Phase 1C): the mapping and its audit row commit together (no row, no
    // mapping: 503). The generic activityLogger row carries no claim/role.
    let result;
    try {
      result = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
        const r = await tx
          .prepare(
            "INSERT INTO entra_role_mappings (organization_id, claim_value, workspace_id, role, custom_role_id, created_by) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(org.id, claimValue, ws ? ws.id : null, custom ? custom.role : role, custom ? custom.custom_role_id : null, req.user.id);
        await auditInTx(tx, {
          userId: req.user.id,
          action: "entra_role_mapping_created",
          details: `org: ${org.name} (${org.id}), claim: ${claimValue}, role: ${custom ? custom.label : role}, workspace: ${ws ? ws.id : "org-level"}`,
          ipAddress: getClientIp(req),
          workspaceId: ws ? ws.id : null,
          organizationId: org.id,
        });
        return r;
      })());
    } catch (e) {
      if (isDuplicateKeyError(e)) {
        return res.status(409).json({ error: "A mapping for this app role and target already exists" });
      }
      throw e;
    }
    res.status(201).json({
      id: result.lastInsertRowid,
      claim_value: claimValue,
      workspace_id: ws ? ws.id : null,
      workspace_name: ws ? ws.name : null,
      role: custom ? custom.role : role,
      custom_role_id: custom ? custom.custom_role_id : null,
      custom_role_name: custom ? custom.name : null,
    });
  }),
);

// DELETE /:orgId/entra-role-mappings/:id - the mapping must belong to :orgId.
router.delete(
  "/:orgId/entra-role-mappings/:id",
  asyncHandler(async (req, res) => {
    const org = await loadOrgForRegions(req, res);
    if (!org) return;
    const id = /^\d{1,10}$/.test(req.params.id) ? Number(req.params.id) : null;
    const mapping =
      id &&
      (await db
        .prepare("SELECT id, claim_value, role, custom_role_id, workspace_id FROM entra_role_mappings WHERE id = ? AND organization_id = ?")
        .get(id, org.id));
    if (!mapping) return res.status(404).json({ error: "Mapping not found" });
    await db.prepare("DELETE FROM entra_role_mappings WHERE id = ? AND organization_id = ?").run(mapping.id, org.id);
    // Explicit audit row (awaited; a revocation - the delete stands, a failed write
    // prints the NOT AUDITED marker).
    await auditOrWarn({
      userId: req.user.id,
      action: "entra_role_mapping_deleted",
      details: `org: ${org.name} (${org.id}), claim: ${mapping.claim_value}, role: ${(await resolveRow(db, mapping, org.id)).label}, workspace: ${mapping.workspace_id || "org-level"}`,
      target: String(mapping.id),
      ipAddress: getClientIp(req),
      workspaceId: mapping.workspace_id || null,
      organizationId: org.id,
    });
    res.json({ success: true });
  }),
);

// Ref 7: custom roles (/:orgId/roles).
require("./organization-roles")(router);

module.exports = router;

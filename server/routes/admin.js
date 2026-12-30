const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const { v4: uuidv4 } = require("uuid");
const { db } = require("../db/database");
const { canAdminWorkspace } = require("../lib/permissions");
const { requirePlatformAdmin } = require("../middleware/auth");
const { logActivity, auditOrWarn, auditInTx, getClientIp, auditRead } = require("../services/activity");
const { BUILTIN_ROLES } = require("../lib/workspace-permissions"); // Ref 7
const { PREFIX, ROLE_ERROR } = require("../lib/custom-roles");
const { loadRoleToGrant, compareRole } = require("../lib/member-roles");
const { clearAdminLostIfAdmin } = require("../lib/workspace-admin-flag"); // Ref 7: needs_admin flag
const {
  deleteWorkspaceCascade,
  deleteOrgCascade,
} = require("../lib/user-deletion");
const {
  platformDefaultRow,
  HARDCODED_BRANDING,
  PLATFORM_DEFAULT_ID,
} = require("../lib/branding");
const { asyncHandler } = require("../lib/async-handler");
const { parsePhone, parseRequiredPhone, duplicateUserError, PHONE_IN_USE, EMAIL_IN_USE } = require("../lib/user-phone");
const { maskPhone } = require("../lib/mask");
const piiFields = require("../lib/pii-fields");
const { pick, where, open, nameFor, emailForAudit } = require("../lib/pii-read");
const { isDuplicateKeyError } = require("../lib/outage-format");
const { resetTwoFactor } = require("../lib/two-factor-reset");
const { disconnectGoogle, GOOGLE_ONLY_SIGN_IN } = require("../lib/google-disconnect");
const { closeRefusedSockets } = require("../lib/session-policy");

// Admin-provisioned user creation (#10). Operates on a target workspace
// specified in the body, NOT the caller's active workspace - so this router is
// mounted with requireAuth only (no resolveTenancy), mirroring routes/workspaces.js.
// Permission is gated per-handler via canAdminWorkspace() against the TARGET
// workspace, which:
//   - lets a platform_admin create users anywhere,
//   - scopes an org_admin / org_owner to workspaces in orgs they administer,
//   - and excludes platform_operator (isPlatformRole owner-only) - operators
//     have no user/role-management power (#13).

// Same email shape the invite-create endpoint validates against (workspaces.js).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Ref 7: a cheap shape check, so a bad role is a 400 before any lookup. loadRoleToGrant
// then resolves it in the target workspace's organization.
const looksLikeRole = (v) => typeof v === "string" && (BUILTIN_ROLES.includes(v.trim()) || v.trim().startsWith(PREFIX));
// Mirror the server-side minimum enforced by PUT /api/auth/me and register.
const MIN_PASSWORD_LENGTH = 8;

// POST /api/admin/users - create a user with an admin-set password and assign
// them to a workspace + role. The result is indistinguishable from an
// invite-accepted user (a global users row + a workspace_members row).
router.post("/users", asyncHandler(async (req, res) => {
  const email = String(req.body?.email || "")
    .trim()
    .toLowerCase();
  const name = String(req.body?.name || "").trim();
  const password = String(req.body?.password || "");
  // Accept workspaceId (preferred) or orgId as an alias for the target field.
  const workspaceId = String(
    req.body?.workspaceId || req.body?.orgId || "",
  ).trim();
  const mustChangePassword = !!req.body?.mustChangePassword;

  if (!email || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "Valid email required" });
  }
  // Required with the email; phoneCountryCode is the form's selector (used only for a
  // number typed without "+"), defaulting to FIELD_AUTH_DEFAULT_CC.
  const parsedPhone = parseRequiredPhone(req.body?.phone, req.body?.phoneCountryCode);
  if (parsedPhone.error) return res.status(400).json({ error: parsedPhone.error });
  if (!looksLikeRole(req.body?.role)) return res.status(400).json({ error: ROLE_ERROR });
  if (password.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({
      error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    });
  }
  if (!workspaceId) {
    return res.status(400).json({ error: "workspaceId required" });
  }

  const ws = await db
    .prepare("SELECT * FROM workspaces WHERE id = ?")
    .get(workspaceId);
  if (!ws) return res.status(404).json({ error: "Workspace not found" });
  if (!await canAdminWorkspace(db, req.user, ws, "members.manage")) {
    return res.status(403).json({ error: "Admin access required" });
  }
  const role = await loadRoleToGrant(req, res, ws, req.body?.role);
  if (!role) return;
  // Stamp the target workspace so the activityLogger middleware (and our
  // explicit audit row) attribute to the right tenant.
  req.workspaceId = ws.id;

  // Email uniqueness: clean 409, never overwrite an existing account.
  const by = where("users.email", email);
  const existing = await db
    .prepare(`SELECT id FROM users WHERE ${by.sql}`)
    .get(by.param);
  if (existing) {
    return res.status(409).json({ error: EMAIL_IN_USE, code: "EMAIL_IN_USE" });
  }

  const id = uuidv4();
  const passwordHash = bcrypt.hashSync(password, 10);

  // HOSTED_INSTANCE: an admin-provisioned user is already set up with a
  // password, so they must NOT receive the welcome email or enter the
  // activation-nudge lifecycle. We never call sendSignupEmails here, and the
  // nudge sweep already excludes them (they have a workspace_members row); we
  // additionally stamp both *_sent_at sentinels so any future sweep treats them
  // as already-handled. See services/signupEmails.js + services/activationNudge.js.
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements
  // must be prepared from it, not the outer db, to actually participate in the transaction.
  // Phase 1C: a new account with a workspace role is a grant - the user, the membership
  // and the audit row (who created whom, where, with what role; never the password)
  // commit together (no row, no account: 503). A concurrent create of the same email
  // loses on the users.email unique key: 409, not a 500.
  const pii = piiFields.write("users", { email, phone: parsedPhone.phone, name: name || email.split("@")[0] });
  const txn = db.transaction(async (tx) => {
    await tx.prepare(
      `
      INSERT INTO users (
        id, ${pii.columns}, password_hash, auth_provider, role, plan_id,
        must_change_password, welcome_email_sent_at, activation_nudge_sent_at
      ) VALUES (?, ${pii.marks}, ?, 'local', 'user', 'enterprise', ?, UNIX_TIMESTAMP(), UNIX_TIMESTAMP())
    `,
    ).run(
      id,
      ...pii.values,
      passwordHash,
      mustChangePassword ? 1 : 0,
    );

    // Same membership footprint as an accepted invite: one workspace_members
    // row, invited_by = the admin who created them.
    await tx.prepare(
      `
      INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id, invited_by)
      VALUES (?, ?, ?, ?, ?)
    `,
    ).run(ws.id, id, role.role, role.custom_role_id, req.user.id);
    await clearAdminLostIfAdmin(tx, ws.id, role.role);
    await auditInTx(tx, {
      userId: req.user.id,
      action: "admin_create_user",
      details: `target: ${email}, phone: ${maskPhone(parsedPhone.phone)}, role: ${role.label}`,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    });
  });
  try {
    await db.retryOnDeadlock(() => txn());
  } catch (e) {
    // A concurrent create can lose on either unique key: say which one.
    if (isDuplicateKeyError(e)) {
      const dup = duplicateUserError(e);
      if (dup) return res.status(409).json(dup);
    }
    throw e;
  }

  // Response never includes password or hash.
  const created = open(await db
    .prepare(
      `SELECT id, ${pick("users", "", ["email", "phone", "name"])}, role, auth_provider, plan_id, must_change_password, created_at FROM users WHERE id = ?`,
    )
    .get(id));
  res
    .status(201)
    .json({ ...created, workspace_id: ws.id, workspace_role: role.value });
}));

// PUT /api/admin/users/:id/phone - set, correct or clear another user's mobile number.
// platform_admin only: not platform_operator, and not org or workspace admins (they
// can't change anyone else's number), and not for their own number. Body:
// { phone, phoneCountryCode? }; an empty phone clears it. Clearing never affects
// email sign-in. A new number is not verified: its owner does that in Settings before it
// can be used to sign in with a code. The audit row records the old and new numbers masked.
router.put("/users/:id/phone", requirePlatformAdmin, asyncHandler(async (req, res) => {
  // Their own number goes through Settings (PUT /api/auth/me), which asks for the
  // current password - same split as the admin password reset.
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: "Use Settings to change your own mobile number" });
  }
  const parsed = parsePhone(req.body?.phone, req.body?.phoneCountryCode);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const next = parsed.phone;
  const pii = piiFields.write("users", { phone: next });
  let outcome;
  try {
    outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const cur = open(await tx.prepare(`SELECT id, ${pick("users", "", ["email", "phone"])} FROM users WHERE id = ? FOR UPDATE`).get(req.params.id));
      if (!cur) return null;
      if ((cur.phone || null) === next) return { cur, changed: false };
      await tx.prepare(`UPDATE users SET ${pii.set}, phone_verified_at = NULL, phone_verified_by = NULL, updated_at = UNIX_TIMESTAMP() WHERE id = ?`).run(...pii.values, cur.id);
      await auditInTx(tx, {
        userId: req.user.id,
        action: "admin_phone_changed",
        details: `target: ${nameFor(cur.email, cur.id)}, phone: ${maskPhone(cur.phone)} -> ${maskPhone(next)}`,
        ipAddress: getClientIp(req),
      });
      return { cur, changed: true };
    })());
  } catch (e) {
    if (isDuplicateKeyError(e) && duplicateUserError(e)?.code === "PHONE_IN_USE") {
      return res.status(409).json({ error: PHONE_IN_USE, code: "PHONE_IN_USE" });
    }
    throw e;
  }
  if (!outcome) return res.status(404).json({ error: "User not found" });
  res.json({ id: outcome.cur.id, phone: next, changed: outcome.changed });
}));

// DELETE /api/admin/users/:id/two-factor - turn off another user's two-factor
// authentication (lost phone and recovery codes). platform_admin only: not
// platform_operator, not org or workspace admins, and not for their own account (they
// turn it off in Settings with a code). Removes the secret and the recovery codes and
// ends the user's sessions, with the audit row, in one transaction
// (lib/two-factor-reset.js). The user can then sign in with the password alone and
// turn two-factor on again. 200 { id, changed }; changed=false when it was already off.
router.delete("/users/:id/two-factor", requirePlatformAdmin, asyncHandler(async (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: "Use Settings to turn off your own two-factor authentication" });
  }
  const outcome = await resetTwoFactor(db, { id: req.params.id }, {
    userId: req.user.id,
    via: "admin",
    ip: getClientIp(req),
  });
  if (!outcome) return res.status(404).json({ error: "User not found" });
  // Open dashboard sockets of that user are closed now; HTTP requests are refused
  // from their next request on (requireAuth).
  if (outcome.changed) {
    try {
      await closeRefusedSockets(req.app.get("io"), db, [outcome.user.id]);
    } catch (err) {
      console.warn(`[admin] two-factor reset: socket close failed: ${err.message}`);
    }
  }
  res.json({ id: outcome.user.id, changed: outcome.changed });
}));

// DELETE /api/admin/users/:id/google - disconnect the Google account of another user, e.g.
// together with a password reset (which leaves Google working). platform_admin only, and
// not for their own account (Settings). Refused (409) when Google is the user's only way
// in. Ends the user's sessions. 200 { id, changed }; changed=false when none was connected.
router.delete("/users/:id/google", requirePlatformAdmin, asyncHandler(async (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: "Use Settings to disconnect your own Google account" });
  }
  const outcome = await disconnectGoogle(db, req.params.id, {
    endSessions: true,
    audit: (user) => ({
      userId: req.user.id,
      action: "admin_google_disconnected",
      details: `target: ${nameFor(user.email, user.id)}, sessions ended`,
      ipAddress: getClientIp(req),
    }),
  });
  if (!outcome) return res.status(404).json({ error: "User not found" });
  if (outcome.refused) return res.status(409).json(GOOGLE_ONLY_SIGN_IN);
  if (outcome.changed) {
    try {
      await closeRefusedSockets(req.app.get("io"), db, [outcome.user.id]);
    } catch (err) {
      console.warn(`[admin] Google disconnect: socket close failed: ${err.message}`);
    }
  }
  res.json({ id: outcome.user.id, changed: outcome.changed });
}));

// POST /api/admin/orgs - create a new organization + its first ("Default")
// workspace (#35). Platform-admin only. The MSP use case: provision a customer
// org without the signup/auto-org path (AUTO_CREATE_ORG_ON_SIGNUP=false).
//
// organizations.owner_user_id is NOT NULL, so a brand-new org can't be ownerless.
// We make the creating platform admin the owner + workspace_admin (mirrors the
// signup org-bootstrap in routes/auth.js), which also surfaces the org in their
// switcher immediately. Customer users are then added via the Add User /
// manage-memberships flow.
router.post("/orgs", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name)
    return res.status(400).json({ error: "Organization name required" });
  if (name.length > 120)
    return res
      .status(400)
      .json({ error: "Organization name must be 120 characters or fewer" });

  const orgId = uuidv4();
  const wsId = uuidv4();
  const ownerId = req.user.id;
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements
  // must be prepared from it, not the outer db, to actually participate in the transaction.
  // Phase 1C: the creator becomes the org's owner - a grant, so its audit row is this
  // transaction's last statement (no row, no org: 503).
  const txn = db.transaction(async (tx) => {
    await tx.prepare(
      `INSERT INTO organizations (id, name, owner_user_id, plan_id, subscription_status) VALUES (?, ?, ?, 'enterprise', 'active')`,
    ).run(orgId, name, ownerId);
    await tx.prepare(
      `INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')`,
    ).run(orgId, ownerId);
    await tx.prepare(
      `INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, 'Default', ?)`,
    ).run(wsId, orgId, ownerId);
    await tx.prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')`,
    ).run(wsId, ownerId);
    await auditInTx(tx, {
      userId: req.user.id,
      action: "admin_create_org",
      details: `org: ${name}`,
      ipAddress: getClientIp(req),
      workspaceId: wsId,
      organizationId: orgId,
    });
  });
  await db.retryOnDeadlock(() => txn());

  req.workspaceId = wsId; // attribute the generic request row to the new tenant
  res.status(201).json({
    id: orgId,
    name,
    owner_user_id: ownerId,
    workspace_id: wsId,
    workspace_name: "Default",
  });
}));

// GET /api/admin/orgs - list every organization with owner + resource counts and
// its workspaces (#36, drives the Organizations admin section). Platform-admin only.
router.get("/orgs", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const orgs = open(await db
    .prepare(
      `
    SELECT o.id, o.name, o.created_at, ${pick("users", "u", [["email", "owner_email"], ["name", "owner_name"]])},
      (SELECT COUNT(*) FROM organization_members m WHERE m.organization_id = o.id) AS member_count,
      (SELECT COUNT(*) FROM workspaces w WHERE w.organization_id = o.id) AS workspace_count,
      (SELECT COUNT(*) FROM devices d JOIN workspaces w ON w.id = d.workspace_id WHERE w.organization_id = o.id) AS device_count
    FROM organizations o
    LEFT JOIN users u ON u.id = o.owner_user_id
    ORDER BY o.created_at DESC
  `,
    )
    .all());
  const wsByOrg = {};
  for (const w of await db
    .prepare(
      `
    SELECT w.id, w.name, w.organization_id,
      (SELECT COUNT(*) FROM devices d WHERE d.workspace_id = w.id) AS device_count,
      (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id = w.id) AS member_count
    FROM workspaces w ORDER BY w.created_at
  `,
    )
    .all()) {
    (wsByOrg[w.organization_id] = wsByOrg[w.organization_id] || []).push(w);
  }
  res.json(orgs.map((o) => ({ ...o, workspaces: wsByOrg[o.id] || [] })));
}));

// DELETE /api/admin/orgs/:id - cascade-delete an org and everything in it (#36).
// Platform-admin only. The frontend requires a type-the-name confirmation; this
// is irreversible. Uses the shared cascade helper so no tenant resource is orphaned.
router.delete("/orgs/:id", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const org = await db
    .prepare("SELECT id, name FROM organizations WHERE id = ?")
    .get(req.params.id);
  if (!org) return res.status(404).json({ error: "Organization not found" });
  try {
    await deleteOrgCascade(db, { orgId: org.id });
  } catch (e) {
    return res.status(500).json({ error: "Failed to delete organization" });
  }
  logActivity(
    req.user.id,
    "admin_delete_org",
    `org: ${org.name} (${org.id})`,
    null,
    getClientIp(req),
    null,
  );
  res.json({ deleted: true, id: org.id });
}));

// DELETE /api/admin/workspaces/:id - cascade-delete a single workspace + its
// tenant resources (#36); the parent org is left intact. Platform-admin only.
router.delete("/workspaces/:id", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const ws = await db
    .prepare("SELECT id, name, organization_id FROM workspaces WHERE id = ?")
    .get(req.params.id);
  if (!ws) return res.status(404).json({ error: "Workspace not found" });
  try {
    await deleteWorkspaceCascade(db, { workspaceId: ws.id });
  } catch (e) {
    return res.status(500).json({ error: "Failed to delete workspace" });
  }
  logActivity(
    req.user.id,
    "admin_delete_workspace",
    `workspace: ${ws.name} (${ws.id})`,
    null,
    getClientIp(req),
    null,
    ws.organization_id,
  );
  res.json({ deleted: true, id: ws.id });
}));

// PUT /api/admin/users/:id/workspace - move/assign a SINGLE-workspace user to a
// different workspace (platform Users admin page). Platform-admin only: this is
// a cross-org, platform-level action (requirePlatformAdmin excludes
// platform_operator, mirroring the page gating).
//
// Single-workspace model: refuses (400) a user who belongs to >1 workspace -
// a single pick must never silently clobber multiple memberships; those are
// managed in the workspace members view. Mirrors the frontend guard.
router.put("/users/:id/workspace", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const workspaceId = String(req.body?.workspaceId || "").trim();
  if (!workspaceId)
    return res.status(400).json({ error: "workspaceId required" });

  const target = open(await db
    .prepare(`SELECT id, ${pick("users", "", ["email"])} FROM users WHERE id = ?`)
    .get(req.params.id));
  if (!target) return res.status(404).json({ error: "User not found" });

  const memberships = await db
    .prepare("SELECT workspace_id FROM workspace_members WHERE user_id = ?")
    .all(target.id);
  if (memberships.length > 1) {
    return res.status(400).json({
      error:
        "User belongs to multiple workspaces - manage in the workspace members view",
    });
  }

  const ws = await db
    .prepare("SELECT id, name, organization_id FROM workspaces WHERE id = ?")
    .get(workspaceId);
  if (!ws) return res.status(404).json({ error: "Workspace not found" });

  const org = await db
    .prepare("SELECT name FROM organizations WHERE id = ?")
    .get(ws.organization_id);

  // No-op if the chosen workspace is already their sole membership (preserve role).
  if (memberships.length === 1 && memberships[0].workspace_id === ws.id) {
    const cur = await db
      .prepare(
        "SELECT role, custom_role_id FROM workspace_members WHERE user_id = ? AND workspace_id = ?",
      )
      .get(target.id, ws.id);
    return res.json({
      user_id: target.id,
      workspace_id: ws.id,
      workspace_name: ws.name,
      organization_name: org?.name || null,
      role: cur ? (cur.custom_role_id ? PREFIX + cur.custom_role_id : cur.role) : "workspace_viewer",
      unchanged: true,
    });
  }

  req.workspaceId = ws.id; // audit attribution
  // Move (drop the existing single membership) or assign (none to drop), then
  // add the chosen one at the default role. Guarded above to <=1 membership, so
  // the DELETE removes at most one row. db.transaction()'s callback gets a
  // transaction-scoped handle (tx) - statements must be prepared from it, not the
  // outer db, to actually participate in the transaction.
  // Moving a workspace's LAST admin out of it is refused (409): the old workspace's
  // member rows are locked first and the admins counted from them (same locked
  // check-then-act as routes/workspaces.js).
  const oldWorkspaceId = memberships.length === 1 ? memberships[0].workspace_id : null;
  const txn = db.transaction(async (tx) => {
    if (oldWorkspaceId) {
      const rows = await lockWorkspaceMembers(tx, oldWorkspaceId);
      const leaving = rows.find((r) => r.user_id === target.id);
      if (leaving && leaving.role === "workspace_admin" && adminCount(rows) <= 1) {
        return { status: 409, body: { error: "Cannot remove the last admin" } };
      }
    }
    await tx.prepare("DELETE FROM workspace_members WHERE user_id = ?").run(
      target.id,
    );
    await tx.prepare(
      "INSERT INTO workspace_members (workspace_id, user_id, role, invited_by) VALUES (?, ?, ?, ?)",
    ).run(ws.id, target.id, "workspace_viewer", req.user.id);
    // Phase 1C: a membership in the chosen workspace is a grant - audited here, last
    // (no row, no move: 503).
    await auditInTx(tx, {
      userId: req.user.id,
      action: "admin_set_user_workspace",
      details: `target: ${nameFor(target.email, target.id)}, workspace: ${ws.id}`,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    });
    return null;
  });
  // A deadlock is possible here (gap locks + the INSERT into the new workspace - see
  // lockWorkspaceMembers); InnoDB rolls the victim back and the retry re-decides.
  const refused = await db.retryOnDeadlock(() => txn());
  if (refused) return res.status(refused.status).json(refused.body);

  res.json({
    user_id: target.id,
    workspace_id: ws.id,
    workspace_name: ws.name,
    organization_name: org?.name || null,
    role: "workspace_viewer",
  });
}));

// ===================== Per-user workspace membership management =====================
// Platform-admin only (cross-org, platform-level). Unlike the single-workspace
// "move" above, these manage a user's FULL set of memberships - a user can
// belong to several workspaces, each with its own role - from the platform Users
// page "Manage workspaces" modal. requirePlatformAdmin excludes platform_operator
// (no user/role management, #13).

// Locks every member row of a workspace (FOR UPDATE) inside `tx` and returns them,
// so a "last admin" count taken from these rows can't race another change to this
// workspace's members - the same locked check-then-act routes/workspaces.js uses.
// Platform admins are bound by it too: no route leaves a workspace without an admin.
// Callers run their transaction through db.retryOnDeadlock: under REPEATABLE READ a
// waiter can hold a gap lock next to these rows, and an INSERT by the holder (the
// move route's new membership, an add) can then deadlock with it; InnoDB rolls the
// victim back and the retry decides again, under the lock.
function lockWorkspaceMembers(tx, workspaceId) {
  return tx
    .prepare("SELECT user_id, role, custom_role_id FROM workspace_members WHERE workspace_id = ? FOR UPDATE")
    .all(workspaceId);
}
const adminCount = (rows) => rows.filter((r) => r.role === "workspace_admin").length;

async function userMembershipList(userId) {
  return db
    .prepare(
      `
    SELECT wm.workspace_id, w.name AS workspace_name, o.name AS organization_name, wm.role,
           w.organization_id, wm.custom_role_id, cr.name AS custom_role_name
    FROM workspace_members wm
    LEFT JOIN custom_roles cr ON cr.id = wm.custom_role_id
    JOIN workspaces w ON w.id = wm.workspace_id
    JOIN organizations o ON o.id = w.organization_id
    WHERE wm.user_id = ?
    ORDER BY o.name, w.name
  `,
    )
    .all(userId);
}

// GET - list every workspace the user belongs to (with role + org/workspace name).
router.get("/users/:id/workspaces", requirePlatformAdmin, auditRead, asyncHandler(async (req, res) => {
  const target = await db
    .prepare("SELECT id FROM users WHERE id = ?")
    .get(req.params.id);
  if (!target) return res.status(404).json({ error: "User not found" });
  res.json(await userMembershipList(req.params.id));
}));

// POST - add the user to a workspace (or update their role if already a member).
router.post("/users/:id/workspaces", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const workspaceId = String(req.body?.workspaceId || "").trim();
  if (!workspaceId)
    return res.status(400).json({ error: "workspaceId required" });
  if (!looksLikeRole(req.body?.role)) return res.status(400).json({ error: ROLE_ERROR });
  const target = open(await db
    .prepare(`SELECT id, ${pick("users", "", ["email"])} FROM users WHERE id = ?`)
    .get(req.params.id));
  if (!target) return res.status(404).json({ error: "User not found" });
  const ws = await db
    .prepare("SELECT id, name, organization_id FROM workspaces WHERE id = ?")
    .get(workspaceId);
  if (!ws) return res.status(404).json({ error: "Workspace not found" });
  const role = await loadRoleToGrant(req, res, ws, req.body?.role);
  if (!role) return;
  req.workspaceId = ws.id;

  // Locked check-then-act: re-adding the workspace's LAST admin with a lower role
  // would demote them - refused (409).
  // Phase 1C: a new membership, or a role that is not strictly lower than the current one,
  // is a grant - audited in this transaction, last (no row, no change: 503). A demotion
  // keeps the awaited row after commit.
  const addAudit = {
    userId: req.user.id,
    action: "admin_add_user_workspace",
    details: `target: ${nameFor(target.email, target.id)}, workspace: ${ws.id}, role: ${role.label}`,
    ipAddress: getClientIp(req),
    workspaceId: ws.id,
    organizationId: ws.organization_id,
  };
  const outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    const rows = await lockWorkspaceMembers(tx, ws.id);
    const existing = rows.find((r) => r.user_id === target.id);
    if (existing) {
      if (existing.role === "workspace_admin" && role.role !== "workspace_admin" && adminCount(rows) <= 1) {
        return { status: 409, body: { error: "Cannot demote the last admin" } };
      }
      // Ref 7: manual re-add takes the membership over from the Entra role sync.
      await tx.prepare(
        "UPDATE workspace_members SET role = ?, custom_role_id = ?, source = NULL WHERE workspace_id = ? AND user_id = ?",
      ).run(role.role, role.custom_role_id, ws.id, target.id);
    } else {
      await tx.prepare(
        "INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id, invited_by) VALUES (?, ?, ?, ?, ?)",
      ).run(ws.id, target.id, role.role, role.custom_role_id, req.user.id);
    }
    await clearAdminLostIfAdmin(tx, ws.id, role.role);
    const change = existing && await compareRole(tx, existing, role, ws.organization_id);
    const grant = !change || !change.changed || change.grant;
    if (grant) await auditInTx(tx, addAudit);
    return { existing: !!existing, grant };
  })());
  if (outcome.status) return res.status(outcome.status).json(outcome.body);
  const existing = outcome.existing;
  if (!outcome.grant) await auditOrWarn({ ...addAudit, target: target.id });
  const org = await db
    .prepare("SELECT name FROM organizations WHERE id = ?")
    .get(ws.organization_id);
  res.status(existing ? 200 : 201).json({
    workspace_id: ws.id,
    workspace_name: ws.name,
    organization_name: org?.name || null,
    role: role.value,
  });
}));

// PUT - change the user's role in a specific workspace.
router.put(
  "/users/:id/workspaces/:workspaceId",
  requirePlatformAdmin,
  asyncHandler(async (req, res) => {
    if (!looksLikeRole(req.body?.role)) return res.status(400).json({ error: ROLE_ERROR });
    // Locked check-then-act: demoting the workspace's LAST admin is refused (409).
    // Phase 1C: a role that is not strictly lower than the current one is a grant -
    // audited in this transaction, last (no row, no change: 503). A demotion keeps the
    // awaited row after commit.
    const target = await emailForAudit(db, req.params.id);
    const ws = await db.prepare("SELECT id, organization_id FROM workspaces WHERE id = ?").get(req.params.workspaceId);
    if (!ws) return res.status(404).json({ error: "Membership not found" });
    const role = await loadRoleToGrant(req, res, ws, req.body?.role);
    if (!role) return;
    const roleAudit = {
      userId: req.user.id,
      action: "admin_set_user_workspace_role",
      details: `target: ${target}, workspace: ${req.params.workspaceId}, role: ${role.label}`,
      ipAddress: getClientIp(req),
      workspaceId: req.params.workspaceId,
      organizationId: ws?.organization_id || null,
    };
    const outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const rows = await lockWorkspaceMembers(tx, req.params.workspaceId);
      const member = rows.find((r) => r.user_id === req.params.id);
      if (!member) return { status: 404, body: { error: "Membership not found" } };
      if (member.role === "workspace_admin" && role.role !== "workspace_admin" && adminCount(rows) <= 1) {
        return { status: 409, body: { error: "Cannot demote the last admin" } };
      }
      // Ref 7: manual role change takes the membership over from the Entra role sync.
      await tx.prepare(
        "UPDATE workspace_members SET role = ?, custom_role_id = ?, source = NULL WHERE workspace_id = ? AND user_id = ?",
      ).run(role.role, role.custom_role_id, req.params.workspaceId, req.params.id);
      await clearAdminLostIfAdmin(tx, req.params.workspaceId, role.role);
      const change = await compareRole(tx, member, role, ws.organization_id);
      const grant = !change.changed || change.grant;
      if (grant) await auditInTx(tx, roleAudit);
      return { grant };
    })());
    if (outcome.status) return res.status(outcome.status).json(outcome.body);
    req.workspaceId = req.params.workspaceId;
    if (!outcome.grant) await auditOrWarn({ ...roleAudit, target: req.params.id });
    res.json({ workspace_id: req.params.workspaceId, role: role.value });
  }),
);

// DELETE - remove the user from a workspace. Allowed even if it's their last one
// (they become Unassigned - the no-workspace state from #12), but not if they are
// the workspace's last admin (409).
router.delete(
  "/users/:id/workspaces/:workspaceId",
  requirePlatformAdmin,
  asyncHandler(async (req, res) => {
    // Locked check-then-act: removing the workspace's LAST admin is refused (409).
    const outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const rows = await lockWorkspaceMembers(tx, req.params.workspaceId);
      const member = rows.find((r) => r.user_id === req.params.id);
      if (!member) return { status: 404, body: { error: "Membership not found" } };
      if (member.role === "workspace_admin" && adminCount(rows) <= 1) {
        return { status: 409, body: { error: "Cannot remove the last admin" } };
      }
      await tx.prepare(
        "DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
      ).run(req.params.workspaceId, req.params.id);
      return null;
    })());
    if (outcome) return res.status(outcome.status).json(outcome.body);
    req.workspaceId = req.params.workspaceId;
    const target = await emailForAudit(db, req.params.id);
    logActivity(
      req.user.id,
      "admin_remove_user_workspace",
      `target: ${target}, workspace: ${req.params.workspaceId}`,
      null,
      getClientIp(req),
      req.params.workspaceId,
    );
    res.json({ success: true });
  }),
);

// ===================== Instance-level default branding (#15) =====================
// Platform-admin only. The "platform default" is a single white_labels row with
// workspace_id IS NULL that every workspace inherits unless it set its own
// (resolution lives in lib/branding.js). Editable here / in the Admin UI.

const BRANDING_FIELDS = [
  "brand_name",
  "logo_url",
  "favicon_url",
  "primary_color",
  "secondary_color",
  "bg_color",
  "custom_css",
  "hide_branding",
];

// GET - the current platform-default branding (falls back to hardcoded so the
// admin form always has values to show).
router.get("/branding", requirePlatformAdmin, asyncHandler(async (req, res) => {
  res.json((await platformDefaultRow(db)) || { ...HARDCODED_BRANDING });
}));

// PUT - upsert the single platform-default row (workspace_id IS NULL).
router.put("/branding", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const existing = await platformDefaultRow(db);
  if (existing) {
    const updates = [];
    const values = [];
    for (const f of BRANDING_FIELDS) {
      if (req.body[f] !== undefined) {
        updates.push(`${f} = ?`);
        values.push(
          f === "hide_branding" ? (req.body[f] ? 1 : 0) : req.body[f] || null,
        );
      }
    }
    if (updates.length) {
      updates.push("updated_at = UNIX_TIMESTAMP()");
      values.push(existing.id);
      await db.prepare(
        `UPDATE white_labels SET ${updates.join(", ")} WHERE id = ?`,
      ).run(...values);
    }
  } else {
    // Fixed id sentinel (not workspace_id IS NULL - see lib/branding.js).
    // user_id is NOT NULL on the legacy table; stamp the acting admin.
    await db.prepare(
      `
      INSERT INTO white_labels (id, user_id, workspace_id, brand_name, logo_url, favicon_url, primary_color, secondary_color, bg_color, custom_css, hide_branding)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      PLATFORM_DEFAULT_ID,
      req.user.id,
      req.body.brand_name || "BeamOS",
      req.body.logo_url || null,
      req.body.favicon_url || null,
      req.body.primary_color || "#3B82F6",
      req.body.secondary_color || "#1E293B",
      req.body.bg_color || "#111827",
      req.body.custom_css || null,
      req.body.hide_branding ? 1 : 0,
    );
  }
  logActivity(
    req.user.id,
    "admin_set_platform_branding",
    `brand: ${req.body.brand_name || ""}`,
    null,
    getClientIp(req),
    null,
  );
  res.json(await platformDefaultRow(db));
}));

// ===================== /api/status debug exposure (#146) =====================
// Platform-admin only. Toggles whether /api/status includes the internal `debug` block
// (limiter/prune/OTA counters). Persisted in app_settings + cached, so it takes effect
// on the NEXT status poll with no restart. Default follows STATUS_DEBUG_ENABLED env.
const appSettings = require("../lib/app-settings");
const config = require("../config");

router.get("/status-debug", requirePlatformAdmin, (req, res) => {
  res.json({
    enabled: appSettings.getBool(
      "status_debug_enabled",
      config.statusDebugEnabled,
    ),
  });
});
router.put("/status-debug", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const enabled = !!req.body.enabled;
  await appSettings.setBool("status_debug_enabled", enabled); // persists + refreshes the cache
  logActivity(
    req.user.id,
    "admin_set_status_debug",
    `enabled: ${enabled}`,
    null,
    getClientIp(req),
    null,
  );
  res.json({ enabled });
}));

// ===================== Reconciliation report cadence (Ref 49) =====================
// Platform-admin only. `reconciliation_frequency_days` (app_settings) is how many
// days services/reconciliation-report.js waits between sends — genuinely free-form
// (any integer 1..365), not the fixed daily/monthly of the Ref 46 digest. Persisted
// + cached so the next hourly sweep picks it up with no restart. Platform-wide (one
// number for the whole platform, like the SLA targets), hence platform-admin, not
// workspace-admin. Surfaced read-only to any workspace member via
// GET /api/dashboard/reports/reconciliation.
router.get("/reconciliation-frequency", requirePlatformAdmin, (req, res) => {
  res.json({
    frequency_days: appSettings.getNum(
      "reconciliation_frequency_days",
      config.reconciliationFrequencyDays,
    ),
  });
});
router.put("/reconciliation-frequency", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const n = Math.floor(Number(req.body.frequency_days));
  if (!Number.isFinite(n) || n < 1 || n > 365) {
    return res
      .status(400)
      .json({ error: "frequency_days must be an integer between 1 and 365" });
  }
  await appSettings.set("reconciliation_frequency_days", String(n)); // persists + refreshes the cache
  // logActivity swallows its own errors; awaited so the audit row is guaranteed
  // written before we respond (a settings change is worth that certainty).
  await logActivity(
    req.user.id,
    "admin_set_reconciliation_frequency",
    `days: ${n}`,
    null,
    getClientIp(req),
    null,
  );
  res.json({ frequency_days: n });
}));

// ===================== Pending-installation report cadence (Ref 48) =====================
// Same contract as reconciliation-frequency above: platform-admin only,
// `pending_installation_report_frequency_days` (app_settings) is how many days
// services/pending-installation-report.js waits between sends, free-form
// (any integer 1..365), persisted + cached so the next hourly sweep picks it up
// with no restart. Surfaced read-only to any workspace member via
// GET /api/dashboard/reports/pending-installations.
router.get("/pending-installation-frequency", requirePlatformAdmin, (req, res) => {
  res.json({
    frequency_days: appSettings.getNum(
      "pending_installation_report_frequency_days",
      config.pendingInstallationFrequencyDays,
    ),
  });
});
router.put("/pending-installation-frequency", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const n = Math.floor(Number(req.body.frequency_days));
  if (!Number.isFinite(n) || n < 1 || n > 365) {
    return res
      .status(400)
      .json({ error: "frequency_days must be an integer between 1 and 365" });
  }
  await appSettings.set("pending_installation_report_frequency_days", String(n)); // persists + refreshes the cache
  await logActivity(
    req.user.id,
    "admin_set_pending_installation_frequency",
    `days: ${n}`,
    null,
    getClientIp(req),
    null,
  );
  res.json({ frequency_days: n });
}));

// ===================== ENTRA ID SERVICE PRINCIPALS (Ref 9) =====================
// Platform-admin-only registration of an Entra ID Service Principal's client_id ->
// workspace + scope mapping. Deliberately admin-only (unlike api_tokens, which is
// self-service per workspace member) - registering WHICH external application may
// call the API on a workspace's behalf is an administrative trust decision, not
// something any workspace member should be able to grant themselves. See
// docs/entra-auth.md for the full setup guide and middleware/entraToken.js for how
// a registered client_id's token is validated and turned into the same
// req.viaToken/req.tokenScope shape api_tokens produces.
const { SCOPES: ENTRA_SP_SCOPES } = require("./tokens");
// Entra Application (client) IDs are always GUIDs.
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRA_SP_NAME_MAX = 255;

const entraSpSelect = () => `
  SELECT sp.id, sp.client_id, sp.name, sp.workspace_id, sp.scope, sp.created_by,
    sp.created_at, sp.last_used_at, sp.revoked_at,
    w.name AS workspace_name, ${pick("users", "u", [["email", "created_by_email"]])}
  FROM entra_service_principals sp
  LEFT JOIN workspaces w ON w.id = sp.workspace_id
  LEFT JOIN users u ON u.id = sp.created_by
`;

// GET /api/admin/entra-service-principals - list every registered Service
// Principal across every workspace. Platform-admin only (same tier as /orgs).
router.get("/entra-service-principals", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const rows = open(await db.prepare(`${entraSpSelect()} ORDER BY sp.created_at DESC`).all());
  res.json(rows);
}));

// POST /api/admin/entra-service-principals - register a Service Principal's
// client_id against a workspace + scope. Body: { client_id, name, workspace_id, scope }.
router.post("/entra-service-principals", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const clientId = String(req.body?.client_id || "").trim().toLowerCase();
  if (!GUID_RE.test(clientId)) {
    return res.status(400).json({ error: "client_id must be a valid GUID (the Service Principal's Application (client) ID from Entra ID)" });
  }
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "name is required" });
  if (name.length > ENTRA_SP_NAME_MAX) {
    return res.status(400).json({ error: `name must be ${ENTRA_SP_NAME_MAX} characters or fewer` });
  }
  const workspaceId = String(req.body?.workspace_id || "").trim();
  const ws = workspaceId ? await db.prepare("SELECT id FROM workspaces WHERE id = ?").get(workspaceId) : null;
  if (!ws) return res.status(400).json({ error: "workspace_id must reference an existing workspace" });
  const scope = String(req.body?.scope || "read").trim();
  if (!ENTRA_SP_SCOPES.includes(scope)) {
    return res.status(400).json({ error: `scope must be one of: ${ENTRA_SP_SCOPES.join(", ")}` });
  }

  const ALREADY_REGISTERED = { error: "This client_id is already registered. Revoke the existing registration first if you want to re-register it." };
  const id = uuidv4();
  // Credential issuance (Phase 1C): one transaction - the client_id's row is read FOR
  // UPDATE (so two concurrent registrations of the same client_id serialize: one 201, one
  // 409, instead of both re-activating a revoked row or a duplicate-key 500), written,
  // then audited. No audit row, no registration (503 AUDIT_UNAVAILABLE). client_id is
  // the app's public identifier - no secret exists here.
  let conflict;
  try {
    conflict = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const existing = await tx.prepare("SELECT id, revoked_at FROM entra_service_principals WHERE client_id = ? FOR UPDATE").get(clientId);
      if (existing && !existing.revoked_at) return true;
      if (existing) {
        // A previously-revoked registration for the same client_id - replace it in
        // place rather than leaving two rows (client_id is UNIQUE) so re-registering
        // a rotated/reused Service Principal doesn't require a manual cleanup step.
        await tx.prepare(
          `UPDATE entra_service_principals SET id = ?, name = ?, workspace_id = ?, scope = ?, created_by = ?, created_at = UNIX_TIMESTAMP(), last_used_at = NULL, revoked_at = NULL WHERE client_id = ?`,
        ).run(id, name, workspaceId, scope, req.user.id, clientId);
      } else {
        await tx.prepare(
          `INSERT INTO entra_service_principals (id, client_id, name, workspace_id, scope, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, UNIX_TIMESTAMP())`,
        ).run(id, clientId, name, workspaceId, scope, req.user.id);
      }
      await auditInTx(tx, {
        userId: req.user.id,
        action: "admin_register_entra_sp",
        details: `client_id: ${clientId}, workspace: ${ws.id}, scope: ${scope}`,
        ipAddress: getClientIp(req),
        workspaceId: ws.id,
      });
      return false;
    })());
  } catch (e) {
    if (e && e.code === "ER_DUP_ENTRY") conflict = true; // lost an INSERT race on client_id
    else throw e;
  }
  if (conflict) return res.status(409).json(ALREADY_REGISTERED);
  const row = open(await db.prepare(`${entraSpSelect()} WHERE sp.id = ?`).get(id));
  res.status(201).json(row);
}));

// DELETE /api/admin/entra-service-principals/:id - revoke. Soft delete (same
// pattern as DELETE /api/tokens/:id) so the registration stays as an audit record;
// entraTokenAuth checks revoked_at on every lookup, so this takes effect immediately.
router.delete("/entra-service-principals/:id", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const row = await db.prepare("SELECT id, client_id, workspace_id FROM entra_service_principals WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Service Principal registration not found" });
  // Audited only by the request whose UPDATE actually revoked it (affected rows, not the
  // read above), so concurrent or repeated revokes record it exactly once.
  const { changes } = await db.prepare("UPDATE entra_service_principals SET revoked_at = UNIX_TIMESTAMP() WHERE id = ? AND revoked_at IS NULL").run(row.id);
  if (changes > 0) {
    await auditOrWarn({
      userId: req.user.id,
      action: "admin_revoke_entra_sp",
      details: `client_id: ${row.client_id}`,
      target: row.id,
      ipAddress: getClientIp(req),
      workspaceId: row.workspace_id,
    });
  }
  res.json({ success: true });
}));

// ===================== SCIM PROVISIONING TOKENS (Ref 8) =====================
// Platform-admin-only, same tier and shape as the Entra SP registrations above:
// letting an external IdP create/deactivate accounts in an organization is an
// administrative trust decision. API-only for now (no dashboard UI) - see
// docs/sso-scim-integration.md for the curl flow. The secret is returned ONCE by
// POST and only its SHA-256 hash is stored (middleware/scimAuth.js).
const { generateScimToken, displayPrefix: scimDisplayPrefix } = require("../middleware/scimAuth");
const { hashToken: hashSecret } = require("../middleware/apiToken");
const { withLifetime } = require("../lib/token-lifetime");

// Ref 34: expires_at / expired computed from the bound org's max_token_lifetime_days
// (the same pair scimAuth enforces); the raw cap column itself isn't echoed per row.
function scimTokenView(stored) {
  const { max_token_lifetime_days: cap, ...row } = open(stored);
  return withLifetime(row, cap);
}

const scimTokenSelect = () => `
  SELECT t.id, t.prefix, t.name, t.organization_id, o.name AS organization_name,
    t.created_by, ${pick("users", "u", [["email", "created_by_email"]])}, t.created_at, t.last_used_at, t.revoked_at,
    o.max_token_lifetime_days
  FROM scim_tokens t
  LEFT JOIN organizations o ON o.id = t.organization_id
  LEFT JOIN users u ON u.id = t.created_by
`;

// GET /api/admin/scim-tokens - list (never includes the secret or its hash).
router.get("/scim-tokens", requirePlatformAdmin, asyncHandler(async (req, res) => {
  res.json((await db.prepare(`${scimTokenSelect()} ORDER BY t.created_at DESC`).all()).map(scimTokenView));
}));

// POST /api/admin/scim-tokens - body { name, organization_id }. Returns the row plus
// `token` (plaintext, shown once) and the `scim_base_url` to paste into Entra.
router.post("/scim-tokens", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "name is required" });
  if (name.length > 255) return res.status(400).json({ error: "name must be 255 characters or fewer" });
  const orgId = String(req.body?.organization_id || "").trim();
  const org = orgId ? await db.prepare("SELECT id FROM organizations WHERE id = ?").get(orgId) : null;
  if (!org) return res.status(400).json({ error: "organization_id must reference an existing organization" });

  const secret = generateScimToken();
  const id = uuidv4();
  // Credential issuance (Phase 1C): the token and its audit row commit together. No audit
  // row, no token - and the secret is never returned (503 AUDIT_UNAVAILABLE). The row
  // never holds the secret, its hash or its prefix.
  await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    await tx.prepare(
      `INSERT INTO scim_tokens (id, token_hash, prefix, name, organization_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, UNIX_TIMESTAMP())`,
    ).run(id, hashSecret(secret), scimDisplayPrefix(secret), name, org.id, req.user.id);
    await auditInTx(tx, {
      userId: req.user.id,
      action: "admin_create_scim_token",
      details: `name: ${name}, organization: ${org.id}`,
      ipAddress: getClientIp(req),
      organizationId: org.id,
    });
  })());

  const row = await db.prepare(`${scimTokenSelect()} WHERE t.id = ?`).get(id);
  const origin = config.publicBaseUrl || `${req.protocol}://${req.get("host")}`;
  res.status(201).json({ ...scimTokenView(row), token: secret, scim_base_url: `${origin}/scim/v2` });
}));

// DELETE /api/admin/scim-tokens/:id - soft revoke (audit record kept); scimAuth
// checks revoked_at on every request, so it takes effect immediately.
router.delete("/scim-tokens/:id", requirePlatformAdmin, asyncHandler(async (req, res) => {
  const row = await db.prepare("SELECT id, name, organization_id FROM scim_tokens WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "SCIM token not found" });
  // Audited only by the request whose UPDATE actually revoked it (see the SP revoke above).
  const { changes } = await db.prepare("UPDATE scim_tokens SET revoked_at = UNIX_TIMESTAMP() WHERE id = ? AND revoked_at IS NULL").run(row.id);
  if (changes > 0) {
    await auditOrWarn({
      userId: req.user.id,
      action: "admin_revoke_scim_token",
      details: `name: ${row.name}`,
      target: row.id,
      ipAddress: getClientIp(req),
      organizationId: row.organization_id,
    });
  }
  res.json({ success: true });
}));

module.exports = router;

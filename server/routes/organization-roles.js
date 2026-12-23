"use strict";

// Ref 7: custom workspace roles of an organization.
// Added to the routes/organizations.js router, i.e. under /api/organizations (JWT only: API tokens never
// reach it). Gate: canManageOrgRegions - org_owner / org_admin of THIS org, or a platform
// admin. They already hold every workspace permission in the org, so defining a role can
// never give its author anything.
//
// Editing a role changes access for everyone who holds it, on their next request. Every
// change writes its audit row in the same transaction (Phase 1C: no row, no change, 503).

const crypto = require("crypto");
const { db } = require("../db/database");
const { canManageOrgRegions } = require("../lib/permissions");
const { asyncHandler } = require("../lib/async-handler");
const { auditInTx, getClientIp } = require("../services/activity");
const { isDuplicateKeyError } = require("../lib/outage-format");
const { CATALOGUE, PERMISSION_KEYS, BUILTIN_ROLES, BUILTIN_PERMISSIONS } = require("../lib/workspace-permissions");
const { PREFIX } = require("../lib/custom-roles");

const NAME_MAX = 80;
const DESC_MAX = 500;
const MAX_ROLES_PER_ORG = 100;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const KNOWN = new Set(PERMISSION_KEYS);
// Names that would read as a built-in role in the member lists.
const RESERVED = new Set([
  ...BUILTIN_ROLES, "org_owner", "org_admin", "field_technician", "regional_viewer", "platform_admin", "platform_operator",
  "workspace admin", "workspace editor", "workspace viewer", "admin", "editor", "viewer",
]);

const loadOrg = async (req, res) => {
  const org = await db.prepare("SELECT * FROM organizations WHERE id = ?").get(req.params.orgId);
  if (!org) {
    res.status(404).json({ error: "Organization not found" });
    return null;
  }
  if (!(await canManageOrgRegions(db, req.user, org))) {
    res.status(403).json({ error: "Organization admin access required" });
    return null;
  }
  return org;
};

// Validates the fields present in body. Returns { error } or { name?, description?, permissions? }.
function parseBody(body, { partial }) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > NAME_MAX || CONTROL_CHARS.test(name)) {
      return { error: `name must be 1-${NAME_MAX} characters` };
    }
    if (RESERVED.has(name.toLowerCase())) return { error: "That name belongs to a built-in role" };
    out.name = name;
  }
  if (body.description !== undefined) {
    if (body.description !== null && typeof body.description !== "string") return { error: "description must be text" };
    const description = (body.description || "").trim();
    if (description.length > DESC_MAX) return { error: `description must be ${DESC_MAX} characters or fewer` };
    out.description = description || null;
  }
  if (!partial || body.permissions !== undefined) {
    if (!Array.isArray(body.permissions)) return { error: "permissions must be a list" };
    const unknown = body.permissions.filter((p) => !KNOWN.has(p));
    if (unknown.length) return { error: `Unknown permission: ${String(unknown[0]).slice(0, 64)}` };
    out.permissions = PERMISSION_KEYS.filter((k) => body.permissions.includes(k)); // de-duplicated, catalogue order
  }
  return out;
}

async function listRoles(orgId, roleId = null) {
  const args = roleId ? [orgId, roleId] : [orgId];
  const rows = await db
    .prepare(
      `SELECT r.id, r.name, r.description, r.created_at, r.updated_at,
              (SELECT COUNT(*) FROM workspace_members m WHERE m.custom_role_id = r.id) AS member_count,
              (SELECT COUNT(*) FROM workspace_invites i WHERE i.custom_role_id = r.id AND i.expires_at > UNIX_TIMESTAMP()) AS invite_count,
              (SELECT COUNT(*) FROM entra_role_mappings e WHERE e.custom_role_id = r.id) AS mapping_count
       FROM custom_roles r WHERE r.organization_id = ? ${roleId ? "AND r.id = ?" : ""} ORDER BY r.name, r.id`,
    )
    .all(...args);
  const perms = await db
    .prepare(
      `SELECT p.role_id, p.permission FROM custom_role_permissions p JOIN custom_roles r ON r.id = p.role_id
       WHERE r.organization_id = ? ${roleId ? "AND r.id = ?" : ""}`,
    )
    .all(...args);
  return rows.map((r) => {
    const held = new Set(perms.filter((p) => p.role_id === r.id).map((p) => p.permission));
    return {
      ...r,
      member_count: Number(r.member_count),
      invite_count: Number(r.invite_count),
      mapping_count: Number(r.mapping_count),
      value: PREFIX + r.id,
      permissions: PERMISSION_KEYS.filter((k) => held.has(k)),
    };
  });
}

const insertPermissions = async (tx, roleId, permissions) => {
  const ins = tx.prepare("INSERT INTO custom_role_permissions (role_id, permission) VALUES (?, ?)");
  for (const p of permissions) await ins.run(roleId, p);
};

const DUPLICATE = { status: 409, body: { error: "A role with this name already exists" } };

// Runs a role change; a duplicate name is a 409. Sends the refusal and returns null, or
// returns the change's result.
async function change(res, fn) {
  let out;
  try {
    out = await db.retryOnDeadlock(() => db.transaction(fn)());
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
    out = DUPLICATE;
  }
  if (out && out.status) {
    res.status(out.status).json(out.body);
    return null;
  }
  return out || {};
}

module.exports = function addRoleRoutes(router) {
  // GET /:orgId/roles - the catalogue, the built-in roles (read-only) and the org's own.
  router.get(
    "/:orgId/roles",
    asyncHandler(async (req, res) => {
      const org = await loadOrg(req, res);
      if (!org) return;
      res.json({
        permissions: CATALOGUE.map(({ group, key, label, description }) => ({ group, key, label, description })),
        builtin: BUILTIN_ROLES.map((r) => ({ value: r, permissions: PERMISSION_KEYS.filter((k) => BUILTIN_PERMISSIONS[r].has(k)) })),
        custom: await listRoles(org.id),
      });
    }),
  );

  // POST /:orgId/roles  { name, description?, permissions: [] }
  router.post(
    "/:orgId/roles",
    asyncHandler(async (req, res) => {
      const org = await loadOrg(req, res);
      if (!org) return;
      const input = parseBody(req.body || {}, { partial: false });
      if (input.error) return res.status(400).json({ error: input.error });
      const id = crypto.randomUUID();
      const done = await change(res, async (tx) => {
        // The org row serialises creates, so the limit can't be raced past.
        await tx.prepare("SELECT id FROM organizations WHERE id = ? FOR UPDATE").get(org.id);
        const { n } = await tx.prepare("SELECT COUNT(*) AS n FROM custom_roles WHERE organization_id = ?").get(org.id);
        if (Number(n) >= MAX_ROLES_PER_ORG) {
          return { status: 409, body: { error: `An organization can have at most ${MAX_ROLES_PER_ORG} custom roles` } };
        }
        await tx
          .prepare("INSERT INTO custom_roles (id, organization_id, name, description, created_by) VALUES (?, ?, ?, ?, ?)")
          .run(id, org.id, input.name, input.description || null, req.user.id);
        await insertPermissions(tx, id, input.permissions);
        await auditInTx(tx, {
          userId: req.user.id,
          action: "custom_role_created",
          details: `org: ${org.name} (${org.id}), role: ${input.name} (${id}), permissions: ${input.permissions.join(", ") || "none"}`,
          ipAddress: getClientIp(req),
          organizationId: org.id,
        });
      });
      if (!done) return;
      res.status(201).json((await listRoles(org.id, id))[0]);
    }),
  );

  // PUT /:orgId/roles/:roleId  { name?, description?, permissions? } - fields left out stay.
  router.put(
    "/:orgId/roles/:roleId",
    asyncHandler(async (req, res) => {
      const org = await loadOrg(req, res);
      if (!org) return;
      const input = parseBody(req.body || {}, { partial: true });
      if (input.error) return res.status(400).json({ error: input.error });
      const done = await change(res, async (tx) => {
        const role = await tx
          .prepare("SELECT id, name, description FROM custom_roles WHERE id = ? AND organization_id = ? FOR UPDATE")
          .get(req.params.roleId, org.id);
        if (!role) return { status: 404, body: { error: "Role not found" } };
        const before = (await tx.prepare("SELECT permission FROM custom_role_permissions WHERE role_id = ?").all(role.id)).map((r) => r.permission);
        const after = input.permissions || before;
        const added = after.filter((p) => !before.includes(p));
        const removed = before.filter((p) => !after.includes(p));
        const name = input.name ?? role.name;
        const description = input.description === undefined ? role.description : input.description;
        if (!added.length && !removed.length && name === role.name && description === role.description) return {};
        await tx
          .prepare("UPDATE custom_roles SET name = ?, description = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?")
          .run(name, description, role.id);
        if (input.permissions) {
          await tx.prepare("DELETE FROM custom_role_permissions WHERE role_id = ?").run(role.id);
          await insertPermissions(tx, role.id, after);
        }
        await auditInTx(tx, {
          userId: req.user.id,
          action: "custom_role_updated",
          details:
            `org: ${org.name} (${org.id}), role: ${role.name}${name !== role.name ? ` -> ${name}` : ""} (${role.id}), ` +
            `added: ${added.join(", ") || "none"}, removed: ${removed.join(", ") || "none"}`,
          ipAddress: getClientIp(req),
          organizationId: org.id,
        });
        return {};
      });
      if (!done) return;
      res.json((await listRoles(org.id, req.params.roleId))[0]);
    }),
  );

  // DELETE /:orgId/roles/:roleId - refused (409) while a member, a pending invite or an
  // Entra mapping uses it, so nobody's access changes as a side effect.
  router.delete(
    "/:orgId/roles/:roleId",
    asyncHandler(async (req, res) => {
      const org = await loadOrg(req, res);
      if (!org) return;
      const done = await change(res, async (tx) => {
        // FOR UPDATE on the role blocks new references (their FK check needs the row), so
        // the counts below can't be raced.
        const role = await tx
          .prepare("SELECT id, name FROM custom_roles WHERE id = ? AND organization_id = ? FOR UPDATE")
          .get(req.params.roleId, org.id);
        if (!role) return { status: 404, body: { error: "Role not found" } };
        const count = async (sql) => Number((await tx.prepare(sql).get(role.id)).n);
        const members = await count("SELECT COUNT(*) AS n FROM workspace_members WHERE custom_role_id = ? FOR SHARE");
        const invites = await count("SELECT COUNT(*) AS n FROM workspace_invites WHERE custom_role_id = ? AND expires_at > UNIX_TIMESTAMP() FOR SHARE");
        const mappings = await count("SELECT COUNT(*) AS n FROM entra_role_mappings WHERE custom_role_id = ? FOR SHARE");
        if (members || invites || mappings) {
          return {
            status: 409,
            body: {
              error: `This role is in use (members: ${members}, pending invites: ${invites}, Entra mappings: ${mappings}). Move them to another role first.`,
              member_count: members, invite_count: invites, mapping_count: mappings,
            },
          };
        }
        await tx.prepare("DELETE FROM custom_roles WHERE id = ?").run(role.id);
        await auditInTx(tx, {
          userId: req.user.id,
          action: "custom_role_deleted",
          details: `org: ${org.name} (${org.id}), role: ${role.name} (${role.id})`,
          ipAddress: getClientIp(req),
          organizationId: org.id,
        });
        return {};
      });
      if (!done) return;
      res.json({ success: true });
    }),
  );
};

const express = require("express");
const router = express.Router();
const { db } = require("../db/database");
// Phase 2.2f: workspace-scoped branding. POST gated by requireWorkspaceAdminOr
// per the design doc (branding is a workspace_admin power, not editor).
const { requireWorkspaceAdminOr } = require("../lib/permissions");
const { resolveBranding, publicBranding } = require("../lib/branding");
const { asyncHandler } = require("../lib/async-handler");
const { applyWhiteLabel, WhiteLabelRefusal } = require("../lib/white-label");

// Get the current workspace's effective branding. #15: when the workspace has no
// row of its own, fall through to the platform default (workspace_id IS NULL)
// instead of the hardcoded ScreenTinker default, so unbranded/new workspaces
// inherit the instance brand.
router.get("/", asyncHandler(async (req, res) => {
  res.json(await resolveBranding(db, { workspaceId: req.workspaceId || null }));
}));

// Get branding by custom domain. #15: domain match -> platform default ->
// hardcoded. (Mounted behind requireAuth like the rest of this router; the
// public/pre-login path is GET /api/branding, registered before auth.)
router.get("/domain/:domain", asyncHandler(async (req, res) => {
  res.json(publicBranding(await resolveBranding(db, { domain: req.params.domain })));
}));

// Create or update the current workspace's white-label config. Restricted to
// workspace_admin / org_owner / org_admin / platform_admin, or a role with
// workspace.settings (Ref 7). The rules (incl.
// custom_domain / custom_css for platform admins only) and the audit row live in
// lib/white-label.js, shared with the import in routes/status.js.
router.post("/", requireWorkspaceAdminOr("workspace.settings"), asyncHandler(async (req, res) => {
  try {
    await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      await applyWhiteLabel(tx, req, req.body || {}, { mode: "update" });
    })());
  } catch (e) {
    if (e instanceof WhiteLabelRefusal) return res.status(e.status).json({ error: e.message });
    throw e;
  }

  res.json(
    await db
      .prepare("SELECT * FROM white_labels WHERE workspace_id = ?")
      .get(req.workspaceId),
  );
}));

module.exports = router;

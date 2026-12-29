const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const https = require("https");
const { v4: uuidv4 } = require("uuid");
const googleOAuth = require("../lib/google-oauth");
const piiFields = require("../lib/pii-fields");
const { pick, where, open, openRow, needReadable, isUnavailable, nameFor } = require("../lib/pii-read");
const otp = require("../lib/otp");
const { disconnectGoogle, GOOGLE_ONLY_SIGN_IN } = require("../lib/google-disconnect");
const { db } = require("../db/database");
const {
  generateToken,
  generateMfaPendingToken,
  verifyToken,
  requireAuth,
  requireAdmin,
  requireSuperAdmin,
  isPlatformRole,
  isPlatformStaff,
  PLATFORM_ROLES,
  ACCOUNT_DEACTIVATED_MESSAGE,
} = require("../middleware/auth");
const { resolveTenancy, accessContext, accessibleWorkspaceIds } = require("../lib/tenancy");
const { logActivity, auditOrWarn, auditInTx, AuditUnavailableError, getClientIp, auditRead } = require("../services/activity");
const { isPlatformDemotion } = require("../lib/grant-direction"); // Phase 1C
const { maskPhone } = require("../lib/mask");
const totp = require("../lib/totp");
const totpLockout = require("../lib/totp-lockout");
const { sendSignupEmails } = require("../services/signupEmails");
const {
  deleteUserCascade,
  OrgHasOtherMembersError,
} = require("../lib/user-deletion");
const {
  LastPlatformAdminError,
  lockPlatformAdmins,
  assertNotLastActivePlatformAdmin,
} = require("../lib/platform-admin-guard");
const config = require("../config");
const { asyncHandler } = require("../lib/async-handler");
const { resolveRow } = require("../lib/custom-roles"); // Ref 7
const { clearAdminLostIfAdmin } = require("../lib/workspace-admin-flag"); // Ref 7: needs_admin flag
const { disconnectUserSockets } = require("../lib/user-deactivation");
const { fieldAppMode, technicianOnlyRefusal } = require("../lib/field-technician");
// Ref 43: canonicalize a technician's phone to the SAME E.164 form the
// sign-in looks up (lib/field-phone.js is the single source).
const { normalizePhone } = require("../lib/field-phone");
const { isDuplicateKeyError } = require("../lib/outage-format");
const { parsePhone, parseRequiredPhone, duplicateUserError, looksLikePhone, PHONE_IN_USE } = require("../lib/user-phone");
const loginLimiter = require("../lib/login-limiter");
// Ref 5: OIDC id_token validation for the tenant-restricted Microsoft login - the
// same jose/JWKS trust anchors Ref 9's Service Principal auth already uses.
const { verifyEntraIdToken } = require("../middleware/entraToken");
// Ref 5: per-organization SSO-only mode (organizations.sso_only).
const { isSsoOnlyUser } = require("../lib/sso-policy");
const { closeRefusedSockets } = require("../lib/session-policy");
const SSO_REQUIRED = {
  code: "SSO_REQUIRED",
  error: "Your organization requires Microsoft sign-in.",
};
// Microsoft sign-in for an SSO-only member while it can't be verified (SSO_TENANT_ID
// unset). Nothing the user can do; their administrator has to.
const SSO_UNVERIFIED = {
  code: "SSO_UNVERIFIED",
  error: "Your organization requires Microsoft sign-in, but this server can't verify Microsoft sign-ins at the moment. Contact your administrator.",
};
// Ref 7: Entra app roles -> org/workspace roles, synced at verified Microsoft
// sign-in. Called through the module object (not destructured).
const entraRoleSync = require("../lib/entra-role-sync");
const ROLE_SYNC_FAILED = {
  code: "ROLE_SYNC_FAILED",
  error: "Sign-in could not complete; please try again.",
};

// Phase 2.1: find or create the user's default org+workspace. Returns the
// workspace_id to embed in the JWT. Idempotent: if the user already has
// memberships (e.g. migrated from Phase 1), returns the first one without
// creating anything.
// #12: allowCreate gates the MINT path only. An existing membership is always
// returned (idempotent). When allowCreate is false and the user has no
// membership, returns null - the caller is created org-less and an admin /
// operator assigns them to a workspace afterward.
// Phase 1C: `tx` - run on the caller's transaction (account creation: the user, their org
// and the audit row commit together) instead of a transaction of its own. Without `tx`
// (a sign-in of an existing account that has no workspace yet), minting the org makes the
// user its owner - a grant - so the org and its personal_org_created audit row are one
// transaction (no row, no org: AuditUnavailableError, 503). `ip`: for that row.
async function ensureDefaultOrgForUser(user, { allowCreate = true, tx = null, ip = null } = {}) {
  const h = tx || db;
  const existing = await h
    .prepare(
      `
    SELECT w.id FROM workspaces w
    JOIN workspace_members wm ON wm.workspace_id = w.id
    WHERE wm.user_id = ?
    ORDER BY wm.joined_at ASC LIMIT 1
  `,
    )
    .get(user.id);
  if (existing) return existing.id;
  // Refs 49/67: a user who already belongs to ANY organization (a regional_viewer,
  // a field_technician, an org admin of someone else's org, ...) is never minted a
  // personal org. They land in the first workspace they can reach - their own
  // membership-based access, never platform-wide - or in none.
  const anyOrg = await h
    .prepare("SELECT 1 AS hit FROM organization_members WHERE user_id = ? LIMIT 1")
    .get(user.id);
  if (anyOrg) {
    const ids = await accessibleWorkspaceIds(user.id, "user");
    if (!ids.length) return null;
    const first = await h
      .prepare(`SELECT id FROM workspaces WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY name, id LIMIT 1`)
      .get(...ids);
    return first ? first.id : null;
  }
  if (!allowCreate) return null;

  // No memberships -> mint a fresh org and Default workspace owned by user.
  const orgId = uuidv4();
  const wsId = uuidv4();
  // Never named after the person: an organization's name is saved readable.
  const orgName = `Organization ${orgId.slice(0, 8)}`;
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements
  // must be prepared from it, not the outer db, to actually participate in the transaction.
  const mint = async (t) => {
    await t.prepare(
      `INSERT INTO organizations (
      id, name, owner_user_id, plan_id,
      stripe_customer_id, stripe_subscription_id,
      subscription_status, subscription_ends
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      orgId,
      orgName,
      user.id,
      user.plan_id || "enterprise",
      user.stripe_customer_id || null,
      user.stripe_subscription_id || null,
      user.subscription_status || "active",
      user.subscription_ends || null,
    );
    await t.prepare(
      `INSERT INTO organization_members (organization_id, user_id, role) VALUES (?, ?, 'org_owner')`,
    ).run(orgId, user.id);
    await t.prepare(
      `INSERT INTO workspaces (id, organization_id, name, created_by) VALUES (?, ?, 'Default', ?)`,
    ).run(wsId, orgId, user.id);
    await t.prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'workspace_admin')`,
    ).run(wsId, user.id);
  };
  if (tx) await mint(tx);
  else {
    await db.retryOnDeadlock(() => db.transaction(async (t) => {
      await mint(t);
      await auditInTx(t, {
        userId: user.id,
        action: "personal_org_created",
        details: `org: ${orgName} (${orgId}), workspace: ${wsId}`,
        ipAddress: ip,
        workspaceId: wsId,
        organizationId: orgId,
      });
    })());
  }
  return wsId;
}

// Phase 1C: a new account - by registration or a first Google / Microsoft sign-in - is
// created in ONE transaction:
//   1. the platform-admins lock (lib/platform-admin-guard.js; it must be the first
//      statement), so concurrent creations are decided one at a time;
//   2. the user count, read under that lock: the FIRST account on an install becomes
//      platform_admin - exactly one, however many sign up at once - and, when public
//      registration is disabled, only that first account may be created;
//   3. the users row (`insertUser(tx, id, role)`), the optional personal org / workspace
//      (`allowOrg(isFirst)`, via ensureDefaultOrgForUser on the same transaction);
//   4. the audit row (`auditFields({ user, role, org, workspaceId })`), last.
// No audit row, no account: auditInTx throws AuditUnavailableError (503). Returns
// { refused: true } when registration is closed, else { user, role, org, workspaceId }.
// A duplicate email (lost race) surfaces as the INSERT's duplicate-key error.
async function createAccountTx({ insertUser, allowOrg, auditFields }) {
  return db.retryOnDeadlock(() => db.transaction(async (tx) => {
    await lockPlatformAdmins(tx);
    const count = Number((await tx.prepare("SELECT COUNT(*) AS count FROM users").get()).count);
    if (config.disableRegistration && count > 0) return { refused: true };
    const isFirst = count === 0;
    const role = isFirst ? "platform_admin" : "user";
    const id = uuidv4();
    await insertUser(tx, id, role);
    const user = openRow("users", await tx.prepare("SELECT * FROM users WHERE id = ?").get(id));
    const workspaceId = await ensureDefaultOrgForUser(user, { allowCreate: allowOrg(isFirst), tx });
    const org = workspaceId
      ? await tx.prepare("SELECT id, name FROM organizations WHERE owner_user_id = ? LIMIT 1").get(id)
      : null;
    await auditInTx(tx, auditFields({ user, role, org, workspaceId }));
    return { user, role, org, workspaceId };
  })());
}
const REGISTRATION_DISABLED = { error: "Public registration is disabled. Contact your administrator." };
const auditUnavailable = (res, err) => res.status(err.status).json({ error: err.message, code: err.code });

async function logFailedLogin(email, ip, reason) {
  // Ref 17: via logActivity so it lands in the tamper-evident hash chain like
  // every other audit row (was a raw INSERT).
  await logActivity(null, "auth:login_failed", `${email} - ${reason}`, null, ip, null);
}

async function logSuccessfulLogin(userId, email, ip) {
  try {
    // Phase 2.2 writer-leak fix: stamp the user's oldest workspace so this
    // login event is queryable in tenant-scoped activity views. Multi-workspace
    // users still land on one row; the activity dashboard already shows
    // per-user context separately from per-workspace context.
    const ws = await db
      .prepare(
        "SELECT workspace_id FROM workspace_members WHERE user_id = ? ORDER BY joined_at ASC LIMIT 1",
      )
      .get(userId);
    // Ref 17: chained, same as every other audit row (was a raw INSERT).
    await logActivity(userId, "auth:login_success", email, null, ip, ws?.workspace_id || null);
    await db.prepare(
      "UPDATE users SET last_login = UNIX_TIMESTAMP() WHERE id = ?",
    ).run(userId);
  } catch {}
}

// ==================== Local Auth ====================

// Returns true if new account creation is allowed at this moment.
// First-user setup (empty DB) is always allowed so a fresh install can be initialized.
async function canRegister() {
  if (!config.disableRegistration) return true;
  const userCount = (await db
    .prepare("SELECT COUNT(*) as count FROM users")
    .get()).count;
  return userCount === 0;
}

// Register
router.post("/register", asyncHandler(async (req, res) => {
  if (!await canRegister()) {
    return res.status(403).json({
      error: "Public registration is disabled. Contact your administrator.",
    });
  }
  const { password, name, createOrg } = req.body;
  const email = typeof req.body.email === "string" ? req.body.email.trim() : req.body.email;
  if (!email || !password)
    return res.status(400).json({ error: "Email and password required" });
  if (password.length < 8)
    return res
      .status(400)
      .json({ error: "Password must be at least 8 characters" });
  // A mobile number is required with the email (first setup, invited users, anyone
  // registering). Accounts created by SCIM, Google or Microsoft sign-in don't come
  // through here and need none. phone_country_code: the form's selector, used only
  // for a number typed without "+"; absent -> FIELD_AUTH_DEFAULT_CC.
  const parsedPhone = parseRequiredPhone(req.body.phone, req.body.phone_country_code);
  if (parsedPhone.error) return res.status(400).json({ error: parsedPhone.error });

  const by = where("users.email", email.toLowerCase());
  const existing = await db
    .prepare(`SELECT id FROM users WHERE ${by.sql}`)
    .get(by.param);
  if (existing)
    return res.status(409).json({ error: "Email already registered" });

  const passwordHash = bcrypt.hashSync(password, 10);
  // const plan = isFirstUser && config.selfHosted ? "enterprise" : "pro"; // Start on Pro trial
  const plan = "enterprise"; // Every account is enterprise for BeamOS
  // const trialStarted =
  //   isFirstUser && config.selfHosted ? null : Math.floor(Date.now() / 1000);
  const trialStarted = null; // BeamOS: no trial countdown, enterprise is permanent

  // First user becomes platform_admin (decided under a lock, see createAccountTx).
  // Phase 1 renamed the legacy 'superadmin' role to 'platform_admin'; new bootstrap users get the new name directly.
  // #12: org-on-create. Per-request createOrg overrides the deployment default
  // (config.autoCreateOrgOnSignup). The first user is always given an org so a
  // fresh install is never left headless. When neither applies, the user is
  // created org-less and lands on the "no workspaces yet" state until an admin
  // assigns them.
  // Audit: a brand-new user owns an org only if it was just created for them.
  const pii = piiFields.write("users", {
    email: email.toLowerCase(),
    phone: parsedPhone.phone,
    name: name || email.split("@")[0],
  });
  let created;
  try {
    created = await createAccountTx({
      insertUser: (tx, id, role) => tx.prepare(
        `
        INSERT INTO users (id, ${pii.columns}, password_hash, auth_provider, role, plan_id, trial_started, trial_plan)
        VALUES (?, ${pii.marks}, ?, 'local', ?, ?, ?, ?)
      `,
      ).run(
        id,
        ...pii.values,
        passwordHash,
        role,
        plan,
        trialStarted,
        trialStarted ? "pro" : null,
      ),
      allowOrg: (isFirst) => isFirst || (createOrg !== undefined ? !!createOrg : config.autoCreateOrgOnSignup),
      auditFields: ({ user: u, role, org, workspaceId: ws }) => ({
        userId: u.id,
        action: "user_registered",
        details: `email: ${u.email}, role: ${role}, org_created: ${!!org}` + (org ? `, org: ${org.name} (${org.id})` : ""),
        ipAddress: getClientIp(req),
        workspaceId: ws,
        organizationId: org ? org.id : null,
      }),
    });
  } catch (e) {
    if (isDuplicateKeyError(e)) {
      const dup = duplicateUserError(e);
      if (dup && dup.code === "PHONE_IN_USE") return res.status(409).json(dup);
      return res.status(409).json({ error: "Email already registered", code: "EMAIL_IN_USE" });
    }
    throw e;
  }
  if (created.refused) return res.status(403).json(REGISTRATION_DISABLED);
  const { workspaceId } = created;
  const user = open(await db
    .prepare(
      `SELECT id, ${pick("users", "", ["email", "name", "avatar_url"])}, role, auth_provider, plan_id, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_ends FROM users WHERE id = ?`,
    )
    .get(created.user.id));
  const token = generateToken(user, workspaceId, { authMethod: "password" });

  res.status(201).json({ token, user, current_workspace_id: workspaceId });

  // Welcome + admin-notify emails (hosted instance only, idempotent, async).
  sendSignupEmails(user, req);
}));

// What was typed to sign in: `identifier`, or `email` from older clients. Returns null
// when missing, { mobile: true, label } for a mobile number (which has no password
// sign-in, so it is never looked up), else { kind: 'email' | 'invalid', value, label }.
// label is what the audit log records: the email, or the MASKED number.
function parseLoginIdentifier(body) {
  const raw = body.identifier !== undefined && body.identifier !== null && body.identifier !== ""
    ? body.identifier
    : body.email;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim();
  if (s.includes("@")) return { kind: "email", value: s.toLowerCase(), label: s };
  if (looksLikePhone(s)) {
    const phone = normalizePhone(s);
    return { mobile: true, label: phone ? `${maskPhone(phone)} (mobile)` : "invalid mobile number" };
  }
  return { kind: "invalid", value: s, label: "not an email address" };
}

// Compared against when no usable password hash exists (unknown identifier, an account
// linked to Google / Microsoft, a local account without a password), so those take
// about as long as a wrong password and the timing doesn't reveal which accounts
// exist. Same cost factor as real hashes (10). Made on first use.
let dummyHash = null;
function passwordMatches(password, hash) {
  if (typeof hash === "string" && hash.startsWith("$2")) {
    return bcrypt.compareSync(String(password), hash);
  }
  if (!dummyHash) dummyHash = bcrypt.hashSync("beamos-timing-equaliser", 10);
  bcrypt.compareSync(String(password), dummyHash);
  return false;
}

const INVALID_CREDENTIALS = { error: "Invalid email or password" };
const USE_MOBILE_CODE = { code: "USE_MOBILE_CODE", error: "Sign in with a mobile code instead" };
const USE_EMAIL = { code: "USE_EMAIL", error: "Sign in with your email instead" };
const LOGIN_LOCKED = {
  code: "LOGIN_LOCKED",
  error: "Too many failed sign-in attempts. Try again in 15 minutes.",
};

// The whole users row with this email, or undefined.
async function userByEmail(email) {
  const by = where("users.email", email);
  return openRow("users", await db.prepare(`SELECT * FROM users WHERE ${by.sql}`).get(by.param));
}
const userById = async (id) => openRow("users", await db.prepare("SELECT * FROM users WHERE id = ?").get(id));

// Login with email + password (docs/sign-in.md). A mobile number signs in only with a
// one-time code (/otp/* below): the answer to one here is the same whether it exists or
// not, and the password is not checked.
router.post("/login", asyncHandler(async (req, res) => {
  const { password } = req.body;
  const identifier = parseLoginIdentifier(req.body || {});
  const ip = getClientIp(req);
  if (identifier && identifier.mobile) {
    logFailedLogin(identifier.label, ip, "Password sign-in with a mobile number");
    return res.status(400).json(otp.available() ? USE_MOBILE_CODE : USE_EMAIL);
  }
  if (!identifier || !password)
    return res.status(400).json({ error: "Email and password required" });

  // A user only when the identifier names a LOCAL (password) account: one linked to
  // Google or Microsoft gets exactly what an unknown identifier gets.
  const found = identifier.kind === "email" ? await userByEmail(identifier.value) : null;
  const user = found && found.auth_provider === "local" ? found : null;
  const limitKey = loginLimiter.accountKey(found, identifier);

  // Checked before the password, for known and unknown identifiers alike.
  if (loginLimiter.isLocked(limitKey, ip)) {
    await logFailedLogin(identifier.label, ip, "Too many failed attempts");
    return res.status(429).json(LOGIN_LOCKED);
  }

  if (!passwordMatches(password, user && user.password_hash)) {
    loginLimiter.recordFailure(limitKey, ip);
    const reason = !found
      ? "User not found"
      : found.auth_provider !== "local"
        ? `Password sign-in not available (${found.auth_provider} account)`
        : "Wrong password";
    logFailedLogin(identifier.label, ip, reason);
    return res.status(401).json(INVALID_CREDENTIALS);
  }
  // Ref 5/8: refuse a deactivated account - only AFTER the password checked out, so
  // this distinct message is never an account-enumeration oracle.
  if (user.deactivated_at) {
    logFailedLogin(identifier.label, ip, "Account deactivated");
    return res.status(403).json({ error: ACCOUNT_DEACTIVATED_MESSAGE });
  }
  // Ref 5: SSO-only org - refuse password login. Same post-password position as
  // the deactivated check (no enumeration), and BEFORE the TOTP branch so a
  // blocked user never receives an mfa_token.
  if (await isSsoOnlyUser(db, user)) {
    await logFailedLogin(identifier.label, ip, "SSO required");
    return res.status(403).json(SSO_REQUIRED);
  }
  loginLimiter.recordSuccess(limitKey, ip);

  // #100: password OK. If TOTP is enabled, DON'T issue a session yet - return an
  // mfa_pending token; the client completes via POST /api/auth/totp/verify. Google
  // sign-in and the mobile code sign-in do the same. Microsoft sign-in and the
  // API-token path don't ask for a TOTP code.
  if (user.totp_enabled) {
    return res.json({
      mfa_required: true,
      mfa_token: generateMfaPendingToken(user),
    });
  }
  await issueSession(req, res, user);
}));

// #100: finish an interactive login - shared by /login (no TOTP) and /totp/verify
// (after TOTP). Logs the successful login + issues the full session JWT. authMethod:
// the first step of the sign-in, with or without TOTP.
async function issueSession(req, res, user, extra = {}, { authMethod = "password" } = {}) {
  needReadable(user, "email");
  const how = {
    google: " (signed in with Google)",
    otp: " (signed in with mobile code)",
    field_otp: " (signed in with mobile code)",
  }[authMethod] || "";
  logSuccessfulLogin(user.id, user.email + how, getClientIp(req));
  const workspaceId = await ensureDefaultOrgForUser(user, {
    allowCreate: config.autoCreateOrgOnSignup,
    ip: getClientIp(req),
  });
  const token = generateToken(user, workspaceId, { authMethod });
  res.json({
    token,
    user: withoutSecrets(user),
    current_workspace_id: workspaceId,
    ...extra,
  });
}

// #100: callers have a SELECT * row. Strip password_hash AND the TOTP internals (the
// encrypted secret + the replay counter), the Google account ID and the encrypted copies of
// personal data (lib/pii-fields.js), so no secret/internal rides in the response
// body - "secrets never in responses", same as the API token work.
function withoutSecrets(user) {
  const { password_hash, totp_secret_enc, totp_last_step, google_id, ...safeUser } = user;
  return piiFields.withoutCopies(safeUser);
}

// ==================== TOTP MFA (#100) ====================
// Opt-in per-user, LOCAL accounts only (SSO IdPs own MFA). Enrollment is a two-step
// confirm (setup -> enable) so a mistyped secret can't lock anyone out. Recovery
// codes are shown ONCE at enable, stored SHA-256-hashed, single-use.

const RECOVERY_CODE_COUNT = 10;

async function recoveryCodesRemaining(userId) {
  return (await db
    .prepare(
      "SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL",
    )
    .get(userId)).n;
}

// Atomically replace a user's recovery codes - no window where old + new both verify
// (tightening #3). Returns the plaintext set (shown ONCE). db.transaction()'s callback
// gets a transaction-scoped handle (tx) - statements must be prepared from it, not the
// outer db, to actually participate in the transaction.
async function resetRecoveryCodes(userId) {
  const { plain, hashes } = totp.generateRecoveryCodes(RECOVERY_CODE_COUNT);
  await db.transaction(async (tx) => {
    await tx.prepare("DELETE FROM totp_recovery_codes WHERE user_id = ?").run(userId);
    const ins = tx.prepare(
      "INSERT INTO totp_recovery_codes (id, user_id, code_hash) VALUES (?, ?, ?)",
    );
    for (const h of hashes) await ins.run(uuidv4(), userId, h);
  })();
  return plain;
}

// Consume one single-use recovery code (mark used). True if a fresh code matched.
// One conditional UPDATE, no read first: of two requests with the same code at the
// same time, only the one whose UPDATE changes the row wins (used_at IS NULL is
// re-checked under the row lock), so a code is never accepted twice.
async function consumeRecoveryCode(userId, input) {
  if (!input) return false;
  const r = await db.prepare(
    "UPDATE totp_recovery_codes SET used_at = UNIX_TIMESTAMP() WHERE user_id = ? AND code_hash = ? AND used_at IS NULL LIMIT 1",
  ).run(userId, totp.hashRecoveryCode(input));
  return Number(r && r.changes) === 1;
}

// Record a valid authenticator code's time step as used. True only for the request
// whose conditional UPDATE moved totp_last_step forward: a second request with the
// same code (same step), even at the same moment, finds totp_last_step already at
// that step and changes nothing. extraWhere narrows it further (e.g. "totp_enabled = 1").
async function claimTotpStep(userId, step, extraWhere = "") {
  const r = await db.prepare(
    `UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?${extraWhere ? ` AND ${extraWhere}` : ""}`,
  ).run(step, userId, step);
  return Number(r && r.changes) === 1;
}

// The wrong-code lockout (lib/totp-lockout), keyed by user id and shared by
// /totp/verify, /totp/disable and /totp/recovery-codes/regenerate: 5 wrong codes on
// any of them lock all three for 15 minutes.
const TOTP_LOCKED = { error: "Too many invalid codes. Try again later." };

router.get("/totp/status", requireAuth, asyncHandler(async (req, res) => {
  const u = await db
    .prepare("SELECT totp_enabled, auth_provider FROM users WHERE id = ?")
    .get(req.user.id);
  res.json({
    enabled: !!u.totp_enabled,
    eligible: u.auth_provider === "local",
    recovery_codes_remaining: u.totp_enabled
      ? await recoveryCodesRemaining(req.user.id)
      : 0,
  });
}));

// Step 1: mint a pending secret + return the otpauth:// URI (frontend renders the QR).
router.post("/totp/setup", requireAuth, asyncHandler(async (req, res) => {
  const u = needReadable(open(await db
    .prepare(
      `SELECT auth_provider, totp_enabled, ${pick("users", "", ["email"])} FROM users WHERE id = ?`,
    )
    .get(req.user.id)), "email");
  if (u.auth_provider !== "local")
    return res.status(400).json({
      error:
        "TOTP is only for password accounts; your identity provider manages MFA.",
    });
  if (u.totp_enabled)
    return res
      .status(409)
      .json({ error: "TOTP already enabled. Disable it first to re-enroll." });
  const secret = totp.generateSecret();
  await db.prepare(
    "UPDATE users SET totp_secret_enc = ?, totp_enabled = 0, updated_at = UNIX_TIMESTAMP() WHERE id = ?",
  ).run(totp.encryptSecret(secret), req.user.id);
  res.json({ otpauth_uri: totp.keyuri(u.email, secret), secret });
}));

// Step 2: confirm a code from the user's app, THEN enable + issue recovery codes (once).
router.post("/totp/enable", requireAuth, asyncHandler(async (req, res) => {
  const u = await db
    .prepare(
      "SELECT totp_secret_enc, totp_enabled, totp_last_step, auth_provider FROM users WHERE id = ?",
    )
    .get(req.user.id);
  if (u.auth_provider !== "local")
    return res
      .status(400)
      .json({ error: "TOTP unavailable for SSO accounts." });
  if (u.totp_enabled)
    return res.status(409).json({ error: "TOTP already enabled." });
  if (!u.totp_secret_enc)
    return res
      .status(400)
      .json({ error: "Start with POST /api/auth/totp/setup." });
  const step = totp.verifyCode(
    req.body.code,
    totp.decryptSecret(u.totp_secret_enc),
    u.totp_last_step,
  );
  if (!step) return res.status(400).json({ error: "Invalid code" });
  // Conditional: still off, still the secret that was checked, and the step not used.
  // Of two requests at once, one turns it on and gets the recovery codes; the other
  // changes nothing.
  const on = await db.prepare(
    "UPDATE users SET totp_enabled = 1, totp_last_step = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ? AND totp_enabled = 0 AND totp_secret_enc = ? AND totp_last_step < ?",
  ).run(step, req.user.id, u.totp_secret_enc, step);
  if (Number(on && on.changes) !== 1) {
    const now = await db.prepare("SELECT totp_enabled FROM users WHERE id = ?").get(req.user.id);
    if (now && now.totp_enabled) return res.status(409).json({ error: "TOTP already enabled." });
    return res.status(400).json({ error: "Invalid code" });
  }
  const recoveryCodes = await resetRecoveryCodes(req.user.id);
  // Audit (awaited): the count only - never the codes or the secret.
  await auditOrWarn({
    userId: req.user.id,
    action: "totp_enabled",
    details: `recovery_codes: ${recoveryCodes.length}`,
    target: req.user.id,
    ipAddress: getClientIp(req),
  });
  res.json({ enabled: true, recovery_codes: recoveryCodes }); // shown ONCE
}));

// Disable: re-auth with a current code (or a recovery code) so a hijacked session
// can't silently strip MFA. Clears the secret + all recovery codes.
router.post("/totp/disable", requireAuth, asyncHandler(async (req, res) => {
  const u = await db
    .prepare(
      "SELECT totp_secret_enc, totp_enabled, totp_last_step FROM users WHERE id = ?",
    )
    .get(req.user.id);
  if (!u.totp_enabled)
    return res.status(400).json({ error: "TOTP is not enabled." });
  if (totpLockout.isLocked(req.user.id)) return res.status(429).json(TOTP_LOCKED);
  // Each code once: the step is claimed (conditional UPDATE), or the recovery code used.
  const step = totp.verifyCode(
    req.body.code,
    totp.decryptSecret(u.totp_secret_enc),
    u.totp_last_step,
  );
  const viaTotpCode = !!step && await claimTotpStep(req.user.id, step, "totp_enabled = 1");
  const ok = viaTotpCode || await consumeRecoveryCode(req.user.id, req.body.code);
  if (!ok) {
    totpLockout.recordFailure(req.user.id);
    return res.status(400).json({ error: "Invalid code" });
  }
  totpLockout.reset(req.user.id);
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements
  // must be prepared from it, not the outer db, to actually participate in the transaction.
  await db.transaction(async (tx) => {
    await tx.prepare(
      "UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = 0, updated_at = UNIX_TIMESTAMP() WHERE id = ?",
    ).run(req.user.id);
    await tx.prepare("DELETE FROM totp_recovery_codes WHERE user_id = ?").run(
      req.user.id,
    );
  })();
  // Audit (awaited): disabling MFA weakens the account. Which kind of code was
  // used, never the code itself.
  await auditOrWarn({
    userId: req.user.id,
    action: "totp_disabled",
    details: `via: ${viaTotpCode ? "totp_code" : "recovery_code"}`,
    target: req.user.id,
    ipAddress: getClientIp(req),
  });
  res.json({ enabled: false });
}));

// Regenerate recovery codes: re-auth (current code) + ATOMIC replace (tightening #3).
router.post("/totp/recovery-codes/regenerate", requireAuth, asyncHandler(async (req, res) => {
  const u = await db
    .prepare(
      "SELECT totp_secret_enc, totp_enabled, totp_last_step FROM users WHERE id = ?",
    )
    .get(req.user.id);
  if (!u.totp_enabled)
    return res.status(400).json({ error: "TOTP is not enabled." });
  if (totpLockout.isLocked(req.user.id)) return res.status(429).json(TOTP_LOCKED);
  const step = totp.verifyCode(
    req.body.code,
    totp.decryptSecret(u.totp_secret_enc),
    u.totp_last_step,
  );
  // The step is claimed with a conditional UPDATE: the same code twice, even at once,
  // creates one new set of recovery codes.
  if (!step || !(await claimTotpStep(req.user.id, step, "totp_enabled = 1"))) {
    totpLockout.recordFailure(req.user.id);
    return res.status(400).json({ error: "Invalid code" });
  }
  totpLockout.reset(req.user.id);
  const recoveryCodes = await resetRecoveryCodes(req.user.id);
  // Audit (awaited): the count only - never the codes.
  await auditOrWarn({
    userId: req.user.id,
    action: "totp_recovery_codes_regenerated",
    details: `count: ${recoveryCodes.length}`,
    target: req.user.id,
    ipAddress: getClientIp(req),
  });
  res.json({ recovery_codes: recoveryCodes });
}));

// Second login step: exchange an mfa_pending token + a code (TOTP or recovery) for a
// full session. Per-route 10/min rate-limit (server.js) + per-user lockout (#87 model).
router.post("/totp/verify", asyncHandler(async (req, res) => {
  const { mfa_token, code } = req.body;
  if (!mfa_token || !code)
    return res.status(400).json({ error: "mfa_token and code required" });
  let decoded;
  try {
    decoded = verifyToken(mfa_token);
  } catch {
    return res.status(401).json({ error: "mfa session expired" });
  }
  if (!decoded.mfa_pending || !decoded.id)
    return res.status(401).json({ error: "invalid mfa token" });
  if (totpLockout.isLocked(decoded.id)) return res.status(429).json(TOTP_LOCKED);

  const user = needReadable(await userById(decoded.id), "email");
  if (!user || !user.totp_enabled)
    return res.status(401).json({ error: "invalid mfa token" });
  // Ref 5/8: deactivated between the password step and this one.
  if (user.deactivated_at)
    return res.status(403).json({ error: ACCOUNT_DEACTIVATED_MESSAGE });
  // Ref 5: org switched to SSO-only between the password step and this one.
  // Checked before the code so a refused attempt consumes no TOTP step / recovery code.
  if (await isSsoOnlyUser(db, user)) {
    await logFailedLogin(user.email, getClientIp(req), "SSO required");
    return res.status(403).json(SSO_REQUIRED);
  }

  // TOTP first, then a recovery code. Each is accepted once: the step is claimed with
  // a conditional UPDATE on totp_last_step (replay, including two requests at the same
  // moment with the same code), the recovery code with a conditional UPDATE on used_at.
  const step = totp.verifyCode(
    code,
    totp.decryptSecret(user.totp_secret_enc),
    user.totp_last_step,
  );
  let viaRecovery = false;
  if (step && await claimTotpStep(user.id, step, "totp_enabled = 1")) {
    // accepted
  } else if (await consumeRecoveryCode(user.id, code)) {
    viaRecovery = true;
  } else {
    totpLockout.recordFailure(decoded.id);
    logFailedLogin(user.email, getClientIp(req), "Bad TOTP/recovery code");
    return res.status(401).json({ error: "Invalid code" });
  }
  totpLockout.reset(decoded.id);
  await issueSession(req, res, user, {
    via_recovery: viaRecovery,
    recovery_codes_remaining: await recoveryCodesRemaining(user.id),
  }, {
    authMethod: ["google", "otp"].includes(decoded.auth_method) ? decoded.auth_method : "password",
  });
}));

// ==================== Mobile number + one-time code ====================
// Existing accounts only, with a number its owner has verified in Settings. Codes and
// limits: lib/otp.js. The answers never tell whether a number belongs to an account; what
// is wrong with an account is said only after the right code.

const OTP_INVALID = {
  code: "OTP_INVALID",
  error: "The code is wrong or has expired. Check it, or ask for a new one.",
};
const OTP_TWO_FACTOR_REQUIRED = {
  code: "OTP_TWO_FACTOR_REQUIRED",
  error: "Platform administrators can sign in with a mobile code only when two-factor authentication is on. Sign in with your password and turn it on in Settings.",
};
const otpWait = (res, retryAfter) =>
  res.set("Retry-After", String(retryAfter)).status(429).json({
    code: "OTP_WAIT",
    retry_after: retryAfter,
    error: `Please wait ${retryAfter < 90 ? `${retryAfter} seconds` : `${Math.ceil(retryAfter / 60)} minutes`} before asking for another code.`,
  });
const otpSent = (requestId) => ({
  sent: true,
  request_id: requestId,
  resend_after: otp.RESEND_MS / 1000,
  expires_in: otp.CODE_MS / 1000,
});
const otpOff = (res) => res.status(404).json({ error: "Not found" });

async function sendLoginCode(req, res) {
  if (!otp.available()) return otpOff(res);
  const parsed = parseRequiredPhone(req.body?.phone, req.body?.phone_country_code);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const by = where("users.phone", parsed.phone);
  const user = open(await db
    .prepare(`SELECT id, ${pick("users", "", ["phone"])}, phone_verified_at, phone_verified_by FROM users WHERE ${by.sql}`)
    .get(by.param));
  const r = await otp.request(db, {
    purpose: "login",
    phone: parsed.phone,
    userId: user ? user.id : null,
    ip: getClientIp(req),
    deliver: !!user && otp.isVerified(user) && otp.canSend(parsed.phone),
  });
  if (r.retryAfter) return otpWait(res, r.retryAfter);
  // Not awaited: how long a delivery takes, or its failure, would tell that the number exists.
  r.sent.catch((err) => console.error(`[otp] sending to ${maskPhone(parsed.phone)} failed: ${piiFields.logReason(err)}`));
  res.json(otpSent(r.requestId));
}

async function verifyLoginCode(req, res, { fieldApp = false } = {}) {
  if (!otp.available()) return otpOff(res);
  const { request_id, code } = req.body || {};
  if (!request_id || !code) return res.status(400).json({ error: "request_id and code are required" });
  const ip = getClientIp(req);
  const r = await otp.check(db, { purpose: "login", requestId: request_id, code });
  const user = r.userId ? await userById(r.userId) : null;
  if (r.ok) needReadable(user, "phone", "email");
  // The number may have been changed since the code was sent.
  if (!r.ok || !user || !otp.isVerified(user) || otp.phoneHash(user.phone) !== r.phoneHash) {
    await logFailedLogin(user ? maskPhone(user.phone) : "(mobile code)", ip, "Wrong or expired mobile code");
    return res.status(401).json(OTP_INVALID);
  }
  const label = `${maskPhone(user.phone)} (mobile code)`;
  if (user.deactivated_at) {
    await logFailedLogin(label, ip, "Account deactivated");
    return res.status(403).json({ error: ACCOUNT_DEACTIVATED_MESSAGE });
  }
  const technician = fieldApp && !(await technicianOnlyRefusal(db, user));
  if (!technician && await isSsoOnlyUser(db, user)) {
    await logFailedLogin(label, ip, "SSO required");
    return res.status(403).json(SSO_REQUIRED);
  }
  if (isPlatformStaff(user.role) && !user.totp_enabled) {
    await logFailedLogin(label, ip, "Platform account without two-factor");
    return res.status(403).json(OTP_TWO_FACTOR_REQUIRED);
  }
  if (user.totp_enabled) {
    return res.json({ mfa_required: true, mfa_token: generateMfaPendingToken(user, { authMethod: "otp" }) });
  }
  await issueSession(req, res, user, {}, { authMethod: technician ? "field_otp" : "otp" });
}

router.post("/otp/send", asyncHandler(sendLoginCode));
router.post("/otp/verify", asyncHandler((req, res) => verifyLoginCode(req, res)));

// Settings: the signed-in user proves that the number on their account is theirs.
router.post("/phone/send-code", requireAuth, asyncHandler(async (req, res) => {
  if (!otp.available()) return otpOff(res);
  const user = needReadable(open(await db
    .prepare(`SELECT id, ${pick("users", "", ["phone"])}, phone_verified_at, phone_verified_by, auth_provider, password_hash FROM users WHERE id = ?`)
    .get(req.user.id)), "phone");
  if (!user) return res.status(404).json({ error: "User not found" });
  if (!user.phone) return res.status(400).json({ code: "PHONE_MISSING", error: "Save your mobile number first." });
  if (otp.isVerified(user)) return res.json({ phone_verified: true });
  // Saving a number asks a password account for its password. An account without one can
  // save it freely, so making it a way to sign in needs a recent sign-in instead.
  if (!hasPassword(user) && !signedInRecently(req)) return res.status(403).json(RECENT_SIGN_IN_REQUIRED);
  if (!otp.canSend(user.phone)) {
    return res.status(400).json({ code: "OTP_NUMBER_NOT_ALLOWED", error: "Codes can't be sent to this number on this server." });
  }
  const r = await otp.request(db, {
    purpose: "verify", phone: user.phone, userId: user.id, ip: getClientIp(req), deliver: true,
  });
  if (r.retryAfter) return otpWait(res, r.retryAfter);
  try {
    await r.sent;
  } catch (err) {
    console.error(`[otp] sending to ${maskPhone(user.phone)} failed: ${piiFields.logReason(err)}`);
    return res.status(502).json({ code: "OTP_SEND_FAILED", error: "The code could not be sent. Please try again later." });
  }
  res.json(otpSent(r.requestId));
}));

router.post("/phone/verify", requireAuth, asyncHandler(async (req, res) => {
  if (!otp.available()) return otpOff(res);
  const { request_id, code } = req.body || {};
  if (!request_id || !code) return res.status(400).json({ error: "request_id and code are required" });
  const r = await otp.check(db, { purpose: "verify", requestId: request_id, code });
  if (!r.ok || r.userId !== req.user.id) return res.status(400).json(OTP_INVALID);
  try {
    // Phase 1C: a new way to sign in - it and its audit row commit together.
    const done = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const cur = needReadable(open(await tx.prepare(`SELECT ${pick("users", "", ["phone"])} FROM users WHERE id = ? FOR UPDATE`).get(req.user.id)), "phone");
      if (!cur || !cur.phone || otp.phoneHash(cur.phone) !== r.phoneHash) return false; // changed meanwhile
      await tx.prepare(
        "UPDATE users SET phone_verified_at = UNIX_TIMESTAMP(), phone_verified_by = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?",
      ).run(r.sender, req.user.id);
      await auditInTx(tx, {
        userId: req.user.id,
        action: "phone_verified",
        details: `phone: ${maskPhone(cur.phone)}, sender: ${r.sender}`,
        target: req.user.id,
        ipAddress: getClientIp(req),
      });
      return true;
    })());
    if (!done) return res.status(400).json(OTP_INVALID);
  } catch (err) {
    if (err instanceof AuditUnavailableError) return auditUnavailable(res, err);
    throw err;
  }
  res.json({ phone_verified: true });
}));

// ==================== Google OAuth ====================

const GOOGLE_EMAIL_UNVERIFIED = {
  code: "GOOGLE_EMAIL_UNVERIFIED",
  error: "The email address of this Google account is not verified. Verify it with Google, then sign in again.",
};
const GOOGLE_ACCOUNT_MISMATCH = {
  code: "GOOGLE_ACCOUNT_MISMATCH",
  error: "This Google account is not the one linked to your BeamOS account. Contact your administrator.",
};

const GOOGLE_NOT_CONNECTED = {
  code: "GOOGLE_NOT_CONNECTED",
  error: "An account with this email already exists. Sign in the way you usually do, then connect Google in Settings.",
};
const GOOGLE_IN_USE = {
  code: "GOOGLE_IN_USE",
  error: "This Google account is already connected to another BeamOS account.",
};
const GOOGLE_ALREADY_CONNECTED = {
  code: "GOOGLE_ALREADY_CONNECTED",
  error: "A Google account is already connected. Disconnect it first.",
};
const GOOGLE_RESULT_ERRORS = {
  expired: { code: "GOOGLE_EXPIRED", error: "The Google sign-in took too long or was started in another window. Please try again." },
  cancelled: { code: "GOOGLE_CANCELLED", error: "Google sign-in was cancelled." },
  failed: { code: "GOOGLE_FAILED", error: "Google sign-in failed. Please try again." },
};

// Sign-in with a verified Google identity ({ sub, email, email_verified, name, picture }).
// Shared by the redirect flow (/google/finish) and POST /google. An account is found only
// by the Google account ID connected to it (users.google_id). An existing account is never
// linked by its email: its owner connects Google in Settings.
async function googleSignIn(req, res, identity) {
  const ip = getClientIp(req);
  if (identity.email_verified !== true) {
    await logFailedLogin("(google sign-in)", ip, "Google email address not verified");
    return res.status(403).json(GOOGLE_EMAIL_UNVERIFIED);
  }
  const { sub: googleId, email, name, picture } = identity;
  let user = openRow("users", await db.prepare("SELECT * FROM users WHERE google_id = ?").get(googleId));
  const connected = !!user;
  if (!user) user = await userByEmail(email);
  needReadable(user, "email");

  // Same email, but another Google account is connected: this one doesn't open it.
  if (user && !connected && user.google_id) {
    await logFailedLogin(user.email, ip, "Different Google account");
    return res.status(403).json(GOOGLE_ACCOUNT_MISMATCH);
  }
  if (user && user.deactivated_at) {
    logFailedLogin(user.email, ip, "Account deactivated");
    return res.status(403).json({ error: ACCOUNT_DEACTIVATED_MESSAGE });
  }
  // Ref 5: a member of an SSO-only org can't use Google.
  if (user && await isSsoOnlyUser(db, user)) {
    await logFailedLogin(user.email, ip, "SSO required");
    return res.status(403).json(SSO_REQUIRED);
  }
  if (user && !connected) {
    await logFailedLogin(user.email, ip, "Google not connected");
    return res.status(409).json(GOOGLE_NOT_CONNECTED);
  }

  let isNewUser = false;
  if (!user) {
    if (!await canRegister()) return res.status(403).json(REGISTRATION_DISABLED);
    // Phase 1C: user + personal org (when auto-created) + audit row in one transaction;
    // the first account on an install becomes platform_admin (see createAccountTx).
    const pii = piiFields.write("users", { email, name: name || "", avatar_url: picture || "" });
    let created;
    try {
      created = await createAccountTx({
        insertUser: (tx, id, role) => tx.prepare(
          `INSERT INTO users (id, ${pii.columns}, auth_provider, provider_id, google_id, role, plan_id, trial_started, trial_plan)
           VALUES (?, ${pii.marks}, 'google', ?, ?, ?, 'enterprise', NULL, NULL)`,
        ).run(id, ...pii.values, googleId, googleId, role),
        allowOrg: () => config.autoCreateOrgOnSignup,
        auditFields: ({ user: u, role }) => ({
          userId: u.id,
          action: "user_created_sso",
          details: `email: ${u.email}, provider: google, role: ${role}`,
          ipAddress: ip,
        }),
      });
    } catch (err) {
      // The same email or Google account was added at the same moment.
      if (isDuplicateKeyError(err)) return res.status(409).json(GOOGLE_NOT_CONNECTED);
      throw err;
    }
    if (created.refused) return res.status(403).json(REGISTRATION_DISABLED);
    user = created.user;
    isNewUser = true;
  }

  // Two-factor on: no session yet. The code step (POST /api/auth/totp/verify) is the
  // one the password sign-in uses.
  if (user.totp_enabled) {
    return res.json({
      mfa_required: true,
      mfa_token: generateMfaPendingToken(user, { authMethod: "google" }),
    });
  }
  await issueSession(req, res, user, {}, { authMethod: "google" });
  // Welcome + admin-notify only when this Google login created a new account.
  if (isNewUser) sendSignupEmails(user, req);
}

// asyncHandler, plus: no audit row, no change (503).
const googleRoute = (fn) => asyncHandler(async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof AuditUnavailableError) return auditUnavailable(res, err);
    throw err;
  }
});
const googleOnly = (req, res, next) =>
  googleOAuth.isConfigured() ? next() : res.status(404).json({ error: "Not found" });

// POST /google { credential }: sign-in with a Google ID token issued to this server's
// GOOGLE_CLIENT_ID, for clients that already hold one. The web app uses the flow below.
router.post("/google", googleRoute(async (req, res) => {
  if (!config.googleClientId) return res.status(404).json({ error: "Not found" });
  const { credential } = req.body || {};
  if (!credential)
    return res.status(400).json({ error: "Google credential required" });
  let identity;
  try {
    identity = await googleOAuth.verifyIdToken(credential);
  } catch (err) {
    // No verified email exists yet (same as a rejected Microsoft id_token).
    await logFailedLogin("(google sign-in)", getClientIp(req), "ID token rejected");
    console.warn(`[google] ${googleOAuth.rejectReason(err)}`);
    return res.status(401).json({ error: "Google authentication failed" });
  }
  await googleSignIn(req, res, identity);
}));

// The web app's flow (lib/google-oauth.js): start -> Google -> callback -> the page's
// finish request. Neither address the browser sees holds a session token.
router.post("/google/start", googleOnly, (req, res) => {
  res.json({ url: googleOAuth.begin(res, "login") });
});

router.get("/google/callback", googleOnly, asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const result = await googleOAuth.complete(req, res);
  if (result) {
    if (result.error === "failed") {
      console.warn(`[google] sign-in failed: ${result.reason}`);
      await logFailedLogin("(google sign-in)", getClientIp(req), result.reason);
    }
    const { nonce, ...identity } = result.identity || {};
    googleOAuth.giveResult(res, {
      purpose: result.purpose,
      userId: result.userId,
      ...(result.error ? { error: result.error } : { identity }),
    });
  }
  // Without a result (not a flow of this browser, or too late) /finish says "expired".
  res.redirect(303, result && result.purpose === "connect" ? "/app?google=connect#/settings" : "/app?google=login#/login");
}));

// What the callback left for this browser, for `purpose`; answers the request itself
// (and returns null) when there is nothing usable.
function takeGoogleResult(req, res, purpose) {
  const result = googleOAuth.takeResult(req, res);
  const error = !result || result.purpose !== purpose ? "expired" : result.error;
  if (!error) return result;
  res.status(400).json(GOOGLE_RESULT_ERRORS[error] || GOOGLE_RESULT_ERRORS.failed);
  return null;
}

router.post("/google/finish", googleOnly, googleRoute(async (req, res) => {
  const result = takeGoogleResult(req, res, "login");
  if (result) await googleSignIn(req, res, result.identity);
}));

// ---- Google in Settings: connect and disconnect ----

const RECENT_SIGN_IN_MS = 15 * 60 * 1000;
const RECENT_SIGN_IN_REQUIRED = {
  code: "RECENT_SIGN_IN_REQUIRED",
  error: "For your security, sign out and sign in again, then try this within 15 minutes.",
};
const signedInRecently = (req) => Date.now() - Number(req.sessionIssuedAt || 0) <= RECENT_SIGN_IN_MS;
const hasPassword = (user) => user.auth_provider === "local" && !!user.password_hash;

// Changing how an account signs in is confirmed with its current password. An account
// without one (Microsoft, SCIM) must have signed in within the last 15 minutes. Answers
// the request itself and returns null when refused, else the user's row.
async function confirmSignInChange(req, res) {
  const user = open(await db
    .prepare(`SELECT id, ${pick("users", "", ["email"])}, role, auth_provider, password_hash, google_id FROM users WHERE id = ?`)
    .get(req.user.id));
  if (!user) {
    res.status(404).json({ error: "User not found" });
    return null;
  }
  if (!hasPassword(user)) {
    if (signedInRecently(req)) return user;
    res.status(403).json(RECENT_SIGN_IN_REQUIRED);
    return null;
  }
  const ip = getClientIp(req);
  const key = loginLimiter.accountKey(user);
  if (loginLimiter.isLocked(key, ip)) {
    res.status(429).json(LOGIN_LOCKED);
    return null;
  }
  const { current_password } = req.body || {};
  if (!current_password || !passwordMatches(current_password, user.password_hash)) {
    if (current_password) loginLimiter.recordFailure(key, ip);
    // 403, not 401: the web app treats any 401 as an ended session and signs out.
    res.status(403).json({ error: "Current password is incorrect", code: "CURRENT_PASSWORD_INCORRECT" });
    return null;
  }
  return user;
}

router.post("/google/connect", googleOnly, requireAuth, googleRoute(async (req, res) => {
  const user = await confirmSignInChange(req, res);
  if (!user) return;
  if (await isSsoOnlyUser(db, user)) return res.status(403).json(SSO_REQUIRED);
  if (user.google_id) return res.status(409).json(GOOGLE_ALREADY_CONNECTED);
  res.json({ url: googleOAuth.begin(res, "connect", user.id) });
}));

router.post("/google/connect/finish", googleOnly, requireAuth, googleRoute(async (req, res) => {
  const result = takeGoogleResult(req, res, "connect");
  if (!result) return;
  // Started by another BeamOS user in this browser.
  if (result.userId !== req.user.id) return res.status(400).json(GOOGLE_RESULT_ERRORS.expired);
  const { identity } = result;
  if (identity.email_verified !== true) return res.status(403).json(GOOGLE_EMAIL_UNVERIFIED);
  if (await isSsoOnlyUser(db, req.user)) return res.status(403).json(SSO_REQUIRED);
  let changed;
  try {
    // Phase 1C: a new sign-in method is credential issuance - it and its audit row commit
    // together (no row, no link: 503).
    changed = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      const r = await tx.prepare(
        "UPDATE users SET google_id = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ? AND google_id IS NULL",
      ).run(identity.sub, req.user.id);
      if (Number(r.changes) !== 1) return false;
      await auditInTx(tx, {
        userId: req.user.id,
        action: "account_linked_google",
        details: `${nameFor(req.user.email, req.user.id)}, Google account: ${identity.email}`,
        target: req.user.id,
        ipAddress: getClientIp(req),
      });
      return true;
    })());
  } catch (err) {
    if (isDuplicateKeyError(err)) return res.status(409).json(GOOGLE_IN_USE);
    throw err;
  }
  if (!changed) return res.status(409).json(GOOGLE_ALREADY_CONNECTED);
  res.json({ google_connected: true });
}));

// Not behind googleOnly: a connected account can be removed after Google is switched off.
router.post("/google/disconnect", requireAuth, googleRoute(async (req, res) => {
  const user = await confirmSignInChange(req, res);
  if (!user) return;
  const outcome = await disconnectGoogle(db, user.id, {
    audit: () => ({
      userId: user.id,
      action: "account_unlinked_google",
      details: nameFor(user.email, user.id),
      target: user.id,
      ipAddress: getClientIp(req),
    }),
  });
  if (outcome && outcome.refused) return res.status(400).json(GOOGLE_ONLY_SIGN_IN);
  res.json({ google_connected: false });
}));

// ==================== Microsoft OAuth ====================

// Ref 5: two identity paths, selected by config.ssoTenantId (SSO_TENANT_ID - one
// global tenant per deployment, configured INDEPENDENTLY of Ref 9's ENTRA_TENANT_ID
// so enabling machine-to-machine API auth can never change human login; see config.js):
//   - UNSET: the original flow, byte-for-byte - the client's Graph access token is
//     used to fetch /me. No tenant restriction, no MFA check (a "common"-authority
//     login accepts any Microsoft account, exactly as before Ref 5).
//   - SET: the client must send the OIDC id_token MSAL's loginPopup already returns.
//     It is verified locally (signature against the tenant JWKS, exact issuer, tid,
//     aud === microsoftClientId, RS256 - middleware/entraToken.js
//     verifyEntraIdToken) and identity comes from its verified claims - no Graph
//     round-trip. An access_token alone is refused: it can't be validated here
//     (Graph access tokens are audience-bound to Graph, not to us), which is the
//     whole gap this Ref closes.
// Everything after identity resolution (find/create user, provider-link rules,
// org bootstrap, session JWT, signup emails) is shared and unchanged.
router.post("/microsoft", async (req, res) => {
  const { access_token, id_token } = req.body;
  const tenantRestricted = !!config.ssoTenantId;
  if (tenantRestricted) {
    if (!id_token)
      return res.status(400).json({
        error:
          "This server only accepts Microsoft sign-in from its configured organization tenant and requires an OpenID Connect id_token (an access_token alone is not accepted). Reload the page and sign in again.",
      });
  } else if (!access_token)
    return res.status(400).json({ error: "Microsoft access token required" });

  try {
    let email, name, microsoftId;
    // Ref 7: the verified id_token claims - always set on the tenant-restricted
    // path (verifyEntraIdToken either succeeded or the route already returned 401).
    let verifiedClaims = null;
    if (tenantRestricted) {
      let identity;
      try {
        identity = await verifyEntraIdToken(id_token);
      } catch (err) {
        // Ref 17: a rejected SSO attempt (wrong tenant, forged, MFA missing) is an
        // authentication failure worth auditing. No verified email exists yet.
        logFailedLogin("(microsoft sso)", getClientIp(req), `id_token rejected: ${err.message}`);
        return res.status(401).json({
          error:
            err.code === "ENTRA_MFA_REQUIRED"
              ? err.message
              : "Microsoft sign-in rejected: " + err.message,
        });
      }
      // Prefer whichever verified address an existing account already uses (the
      // pre-Ref-5 flow keyed accounts on Graph's mail || userPrincipalName, which
      // correspond to the `email` / `preferred_username` claims respectively).
      email = identity.emails[0];
      for (const candidate of identity.emails) {
        const by = where("users.email", candidate);
        if (await db.prepare(`SELECT id FROM users WHERE ${by.sql}`).get(by.param)) {
          email = candidate;
          break;
        }
      }
      name = identity.name;
      microsoftId = identity.oid; // == Graph user `id`, what provider_id always held
      verifiedClaims = identity.payload;
    } else {
      // Use the access token to get user profile from Microsoft Graph
      const profile = await getMicrosoftProfile(access_token);
      if (!profile || (!profile.mail && !profile.userPrincipalName)) {
        return res.status(401).json({ error: "Could not get Microsoft profile" });
      }

      email = (profile.mail || profile.userPrincipalName).trim().toLowerCase();
      name = profile.displayName || "";
      microsoftId = profile.id;
    }

    // Find or create user
    let user = needReadable(await userByEmail(email), "email");
    const isNewUser = !user;
    // Ref 5/8: a verified IdP identity still can't sign in to a deactivated account -
    // checked before the provider-link UPDATE below so a refused login mutates nothing.
    if (user && user.deactivated_at) {
      logFailedLogin(user.email, getClientIp(req), "Account deactivated");
      return res.status(403).json({ error: ACCOUNT_DEACTIVATED_MESSAGE });
    }
    // An SSO-only organization accepts only Microsoft sign-ins verified against
    // SSO_TENANT_ID. Without it this sign-in is unverified: refuse it here - no
    // session, no account link - rather than issue a session the session rule would
    // refuse on its first request.
    if (!tenantRestricted && user && await isSsoOnlyUser(db, user)) {
      await logFailedLogin(user.email, getClientIp(req), "SSO required, Microsoft sign-in unverified");
      return res.status(403).json(SSO_UNVERIFIED);
    }

    if (!user) {
      if (!await canRegister()) {
        return res.status(403).json({
          error: "Public registration is disabled. Contact your administrator.",
        });
      }
      // const plan = isFirst && config.selfHosted ? "enterprise" : "pro";
      const plan = "enterprise";
      // const trialStarted =
      //   isFirst && config.selfHosted ? null : Math.floor(Date.now() / 1000);
      const trialStarted = null; // BeamOS: no trial countdown, enterprise is permanent

      // Phase 1C: user + personal org (when auto-created) + audit row in one transaction;
      // the first account on an install becomes platform_admin (see createAccountTx).
      const pii = piiFields.write("users", { email, name });
      const created = await createAccountTx({
        insertUser: (tx, id, role) => tx.prepare(
          `
          INSERT INTO users (id, ${pii.columns}, auth_provider, provider_id, role, plan_id, trial_started, trial_plan)
          VALUES (?, ${pii.marks}, 'microsoft', ?, ?, ?, ?, ?)
        `,
        ).run(
          id,
          ...pii.values,
          microsoftId,
          role,
          plan,
          trialStarted,
          trialStarted ? "pro" : null,
        ),
        // On the tenant-restricted path the Entra role sync below runs first and may give
        // the user mapped workspaces - then no personal org is minted - so the org is
        // left to ensureDefaultOrgForUser after the sync, as before.
        allowOrg: () => !tenantRestricted && config.autoCreateOrgOnSignup,
        auditFields: ({ user: u, role }) => ({
          userId: u.id,
          action: "user_created_sso",
          details: `email: ${u.email}, provider: microsoft, role: ${role}`,
          ipAddress: getClientIp(req),
        }),
      });
      if (created.refused) return res.status(403).json(REGISTRATION_DISABLED);
      user = created.user;
    } else if (user.auth_provider !== "microsoft") {
      // Phase 1C: linking Microsoft as a sign-in method is credential issuance - the link
      // and its audit row commit together (no row, no link: 503). Used by both link paths.
      const linkMicrosoft = (u) => db.retryOnDeadlock(() => db.transaction(async (tx) => {
        await tx.prepare(
          "UPDATE users SET auth_provider = ?, provider_id = ? WHERE id = ?",
        ).run("microsoft", microsoftId, u.id);
        await auditInTx(tx, {
          userId: u.id,
          action: "account_linked_microsoft",
          details: u.email,
          ipAddress: getClientIp(req),
        });
      })());
      // Existing account with different provider — do NOT silently overwrite auth_provider.
      if (user.password_hash) {
        // Ref 5: exception - a member of an SSO-only org can no longer use the
        // password, so the 409 would strand them. When the identity came from a
        // VERIFIED id_token of the configured tenant (tenantRestricted), link the
        // account to Microsoft instead. Every other case keeps the 409.
        if (tenantRestricted && await isSsoOnlyUser(db, user)) {
          await linkMicrosoft(user);
          user = await userById(user.id);
        } else {
          return res.status(409).json({
            error:
              "An account with this email already exists. Please log in with your password.",
          });
        }
      } else {
        await linkMicrosoft(user);
        user = await userById(user.id);
      }
    }

    // Ref 7: apply the verified `roles` claim to the user's 'entra' memberships -
    // only when the id_token was verified against SSO_TENANT_ID. Every success path
    // (existing, new, linked user) reaches here after the deactivated / link checks
    // and before the session is issued. Fail closed: a sync error (already rolled
    // back) refuses the sign-in rather than issuing a session with stale roles.
    if (tenantRestricted) {
      try {
        await entraRoleSync.syncEntraRoles(db, user.id, verifiedClaims?.roles, { ip: getClientIp(req) });
      } catch (err) {
        console.error(`[entra-role-sync] sync failed for user ${user.id}: ${piiFields.logReason(err)}`);
        return res.status(503).json(ROLE_SYNC_FAILED);
      }
    }

    const workspaceId = await ensureDefaultOrgForUser(user, {
      allowCreate: config.autoCreateOrgOnSignup,
      ip: getClientIp(req),
    });
    // A verified sign-in is "microsoft"; without SSO_TENANT_ID it is
    // "microsoft_unverified", which an SSO-only organization doesn't accept
    // (lib/session-policy.js). SSO_SESSION_HOURS gives a verified session its fixed end.
    const token = generateToken(user, workspaceId, {
      authMethod: tenantRestricted ? "microsoft" : "microsoft_unverified",
      exp: tenantRestricted && config.ssoSessionHours
        ? Math.floor(Date.now() / 1000) + Math.round(config.ssoSessionHours * 3600)
        : null,
    });
    res.json({ token, user: withoutSecrets(user), current_workspace_id: workspaceId });

    // Welcome + admin-notify only when this Microsoft login created a new account.
    if (isNewUser) sendSignupEmails(user, req);
  } catch (err) {
    // Phase 1C: an account / link whose audit row couldn't be written was not created.
    if (err instanceof AuditUnavailableError) return auditUnavailable(res, err);
    if (err.expose) return res.status(err.status).json({ error: err.message, code: err.code });
    const dup = isDuplicateKeyError(err) && duplicateUserError(err);
    if (dup) return res.status(409).json(dup);
    console.error("Microsoft auth error:", piiFields.loggable(err));
    res.status(401).json({ error: "Microsoft authentication failed" });
  }
});

function getMicrosoftProfile(accessToken) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "graph.microsoft.com",
      path: "/v1.0/me",
      headers: { Authorization: `Bearer ${accessToken}` },
    };
    https
      .get(options, (resp) => {
        let data = "";
        resp.on("data", (chunk) => (data += chunk));
        resp.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
}

// ==================== User Management ====================

// Get current user + tenancy context.
// Phase 2.1: response shape extended with current_workspace, current_organization,
// roles, and the list of accessible workspaces. Legacy fields (user object at
// the top level) are preserved so existing frontend code continues to work.
router.get("/me", requireAuth, resolveTenancy, asyncHandler(async (req, res) => {
  // Platform admins see every workspace in the system (via the LEFT JOIN they
  // still get their own workspace_role for direct memberships; NULL elsewhere,
  // matching accessContext's actingAs semantics). Regular users see every
  // workspace they can reach via either path: direct workspace_members row, OR
  // org_owner / org_admin on the parent organization. Mirrors the access
  // logic in accessibleWorkspaceIds() (lib/tenancy.js); kept as a separate
  // query rather than reusing it because /me needs full row shape, not just
  // IDs. Role is read from the signed JWT (not user-supplied), so non-admins
  // cannot reach the admin branch. No cap on the admin list yet - revisit at
  // 50+ workspaces when dropdown UX without search starts to degrade.
  //
  // Each accessible_workspaces entry also carries `can_admin: bool` so the
  // UI can render admin affordances (rename pencil etc.) only where the
  // caller has permission. The server still enforces permission on the
  // actual mutation routes regardless of this advisory flag.
  // device_count: correlated subquery on workspaces.id. Equality fails on NULL
  // so unclaimed pair-pool devices (workspace_id IS NULL) are correctly excluded.
  // Microseconds per row at current scale (~37 rows worst case for platform_admin);
  // not optimizing - revisit if the admin list grows past a few hundred workspaces.
  // #13: platform staff (admin OR operator) SEE every workspace (visibility).
  // can_admin below is computed separately from isPlatformRole (owner only), so
  // operators see all workspaces but get can_admin:false on each.
  const isPlatformStaffUser = isPlatformStaff(req.user.role);
  const isPlatformAdmin = isPlatformRole(req.user.role);
  // Refs 49/67: which workspaces are listed comes from lib/tenancy's
  // accessibleWorkspaceIds() - the same source as socket rooms, the regions rollup
  // and (through accessContext) switch-workspace - instead of a separate SQL copy
  // of the access rules. Platform staff still see every workspace.
  const ids = isPlatformStaffUser ? null : await accessibleWorkspaceIds(req.user.id, req.user.role);
  const accessible =
    ids && !ids.length
      ? []
      : await db
          .prepare(
            `
        SELECT w.id, w.name, w.organization_id, o.name AS organization_name, w.region_id,
               wm.role AS workspace_role, wm.custom_role_id, cr.name AS custom_role_name, om.role AS org_role,
               (SELECT COUNT(*) FROM devices WHERE workspace_id = w.id) AS device_count
        FROM workspaces w
        JOIN organizations o ON o.id = w.organization_id
        LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = ?
        LEFT JOIN custom_roles cr ON cr.id = wm.custom_role_id AND cr.organization_id = w.organization_id
        LEFT JOIN organization_members om ON om.organization_id = w.organization_id AND om.user_id = ?
        ${ids ? `WHERE w.id IN (${ids.map(() => "?").join(",")})` : ""}
        ORDER BY o.name, w.name
      `,
          )
          .all(req.user.id, req.user.id, ...(ids || []));

  // Compute can_admin per workspace. Mirrors canAdminWorkspace() in lib/permissions.js
  // but uses already-joined org_role to avoid another N+1 query per workspace.
  // Refs 49/67: `access` says how the workspace is reached - 'direct' (a
  // workspace_members row; always wins), 'regional' (a regional_viewer scope),
  // 'org' (org_owner / org_admin / field_technician, org-wide) or 'platform'.
  //
  // Ref 7: needs_admin - the Entra role sync removed or demoted this workspace's last
  // workspace_admin (workspaces.admin_lost_at, lib/workspace-admin-flag.js) and nobody
  // has been appointed since. A workspace that never had an admin is not flagged. Told
  // only to the org owners and admins of its organization, who can appoint one.
  const orgManaged = accessible
    .filter((w) => w.org_role === "org_owner" || w.org_role === "org_admin")
    .map((w) => w.id);
  const adminless = new Set(
    orgManaged.length
      ? (await db
          .prepare(
            `SELECT w.id FROM workspaces w
             WHERE w.id IN (${orgManaged.map(() => "?").join(",")})
               AND w.admin_lost_at IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = w.id AND m.role = 'workspace_admin')`,
          )
          .all(...orgManaged)).map((r) => r.id)
      : [],
  );
  for (const w of accessible) {
    if (adminless.has(w.id)) w.needs_admin = true;
    w.can_admin =
      isPlatformAdmin ||
      w.org_role === "org_owner" ||
      w.org_role === "org_admin" ||
      w.workspace_role === "workspace_admin";
    w.access = w.workspace_role
      ? "direct"
      : w.org_role === "regional_viewer"
        ? "regional"
        : ["org_owner", "org_admin", "field_technician"].includes(w.org_role)
          ? "org"
          : "platform";
    // Ref 7: what a custom role allows there (a built-in role is described by can_admin and
    // workspace_role). Advisory, like can_admin: the server re-checks every action.
    if (w.custom_role_id) {
      const { permissions } = await resolveRow(db, { custom_role_id: w.custom_role_id }, w.organization_id);
      w.permissions = [...permissions];
    } else {
      delete w.custom_role_id;
      delete w.custom_role_name;
    }
    delete w.org_role; // internal-only; don't leak to client
  }

  const currentOrg = req.organizationId
    ? await db
        .prepare("SELECT id, name FROM organizations WHERE id = ?")
        .get(req.organizationId)
    : null;

  // SSO-only organizations whose members can't sign in because the server can't verify
  // Microsoft sign-ins (SSO_TENANT_ID unset): told to platform admins (every such
  // organization) and to that organization's owners and admins.
  const ssoUnverifiedOrgs = config.ssoTenantId
    ? []
    : isPlatformAdmin
      ? await db.prepare("SELECT id, name FROM organizations WHERE sso_only = 1 ORDER BY name").all()
      : await db
          .prepare(
            `SELECT o.id, o.name FROM organizations o
             JOIN organization_members om ON om.organization_id = o.id
             WHERE o.sso_only = 1 AND om.user_id = ? AND om.role IN ('org_owner', 'org_admin')
             ORDER BY o.name`,
          )
          .all(req.user.id);

  // The caller's own mobile number and whether Google is connected (requireAuth's row
  // doesn't carry them), and which
  // field-tech app screens apply to them (lib/field-technician.js fieldAppMode).
  const own = open(await db.prepare(`SELECT ${pick("users", "", ["phone"])}, phone_verified_at, phone_verified_by, google_id FROM users WHERE id = ?`).get(req.user.id));

  res.json({
    ...req.user,
    phone: own ? own.phone || null : null,
    phone_verified: otp.isVerified(own), // can sign in with a mobile code
    google_connected: !!(own && own.google_id), // Settings: Google sign-in
    field_app_mode: await fieldAppMode(db, req.user),
    hide_billing: config.hideBilling, // #116: client hides the Subscription nav + guards #/billing
    current_workspace_id: req.workspaceId,
    current_workspace: req.workspace
      ? {
          id: req.workspace.id,
          name: req.workspace.name,
          organization_id: req.workspace.organization_id,
        }
      : null,
    current_organization: currentOrg,
    current_workspace_role: req.workspaceRole,
    current_org_role: req.orgRole,
    current_custom_role: req.customRole,
    permissions: [...req.permissions], // Ref 7: in the current workspace; drives what the UI shows
    is_platform_admin: req.isPlatformAdmin,
    acting_as: req.actingAs,
    accessible_workspaces: accessible,
    sso_unverified_organizations: ssoUnverifiedOrgs,
  });
}));

// Switch the active workspace. Validates the user has access (direct
// workspace_member, org-level admin in the parent org, or platform_admin),
// then mints a fresh JWT with the new current_workspace_id.
router.post("/switch-workspace", requireAuth, asyncHandler(async (req, res) => {
  const { workspace_id } = req.body || {};
  if (!workspace_id)
    return res.status(400).json({ error: "workspace_id required" });

  const ws = await db
    .prepare("SELECT * FROM workspaces WHERE id = ?")
    .get(workspace_id);
  if (!ws) return res.status(404).json({ error: "Workspace not found" });

  // Refs 49/67: the access decision is lib/tenancy.accessContext - the same rule
  // resolveTenancy applies on every request - rather than a separate copy here.
  // It admits platform staff (#13), direct members, org_owner / org_admin, an
  // org-wide field_technician (Ref 43; viewer-equivalent) and a regional_viewer
  // whose scopes cover this workspace (viewer-equivalent).
  const canAct = !!(await accessContext(req.user.id, req.user.role, ws));

  if (!canAct)
    return res.status(403).json({ error: "Access denied to that workspace" });

  // Same session: same sign-in method, same id, same fixed end, same start. Switching
  // never extends a session; a token from before these claims keeps its own exp. The
  // start (iat_ms) is carried over, so a switched token is still ended by a two-factor
  // reset that ends the session it came from.
  const token = generateToken(req.user, ws.id, {
    authMethod: req.authMethod,
    sid: req.sessionId,
    exp: req.sessionExp,
    issuedAtMs: req.sessionIssuedAt,
  });
  res.json({ token, current_workspace_id: ws.id });
}));

// Update current user
router.put("/me", requireAuth, asyncHandler(async (req, res) => {
  const { name, password, current_password, email_alerts, phone } = req.body;
  let replacementToken = null; // set when the password changes (see below)
  // Mobile number: validated (and, for a password account, the current password
  // checked) before anything is written, so a refused change saves nothing else.
  // Stored canonical (lib/field-phone.js), the form the mobile code
  // sign-in looks up. A new number has to be verified again. users.phone is UNIQUE -> 409 on collision.
  let phoneChange = null; // { next } when the number changes
  if (phone !== undefined) {
    const parsed = parsePhone(phone, req.body.phone_country_code);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const next = parsed.phone; // null: remove
    const cur = open(await db
      .prepare(`SELECT ${pick("users", "", ["phone"])}, auth_provider, password_hash FROM users WHERE id = ?`)
      .get(req.user.id));
    if (!cur) return res.status(404).json({ error: "User not found" });
    if ((cur.phone || null) !== next) {
      if (cur.auth_provider === "local") {
        // A password account's mobile number is a sign-in identifier: once set it
        // can be changed but not removed, and every change needs the current password.
        if (!next && cur.phone) {
          return res.status(400).json({
            error: "Your mobile number can be changed but not removed.",
            code: "PHONE_REMOVAL_NOT_ALLOWED",
          });
        }
        if (cur.password_hash && (!current_password || !passwordMatches(current_password, cur.password_hash))) {
          // 403, not 401: the web app treats any 401 as an ended session and signs out.
          return res.status(403).json({ error: "Current password is incorrect", code: "CURRENT_PASSWORD_REQUIRED" });
        }
      }
      phoneChange = { next };
    }
  }
  if (name) {
    const pii = piiFields.write("users", { name });
    await db.prepare(
      `UPDATE users SET ${pii.set}, updated_at = UNIX_TIMESTAMP() WHERE id = ?`,
    ).run(...pii.values, req.user.id);
  }
  if (email_alerts !== undefined) {
    await db.prepare(
      "UPDATE users SET email_alerts = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?",
    ).run(email_alerts ? 1 : 0, req.user.id);
  }
  if (phoneChange) {
    const { next } = phoneChange;
    const pii = piiFields.write("users", { phone: next });
    // The audited "before" is read under a row lock in the same transaction as the
    // UPDATE, so concurrent changes are recorded in the order they actually applied.
    let before;
    try {
      before = await db.transaction(async (tx) => {
        const cur = open(await tx.prepare(`SELECT ${pick("users", "", ["phone"])} FROM users WHERE id = ? FOR UPDATE`).get(req.user.id));
        await tx.prepare(
          `UPDATE users SET ${pii.set}, phone_verified_at = NULL, phone_verified_by = NULL, updated_at = UNIX_TIMESTAMP() WHERE id = ?`,
        ).run(...pii.values, req.user.id);
        return cur ? cur.phone : null;
      })();
    } catch (e) {
      if (isDuplicateKeyError(e)) {
        return res.status(409).json({ error: PHONE_IN_USE, code: "PHONE_IN_USE" });
      }
      throw e;
    }
    if ((before || null) !== next) {
      // Audit (awaited): the number is a sign-in identifier - masked both ways.
      await auditOrWarn({
        userId: req.user.id,
        action: "phone_changed",
        details: `phone: ${maskPhone(before)} -> ${maskPhone(next)}`,
        target: req.user.id,
        ipAddress: getClientIp(req),
      });
    }
  }
  if (password) {
    if (password.length < 8)
      return res
        .status(400)
        .json({ error: "Password must be at least 8 characters" });
    const row = await db
      .prepare("SELECT password_hash, auth_provider, must_change_password FROM users WHERE id = ?")
      .get(req.user.id);
    if (!row) return res.status(404).json({ error: "User not found" });
    if (row.auth_provider !== "local") {
      return res.status(400).json({
        error: `Your account signs in via ${row.auth_provider}. Manage your password there.`,
      });
    }
    if (row.password_hash) {
      if (
        !current_password ||
        !bcrypt.compareSync(current_password, row.password_hash)
      ) {
        // 403, not 401: the signed-in session is still valid, and the web app signs
        // out on any 401. The user stays signed in and sees this message.
        return res.status(403).json({ error: "Current password is incorrect", code: "CURRENT_PASSWORD_INCORRECT" });
      }
    }
    const hash = bcrypt.hashSync(password, 10);
    // One transaction: the new password, the end of every session the user holds,
    // and the audit row (never the password or its hash). No audit row, no change.
    // #10: a successful password change clears must_change_password, releasing
    // the first-login change-password gate.
    const endedAt = Date.now();
    try {
      await db.retryOnDeadlock(() => db.transaction(async (tx) => {
        await tx.prepare(
          "UPDATE users SET password_hash = ?, must_change_password = 0, sessions_valid_after = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?",
        ).run(hash, endedAt, req.user.id);
        await auditInTx(tx, {
          userId: req.user.id,
          action: "password_changed",
          details: `self, must_change_password cleared: ${!!row.must_change_password}, other sessions ended`,
          ipAddress: getClientIp(req),
        });
      })());
    } catch (err) {
      if (err instanceof AuditUnavailableError) return auditUnavailable(res, err);
      throw err;
    }
    // The current session continues with a replacement token: same session id,
    // sign-in method, workspace and fixed end, issued just after the cut-off so only
    // the user's other sessions are ended. A recovery token is never refused by the
    // cut-off, so it gets none.
    if (req.sessionId) {
      replacementToken = generateToken(req.user, req.jwtWorkspaceId, {
        authMethod: req.authMethod,
        sid: req.sessionId,
        exp: req.sessionExp,
        issuedAtMs: endedAt + 1,
      });
    }
    // Close the user's other open dashboard sockets; this session's sockets carry on
    // under the replacement token's claims.
    await closeRefusedSockets(req.app.get("io"), db, [req.user.id], {
      renew: replacementToken ? { sid: req.sessionId, claims: verifyToken(replacementToken) } : null,
    });
  }
  const user = open(await db
    .prepare(
      `SELECT id, ${pick("users", "", ["email", "name", "avatar_url", "phone"])}, role, auth_provider, plan_id, email_alerts, must_change_password FROM users WHERE id = ?`,
    )
    .get(req.user.id));
  res.json(replacementToken ? { ...user, token: replacementToken } : user);
}));

// List users - platform admins see all, admins see team members only
router.get("/users", requireAuth, requireAdmin, auditRead, asyncHandler(async (req, res) => {
  if (PLATFORM_ROLES.includes(req.user.role)) {
    // One aggregate query (no N+1): each user carries workspace_count, and for
    // an exactly-one membership the single workspace id/name + org name (used by
    // the admin Users page Workspace column). MAX() over a single grouped row
    // yields that row's values; the CASE blanks them when count != 1 so we never
    // surface a single workspace name for a multi-membership user.
    const users = open(await db
      .prepare(
        `
      SELECT u.id, ${pick("users", "u", ["email", "name", "avatar_url", "phone"])}, u.role, u.auth_provider, u.plan_id, u.created_at, u.last_login,
             u.phone_verified_at, u.phone_verified_by, u.totp_enabled, (u.google_id IS NOT NULL) AS google_connected,
             COUNT(wm.workspace_id) AS workspace_count,
             CASE WHEN COUNT(wm.workspace_id) = 1 THEN MAX(w.id)   END AS workspace_id,
             CASE WHEN COUNT(wm.workspace_id) = 1 THEN MAX(w.name) END AS workspace_name,
             CASE WHEN COUNT(wm.workspace_id) = 1 THEN MAX(o.name) END AS organization_name
      FROM users u
      LEFT JOIN workspace_members wm ON wm.user_id = u.id
      LEFT JOIN workspaces w ON w.id = wm.workspace_id
      LEFT JOIN organizations o ON o.id = w.organization_id
      GROUP BY u.id
      ORDER BY u.created_at ASC
    `,
      )
      .all());
    // Mobile numbers only for platform admins (who can manage every member);
    // PLATFORM_ROLES has no platform_operator, but keep the rule explicit here.
    // Same for whether two-factor is on or Google is connected: they drive the platform
    // admin's reset and disconnect buttons.
    for (const u of users) {
      u.phone_verified = otp.isVerified(u);
      delete u.phone_verified_at;
      delete u.phone_verified_by;
      if (isPlatformRole(req.user.role)) continue;
      for (const k of ["phone", "phone_verified", "totp_enabled", "google_connected"]) delete u[k];
    }
    res.json(users);
  } else {
    // Admin sees themselves + users in their teams
    const users = open(await db
      .prepare(
        `
      SELECT DISTINCT u.id, ${pick("users", "u", ["email", "name", "avatar_url"])}, u.role, u.auth_provider, u.plan_id, u.created_at
      FROM users u
      LEFT JOIN team_members tm ON u.id = tm.user_id
      WHERE u.id = ? OR tm.team_id IN (SELECT team_id FROM team_members WHERE user_id = ?)
      ORDER BY u.created_at ASC
    `,
      )
      .all(req.user.id, req.user.id));
    res.json(users);
  }
}));

// Delete user (superadmin only)
router.delete("/users/:id", requireAuth, requireSuperAdmin, asyncHandler(async (req, res) => {
  if (req.params.id === req.user.id)
    return res.status(400).json({ error: "Cannot delete yourself" });
  const target = open(await db
    .prepare(`SELECT id, ${pick("users", "", ["email"])} FROM users WHERE id = ?`)
    .get(req.params.id));
  if (!target) return res.status(404).json({ error: "User not found" });
  // #18: a bare DELETE FROM users fails the FK constraints (23 uncascaded refs).
  // deleteUserCascade resolves every reference in one transaction: hard-deletes
  // orgs the user solely owns, preserves (unlinks/reassigns) resources in orgs
  // they don't own, and refuses if they own a shared org.
  // protectLastPlatformAdmin: refused (409) when the target is the last active
  // platform admin, decided under the platform-admin lock (lib/platform-admin-guard.js).
  try {
    await deleteUserCascade(db, { targetId: target.id, actingAdminId: req.user.id, protectLastPlatformAdmin: true });
  } catch (e) {
    if (e instanceof OrgHasOtherMembersError || e instanceof LastPlatformAdminError)
      return res.status(409).json({ error: e.message });
    throw e;
  }
  // Audit (awaited; a revocation - the deletion stands even if the row fails, and
  // auditOrWarn prints the NOT AUDITED marker).
  await auditOrWarn({
    userId: req.user.id,
    action: "delete_user",
    details: `target: ${nameFor(target.email, target.id)}`,
    target: target.id,
    ipAddress: getClientIp(req),
  });
  res.json({ success: true });
}));

// Update user platform role (platform admin only).
// #14: this manages users.role (the PLATFORM-level role) only. Workspace roles
// are managed in workspace-members.js / routes/workspaces.js; org roles
// (org_owner/org_admin) are managed in routes/organizations.js (added after
// the RBAC audit found org-level membership had no route or UI at all - the
// "members views" this comment used to point to never actually covered org
// roles). Whitelist is the current model: 'user' and 'platform_admin' (the
// legacy 'admin'/'superadmin' strings are gone after normalization and are no
// longer accepted here).
const ASSIGNABLE_PLATFORM_ROLES = [
  "user",
  "platform_operator",
  "platform_admin",
];
router.put("/users/:id/role", requireAuth, requireSuperAdmin, asyncHandler(async (req, res) => {
  const { role } = req.body;
  if (!ASSIGNABLE_PLATFORM_ROLES.includes(role))
    return res.status(400).json({ error: "Invalid role" });
  // Self-demotion guard: a platform admin can't strip their own platform role
  // (would lock themselves out of platform admin actions).
  if (req.params.id === req.user.id && !isPlatformRole(role))
    return res.status(400).json({ error: "Cannot demote yourself" });
  // One transaction, starting with the platform-admin lock (lib/platform-admin-guard.js):
  // a demotion of the last active platform admin is refused (409), decided one change
  // at a time. The audited "before" is read under the target's row lock, so concurrent
  // changes are recorded in the order they actually applied.
  // Phase 1C: the direction is decided from the locked "before" role. A change that is not
  // strictly lower (user < platform_operator < platform_admin) is a grant - its audit row
  // is this transaction's last statement (lock order: app_locks, the users row, the chain
  // row; no row, no change: 503). A demotion keeps the awaited row after commit.
  const roleAudit = (cur) => ({
    userId: req.user.id,
    action: "platform_role_changed",
    details: `target: ${nameFor(cur.email, req.params.id)}, role: ${cur.role} -> ${role}`,
    ipAddress: getClientIp(req),
  });
  let outcome;
  try {
    outcome = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      await lockPlatformAdmins(tx); // MUST be this transaction's first statement
      const cur = open(await tx.prepare(`SELECT ${pick("users", "", ["email"])}, role, deactivated_at FROM users WHERE id = ? FOR UPDATE`).get(req.params.id));
      if (cur && !isPlatformRole(role)) await assertNotLastActivePlatformAdmin(tx, cur);
      await tx.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, req.params.id);
      const grant = !!cur && cur.role !== role && !isPlatformDemotion(cur.role, role);
      if (grant) await auditInTx(tx, roleAudit(cur));
      return { before: cur || null, grant };
    })());
  } catch (e) {
    if (e instanceof LastPlatformAdminError) return res.status(409).json({ error: e.message });
    throw e;
  }
  const { before } = outcome;
  if (before && before.role !== role && !outcome.grant) {
    // Ref 7: an open dashboard socket keeps the platform role from its handshake.
    disconnectUserSockets(req.app.get("io"), req.params.id);
    await auditOrWarn({ ...roleAudit(before), target: req.params.id });
  }
  res.json({ success: true });
}));

// Admin password reset for another user.
// Superadmins: can reset any local user. Admins: can reset members of teams
// they own (and never a superadmin). Self-reset routes through PUT /me with
// current_password — this endpoint is the override path.
router.put("/users/:id/password", requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 8) {
    return res
      .status(400)
      .json({ error: "Password must be at least 8 characters" });
  }
  if (req.params.id === req.user.id) {
    return res
      .status(400)
      .json({ error: "Use Settings > Change Password for your own account" });
  }
  const target = open(await db
    .prepare(`SELECT id, ${pick("users", "", ["email"])}, role, auth_provider FROM users WHERE id = ?`)
    .get(req.params.id));
  if (!target) return res.status(404).json({ error: "User not found" });
  if (target.auth_provider !== "local") {
    return res.status(400).json({
      error: `User signs in via ${target.auth_provider} — password reset does not apply`,
    });
  }

  if (!PLATFORM_ROLES.includes(req.user.role)) {
    // Admin path: must own a team that includes the target, and target must
    // be a regular user (cannot reset another admin's or a platform_admin's
    // password — that would be a lateral-takeover vector).
    if (target.role !== "user") {
      return res
        .status(403)
        .json({ error: "Admins can only reset passwords for regular users" });
    }
    const sharedOwnedTeam = await db
      .prepare(
        `
      SELECT 1 FROM team_members tm_admin
      JOIN team_members tm_target ON tm_admin.team_id = tm_target.team_id
      WHERE tm_admin.user_id = ? AND tm_admin.role = 'owner'
        AND tm_target.user_id = ?
      LIMIT 1
    `,
      )
      .get(req.user.id, req.params.id);
    if (!sharedOwnedTeam) {
      return res.status(403).json({
        error: "You can only reset passwords for members of teams you own",
      });
    }
  }

  // One transaction: the new password, the end of every session the user holds
  // (users.sessions_valid_after, lib/session-policy.js SESSION_ENDED) and the audit
  // row. No audit row, no reset (503). The audit never includes the password; just
  // who reset whose password.
  const hash = bcrypt.hashSync(password, 10);
  try {
    await db.retryOnDeadlock(() => db.transaction(async (tx) => {
      await tx.prepare(
        "UPDATE users SET password_hash = ?, sessions_valid_after = ?, updated_at = UNIX_TIMESTAMP() WHERE id = ?",
      ).run(hash, Date.now(), target.id);
      await auditInTx(tx, {
        userId: req.user.id,
        action: "password_reset_for_user",
        details: `target: ${nameFor(target.email, target.id)}, sessions ended`,
        ipAddress: getClientIp(req),
      });
    })());
  } catch (err) {
    if (err instanceof AuditUnavailableError) return auditUnavailable(res, err);
    throw err;
  }
  // Their open dashboard sockets close now, not at their next request.
  await closeRefusedSockets(req.app.get("io"), db, [target.id]);
  res.json({ success: true });
}));

// Get auth config (public - tells frontend which providers are available)
router.get("/config", asyncHandler(async (req, res) => {
  const userCount = (await db
    .prepare("SELECT COUNT(*) as count FROM users")
    .get()).count;
  res.json({
    googleEnabled: googleOAuth.isConfigured(),
    microsoftEnabled: !!config.microsoftClientId,
    microsoftClientId: config.microsoftClientId,
    // Ref 5: when the login is tenant-restricted, point the frontend's MSAL
    // authority at that tenant too, so users from other tenants are stopped at
    // Microsoft's own sign-in page rather than only by our server-side check.
    // Unset -> unchanged (MICROSOFT_TENANT_ID, default "common").
    microsoftTenantId: config.ssoTenantId || config.microsoftTenantId,
    localEnabled: true,
    // The country code the sign-up and profile forms preselect (FIELD_AUTH_DEFAULT_CC),
    // and whether signing in with a mobile number and a one-time code is available.
    phone_default_country_code: config.fieldAuthDefaultCC,
    otp_enabled: otp.available(),
    needsSetup: userCount === 0,
    registration_enabled: !config.disableRegistration || userCount === 0,
  });
}));

// Accept a workspace invite. Mounted here (under /api/auth) rather than in
// routes/workspaces.js because the invite id is the only thing the caller
// has - they don't necessarily know which workspace it targets yet, so
// /api/workspaces/:id/... wouldn't fit. requireAuth gates access; the
// invite's email is matched against the authenticated user's email
// case-insensitively, so a logged-in account can only accept invites
// addressed to its own email.
router.post("/accept-invite/:inviteId", requireAuth, asyncHandler(async (req, res) => {
  const invite = openRow("workspace_invites", await db
    .prepare("SELECT * FROM workspace_invites WHERE id = ?")
    .get(req.params.inviteId));
  if (!invite) return res.status(404).json({ error: "Invite not found" });

  const now = Math.floor(Date.now() / 1000);
  if (invite.expires_at <= now) {
    await db.prepare("DELETE FROM workspace_invites WHERE id = ?").run(invite.id);
    return res.status(410).json({ error: "Invite has expired" });
  }

  needReadable(invite, "email");
  needReadable(req.user, "email");
  if (
    String(invite.email).toLowerCase() !== String(req.user.email).toLowerCase()
  ) {
    return res
      .status(403)
      .json({ error: "This invite is for a different email address" });
  }

  const ws = await db
    .prepare("SELECT id, name, organization_id FROM workspaces WHERE id = ?")
    .get(invite.workspace_id);
  if (!ws) {
    // Workspace was deleted between invite creation and accept. Clean up.
    await db.prepare("DELETE FROM workspace_invites WHERE id = ?").run(invite.id);
    return res.status(410).json({ error: "Workspace no longer exists" });
  }

  const org = await db
    .prepare("SELECT name FROM organizations WHERE id = ?")
    .get(ws.organization_id);

  // One transaction: the invite is re-read under a row lock, so two concurrent accepts
  // of the same invite serialize - the second finds it consumed (404) instead of both
  // passing and the loser failing on the membership's unique key. Then the membership
  // (read locked too) is added unless it exists, and the invite is consumed.
  // Idempotent: if the user already has a workspace_members row, return
  // success without changing the role (don't silently demote/upgrade), and
  // still consume the invite. The invitee's intent ("I want access") is
  // already satisfied either way.
  // Phase 1C: a grant - its audit row is this transaction's last statement (no row: 503,
  // nothing changed, the invite is kept). The auth router is mounted BEFORE the generic
  // activityLogger (server.js), so nothing else records it. Never the invite id: it is
  // the accept link.
  // db.transaction()'s callback gets a transaction-scoped handle (tx) - statements
  // must be prepared from it, not the outer db, to actually participate in the transaction.
  const accepted = await db.retryOnDeadlock(() => db.transaction(async (tx) => {
    const live = await tx.prepare("SELECT id, role, custom_role_id FROM workspace_invites WHERE id = ? FOR UPDATE").get(invite.id);
    if (!live) return null;
    const existing = await tx
      .prepare("SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ? FOR UPDATE")
      .get(ws.id, req.user.id);
    if (!existing) {
      await tx.prepare(
        `
        INSERT INTO workspace_members (workspace_id, user_id, role, custom_role_id, invited_by)
        VALUES (?, ?, ?, ?, ?)
      `,
      ).run(ws.id, req.user.id, live.role, live.custom_role_id, invite.invited_by);
      await clearAdminLostIfAdmin(tx, ws.id, live.role);
    }
    await tx.prepare("DELETE FROM workspace_invites WHERE id = ?").run(invite.id);
    await auditInTx(tx, {
      userId: req.user.id,
      action: "workspace_invite_accepted",
      details: existing
        ? `workspace: ${ws.name} (${ws.id}), already_member, role kept: ${existing.role}`
        : `workspace: ${ws.name} (${ws.id}), role: ${(await resolveRow(tx, live, ws.organization_id)).label}`,
      ipAddress: getClientIp(req),
      workspaceId: ws.id,
      organizationId: ws.organization_id,
    });
    return { existing };
  })());
  if (!accepted) return res.status(404).json({ error: "Invite not found" });
  const { existing } = accepted;

  res.json({
    workspace_id: ws.id,
    workspace_name: ws.name,
    organization_name: org?.name || null,
    role: existing ? existing.role : invite.role,
    already_member: !!existing,
  });
}));

module.exports = router;
// The field technician app's routes (routes/field-auth.js) share these.
module.exports.otpLogin = { sendLoginCode, verifyLoginCode };

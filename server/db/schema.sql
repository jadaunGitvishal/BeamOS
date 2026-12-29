-- BeamOS MySQL schema (converted from the historical SQLite schema.sql +
-- every incremental migration previously carried in server/db/database.js
-- and scripts/migrate-multitenancy.js). This file is the full target shape
-- for a FRESH install — there is no separate migrations array to replay on
-- top of it, because there is no pre-existing MySQL install to upgrade.
--
-- Type conventions used throughout:
--   - id / FK columns holding UUID-ish strings:  VARCHAR(64)
--   - short enum-like strings (role, status,...): VARCHAR(50)
--   - names/paths/urls/hashes:                    VARCHAR(255) or VARCHAR(500)
--   - unbounded text (config JSON, notes, css):    TEXT
--   - known-large blobs (thumbnails, published
--     playlist snapshots):                        MEDIUMTEXT
--   - unix-seconds timestamps:                     BIGINT (avoids the INT/2038
--     rollover the original strftime('%s','now') INTEGER columns were exposed to)
--   - boolean-style 0/1 flags:                     TINYINT(1)
--
-- IMPORTANT: unlike SQLite, MySQL/InnoDB silently DROPS inline column-level
-- `REFERENCES` (SQL-92 style) — it parses but never creates an actual constraint,
-- so every FK below uses an explicit table-level `FOREIGN KEY (...) REFERENCES ...`
-- clause instead (verified against a live MySQL 8.0 instance: the inline form
-- produced zero rows in information_schema.KEY_COLUMN_USAGE and no cascade on
-- delete; the explicit form does both correctly).
--
-- FOREIGN_KEY_CHECKS is disabled for the duration of this script because
-- several tables forward-reference tables defined later in the file (e.g.
-- devices.playlist_id -> playlists, which is defined after devices) — the
-- same reason a mysqldump full-schema file always brackets itself this way.
-- Verified: explicit FOREIGN KEY clauses tolerate forward references under
-- FOREIGN_KEY_CHECKS=0 and still enforce/cascade correctly once re-enabled.
--
-- db/database.js's initDb() re-runs this whole file on every boot (matching the
-- old SQLite behavior of re-executing schema.sql on every start). CREATE TABLE
-- IF NOT EXISTS and INSERT IGNORE are natively idempotent; the standalone
-- CREATE INDEX statements below are NOT (MySQL has no `CREATE INDEX IF NOT
-- EXISTS` - confirmed against a live 8.0.36 instance, it's a parse error) so
-- initDb() splits this file into individual statements and swallows
-- ER_DUP_KEYNAME ("Duplicate key name") on the second-and-later boot, the same
-- discipline the old inline migrations array used for SQLite's "duplicate
-- column name".
SET FOREIGN_KEY_CHECKS = 0;

CREATE TABLE IF NOT EXISTS plans (
    id                VARCHAR(64) PRIMARY KEY,
    name              VARCHAR(50) NOT NULL,
    display_name      VARCHAR(255) NOT NULL,
    max_devices       INT NOT NULL DEFAULT 2,
    max_storage_mb    INT NOT NULL DEFAULT 500,
    remote_control    TINYINT(1) NOT NULL DEFAULT 0,
    remote_url        TINYINT(1) NOT NULL DEFAULT 0,
    priority_support  TINYINT(1) NOT NULL DEFAULT 0,
    price_monthly     DOUBLE NOT NULL DEFAULT 0,
    price_yearly      DOUBLE NOT NULL DEFAULT 0,
    stripe_monthly_id VARCHAR(255),
    stripe_yearly_id  VARCHAR(255),
    stripe_price_monthly TEXT,
    stripe_price_yearly  TEXT,
    sort_order        INT NOT NULL DEFAULT 0,
    active            TINYINT(1) NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO plans (id, name, display_name, max_devices, max_storage_mb, remote_control, remote_url, priority_support, price_monthly, price_yearly, sort_order)
VALUES
  ('free',       'free',       'Free',       -1,   -1,    1, 1, 1, 0,     0,     0),
  ('starter',    'starter',    'Starter',    -1,   -1,    1, 1, 1, 9.99,  99,    1),
  ('pro',        'pro',        'Pro',        -1,   -1,    1, 1, 1, 24.99, 249,   2),
  ('enterprise', 'enterprise', 'Enterprise', -1,   -1,    1, 1, 1, 49.99, 499,   3);

CREATE TABLE IF NOT EXISTS users (
    id              VARCHAR(64) PRIMARY KEY,
    -- Personal data is saved only encrypted (<name>_enc), with a lookup code where it is
    -- searched for (<name>_lookup): lib/pii-fields.js and docs/encryption.md, section 4d.
    email_enc       VARCHAR(1500) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    email_lookup    CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name_enc        VARCHAR(1500) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    password_hash   TEXT,
    auth_provider   VARCHAR(50) NOT NULL DEFAULT 'local',
    provider_id     VARCHAR(255),
    -- The Google account that may sign in to this user (Google's permanent account ID),
    -- whatever auth_provider is: a password or Microsoft account can have Google
    -- connected as well. NULL = none. One Google account opens one user.
    google_id       VARCHAR(255) UNIQUE,
    avatar_url_enc  VARCHAR(2800) CHARACTER SET ascii COLLATE ascii_bin NULL,
    -- Mobile number (E.164): signs in with the password, or with a one-time code once
    -- verified. ALWAYS stored canonicalized ("+<cc><national>",
    -- lib/field-phone.js) - the write path (auth.js PUT /me) and the login lookup
    -- (routes/auth.js) run the same normalizer, so a number typed any way
    -- (bare 10-digit, "0…", "+91 …") gives this one lookup code.
    -- Nullable; UNIQUE allows any number of NULLs, so "unique only where set".
    phone_enc       VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
    phone_lookup    CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    -- When its owner proved the number is theirs with a one-time code, and through which
    -- sender (lib/otp.js isVerified). Cleared whenever the number changes. Only a
    -- verified number can be used to sign in with a code.
    phone_verified_at BIGINT NULL,
    phone_verified_by VARCHAR(32) NULL,
    role            VARCHAR(50) NOT NULL DEFAULT 'user',
    plan_id         VARCHAR(64) DEFAULT 'free',
    stripe_customer_id VARCHAR(255),
    stripe_subscription_id VARCHAR(255),
    subscription_status VARCHAR(50) DEFAULT 'active',
    subscription_ends  BIGINT,
    -- #100: TOTP MFA (opt-in, local accounts only). totp_secret_enc is secretbox-
    -- encrypted (REVERSIBLE - the server recomputes codes). totp_last_step blocks
    -- intra-window replay (a code from an already-consumed 30s step is rejected).
    totp_secret_enc TEXT,
    totp_enabled    TINYINT(1) NOT NULL DEFAULT 0,
    totp_last_step  BIGINT NOT NULL DEFAULT 0,
    email_alerts    TINYINT(1) DEFAULT 1,
    trial_started   BIGINT,
    trial_plan      VARCHAR(50) DEFAULT 'pro',
    last_login      BIGINT,
    must_change_password TINYINT(1) NOT NULL DEFAULT 0,
    -- Ref 5/8: account deactivation (NULL = active). Checked on EVERY request by
    -- middleware/auth.js requireAuth (and every other path that trusts a user's
    -- identity), so setting it revokes existing sessions instantly, not at next
    -- login. Written by SCIM (routes/scim.js) via lib/user-deactivation.js.
    deactivated_at  BIGINT,
    -- Sessions issued at or before this time (epoch MILLISECONDS) are refused on their
    -- next request (lib/session-policy.js). Set when a platform admin resets the user's
    -- two-factor authentication. NULL = no session ended this way.
    sessions_valid_after BIGINT NULL,
    -- Ref 8 (SCIM): the IdP's own identifiers, stored VERBATIM so they round-trip
    -- exactly as sent (Microsoft's SCIM guidance: "Values sent should be stored in
    -- the same format they were sent"). email stays the lowercased login key;
    -- scim_user_name keeps the IdP's original casing of userName. Both NULL for
    -- accounts SCIM has never touched.
    scim_external_id VARCHAR(255),
    scim_user_name_enc VARCHAR(1500) CHARACTER SET ascii COLLATE ascii_bin NULL,
    welcome_email_sent_at    BIGINT,
    activation_nudge_sent_at BIGINT,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE KEY uniq_users_email_lookup (email_lookup),
    UNIQUE KEY uniq_users_phone_lookup (phone_lookup),
    FOREIGN KEY (plan_id) REFERENCES plans(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #100: single-use TOTP recovery codes. SHA-256 hashed (same discipline as
-- api_tokens.token_hash); plaintext shown once at enrollment. used_at NULL = available.
CREATE TABLE IF NOT EXISTS totp_recovery_codes (
    id          VARCHAR(64) PRIMARY KEY,
    user_id     VARCHAR(64) NOT NULL,
    code_hash   VARCHAR(255) NOT NULL,
    created_at  BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    used_at     BIGINT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_totp_recovery_user ON totp_recovery_codes(user_id);

-- ===================== ORGANIZATIONS / WORKSPACES (multi-tenancy) =====================
-- Originally created by scripts/migrate-multitenancy.js's Phase 1 auto-migration
-- (server/db/database.js -> ensureMultitenancyMigration), not by this file. Folded in
-- directly here since a fresh MySQL install has no pre-tenancy data to backfill.

CREATE TABLE IF NOT EXISTS organizations (
    id                      VARCHAR(64) PRIMARY KEY,
    name                    VARCHAR(255) NOT NULL,
    slug                    VARCHAR(255) UNIQUE,
    owner_user_id           VARCHAR(64) NOT NULL,
    plan_id                 VARCHAR(64) DEFAULT 'free',
    stripe_customer_id      VARCHAR(255),
    stripe_subscription_id  VARCHAR(255),
    subscription_status     VARCHAR(50) DEFAULT 'active',
    subscription_ends       BIGINT,
    grace_period_ends       BIGINT,
    locked_at               BIGINT,
    default_brand_name      VARCHAR(255),
    default_logo_url        VARCHAR(500),
    default_primary_color   VARCHAR(20),
    -- Ref 34: admin cap on how long an st_ API token / scim_ token of this org
    -- stays valid, in days, checked against the token's AGE at auth time (so it
    -- is retroactive - see lib/token-lifetime.js). NULL = no cap (default).
    max_token_lifetime_days INT NULL,
    -- Ref 5: SSO-only mode. 1 = members must sign in with Microsoft (Entra ID);
    -- password and Google login are refused (lib/sso-policy.js). Platform admins
    -- are exempt. 0 = today's behaviour (default).
    sso_only                TINYINT(1) NOT NULL DEFAULT 0,
    created_at              BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at              BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (owner_user_id) REFERENCES users(id),
    FOREIGN KEY (plan_id) REFERENCES plans(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS organization_members (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL,
    user_id         VARCHAR(64) NOT NULL,
    role            VARCHAR(50) NOT NULL DEFAULT 'org_admin',
    invited_by      VARCHAR(64),
    joined_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- Ref 7: NULL = added by hand; 'entra' = created/managed by the Entra
    -- app-role sync (lib/entra-role-sync.js), which never touches a NULL row.
    source          VARCHAR(16) NULL,
    UNIQUE(organization_id, user_id),
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (invited_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_organization_members_user ON organization_members(user_id);

-- ===================== REGIONS (Phase 3 Stage A) =====================
-- Per-organization regional structure. Each org manages its own independent set
-- of regions; a workspace optionally belongs to one (workspaces.region_id, below,
-- ON DELETE SET NULL — deleting a region unassigns its workspaces, never deletes
-- them). Admin-managed via /api/organizations/:id/regions (org_admin+).
-- Refs 49/67: regions form a tree per org. level is region > cluster > area >
-- territory (PMI: RTMM, CM, ASM, TSE); a parent must be a strictly higher level
-- (skipping levels is allowed), so depth is at most 4 and cycles are impossible.
-- Existing flat rows become top-level 'region' nodes (lib/schema-check.js
-- backfills level). The parent FK is composite (organization_id, parent_id) so a
-- parent can only ever be in the same org; ON DELETE CASCADE lets org deletion
-- work, while the API refuses to delete a region that still has children. Names
-- are unique per parent: parent_key = COALESCE(parent_id, '') makes the top level
-- one bucket too. VIRTUAL, not STORED: MySQL refuses a STORED generated column on
-- the base column of a cascading FK.
CREATE TABLE IF NOT EXISTS regions (
    id              VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL,
    name            VARCHAR(255) NOT NULL,
    level           VARCHAR(16) NULL,
    parent_id       VARCHAR(64) NULL,
    parent_key      VARCHAR(64) AS (COALESCE(parent_id, '')) VIRTUAL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE KEY uniq_regions_org_id (organization_id, id),
    UNIQUE KEY uniq_regions_parent_name (organization_id, parent_key, name),
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_regions_parent FOREIGN KEY (organization_id, parent_id)
        REFERENCES regions(organization_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_regions_organization ON regions(organization_id);
-- On a DB created before Refs 49/67 the CREATE TABLE above is a no-op; this gives it
-- the (organization_id, id) key region_viewer_scopes' FK needs, before that table is
-- created below ("duplicate key name" on a fresh DB is benign). The rest of the tree
-- shape (level, parent_id, parent_key, per-parent names, parent FK) is added by the
-- lib/schema-check.js startup repair.
CREATE UNIQUE INDEX uniq_regions_org_id ON regions(organization_id, id);

-- Refs 49/67: a regional_viewer's scopes (several per user). The user reads, read-
-- only, every workspace whose region is a scope or below one (lib/region-scope.js).
-- Both composite FKs keep a scope inside its org, and cascade it away when the
-- region or the org membership goes (member removal, user deletion, org deletion).
CREATE TABLE IF NOT EXISTS region_viewer_scopes (
    organization_id VARCHAR(64) NOT NULL,
    user_id         VARCHAR(64) NOT NULL,
    region_id       VARCHAR(64) NOT NULL,
    created_by      VARCHAR(64) NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (organization_id, user_id, region_id),
    KEY idx_region_viewer_scopes_user (user_id),
    FOREIGN KEY (organization_id, region_id) REFERENCES regions(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, user_id) REFERENCES organization_members(organization_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS workspaces (
    id                    VARCHAR(64) PRIMARY KEY,
    organization_id       VARCHAR(64) NOT NULL,
    name                  VARCHAR(255) NOT NULL,
    slug                  VARCHAR(255),
    created_by            VARCHAR(64),
    region_id             VARCHAR(64),
    billing_type          VARCHAR(50) DEFAULT 'client_billable',
    billing_notes_enc     MEDIUMTEXT CHARACTER SET ascii COLLATE ascii_bin NULL, -- lib/pii-fields.js
    billing_contact_email_enc VARCHAR(1500) CHARACTER SET ascii COLLATE ascii_bin NULL,
    billing_contract_ref  VARCHAR(255),
    -- Ref 7: set when the Entra role sync removed or demoted this workspace's last
    -- workspace_admin; cleared when an admin is appointed. Drives /me needs_admin.
    admin_lost_at         BIGINT NULL,
    created_at            BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at            BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE(organization_id, slug),
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id),
    -- Phase 3 Stage A: never force-delete a workspace because its region went away.
    -- (InnoDB auto-creates an index for this FK column — on both the fresh CREATE
    -- here and the ALTER ... ADD CONSTRAINT repair in lib/schema-check.js — so no
    -- standalone CREATE INDEX is needed, and a standalone one would in fact fail
    -- on an existing DB where region_id isn't added until the schema-check pass.)
    FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_workspaces_organization ON workspaces(organization_id);

-- Ref 7: custom workspace roles, defined per organization. Permission keys are the
-- catalogue in lib/workspace-permissions.js. Memberships, invites and Entra mappings
-- point here through custom_role_id and then always store role = 'workspace_viewer',
-- so anything that doesn't know custom roles sees a read-only viewer.
CREATE TABLE IF NOT EXISTS custom_roles (
    id              VARCHAR(64) PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL,
    name            VARCHAR(80) NOT NULL,
    description     VARCHAR(500) NULL,
    created_by      VARCHAR(64) NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE KEY uniq_custom_roles_org_name (organization_id, name),
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS custom_role_permissions (
    role_id    VARCHAR(64) NOT NULL,
    permission VARCHAR(64) NOT NULL,
    PRIMARY KEY (role_id, permission),
    FOREIGN KEY (role_id) REFERENCES custom_roles(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS workspace_members (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    workspace_id    VARCHAR(64) NOT NULL,
    user_id         VARCHAR(64) NOT NULL,
    role            VARCHAR(50) NOT NULL DEFAULT 'workspace_viewer',
    -- Ref 7: when set, this custom role decides access and role is workspace_viewer.
    custom_role_id  VARCHAR(64) NULL,
    invited_by      VARCHAR(64),
    joined_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- Ref 7: NULL = manual, 'entra' = managed by the Entra app-role sync.
    source          VARCHAR(16) NULL,
    UNIQUE(workspace_id, user_id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (invited_by) REFERENCES users(id),
    FOREIGN KEY (custom_role_id) REFERENCES custom_roles(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_workspace_members_user ON workspace_members(user_id);

-- Ref 7: Entra ID app role (the verified id_token `roles` claim) -> BeamOS role.
-- workspace_id NULL = org-level target (org_admin only); set = workspace target
-- (workspace_admin/editor/viewer). Applied at each verified Microsoft sign-in by
-- lib/entra-role-sync.js. claim_value is utf8mb4_bin: matching is exact, so the
-- uniqueness check is case-sensitive too. UNIQUE(org, claim, workspace) must also
-- hold for the NULL (org-level) target, which a plain UNIQUE ignores, so it is
-- keyed on workspace_key = COALESCE(workspace_id, ''). VIRTUAL, not STORED: MySQL
-- refuses ON DELETE CASCADE on the base column of a STORED generated column.
CREATE TABLE IF NOT EXISTS entra_role_mappings (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    organization_id VARCHAR(64) NOT NULL,
    claim_value     VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    workspace_id    VARCHAR(64) NULL,
    role            VARCHAR(50) NOT NULL,
    custom_role_id  VARCHAR(64) NULL,
    created_by      VARCHAR(64) NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    workspace_key   VARCHAR(64) AS (COALESCE(workspace_id, '')) VIRTUAL,
    UNIQUE KEY uniq_entra_role_mapping (organization_id, claim_value, workspace_key),
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
    FOREIGN KEY (custom_role_id) REFERENCES custom_roles(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS workspace_invites (
    id              VARCHAR(64) PRIMARY KEY,
    workspace_id    VARCHAR(64) NOT NULL,
    email_enc       VARCHAR(1500) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, -- lib/pii-fields.js
    email_lookup    CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    role            VARCHAR(50) NOT NULL DEFAULT 'workspace_viewer',
    custom_role_id  VARCHAR(64) NULL,
    invited_by      VARCHAR(64) NOT NULL,
    expires_at      BIGINT NOT NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    INDEX idx_workspace_invites_email_lookup (email_lookup),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (invited_by) REFERENCES users(id),
    FOREIGN KEY (custom_role_id) REFERENCES custom_roles(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS devices (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64),
    workspace_id    VARCHAR(64),
    name            VARCHAR(255) NOT NULL DEFAULT 'Unnamed Display',
    pairing_code    VARCHAR(50) UNIQUE,
    status          VARCHAR(50) NOT NULL DEFAULT 'offline',
    blocked         TINYINT(1) NOT NULL DEFAULT 0,
    last_heartbeat  BIGINT,
    ip_address      VARCHAR(45),
    android_version VARCHAR(50),
    app_version     VARCHAR(50),
    screen_width    INT,
    screen_height   INT,
    render_width    INT,
    render_height   INT,
    -- Ref 31: one-time device hardware identity, captured once at pairing/registration
    -- (not recurring telemetry). Every column is nullable; NULL means "not captured yet"
    -- and the app stores an explicit honest string ("unavailable (requires Device Owner)",
    -- "no SIM hardware", ...) rather than leaving privileged/absent fields blank.
    manufacturer        VARCHAR(100),
    model               VARCHAR(120),
    display_size_inches DOUBLE,
    mac_address         VARCHAR(64),
    serial_number       VARCHAR(128),
    sim_iccid           VARCHAR(64),
    sim_provider        VARCHAR(100),
    sim_network_status  VARCHAR(50),
    -- Ref 44: whether the app currently holds Device Owner, reported alongside
    -- the rest of the hardware block (same honest-capability channel, not
    -- one-time - re-sent on every device:register so a status change, however
    -- rare, is reflected). The single source of truth the dashboard uses to
    -- tell "no network-usage data because not Device Owner" apart from "no
    -- network-usage data yet" for an otherwise-eligible device.
    is_device_owner     TINYINT(1),
    hardware_captured_at BIGINT,
    -- Ref 43: date of physical installation, technician-set/confirmed during a
    -- field visit (POST .../field-visits/:visitId/... completion). 'YYYY-MM-DD',
    -- same date-only convention as device_network_usage.date - not a BIGINT
    -- timestamp, since there's no meaningful time-of-day and storing/parsing a
    -- bare date avoids the timezone-drift class of bug a UTC-midnight epoch would
    -- invite. Distinct from created_at (first-paired time), which only
    -- approximates it. NULL = not yet recorded by a technician.
    installed_at        VARCHAR(10),
    -- Ref 52: warranty expiry, technician-set/confirmed during a field visit
    -- (same completion PATCH as installed_at, same 'YYYY-MM-DD' date-only
    -- convention, same NULL-means-not-recorded-yet semantics). Unlike
    -- installed_at this is legitimately expected to be in the future (that's
    -- the whole point of a 30-day-prior alert), so it carries no
    -- not-in-the-future constraint at the validation layer.
    warranty_expiry_date VARCHAR(10),
    playlist_id     VARCHAR(64),
    layout_id       VARCHAR(64),
    timezone        VARCHAR(100) DEFAULT 'UTC',
    reported_timezone VARCHAR(100),
    -- Ref 38: Android rendering mode. 'legacy' (today's rendering) unless a workspace
    -- admin switches the screen to 'auto' (PUT /api/devices/:id/render-mode). Sent to
    -- the device in the playlist payload.
    render_mode     VARCHAR(16) NOT NULL DEFAULT 'legacy',
    -- Ref 46: how full-screen images and videos fit: 'contain' (whole image), 'cover'
    -- (fill and crop) or 'fill' (stretch). Sent in the playlist payload.
    fit_mode        VARCHAR(16) NOT NULL DEFAULT 'contain',
    reported_utc    BIGINT,
    reported_at     BIGINT,
    wall_id         VARCHAR(64),
    team_id         VARCHAR(64),
    notes           TEXT,
    orientation     VARCHAR(50) DEFAULT 'landscape',
    default_content_id VARCHAR(64),
    device_token    VARCHAR(255),
    sort_order      INT NOT NULL DEFAULT 0,
    ota_status      VARCHAR(50) DEFAULT 'none',
    ota_target_version VARCHAR(100),
    ota_attempts    INT DEFAULT 0,
    ota_updated_at  BIGINT,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_devices_workspace ON devices(workspace_id);
CREATE INDEX idx_devices_provisioning ON devices(status, created_at);

CREATE TABLE IF NOT EXISTS device_telemetry (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id       VARCHAR(64) NOT NULL,
    battery_level   INT,
    battery_charging TINYINT(1) NOT NULL DEFAULT 0,
    -- Ref 45 Stage A: battery temperature, captured as an honest proxy for
    -- "internal temperature" - Android exposes no generic SoC/internal thermal
    -- sensor via public API; battery temp (EXTRA_TEMPERATURE) is the closest
    -- real, always-attempted signal. Nullable - absent on emulators/hardware
    -- that don't report it.
    battery_temperature_c DOUBLE,
    storage_free_mb INT,
    storage_total_mb INT,
    -- Ref 53: space taken by stored BeamOS content. NULL = not reported (older app, web, Tizen).
    content_cache_mb INT,
    ram_free_mb     INT,
    ram_total_mb    INT,
    cpu_usage       DOUBLE,
    wifi_ssid       VARCHAR(255),
    wifi_rssi       INT,
    uptime_seconds  BIGINT,
    -- Ref 32: GPS location captured alongside the rest of the heartbeat telemetry.
    -- Both nullable and frequently NULL: the player only fills them when the runtime
    -- location permission is granted AND a fix is available (Play Services present,
    -- location services on). Sanitized server-side (lib/geo.js) before insert.
    latitude        DOUBLE,
    longitude       DOUBLE,
    reported_at     BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_telemetry_device ON device_telemetry(device_id, reported_at DESC);

CREATE TABLE IF NOT EXISTS content (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64),
    workspace_id    VARCHAR(64),
    team_id         VARCHAR(64),
    filename        VARCHAR(500) NOT NULL,
    filepath        VARCHAR(500) NOT NULL DEFAULT '',
    mime_type       VARCHAR(100) NOT NULL,
    file_size       BIGINT NOT NULL DEFAULT 0,
    duration_sec    DOUBLE,
    thumbnail_path  VARCHAR(500),
    width           INT,
    height          INT,
    remote_url      VARCHAR(1000),
    folder          VARCHAR(255),
    folder_id       VARCHAR(64),
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (folder_id) REFERENCES content_folders(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_content_workspace ON content(workspace_id);
CREATE INDEX idx_content_folder ON content(folder_id);

CREATE TABLE IF NOT EXISTS assignments (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    device_id       VARCHAR(64) NOT NULL,
    content_id      VARCHAR(64),
    widget_id       VARCHAR(64),
    zone_id         VARCHAR(64),
    sort_order      INT NOT NULL DEFAULT 0,
    duration_sec    INT NOT NULL DEFAULT 10,
    schedule_start  VARCHAR(20),
    schedule_end    VARCHAR(20),
    schedule_days   VARCHAR(50),
    enabled         TINYINT(1) NOT NULL DEFAULT 1,
    muted           TINYINT(1) DEFAULT 0,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
    FOREIGN KEY (content_id) REFERENCES content(id) ON DELETE CASCADE,
    FOREIGN KEY (widget_id) REFERENCES widgets(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS screenshots (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    device_id       VARCHAR(64) NOT NULL,
    filepath        VARCHAR(500) NOT NULL,
    captured_at     BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_screenshots_device ON screenshots(device_id, captured_at DESC);

-- ===================== LAYOUTS & ZONES =====================

CREATE TABLE IF NOT EXISTS layouts (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64),
    workspace_id    VARCHAR(64),
    team_id         VARCHAR(64),
    name            VARCHAR(255) NOT NULL,
    width           INT NOT NULL DEFAULT 1920,
    height          INT NOT NULL DEFAULT 1080,
    is_template     TINYINT(1) NOT NULL DEFAULT 0,
    template_category VARCHAR(50),
    thumbnail_data  MEDIUMTEXT,
    -- Ref 46: with exactly one zone, Android and web show it with the zone's fit_mode. 0 =
    -- a layout from before that which would have changed on screen (lib/fit-mode.js).
    use_zone_fit    TINYINT(1) NOT NULL DEFAULT 1,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS layout_zones (
    id              VARCHAR(64) PRIMARY KEY,
    layout_id       VARCHAR(64) NOT NULL,
    name            VARCHAR(255) NOT NULL DEFAULT 'Zone',
    x_percent       DOUBLE NOT NULL DEFAULT 0,
    y_percent       DOUBLE NOT NULL DEFAULT 0,
    width_percent   DOUBLE NOT NULL DEFAULT 100,
    height_percent  DOUBLE NOT NULL DEFAULT 100,
    z_index         INT NOT NULL DEFAULT 0,
    zone_type       VARCHAR(50) NOT NULL DEFAULT 'content',
    fit_mode        VARCHAR(50) NOT NULL DEFAULT 'contain',
    background_color VARCHAR(20) DEFAULT '#000000',
    sort_order      INT NOT NULL DEFAULT 0,
    FOREIGN KEY (layout_id) REFERENCES layouts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_zones_layout ON layout_zones(layout_id);

-- Seed templates
INSERT IGNORE INTO layouts (id, user_id, name, is_template, template_category) VALUES
  ('tpl-fullscreen',  NULL, 'Fullscreen',           1, 'basic'),
  ('tpl-split-h',     NULL, 'Split Horizontal',     1, 'split'),
  ('tpl-split-v',     NULL, 'Split Vertical',       1, 'split'),
  ('tpl-l-bar',       NULL, 'L-Bar with Ticker',    1, 'news'),
  ('tpl-pip',         NULL, 'Picture in Picture',   1, 'overlay'),
  ('tpl-thirds',      NULL, 'Three Column',         1, 'grid'),
  ('tpl-quad',        NULL, 'Four Quadrants',       1, 'grid');

INSERT IGNORE INTO layout_zones (id, layout_id, name, x_percent, y_percent, width_percent, height_percent, z_index, sort_order) VALUES
  ('z-fs-1',    'tpl-fullscreen', 'Main',           0, 0, 100, 100, 0, 0),
  ('z-sh-1',    'tpl-split-h',   'Left',            0, 0, 50, 100, 0, 0),
  ('z-sh-2',    'tpl-split-h',   'Right',           50, 0, 50, 100, 0, 1),
  ('z-sv-1',    'tpl-split-v',   'Top',             0, 0, 100, 50, 0, 0),
  ('z-sv-2',    'tpl-split-v',   'Bottom',          0, 50, 100, 50, 0, 1),
  ('z-lb-1',    'tpl-l-bar',     'Main Content',    0, 0, 75, 85, 0, 0),
  ('z-lb-2',    'tpl-l-bar',     'Side Panel',      75, 0, 25, 100, 0, 1),
  ('z-lb-3',    'tpl-l-bar',     'Bottom Ticker',   0, 85, 75, 15, 1, 2),
  ('z-pip-1',   'tpl-pip',       'Background',      0, 0, 100, 100, 0, 0),
  ('z-pip-2',   'tpl-pip',       'PiP Window',      65, 5, 30, 30, 1, 1),
  ('z-th-1',    'tpl-thirds',    'Left',            0, 0, 33.33, 100, 0, 0),
  ('z-th-2',    'tpl-thirds',    'Center',          33.33, 0, 33.34, 100, 0, 1),
  ('z-th-3',    'tpl-thirds',    'Right',           66.67, 0, 33.33, 100, 0, 2),
  ('z-q-1',     'tpl-quad',      'Top Left',        0, 0, 50, 50, 0, 0),
  ('z-q-2',     'tpl-quad',      'Top Right',       50, 0, 50, 50, 0, 1),
  ('z-q-3',     'tpl-quad',      'Bottom Left',     0, 50, 50, 50, 0, 2),
  ('z-q-4',     'tpl-quad',      'Bottom Right',    50, 50, 50, 50, 0, 3);

-- ===================== WIDGETS =====================

CREATE TABLE IF NOT EXISTS widgets (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64),
    workspace_id    VARCHAR(64),
    team_id         VARCHAR(64),
    widget_type     VARCHAR(50) NOT NULL,
    name            VARCHAR(255) NOT NULL,
    config          TEXT NOT NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== SCHEDULES =====================

CREATE TABLE IF NOT EXISTS schedules (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    device_id       VARCHAR(64),
    group_id        VARCHAR(64),
    zone_id         VARCHAR(64),
    content_id      VARCHAR(64),
    widget_id       VARCHAR(64),
    layout_id       VARCHAR(64),
    playlist_id     VARCHAR(64),
    title           VARCHAR(255) NOT NULL DEFAULT '',
    start_time      VARCHAR(20) NOT NULL,
    end_time        VARCHAR(20) NOT NULL,
    timezone        VARCHAR(100) NOT NULL DEFAULT 'UTC',
    recurrence      VARCHAR(255),
    recurrence_end  VARCHAR(20),
    priority        INT NOT NULL DEFAULT 0,
    enabled         TINYINT(1) NOT NULL DEFAULT 1,
    color           VARCHAR(20) DEFAULT '#3B82F6',
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    CHECK ((device_id IS NOT NULL AND group_id IS NULL) OR (device_id IS NULL AND group_id IS NOT NULL)),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
    -- SET NULL is impossible here: MySQL forbids an ON DELETE SET NULL action on a
    -- column that's also part of a CHECK constraint (nulling group_id while device_id
    -- stays NULL would violate the CHECK below). The app already deletes a group's
    -- schedules before deleting the group itself (routes/device-groups.js), so this
    -- CASCADE never actually differs from that in practice - it just makes the
    -- invariant DB-enforced instead of relying on delete-ordering.
    FOREIGN KEY (group_id) REFERENCES device_groups(id) ON DELETE CASCADE,
    FOREIGN KEY (zone_id) REFERENCES layout_zones(id) ON DELETE CASCADE,
    FOREIGN KEY (content_id) REFERENCES content(id) ON DELETE CASCADE,
    FOREIGN KEY (widget_id) REFERENCES widgets(id) ON DELETE CASCADE,
    FOREIGN KEY (layout_id) REFERENCES layouts(id) ON DELETE SET NULL,
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_schedules_device ON schedules(device_id, enabled);

-- A display under a schedule: the playlist and layout to return to (original_*) and what
-- the schedule put on it (applied_*, NULL = not overridden). Written in the transaction
-- that applies the schedule, deleted in the one that reverts it (services/scheduler.js,
-- lib/schedule-overrides.js), so a restart mid-schedule still reverts the display.
-- No FK on the playlist/layout/schedule ids: a deleted original is detected when reverting
-- (the display returns to none), and a deleted schedule must still be reverted.
CREATE TABLE IF NOT EXISTS schedule_overrides (
    device_id            VARCHAR(64) PRIMARY KEY,
    schedule_id          VARCHAR(64),
    original_playlist_id VARCHAR(64),
    original_layout_id   VARCHAR(64),
    applied_playlist_id  VARCHAR(64),
    applied_layout_id    VARCHAR(64),
    created_at           BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at           BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    INDEX idx_schedule_overrides_schedule (schedule_id),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_schedules_group ON schedules(group_id, enabled);
CREATE INDEX idx_schedules_workspace ON schedules(workspace_id);

-- ===================== VIDEO WALLS =====================

CREATE TABLE IF NOT EXISTS video_walls (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    team_id         VARCHAR(64),
    name            VARCHAR(255) NOT NULL,
    grid_cols       INT NOT NULL DEFAULT 2,
    grid_rows       INT NOT NULL DEFAULT 2,
    bezel_h_mm      DOUBLE NOT NULL DEFAULT 0,
    bezel_v_mm      DOUBLE NOT NULL DEFAULT 0,
    screen_w_mm     DOUBLE NOT NULL DEFAULT 400,
    screen_h_mm     DOUBLE NOT NULL DEFAULT 225,
    sync_mode       VARCHAR(50) NOT NULL DEFAULT 'leader',
    leader_device_id VARCHAR(64),
    content_id      VARCHAR(64),
    playlist_id     VARCHAR(64),
    -- Free-form player rect on the wall canvas (NULL = use bounding box of screens)
    player_x        DOUBLE,
    player_y        DOUBLE,
    player_width    DOUBLE,
    player_height   DOUBLE,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (leader_device_id) REFERENCES devices(id) ON DELETE SET NULL,
    FOREIGN KEY (content_id) REFERENCES content(id) ON DELETE SET NULL,
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_video_walls_workspace ON video_walls(workspace_id);

CREATE TABLE IF NOT EXISTS video_wall_devices (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    wall_id         VARCHAR(64) NOT NULL,
    device_id       VARCHAR(64) NOT NULL,
    grid_col        INT NOT NULL,
    grid_row        INT NOT NULL,
    rotation        INT NOT NULL DEFAULT 0,
    -- Free-form canvas rect (NULL = derive from grid_col/row + bezel as a fallback)
    canvas_x        DOUBLE,
    canvas_y        DOUBLE,
    canvas_width    DOUBLE,
    canvas_height   DOUBLE,
    UNIQUE(wall_id, device_id),
    UNIQUE(wall_id, grid_col, grid_row),
    FOREIGN KEY (wall_id) REFERENCES video_walls(id) ON DELETE CASCADE,
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== TEAMS (legacy, pre-multitenancy) =====================

CREATE TABLE IF NOT EXISTS teams (
    id              VARCHAR(64) PRIMARY KEY,
    name            VARCHAR(255) NOT NULL,
    owner_id        VARCHAR(64) NOT NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (owner_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_members (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    team_id         VARCHAR(64) NOT NULL,
    user_id         VARCHAR(64) NOT NULL,
    role            VARCHAR(50) NOT NULL DEFAULT 'viewer',
    invited_by      VARCHAR(64),
    joined_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE(team_id, user_id),
    FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (invited_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_invites (
    id              VARCHAR(64) PRIMARY KEY,
    team_id         VARCHAR(64) NOT NULL,
    email_enc       VARCHAR(1500) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, -- lib/pii-fields.js
    email_lookup    CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    role            VARCHAR(50) NOT NULL DEFAULT 'viewer',
    invited_by      VARCHAR(64) NOT NULL,
    expires_at      BIGINT NOT NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    INDEX idx_team_invites_email_lookup (email_lookup),
    FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
    FOREIGN KEY (invited_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== PROOF-OF-PLAY =====================

CREATE TABLE IF NOT EXISTS play_logs (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id       VARCHAR(64) NOT NULL,
    content_id      VARCHAR(64),
    widget_id       VARCHAR(64),
    zone_id         VARCHAR(64),
    content_name    VARCHAR(500) NOT NULL DEFAULT '',
    started_at      BIGINT NOT NULL,
    ended_at        BIGINT,
    duration_sec    INT,
    completed       TINYINT(1) NOT NULL DEFAULT 0,
    trigger_type    VARCHAR(50) DEFAULT 'playlist',
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- Client-generated id shared by a play_start/play_end pair. Lets offline-queued
    -- events be retried/replayed in any order without double-inserting (see
    -- device:play-event in ws/deviceSocket.js). NULL for pre-offline-queue clients.
    session_id      VARCHAR(64) NULL,
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
    FOREIGN KEY (content_id) REFERENCES content(id) ON DELETE SET NULL,
    FOREIGN KEY (widget_id) REFERENCES widgets(id) ON DELETE SET NULL,
    UNIQUE KEY uniq_play_logs_session (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_play_logs_device ON play_logs(device_id, started_at DESC);
CREATE INDEX idx_play_logs_content ON play_logs(content_id, started_at DESC);
CREATE INDEX idx_play_logs_time ON play_logs(started_at, ended_at);

-- ===================== DEVICE GROUPS =====================

CREATE TABLE IF NOT EXISTS device_groups (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    name            VARCHAR(255) NOT NULL,
    color           VARCHAR(20) DEFAULT '#3B82F6',
    playlist_id     VARCHAR(64),
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_device_groups_workspace ON device_groups(workspace_id);

CREATE TABLE IF NOT EXISTS device_group_members (
    device_id       VARCHAR(64) NOT NULL,
    group_id        VARCHAR(64) NOT NULL,
    PRIMARY KEY (device_id, group_id),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
    FOREIGN KEY (group_id) REFERENCES device_groups(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== PLAYLISTS =====================

CREATE TABLE IF NOT EXISTS playlists (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    name            VARCHAR(255) NOT NULL,
    description     TEXT,
    is_auto_generated TINYINT(1) NOT NULL DEFAULT 0,
    status          VARCHAR(50) NOT NULL DEFAULT 'draft',
    published_snapshot MEDIUMTEXT,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_playlists_workspace ON playlists(workspace_id);

CREATE TABLE IF NOT EXISTS playlist_items (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    playlist_id     VARCHAR(64) NOT NULL,
    content_id      VARCHAR(64),
    widget_id       VARCHAR(64),
    zone_id         VARCHAR(64),
    sort_order      INT NOT NULL DEFAULT 0,
    duration_sec    INT NOT NULL DEFAULT 10,
    muted           TINYINT(1) NOT NULL DEFAULT 0,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
    FOREIGN KEY (content_id) REFERENCES content(id) ON DELETE CASCADE,
    FOREIGN KEY (widget_id) REFERENCES widgets(id) ON DELETE CASCADE,
    FOREIGN KEY (zone_id) REFERENCES layout_zones(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Per-playlist-item schedule blocks (#74 dayparting + #75 expiry). 1-to-many:
-- an item with ZERO rows here is always on; otherwise it shows when device-local
-- "now" matches at least one block. Wall-clock rules (local HH:MM + local dates),
-- evaluated on the device via the shared evaluator (server/lib/schedule-eval.js).
-- Pure child of playlist_items: cascade-deleted, and tenant isolation flows
-- through the parent item/playlist, so no workspace_id is needed here.
CREATE TABLE IF NOT EXISTS playlist_item_schedules (
    id               VARCHAR(64) PRIMARY KEY,
    playlist_item_id INT NOT NULL,
    active_days      VARCHAR(20) NOT NULL DEFAULT '0,1,2,3,4,5,6',  -- comma-separated 0(Sun)-6(Sat)
    start_time       VARCHAR(10) NOT NULL DEFAULT '00:00',          -- local HH:MM
    end_time         VARCHAR(10) NOT NULL DEFAULT '24:00',          -- local HH:MM ("24:00" = end of day)
    start_date       VARCHAR(10),                                   -- local YYYY-MM-DD, nullable = no lower bound
    end_date         VARCHAR(10),                                   -- local YYYY-MM-DD, nullable = no upper bound
    sort_order       INT NOT NULL DEFAULT 0,
    created_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (playlist_item_id) REFERENCES playlist_items(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_playlist_item_schedules_item ON playlist_item_schedules(playlist_item_id);

-- ===================== CONTENT FOLDERS =====================
-- Hierarchical content folders (per-user). Originally added by an inline
-- migration in server/db/database.js, not by the base SQLite schema.sql.

CREATE TABLE IF NOT EXISTS content_folders (
    id          VARCHAR(64) PRIMARY KEY,
    user_id     VARCHAR(64) NOT NULL,
    workspace_id VARCHAR(64),
    parent_id   VARCHAR(64),
    name        VARCHAR(255) NOT NULL,
    created_at  BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (parent_id) REFERENCES content_folders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_content_folders_user ON content_folders(user_id, parent_id);
CREATE INDEX idx_content_folders_workspace ON content_folders(workspace_id);

-- ===================== ACTIVITY LOG =====================

CREATE TABLE IF NOT EXISTS activity_log (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id         VARCHAR(64),
    device_id       VARCHAR(64),
    workspace_id    VARCHAR(64),
    organization_id VARCHAR(64),
    acting_user_id  VARCHAR(64),
    was_acting_as   TINYINT(1) DEFAULT 0,
    action          VARCHAR(255) NOT NULL,
    -- Encrypted: lib/pii-fields.js. entry_hash is made from the original text of both.
    details_enc     MEDIUMTEXT CHARACTER SET ascii COLLATE ascii_bin NULL,
    ip_address_enc  VARCHAR(320) CHARACTER SET ascii COLLATE ascii_bin NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- Ref 17: tamper-evident hash chain. entry_hash = SHA-256 over EXACTLY
    -- (prev_hash, user_id, action, details, ip_address, created_at) - see
    -- lib/activity-chain.js for the precise, canonical serialization and the
    -- rationale for what is and isn't covered. prev_hash is the previous row's
    -- entry_hash (a fixed 64-zero genesis for the first row ever). Nullable so
    -- pre-Ref-17 rows and any non-chained raw insert don't break; the verifier
    -- treats a NULL entry_hash as an unchained (failed) entry. Written only by
    -- lib/activity-chain.js appendEntry(), inside a row-locked transaction.
    prev_hash       CHAR(64),
    entry_hash      CHAR(64),
    -- No FOREIGN KEY on user_id / acting_user_id: audit rows keep the user id
    -- after the user is deleted, because user_id is part of entry_hash and
    -- nulling it would break the hash chain (see lib/user-deletion.js).
    -- Existing DBs have those two FKs dropped at boot by lib/schema-check.js.
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL,
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_activity_log_time ON activity_log(created_at DESC);
CREATE INDEX idx_activity_log_user ON activity_log(user_id, created_at DESC);

-- Ref 17: single-row anchor for the activity_log hash chain. appendEntry() opens
-- its transaction with an UPDATE of row id=1, taking an exclusive row lock that
-- serializes every concurrent append so two inserts can't both chain from the
-- same predecessor (which would fork the chain). last_hash also lets the verifier
-- detect truncation of the newest rows - deleting from the tail leaves no
-- successor to notice the gap, but last_hash still points past them.
-- Retention pruning checkpoint (lib/activity-chain.js pruneChain): anchor_id /
-- anchor_hash are the id and entry_hash of the newest row a prune removed (NULL =
-- never pruned), and the verifier anchors the first surviving row's prev_hash to
-- anchor_hash. pruned_count is the total rows ever pruned, so entry_count -
-- pruned_count is the number of rows that should still exist. Existing DBs get
-- these three columns from lib/schema-check.js.
CREATE TABLE IF NOT EXISTS activity_log_chain (
    id           TINYINT PRIMARY KEY,
    last_hash    CHAR(64) NOT NULL,
    entry_count  BIGINT NOT NULL DEFAULT 0,
    updated_at   BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    anchor_id    BIGINT NULL,
    anchor_hash  CHAR(64) NULL,
    pruned_count BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO activity_log_chain (id, last_hash, entry_count) VALUES (1, REPEAT('0', 64), 0);

-- Named application locks. A transaction that must serialize with others of its kind
-- takes a row lock on its name (SELECT name FROM app_locks WHERE name = ? FOR UPDATE)
-- as its FIRST statement. 'platform_admins': every path that can remove an active
-- platform admin (lib/platform-admin-guard.js), so "is this the last one?" is decided
-- one change at a time. Re-seeded at boot by lib/schema-check.js as a backstop.
CREATE TABLE IF NOT EXISTS app_locks (
    name VARCHAR(64) PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO app_locks (name) VALUES ('platform_admins'), ('otp_codes'), ('pii_keys');

-- One known text per PII key (lib/pii-key-check.js), so that a server with a wrong or
-- missing key refuses to start. purpose 'encryption': one row per key ID; 'lookup': one
-- row, key_id ''. Holds no key and no personal data. Never delete rows by hand.
CREATE TABLE IF NOT EXISTS pii_key_checks (
    purpose     VARCHAR(16) NOT NULL,
    key_id      VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    check_value VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    created_at  BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (purpose, key_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One-time codes asked for (lib/otp.js): keyed hashes only, times in milliseconds, rows
-- deleted after a day. user_id NULL = no code was sent (unknown or unverified number).
CREATE TABLE IF NOT EXISTS otp_codes (
    id         VARCHAR(64) PRIMARY KEY,
    purpose    VARCHAR(16) NOT NULL,
    phone_hash CHAR(64) NOT NULL,
    ip_hash    CHAR(64) NOT NULL,
    user_id    VARCHAR(64) NULL,
    code_hash  CHAR(64) NOT NULL,
    sender     VARCHAR(32) NOT NULL,
    attempts   INT NOT NULL DEFAULT 0,
    used_at    BIGINT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    INDEX idx_otp_codes_phone (phone_hash, created_at),
    INDEX idx_otp_codes_ip (ip_hash, created_at),
    INDEX idx_otp_codes_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Sessions the session rule refused (lib/session-policy.js), one row per session id,
-- so each refused session is audited once however often it is presented. A row is
-- deleted once the session has expired.
CREATE TABLE IF NOT EXISTS session_refusals (
    session_id VARCHAR(64) PRIMARY KEY,
    user_id    VARCHAR(64) NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    INDEX idx_session_refusals_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== WHITE LABEL =====================

CREATE TABLE IF NOT EXISTS white_labels (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    brand_name      VARCHAR(255) NOT NULL DEFAULT 'ScreenTinker',
    logo_url        VARCHAR(500),
    favicon_url     VARCHAR(500),
    primary_color   VARCHAR(20) DEFAULT '#3B82F6',
    secondary_color VARCHAR(20) DEFAULT '#1E293B',
    bg_color        VARCHAR(20) DEFAULT '#111827',
    custom_domain   VARCHAR(255),
    custom_css      TEXT,
    hide_branding   TINYINT(1) DEFAULT 0,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== AI (BYOK) SETTINGS =====================
-- #41: per-workspace AI design generation. Bring-your-own OpenAI-COMPATIBLE
-- endpoint (OpenAI cloud, or self-hosted: Ollama / LM Studio / llama.cpp, and
-- AUTOMATIC1111 etc. for images), so the operator bears no AI cost. api_key_enc
-- is AES-256-GCM encrypted (lib/secretbox.js); it is never returned to clients.
CREATE TABLE IF NOT EXISTS ai_settings (
    workspace_id    VARCHAR(64) PRIMARY KEY,
    base_url        VARCHAR(500),
    api_key_enc     TEXT,
    model           VARCHAR(255),
    image_base_url  VARCHAR(500),
    image_model     VARCHAR(255),
    image_provider  VARCHAR(50),
    image_api_key_enc TEXT,
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== KIOSK PAGES =====================

CREATE TABLE IF NOT EXISTS kiosk_pages (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    name            VARCHAR(255) NOT NULL,
    config          TEXT NOT NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== DEVICE STATUS LOG =====================

CREATE TABLE IF NOT EXISTS device_status_log (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id       VARCHAR(64) NOT NULL,
    status          VARCHAR(50) NOT NULL,
    timestamp       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- #142: index the per-device + time-window access pattern. Both the dashboard
-- uptime query (WHERE device_id=? AND timestamp>?) and the retention prune
-- (WHERE device_id=? AND timestamp<?) were full table scans; at 1M+ rows that
-- was the dashboard-degradation cause in the outage report. No FK to devices
-- here (matches the original SQLite schema) - rows must survive device deletion
-- for audit purposes, and the retention sweep prunes it independently.
CREATE INDEX idx_device_status_log_device_ts ON device_status_log(device_id, timestamp);

-- ===================== DEVICE EVENTS (Phase 2 Stage A) =====================
-- Discrete device-side events the Android player reports over the socket
-- (device:report-event -> lib/device-audit.js recordDeviceEvent): playlist_resumed,
-- update_installed, update_failed, ... event_type is deliberately open-ended
-- (VARCHAR, no enum) so a new Android build can add a type without a schema change;
-- lib/device-audit.js phraseEvent() maps known types to a sentence and renders
-- unknown ones generically. workspace_id is snapshotted from the device at write
-- time (nullable: a not-yet-paired device has none). Feeds the plain-language
-- audit trail. Bounded per device insert-time (config.deviceEventsMaxPerDevice),
-- like device_telemetry — no separate sweep.
CREATE TABLE IF NOT EXISTS device_events (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id       VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    event_type      VARCHAR(64) NOT NULL,
    message         TEXT,
    occurred_at     BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_device_events_device_time ON device_events(device_id, occurred_at DESC);

-- ===================== EVENT LOOP LAG (#142) =====================
-- Event-loop delay telemetry from perf_hooks.monitorEventLoopDelay(). Bounded
-- from day one: indexed on sampled_at and pruned on a schedule (see
-- services/loop-lag.js, LAG_TELEMETRY_RETENTION_DAYS) so it can never become a
-- second unbounded-growth table.
CREATE TABLE IF NOT EXISTS event_loop_lag (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    sampled_at  BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    mean_ms     DOUBLE NOT NULL,
    p50_ms      DOUBLE NOT NULL,
    p99_ms      DOUBLE NOT NULL,
    max_ms      DOUBLE NOT NULL,
    band        VARCHAR(50) NOT NULL DEFAULT 'normal'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_event_loop_lag_sampled ON event_loop_lag(sampled_at);

-- ===================== DEVICE FINGERPRINTS =====================

CREATE TABLE IF NOT EXISTS device_fingerprints (
    fingerprint     VARCHAR(255) NOT NULL,
    device_id       VARCHAR(64),
    user_id         VARCHAR(64),
    first_seen      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    last_seen       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (fingerprint),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL,
    FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS alert_configs (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64),
    alert_type      VARCHAR(50) NOT NULL,
    enabled         TINYINT(1) NOT NULL DEFAULT 1,
    config          TEXT NOT NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== PLAYER DEBUG LOGS =====================
-- Smart TVs (Tizen, WebOS, Fire TV, etc.) have no accessible devtools. The
-- player captures errors into window.__debugLog client-side and POSTs them
-- to /api/player-debug. This table stores those reports. Submitter is
-- unauthenticated by design - the player may not have paired yet when an
-- error fires. device_id is nullable for unpaired players (and intentionally
-- has no FK here, matching the original SQLite schema, since reports must
-- survive a device being deleted/re-paired).
--
-- Capped at 10,000 rows with FIFO eviction on insert (route-side, no sweep).
-- error_fingerprint is a client-computed hash of (error message + first stack
-- frame) - indexed so a future "top N unique errors this week" query is fast
-- without a schema change.

CREATE TABLE IF NOT EXISTS player_debug_logs (
    id                BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id         VARCHAR(64),
    ip_enc            VARCHAR(320) CHARACTER SET ascii COLLATE ascii_bin NULL, -- lib/pii-fields.js
    user_agent        VARCHAR(500),
    url               VARCHAR(500),
    error_fingerprint VARCHAR(255),
    error_data        TEXT,
    context           TEXT,
    created_at        BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_player_debug_fingerprint ON player_debug_logs(error_fingerprint);
CREATE INDEX idx_player_debug_created_at ON player_debug_logs(created_at);

-- ===================== API TOKENS (public API, Phase 1) =====================
-- Scoped personal access tokens for the public API. The full token (st_...) is
-- shown to its owner exactly once at creation; only its SHA-256 hash is stored.
-- A token is bound to ONE workspace and a scope (read|write|full) and always acts
-- with the owner's workspace role - never platform/cross-org powers (apiTokenAuth
-- forces the effective platform role to 'user').
CREATE TABLE IF NOT EXISTS api_tokens (
    id              VARCHAR(64) PRIMARY KEY,
    token_hash      VARCHAR(64) NOT NULL UNIQUE,              -- SHA-256 hex of the full token
    prefix          VARCHAR(50) NOT NULL,                     -- e.g. 'st_a1b2c3d4' (display only)
    name            VARCHAR(255) NOT NULL,                    -- user-given label
    user_id         VARCHAR(64) NOT NULL,
    workspace_id    VARCHAR(64) NOT NULL,
    scope           VARCHAR(50) NOT NULL DEFAULT 'read',      -- 'read' | 'write' | 'full' | 'agency' | 'billing:read'
    auto_publish    TINYINT(1) NOT NULL DEFAULT 0,             -- #73: agency only. 0 = items land DRAFT (default, fail-safe); 1 = admin opted this agency out of approval
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    last_used_at    BIGINT,
    revoked_at      BIGINT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_api_tokens_hash ON api_tokens(token_hash);
CREATE INDEX idx_api_tokens_user ON api_tokens(user_id);

-- #73: target allowlist for capability-restricted ('agency') tokens. An agency token
-- (scope='agency', OFF the read/write/full ladder so tokenScopeGate rejects it on every
-- other router) may act ONLY on the playlists listed here, enforced at the single
-- agencyGate seam. FK cascade both ways: revoke the token or delete the playlist and the
-- grant disappears.
CREATE TABLE IF NOT EXISTS api_token_targets (
    token_id    VARCHAR(64) NOT NULL,
    playlist_id VARCHAR(64) NOT NULL,
    created_at  BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (token_id, playlist_id),
    FOREIGN KEY (token_id) REFERENCES api_tokens(id) ON DELETE CASCADE,
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- #73: agency-upload notification queue. The agency endpoint enqueues one row per item added
-- (only when email is configured); a 15-min flush job groups per token+playlist+action and
-- sends one digest per group, stamping sent_at ONLY after a successful send (failed -> retry).
CREATE TABLE IF NOT EXISTS agency_notifications (
    id           INT AUTO_INCREMENT PRIMARY KEY,
    workspace_id VARCHAR(64) NOT NULL,
    token_id     VARCHAR(64) NOT NULL,
    playlist_id  VARCHAR(64) NOT NULL,
    action       VARCHAR(50) NOT NULL,                        -- 'draft' | 'published'
    content_id   VARCHAR(64),
    created_at   BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    sent_at      BIGINT                                       -- NULL = unsent
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_agency_notifications_unsent ON agency_notifications(sent_at);

-- ===================== ENTRA ID SERVICE PRINCIPALS (Ref 9) =====================
-- A platform-admin-curated mapping from an Entra ID Service Principal's client_id
-- (the token's 'azp' claim) to a workspace + scope - the M2M/OAuth-client-credentials
-- counterpart to api_tokens above. Deliberately mirrors api_tokens' shape (workspace,
-- scope, created_at/last_used_at/revoked_at) so it plugs into the EXACT SAME
-- scope-enforcement gates (middleware/apiToken.js's tokenScopeGate/requireScope/
-- agencyGate/requireBillingRead) - see middleware/entraToken.js. No secret/hash
-- columns: there's nothing to store server-side, Entra ID itself holds the
-- credential (the Service Principal's client secret or certificate) and proves
-- possession via a signed JWT we verify against Entra's own JWKS on every request.
-- created_by plays the same role api_tokens.user_id does: request handling ACTS AS
-- this real user (role forced to 'user', same as a token), so workspace-role
-- resolution (resolveTenancy) works unmodified - scope then caps it further, same
-- ladder as a token. See docs/entra-auth.md for the full setup + security model.
CREATE TABLE IF NOT EXISTS entra_service_principals (
    id              VARCHAR(64) PRIMARY KEY,
    client_id       VARCHAR(64) NOT NULL UNIQUE,   -- Entra 'azp' claim: the SP's Application (client) ID, a GUID
    name            VARCHAR(255) NOT NULL,          -- admin-given label, e.g. "Acme ERP integration"
    workspace_id    VARCHAR(64) NOT NULL,
    scope           VARCHAR(50) NOT NULL DEFAULT 'read',  -- same vocabulary as api_tokens.scope
    created_by      VARCHAR(64) NOT NULL,
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    last_used_at    BIGINT,
    revoked_at      BIGINT,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_entra_sp_client ON entra_service_principals(client_id);
CREATE INDEX idx_entra_sp_workspace ON entra_service_principals(workspace_id);

-- ===================== SCIM PROVISIONING TOKENS (Ref 8) =====================
-- Static bearer secrets for the SCIM 2.0 endpoint (/scim/v2, routes/scim.js) that
-- Entra ID's provisioning service calls. Same hashing discipline as api_tokens:
-- SHA-256 hex of the full secret (middleware/apiToken.js hashToken), plaintext
-- shown once at creation, never stored. Deliberately NOT workspace-scoped: SCIM
-- provisions accounts at the directory level. Bound to ONE organization instead -
-- one Entra provisioning app <-> one BeamOS org - which is both where created
-- users get their organization_members row and the blast radius of the token
-- (it can only see / modify members of that org). A SCIM token does NOT act as
-- its creator (no req.user at all), so created_by is audit-only and nullable
-- (SET NULL on user deletion, rather than blocking lib/user-deletion.js).
CREATE TABLE IF NOT EXISTS scim_tokens (
    id              VARCHAR(64) PRIMARY KEY,
    token_hash      VARCHAR(64) NOT NULL UNIQUE,   -- SHA-256 hex of the full token
    prefix          VARCHAR(50) NOT NULL,          -- e.g. 'scim_a1b2c3d4' (display only)
    name            VARCHAR(255) NOT NULL,         -- admin-given label
    organization_id VARCHAR(64) NOT NULL,
    created_by      VARCHAR(64),
    created_at      BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    last_used_at    BIGINT,
    revoked_at      BIGINT,
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_scim_tokens_hash ON scim_tokens(token_hash);

-- ===================== APP SETTINGS =====================
-- #146: minimal global key/value settings for admin-toggleable runtime flags (none
-- existed - ai_settings is per-workspace, white_labels is branding). Originally added
-- by an inline migration in server/db/database.js, not by the base SQLite schema.sql.
CREATE TABLE IF NOT EXISTS app_settings (
    `key`       VARCHAR(255) PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Ref 51 (SLA Dashboard, Stage 1): PLATFORM-WIDE SLA targets. Deliberately in
-- app_settings, not a per-workspace table or a new singleton table: the target is
-- one number for the whole platform (not per-tenant), it's admin-toggleable at
-- runtime, and app_settings already gives us the in-memory cache + set() API +
-- an admin-route precedent (status_debug_enabled). A new table would need its own
-- single-row enforcement, cache and CRUD for no benefit. INSERT IGNORE seeds the
-- defaults so an admin sees a concrete current value; lib/app-settings.getNum()
-- still falls back to the config.js env default if the row is ever absent.
--   sla_uptime_target_pct          - uptime % at/above which a device is Compliant
--   sla_escalation_threshold_hours - hours a device may be continuously offline
--                                    before the ongoing outage is a live breach
--
-- Phase 4 Stage C: ticket response-time targets, per priority (HOURS). Same
-- rationale (platform-wide, admin-toggleable, cache + set() already here). An
-- OPEN / IN_PROGRESS ticket past its priority's target is "breached"; in the
-- final 50% of the budget, "due_today" (see lib/ticket-sla.js). getNum() falls
-- back to the config.js env default if a row is absent.
--   ticket_sla_hours_high / _medium / _low
--
-- Ref 49 (reconciliation reporting): how often the device-reconciliation report
-- fires, in DAYS. Genuinely free-form (any integer >= 1), unlike the fixed
-- daily/monthly report digest. Platform-wide for the same reason as the SLA
-- targets above; lib/app-settings.getNum() falls back to config.js
-- (reconciliationFrequencyDays) if the row is ever absent.
--
-- Ref 48 (pending installation follow-up reporting): how often the
-- pending-installation report fires, in DAYS. Same free-form cadence and
-- fallback contract as reconciliation_frequency_days above
-- (config.pendingInstallationFrequencyDays).
INSERT IGNORE INTO app_settings (`key`, value) VALUES
    ('sla_uptime_target_pct', '99.0'),
    ('sla_escalation_threshold_hours', '4'),
    ('ticket_sla_hours_high', '4'),
    ('ticket_sla_hours_medium', '24'),
    ('ticket_sla_hours_low', '72'),
    ('reconciliation_frequency_days', '7'),
    ('pending_installation_report_frequency_days', '7');

-- ===================== BILLING USAGE ROLLUP =====================
-- #146 BILLING: durable daily usage rollup (contractual system-of-record). One tiny row
-- per device per calendar day; accumulated incrementally off the heartbeat tick (NOT
-- reconstructed from status_log, which is 3-day retention). Retained ~400 days, pruned
-- chunked. day is UTC 'YYYY-MM-DD'; the index serves month-range queries. Originally
-- added by an inline migration in server/db/database.js, not by the base SQLite schema.sql.
CREATE TABLE IF NOT EXISTS device_usage_daily (
    device_id       VARCHAR(64) NOT NULL,
    day             VARCHAR(10) NOT NULL,
    online_seconds  INT NOT NULL DEFAULT 0,
    PRIMARY KEY (device_id, day)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_usage_daily_day ON device_usage_daily(day);

-- Ref 44: SIM/network data consumption, daily aggregates (not raw per-request
-- data). Reported once a day by NetworkUsageReporter.kt, ONLY when the app is
-- Device Owner AND NetworkStatsManager.querySummary() genuinely returned data
-- (see that file for why: NetworkStatsManager exempts Device Owner apps from
-- needing PACKAGE_USAGE_STATS at all for querySummary(), so there is no grant
-- step - if the app isn't Device Owner, it reports nothing here, ever; the
-- honest "why is there no data" answer lives on devices.is_device_owner, not
-- as a placeholder row in this table). PRIMARY KEY (device_id, date) mirrors
-- device_usage_daily above - a same-day re-report (app restart, reconnect)
-- upserts in place rather than duplicating.
CREATE TABLE IF NOT EXISTS device_network_usage (
    device_id       VARCHAR(64) NOT NULL,
    date            VARCHAR(10) NOT NULL,
    bytes_received  BIGINT NOT NULL DEFAULT 0,
    bytes_sent      BIGINT NOT NULL DEFAULT 0,
    -- Which SIM/radio this total is for (carrier name, "no SIM hardware", "no
    -- SIM", ...) - same sim_provider vocabulary DeviceInfo.kt already reports
    -- in the one-time hardware block (devices.sim_provider), reused verbatim.
    sim_provider    VARCHAR(100),
    reported_at     BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (device_id, date),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_network_usage_date ON device_network_usage(date);

-- ===================== OUTAGE HISTORY (Ref 51, SLA Dashboard) =====================
-- Durable record of COMPLETED device outages (offline -> back online), one row per
-- outage. Exists for the SAME reason device_usage_daily does: device_status_log is
-- pruned to ~3 days (config.statusLogRetentionDays), so MTTR computed straight off
-- it can only ever look back 3 days. This is the long-term rollup that lifts that
-- limit - accrued by services/outage-history.js, which every ~30 min runs the shared
-- LAG/LEAD detector (lib/outage-detection.js, the SAME query GET /sla-overview uses
-- for its live view) over a window well inside the retention horizon and inserts any
-- completed outage not already here. NOT touched by the 3-day status-log prune;
-- retained ~400 days and pruned chunked by that same service.
--
-- UNIQUE (device_id, started_at) is the idempotency key: a re-run of the recorder
-- over an already-processed window is a safe no-op. Ongoing outages are NOT stored
-- here (no ended_at yet) - the endpoint reads those live from device_status_log.
-- Step 5 Stage A: likely_cause is a best-effort root-cause hint, determined by
-- services/outage-history.js at the moment it records the outage - the only time
-- the device_telemetry rows from just before the outage are still guaranteed to
-- exist (they prune at ~16-24h). Plain VARCHAR, documented set (not an ENUM, so
-- a new category needs no migration - same as device_events.event_type):
--   'correlated_outage' - 2+ devices in the workspace dropped together (shared
--                         network/power/infra failure, not a device fault)
--   'weak_wifi'          - last telemetry before the outage was <= weak-Wi-Fi threshold
--   'low_storage'        - ...was <= low-storage threshold
--   'unknown'            - no signal (power loss / app crash / hardware - not detectable)
-- NULL only on rows recorded before this column existed. See lib/outage-cause.js
-- for the priority order when several signals fire.
CREATE TABLE IF NOT EXISTS outage_history (
    id                BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id         VARCHAR(64) NOT NULL,
    workspace_id      VARCHAR(64) NOT NULL,
    started_at        BIGINT NOT NULL,
    ended_at          BIGINT NOT NULL,
    duration_seconds  BIGINT NOT NULL,
    likely_cause      VARCHAR(50),
    recorded_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE KEY uq_outage_history_device_started (device_id, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Serves the per-workspace, per-period MTTR query in GET /sla-overview.
CREATE INDEX idx_outage_history_ws_started ON outage_history(workspace_id, started_at);
-- Serves the recorder's "already recorded?" prefilter and the retention prune.
CREATE INDEX idx_outage_history_started ON outage_history(started_at);

-- ===================== OUTAGE ESCALATIONS (Ref 51, SLA Dashboard) =====================
-- One row per ONGOING outage that has been escalated by email (services/
-- outage-escalation.js). This table IS the anti-spam mechanism, not a report:
-- the escalation sweep runs every ~15 min, and before emailing it checks for a
-- row matching (device_id, outage_start) — present means "already alerted for
-- THIS incident, do nothing". Same idempotency pattern as outage_history's
-- unique key.
--
-- outage_start comes from the shared detector (lib/outage-detection.js), so if a
-- device recovers and then breaks again it gets a NEW outage_start and therefore
-- a fresh escalation — correct, that is a genuinely new incident. recipient_email
-- is the comma-joined list of workspace_admins actually mailed (informational;
-- the unique key is the real guard).
CREATE TABLE IF NOT EXISTS outage_escalations (
    id               BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id        VARCHAR(64) NOT NULL,
    workspace_id     VARCHAR(64) NOT NULL,
    outage_start     BIGINT NOT NULL,
    alerted_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    recipient_email_enc VARCHAR(2800) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, -- lib/pii-fields.js
    UNIQUE KEY uq_outage_escalations_device_start (device_id, outage_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Serves the sweep's "already escalated?" prefilter.
CREATE INDEX idx_outage_escalations_start ON outage_escalations(outage_start);

-- Ref 58: ticket response-time SLA escalation anti-spam mechanism (see
-- services/ticket-escalation.js), the SAME claim-before-send pattern as
-- outage_escalations directly above, but keyed on ticket_id ALONE (not a
-- per-incident tuple): a ticket is escalated at most ONCE, ever - unlike an
-- outage, a ticket has no natural "new incident" moment to key a second
-- escalation off (reopening/reassigning it doesn't reset its SLA clock,
-- which runs from created_at - lib/ticket-sla.js). recipient_email is the
-- comma-joined list of workspace_admins actually mailed (informational; the
-- unique key is the real guard).
CREATE TABLE IF NOT EXISTS ticket_escalations (
    id               BIGINT AUTO_INCREMENT PRIMARY KEY,
    ticket_id        VARCHAR(64) NOT NULL,
    workspace_id     VARCHAR(64) NOT NULL,
    alerted_at       BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    recipient_email_enc VARCHAR(2800) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, -- lib/pii-fields.js
    UNIQUE KEY uq_ticket_escalations_ticket (ticket_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Ref 52: 30-day-prior warranty-expiry alert anti-spam mechanism (see
-- services/warranty-alert.js), the SAME claim-before-send pattern as
-- outage_escalations directly above: a row matching (device_id,
-- warranty_expiry_date) means "already alerted for THIS expiry date, do
-- nothing". If a technician later edits the expiry date (e.g. warranty
-- extended), that is a genuinely new date and therefore a fresh alert is
-- correct - same reasoning outage_escalations applies to a fresh outage_start.
CREATE TABLE IF NOT EXISTS warranty_alerts (
    id                    BIGINT AUTO_INCREMENT PRIMARY KEY,
    device_id             VARCHAR(64) NOT NULL,
    workspace_id          VARCHAR(64) NOT NULL,
    warranty_expiry_date  VARCHAR(10) NOT NULL,
    alerted_at            BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    recipient_email_enc VARCHAR(2800) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, -- lib/pii-fields.js
    UNIQUE KEY uq_warranty_alerts_device_expiry (device_id, warranty_expiry_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===================== DEVICE REGISTRATION CODES (Ref 30) =====================
-- Ref 30 Stage 1: advance device registration codes. A workspace_admin (or org /
-- platform admin) generates a 6-digit code ahead of an install, optionally naming
-- the device it is destined for. An installer later enters that code ON the device
-- to bind it to the workspace - no admin present at install time.
--
-- Distinct from devices.pairing_code: there the DEVICE generates the code on first
-- contact and the admin types it into the dashboard. Here the ADMIN generates the
-- code and the device consumes it (the device-side claim is Stage 2, not built yet).
--
-- status: 'unused' (freshly generated, claimable) | 'claimed' (a device consumed it).
-- A claimed row keeps its code value for the audit trail; new codes only avoid
-- colliding with other 'unused' rows, and any live lookup filters status = 'unused'.
--
-- expires_at: set at generation to created_at + 30 days. A code never claimed
-- stops being claimable past this point (the claim endpoint returns 410), so an
-- unused code can't linger indefinitely as a brute-force target. Expired rows are
-- kept (not deleted) for the audit trail; staff regenerate a fresh code from the
-- old row via POST .../:id/regenerate.
CREATE TABLE IF NOT EXISTS registration_codes (
    id                   VARCHAR(64) PRIMARY KEY,
    code                 VARCHAR(6) NOT NULL UNIQUE,
    workspace_id         VARCHAR(64) NOT NULL,
    planned_device_name  VARCHAR(255),
    status               VARCHAR(20) NOT NULL DEFAULT 'unused',
    created_by           VARCHAR(64) NOT NULL,
    created_at           BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    expires_at           BIGINT,
    claimed_by_device_id VARCHAR(64),
    claimed_at           BIGINT,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id),
    FOREIGN KEY (claimed_by_device_id) REFERENCES devices(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_registration_codes_workspace ON registration_codes(workspace_id, created_at DESC);

-- ===================== SIM INVENTORY (Ref 65) =====================
-- Stock ledger for PHYSICAL SIM cards, entirely manual (no carrier API - status is
-- admin/ops-set). Shape mirrors registration_codes above, not devices.warranty_expiry_date
-- (Ref 52's bolt-a-column-onto-devices approach): a SIM in stock has no device to hang a
-- column off of, so like registration_codes this is its own entity that starts
-- unattached and is later bound to one. Same workspace-scoped lifecycle-tracking idea,
-- different terminal state (registration_codes is consumed once; a SIM cycles through
-- more states and can come back OUT of assignment - e.g. pulled from a decommissioned
-- device - which is why assigned_device_id is a plain nullable FK you can clear, not a
-- one-way "claimed" stamp).
--
-- status is a plain VARCHAR, NOT a SQL ENUM - same philosophy as tickets.status/priority
-- and device_events.event_type elsewhere in this schema: the route validates against a
-- known set (routes/sim-inventory.js SIM_STATUSES) that can grow without a migration.
-- Expected values: 'in_stock' (freshly added, not yet assigned) | 'assigned' (bound to
-- assigned_device_id, not necessarily active yet - e.g. shipped but not installed) |
-- 'active' (assigned AND confirmed in service) | 'retired' (permanently withdrawn -
-- lost, damaged, or decommissioned; assigned_device_id is cleared when a row moves here
-- or back to in_stock, same as leaving 'assigned'/'active').
--
-- Relationship to devices.sim_iccid/sim_provider/sim_network_status (Ref 31/44, ~line
-- 252): those columns are the SIM the DEVICE currently reports installed (app-observed,
-- refreshed on register) - a completely separate source of truth from this table (the
-- ADMIN's stock ledger of every SIM the org owns, installed or not). Nothing
-- reconciles the two yet: an admin could mark a sim_inventory row 'assigned' to a
-- device whose own sim_iccid doesn't match it, and neither side would notice or
-- complain. A later Ref could join sim_inventory.iccid = devices.sim_iccid to flag
-- that drift; out of scope here.
CREATE TABLE IF NOT EXISTS sim_inventory (
    id                  VARCHAR(64) PRIMARY KEY,
    workspace_id        VARCHAR(64) NOT NULL,
    iccid               VARCHAR(64) NOT NULL UNIQUE,
    serial_number       VARCHAR(128),
    carrier             VARCHAR(100),
    status              VARCHAR(20) NOT NULL DEFAULT 'in_stock',
    assigned_device_id  VARCHAR(64),
    notes               TEXT,
    created_by          VARCHAR(64),
    created_at          BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at          BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    status_changed_at   BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (assigned_device_id) REFERENCES devices(id) ON DELETE SET NULL,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_sim_inventory_workspace ON sim_inventory(workspace_id, status, created_at DESC);
CREATE INDEX idx_sim_inventory_device ON sim_inventory(assigned_device_id);

-- ===================== TICKETS (Phase 4 Stage A + B) =====================
-- Operational tickets against a workspace (and optionally a specific device).
-- Stage A is manual: a workspace_editor+ opens one by hand. Stage B adds
-- automatic creation on a live SLA breach (services/sla-breach-ticket.js,
-- driven off the outage-escalation tick). Every route mutation is mirrored to
-- activity_log by the route handlers.
--
-- owner_category is a plain VARCHAR, NOT an ENUM - same philosophy as
-- device_events.event_type: the route validates against a known set
-- (routes/workspaces.js TICKET_OWNER_CATEGORIES) that can grow without a
-- schema migration. Current expected values: 'customer_it', 'store_staff',
-- 'platform', 'hardware', 'unassigned'.
-- status:   'open' | 'in_progress' | 'resolved' | 'closed'
-- priority: 'low' | 'medium' | 'high'
-- resolved_at is stamped when status first moves to resolved/closed and
-- cleared if it moves back to open/in_progress.
-- device_id ON DELETE SET NULL: a removed device leaves its ticket history
-- intact. created_by ON DELETE SET NULL: same for a removed user.
--
-- Stage B auto-creation tracking:
--   auto_source          NULL for a hand-made ticket; 'sla_breach' for one the
--                        SLA monitor opened. (created_by is also NULL for those,
--                        so system tickets are distinguishable two ways.)
--   source_outage_start  the detectOutages() outage_start epoch the ticket was
--                        opened for. Together with device_id this is the
--                        idempotency key: UNIQUE (device_id, source_outage_start)
--                        stops a second ticket for the same ongoing outage
--                        across ticks / concurrent sweeps - the exact pattern
--                        outage_escalations uses. Manual tickets leave
--                        source_outage_start NULL and MySQL does not collide
--                        NULLs, so any number of them coexist.
--
-- ticket_category (Ref 58): 'proactive' | 'reactive' | 'emergency', plain
-- VARCHAR not ENUM - same philosophy as owner_category. Default 'reactive'
-- (a human reported it). sla-breach-ticket.js's auto-create path always sets
-- 'proactive' (the system found it before anyone complained) regardless of
-- auto_source's own default. 'emergency' is a manual override any
-- creator/editor can set on ANY ticket, auto-created or not - it is not tied
-- to auto_source, so a proactive ticket can still be escalated to emergency
-- by a human. Independent of priority: priority drives the response-time SLA
-- clock (lib/ticket-sla.js), ticket_category is a separate label.
CREATE TABLE IF NOT EXISTS tickets (
    id                  VARCHAR(64) PRIMARY KEY,
    workspace_id        VARCHAR(64) NOT NULL,
    device_id           VARCHAR(64),
    title               VARCHAR(255) NOT NULL,
    description         TEXT,
    owner_category      VARCHAR(50) NOT NULL DEFAULT 'unassigned',
    status              VARCHAR(50) NOT NULL DEFAULT 'open',
    priority            VARCHAR(50) NOT NULL DEFAULT 'medium',
    ticket_category     VARCHAR(50) NOT NULL DEFAULT 'reactive',
    created_by          VARCHAR(64),
    auto_source         VARCHAR(50),
    source_outage_start BIGINT,
    created_at          BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at          BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    resolved_at         BIGINT,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
    UNIQUE KEY uq_tickets_source_outage (device_id, source_outage_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_tickets_workspace ON tickets(workspace_id, status, created_at DESC);
CREATE INDEX idx_tickets_device ON tickets(device_id);

-- ===================== CAMPAIGNS (Phase 5 Stage A) =====================
-- A campaign is a scheduling / tracking WRAPPER around an existing playlist -
-- it does not own or duplicate content. playlist_id is nullable and ON DELETE
-- SET NULL: deleting the playlist leaves the campaign as an (orphaned) shell
-- rather than cascading; deleting the CAMPAIGN (route DELETE) only removes this
-- wrapper row and never touches the playlist or its content, which may be
-- assigned to devices or reused by other campaigns.
--
-- status is NOT stored - it is derived on read from start_date / end_date vs
-- today (routes/workspaces.js campaignRow -> lib/campaign-status.js), the same
-- rationale as tickets' response_status: the lifecycle is a pure function of
-- the dates and the current day, so storing it would need a nightly job to
-- flip draft->live->completed and would drift if that job ever missed a run.
--   draft     today < start_date
--   live      start_date <= today <= end_date
--   completed today > end_date
-- start_date / end_date are 'YYYY-MM-DD' strings (day granularity); the route
-- validates the format and that end_date >= start_date (a single-day campaign
-- is allowed). target_plays_per_day is an optional goal for Stage B's delivery
-- tracking; nothing reads it yet.
CREATE TABLE IF NOT EXISTS campaigns (
    id                   VARCHAR(64) PRIMARY KEY,
    workspace_id         VARCHAR(64) NOT NULL,
    playlist_id          VARCHAR(64),
    name                 VARCHAR(255) NOT NULL,
    description          TEXT,
    start_date           VARCHAR(10) NOT NULL,
    end_date             VARCHAR(10) NOT NULL,
    target_plays_per_day INT,
    created_by           VARCHAR(64),
    created_at           BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    updated_at           BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE SET NULL,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_campaigns_workspace ON campaigns(workspace_id, start_date);
CREATE INDEX idx_campaigns_playlist ON campaigns(playlist_id);

-- ===================== FIELD VISIT INSPECTIONS (Ref 43 Stage A) =====================
-- A technician's on-site visit to a device. Created when the visit starts
-- (status 'in_progress'), then patched with the collected details and marked
-- 'completed'. technician_user_id ON DELETE SET NULL: a removed user leaves the
-- visit history intact. device_id / workspace_id ON DELETE CASCADE: a visit has
-- no meaning without the device it inspected. workspace_id is denormalized from
-- the device at create time so field-visit queries are workspace-scoped without
-- a join (and so the row survives if the device is later re-homed - it records
-- where the visit happened).
--
-- visit_type / device_status are plain VARCHAR, NOT ENUM - same philosophy as
-- device_events.event_type and tickets.owner_category: the route validates
-- length only, so a new category needs no migration.
--
-- technical_metrics: a JSON snapshot of the device's most recent telemetry row
-- (battery / storage / wifi / uptime) taken automatically at visit-create time,
-- so the inspector's report captures the device's self-reported health at that
-- moment even after telemetry rows prune (~16-24h). NULL when the device has
-- never reported telemetry.
--
-- client_visit_uuid: OPTIONAL client-generated idempotency key. A field app that
-- retries a flaky "start visit" POST sends the same UUID both times; the UNIQUE
-- constraint (MySQL never collides NULLs, so callers that omit it are unaffected)
-- + the route's pre-check make the retry return the existing visit instead of
-- creating a duplicate. Exactly the pattern play_logs.session_id uses.
CREATE TABLE IF NOT EXISTS field_visits (
    id                 VARCHAR(64) PRIMARY KEY,
    device_id          VARCHAR(64) NOT NULL,
    workspace_id       VARCHAR(64) NOT NULL,
    technician_user_id VARCHAR(64),
    client_visit_uuid  VARCHAR(64) UNIQUE,
    visit_type         VARCHAR(50) NOT NULL,
    serial_number      VARCHAR(255),
    mac_address        VARCHAR(255),
    device_model       VARCHAR(255),
    sim_network_info   VARCHAR(255),
    device_status      VARCHAR(50),
    remarks            TEXT,
    technical_metrics  TEXT,
    status             VARCHAR(50) NOT NULL DEFAULT 'in_progress',
    created_at         BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    completed_at       BIGINT,
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (technician_user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_field_visits_workspace ON field_visits(workspace_id, created_at DESC);
CREATE INDEX idx_field_visits_device ON field_visits(device_id, created_at DESC);

-- One photo attached to a field visit. The picture is an encrypted file named after the
-- row's id (lib/photo-files.js). filepath is the photo's own file name: its extension says
-- what kind of picture it is.
-- latitude / longitude / gps_accuracy_meters are REQUIRED and range-validated by
-- the upload route (POST .../photos rejects the upload, not just warns, when
-- they are absent or out of range) - the columns are nullable only so a future
-- import path isn't boxed in, never because the API accepts a photo without a
-- fix. They and place_name are encrypted (lib/pii-fields.js). photo_category is freeform (nullable) - e.g. 'device_front', 'serial_label'.
--
-- place_name: human-readable location reverse-geocoded from lat/long via OSM
-- Nominatim (lib/reverse-geocode.js) right after upload, best-effort. NULL when
-- the lookup failed / timed out / is disabled - the photo still saves with its
-- coordinates. Off unless REVERSE_GEOCODE_ENABLED=true. Never blocks the upload (see routes/workspaces.js).
CREATE TABLE IF NOT EXISTS field_visit_photos (
    id                   VARCHAR(64) PRIMARY KEY,
    visit_id             VARCHAR(64) NOT NULL,
    filepath             VARCHAR(500) NOT NULL,
    latitude_enc             VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
    longitude_enc            VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
    gps_accuracy_meters_enc  VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
    photo_category       VARCHAR(100),
    place_name_enc       VARCHAR(1500) CHARACTER SET ascii COLLATE ascii_bin NULL,
    captured_at          BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    FOREIGN KEY (visit_id) REFERENCES field_visits(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_field_visit_photos_visit ON field_visit_photos(visit_id, captured_at DESC);

-- ===================== SCHEMA MIGRATIONS =====================

CREATE TABLE IF NOT EXISTS schema_migrations (
    id              VARCHAR(255) PRIMARY KEY,
    ran_at          BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET FOREIGN_KEY_CHECKS = 1;

const path = require("path");
const { parseAllowedHosts } = require("./lib/guarded-fetch");

// Data locations. Everything defaults to the in-repo layout, so existing installs
// (including production) are byte-for-byte unchanged when these are unset. Set
// DATA_DIR - or the individual *_PATH / *_DIR vars - to relocate state onto a
// mounted volume (used by the Docker image). UNSET resolves to exactly the legacy
// paths: server/db/remote_display.db, server/uploads/, server/certs/.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const uploadsDir = process.env.UPLOADS_DIR || path.join(DATA_DIR, "uploads");
const certsDir = process.env.CERTS_DIR || path.join(DATA_DIR, "certs");

// Background schedulers (see schedulersEnabled below). A narrow override, when set,
// wins for its own part; unset, it follows SCHEDULERS_ENABLED.
const schedulersEnabled = process.env.SCHEDULERS_ENABLED !== "false";
function schedulerOverride(name) {
  const v = process.env[name];
  return v != null && v !== "" ? v === "true" : schedulersEnabled;
}

// #146 billing: optional JSON override for the rate card (else the agreement defaults).
// Must be a non-empty array of {minScreens, rate}; anything malformed falls back to null.
function parseBillingRateTable(raw) {
  if (!raw) return null;
  try {
    const t = JSON.parse(raw);
    if (
      Array.isArray(t) &&
      t.length &&
      t.every(
        (r) => typeof r.minScreens === "number" && typeof r.rate === "number",
      )
    )
      return t;
  } catch (_) {
    /* fall through to defaults */
  }
  return null;
}

function parseSsoSessionHours(raw) {
  if (raw === undefined || String(raw).trim() === "") return 12;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 168) {
    throw new Error("SSO_SESSION_HOURS must be a number of hours from 0 to 168");
  }
  return n;
}

module.exports = {
  port: process.env.PORT || 5001,
  httpsPort: process.env.HTTPS_PORT || 3443,
  dataDir: DATA_DIR,
  // MySQL connection settings. mysqlSocketPath (MYSQL_SOCKET_PATH), when set,
  // connects via a local Unix socket instead of host/port (common on managed
  // MySQL installs) - mysql2 accepts socketPath instead of host/port in that case.

  mysqlHost: process.env.MYSQL_HOST || "localhost",
  mysqlPort: parseInt(process.env.MYSQL_PORT) || 3306,
  mysqlUser: process.env.MYSQL_USER || "beamos_user",
  mysqlPassword: process.env.MYSQL_PASSWORD || "",
  mysqlDatabase: process.env.MYSQL_DATABASE || "beamos",
  mysqlSocketPath: process.env.MYSQL_SOCKET_PATH || "",
  mysqlPoolSize: parseInt(process.env.MYSQL_POOL_SIZE) || 10,
  // Ref 2: verified TLS to MySQL. MYSQL_SSL is off (default) | verify-ca |
  // verify-full; MYSQL_SSL_CA is the CA PEM path. Validated (and refused at
  // boot when invalid) by lib/mysql-tls.js, not here.
  mysqlSsl: (process.env.MYSQL_SSL || "off").trim().toLowerCase(),
  mysqlSslCa: process.env.MYSQL_SSL_CA || "",
  // Seconds the startup schema statements may wait for a metadata lock (DDL) before
  // startup fails, instead of MySQL's default lock_wait_timeout of one year. Startup
  // connection only; integer > 0, default 60. Validated (and refused at boot when
  // invalid) by db/database.js initDb(), not here.
  bootLockWaitTimeoutS: process.env.BOOT_LOCK_WAIT_TIMEOUT_S,
  uploadsDir,
  contentDir: path.join(uploadsDir, "content"),
  // After a content file is replaced, how long the old file is kept before it is
  // deleted (ms; default 10 min, 0 = at once). Displays get the new file straight away;
  // this only covers a player that is still streaming or downloading the old one, or
  // that hasn't received the update yet. If the server restarts within this window the
  // old file is left on disk.
  contentReplaceGraceMs: /^\d+$/.test(process.env.CONTENT_REPLACE_GRACE_MS || "")
    ? parseInt(process.env.CONTENT_REPLACE_GRACE_MS, 10)
    : 10 * 60 * 1000,
  screenshotsDir: path.join(uploadsDir, "screenshots"),
  // Ref 43 (Field Visit Inspections): on-disk store for technician-uploaded
  // field-visit photos. Same pattern as contentDir/screenshotsDir - relocatable
  // via DATA_DIR / UPLOADS_DIR, created at boot in server.js.
  fieldVisitPhotosDir: path.join(uploadsDir, "field-visit-photos"),
  // Per-photo size ceiling for the field-visit photo upload. Unlike bulk content
  // (maxFileSize, effectively unlimited) a single inspection photo has no reason
  // to be large; a modern phone JPEG is ~2-8MB, so 25MB is generous headroom.
  fieldVisitPhotoMaxBytes:
    parseInt(process.env.FIELD_VISIT_PHOTO_MAX_BYTES) || 25 * 1024 * 1024,
  certsDir,
  frontendDir: path.join(__dirname, "..", "frontend"),
  // App-level heartbeat. Checker runs every heartbeatInterval and marks
  // devices offline if last_heartbeat is older than heartbeatTimeout.
  // Env override for self-hosters on slow/jittery networks (issue #3:
  // reporter found raising HEARTBEAT_TIMEOUT to 60s reduced false offlines).
  heartbeatInterval: parseInt(process.env.HEARTBEAT_INTERVAL) || 10000,
  heartbeatTimeout: parseInt(process.env.HEARTBEAT_TIMEOUT) || 45000,
  // How long the server holds commands/playlist-updates for a device that's
  // offline at emit time (ms). On reconnect within this window, queued events
  // are flushed in order. Past TTL they're dropped. See lib/command-queue.js.
  commandQueueTtlMs: parseInt(process.env.COMMAND_QUEUE_TTL_MS) || 30000,
  // Engine.IO transport-level ping/pong. Raised from Socket.IO defaults
  // (25000/20000) because TV WebKits (LG webOS, older Tizen) miss pongs
  // under decode load - tighter values cause spurious transport drops.
  // #148: faster half-open detection WITHOUT reintroducing that risk — we lower only the
  // PING INTERVAL (probe more often), keeping the deliberately-generous 30s pong TIMEOUT so a
  // decode-loaded TV WebKit still has the full window to answer. Detection = interval +
  // timeout = 45s (was 60s); the client inherits these via the handshake so BOTH ends detect
  // a dead peer ~25% sooner. Do NOT drop pingTimeout below ~30s (see the decode-load note).
  pingInterval: parseInt(process.env.PING_INTERVAL) || 15000,
  pingTimeout: parseInt(process.env.PING_TIMEOUT) || 30000,
  // #148 Item 4: TCP SO_KEEPALIVE idle delay — OS-level dead-peer probing independent of the
  // app ping, so a half-open TCP can't persist indefinitely.
  tcpKeepAliveMs: parseInt(process.env.TCP_KEEPALIVE_MS) || 20000,
  // maxFileSize: 500 * 1024 * 1024, // 500MB
  maxFileSize: Number.MAX_SAFE_INTEGER, // Effectively unlimited for BeamOS
  thumbnailWidth: 320,
  screenshotQuality: 70,
  // Ref 36: periodic live screen preview. A background sweep
  // (services/screenshot-scheduler.js) asks every currently-connected device for a
  // screenshot on this interval and persists the reply to the screenshots table
  // (unlike on-demand previews, which only stream to the dashboard, no disk write).
  // Configurable so it can be tuned later; set to 0 to disable the sweep entirely.
  screenshotPreviewIntervalMs:
    parseInt(process.env.SCREENSHOT_PREVIEW_INTERVAL_MS) || 5 * 60 * 1000,
  // Keep at most this many periodic screenshots per device (older ones pruned from
  // the table + disk after each new insert) so neither can grow unbounded. 0 = keep all.
  screenshotPreviewRetention:
    parseInt(process.env.SCREENSHOT_PREVIEW_RETENTION) || 12,
  // Ref 46: automated proof-of-play report digests (services/report-digest.js). The
  // sweep runs on this interval and checks whether a day/month boundary has passed
  // since the last send (watermark in app_settings) rather than sleeping until midnight.
  // Keep well under a day; hourly means a report goes out within ~1h of 00:00 UTC.
  // Lowered via env only for tests.
  reportDigestIntervalMs:
    parseInt(process.env.REPORT_DIGEST_INTERVAL_MS) || 60 * 60 * 1000,
  // Ref 49: device reconciliation report (services/reconciliation-report.js). Same
  // watermark-based sweep as the report digest - runs on this interval and checks
  // whether the configured number of days has elapsed since the last send
  // (watermark in app_settings). Lowered via env only for tests.
  reconciliationReportIntervalMs:
    parseInt(process.env.RECONCILIATION_REPORT_INTERVAL_MS) || 60 * 60 * 1000,
  // Ref 49: how often the reconciliation report fires, in DAYS. This is only the
  // env DEFAULT - the effective value is the app_settings key
  // `reconciliation_frequency_days`, admin-configurable to any integer >= 1.
  reconciliationFrequencyDays:
    parseInt(process.env.RECONCILIATION_FREQUENCY_DAYS) || 7,
  // Ref 49: a device that HAS reported before but whose last heartbeat is older
  // than this many days is "stale" (long-term abandonment, not a routine
  // connectivity blip - deliberately far longer than heartbeatTimeout / the
  // offline-detection window, which are seconds).
  reconciliationStaleAfterDays:
    parseInt(process.env.RECONCILIATION_STALE_AFTER_DAYS) || 14,
  // Ref 48: pending installation follow-up report (services/pending-installation-report.js).
  // Same watermark-based sweep as the reconciliation report - runs on this interval and
  // checks whether the configured number of days has elapsed since the last send
  // (watermark in app_settings). Lowered via env only for tests.
  pendingInstallationReportIntervalMs:
    parseInt(process.env.PENDING_INSTALLATION_REPORT_INTERVAL_MS) || 60 * 60 * 1000,
  // Ref 48: how often the pending-installation report fires, in DAYS. Only the env
  // DEFAULT - the effective value is the app_settings key
  // `pending_installation_report_frequency_days`, admin-configurable to any integer >= 1.
  pendingInstallationFrequencyDays:
    parseInt(process.env.PENDING_INSTALLATION_FREQUENCY_DAYS) || 7,
  // Ref 48: a registration code (routes/registration-codes.js) that is still 'unused'
  // this many days after it was generated - but not yet past its 30-day expiry - is a
  // "pending" installation worth chasing. A short grace period keeps a code cut an hour
  // ago out of the report; well short of the expiry so there is real time left to act.
  pendingInstallationGraceDays:
    parseInt(process.env.PENDING_INSTALLATION_GRACE_DAYS) || 3,
  // Ref 28 (Extensibility & integrations - a separate item from the Android
  // offline-resilience Ref 28): data-platform export (services/data-platform-export.js).
  // Lands gzipped NDJSON per workspace per domain in an S3-compatible bucket for
  // Snowflake / Databricks / dbt / Atlan. OFF unless explicitly "true" - most
  // self-hosted instances have no data platform to feed. `endpoint` is only for
  // non-AWS stores (MinIO, Cloudflare R2, ...); leave the access key pair unset on
  // AWS to use the SDK's default credential chain (instance role, etc.).
  // Where the public contact form's messages go. Empty: no form, and its API refuses.
  contactFormTo: (process.env.CONTACT_FORM_TO || '').trim(),
  dataPlatformExport: {
    enabled: process.env.DATA_PLATFORM_EXPORT_ENABLED === 'true',
    bucket: process.env.DATA_PLATFORM_S3_BUCKET || '',
    prefix: process.env.DATA_PLATFORM_S3_PREFIX || 'beamos/',
    region: process.env.DATA_PLATFORM_S3_REGION || 'us-east-1',
    endpoint: process.env.DATA_PLATFORM_S3_ENDPOINT || '',
    accessKeyId: process.env.DATA_PLATFORM_S3_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.DATA_PLATFORM_S3_SECRET_ACCESS_KEY || '',
    intervalMin: parseInt(process.env.DATA_PLATFORM_EXPORT_INTERVAL_MIN) || 60,
    userEmails: process.env.DATA_PLATFORM_EXPORT_USER_EMAILS === 'true', // created_by_email in tickets and sim_inventory
  },
  // SSL: drop your Cloudflare Origin cert + key in certs/ folder
  // or set env vars SSL_CERT and SSL_KEY to custom paths
  sslCert: process.env.SSL_CERT || path.join(certsDir, "cert.pem"),
  sslKey: process.env.SSL_KEY || path.join(certsDir, "key.pem"),
  // Auth
  jwtSecret:
    process.env.JWT_SECRET ||
    (() => {
      const secretFile = path.join(certsDir, ".jwt_secret");
      const fs = require("fs");
      if (fs.existsSync(secretFile))
        return fs.readFileSync(secretFile, "utf8").trim();
      const secret = require("crypto").randomBytes(64).toString("hex");
      try {
        fs.mkdirSync(path.dirname(secretFile), { recursive: true });
        fs.writeFileSync(secretFile, secret);
      } catch {}
      return secret;
    })(),
  jwtExpiry: "7d",
  // Ref 2 Stage 2: optional externally-supplied AES-256 key for lib/secretbox.js
  // (64 hex chars or base64 of 32 bytes), e.g. fetched from a KMS/HSM into the env
  // at container start. Unset = the existing jwtSecret-derived key (no change).
  dataEncryptionKey: process.env.DATA_ENCRYPTION_KEY || null,
  // Keys for personal data, as text. Read and checked by lib/pii-crypto.js; the server
  // refuses to start when they are wrong (lib/pii-key-check.js).
  piiEncryptionKeys: process.env.PII_ENCRYPTION_KEYS || "",
  piiActiveKeyId: process.env.PII_ACTIVE_KEY_ID || "",
  piiLookupKey: process.env.PII_LOOKUP_KEY || "",
  // Only for scripts/change-pii-lookup-key.js. The server ignores it.
  piiNewLookupKey: process.env.PII_NEW_LOOKUP_KEY || "",
  // Sign in with Google (lib/google-oauth.js). All three are needed: the OAuth client's
  // ID and secret, and this server's callback address as registered with Google
  // (https://<your address>/api/auth/google/callback). Otherwise the button is hidden.
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  googleRedirectUri: process.env.GOOGLE_REDIRECT_URI || "",
  // Microsoft OAuth - set these in env or here
  microsoftClientId: process.env.MICROSOFT_CLIENT_ID || "",
  microsoftTenantId: process.env.MICROSOFT_TENANT_ID || "common",
  // Stripe (optional - for paid subscriptions)
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  // Microsoft Graph email sender (services/email.js). Required for actual
  // delivery; absent values short-circuit to a stdout fallback for local dev.
  graphTenantId: process.env.GRAPH_TENANT_ID || "",
  graphClientId: process.env.GRAPH_CLIENT_ID || "",
  graphClientSecret: process.env.GRAPH_CLIENT_SECRET || "",
  graphSenderEmail: process.env.GRAPH_SENDER_EMAIL || "",
  graphSenderName: process.env.GRAPH_SENDER_NAME || "BeamOS",
  // Dev safety net: comma-separated allow-list of recipient emails. When set,
  // sends to any address NOT in the list are suppressed (logged but not posted
  // to Graph). Intended for local dev that pulls fresh prod DB copies - keeps
  // us from accidentally emailing real prod users. UNSET on prod systemd unit.
  graphDevRestrictTo: process.env.GRAPH_DEV_RESTRICT_TO || "",
  // Ref 9: Entra ID Service Principal (OAuth 2.0 client credentials) auth for
  // machine-to-machine API access - a SEPARATE app registration from the Graph
  // one above (see docs/entra-auth.md for why). entraTenantId pins which Entra
  // tenant's issuer/JWKS this server trusts; entraApiClientId is THIS app
  // registration's own Application (client) ID, which incoming tokens must
  // carry as their `aud` claim. Both empty = Entra auth disabled entirely
  // (middleware/entraToken.js refuses every request rather than validating
  // against an unset tenant/audience).
  entraTenantId: process.env.ENTRA_TENANT_ID || "",
  entraApiClientId: process.env.ENTRA_API_CLIENT_ID || "",
  // Ref 5: ssoTenantId gates the human "Sign in with Microsoft" login
  // (routes/auth.js POST /microsoft). Set -> that login requires a real OIDC
  // id_token signed by THIS tenant with aud === microsoftClientId (validated by
  // middleware/entraToken.js verifyEntraIdToken). Empty -> the pre-Ref-5
  // access-token + Graph /me flow runs completely unchanged (no tenant restriction).
  // DELIBERATELY SEPARATE from entraTenantId above, with NO fallback to it: if the
  // SSO restriction keyed off ENTRA_TENANT_ID, any deployment that had already set
  // it purely for Ref 9's machine-to-machine API auth would have its human login
  // silently switched to id_token-only / single-tenant mode on upgrade - locking out
  // personal and other-tenant Microsoft accounts and any not-yet-reloaded browser
  // still sending only an access_token. Each feature is opted into on its own.
  ssoTenantId: process.env.SSO_TENANT_ID || "",
  // Ref 7: Entra role changes apply at the next Microsoft sign-in, so this is the longest a
  // removed role can linger. Hours a tenant-verified Microsoft session lasts, counted from
  // sign-in (switching workspace doesn't extend it). 0 = the normal session length.
  ssoSessionHours: parseSsoSessionHours(process.env.SSO_SESSION_HOURS),
  // entraRequireMfa additionally requires the id_token's `amr` claim to contain
  // "mfa" (only meaningful when ssoTenantId is set). Default off.
  entraRequireMfa: ["true", "1"].includes(
    String(process.env.ENTRA_REQUIRE_MFA || "").toLowerCase(),
  ),
  // Ref 8: organization_members.role given to a user CREATED (or adopted) by SCIM
  // provisioning (routes/scim.js). Must be one of the org role vocabulary
  // (routes/organizations.js ORG_ROLES: org_owner / org_admin / field_technician);
  // an invalid value falls back to the default with a boot-time warning. Default is
  // the least-privileged real org role: field_technician resolves to viewer-level
  // access in the org's workspaces (lib/tenancy.js) plus field-visit logging -
  // org_admin would hand every provisioned employee admin over the whole org.
  scimDefaultOrgRole: process.env.SCIM_DEFAULT_ORG_ROLE || "field_technician",
  // Hosts on a private network that the AI settings may use, for a local AI server
  // (lib/guarded-fetch.js). Empty = public addresses only.
  aiAllowedPrivateHosts: parseAllowedHosts(process.env.AI_ALLOWED_PRIVATE_HOSTS, (n) =>
    console.warn(`[config] AI_ALLOWED_PRIVATE_HOSTS: entry ${n} is not a host or host:port, ignored`)),
  // Self-hosted mode: if true, first user gets enterprise plan and no billing
  // selfHosted: process.env.SELF_HOSTED === "true",
  selfHosted: true, // Permanently hardcoded for BeamOS - not dependent on env var
  // #116: opt-in UI gate. When true, hides the Subscription nav item + billing view
  // and bounces #/billing to the dashboard. Default off, so existing deployments are
  // unchanged. UI-only — /api/subscription/* stays in place (internal usage reads).
  hideBilling: process.env.HIDE_BILLING === "true",
  // Disable public registration (OAuth auto-signup is also blocked when set).
  // First-user setup is still allowed so a fresh install can be initialized.
  disableRegistration: ["true", "1"].includes(
    String(process.env.DISABLE_REGISTRATION || "").toLowerCase(),
  ),
  // Sign-in with a mobile number and a one-time code (lib/otp.js). OTP_SENDER names the
  // sender (lib/otp-senders.js); unset = off. "dummy" sends nothing and is for testing:
  // the server refuses to start with it when NODE_ENV=production.
  otpSender: String(process.env.OTP_SENDER || "").trim().toLowerCase(),
  otpDummyCode: String(process.env.OTP_DUMMY_CODE || "").trim(),
  otpDummyNumbers: process.env.OTP_DUMMY_NUMBERS || "",
  // Redirect / -> /app instead of serving the marketing landing page.
  // For self-hosted internal deployments that don't want the public homepage.
  disableHomepage: ["true", "1"].includes(
    String(process.env.DISABLE_HOMEPAGE || "").toLowerCase(),
  ),
  // Issue #12: auto-create a personal org + Default workspace for self-service
  // signups (public register + OAuth). Defaults TRUE so single-tenant and the
  // hosted self-service flow are unaffected; set AUTO_CREATE_ORG_ON_SIGNUP=false
  // on MSP-style deployments where an admin/operator assigns users to existing
  // orgs after signup instead.
  autoCreateOrgOnSignup: !["false", "0"].includes(
    String(process.env.AUTO_CREATE_ORG_ON_SIGNUP || "").toLowerCase(),
  ),

  // Ref 17 (audit-log compliance): how many days of activity_log history to keep.
  // pruneActivityLog() deletes rows older than this; it runs ONLY on the manual
  // admin action DELETE /api/activity/prune — there is no scheduled/cron caller.
  // The RFP mandates at least one year of audit retention, so 365 is both the
  // default and an enforced floor: a lower AUDIT_LOG_RETENTION_DAYS is clamped up.
  auditLogRetentionDays: Math.max(
    365,
    parseInt(process.env.AUDIT_LOG_RETENTION_DAYS) || 365,
  ),

  // #142 event-loop lag telemetry (services/loop-lag.js). perf_hooks
  // monitorEventLoopDelay is C++-backed, so continuous sampling is cheap. Each
  // window's p99 is persisted to event_loop_lag (bounded: indexed + pruned from
  // day one) and drives the banded load level the reconnect throttle reads.
  lagSampleIntervalMs: parseInt(process.env.LAG_SAMPLE_INTERVAL_MS) || 1000,
  lagResolutionMs: parseInt(process.env.LAG_RESOLUTION_MS) || 20,
  lagTelemetryRetentionDays:
    parseFloat(process.env.LAG_TELEMETRY_RETENTION_DAYS) || 3,
  lagPruneIntervalMs: parseInt(process.env.LAG_PRUNE_INTERVAL_MS) || 3600000,
  // Banded load levels from the window p99 (ms). Asymmetric by design: a band is
  // entered immediately when its up-threshold is crossed (tighten fast), but
  // released only one step at a time after lagReleaseSamples consecutive samples
  // fall below a deadband (release slow), so small fluctuations don't flap it.
  // Bands ONLY scale how hard an already-flagged device is throttled; a healthy
  // device is never gated by global lag.
  lagElevatedMs: parseInt(process.env.LAG_ELEVATED_MS) || 100,
  lagCriticalMs: parseInt(process.env.LAG_CRITICAL_MS) || 250,
  lagReleaseSamples: parseInt(process.env.LAG_RELEASE_SAMPLES) || 5,

  // #142 load-aware per-device reconnect throttle (lib/reconnect-throttle.js).
  // The verdict of WHO is misbehaving is ALWAYS per-device (keyed on device_id):
  // a device is flagged only when it exceeds reconnectBaseMax genuine reconnects
  // per reconnectWindowMs. Global lag never flags a healthy device — the lag band
  // only MULTIPLIES how hard an already-flagged device is backed off.
  reconnectWindowMs: parseInt(process.env.RECONNECT_WINDOW_MS) || 10000,
  reconnectBaseMax: parseInt(process.env.RECONNECT_BASE_MAX) || 5,
  // Absolute per-device ceiling, independent of band AND of warm-up: no device may
  // exceed this many reconnects/window no matter what the adaptive logic computes,
  // so a slow-ramp attacker can't train its way through.
  reconnectHardCeiling: parseInt(process.env.RECONNECT_HARD_CEILING) || 20,
  // Server-enforced backoff for a flagged device: baseBackoff * 2^(level-1) * band
  // multiplier, capped at maxBackoff. Level escalates while it keeps storming
  // (tighten fast) and decays one step per reconnectReleaseMs of calm (release slow).
  reconnectBaseBackoffMs:
    parseInt(process.env.RECONNECT_BASE_BACKOFF_MS) || 1000,
  reconnectMaxBackoffMs:
    parseInt(process.env.RECONNECT_MAX_BACKOFF_MS) || 60000,
  reconnectMaxLevel: parseInt(process.env.RECONNECT_MAX_LEVEL) || 10,
  reconnectReleaseMs: parseInt(process.env.RECONNECT_RELEASE_MS) || 30000,
  // #146 evict idle reconnect-throttle buckets so per-device state can't grow
  // unbounded over churned device_ids (the sweep ota-breaker has but the #142
  // throttle lacked). A device quiet this long has its bucket dropped.
  reconnectIdleResetMs:
    parseInt(process.env.RECONNECT_IDLE_RESET_MS) || 60 * 60 * 1000,
  // #146 hardening — SUSTAINED flap limiter (lib/flap-limiter.js). The #142 burst
  // throttle trips at reconnectBaseMax/reconnectWindowMs (5/10s) — a device flapping
  // every 3-5s does ~2-3/10s and passes clean, yet each cycle is an expensive
  // register+playlist build+acks and one status_log row. This SEPARATE limiter catches
  // sustained flapping over a long window. Keyed via the identity fallback chain
  // (device_id -> fingerprint -> device_token -> ONE global anon bucket), NEVER IP
  // (SNAT collapses the fleet into one key). In-memory (persists now that Item A ends
  // the restart loop); bounded by an idle sweep + the single anon bucket.
  flapLimiterEnabled: process.env.FLAP_LIMITER_ENABLED !== "false", // #146 P1.3 kill switch
  connectRateWindowMs: parseInt(process.env.CONNECT_RATE_WINDOW_MS) || 300000, // 5 min
  connectRateMax: parseInt(process.env.CONNECT_RATE_MAX) || 20, // per identity per window
  connectRateAnonMax: parseInt(process.env.CONNECT_RATE_ANON_MAX) || 60, // the shared global anon bucket, higher (collective)
  connectRateCooldownMs:
    parseInt(process.env.CONNECT_RATE_COOLDOWN_MS) || 60000, // refuse window after a trip
  connectRateIdleMs: parseInt(process.env.CONNECT_RATE_IDLE_MS) || 2 * 300000, // sweep buckets idle this long
  // after this many trips within a window the identity is auto-quarantined — an
  // IN-MEMORY, TIME-LIMITED refusal (NOT a DB block; the devices.blocked column is only
  // ever written by an operator). Self-heals after connectRateQuarantineMs. 0 = off.
  connectRateQuarantineTrips:
    parseInt(process.env.CONNECT_RATE_QUARANTINE_TRIPS) || 5,
  connectRateQuarantineMs:
    parseInt(process.env.CONNECT_RATE_QUARANTINE_MS) || 30 * 60 * 1000,
  // Cold start: for this long after process start, lag is high while the whole
  // fleet reconnects at once. Treat leniently — force the 'normal' band and apply
  // only the hard ceiling (no rate-band throttle) so a deploy can't throttle
  // healthy screens. Throttle state is in-memory and resets on restart.
  reconnectWarmupMs: parseInt(process.env.RECONNECT_WARMUP_MS) || 30000,
  // #148 patch2: per-device session-settle debounce window. A device opening duplicate/rapid
  // sockets within this window keeps its LIVE incumbent and the duplicate is soft-refused, so
  // it converges on one connection and stays online (closes the reconnect-throttle warm-up
  // gap). Warm-up-independent. ~2-3s: long enough to swallow a burst, short enough that a
  // genuine move (after the incumbent is gone / the window passes) is accepted within seconds.
  sessionSettleWindowMs: parseInt(process.env.SESSION_SETTLE_WINDOW_MS) || 2500,
  reconnectBandElevatedMult:
    parseFloat(process.env.RECONNECT_BAND_ELEVATED_MULT) || 2,
  reconnectBandCriticalMult:
    parseFloat(process.env.RECONNECT_BAND_CRITICAL_MULT) || 4,

  // #142 device_status_log retention. A GLOBAL scheduled sweep (pruneStatusLog in
  // db/database.js, run on startup + the heartbeat interval) deletes rows older
  // than this across ALL devices — covering what the per-device insert-time prune
  // in deviceSocket.js misses: removed/idle devices that never insert again, and
  // the heartbeat.js offline_timeout insert that bypasses logDeviceStatus. Default
  // is LOWER than the old hardcoded 7 days (the reporter's bloat happened under 7d);
  // 2-3 days is plenty for the dashboard's 24h uptime view + diagnostics.
  statusLogRetentionDays:
    parseFloat(process.env.STATUS_LOG_RETENTION_DAYS) || 3,
  // #146 HARD per-device row-count ceiling on device_status_log, enforced by the
  // global sweep alongside the age delete above. Age-based retention can't bound a
  // write storm (rows are all younger than the window), so a reconnect storm grew
  // the table to 1.1M. This cap keeps only the newest N transitions per device, so
  // the table is bounded by (devices * N) REGARDLESS of churn — and the very first
  // sweep trims the existing backlog (table healthy now, not in retentionDays).
  statusLogMaxRowsPerDevice:
    parseInt(process.env.STATUS_LOG_MAX_ROWS_PER_DEVICE) || 500,
  // #146 hardening: max rows any single synchronous maintenance DELETE may touch. All
  // table-growth sweeps (status_log, play_logs, provisioning cascade, event_loop_lag,
  // telemetry) delete in batches of this size, yielding to the event loop between
  // batches, so no sweep can block the loop regardless of table size. Keep well under
  // the ~50ms invariant per batch.
  statusLogPruneBatch: parseInt(process.env.STATUS_LOG_PRUNE_BATCH) || 2000,
  // #146 P1.3 kill switch: when false, interval maintenance runs regardless of loop-lag
  // band (disables the band-gate that skips maintenance while loaded). Startup prune is
  // never band-gated regardless.
  maintenanceBandGateEnabled:
    process.env.MAINTENANCE_BAND_GATE_ENABLED !== "false",
  // #146 hardening (Item C) — /download/apk GLOBAL guards (NOT per-IP; SNAT collapses
  // the fleet to one IP). Concurrency + rate caps + critical-band shed protect the loop
  // and IO from a download flood; the aggregate counter makes a flood VISIBLE (the old
  // per-IP-per-10min log throttle hid it under SNAT).
  otaDownloadGuardEnabled: process.env.OTA_DOWNLOAD_GUARD_ENABLED !== "false", // #146 P1.3 kill switch
  otaDownloadMaxConcurrent:
    parseInt(process.env.OTA_DOWNLOAD_MAX_CONCURRENT) || 10,
  otaDownloadMaxPerWindow:
    parseInt(process.env.OTA_DOWNLOAD_MAX_PER_WINDOW) || 120,
  otaDownloadWindowMs: parseInt(process.env.OTA_DOWNLOAD_WINDOW_MS) || 60000,
  otaApkRefreshMs: parseInt(process.env.OTA_APK_REFRESH_MS) || 60000,
  // #146 observability: rolling window for the /api/status.debug throughput counters, so
  // "lastWindow" is comparable across subsystems.
  debugStatsWindowMs: parseInt(process.env.DEBUG_STATS_WINDOW_MS) || 60000,
  // #146: env DEFAULT for the /api/status debug block; a persisted app_settings value
  // (admin toggle) overrides this once set. Default on (matches prior behavior).
  statusDebugEnabled: process.env.STATUS_DEBUG_ENABLED !== "false",
  // Background schedulers started in server.js boot() (reports, escalations, alerts,
  // digests, screenshot sweep, ...) plus the heartbeat checker's maintenance sweeps.
  // Default on; SCHEDULERS_ENABLED=false turns them off (tests' spawned servers, so a
  // test boot can't email, move report watermarks or prune rows it didn't create).
  schedulersEnabled,
  // Narrow overrides (default: follow schedulersEnabled), so a test can turn on just the
  // part it exercises: SCREENSHOT_SCHEDULER_ENABLED for the Ref 36 screenshot sweep,
  // HEARTBEAT_MAINTENANCE_ENABLED for the heartbeat startup prune + maintenance sweeps.
  screenshotSchedulerEnabled: schedulerOverride("SCREENSHOT_SCHEDULER_ENABLED"),
  heartbeatMaintenanceEnabled: schedulerOverride("HEARTBEAT_MAINTENANCE_ENABLED"),

  // Ref 51 (SLA Dashboard, Stage 1): env DEFAULTS for the platform-wide SLA
  // targets. A persisted app_settings value (admin toggle) overrides these once
  // set - see lib/app-settings.getNum() and routes/dashboard-reports.js
  // GET /sla-overview. Platform-wide on purpose (not per-workspace).
  slaUptimeTargetPct:
    parseFloat(process.env.SLA_UPTIME_TARGET_PCT) || 99.0,
  slaEscalationThresholdHours:
    parseFloat(process.env.SLA_ESCALATION_THRESHOLD_HOURS) || 4,
  // Phase 4 Stage C: ticket response-time targets (HOURS), per priority. A
  // persisted app_settings value (ticket_sla_hours_<priority>) overrides these
  // once set - see lib/ticket-sla.js. An OPEN / IN_PROGRESS ticket older than
  // its priority's target is "breached"; in the final 50% of the budget,
  // "due_today"; otherwise "within_sla".
  ticketSlaHoursHigh:
    parseFloat(process.env.TICKET_SLA_HOURS_HIGH) || 4,
  ticketSlaHoursMedium:
    parseFloat(process.env.TICKET_SLA_HOURS_MEDIUM) || 24,
  ticketSlaHoursLow:
    parseFloat(process.env.TICKET_SLA_HOURS_LOW) || 72,
  // Ref 51 Stage 2: the long-term outage recorder (services/outage-history.js).
  // Must run comfortably more often than statusLogRetentionDays so no outage's
  // status-log rows age out between two sweeps — every 30 min vs a 3-day window
  // is a ~144x margin. Lowered via env only for tests.
  outageHistoryIntervalMs:
    parseInt(process.env.OUTAGE_HISTORY_INTERVAL_MS) || 30 * 60 * 1000,
  // outage_history retention, mirroring device_usage_daily's ~400 days. One row
  // per outage on a low-write table; pruned chunked by the same service.
  outageHistoryRetentionDays:
    parseInt(process.env.OUTAGE_HISTORY_RETENTION_DAYS) || 400,
  // Ref 51 Step 2+3: SLA breach escalation emails (services/outage-escalation.js).
  // Sweeps for ONGOING outages past sla_escalation_threshold_hours and emails the
  // workspace_admin(s) once per incident (outage_escalations table dedupes).
  // Lowered via env only for tests.
  outageEscalationIntervalMs:
    parseInt(process.env.OUTAGE_ESCALATION_INTERVAL_MS) || 15 * 60 * 1000,
  // Ref 58: ticket response-time SLA escalation emails (services/ticket-escalation.js).
  // Sweeps OPEN/IN_PROGRESS tickets for response_status='breached' (lib/ticket-sla.js)
  // and emails the workspace_admin(s) once per ticket, ever (ticket_escalations table
  // dedupes on ticket_id). Same cadence as outage-escalation - lowered via env only
  // for tests.
  ticketEscalationIntervalMs:
    parseInt(process.env.TICKET_ESCALATION_INTERVAL_MS) || 15 * 60 * 1000,
  // Ref 52: warranty-expiry alert sweep (services/warranty-alert.js). Same
  // shape as outage-escalation's interval - the condition is date-based (no
  // minute-level resolution needed), so this can run far less often than the
  // offline-alert tick while still catching every device within a day of it
  // crossing the threshold. Lowered via env only for tests.
  warrantyAlertIntervalMs:
    parseInt(process.env.WARRANTY_ALERT_INTERVAL_MS) || 60 * 60 * 1000,
  // Ref 52: how many days before devices.warranty_expiry_date the alert fires.
  warrantyAlertDaysBefore:
    parseInt(process.env.WARRANTY_ALERT_DAYS_BEFORE) || 30,
  // Absolute base URL for links in outbound email (e.g. the device page a breach
  // alert points to). Unset -> a root-relative path is used instead (still
  // meaningful to a recipient who knows their instance host).
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, ""),

  // Ref 43 (Field Visit Inspections): default country calling code that the
  // field-technician OTP login (lib/field-phone.js) prepends to a phone number
  // typed WITHOUT a "+" / country code. Digits only, no "+". Defaults to "91"
  // (India) - this is an India-facing tool. NOTE: the client mirror
  // (frontend/field-tech-src/src/lib/phone.js) hard-codes the same default
  // because it can't read server env; retarget both together.
  fieldAuthDefaultCC: (process.env.FIELD_AUTH_DEFAULT_CC || "91").replace(/\D/g, ""),

  // Ref 43: reverse-geocode a field-visit photo's GPS fix into a human place
  // name (lib/reverse-geocode.js), best-effort after upload. Uses OSM Nominatim
  // (same ecosystem as the "View location" links). OFF by default: it sends where the
  // technician was to that service. REVERSE_GEOCODE_ENABLED=true turns it on. NOMINATIM_URL can point at
  // a self-hosted instance. Nominatim's usage policy requires an identifying
  // User-Agent and <=1 req/s - both enforced in the lib.
  reverseGeocodeEnabled: process.env.REVERSE_GEOCODE_ENABLED === "true",
  nominatimUrl:
    process.env.NOMINATIM_URL || "https://nominatim.openstreetmap.org/reverse",
  nominatimUserAgent:
    process.env.NOMINATIM_USER_AGENT || "BeamOS-FieldVisits/1.0",
  nominatimTimeoutMs: parseInt(process.env.NOMINATIM_TIMEOUT_MS) || 4000,

  // Phase 2 Stage A — device audit trail (lib/device-audit.js).
  // Thresholds for the ON-READ Wi-Fi / storage "crossed below" events derived
  // from consecutive device_telemetry rows. weakWifiRssiDbm matches the weak-
  // signal cutoff used everywhere else (frontend isWeakSignal, the dashboard
  // devices filter); lowStorageFreeMb matches the existing low-storage cutoff.
  weakWifiRssiDbm: parseInt(process.env.WEAK_WIFI_RSSI_DBM) || -75,
  lowStorageFreeMb: parseInt(process.env.LOW_STORAGE_FREE_MB) || 500,
  // Per-device row cap on device_events (device-writable via device:report-event).
  // Enforced insert-time — same "bounded from day one" discipline as
  // device_telemetry's 6000-row cap; no separate sweep needed.
  deviceEventsMaxPerDevice:
    parseInt(process.env.DEVICE_EVENTS_MAX_PER_DEVICE) || 500,

  // #146 BILLING — usage metering per the ByteTinker–Bold Media distribution agreement.
  // This is the contractual system-of-record; the DEFAULTS BELOW ARE THE AGREEMENT. Change
  // them only if the contract changes. Single GLOBAL rate card for now — per-tenant rate
  // cards are a future concern (would key the table by workspace/org).
  billing: {
    // ASD (Active Screen-Day) denominator = a "standard 8-hour day" → 8*3600 = 28800s.
    hoursPerDay: parseInt(process.env.BILLING_HOURS_PER_DAY) || 8,
    // FLAT (not marginal) tier: the single rate whose minScreens is the greatest ≤ the
    // month's total Billable Screens applies to ALL of them. Ascending by minScreens.
    rateTable: parseBillingRateTable(process.env.BILLING_RATE_TABLE) || [
      { minScreens: 1, rate: 1.5 },
      { minScreens: 500, rate: 1.25 },
      { minScreens: 1000, rate: 1.0 },
    ],
    // device_usage_daily is tiny (1 row/device/day) and retained long; pruned (chunked)
    // beyond this so it can never bloat-then-freeze.
    usageRetentionDays:
      parseInt(process.env.BILLING_USAGE_RETENTION_DAYS) || 400,
    // Accumulator: UPSERT chunk size per transaction (chunked so a huge fleet can't block
    // the loop), and the max seconds credited per accrual tick — a stall/restart guard so a
    // long gap between ticks can't inject a bogus large credit (default 30s = 3× the 10s tick).
    accrualBatch: parseInt(process.env.BILLING_ACCRUAL_BATCH) || 2000,
    accrualCapSeconds: parseInt(process.env.BILLING_ACCRUAL_CAP_SECONDS) || 30,
  },
  // #146 Item E — coalescing log flush + batched event_loop_lag telemetry.
  logCoalesceFlushMs: parseInt(process.env.LOG_COALESCE_FLUSH_MS) || 30000,
  lagFlushMs: parseInt(process.env.LAG_FLUSH_MS) || 10000,
  lagBufferMax: parseInt(process.env.LAG_BUFFER_MAX) || 2000,

  // Off-main-thread WAL checkpointer (db/wal-checkpointer). SQLite's default
  // wal_autocheckpoint (1000 pages) runs a SYNCHRONOUS, fsync-heavy checkpoint inline
  // on whichever write trips it — on slow storage that blocks the event loop ~600-750ms
  // on a regular ~60s beat (the periodic p99 spike). We set wal_autocheckpoint=0 on the
  // MAIN connection and checkpoint from a worker_threads worker instead.
  // Interval: at a typical ~4MB/60s write rate the WAL grows ~1MB between runs — well under
  // the old 4MB inline threshold — so each PASSIVE (and any rare escalation TRUNCATE) is
  // cheap, while PASSIVE still reclaims frames promptly. 15s balances small-WAL vs worker load.
  walCheckpointIntervalMs:
    parseInt(process.env.WAL_CHECKPOINT_INTERVAL_MS) || 15000,
  // Starvation bound: PASSIVE skips frames held by active readers/writers, so under
  // continuous writes it can perpetually under-checkpoint and the WAL grows unbounded. If the
  // -wal file exceeds this high-water mark, the worker escalates to a (blocking) TRUNCATE.
  walCheckpointHighWaterMB:
    parseInt(process.env.WAL_CHECKPOINT_HIGH_WATER_MB) || 16,
  // ...or escalate if the WAL grew across this many consecutive PASSIVE runs (PASSIVE not
  // keeping up even below the high-water). Belt-and-suspenders with the MB bound above.
  walCheckpointStarvationRuns:
    parseInt(process.env.WAL_CHECKPOINT_STARVATION_RUNS) || 3,
  // Worker-death handling: with autocheckpoint=0 a dead worker means nothing checkpoints and
  // the WAL grows until the disk fills. An unexpectedly-dead worker is respawned up to
  // RespawnMax times per RespawnWindowMs (with a small backoff); if that's exhausted we
  // re-arm a conservative inline autocheckpoint of FallbackPages on the main connection
  // (degraded-but-safe: occasional inline stall beats unbounded WAL growth).
  walCheckpointRespawnMax:
    parseInt(process.env.WAL_CHECKPOINT_RESPAWN_MAX) || 5,
  walCheckpointRespawnWindowMs:
    parseInt(process.env.WAL_CHECKPOINT_RESPAWN_WINDOW_MS) || 60000,
  walCheckpointRespawnBackoffMs:
    parseInt(process.env.WAL_CHECKPOINT_RESPAWN_BACKOFF_MS) || 1000,
  walCheckpointFallbackPages:
    parseInt(process.env.WAL_CHECKPOINT_FALLBACK_PAGES) || 1000,
  // #146 device_status_log write batching (lib/status-log-writer.js). Status
  // transitions are buffered and coalesced to the NET state per device per flush,
  // so a flapping device writes ~1 row/flush instead of a row per transition —
  // breaking the storm -> table-growth -> slow-writes -> more-lag feedback loop.
  statusLogFlushMs: parseInt(process.env.STATUS_LOG_FLUSH_MS) || 1000,

  // Graceful shutdown (server.js): how long to wait for pending audit writes
  // (services/activity.js drainActivity) before closing the DB pool. The whole
  // shutdown is capped at this + 5s, so a stuck drain can't hang a deploy.
  shutdownAuditDrainMs: parseInt(process.env.SHUTDOWN_AUDIT_DRAIN_MS) || 10000,

  // #142 content-ack dedup window (deviceSocket.js). A device (esp. older apps)
  // can spam "content <id>: ready" for the same item; suppress identical
  // (device_id, content_id, status) reports within this window. A status CHANGE
  // has a different key and passes immediately. In-memory; resets on restart.
  contentAckDedupMs: parseInt(process.env.CONTENT_ACK_DEDUP_MS) || 10000,

  // #143 content-ack RATE budget (lib/content-ack-limiter.js), layered on top of the
  // dedup above. Caps TOTAL acks per device per window REGARDLESS of differing
  // content_id — the flood the dedup misses (a device cycling 2-4 ids makes every
  // ack look unique, so dedup never fires, yet aggregate volume blocks the loop).
  // TUNING GUESSES — validate against Bold's real fleet. Legit playlist cadence is
  // roughly <=1 ack/s/device; the flood is many/s. 20 per 10s (=2/s) sits above
  // legit and below the flood. Easy to retune via env.
  contentAckMaxPerWindow:
    parseInt(process.env.CONTENT_ACK_MAX_PER_WINDOW) || 20,
  contentAckRateWindowMs:
    parseInt(process.env.CONTENT_ACK_RATE_WINDOW_MS) || 10000,

  // #143 fingerprint-reclaim liveness. A reinstalled app (same fingerprint, no
  // device_id, has pairing_code) may reclaim its old device's identity once that
  // device is gone by RUNTIME signals: no live socket AND last heartbeat older than
  // this settle window. Previously an effective 24h calendar grace treated a device
  // merely offline <24h as "active", so a legitimately-gone device (liveConn=false,
  // status=offline, stale heartbeat) could never reclaim and retried every ~2s,
  // flooding logs (Bold beta1). Settle = the max reclaim wait; keep it comfortably
  // above heartbeatTimeout (45s) so a brief blip isn't mistaken for "gone".
  // SECURITY TRADEOFF: this also shortens the anti-(fingerprint-theft) window from
  // 24h — raise it to re-tighten, at the cost of reinstall latency. Tuning guess.
  reclaimSettleSeconds: parseInt(process.env.RECLAIM_SETTLE_SECONDS) || 300,
  // #143 throttle the reclaim-deferred log to once per device per window, so a
  // retrying/stuck device can't flood stdout (same discipline as the content-ack shed log).
  reclaimRejectLogWindowMs:
    parseInt(process.env.RECLAIM_REJECT_LOG_WINDOW_MS) || 60000,
};

// Startup-stage lines ("[boot] ..." here, "[db] ..." in db/database.js initDb) so a slow
// or stalled startup shows where it is. Times are ms since process start (performance.now()).
console.log(`[boot] pid ${process.pid} starting (node ${process.version})`);
const express = require("express");
const http = require("http");
const https = require("https");
const { Server } = require("socket.io");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const config = require("./config");
const VERSION = require("./version");
const { asyncHandler } = require("./lib/async-handler");
const { loggable } = require("./lib/pii-fields");
const { pathForLog } = require("./lib/mask");
const portConflict = require("./lib/port-conflict");

// #114: last-resort crash safety net. A constraint violation (e.g. an FK write) inside
// a socket.io handler with no local try/catch propagates to uncaughtException; Node's
// default then prints a bare message and exits with NO stack — which is exactly why
// #114's "FOREIGN KEY constraint failed" couldn't be root-caused. This handler logs the
// FULL STACK (the file:line of the offending write) then exits(1) so systemd restarts a
// fresh process. It is NOT catch-and-continue: after an uncaught throw the process state
// is undefined, so we never keep serving. Registered before everything else so it's in
// place during startup too. (Verified: uncaughtException does catch a synchronous
// socket.io-handler throw.)
//
// status-log-writer.flush() and db.close() are async (mysql2/promise) - unlike the old
// synchronous better-sqlite3 close, we have to actually await them or they never run
// before process.exit(). A short timeout guard caps how long a hung MySQL connection can
// delay the exit, so the crash-restart path can't itself hang.
async function logFatalAndExit(kind, err) {
  try {
    const e =
      err instanceof Error
        ? err
        : new Error("Non-error thrown: " + require("util").inspect(err));
    const safe = loggable(e);
    process.stderr.write(
      `\n[FATAL ${kind}] ${new Date().toISOString()}\n${safe.stack || safe.message || safe}\n`,
    );
  } catch (_) {
    /* the death handler must never throw */
  }
  const cleanup = (async () => {
    try {
      await require("./lib/status-log-writer").flush();
    } catch (_) {
      /* #146 best-effort: drain buffered audit rows before close */
    }
    try {
      await require("./db/database").db.close();
    } catch (_) {
      /* best-effort pool drain */
    }
  })();
  try {
    await Promise.race([cleanup, new Promise((r) => setTimeout(r, 3000))]);
  } catch (_) {}
  process.exit(1);
}
process.on("uncaughtException", (err) => {
  logFatalAndExit("uncaughtException", err);
});
process.on("unhandledRejection", (reason) => {
  logFatalAndExit("unhandledRejection", reason);
});

// Ensure upload directories exist
[config.contentDir, config.screenshotsDir, config.fieldVisitPhotosDir].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const app = express();
const { trustedProxies } = require("./config/cloudflareIps");
const { getClientIp } = require("./services/activity");
// Trust loopback / link-local / unique-local (local dev, LAN reverse proxies)
// and Cloudflare's published edge ranges. With this list, req.ip resolves to
// the original client when fronted by Cloudflare; X-Forwarded-For from any
// non-trusted source is ignored, so the value can't be spoofed.
app.set("trust proxy", trustedProxies);

// Determine if SSL certs are available
const hasSsl = fs.existsSync(config.sslCert) && fs.existsSync(config.sslKey);
let server;

// Ref 2 Stage 1: buildSslOptions pins minVersion TLSv1.2 explicitly (lib/tls-policy.js).
// Plain HTTP (no certs) stays supported for self-hosted HTTP-only LANs.
const { buildSslOptions, hstsWhenSecure } = require("./lib/tls-policy");
if (hasSsl) {
  const sslOptions = buildSslOptions({
    cert: fs.readFileSync(config.sslCert),
    key: fs.readFileSync(config.sslKey),
  });
  server = https.createServer(sslOptions, app);
} else {
  server = http.createServer(app);
}

// #148 Item 4: TCP SO_KEEPALIVE on every accepted connection (lib/tcp-keepalive.js).
require("./lib/tcp-keepalive").applyTcpKeepAlive(server, config.tcpKeepAliveMs);

// Socket.IO CORS is checked via the same corsOriginCheck function defined below
// (after config is loaded). Hoisted into a closure so we can reference it before
// the function is defined — at first connection time, corsOriginCheck exists.
const io = new Server(server, {
  cors: {
    origin: (origin, cb) => corsOriginCheck(origin, cb),
    credentials: true,
  },
  maxHttpBufferSize: 10 * 1024 * 1024, // 10MB for screenshot uploads
  pingInterval: config.pingInterval,
  pingTimeout: config.pingTimeout,
});

// Middleware
const helmet = require("helmet");

// CSP applies to the dashboard / app pages only. Widget and kiosk renders are
// publicly accessed by devices and intentionally use inline scripts/styles —
// they're served from /api/widgets/:id/render and /api/kiosk/:id/render and
// skip the CSP layer below via path-based opt-out.
//
// scriptSrc 'self' blocks <script> injection (the primary XSS vector) and external
// JS. scriptSrcAttr 'unsafe-inline' allows existing onclick/onchange handlers on
// dashboard buttons — TODO: refactor these to addEventListener and tighten further.
// styleSrcAttr 'unsafe-inline' is required because the views use inline style="..."
// attributes extensively for layout.
const dashboardCsp = helmet.contentSecurityPolicy({
  useDefaults: true,
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    scriptSrcAttr: ["'unsafe-inline'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    styleSrcAttr: ["'unsafe-inline'"],
    imgSrc: ["'self'", "data:", "blob:", "https:"],
    mediaSrc: ["'self'", "blob:", "https:"],
    connectSrc: ["'self'", "wss:", "ws:", "https:"],
    fontSrc: ["'self'", "data:"],
    frameSrc: [
      "'self'",
      "https://www.youtube.com",
      "https://youtube.com",
      "https://script.google.com",
      "https://script.googleusercontent.com",
    ],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    // Don't force HTTPS — self-hosted deployments may run on HTTP-only LANs.
    // Public production traffic is upgraded by Cloudflare / the reverse proxy and
    // protected by the HSTS header set below (hstsWhenSecure, lib/tls-policy.js).
    upgradeInsecureRequests: null,
  },
});

app.use(
  helmet({
    contentSecurityPolicy: false, // we apply our own below, scoped to non-render paths
    crossOriginEmbedderPolicy: false, // allow loading external widget content
    hsts: false, // Ref 2 Stage 1: applied below, only on requests that arrived over TLS
  }),
);
// HSTS (same max-age/includeSubDomains as before) only when req.secure: the https
// server (hasSsl) or TLS terminated by a trusted proxy (X-Forwarded-Proto: https).
app.use(hstsWhenSecure());

// Apply CSP everywhere except routes that legitimately need inline scripts:
// - widget/kiosk renders (public, fetched by devices, intentionally inline)
// - /player (the web player has inline JS, served to display devices)
// - /         (landing page has inline JSON-LD + a pricing fetch script)
// The dashboard at /app uses ES modules only and gets the strict policy.
app.use((req, res, next) => {
  if (req.path === "/" || req.path === "/landing.html") return next();
  if (req.path.startsWith("/player")) return next();
  if (req.path === "/docs") return next(); // Redoc API reference needs a relaxed CSP
  if (req.path.startsWith("/api/widgets/") && req.path.endsWith("/render"))
    return next();
  if (req.path.startsWith("/api/kiosk/") && req.path.endsWith("/render"))
    return next();
  return dashboardCsp(req, res, next);
});
// CORS policy.
// - SELF_HOSTED=true: allow all origins (operator controls their own deployment).
// - production:       allowlist screentinker.com (+ subdomains) and localhost dev.
// - development:      open (default).
// Auth is JWT in Authorization header — credentials:true is kept for any cookie-based
// future flows but the JWT stays in localStorage and is sent via fetch() explicitly,
// so an attacker origin can't ride a session.
const isProd = process.env.NODE_ENV === "production";
const allowedHostsProd = [
  "screentinker.com",
  "www.screentinker.com",
  "localhost",
  "127.0.0.1",
];

function corsOriginCheck(origin, callback) {
  // No origin = same-origin / mobile app / server-to-server / kiosk iframe.
  if (!origin) return callback(null, true);
  if (config.selfHosted) return callback(null, true);
  if (!isProd) return callback(null, true);
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return callback(null, false);
  }
  const allowed = allowedHostsProd.some(
    (h) => host === h || host.endsWith("." + h),
  );
  if (allowed) return callback(null, true);
  callback(null, false);
}

app.use(
  cors({
    origin: corsOriginCheck,
    credentials: true,
    // Ref 73: X-Total-Count (GET /api/reports/plays and /export's pagination
    // total) is a custom response header - browsers hide it from JS `fetch()`
    // reads unless explicitly exposed. Native HTTP clients (Power BI, Tableau,
    // curl) already see every header regardless; this only matters for a
    // browser-based caller.
    exposedHeaders: ["X-Total-Count"],
  }),
);
// Stripe webhook needs raw body (before express.json parses it)
const stripeRouter = require("./routes/stripe");
app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  stripeRouter,
);

// Ref 8: SCIM 2.0 inbound provisioning (Entra ID's provisioning service -> BeamOS
// user lifecycle). Deliberately NOT listed in config/api-surface.js: that file's
// PUBLIC_ROUTERS / JWT_ONLY_ROUTERS partition exists to decide which *workspace API*
// routers a scoped st_ token (or an Entra SP token resolving to the same
// req.viaToken/req.tokenScope shape) may reach vs. which stay JWT-session-only - it is
// "the firewall-rule-as-code" for callers acting AS a user inside a workspace. SCIM
// callers are neither: the IdP authenticates with its own static bearer secret
// (middleware/scimAuth.js, table scim_tokens), acts as no user, and is bound to an
// organization's directory, not a workspace. So this is a separate front door with its
// own auth - the same category of decision as Ref 9's Entra SP auth being its own
// middleware rather than a new token scope. Neither bearerAuth nor requireAuth can
// reach /scim/v2 (no router under that prefix accepts them) and a scim_ secret is
// rejected by every /api router (not st_, not a JWT). Mounted HERE, before the global
// express.json() below, because Entra sends Content-Type: application/scim+json and
// the router must own body parsing to return RFC 7644-shaped errors for bad JSON.
app.use("/scim/v2", require("./routes/scim"));

// 12mb so AI-designed signs with embedded generated images (base64 data URLs)
// can be published. #41 follow-up: upload generated images to the content store
// and reference by URL instead of embedding, to keep widget configs small.
// The public contact form, off unless CONTACT_FORM_TO is set. Answered here, before the body
// is parsed: a refused request is not read. The page asks GET whether to show the form.
app.get("/api/contact", (req, res) => res.json({ enabled: !!config.contactFormTo }));
app.use("/api/contact", (req, res, next) => {
  if (config.contactFormTo) return next();
  res.status(404).json({ error: "The contact form is off." });
});

app.use(express.json({ limit: "12mb" }));
const { sanitizeBody } = require("./middleware/sanitize");
app.use(sanitizeBody);

// Landing page BEFORE static middleware (so / doesn't serve index.html).
// When DISABLE_HOMEPAGE is set, redirect to the app instead - for self-hosted
// internal deployments that don't want the public marketing page. 302 (not
// 301) so flipping the var back later isn't hard-cached by browsers.
app.get("/", (req, res) => {
  if (config.disableHomepage) return res.redirect(302, "/app");
  res.sendFile(path.join(config.frontendDir, "landing.html"));
});

// Dashboard app. Inject the resolved instance / custom-domain branding into the
// shell as a <meta> (#76) so brand-prime can apply it before first paint when the
// per-workspace brand is not cached yet - no ScreenTinker flash on a never-visited
// org. CSP blocks inline <script>, so the brand rides in a <meta> that brand-prime
// reads. Falls back to a plain send of the shell if anything goes wrong.
app.get(
  "/app",
  asyncHandler(async (req, res) => {
    const file = path.join(config.frontendDir, "index.html");
    try {
      const { db } = require("./db/database");
      const { resolveBranding, publicBranding } = require("./lib/branding");
      const brand = publicBranding(
        await resolveBranding(db, { domain: (req.hostname || "").toString() }),
      );
      const attr = JSON.stringify(brand)
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const html = fs
        .readFileSync(file, "utf8")
        .replace(
          "</head>",
          '  <meta name="ssr-brand" content="' + attr + '">\n</head>',
        );
      res.type("html").send(html);
    } catch (e) {
      res.sendFile(file);
    }
  }),
);

// Sitemap and robots — served explicitly so the Content-Type is guaranteed
// and these endpoints are immune to any future static-middleware reshuffle.
app.get("/sitemap.xml", (req, res) => {
  res.type("application/xml");
  res.setHeader("Cache-Control", "public, max-age=3600"); // 1h, sitemap rarely changes
  res.sendFile(path.join(config.frontendDir, "sitemap.xml"));
});
app.get("/robots.txt", (req, res) => {
  res.type("text/plain");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.sendFile(path.join(config.frontendDir, "robots.txt"));
});

// Public API reference. /openapi.yaml is the machine-readable contract (served from
// docs/); /docs is the Redoc viewer (frontend/api-docs.html + the vendored standalone
// bundle under /vendor, no CDN so it works air-gapped). /docs is CSP-exempt above
// because Redoc needs a relaxed policy.
app.get("/openapi.yaml", (req, res) => {
  res.type("text/yaml");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.sendFile(path.join(__dirname, "..", "docs", "openapi.yaml"));
});
app.get("/docs", (req, res) => {
  res.sendFile(path.join(config.frontendDir, "api-docs.html"));
});
// #73: the standalone agency portal (token-auth, NOT the JWT dashboard SPA). Served as its
// own page so the agency never touches the dashboard login.
app.get("/agency", (req, res) => {
  res.sendFile(path.join(config.frontendDir, "agency.html"));
});

// BeamOS Dashboard (merged in from the standalone BeamOS-Dashboard app): a
// read-only reporting SPA (Overview / Devices / Content delivery / Issues)
// built separately with Vite+React (frontend/dashboard-src -> frontend/dashboard).
// Uses HashRouter, so all of its client-side routing (#/overview, #/devices,
// ...) happens after this one page load - no server-side path routing needed,
// unlike the main app's own hash-routed index.html. Its static JS/CSS assets
// fall through to the express.static mount below like any other frontend file.
app.get(["/dashboard", "/dashboard.html"], (req, res) => {
  res.sendFile(path.join(config.frontendDir, "dashboard", "dashboard.html"));
});

// Ref 43: the Field Technician app (phone + OTP login, then the on-site visit
// workflow). Same pattern as /dashboard above: a standalone Vite+React bundle
// (frontend/field-tech-src -> frontend/field-tech), no router (state-driven
// steps), served as one page. Its JS/CSS assets fall through to the
// express.static mount below like any other frontend file.
app.get(["/field-tech", "/field-tech.html"], (req, res) => {
  res.sendFile(path.join(config.frontendDir, "field-tech", "field-tech.html"));
});

// Serve frontend static files
// JS/CSS/HTML: no-cache (always revalidate, uses ETag/304)
// Images/fonts/icons: long cache for Cloudflare + browser
app.use(
  express.static(config.frontendDir, {
    index: false,
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
      if (
        filePath.endsWith(".js") ||
        filePath.endsWith(".css") ||
        filePath.endsWith(".html")
      ) {
        res.setHeader("Cache-Control", "no-cache");
      } else if (
        /\.(png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|mp4|webm)$/i.test(
          filePath,
        )
      ) {
        res.setHeader("Cache-Control", "public, max-age=2592000"); // 30 days
      }
    },
  }),
);

// Player HTML: dynamic route. Injects a small inline window.__playerConfig
// script before the debug-overlay.js tag so the client knows whether to send
// telemetry to /api/player-debug. The PLAYER_DEBUG_REPORTING env var defaults
// to on - set to "off" to suppress all player-side telemetry POSTs (the
// server-side endpoint defends in depth, but the kill switch saves network
// traffic on the device too). Other player assets (JS, sw.js, etc) are still
// served by the static middleware below; only index.html is dynamic.
app.get(["/player", "/player/", "/player/index.html"], (req, res) => {
  const playerHtmlPath = path.join(__dirname, "player", "index.html");
  fs.readFile(playerHtmlPath, "utf8", (err, html) => {
    if (err)
      return res.status(500).type("text/plain").send("player HTML unavailable");
    const reportingEnabled =
      String(process.env.PLAYER_DEBUG_REPORTING || "on").toLowerCase() !==
      "off";
    const inject =
      "  <script>window.__playerConfig = window.__playerConfig || {}; " +
      "window.__playerConfig.debugReporting = " +
      JSON.stringify(reportingEnabled) +
      ";</script>\n";
    // Inject right before the debug-overlay.js script tag. If for any reason
    // the tag isn't present (e.g. file edited out), fall back to injecting
    // before </head> so the flag still lands.
    let modified;
    if (html.indexOf('<script src="/player/debug-overlay.js"') >= 0) {
      modified = html.replace(
        '<script src="/player/debug-overlay.js"',
        inject + '  <script src="/player/debug-overlay.js"',
      );
    } else {
      modified = html.replace("</head>", inject + "</head>");
    }
    res.type("html").setHeader("Cache-Control", "no-cache");
    res.send(modified);
  });
});

// #74/#75: serve the canonical schedule evaluator to the web player from the
// single source (server/lib/schedule-eval.js) so it can never drift from the
// server/Node-test copy. Registered before the static handler so it wins.
app.get("/player/schedule-eval.js", (req, res) => {
  res.type("application/javascript").setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "lib", "schedule-eval.js"));
});

// #146 web-player fix: serve the media-surface health decision from its single source
// (server/lib/player-media-health.js) so the player and the Node test can't drift.
app.get("/player/player-media-health.js", (req, res) => {
  res.type("application/javascript").setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "lib", "player-media-health.js"));
});

// Web player registration state (what may be sent when, what a refusal means), from its
// single source (server/lib/player-registration.js).
app.get("/player/player-registration.js", (req, res) => {
  res.type("application/javascript").setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "lib", "player-registration.js"));
});

// Web player full-screen fit (Ref 46), from its single source (server/lib/player-fit.js).
app.get("/player/player-fit.js", (req, res) => {
  res.type("application/javascript").setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "lib", "player-fit.js"));
});

// Web player zone proof-of-play + playlist change check, from its single source
// (server/lib/player-zone-plays.js) so the player and the Node test can't drift.
app.get("/player/player-zone-plays.js", (req, res) => {
  res.type("application/javascript").setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "lib", "player-zone-plays.js"));
});

// Serve web player at /player (same no-cache for JS/HTML). The index.html
// route above intercepts the HTML requests; everything else still falls
// through to this static handler (debug-overlay.js, sw.js, manifest, etc).
app.use(
  "/player",
  express.static(path.join(__dirname, "player"), {
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
      if (
        filePath.endsWith(".js") ||
        filePath.endsWith(".css") ||
        filePath.endsWith(".html")
      ) {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  }),
);

// Serve setup scripts
app.use("/scripts", express.static(path.join(__dirname, "..", "scripts")));

// Serve socket.io client
app.use(
  "/socket.io-client",
  express.static(
    path.join(__dirname, "node_modules", "socket.io", "client-dist"),
  ),
);

// Simple rate limiter for auth endpoints
const rateLimits = new Map();
function rateLimit(windowMs, maxRequests) {
  return (req, res, next) => {
    // #100: key on the FULL path, not req.path. These limiters are mounted via
    // app.use('/api/auth/login', ...) etc., and Express strips the mount path, so
    // req.path was '/' for ALL of them - i.e. /login, /register, /totp/verify shared
    // ONE per-IP counter (coupled limits; the /totp/verify brute-force limit wasn't
    // actually independent). originalUrl keeps each endpoint's limit separate.
    const key =
      getClientIp(req) + (req.originalUrl || req.url || req.path).split("?")[0];
    const now = Date.now();
    const windowStart = now - windowMs;
    let hits = rateLimits.get(key) || [];
    hits = hits.filter((t) => t > windowStart);
    if (hits.length >= maxRequests) {
      return res
        .status(429)
        .json({ error: "Too many requests, try again later" });
    }
    hits.push(now);
    rateLimits.set(key, hits);
    // Cleanup old entries periodically
    if (rateLimits.size > 10000) {
      for (const [k, v] of rateLimits) {
        if (v.every((t) => t < windowStart)) rateLimits.delete(k);
      }
    }
    next();
  };
}

// Auth routes (public, rate limited)
app.use("/api/auth/login", rateLimit(60000, 10)); // 10 attempts per minute
app.use("/api/auth/register", rateLimit(60000, 5)); // 5 registrations per minute
// #100 (tightening #2): the TOTP verify endpoint is the brute-force surface for a
// 6-digit code. Cap attempts/min here; the per-user lockout (lib/totp-lockout) sits
// on top in the handler.
app.use("/api/auth/totp/verify", rateLimit(60000, 10));
// The other routes that accept a two-factor code: same per-address cap. They share
// the per-account wrong-code lockout with /totp/verify (routes/auth.js).
app.use("/api/auth/totp/disable", rateLimit(60000, 10));
app.use("/api/auth/totp/recovery-codes/regenerate", rateLimit(60000, 10));
// Admin password-reset endpoint: even if an admin's session is compromised,
// cap the blast radius to 20 resets/min/IP. Express matches the longest
// path prefix first, so this fires before /api/auth catches the request.
app.use("/api/auth/users", rateLimit(60000, 20));
// One-time codes: per address and path, on top of the limits in lib/otp.js.
app.use("/api/auth/otp", rateLimit(60000, 10));
app.use("/api/auth/phone", rateLimit(60000, 10));
// Google sign-in: each step has its own per-address count (the key is the full path).
app.use("/api/auth/google", rateLimit(60000, 30));
app.use("/api/auth", require("./routes/auth"));

// The field technician app's sign-in with a mobile code (404 while OTP_SENDER is unset).
app.use("/api/field-auth", rateLimit(60000, 10));
app.use("/api/field-auth", require("./routes/field-auth"));
// Rate limit pairing to prevent brute force (5 attempts per minute per IP).
// #88: bind this to the whole /api/provision surface, not just /pair - the bare
// POST /api/provision (routes/provisioning.js) is a second pairing endpoint that
// was unthrottled, letting an authed user brute-force pairing codes. /api/provision
// matches both /api/provision and /api/provision/pair.
app.use("/api/provision", rateLimit(60000, 5));

// Ref 30 Stage 2: device self-claim with a pre-generated activation code. Device-
// facing (the Android player / web player POSTs here after the installer types the
// code), so it is UNAUTHENTICATED and mounted on its own path BEFORE the JWT-only
// /api/provisioning router below - a request to this exact path is handled here and
// never reaches requireAuth. Rate-limited like the other device/pairing surfaces
// (behind SNAT the whole site shares one IP, so this is a per-site budget - matches
// /api/provision's 5/min; 10/min here leaves headroom for a small rollout batch).
app.use(
  "/api/provisioning/registration-codes/claim",
  rateLimit(60000, 10),
  require("./routes/registration-codes").claimRouter,
);

// Rate limit expensive operations
app.use("/api/status/export", rateLimit(60000, 5)); // 5 exports per minute
app.use("/api/status/import", rateLimit(60000, 3)); // 3 imports per minute
app.use("/api/content", rateLimit(60000, 30)); // 30 content operations per minute

// Subscription routes (mixed auth)
app.use("/api/subscription", require("./routes/subscription"));

// Public contact form (enterprise inquiries from landing page). Rate limited
// to 5 submissions per minute per IP; honeypot enforced inside the route.
app.use("/api/contact", rateLimit(60000, 5));
app.use("/api/contact", require("./routes/contact"));

// Public player debug-log sink. Smart TVs and other embedded browsers
// without devtools POST captured errors here. Rate limited to 10 req/min
// per IP+path. Body is JSON (express.json() is global at line 140).
app.use("/api/player-debug", rateLimit(60000, 10));
app.use("/api/player-debug", require("./routes/player-debug"));

// Ref 30: public activation-code landing page. The registration-code QR encodes a
// link here (not the bare 6-digit number) so a phone camera opens this clean page
// instead of running a web search. No auth - the code is already on the QR the
// installer is holding, and the rate-limited POST .../claim is the real security
// boundary. Rate-limited anyway (per IP) since it hits the DB and is enumerable.
app.use("/activate", rateLimit(60000, 60));
app.get("/activate/:code", require("./lib/activate-page").activateHandler);

// Public branding resolver (#15). Pre-login / pre-workspace contexts (the login
// page especially) need branding without a token. Resolves custom-domain match
// -> platform default -> hardcoded ScreenTinker. Domain comes from ?domain= or
// the request hostname (trust-proxy resolves the forwarded Host behind CF/Nginx).
app.get(
  "/api/branding",
  asyncHandler(async (req, res) => {
    const { db } = require("./db/database");
    const { resolveBranding, publicBranding } = require("./lib/branding");
    const domain = (req.query.domain || req.hostname || "").toString();
    // publicBranding strips internal columns (id/user_id/workspace_id/custom_domain
    // /timestamps) so this unauthenticated endpoint only exposes presentational fields.
    res.json(publicBranding(await resolveBranding(db, { domain })));
  }),
);

// Stripe billing routes (checkout, portal)
app.use("/api/stripe", stripeRouter);

// Screenshot route (before protected routes: an <img> tag cannot send an
// Authorization header). Two ways in, both resolved to a session:
//   - Authorization: Bearer <session JWT>   (API / fetch callers)
//   - a short-lived signed URL (lib/screenshot-url.js) minted by GET /api/devices
//     and GET /api/devices/:id for the <img> tags of the device list and detail. It
//     stands for the session it was issued from; no session token is put in a URL.
// Either way the session gets the same checks as any request (sessionUserFromClaims:
// deactivation, forced password change, the session rule incl. SSO-only), and access
// is the check GET /api/devices/:id uses: the device's workspace and accessContext,
// re-run on every request.
const { verifyToken, sessionUserFromClaims } = require("./middleware/auth");
const screenshotUrl = require("./lib/screenshot-url");
const { can } = require("./lib/workspace-permissions"); // Ref 7
app.get(
  "/api/devices/:id/screenshot",
  asyncHandler(async (req, res) => {
    const { db } = require("./db/database");
    let claims;
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      try {
        claims = verifyToken(authHeader.split(" ")[1]);
      } catch {
        return res.status(401).json({ error: "Invalid or expired token" });
      }
    } else if (screenshotUrl.hasSignedParams(req.query)) {
      claims = screenshotUrl.verifyScreenshotSignature(req.params.id, req.query);
      if (!claims)
        return res.status(401).json({ error: "Invalid or expired link" });
    } else {
      return res.status(401).json({ error: "Authentication required" });
    }
    const { user, error, code } = await sessionUserFromClaims(claims, { ip: getClientIp(req) });
    if (!user) return res.status(401).json(code ? { code, error } : { error });

    const device = await db
      .prepare("SELECT workspace_id FROM devices WHERE id = ?")
      .get(req.params.id);
    if (!device) return res.status(404).json({ error: "Device not found" });
    if (!device.workspace_id)
      return res.status(403).json({ error: "Device not assigned to a workspace" });
    const { accessContext } = require("./lib/tenancy");
    const ws = await db
      .prepare("SELECT * FROM workspaces WHERE id = ?")
      .get(device.workspace_id);
    const ctx = ws && (await accessContext(user.id, user.role, ws));
    if (!ctx) return res.status(403).json({ error: "Access denied" });

    // Serve from memory if available (device online), otherwise from disk (offline snapshot)
    const deviceSocket = require("./ws/deviceSocket");
    const memScreenshot = deviceSocket.lastScreenshots?.[req.params.id];
    if (memScreenshot) {
      const buffer = Buffer.from(memScreenshot, "base64");
      res.set("Content-Type", "image/jpeg");
      res.set("Cache-Control", "no-cache");
      return res.send(buffer);
    }
    const screenshot = await db
      .prepare(
        "SELECT * FROM screenshots WHERE device_id = ? ORDER BY captured_at DESC LIMIT 1",
      )
      .get(req.params.id);
    if (!screenshot)
      return res.status(404).json({ error: "No screenshot available" });
    const safePath = path.resolve(
      config.screenshotsDir,
      path.basename(screenshot.filepath),
    );
    if (!safePath.startsWith(path.resolve(config.screenshotsDir)))
      return res.status(403).json({ error: "Invalid path" });
    res.sendFile(safePath);
  }),
);

// Public content file/thumbnail serving (must be BEFORE protected routes) —
// extracted to routes/public-content.js (pure code motion, no logic change) so
// tests can mount this EXACT real module in-process instead of duplicating its
// logic. Mounted at this EXACT point (before the authenticated /api/content
// router below): registration order is what makes these public routes win —
// routes/content.js's own /:id/file and /:id/thumbnail are shadowed/unreachable
// for these two exact paths, same as before this extraction.
app.use(require("./routes/public-content"));

// Protected API Routes.
// Phase 2.1: resolveTenancy runs right after requireAuth on every resource
// route. It attaches req.workspaceId, req.workspaceRole, req.orgRole,
// req.isPlatformAdmin, req.actingAs. Route handlers in 2.1 don't read these
// yet (they still filter by user_id); 2.2 will migrate them one route at a time.
const { requireAuth } = require("./middleware/auth");
const { resolveTenancy } = require("./lib/tenancy");
// Public API token front door (Phase 1). Attached ONLY to the public routers below.
const {
  bearerAuth,
  tokenScopeGate,
  agencyGate,
} = require("./middleware/apiToken");

// activityLogger wraps res.json on every subsequent route to auto-log
// successful POST/PUT/DELETE mutations. Mount it BEFORE the workspace routes
// (this fix corrects a pre-existing bug where it was mounted after them and
// silently never fired). Auth / subscription / stripe routes are already
// mounted above and stay opt-out from the auto-logger (login has its own
// inline writers; payment webhooks don't belong in activity_log).
const { activityLogger } = require("./services/activity");
app.use(activityLogger);

// #public-api Phase 1: the router partition is data-driven from config/api-surface.js
// so server.js and the partition firewall test (test/api.test.js) read the SAME list
// and cannot drift. PUBLIC routers get the token front door (bearerAuth + resolveTenancy
// + tokenScopeGate); JWT-ONLY routers keep requireAuth, so a Bearer st_... token fails
// their jwt.verify and is unreachable (secure by exclusion). Tokens act as a workspace
// member with platform powers stripped, so in-handler ELEVATED/PLATFORM checks (e.g.
// GET /api/devices/unassigned) still deny.
const {
  PUBLIC_ROUTERS,
  JWT_ONLY_ROUTERS,
  AGENCY_ROUTERS,
} = require("./config/api-surface");

// Public device-render endpoints + the memory-heavy preview limiter must be registered
// BEFORE their parent router mount so the _skipAuth bypass / the limiter fire first.
app.get("/api/widgets/:id/render", (req, res, next) => {
  req._skipAuth = true;
  next();
});
app.use("/api/widgets/preview", rateLimit(60000, 30)); // base64 inline = memory-intensive
app.get("/api/kiosk/:id/render", (req, res, next) => {
  req._skipAuth = true;
  next();
});

for (const r of PUBLIC_ROUTERS) {
  // renderBypass routers let the public /:id/render through (req._skipAuth) before bearerAuth.
  const front = r.renderBypass
    ? (req, res, next) => {
        if (req._skipAuth) return next();
        bearerAuth(req, res, next);
      }
    : bearerAuth;
  app.use(r.path, front, resolveTenancy, tokenScopeGate, require(r.mod));
}
for (const r of JWT_ONLY_ROUTERS) {
  // tenancy routers act on the caller's active workspace; the rest (workspaces, admin)
  // target a workspace by URL/body param and are gated per-handler (canAdminWorkspace).
  if (r.tenancy) app.use(r.path, requireAuth, resolveTenancy, require(r.mod));
  else app.use(r.path, requireAuth, require(r.mod));
}
for (const r of AGENCY_ROUTERS) {
  // #73: capability-restricted token surface. bearerAuth + resolveTenancy + agencyGate
  // (NOT tokenScopeGate). 'agency' is off the read/write/full ladder, so these tokens
  // reach ONLY here; agencyGate enforces the playlist allowlist + bound workspace.
  app.use(r.path, bearerAuth, resolveTenancy, agencyGate, require(r.mod));
}

// Frontend version hash (changes when files are modified, triggers soft reload)
const crypto = require("crypto");
let frontendHash = "";
function updateFrontendHash() {
  try {
    const files = [
      "index.html",
      "js/app.js",
      "js/api.js",
      "js/socket.js",
      "css/main.css",
      "js/views/dashboard.js",
      "js/views/device-detail.js",
      "js/views/content-library.js",
      "js/views/settings.js",
      "js/views/login.js",
      "js/views/billing.js",
      "js/views/layout-editor.js",
      "js/views/schedule.js",
      "js/views/widgets.js",
      "js/views/video-wall.js",
      "js/views/reports.js",
      "js/views/designer.js",
      "js/design-clean.js",
      "js/views/activity.js",
      "js/views/kiosk.js",
    ].map((f) => {
      try {
        return fs.readFileSync(path.join(config.frontendDir, f));
      } catch {
        return "";
      }
    });
    // Include player files in hash so web players detect code updates
    try {
      files.push(fs.readFileSync(path.join(__dirname, "player", "index.html")));
    } catch {}
    try {
      files.push(fs.readFileSync(path.join(__dirname, "player", "sw.js")));
    } catch {}
    try {
      files.push(
        fs.readFileSync(path.join(__dirname, "player", "debug-overlay.js")),
      );
    } catch {}
    frontendHash = crypto
      .createHash("md5")
      .update(Buffer.concat(files.map((f) => Buffer.from(f))))
      .digest("hex")
      .slice(0, 8);
  } catch {
    frontendHash = Date.now().toString(36);
  }
}
updateFrontendHash();
// Recheck every 30 seconds
setInterval(updateFrontendHash, 30000);
app.get("/api/version", (req, res) => {
  res.json({ hash: frontendHash, version: VERSION });
});

// Public status page
app.use("/api/status", require("./routes/status"));

// #146 BILLING: Usage Report on its OWN route (NOT part of /api/status — billing is revenue
// data and a heavier aggregate than the hot status path). bearerAuth is the dual front door:
// a 'billing:read' API token (Bearer st_...) OR a JWT session both reach it; the route's
// requireBillingRead then authorizes a billing:read token OR a platform-admin session.
// No tenancy — billing is platform-global.
app.use("/api/billing", bearerAuth, require("./routes/billing"));

// Activity logging middleware now mounted earlier (just before the workspace
// route block) - leaving this comment here as a breadcrumb for the move.

// APK version check endpoint (public, used by devices to check for updates)
const otaBreaker = require("./lib/ota-breaker");
otaBreaker.startSweep(); // #144: periodically evict idle breaker buckets so keyed state stays bounded
require("./lib/reconnect-throttle").startSweep(); // #146: same, for the reconnect throttle's per-device buckets
require("./lib/flap-limiter").startSweep(); // #146 Item B: evict idle flap-limiter buckets
require("./lib/session-settle").startSweep(); // #148 patch2: evict idle session-settle entries
require("./lib/content-ack-limiter").startSweep(); // #146 Item E: evict idle content-ack buckets
const apkCache = require("./lib/apk-cache");
apkCache.start(); // #146 Item C: resolve APK path/size/mtime once + refresh on interval (no per-request fs)
const { getBand } = require("./services/loop-lag"); // #146 Item C: critical-band download shed

// #146 Item C/E: OTA update-check log — COALESCED (one summarized line per reason per
// window) so a poll flood can't turn synchronous stdout writes into a loop hog. Never
// keys on IP for any decision (SNAT).
const logCoalescer = require("./lib/log-coalescer");
function logOtaCheck(deviceId, client, latest, available, reason) {
  logCoalescer.record(
    `ota-check:${reason}:${available}`,
    `[ota] update check: latest=${latest} update_available=${available} reason=${reason}`,
  );
}

app.get("/api/update/check", (req, res) => {
  const currentVersion = req.query.version;
  const deviceId = req.query.device_id || null; // #144: optional; beta4+ clients send it for per-device keying
  const latestVersion = VERSION;

  // #144: circuit-breaker + phantom-version guard. Keys per device_id when present, else
  // per reported version (NOT IP — SNAT). Rate-trips a looping client in seconds.
  const verdict = otaBreaker.decide(currentVersion, latestVersion, deviceId);

  // #146 Item C: EARLY-RETURN before any filesystem work when we won't serve
  // (rate-backoff, up-to-date, phantom, client-newer, …). A looping client that gets
  // rate-backoff does ZERO fs calls — the flood can't turn into a statSync flood.
  if (!verdict.update_available) {
    if (verdict.log) console.log(verdict.log);
    logOtaCheck(deviceId, currentVersion, latestVersion, false, verdict.reason);
    return res.json({
      latest_version: latestVersion,
      current_version: currentVersion || "unknown",
      update_available: false,
      reason: verdict.reason,
      download_url: "/download/apk",
      apk_size: 0,
      apk_modified: 0,
      ...(verdict.retry_after_seconds
        ? { retry_after_seconds: verdict.retry_after_seconds }
        : {}),
    });
  }

  // Offering — read the CACHED apk metadata (no per-request statSync; refreshed on an
  // interval by apkCache). Never offer if the APK isn't actually present.
  const apk = apkCache.get();
  const updateAvailable = apk.exists;
  if (verdict.log) console.log(verdict.log);
  logOtaCheck(
    deviceId,
    currentVersion,
    latestVersion,
    updateAvailable,
    updateAvailable ? verdict.reason : "apk-missing",
  );
  res.json({
    latest_version: latestVersion,
    current_version: currentVersion || "unknown",
    update_available: updateAvailable,
    reason: updateAvailable ? verdict.reason : "apk-missing",
    download_url: "/download/apk",
    apk_size: updateAvailable ? apk.size : 0,
    apk_modified: updateAvailable ? apk.mtime : 0,
  });
});

// (Content file endpoint moved above protected routes)

// (Screenshot route moved above protected routes)

// Serve uploaded content files directly (with CORS for web player canvas capture)
// Long cache for media files — Cloudflare and browsers can cache these aggressively
app.use(
  "/uploads/content",
  (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "public, max-age=2592000, immutable"); // 30 days
    next();
  },
  express.static(config.contentDir),
  // A file that isn't there (deleted or replaced) is a 404, not the app's HTML page: a
  // player can then tell it's missing, and the 30-day cache header above isn't kept.
  (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(404).json({ error: "File not found" });
  },
);

// Graceful shutdown: stop accepting connections, wait for pending audit writes (most are
// fire-and-forget, so the response went out before the row was written), flush buffered
// status rows, then drain + close the MySQL pool. Capped at the audit drain + 5s.
let _shuttingDown = false;
async function gracefulShutdown(sig, exitCode = 0) {
  if (_shuttingDown) return;
  _shuttingDown = true;
  console.log(`[shutdown] ${sig} — flushing + closing DB pool`);
  const drainMs = config.shutdownAuditDrainMs;
  setTimeout(() => {
    console.error(`[shutdown] still running after ${drainMs + 5000} ms — forcing exit`);
    process.exit(1);
  }, drainMs + 5000);
  // No new HTTP requests; io.close() disconnects every socket so devices and dashboards
  // reconnect to whichever instance comes up next. Neither is awaited: open keep-alive
  // connections would hold server.close()'s callback until they time out.
  try {
    server.close();
  } catch (_) {}
  try {
    io.close();
  } catch (_) {}
  const t0 = Date.now();
  const { drainActivity } = require("./services/activity");
  const d = await drainActivity(drainMs);
  console.log(`[shutdown] audit drain: ${d.drained - d.failed} written, ${d.failed} failed, ${d.remaining} remaining after ${Date.now() - t0} ms`);
  try {
    await require("./lib/status-log-writer").flush();
  } catch (_) {}
  try {
    await require("./db/database").db.close();
  } catch (_) {}
  process.exit(exitCode);
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// The ports this server opens. With SSL the main server uses HTTPS_PORT, and PORT only
// redirects to it.
const listenPort = hasSsl ? config.httpsPort : config.port;
const portsToOpen = hasSsl
  ? [{ port: config.httpsPort, setting: "HTTPS_PORT" }, { port: config.port, setting: "PORT" }]
  : [{ port: config.port, setting: "PORT" }];

// A port that is taken, or not allowed, stops the start before the database is touched and
// before any service runs.
async function stopIfPortTaken() {
  for (const { port, setting } of portsToOpen) {
    if (!/^\d+$/.test(String(port))) continue; // a pipe or socket name: listen() reports it
    const err = await portConflict.findPortProblem(Number(port), {
      onRetry: (e) => console.log(`[boot] port ${port} (${setting}): ${e.code}, trying again for 2 seconds`),
    });
    if (!err) continue;
    const message = await portConflict.explainPortProblem(err, { port, setting });
    await new Promise((r) => process.stderr.write(message, r));
    process.exit(1);
  }
}

// The same problem at the real start: the port was taken after the check. Services already
// run, so this goes through the normal shutdown. Any other error stays an uncaught exception.
function handleListenError(httpServer, port, setting) {
  httpServer.on("error", (err) => {
    if (!portConflict.isPortProblem(err)) throw err;
    portConflict
      .explainPortProblem(err, { port, setting })
      .then((message) => console.error(message))
      .finally(() => gracefulShutdown(`port ${port} not available`, 1));
  });
}

// Everything below registers WebSocket handlers, the remaining routes, starts background
// services, and opens the listening socket. All of it is deferred inside boot() until AFTER
// initDb() resolves - unlike the old synchronous better-sqlite3 open (schema ready the instant
// the module was required), MySQL's schema setup is async, and several of the service starters
// below (heartbeat, scheduler, alerts) run DB queries on their very first tick. Nothing before
// this point in the file touches the DB or accepts connections, so deferring this tail is safe:
// route/middleware registration above (PUBLIC_ROUTERS/JWT_ONLY_ROUTERS/AGENCY_ROUTERS, /app,
// /api/branding, etc.) already happened synchronously, and the process can't receive any HTTP
// traffic until server.listen() inside boot() actually runs.
async function boot() {
  // A wrong one-time code setting, or the test sender in production, stops the start
  // (non-zero exit via boot().catch below).
  const otpProblem = require("./lib/otp").startupProblem();
  if (otpProblem) throw new Error(otpProblem);
  if (config.otpSender) console.log(`[otp] sign-in with a mobile code is on, sender: ${config.otpSender}`);
  if (["true", "1"].includes(String(process.env.FIELD_OTP_ENABLED || "").trim().toLowerCase())) {
    console.warn("[otp] FIELD_OTP_ENABLED is no longer used: set OTP_SENDER instead (docs/sign-in.md)");
  }
  if (!screenshotUrl.secretUsable()) {
    console.warn(
      "[screenshot-url] JWT_SECRET is empty or a placeholder: signed screenshot URLs are disabled (screenshots need an Authorization header)",
    );
  }
  // Missing or bad PII_* settings stop the start before the database is touched; wrong keys,
  // right after the schema is ready.
  const pii = require("./lib/pii-crypto").piiCrypto();
  await stopIfPortTaken();
  const { db, initDb } = require("./db/database");
  await initDb();
  await require("./lib/pii-key-check").checkPiiKeys(db, pii);
  await require("./lib/pii-key-check").refuseReadablePhotos(db);

  const googleOAuth = require("./lib/google-oauth");
  if (googleOAuth.partlyConfigured()) {
    console.warn(`[google] Google sign-in is off: ${googleOAuth.setupProblem()}`);
  }

  // SSO-only organizations accept only Microsoft sign-ins verified against SSO_TENANT_ID
  // (lib/session-policy.js). Without it their members can't sign in: say so loudly. Not a
  // startup failure - that would take every organization down for one setting.
  if (!config.ssoTenantId) {
    const ssoOnly = await db.prepare("SELECT id FROM organizations WHERE sso_only = 1 ORDER BY id").all();
    if (ssoOnly.length) {
      console.warn(
        `[sso] SSO_TENANT_ID is not set, so Microsoft sign-ins can't be verified: members of ` +
          `${ssoOnly.length} SSO-only organization(s) can't sign in until it is restored or a ` +
          `platform admin turns SSO-only off: ${ssoOnly.map((o) => o.id).join(", ")}`,
      );
    }
  }

  // Setup WebSockets
  const setupWebSockets = require("./ws");
  const { deviceNs, dashboardNs } = setupWebSockets(io);
  app.set("io", io);

  // Start heartbeat checker
  const { startHeartbeatChecker } = require("./services/heartbeat");
  startHeartbeatChecker(io, { maintenance: config.heartbeatMaintenanceEnabled });

  // #142: start event-loop lag sampling (feeds /api/status + the reconnect throttle)
  const { startLoopLagMonitor } = require("./services/loop-lag");
  startLoopLagMonitor();

  // Start command-queue sweep (prunes expired entries for offline devices)
  const commandQueue = require("./lib/command-queue");
  commandQueue.startSweep();

  // Background schedulers: on by default; SCHEDULERS_ENABLED=false (test-spawned servers)
  // skips all of them. Loop-lag, the command-queue sweep and the in-memory sweeps above stay on.
  // The screenshot sweep and heartbeat maintenance have their own overrides (config.js).
  const disabledParts = [
    !config.schedulersEnabled && "schedulers",
    !config.screenshotSchedulerEnabled && "screenshot scheduler",
    !config.heartbeatMaintenanceEnabled && "heartbeat maintenance",
  ].filter(Boolean);
  if (disabledParts.length) console.log(`[boot] background DISABLED: ${disabledParts.join(", ")}`);

  if (config.schedulersEnabled) {
    // Start scheduler
    const { startScheduler } = require("./services/scheduler");
    startScheduler(io);
  }

  // Ref 36: periodic live screen preview sweep
  if (config.screenshotSchedulerEnabled) {
    const { startScreenshotScheduler } = require("./services/screenshot-scheduler");
    startScreenshotScheduler(io);
  }

  if (config.schedulersEnabled) {

    // Ref 46: daily/monthly automated proof-of-play report digests
    const { startReportDigests } = require("./services/report-digest");
    startReportDigests();

    // Ref 49: periodic device reconciliation report (ghost / stale devices) — every
    // `reconciliation_frequency_days` days, same watermark sweep as the report digest
    const { startReconciliationReport } = require("./services/reconciliation-report");
    startReconciliationReport();

    // Ref 48: periodic pending-installation follow-up report (registration codes
    // generated ahead of an install but never activated) — every
    // `pending_installation_report_frequency_days` days, same watermark sweep
    const { startPendingInstallationReport } = require("./services/pending-installation-report");
    startPendingInstallationReport();

    // Ref 28 (Extensibility & integrations; unrelated to the Android offline-resilience
    // Ref 28): land gzipped NDJSON in an S3-compatible bucket for Snowflake / Databricks /
    // dbt / Atlan. Opt-in only - the interval never starts unless explicitly enabled.
    if (config.dataPlatformExport.enabled) {
      const { startDataPlatformExport } = require("./services/data-platform-export");
      startDataPlatformExport();
    }

    // Ref 51: long-term outage recorder (feeds SLA MTTR beyond status-log retention)
    const { startOutageHistoryRecorder } = require("./services/outage-history");
    startOutageHistoryRecorder();

    // Ref 51: SLA breach escalation emails (ongoing outage past the threshold -> alert workspace admins once)
    const { startOutageEscalations } = require("./services/outage-escalation");
    startOutageEscalations();

    // Ref 58: ticket response-time SLA escalation emails (ticket breached -> alert workspace admins once, ever)
    const { startTicketEscalations } = require("./services/ticket-escalation");
    startTicketEscalations();

    // Start alert service
    const { startAlertService } = require("./services/alerts");
    startAlertService(io);

    // Ref 52: 30-day-prior warranty-expiry alert emails (warranty_alerts table dedupes per device+expiry-date)
    const { startWarrantyAlerts } = require("./services/warranty-alert");
    startWarrantyAlerts();

    // Start activation-nudge sweep (T+3 onboarding nudge; gated on HOSTED_INSTANCE)
    const { startActivationNudge } = require("./services/activationNudge");
    startActivationNudge();

    // #73: agency-upload digest flush (batched draft/published notifications to admins + owner)
    const { startAgencyDigest } = require("./services/agency-digest");
    startAgencyDigest();
  }

  // Handle provisioning via WebSocket notification (kept as a require for its
  // registration side effect on the /api/provision router mounted earlier).
  require("./routes/provisioning");

  // Override provision to also notify device via WS
  const { checkDeviceLimit } = require("./middleware/subscription");
  const pairLockout = require("./lib/pair-lockout");
  app.post(
    "/api/provision/pair",
    requireAuth,
    resolveTenancy,
    checkDeviceLimit,
    asyncHandler(async (req, res) => {
      // #87: lock out an IP after repeated failed pairing-code guesses (brute-force defense
      // beyond the 5/min rate-limit on /api/provision).
      const ip = getClientIp(req);
      if (pairLockout.isLocked(ip)) {
        return res.status(429).json({
          error:
            "Too many failed pairing attempts. Try again in a few minutes.",
        });
      }
      const { pairing_code, name } = req.body;
      if (!pairing_code)
        return res.status(400).json({ error: "pairing_code required" });
      // Phase 2.2a: pair into the caller's current workspace. Refusing on no
      // context prevents the regression window where a newly-paired device
      // would have workspace_id NULL and be invisible to workspace-filtered lists.
      if (!req.workspaceId)
        return res.status(403).json({
          error: "No workspace context. Switch to a workspace before pairing.",
        });
      // Pairing claims a device into this workspace - a write. Refuse read-only
      // callers (workspace_viewer, or a synthetic viewer such as an org-wide
      // field_technician) with the standard write-gate check, BEFORE the code is
      // looked up, so the code stays unclaimed and can't be probed.
      if (!can(req, "devices.pair")) {
        return res.status(403).json({ error: "Read-only access" });
      }

      const device = await db
        .prepare("SELECT * FROM devices WHERE pairing_code = ?")
        .get(pairing_code);
      // #87: an UNKNOWN code is a brute-force guess - count it toward the per-IP lockout.
      if (!device) {
        pairLockout.recordFailure(ip);
        return res
          .status(404)
          .json({ error: "No device found with that pairing code" });
      }
      // An EXPIRED code is a legitimate-but-stale code (a slow rollout, not an attack), so it
      // does NOT count toward the lockout - it just asks the display to regenerate. This keeps
      // a bulk rollout from one office/NAT IP from locking itself out on expired codes.
      if (pairLockout.isCodeExpired(device.created_at)) {
        return res.status(410).json({
          error: "Pairing code expired - restart the display to get a new code",
        });
      }
      pairLockout.reset(ip); // a valid claim forgives prior failed attempts from this IP

      const countRow = await db
        .prepare("SELECT COUNT(*) as count FROM devices WHERE user_id = ?")
        .get(req.user.id);
      const deviceName = name || "Display " + (countRow.count + 1);
      await db
        .prepare(
          "UPDATE devices SET pairing_code = NULL, name = ?, user_id = ?, workspace_id = ?, status = 'online', updated_at = UNIX_TIMESTAMP() WHERE id = ?",
        )
        .run(deviceName, req.user.id, req.workspaceId, device.id);

      // Link fingerprint to user
      await db
        .prepare(
          "UPDATE device_fingerprints SET user_id = ?, device_id = ? WHERE device_id = ?",
        )
        .run(req.user.id, device.id, device.id);

      // Notify the device via WebSocket
      deviceNs
        .to(device.id)
        .emit("device:paired", { device_id: device.id, name: deviceName });

      const updated = await db
        .prepare("SELECT * FROM devices WHERE id = ?")
        .get(device.id);
      require("./lib/device-sanitize").stripDeviceSecrets(updated); // never leak device_token to clients
      // Phase 2.3: scope to the workspace the device was just claimed into.
      const { workspaceRoom, emitToWorkspace } = require("./lib/socket-rooms");
      emitToWorkspace(
        dashboardNs,
        workspaceRoom(updated.workspace_id),
        "dashboard:device-added",
        updated,
      );

      req.auditDeviceId = device.id; // the request carries the pairing code, not the ID
      res.json(updated);
    }),
  );

  // #146 Item C: GLOBAL download admission (lib/ota-download-guard) — concurrency + rate
  // caps + critical-band shed, NEVER per-IP (SNAT). Single bounded rolling state.
  const otaDownloadGuard = require("./lib/ota-download-guard");
  const otaDownloadState = otaDownloadGuard.prodState(); // #146 P3.8: shared singleton so /api/status can read stats

  app.get("/download/apk", (req, res) => {
    const apk = apkCache.get();
    if (!apk.exists) {
      return res
        .status(404)
        .send(
          `<!DOCTYPE html><html><head><title>APK Not Found</title><style>body{font-family:-apple-system,system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#0f172a;color:#e2e8f0}div{text-align:center;max-width:500px;padding:24px}h1{color:#f87171;font-size:24px}code{background:#1e293b;padding:2px 8px;border-radius:4px;font-size:14px}p{line-height:1.6;color:#94a3b8}</style></head><body><div><h1>APK Not Available</h1><p>The Android APK has not been compiled yet. In Docker, mount a built APK at <code>/data/BeamOS.apk</code>, or use the <a href="/player" style="color:#3b82f6">web player</a>.</p></div></body></html>`,
        );
    }

    const verdict = otaDownloadGuard.admit(otaDownloadState, getBand());
    if (verdict.summary) {
      console.log(
        `[ota] downloads last ${Math.round(config.otaDownloadWindowMs / 1000)}s: ${verdict.summary.served} served, ${verdict.summary.shed} shed (in-flight ${verdict.summary.inFlight})`,
      );
    }
    if (!verdict.allow) {
      res.setHeader("Retry-After", String(verdict.retryAfter));
      return res.status(verdict.status).json({
        error: "download capacity reached, retry shortly",
        retry_after: verdict.retryAfter,
      });
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      otaDownloadGuard.release(otaDownloadState);
    };
    res.on("finish", release);
    res.on("close", release);
    res.setHeader("Content-Type", "application/vnd.android.package-archive");
    res.setHeader("Content-Disposition", 'attachment; filename="BeamOS.apk"');
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(apk.path, (err) => {
      if (err) release();
    });
  });

  // SPA fallback for app routes. Unmatched /api/ paths return 404 so misrouted
  // clients fail fast instead of hanging until Cloudflare's 15s upstream timeout.
  app.get("*", (req, res) => {
    if (req.path.startsWith("/api/")) {
      return res.status(404).json({ error: "Not found" });
    }
    res.sendFile(path.join(config.frontendDir, "index.html"));
  });

  // JSON error-handling middleware. Registered last (Express requires error middleware -
  // 4 args - to come after all other app.use/routes). asyncHandler forwards every rejected
  // promise from route handlers/middleware to next(err), which lands here instead of
  // Express's default HTML error page or an uncaught-exception crash.
  app.use((err, req, res, next) => {
    console.error(`[error] ${req.method} ${pathForLog(req)}:`, loggable(err));
    if (res.headersSent) return next(err);
    // An exposed error may carry a machine-readable code (e.g. AUDIT_UNAVAILABLE).
    const body = { error: err.expose ? err.message : "Internal server error" };
    if (err.expose && typeof err.code === "string") body.code = err.code;
    res.status(err.status || 500).json(body);
  });

  const protocol = hasSsl ? "https" : "http";

  handleListenError(server, listenPort, portsToOpen[0].setting);
  server.listen(listenPort, "0.0.0.0", () => {
    console.log(`[boot] listening on :${listenPort} (${Math.round(performance.now())}ms since start)`);
    // Video thumbnails/duration need ffmpeg + ffprobe on PATH: warn clearly if missing.
    // Runs after listen and never throws, so it can't delay or stop startup.
    require("./lib/media-tools").checkMediaTools();
    console.log(`
╔══════════════════════════════════════════════════╗
║       BeamOS Server v${VERSION.padEnd(22).slice(0, 22)}║
║──────────────────────────────────────────────────║
║  Dashboard: ${protocol}://localhost:${String(listenPort).padEnd(5)}              ║
║  API:       ${protocol}://localhost:${String(listenPort).padEnd(5)}/api          ║
║  SSL:       ${hasSsl ? "ENABLED ✓" : "DISABLED (no certs found)"}${hasSsl ? "                       " : "         "}║
║──────────────────────────────────────────────────║
║  Listening on all interfaces (0.0.0.0)           ║
╚══════════════════════════════════════════════════╝
    `);
  });

  // Ref 2 Stage 2: which key secretbox encrypts DB fields with (a label, never key material).
  console.log(`  Data encryption key source: ${require("./lib/secretbox").KEY_SOURCE}
`);

  // If SSL is enabled, also start an HTTP server that redirects to HTTPS
  if (hasSsl) {
    const redirectApp = express();
    redirectApp.use((req, res) => {
      const host =
        req.headers.host?.replace(`:${config.port}`, `:${config.httpsPort}`) ||
        `localhost:${config.httpsPort}`;
      res.redirect(301, `https://${host}${req.url}`);
    });
    const redirectServer = http.createServer(redirectApp);
    handleListenError(redirectServer, config.port, "PORT");
    redirectServer.listen(config.port, "0.0.0.0", () => {
      console.log(
        `  HTTP redirect: http://localhost:${config.port} → https://localhost:${config.httpsPort}\n`,
      );
    });
  }
}

console.log(`[boot] modules loaded in ${Math.round(performance.now())}ms`);
boot().catch((err) => {
  console.error("[boot] fatal error during startup:", loggable(err));
  process.exit(1);
});

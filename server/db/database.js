const mysql = require("mysql2/promise");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const config = require("../config");
const {
  chunkedDelete,
  yieldTick,
  currentBand,
} = require("../lib/chunked-prune"); // #146 non-blocking sweeps
const mysqlTls = require("../lib/mysql-tls");

// Ref 2: refuse to start on an invalid MYSQL_SSL / missing CA / TLS+socket combo,
// BEFORE any connection exists. A no-op with MYSQL_SSL unset (off).
mysqlTls.validateMysqlTls(config);
const _plaintextWarning = mysqlTls.plaintextRemoteWarning(config);
if (_plaintextWarning) console.warn(_plaintextWarning);

const poolConfig = {
  host: config.mysqlHost,
  port: config.mysqlPort,
  user: config.mysqlUser,
  password: config.mysqlPassword,
  database: config.mysqlDatabase,
  waitForConnections: true,
  connectionLimit: config.mysqlPoolSize,
  decimalNumbers: true, // return DECIMAL/DOUBLE columns as JS numbers, not strings
};
if (config.mysqlSocketPath) poolConfig.socketPath = config.mysqlSocketPath;
const _sslOptions = mysqlTls.mysqlSslOptions(config);
if (_sslOptions) poolConfig.ssl = _sslOptions;

// Under `node --test`, or when a test file is run directly with plain node, refuse
// anything but the restricted test account on a test database.
const _entry = (process.argv[1] || '').replace(/\\/g, '/');
if (process.env.NODE_TEST_CONTEXT || /\/test\/.+\.test\.m?js$/.test(_entry)) require('../lib/test-db-guard').assertSafeTestDb({ database: config.mysqlDatabase, user: config.mysqlUser });

const pool = mysql.createPool(poolConfig);

// Behave like a default MySQL 8 everywhere: a server's my.ini can override sql_mode
// (the dev server's sets sql_mode=""), so pin MySQL 8's default per connection.
// 'connection' fires before the new connection is handed out, and its command queue
// is FIFO, so this SET runs before any caller's first query on it.
const MYSQL8_DEFAULT_SQL_MODE = "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";
pool.pool.on("connection", (conn) => {
  conn.query(`SET SESSION sql_mode = '${MYSQL8_DEFAULT_SQL_MODE}'`, (err) => {
    if (err) console.error(`[db] failed to set session sql_mode: ${err.message}`);
  });
});

// Thin wrapper reproducing better-sqlite3's Statement shape (.get/.all/.run) on top of
// mysql2/promise, so the ~800 existing `db.prepare(sql).get(...)`-style call sites across
// the app only need `await` added, not a rewrite. `queryable` is either the pool (ordinary,
// auto-connection-per-call queries) or a single PoolConnection (see transaction() below,
// where every statement in a transaction MUST run on the same connection).
function makeHandle(queryable) {
  return {
    prepare(sql) {
      return {
        async get(...params) {
          const [rows] = await queryable.query(sql, params);
          return rows[0];
        },
        async all(...params) {
          const [rows] = await queryable.query(sql, params);
          return rows;
        },
        async run(...params) {
          const [result] = await queryable.query(sql, params);
          // Field names match better-sqlite3's RunResult so `.changes` / `.lastInsertRowid`
          // call sites keep working unchanged.
          return {
            changes: result.affectedRows,
            lastInsertRowid: result.insertId,
          };
        },
      };
    },
    // Raw execute, no params - for DDL and other statements the .prepare() shape doesn't fit.
    async exec(sql) {
      await queryable.query(sql);
    },
  };
}

// better-sqlite3's db.transaction(fn) ran fn's body against the SAME (single, synchronous)
// connection, so callers could freely mix pre-prepared statements bound to the outer `db`.
// With a connection pool that guarantee doesn't hold automatically - every statement in a
// transaction must be pinned to one PoolConnection. So transaction(fn) here returns an async
// function that hands fn a TRANSACTION-SCOPED handle (same .prepare/.exec shape) as its first
// argument; callers MUST use that handle (not the outer `db`) for every statement that needs
// to participate in the transaction. Commits on success, rolls back and rethrows on any error.
function transaction(fn) {
  return async (...args) => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const tx = makeHandle(conn);
      const result = await fn(tx, ...args);
      await conn.commit();
      return result;
    } catch (e) {
      try {
        await conn.rollback();
      } catch (_) {
        /* connection may already be broken - the original error is what matters */
      }
      throw e;
    } finally {
      conn.release();
    }
  };
}

// Retries `fn` when it fails with MySQL's deadlock error (ER_LOCK_DEADLOCK, errno
// 1213). InnoDB's deadlock detector picks a "victim" transaction and kills it with
// exactly this error so the loser can retry — MySQL's own docs recommend doing just
// that ("roll back the transaction and try it again"), rather than trying to prevent
// every possible lock-order collision up front. Any other error passes straight
// through on the very first attempt, unretried. `fn` should wrap a WHOLE
// db.transaction() call (not a bare individual statement) so a mid-sequence failure
// rolls back everything this attempt already did before the retry re-runs from
// scratch — retrying only the failing statement risks re-doing a write whose earlier
// sibling statement already committed. Small jittered backoff between attempts so
// two colliding retriers don't immediately re-collide in lockstep.
// retries=6/baseDelayMs=20, verified against a real repro (concurrent device:heartbeat
// transactions for the SAME device_id, real MySQL 8.0, scratch script, 2 independent runs):
// at the REALISTIC trigger scale (2-3 overlapping heartbeats, matching an old socket's
// in-flight handler racing a just-reconnected new one) - 81 and equivalent real
// ER_LOCK_DEADLOCK errors were thrown and caught across 90 concurrent calls, 100% of
// which recovered via retry with ZERO hard failures. Pushed to an artificial 40-way
// concurrent worst case (same device_id), retries=6 caught 700+ real deadlocks per run
// but did NOT fully eliminate them - ~15-20% of calls (33-42 of 200) still exhausted
// all 6 retries and failed outright. So: safe margin for the actual production trigger,
// but not a guarantee under extreme contention - if fleet-wide reconnect storms ever hit
// that level for one device_id, raise `retries` or add caller-side handling for the
// still-possible hard failure. Sequential (non-concurrent) calls always succeed in
// exactly 1 attempt (never spuriously retried) and this path was NOT measurably slower
// than the pre-fix separate-statement version in the common case (measured ~2ms FASTER
// on average across two runs, within noise - not a claimed improvement, just confirmation
// of no added overhead).
async function retryOnDeadlock(fn, { retries = 6, baseDelayMs = 20 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (e.code !== "ER_LOCK_DEADLOCK" || attempt >= retries) throw e;
      const delay = baseDelayMs * 2 ** attempt + Math.random() * baseDelayMs;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

const db = {
  ...makeHandle(pool),
  transaction,
  retryOnDeadlock,
  async close() {
    await pool.end();
  },
};

// A single connection as { db, close }, for a script that must not use the pool
// (scripts/remove-readable-pii.js).
async function connectOne() {
  const conn = await pool.getConnection();
  return { db: makeHandle(conn), close: async () => conn.destroy() };
}

// Forward migrations for the LIVE MySQL schema, applied idempotently at every boot. Empty
// at cutover time because server/db/schema.sql already IS the full target shape (every
// historical SQLite ALTER TABLE / CREATE TABLE from the old inline migrations array, and
// from scripts/migrate-multitenancy.js, was folded directly into schema.sql - see that
// file's header). This array - and the apply loop below - exist so the NEXT schema change
// has a ready-made idempotent home; add plain ALTER/CREATE statements here going forward.
//
// NOTE: a non-empty batch here triggers a full mysqldump on EVERY boot (see
// applyMigrations -> snapshotDatabase). For a plain "add a nullable column" the
// lighter home is schema-check.js's REQUIRED_COLUMNS, which only ALTERs when the
// column is actually absent and never snapshots - that's where Ref 32's
// device_telemetry.latitude/longitude live.
const migrations = [];

// MySQL error codes that mean "this DDL already happened" - benign on a re-run, same
// discipline the old SQLite version used for "duplicate column name" / "already exists".
const BENIGN_DDL_ERRORS = new Set([
  "ER_DUP_FIELDNAME", // ALTER TABLE ... ADD COLUMN, column already exists
  "ER_TABLE_EXISTS_ERROR", // CREATE TABLE, table already exists
  "ER_DUP_KEYNAME", // CREATE INDEX, index already exists
]);

async function applyMigrations(h = db) {
  if (migrations.length === 0) return;

  // A real (non-empty) migration batch snapshots the DB first - see snapshotDatabase().
  await snapshotDatabase("pre-migration");

  let applied = 0;
  for (const sql of migrations) {
    try {
      await h.exec(sql);
      applied++;
    } catch (e) {
      if (!BENIGN_DDL_ERRORS.has(e.code)) {
        console.error(`[migrate] FAILED: ${sql}\n          -> ${e.message}`);
      }
    }
  }
  if (applied > 0) console.log(`[migrate] applied ${applied} new migration(s)`);
}

// mysqldump-based snapshot, the MySQL equivalent of the old SQLite pre-migration file copy
// (fs.copyFileSync was instant because SQLite IS a file; MySQL has no such free lunch, so
// this shells out to mysqldump - see the "migration safety net" decision in the migration
// plan). Best-effort: a dump failure is logged loudly but does not block boot, since an
// empty `migrations` array (the common case) never calls this at all.
async function snapshotDatabase(label) {
  const dir = path.join(__dirname, "backups");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = path.join(dir, `${config.mysqlDatabase}.${label}-${ts}.sql`);
  // Ref 2: same verified TLS as the pool ([] when MYSQL_SSL=off).
  let tlsArgs;
  try {
    tlsArgs = await mysqlTls.resolveMysqldumpTlsArgs(config);
  } catch (e) {
    console.error(
      `[snapshot] mysqldump skipped (continuing anyway): ${e.message}`,
    );
    return;
  }
  const args = [
    `--host=${config.mysqlHost}`,
    `--port=${config.mysqlPort}`,
    `--user=${config.mysqlUser}`,
    ...tlsArgs,
    `--result-file=${outPath}`,
    "--single-transaction",
    "--routines",
    "--triggers",
    config.mysqlDatabase,
  ];
  await new Promise((resolve) => {
    execFile(
      "mysqldump",
      args,
      { env: { ...process.env, MYSQL_PWD: config.mysqlPassword } },
      (err) => {
        if (err) {
          console.error(
            `[snapshot] mysqldump failed (continuing anyway): ${err.message}`,
          );
        } else {
          console.log(`[snapshot] pre-migration backup written: ${outPath}`);
        }
        resolve();
      },
    );
  });
}

// Boot-time invariants, re-asserted on EVERY start (not migrations - no schema_migrations
// gating). Ported as-is from the SQLite version's unconditional post-migration UPDATEs.
async function enforceBootInvariants(h = db) {
  // BeamOS: force every plan tier to be unlimited on every boot, regardless of what's
  // already in the database (covers existing installs where old limited rows were
  // inserted before this was the default, and any future ones too).
  await h.exec(`
    UPDATE plans SET max_devices = -1, max_storage_mb = -1,
      remote_control = 1, remote_url = 1, priority_support = 1
  `);
  // BeamOS: clear any trial timer on every account, every boot - permanently prevents the
  // (disabled) auto-downgrade logic from ever mattering.
  await h.exec(`UPDATE users SET trial_started = NULL`);
}

// Splits a .sql file into individual executable statements: strips `--` comments
// (full-line and trailing), then splits on `;`. Good enough for OUR schema.sql, which
// we fully control and which contains no semicolons inside string literals - not a
// general-purpose SQL parser.
function splitSqlStatements(sql) {
  const withoutComments = sql
    .split("\n")
    .map((line) => {
      const i = line.indexOf("--");
      return i === -1 ? line : line.slice(0, i);
    })
    .join("\n");
  return withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Applies schema.sql statement-by-statement (see BENIGN_DDL_ERRORS / splitSqlStatements
// above) so it can safely re-run on every boot: CREATE TABLE IF NOT EXISTS and INSERT
// IGNORE are natively idempotent, and the standalone CREATE INDEX statements (MySQL has
// no CREATE INDEX IF NOT EXISTS) fall back to swallowing "duplicate key name".
async function applySchema(h = db) {
  const schemaSql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  for (const stmt of splitSqlStatements(schemaSql)) {
    try {
      await h.exec(stmt);
    } catch (e) {
      if (!BENIGN_DDL_ERRORS.has(e.code)) {
        console.error(`[schema] FAILED: ${stmt}\n         -> ${e.message}`);
        throw e;
      }
    }
  }
}

let _initialized = false;

// BOOT_LOCK_WAIT_TIMEOUT_S: how long a startup schema statement may wait for a metadata
// lock. Unset/empty -> 60. Anything but a whole number of seconds in 1..31536000
// (MySQL's lock_wait_timeout range) is refused with a startup error.
const BOOT_LOCK_WAIT_TIMEOUT_DEFAULT_S = 60;
function resolveBootLockWaitTimeout(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return BOOT_LOCK_WAIT_TIMEOUT_DEFAULT_S;
  const s = String(raw).trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1 || n > 31536000) {
    throw new Error(`BOOT_LOCK_WAIT_TIMEOUT_S must be a whole number of seconds from 1 to 31536000 (got "${s}")`);
  }
  return n;
}

// Runs one startup phase, logging "[db] <phase> ..." at the start and
// "[db] <phase> done in <ms>ms" at the end (so a stall shows which phase it is in);
// a lock-wait timeout becomes an error naming the phase.
async function startupPhase(name, lockWaitS, fn) {
  const t0 = performance.now();
  console.log(`[db] ${name} ...`);
  try {
    const result = await fn();
    console.log(`[db] ${name} done in ${Math.round(performance.now() - t0)}ms`);
    return result;
  } catch (e) {
    if (e && (e.code === "ER_LOCK_WAIT_TIMEOUT" || e.errno === 1205)) {
      throw new Error(
        `startup phase ${name} gave up after ${lockWaitS}s waiting for a database lock ` +
          `(ER_LOCK_WAIT_TIMEOUT / 1205: ${e.sqlMessage || e.message}). Another session holds a ` +
          `conflicting lock on a table this phase changes; end that session and restart ` +
          `(BOOT_LOCK_WAIT_TIMEOUT_S=${lockWaitS}).`,
        { cause: e },
      );
    }
    throw e;
  }
}

// The startup schema phases, all on ONE connection whose session lock_wait_timeout is
// lockWaitS - so a metadata-lock stall (DDL waiting behind another session's open
// transaction) fails with ER_LOCK_WAIT_TIMEOUT instead of waiting MySQL's default of one
// year. `conn` is a single connection (pool.getConnection() or mysql2 createConnection);
// the caller owns it and must not hand it back to a pool with the setting still on.
async function runStartupSchema(conn, lockWaitS) {
  await conn.query("SET SESSION lock_wait_timeout = ?", [lockWaitS]);
  const h = makeHandle(conn);
  await startupPhase("applySchema", lockWaitS, () => applySchema(h));
  await startupPhase("applyMigrations", lockWaitS, () => applyMigrations(h));
  await startupPhase("enforceBootInvariants", lockWaitS, () => enforceBootInvariants(h));

  const { verifyAndRepairSchema } = require("../lib/schema-check");
  await startupPhase("verifyAndRepairSchema", lockWaitS, () => verifyAndRepairSchema(h));

  // Ref 17: chain any pre-existing activity_log rows into the tamper-evident hash
  // chain (one-time per row; a no-op once every row is chained). Runs here -
  // after the columns are guaranteed present, before the server accepts requests
  // - so there are never concurrent writes racing the backfill.
  const { backfillChain } = require("../lib/activity-chain");
  await startupPhase("backfillChain", lockWaitS, () => backfillChain(h));
}

// Call once at boot (server.js), BEFORE registering routes/socket handlers. Creates the
// schema (idempotent - safe on every restart), applies any pending forward migrations,
// re-asserts boot invariants, and fails loudly (verifyAndRepairSchema) if the resulting
// schema is still missing something the code requires.
// An older database with readable personal data is refused before anything is changed
// (lib/pii-key-check.js). preparing: for scripts/encrypt-existing-pii.js, which converts it.
async function initDb({ preparing = false } = {}) {
  if (_initialized) return db;
  const lockWaitS = resolveBootLockWaitTimeout(config.bootLockWaitTimeoutS);

  // The startup statements run on one dedicated connection (runStartupSchema), which is
  // destroyed afterwards so its session lock_wait_timeout never reaches the pool.
  console.log("[db] connecting");
  const conn = await pool.getConnection();
  try {
    // Ref 2: start-up proof that the pool really negotiated TLS (null when off).
    // Runs before anything else touches the DB, and before server.js listens.
    const cipher = await mysqlTls.assertMysqlTlsActive(conn, config);
    if (cipher) console.log(`[db] MySQL TLS active: ${cipher} (${config.mysqlSsl})`);

    if (!preparing) await require("../lib/pii-key-check").refuseReadableColumns(makeHandle(conn));
    await runStartupSchema(conn, lockWaitS);
  } finally {
    conn.destroy();
  }

  // Warm the app_settings in-memory cache (lib/app-settings.js) so its get()/getBool()
  // reads - called synchronously inline in the /api/status hot path - never race an
  // empty cache. Required lazily (not at module top) to avoid a require cycle:
  // app-settings.js itself requires this module for `db`.
  const appSettings = require("../lib/app-settings");
  await appSettings.__reload();

  _initialized = true;
  console.log(
    `[db] MySQL ready (${config.mysqlHost}:${config.mysqlPort}/${config.mysqlDatabase})`,
  );
  return db;
}

// ===================== ONGOING MAINTENANCE (not boot migrations) =====================

// #146 hardening — device_status_log retention sweep. NEVER blocks the loop:
//   - PER DEVICE, walking distinct device_ids via a seek (`WHERE device_id > ? ORDER BY
//     device_id LIMIT 1`);
//   - each device's backlog trims in bounded batches with a yield between batches AND
//     between devices (chunked-prune.js);
//   - async + re-entrancy-guarded so overlapping interval fires don't stack;
//   - band-gated on the INTERVAL (skip while loaded), un-gated at STARTUP so a bloated
//     table self-heals on next deploy without a restart.
// Rides idx_device_status_log_device_ts(device_id, timestamp).
let _statusPruneRunning = false;
let _lastPrune = { deleted: 0, ms: 0, at: 0 }; // #146 P3.8: soak observability
let _sweepsTotal = 0; // #146: prune sweeps completed (confirm it's firing, not stalled)
function getMaintenanceStats() {
  return {
    ..._lastPrune,
    running: _statusPruneRunning,
    sweepsTotal: _sweepsTotal,
  };
}
async function pruneStatusLog(opts = {}) {
  if (_statusPruneRunning) return 0; // re-entrancy: work runs once
  if (
    opts.bandGate &&
    config.maintenanceBandGateEnabled &&
    currentBand() !== "normal"
  )
    return 0;
  _statusPruneRunning = true;
  const _t0 = Date.now();
  try {
    const batch = config.statusLogPruneBatch;
    const cap = config.statusLogMaxRowsPerDevice;
    const cutoff =
      Math.floor(Date.now() / 1000) -
      Math.round(config.statusLogRetentionDays * 86400);
    const nextDevice = db.prepare(
      "SELECT device_id FROM device_status_log WHERE device_id > ? ORDER BY device_id LIMIT 1",
    );
    const delOld = db.prepare(
      "DELETE FROM device_status_log WHERE id IN (SELECT id FROM (SELECT id FROM device_status_log WHERE device_id = ? AND timestamp < ? LIMIT ?) x)",
    );
    const delCap =
      cap > 0
        ? db.prepare(
            "DELETE FROM device_status_log WHERE id IN (SELECT id FROM (SELECT id FROM device_status_log WHERE device_id = ? ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?) x)",
          )
        : null;

    let total = 0,
      lastDev = "";
    for (;;) {
      const row = await nextDevice.get(lastDev); // O(log n) index seek to next distinct device_id
      if (!row) break;
      lastDev = row.device_id;
      // 1) retention — drop rows older than the window, in batches
      total += (
        await chunkedDelete(
          async (lim) => (await delOld.run(lastDev, cutoff, lim)).changes,
          { batch },
        )
      ).deleted;
      // 2) cap — drop rows beyond the newest `cap` (OFFSET cap skips the kept rows), in batches
      if (delCap)
        total += (
          await chunkedDelete(
            async (lim) => (await delCap.run(lastDev, lim, cap)).changes,
            { batch },
          )
        ).deleted;
      await yieldTick(); // breathe between devices
    }
    if (total > 0)
      console.log(
        `[status-log] pruned ${total} row(s) (per-device, newest ${cap}/device + ${config.statusLogRetentionDays}d retention, batches of ${batch})`,
      );
    _lastPrune = {
      deleted: total,
      ms: Date.now() - _t0,
      at: Math.floor(Date.now() / 1000),
    };
    _sweepsTotal += 1;
    return total;
  } catch (_) {
    return 0;
  } finally {
    _statusPruneRunning = false;
  }
}

// Prune old telemetry (keep last 24h worth at 15s intervals = ~5760, cap at 6000).
// #146: BOUNDED single statement — delete at most statusLogPruneBatch rows beyond the
// newest 6000 (OFFSET 6000). Runs per-heartbeat (deviceSocket.js), so it keeps up
// incrementally; a post-downtime backlog trims over several heartbeats, never one giant
// DELETE. Rides idx_telemetry_device(device_id, reported_at DESC).
const TELEMETRY_PRUNE_SQL =
  "DELETE FROM device_telemetry WHERE id IN (SELECT id FROM (SELECT id FROM device_telemetry WHERE device_id = ? ORDER BY reported_at DESC LIMIT ? OFFSET 6000) x)";
// `dbh` defaults to the plain pool-backed `db`, but a caller building an atomic
// INSERT+prune transaction (ws/deviceSocket.js's device:heartbeat handler, hardened
// against a real InnoDB deadlock the two statements could hit racing a concurrent
// heartbeat for the same device_id — see retryOnDeadlock above) can pass its
// transaction-scoped `tx` handle instead, so the prune participates in the SAME
// transaction rather than auto-committing as its own separate statement.
async function pruneTelemetry(deviceId, dbh = db) {
  await dbh.prepare(TELEMETRY_PRUNE_SQL).run(deviceId, config.statusLogPruneBatch);
}

// Prune old screenshots (keep only latest per device)
async function pruneScreenshots(deviceId) {
  const old = await db
    .prepare(
      `
    SELECT filepath FROM screenshots
    WHERE device_id = ? AND id NOT IN (
      SELECT id FROM (SELECT id FROM screenshots WHERE device_id = ? ORDER BY captured_at DESC LIMIT 1) x
    )
  `,
    )
    .all(deviceId, deviceId);

  for (const row of old) {
    const fullPath = path.join(config.screenshotsDir, row.filepath);
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  }

  await db
    .prepare(
      `
    DELETE FROM screenshots
    WHERE device_id = ? AND id NOT IN (
      SELECT id FROM (SELECT id FROM screenshots WHERE device_id = ? ORDER BY captured_at DESC LIMIT 1) x
    )
  `,
    )
    .run(deviceId, deviceId);
}

module.exports = {
  db,
  initDb,
  pruneTelemetry,
  pruneScreenshots,
  pruneStatusLog,
  getMaintenanceStats,
  connectOne,
  resolveBootLockWaitTimeout,
  runStartupSchema,
};

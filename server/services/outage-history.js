'use strict';

// Ref 51 (SLA Dashboard) Stage 2 — long-term outage recorder.
//
// device_status_log is pruned to ~3 days (config.statusLogRetentionDays), so MTTR
// computed straight off it can only look back 3 days. device_usage_daily already
// solved exactly this for uptime % — a durable rollup accrued off a frequent job.
// This is the same shape for outages.
//
// Every OUTAGE_HISTORY_INTERVAL_MS (default 30 min — a ~144x margin under the
// 3-day retention window, so no outage's rows can age out unseen between two
// sweeps) this service:
//   1. runs the SHARED detector (lib/outage-detection.js — the identical LAG/LEAD
//      query GET /sla-overview uses) over the last `lookback` seconds, platform-wide;
//   2. inserts every COMPLETED outage (offline -> back online) not already in
//      outage_history;
//   3. prunes outage_history beyond retention (chunked).
//
// Idempotency: the UNIQUE (device_id, started_at) constraint on outage_history is
// the guarantee — a re-run over an already-processed window cannot create a
// duplicate. The in-window "already recorded?" prefilter is just an optimisation
// so a normal re-run does zero write work rather than N caught constraint errors.
//
// Follows report-digest.js / screenshot-scheduler.js: setInterval, async tick,
// .catch-guarded so a rejection can't become a fatal unhandled rejection. Never
// throws out of runOutageHistory().

const { db: defaultDb } = require('../db/database');
const { loggable } = require('../lib/pii-fields');
const config = require('../config');
const { detectOutages } = require('../lib/outage-detection');
const { classifyOutage } = require('../lib/outage-cause');
const { chunkedDelete } = require('../lib/chunked-prune');

// MySQL ER_DUP_ENTRY (1062) / better-sqlite3 SQLITE_CONSTRAINT_* — the unique
// constraint firing is the expected, benign "already recorded" path.
function isDuplicateKeyError(e) {
  const s = `${e && e.code} ${e && e.message}`;
  return /ER_DUP_ENTRY|SQLITE_CONSTRAINT|Duplicate entry|UNIQUE constraint failed/i.test(s);
}

// Testable core. `dbh` defaults to the shared pool handle; `opts.now` (ms|Date)
// and `opts.retentionDays` are injectable for deterministic tests.
// Returns { scanned, completed, inserted, pruned, causeTally }. Never throws.
// causeTally is { likely_cause -> count } over the rows inserted this run.
async function runOutageHistory(dbh = defaultDb, opts = {}) {
  const nowSec = Math.floor((opts.now ? new Date(opts.now).getTime() : Date.now()) / 1000);
  // Re-scan the full retention window every run: detection is a single indexed
  // query and the prefilter + UNIQUE constraint dedupe, so the cost is trivial
  // and nothing can slip through a gap between sweeps.
  const lookbackSec = Math.round(config.statusLogRetentionDays * 86400);
  const sinceEpoch = nowSec - lookbackSec;
  const retentionDays =
    opts.retentionDays != null ? opts.retentionDays : config.outageHistoryRetentionDays;

  let scanned = 0;
  let completed = 0;
  let inserted = 0;
  let pruned = 0;
  const causeTally = {};

  try {
    const outages = await detectOutages(dbh, { sinceEpoch, untilEpoch: nowSec });
    scanned = outages.length;

    // Prefilter: which (device_id, started_at) pairs in this window are already
    // recorded. Rides idx_outage_history_started.
    const known = new Set(
      (
        await dbh
          .prepare('SELECT device_id, started_at FROM outage_history WHERE started_at >= ?')
          .all(sinceEpoch)
      ).map((r) => `${r.device_id} ${r.started_at}`),
    );

    const ins = dbh.prepare(
      'INSERT INTO outage_history (device_id, workspace_id, started_at, ended_at, duration_seconds, likely_cause) VALUES (?, ?, ?, ?, ?, ?)',
    );

    for (const o of outages) {
      if (o.outage_end == null) continue; // still ongoing — not a completed outage
      if (o.workspace_id == null) continue; // device gone — can't scope it (JOIN normally excludes these)
      completed++;
      if (known.has(`${o.device_id} ${o.outage_start}`)) continue;
      // Step 5 Stage A: pin down a likely root cause NOW, while the pre-outage
      // device_telemetry rows still exist. A classification failure must not
      // block the outage record - fall back to 'unknown'.
      let likelyCause = 'unknown';
      try {
        likelyCause = await classifyOutage(dbh, o, outages);
      } catch (e) {
        console.error(
          `[outage-history] cause classification failed for ${o.device_id}@${o.outage_start}: ${e.message}`,
        );
      }
      try {
        await ins.run(
          o.device_id,
          o.workspace_id,
          o.outage_start,
          o.outage_end,
          o.outage_end - o.outage_start,
          likelyCause,
        );
        inserted++;
        causeTally[likelyCause] = (causeTally[likelyCause] || 0) + 1;
      } catch (e) {
        if (!isDuplicateKeyError(e)) throw e;
        // Concurrent tick already wrote it — the constraint did its job.
      }
    }

    // Retention prune (chunked, id-subquery form so it rides an index and works
    // on every engine). Cheap: one drained loop over a low-write table.
    const cutoff = nowSec - Math.round(retentionDays * 86400);
    pruned = (
      await chunkedDelete(
        async (lim) =>
          (
            await dbh
              .prepare(
                'DELETE FROM outage_history WHERE id IN (SELECT id FROM (SELECT id FROM outage_history WHERE started_at < ? LIMIT ?) x)',
              )
              .run(cutoff, lim)
          ).changes,
        { batch: config.statusLogPruneBatch },
      )
    ).deleted;

    const causeSummary = Object.entries(causeTally)
      .sort((a, b) => b[1] - a[1])
      .map(([c, n]) => `${n} ${c}`)
      .join(', ');
    console.log(
      `[outage-history] tick: scanned ${scanned} transition(s), ${completed} completed, ${inserted} new row(s)` +
        (causeSummary ? ` (${causeSummary})` : '') +
        (pruned ? `, ${pruned} pruned` : ''),
    );
  } catch (e) {
    console.error(`[outage-history] tick failed:`, loggable(e));
  }

  return { scanned, completed, inserted, pruned, causeTally };
}

function startOutageHistoryRecorder() {
  const interval = config.outageHistoryIntervalMs;
  // Kick one run now so outage_history is warm within seconds of boot — a fresh
  // deploy otherwise reports null MTTR until the first interval fires.
  runOutageHistory().catch((e) =>
    console.error(`[outage-history] initial run failed:`, loggable(e)),
  );
  const timer = setInterval(() => {
    runOutageHistory().catch((e) =>
      console.error(`[outage-history] tick failed:`, loggable(e)),
    );
  }, interval);
  if (timer.unref) timer.unref();
  console.log(`Outage history recorder started (every ${Math.round(interval / 1000)}s)`);
  return timer;
}

module.exports = { startOutageHistoryRecorder, runOutageHistory, isDuplicateKeyError };

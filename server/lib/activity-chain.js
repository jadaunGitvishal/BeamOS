'use strict';

// ============================================================================
//  Ref 17 — tamper-evident hash chaining for activity_log.
//
//  Every audit row carries:
//    - entry_hash: SHA-256 over the row's core, meant-to-be-permanent content
//    - prev_hash:  the immediately-preceding row's entry_hash
//  so any later edit, deletion, or reordering of a row breaks the chain from
//  that point forward and the verifier (verifyChain / GET /api/activity/
//  verify-integrity) pinpoints where.
//
//  ---- EXACTLY what feeds entry_hash --------------------------------------
//  computeEntryHash hashes a JSON array of, IN THIS ORDER:
//
//      [ prev_hash, user_id, action, details, ip_address, created_at ]
//
//  details and ip_address are stored only encrypted (lib/pii-fields.js), but the
//  hash is always made from their ORIGINAL text. So converting, re-encrypting or
//  retiring a key never changes a hash. A value that can't be decrypted can't be
//  checked: verifyChain() reports the row as 'unreadable'.
//
//  A JSON array is used so field boundaries are unambiguous and null is
//  distinct from the empty string.
//
//  Included:
//    prev_hash    - chains this entry to all history before it
//    user_id      - who
//    action       - what
//    details      - specifics (email attempted, resource name, refusal reason…)
//    ip_address   - from where
//    created_at   - when (UNIX seconds; appendEntry sets it explicitly so the
//                   stored value and the hashed value always agree)
//
//  Deliberately EXCLUDED:
//    workspace_id, organization_id
//        Legitimately set to NULL by ON DELETE SET NULL when a workspace or org
//        is deleted. Hashing them would turn a lawful account-deletion cascade
//        into a false "tampering" signal. They still ride on the row, just
//        outside the integrity envelope.
//    id
//        Assigned by AUTO_INCREMENT only after the row is built. Row ORDER is
//        already pinned by the prev_hash linkage (and created_at).
//    device_id, acting_user_id, was_acting_as
//        Not part of Ref 17's "core permanent fields" list. They are stored but
//        not covered by the hash.
//
//  ---- Concurrency (the correctness-critical part) -----------------------
//  appendEntry() runs lock + read-head + insert + advance-head inside ONE
//  transaction. The first statement is an UPDATE of the single activity_log_chain
//  row (id=1) - which takes an exclusive lock on that row (InnoDB locks the row
//  an UPDATE matches whether or not a value changes). A second concurrent append
//  blocks on that lock until the first commits, and only then reads last_hash -
//  by which point it is the first append's freshly-written hash. Two entries
//  therefore can NEVER chain from the same predecessor, so the chain cannot fork
//  under concurrent logActivity().
//
//  The head is read with SELECT ... FOR UPDATE (a locking read: always the latest
//  committed row, never the transaction's REPEATABLE READ snapshot). That matters
//  for appendInTx on a CALLER's transaction (services/activity.js auditInTx,
//  pruneChain), where earlier statements may already have fixed an older snapshot.
//
//  ---- Known limitation --------------------------------------------------
//  Deleting the CURRENT newest row(s) (tail truncation) leaves no successor to
//  notice the missing link. activity_log_chain.last_hash still points past the
//  deleted rows, so verifyChain() flags a head mismatch — but it cannot say
//  which rows were removed, only that some were. Middle deletions are pinpointed.
// ============================================================================

const crypto = require('crypto');
const { asText, encOf, contextOf, write } = require('./pii-fields');
const { piiCrypto, PiiCryptoError } = require('./pii-crypto');
const { readableColumns } = require('./pii-copies');

// The prev_hash of the very first row ever. Fixed and permanent.
const GENESIS_PREV_HASH = '0'.repeat(64);

function computeEntryHash({ prev_hash, user_id, action, details, ip_address, created_at }) {
  const payload = JSON.stringify([
    prev_hash,
    user_id ?? null,
    action ?? null,
    details ?? null,
    ip_address ?? null,
    Number(created_at),
  ]);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

// How to read the original details and ip_address: { select, read }. While an older database
// is being converted, its readable columns are still there, and they are the original.
//   read(row) -> { details, ip_address, unreadable: [columns that can't be decrypted] }
async function contentReader(db, pii = piiCrypto()) {
  const readable = (await readableColumns(db)).activity_log || [];
  const columns = ['details', 'ip_address'];
  const read = (row) => {
    const out = { unreadable: [] };
    for (const c of columns) {
      try {
        out[c] = readable.includes(c) ? row[c] : pii.decrypt(row[encOf(c)], contextOf('activity_log', c));
      } catch (e) {
        if (!(e instanceof PiiCryptoError)) throw e;
        out.unreadable.push(c);
      }
    }
    return out;
  };
  return { select: columns.map((c) => (readable.includes(c) ? c : encOf(c))).join(', '), read, encrypted: readable.length < columns.length };
}

// Append one audit row, chained. Concurrency-safe (see the header). `db` is the
// wrapper from db/database.js. Returns { id, entry_hash, prev_hash }.
//
// Callers pass whatever subset of fields they have; the rest default to NULL.
// created_at defaults to "now" (UNIX seconds) and is what gets hashed.
async function appendEntry(db, fields = {}) {
  // db.transaction(fn) returns a runner; invoke it (trailing ()) to actually run.
  return db.transaction((tx) => appendInTx(tx, fields))();
}

// The body of appendEntry, on a caller's transaction handle `tx` (every statement
// runs on that one connection and commits/rolls back with the caller's work).
// pruneChain() uses it so its audit:pruned entry is chained inside the prune's own
// transaction. Re-taking the row lock is harmless when the caller already holds it.
async function appendInTx(tx, fields = {}) {
  const {
    user_id = null,
    device_id = null,
    action,
    workspace_id = null,
    organization_id = null,
    acting_user_id = null,
    was_acting_as = 0,
    created_at = Math.floor(Date.now() / 1000),
  } = fields;

  if (!action) throw new Error('appendEntry: action is required');
  // The hash is over exactly the text that is saved.
  const details = asText(fields.details), ip_address = asText(fields.ip_address);
  // A value that can't be encrypted throws here: no entry, and no change that needs one.
  const personal = write('activity_log', { details, ip_address });

  // (1) Take the exclusive lock: an UPDATE of chain row 1 serializes every
  // concurrent append here (see the header). Doubles as the "chain last
  // touched" timestamp.
  await lockChainRow(tx);

  // (2) Read the head. We hold the row lock, so this is the true current head
  // even if another append was racing us a moment ago.
  const head = await tx
    .prepare('SELECT last_hash, entry_count FROM activity_log_chain WHERE id = 1 FOR UPDATE')
    .get();
  const prev_hash = head.last_hash;
  const entry_hash = computeEntryHash({ prev_hash, user_id, action, details, ip_address, created_at });

  const res = await tx.prepare(
    `INSERT INTO activity_log
       (user_id, device_id, action, workspace_id, organization_id, acting_user_id, was_acting_as,
        created_at, prev_hash, entry_hash, ${personal.columns})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${personal.marks})`,
  ).run(
    user_id, device_id, action, workspace_id, organization_id, acting_user_id, was_acting_as ? 1 : 0,
    created_at, prev_hash, entry_hash, ...personal.values,
  );

  await tx
    .prepare('UPDATE activity_log_chain SET last_hash = ?, entry_count = entry_count + 1, updated_at = ? WHERE id = 1')
    .run(entry_hash, Math.floor(Date.now() / 1000));

  return { id: res.lastInsertRowid, entry_hash, prev_hash };
}

async function lockChainRow(tx) {
  const locked = await tx
    .prepare('UPDATE activity_log_chain SET updated_at = ? WHERE id = 1')
    .run(Math.floor(Date.now() / 1000));
  if (!locked.changes) {
    // Should never happen: schema.sql seeds row 1 and backfillChain() re-asserts
    // it at boot. Fail loudly rather than silently forking from genesis.
    throw new Error('activity_log_chain row 1 is missing — run backfillChain()');
  }
}

// The audit:pruned entry's action. verifyChain() cross-checks the newest one
// against the checkpoint on activity_log_chain.
const PRUNED_ACTION = 'audit:pruned';

// Retention pruning that keeps the chain verifiable. Removes ONE clean, id-ordered
// block from the START of the chain: every row with id < boundaryId, where
// boundaryId is the id of the first row (in id order) whose created_at is inside
// the window (>= cutoffEpoch). Never deletes by created_at alone, so an
// out-of-order old row after an in-window row survives and no middle gap can
// appear. If no row is inside the window the block is every row; the new
// audit:pruned entry is then the only survivor.
//
// In ONE transaction, holding the same activity_log_chain row lock appendEntry
// takes (so concurrent logActivity calls queue behind it): delete the block,
// record the checkpoint (anchor_id/anchor_hash = the newest deleted row, the
// prev_hash the first survivor links to; pruned_count += N), and chain an
// audit:pruned entry describing it. All of it commits together or not at all.
// Nothing old enough -> { pruned: 0 }, no changes, no audit:pruned entry.
async function pruneChain(db, { cutoffEpoch, now = Math.floor(Date.now() / 1000), userId = null } = {}) {
  const cutoff = Number(cutoffEpoch);
  if (!Number.isFinite(cutoff)) throw new Error('pruneChain: cutoffEpoch is required');

  return db.transaction(async (tx) => {
    await lockChainRow(tx);

    const inWindow = await tx
      .prepare('SELECT MIN(id) AS id FROM activity_log WHERE created_at >= ?')
      .get(cutoff);
    let boundaryId;
    if (inWindow && inWindow.id != null) {
      boundaryId = Number(inWindow.id);
    } else {
      const newest = await tx.prepare('SELECT MAX(id) AS id FROM activity_log').get();
      if (!newest || newest.id == null) return { pruned: 0, cutoff };
      boundaryId = Number(newest.id) + 1;
    }

    const last = await tx
      .prepare('SELECT id, entry_hash FROM activity_log WHERE id < ? ORDER BY id DESC LIMIT 1')
      .get(boundaryId);
    if (!last) return { pruned: 0, cutoff };

    const del = await tx.prepare('DELETE FROM activity_log WHERE id < ?').run(boundaryId);
    const removed = Number(del.changes);
    const anchorId = Number(last.id);
    const anchorHash = last.entry_hash;

    await tx
      .prepare('UPDATE activity_log_chain SET anchor_id = ?, anchor_hash = ?, pruned_count = pruned_count + ? WHERE id = 1')
      .run(anchorId, anchorHash, removed);
    const { pruned_count } = await tx.prepare('SELECT pruned_count FROM activity_log_chain WHERE id = 1').get();

    await appendInTx(tx, {
      user_id: userId,
      action: PRUNED_ACTION,
      details: JSON.stringify({
        cutoff,
        removed,
        anchor_id: anchorId,
        anchor_hash: anchorHash,
        pruned_count_total: Number(pruned_count),
      }),
      created_at: now,
    });

    return { pruned: removed, anchor_id: anchorId, cutoff };
  })();
}

// Boot-time, runs BEFORE the server accepts requests (so no concurrent writes).
// Fills prev_hash/entry_hash for any rows that predate the columns, chaining them
// in id order from the last already-chained row (or genesis). ALREADY-hashed rows
// are the anchor and are NEVER rewritten — rewriting them would erase tamper
// evidence. Also re-asserts the activity_log_chain head row.
//
// Pruning (pruneChain): entry_count counts every row ever chained, pruned ones
// included, so the re-asserted count is surviving chained rows + pruned_count, and
// an empty surviving chain starts from the prune checkpoint's anchor_hash rather
// than genesis. Never pruned (pruned_count 0, anchor NULL) = exactly as before.
//
// A row whose details or ip_address can't be decrypted gets no hash: it stays
// 'unchained', and verifyChain() reports it. With wrong keys nothing is hashed at all.
async function backfillChain(db) {
  await db.exec("INSERT IGNORE INTO activity_log_chain (id, last_hash, entry_count) VALUES (1, REPEAT('0', 64), 0)");

  const checkpoint = await readCheckpoint(db);
  const startHash = checkpoint.anchor_hash || GENESIS_PREV_HASH;

  const gap = await db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE entry_hash IS NULL').get();
  const unchained = gap ? Number(gap.n) : 0;

  if (unchained === 0) {
    // Nothing to migrate. Make sure the head row still points at the real last
    // chained row + count (covers "columns added, table already had 0 rows" and
    // a head row that drifted).
    const tail = await db
      .prepare('SELECT entry_hash FROM activity_log WHERE entry_hash IS NOT NULL ORDER BY id DESC LIMIT 1')
      .get();
    const total = await db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE entry_hash IS NOT NULL').get();
    await db
      .prepare('UPDATE activity_log_chain SET last_hash = ?, entry_count = ?, updated_at = ? WHERE id = 1')
      .run(tail ? tail.entry_hash : startHash, (total ? Number(total.n) : 0) + checkpoint.pruned_count, Math.floor(Date.now() / 1000));
    return { backfilled: 0 };
  }

  const anchor = await db
    .prepare('SELECT id, entry_hash FROM activity_log WHERE entry_hash IS NOT NULL ORDER BY id DESC LIMIT 1')
    .get();
  let prev = anchor ? anchor.entry_hash : startHash;
  let lastId = anchor ? Number(anchor.id) : 0;
  let chainedCount = await db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE entry_hash IS NOT NULL').get();
  chainedCount = chainedCount ? Number(chainedCount.n) : 0;

  const content = await contentReader(db);
  if (content.encrypted) await require('./pii-key-check').requireRecordedKeys(db);
  const upd = db.prepare('UPDATE activity_log SET prev_hash = ?, entry_hash = ? WHERE id = ?');
  const BATCH = 500;
  let filled = 0;
  const skipped = [];
  for (;;) {
    const rows = await db
      .prepare(
        `SELECT id, user_id, action, ${content.select}, created_at FROM activity_log WHERE id > ? AND entry_hash IS NULL ORDER BY id ASC LIMIT ?`,
      )
      .all(lastId, BATCH);
    if (!rows.length) break;
    for (const r of rows) {
      lastId = Number(r.id);
      const { details, ip_address, unreadable } = content.read(r);
      if (unreadable.length) { skipped.push(lastId); continue; }
      const entry_hash = computeEntryHash({
        prev_hash: prev,
        user_id: r.user_id,
        action: r.action,
        details,
        ip_address,
        created_at: r.created_at,
      });
      await upd.run(prev, entry_hash, r.id);
      prev = entry_hash;
      filled++;
    }
  }

  await db
    .prepare('UPDATE activity_log_chain SET last_hash = ?, entry_count = ?, updated_at = ? WHERE id = 1')
    .run(prev, chainedCount + filled + checkpoint.pruned_count, Math.floor(Date.now() / 1000));

  if (skipped.length) console.error(`[activity-chain] ${skipped.length} activity_log row(s) can't be decrypted and got no hash. First row IDs: ${skipped.slice(0, 20).join(', ')}`);
  console.log(`[activity-chain] backfilled ${filled} pre-existing activity_log row(s) into the hash chain`);
  return { backfilled: filled };
}

// Walk the chain (optionally a [startId, endId] id range) and check, for every
// entry:
//   1. entry_hash == a fresh recomputation of its original content -> content intact
//   2. prev_hash  == the ACTUAL preceding row's entry_hash        -> nothing deleted/reordered before it
// Plus, for a full-chain check, that the newest row matches activity_log_chain
// (catches tail truncation) and that the row count matches.
//
// Returns:
//   { ok, checked, range:{start_id,end_id}, chain_head:{...}, failures:[ {id, type, detail} ] }
// failure types: 'unchained' | 'content_altered' | 'unreadable' | 'broken_link' | 'head_mismatch' | 'count_mismatch'
//                | 'checkpoint_mismatch'
//
// After a retention prune (pruneChain) the chain starts at the checkpoint: the
// first surviving row must link to anchor_hash (not genesis) and have an id above
// anchor_id, the expected row count is entry_count - pruned_count, and the
// checkpoint must agree with the newest audit:pruned entry (checkpoint_mismatch
// otherwise). A ranged check that starts at or before the first surviving row
// uses the anchor the same way. Never pruned: identical to before.
async function verifyChain(db, opts = {}) {
  const startId = opts.startId != null ? Number(opts.startId) : null;
  const endId = opts.endId != null ? Number(opts.endId) : null;
  const fullChain = startId == null && endId == null;

  const checkpoint = await readCheckpoint(db);
  const startHash = checkpoint.anchor_hash || GENESIS_PREV_HASH;

  // Anchor: the entry_hash the first in-range row's prev_hash must equal.
  let expectedPrev = startHash;
  let firstRowId = null;
  let usesChainStart = true; // the walk begins at the first surviving row
  if (startId != null) {
    const before = await db
      .prepare('SELECT id, entry_hash FROM activity_log WHERE id < ? ORDER BY id DESC LIMIT 1')
      .get(startId);
    if (before) {
      expectedPrev = before.entry_hash; // the chain start (anchor or genesis) stays if nothing precedes the range
      usesChainStart = false;
    }
  }

  const content = await contentReader(db, opts.pii);
  const failures = [];
  let checked = 0;
  let lastSeen = null; // { id, entry_hash }
  let cursor = startId != null ? startId - 1 : 0;
  const BATCH = 1000;

  for (;;) {
    let sql = `SELECT id, user_id, action, ${content.select}, created_at, prev_hash, entry_hash FROM activity_log WHERE id > ?`;
    const params = [cursor];
    if (endId != null) { sql += ' AND id <= ?'; params.push(endId); }
    sql += ' ORDER BY id ASC LIMIT ?';
    params.push(BATCH);
    const rows = await db.prepare(sql).all(...params);
    if (!rows.length) break;

    for (const r of rows) {
      if (firstRowId == null) {
        firstRowId = r.id;
        if (usesChainStart && checkpoint.anchor_id != null && Number(r.id) <= checkpoint.anchor_id) {
          failures.push({
            id: Number(r.id),
            type: 'checkpoint_mismatch',
            detail: `first row id ${r.id} is not after the prune checkpoint (anchor_id ${checkpoint.anchor_id}) — a row exists that a prune already removed`,
          });
        }
      }
      checked++;
      cursor = Number(r.id);
      const { details, ip_address, unreadable } = content.read(r);
      if (unreadable.length) failures.push(unreadableFailure(cursor, unreadable));

      if (r.entry_hash == null || r.prev_hash == null) {
        failures.push({ id: Number(r.id), type: 'unchained', detail: 'row has no prev_hash/entry_hash (never chained, or columns cleared)' });
        // Still advance the anchor as best we can so we don't cascade-fail every
        // following row off one hole.
        expectedPrev = r.entry_hash ?? expectedPrev;
        lastSeen = { id: Number(r.id), entry_hash: r.entry_hash };
        continue;
      }

      // (2) link check — does this row point at the actual previous row?
      if (r.prev_hash !== expectedPrev) {
        failures.push({
          id: Number(r.id),
          type: 'broken_link',
          detail: `prev_hash ${short(r.prev_hash)} does not match the preceding entry's hash ${short(expectedPrev)} — an earlier entry was deleted, reordered, or this link was altered`,
        });
      }

      // (1) content check — recompute from the original content + stored prev_hash.
      const recomputed = unreadable.length ? null : computeEntryHash({
        prev_hash: r.prev_hash,
        user_id: r.user_id,
        action: r.action,
        details,
        ip_address,
        created_at: r.created_at,
      });
      if (recomputed !== null && recomputed !== r.entry_hash) {
        failures.push({
          id: Number(r.id),
          type: 'content_altered',
          detail: `stored entry_hash ${short(r.entry_hash)} != hash of current content ${short(recomputed)} — user_id/action/details/ip_address/created_at was modified`,
        });
      }

      expectedPrev = r.entry_hash;
      lastSeen = { id: Number(r.id), entry_hash: r.entry_hash };
    }
  }

  const result = {
    ok: failures.length === 0,
    checked,
    range: { start_id: firstRowId, end_id: lastSeen ? lastSeen.id : null },
    failures,
  };

  if (fullChain) {
    const head = checkpoint.exists ? checkpoint : null;
    const total = await db.prepare('SELECT COUNT(*) AS n FROM activity_log').get();
    const actualCount = total ? Number(total.n) : 0;
    const actualHead = lastSeen ? lastSeen.entry_hash : startHash;
    // Rows that should still exist: every row ever chained minus those pruned.
    const expectedCount = head ? head.entry_count - head.pruned_count : null;
    const headMatches = !!head && head.last_hash === actualHead;
    const countMatches = !!head && expectedCount === actualCount;
    result.chain_head = {
      stored: head ? head.last_hash : null,
      actual: actualHead,
      matches: headMatches,
      stored_count: expectedCount,
      actual_count: actualCount,
      count_matches: countMatches,
    };
    if (!headMatches) {
      result.ok = false;
      result.failures.push({ id: lastSeen ? lastSeen.id : null, type: 'head_mismatch', detail: 'newest row does not match activity_log_chain.last_hash — the most recent entries may have been truncated' });
    }
    if (!countMatches) {
      result.ok = false;
      result.failures.push({ id: null, type: 'count_mismatch', detail: `activity_log has ${actualCount} rows but the chain expected ${head ? expectedCount : '?'}` });
    }
  }

  if (fullChain || usesChainStart) {
    const mismatches = (await checkCheckpoint(db, checkpoint, content))
      .filter((m) => !failures.some((f) => f.type === 'unreadable' && f.type === m.type && f.id === m.id)); // reported above
    if (mismatches.length) {
      result.ok = false;
      result.failures.push(...mismatches);
    }
    if (checkpoint.anchor_id != null || checkpoint.pruned_count > 0) {
      result.checkpoint = {
        anchor_id: checkpoint.anchor_id,
        anchor_hash: checkpoint.anchor_hash,
        pruned_count: checkpoint.pruned_count,
        entry_count: checkpoint.entry_count,
      };
    }
  }

  return result;
}

// activity_log_chain row 1, with the prune checkpoint normalised (columns that a
// pre-checkpoint table lacks read as "never pruned").
async function readCheckpoint(db) {
  const row = await db.prepare('SELECT * FROM activity_log_chain WHERE id = 1').get();
  if (!row) return { exists: false, last_hash: null, entry_count: 0, anchor_id: null, anchor_hash: null, pruned_count: 0 };
  return {
    exists: true,
    last_hash: row.last_hash,
    entry_count: Number(row.entry_count),
    anchor_id: row.anchor_id != null ? Number(row.anchor_id) : null,
    anchor_hash: row.anchor_hash ?? null,
    pruned_count: row.pruned_count != null ? Number(row.pruned_count) : 0,
  };
}

// The checkpoint and the newest audit:pruned entry must tell the same story: each
// prune writes both in one transaction, so a disagreement means one was edited or
// the entry was deleted. Returns checkpoint_mismatch failures (empty when they agree).
async function checkCheckpoint(db, checkpoint, content) {
  const latest = await db
    .prepare(`SELECT id, ${content.select} FROM activity_log WHERE action = ? ORDER BY id DESC LIMIT 1`)
    .get(PRUNED_ACTION);
  const isSet = checkpoint.anchor_id != null || checkpoint.anchor_hash != null || checkpoint.pruned_count > 0;
  const fail = (id, detail) => [{ id, type: 'checkpoint_mismatch', detail }];

  if (!latest) {
    return isSet ? fail(null, `the prune checkpoint is set (anchor_id ${checkpoint.anchor_id}, pruned_count ${checkpoint.pruned_count}) but no ${PRUNED_ACTION} entry exists — it was deleted, or the checkpoint was forged`) : [];
  }
  const id = Number(latest.id);
  if (!isSet) return fail(id, `${PRUNED_ACTION} entry ${id} exists but the prune checkpoint on activity_log_chain is empty — the checkpoint was cleared`);

  const { details, unreadable } = content.read(latest);
  if (unreadable.includes('details')) return [unreadableFailure(id, unreadable)];
  let d = null;
  try { d = JSON.parse(details); } catch (_) { /* reported below */ }
  if (!d || typeof d !== 'object') return fail(id, `${PRUNED_ACTION} entry ${id} has unreadable details`);
  const diffs = [];
  if (Number(d.anchor_id) !== checkpoint.anchor_id) diffs.push(`anchor_id ${d.anchor_id} vs ${checkpoint.anchor_id}`);
  if (d.anchor_hash !== checkpoint.anchor_hash) diffs.push(`anchor_hash ${short(d.anchor_hash)} vs ${short(checkpoint.anchor_hash)}`);
  if (Number(d.pruned_count_total) !== checkpoint.pruned_count) diffs.push(`pruned_count ${d.pruned_count_total} vs ${checkpoint.pruned_count}`);
  return diffs.length
    ? fail(id, `the newest ${PRUNED_ACTION} entry (${id}) disagrees with the prune checkpoint: ${diffs.join('; ')} (entry vs checkpoint)`)
    : [];
}

// The value may be damaged, moved from another column, or encrypted with another key.
const unreadableFailure = (id, columns) => ({ id, type: 'unreadable', detail: `${columns.join(' and ')} can't be decrypted — the content of this entry can't be checked` });

function short(h) {
  return typeof h === 'string' ? h.slice(0, 12) + '…' : String(h);
}

module.exports = { GENESIS_PREV_HASH, PRUNED_ACTION, computeEntryHash, appendEntry, appendInTx, pruneChain, backfillChain, verifyChain };

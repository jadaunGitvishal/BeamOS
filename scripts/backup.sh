#!/bin/bash
# BeamOS backup - nightly MySQL + content backup with point-in-time history.
#
# Install (self-hosters):
#   1. Set SCREENTINKER_DIR if your install isn't at /opt/screentinker.
#   2. Add it to the crontab of the user the server runs as (only the user that makes a
#      dump can read it), e.g.:
#        0 3 * * * /opt/screentinker/scripts/backup.sh
#   3. Restore: see docs/backup-restore.md.
#
# Needs: node, mysqldump (the MySQL client tools) and rsync.
#
# Settings:
#   ENV_FILE   file with the server's MYSQL_* settings (default server/.env, if it exists).
#              Variables already in the environment win. Set it when the server gets its
#              settings from elsewhere, e.g. a systemd EnvironmentFile: cron can't see those.
#   NODE_BIN   node to use (default: node on the PATH; cron's PATH is short).
#   BACKUP_DIR, UPLOADS, DB_KEEP_DAYS, DAILY_KEEP, MONTHLY_KEEP
#
# Exit code: 1 if the database dump or the uploads copy failed. Then nothing older is
# deleted, and whichever part succeeded is kept.
#
# What it keeps in $BACKUP_DIR:
#   mysql-<ts>.sql.gz            compressed mysqldump     (kept $DB_KEEP_DAYS days)
#   content-latest/              live mirror of uploads/  (current-state recovery)
#   content-<ts>/                daily point-in-time copy (kept newest $DAILY_KEEP)
#   content-monthly-<YYYYMM>/    long-horizon keep        (kept newest $MONTHLY_KEEP)
#   backup.log                   run log (errors are recorded, not swallowed)
# .env files and keys are never copied here. Keep it that way: an encrypted value stored
# next to its key is not protected.
#
# Design notes (learned the hard way):
#   - Content snapshots EXCLUDE uploads/screenshots/: per-device *_latest.jpg files
#     are rewritten 24/7, and `cp -al` aborts when a file mutates mid-copy. That race
#     silently broke snapshots in one deployment for ~8 weeks. rsync --link-dest below
#     hard-links unchanged files (cheap, like cp -al) but tolerates in-flight changes.
#   - Retention sorts by NAME, not mtime: rsync -a / cp -al preserve the source dir's
#     (often frozen) mtime, so `ls -dt` would treat a fresh snapshot as oldest and
#     prune it. The timestamp is in the dir name, so name-sort is chronological.

set -o pipefail
umask 077
APP_DIR="${SCREENTINKER_DIR:-/opt/screentinker}"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/backups}"
ENV_FILE="${ENV_FILE:-$APP_DIR/server/.env}"
NODE_BIN="${NODE_BIN:-node}"
UPLOADS="${UPLOADS:-$APP_DIR/server/uploads}"
DAILY_KEEP="${DAILY_KEEP:-7}"
MONTHLY_KEEP="${MONTHLY_KEEP:-12}"
DB_KEEP_DAYS="${DB_KEEP_DAYS:-30}"

mkdir -p "$BACKUP_DIR" || exit 1
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)" || exit 1   # absolute: the dump runs in server/
LOG="$BACKUP_DIR/backup.log"
TIMESTAMP="$(date +%Y%m%d-%H%M)"
MONTH="$(date +%Y%m)"
log() { echo "$(date '+%F %T') $*" >> "$LOG"; }
log "=== backup start $TIMESTAMP (app=$APP_DIR) ==="

# 1) Database dump (safe while the server is running). backup-mysql.js gives the file its
#    final name only once the dump is complete.
DUMP="mysql-$(date +%Y%m%d-%H%M%S).sql.gz"
DB_OK=0
if (cd "$APP_DIR/server" && "$NODE_BIN" --env-file-if-exists="$ENV_FILE" scripts/backup-mysql.js "$BACKUP_DIR/$DUMP") >>"$LOG" 2>&1; then
  DB_OK=1
  log "db backup ok: $DUMP"
else
  log "ERROR: db backup failed - see above; older backups are kept"
fi

# 2) Refresh the live content mirror (full, incl. screenshots - current-state DR).
#    After a failed dump nothing is deleted, not even from the mirror. --delete-after:
#    an rsync that fails part-way has deleted nothing either.
#    rsync 24 = a file vanished during the copy: normal while the server is running.
UPLOADS_OK=1
MIRROR_ARGS=(-a)
[ "$DB_OK" -eq 1 ] && MIRROR_ARGS+=(--delete-after)
rsync "${MIRROR_ARGS[@]}" "$UPLOADS/" "$BACKUP_DIR/content-latest/" 2>>"$LOG"
rc=$?
if [ "$rc" -eq 0 ] || [ "$rc" -eq 24 ]; then
  touch "$BACKUP_DIR/content-latest"   # rsync -a leaves the dir mtime frozen; correct it
  log "content-latest mirror refreshed (rc=$rc)"
else
  UPLOADS_OK=0
  log "ERROR: content-latest rsync failed (exit $rc) - see above; no snapshot made"
fi

# 3) Point-in-time content snapshot (hard-linked, screenshots excluded - see notes).
#    Only of a complete mirror. A failed one is removed, so that it can't pass for a good
#    one - unless the folder was there before this run.
if [ "$UPLOADS_OK" -eq 1 ]; then
  SNAP="$BACKUP_DIR/content-$TIMESTAMP"
  SNAP_IS_NEW=1
  [ -e "$SNAP" ] && SNAP_IS_NEW=0
  rsync -a --link-dest="$BACKUP_DIR/content-latest" --exclude='/screenshots/' \
    "$BACKUP_DIR/content-latest/" "$SNAP/" 2>>"$LOG"
  rc=$?
  if { [ "$rc" -eq 0 ] || [ "$rc" -eq 24 ]; } && [ -d "$SNAP" ]; then
    touch "$SNAP"
    log "content snapshot ok: content-$TIMESTAMP ($(find "$SNAP" -type f | wc -l) files, rc=$rc)"
    MONTHLY="$BACKUP_DIR/content-monthly-$MONTH"
    if [ ! -d "$MONTHLY" ]; then
      if cp -al "$SNAP" "$MONTHLY" 2>>"$LOG"; then
        touch "$MONTHLY"
        log "monthly keep created: content-monthly-$MONTH"
      else
        UPLOADS_OK=0
        rm -rf "$MONTHLY"   # made by this run; the next run tries again
        log "ERROR: monthly keep failed - see above"
      fi
    fi
  else
    UPLOADS_OK=0
    [ "$SNAP_IS_NEW" -eq 1 ] && rm -rf "$SNAP"
    log "ERROR: content snapshot failed (rsync exit $rc) - see above"
  fi
fi

# Any failure: say which part (cron mails it), delete nothing older, exit 1.
FAILED=()
if [ "$DB_OK" -ne 1 ]; then FAILED+=("no database dump was made"); fi
if [ "$UPLOADS_OK" -ne 1 ]; then FAILED+=("the uploaded files were not fully backed up"); fi
if [ "${#FAILED[@]}" -gt 0 ]; then
  WHY="$(printf '%s; ' "${FAILED[@]}")"
  WHY="${WHY%; }"
  [ "$DB_OK" -eq 1 ] && WHY="$WHY (the database dump $DUMP is good)"
  log "=== backup FAILED $TIMESTAMP: $WHY ==="
  echo "BeamOS backup failed: $WHY. No older backup was deleted. See $LOG" >&2
  exit 1
fi

# 4) Retention (name-sorted = chronological; see notes). remote_display-*.db: SQLite
#    snapshots from before the move to MySQL. *.partial: left by a run that was killed.
find "$BACKUP_DIR" -maxdepth 1 \( -name "mysql-*.sql.gz" -o -name "remote_display-*.db" \) -mtime +"$DB_KEEP_DAYS" -delete 2>>"$LOG"
find "$BACKUP_DIR" -maxdepth 1 -name "mysql-*.sql.gz.partial" -mtime +1 -delete 2>>"$LOG"
ls -d "$BACKUP_DIR"/content-2* 2>/dev/null | sort | head -n -"$DAILY_KEEP" | xargs -r rm -rf 2>>"$LOG"
ls -d "$BACKUP_DIR"/content-monthly-* 2>/dev/null | sort | head -n -"$MONTHLY_KEEP" | xargs -r rm -rf 2>>"$LOG"

log "=== backup done $TIMESTAMP ==="
exit 0

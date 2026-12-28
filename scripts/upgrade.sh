#!/bin/bash
# Upgrade a self-hosted ScreenTinker to a tagged release (default: the latest).
#
#   scripts/upgrade.sh           # upgrade to the highest vX.Y.Z tag
#   scripts/upgrade.sh v1.8.0    # upgrade to a specific tag
#   scripts/upgrade.sh --skip-backup [tag]
#                                # no database backup: only for a fresh install, or when
#                                # you have just made one yourself (e.g. an RDS snapshot)
#
# Backs up the MySQL database first and stops if that fails, before any code is
# changed. Then it checks out the tag (detached HEAD - you are now running a specific
# release, not a moving branch), installs production deps, restarts the service, and
# reports the running version. Schema migrations run automatically on the next boot.
#
# Env overrides: SERVICE_NAME (systemd unit, default screentinker), STATUS_URL, and as in
# scripts/backup.sh: ENV_FILE (the server's MYSQL_* settings, default server/.env),
# NODE_BIN, BACKUP_DIR (default backups/). See docs/backup-restore.md.
set -euo pipefail
SKIP_BACKUP=0
TAG=""
for arg in "$@"; do
  case "$arg" in
    --skip-backup) SKIP_BACKUP=1 ;;
    -*) echo "ERROR: unknown option: $arg" >&2; exit 1 ;;
    *) if [ -n "$TAG" ]; then echo "ERROR: give one release tag only" >&2; exit 1; fi; TAG="$arg" ;;
  esac
done
START_DIR="$PWD"
cd "$(dirname "$0")/.."
APP_DIR="$(pwd)"
SERVICE_NAME="${SERVICE_NAME:-screentinker}"
NODE_BIN="${NODE_BIN:-node}"
ENV_FILE="${ENV_FILE:-$APP_DIR/server/.env}"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/backups}"
# Relative paths mean: from where you ran this.
case "$ENV_FILE" in /*) ;; *) ENV_FILE="$START_DIR/$ENV_FILE" ;; esac
case "$BACKUP_DIR" in /*) ;; *) BACKUP_DIR="$START_DIR/$BACKUP_DIR" ;; esac

echo "==> Fetching tags"
git fetch --tags origin

# Target tag: explicit arg, or the highest semver v* tag. #80: exclude pre-release
# tags (-rc/-beta/-alpha) from the default - GNU `sort -V` ranks 1.9.0-rc1 ABOVE the
# final 1.9.0, so an unfiltered default would silently pick an RC. An explicit arg
# still lets you target a pre-release deliberately (scripts/upgrade.sh v1.9.0-rc1).
TARGET="${TAG:-$(git tag -l 'v*' | grep -vE -- '-(rc|beta|alpha|pre)' | sort -V | tail -1)}"
if [ -z "$TARGET" ] || ! git rev-parse -q --verify "refs/tags/$TARGET^{commit}" >/dev/null; then
  echo "ERROR: no such release tag: '${TARGET:-<none found>}'" >&2
  exit 1
fi
echo "==> Target release: $TARGET"

# Back up the database before any code changes (same dump as scripts/backup.sh).
if [ "$SKIP_BACKUP" -eq 1 ]; then
  echo "WARNING: --skip-backup: NO database backup is made. If this upgrade goes wrong, only a backup you made yourself can bring the data back." >&2
else
  BK="$BACKUP_DIR/mysql-pre-${TARGET//\//-}-$(date +%Y%m%d-%H%M%S).sql.gz"
  echo "==> Backing up the database"
  if ! (umask 077 && mkdir -p "$BACKUP_DIR" && cd server && "$NODE_BIN" --env-file-if-exists="$ENV_FILE" scripts/backup-mysql.js "$BK"); then
    echo "ERROR: the database backup failed, so the upgrade stopped. No code was changed." >&2
    echo "       Fix the problem above and run it again. Only for a fresh install, or if you have just taken your own backup (e.g. an RDS snapshot): --skip-backup" >&2
    exit 1
  fi
  echo "==> Database backup: $BK"
fi

echo "==> Checking out $TARGET"
git checkout -q "$TARGET"

echo "==> Installing server deps (npm ci --omit=dev)"
( cd server && npm ci --omit=dev )

echo "==> Restarting $SERVICE_NAME"
sudo systemctl restart "$SERVICE_NAME"

# Best-effort: report the running version. Tries HTTP :5001 then HTTPS :3443.
echo "==> Waiting for the service to answer..."
OUT=""
for i in $(seq 1 30); do
  for URL in "${STATUS_URL:-}" http://localhost:5001/api/status https://localhost:3443/api/status; do
    [ -z "$URL" ] && continue
    OUT="$(curl -skf "$URL" 2>/dev/null || true)"
    [ -n "$OUT" ] && break
  done
  [ -n "$OUT" ] && break
  sleep 1
done
echo "==> /api/status: ${OUT:-<no response - check: journalctl -u $SERVICE_NAME>}"
echo "==> Upgrade to $TARGET complete. (Back to bleeding edge anytime: git checkout main)"

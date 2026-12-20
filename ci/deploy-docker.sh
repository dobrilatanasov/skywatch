#!/usr/bin/env bash
# Deploy this app with Docker Compose on the server it runs on.
# Called by .github/workflows/deploy.yml (self-hosted runner) AFTER the new
# commit has been merged into the server's clone, e.g. /srv/apps/<app>.
# Can also be run by hand from the app folder:  bash ci/deploy-docker.sh
#
#   1. build the new image (the old container keeps running meanwhile)
#   2. stop the app briefly and back up ./data (SQLite files are consistent when stopped)
#   3. start the new version and wait until Docker reports it healthy
#   4. if it does not get healthy: put back the previous code (OLD_SHA) and
#      the data backup, start that again, and exit with an error
#
# Settings: OLD_SHA (commit to roll back to), DEPLOY_BACKUP_DIR, DEPLOY_BACKUP_KEEP, HEALTH_TIMEOUT
set -euo pipefail

# Everything is inside main() so bash reads the whole file before running it
# (the rollback below replaces this very file with its older version).
main() {
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"
APP="$(basename "$APP_DIR")"
BACKUP_DIR="${DEPLOY_BACKUP_DIR:-$HOME/deploy-backups/$APP}"
KEEP="${DEPLOY_BACKUP_KEEP:-10}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-150}"
OLD_SHA="${OLD_SHA:-}"
NEW_SHA="$(git rev-parse HEAD)"
SERVICE="$(docker compose config --services | head -n1)"

[ -f .env ] || { echo "!! $APP_DIR/.env is missing" >&2; exit 1; }
[ -d data ] || { echo "!! $APP_DIR/data is missing" >&2; exit 1; }

wait_healthy() {
  local cid status waited=0
  while [ "$waited" -lt "$HEALTH_TIMEOUT" ]; do
    cid="$(docker compose ps -q "$SERVICE")"
    status="$( [ -n "$cid" ] && docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" || echo missing)"
    case "$status" in
      healthy) echo "    healthy after ${waited}s"; return 0 ;;
      unhealthy|exited|dead|missing) echo "    status: $status"; return 1 ;;
    esac
    sleep 3; waited=$((waited + 3))
  done
  echo "    still not healthy after ${HEALTH_TIMEOUT}s"; return 1
}

echo "==> $APP: deploying $(git log -1 --format='%h %s')"
echo "==> Building the new image (the app keeps running)"
docker compose build --pull

echo "==> Backing up ./data (the app stops for a few seconds)"
mkdir -p "$BACKUP_DIR"
BACKUP="$BACKUP_DIR/data-$(date +%Y%m%d-%H%M%S)-${NEW_SHA:0:7}.tgz"
trap 'echo "!! backup failed, starting the app again" >&2; docker compose up -d' ERR
docker compose stop
tar -C "$APP_DIR" -czf "$BACKUP" data
trap - ERR
echo "    $BACKUP ($(du -h "$BACKUP" | cut -f1))"
ls -1t "$BACKUP_DIR"/data-*.tgz 2>/dev/null | tail -n +"$((KEEP + 1))" | xargs -r rm --

echo "==> Starting the new version"
docker compose up -d --remove-orphans
if wait_healthy; then
  docker image prune -f >/dev/null || true
  echo "==> Done: $APP is running $(git log -1 --format='%h %s')"
  exit 0
fi

echo "!! The new version did not get healthy. Recent log:" >&2
docker compose logs --tail 60 "$SERVICE" >&2 || true

if [ -z "$OLD_SHA" ] || [ "$OLD_SHA" = "$NEW_SHA" ]; then
  echo "!! No earlier commit to roll back to; leaving it as it is." >&2
  exit 1
fi

echo "==> Rolling back to ${OLD_SHA:0:7} and restoring the data backup" >&2
docker compose stop
tar -C "$APP_DIR" -czf "$BACKUP_DIR/failed-$(date +%Y%m%d-%H%M%S)-${NEW_SHA:0:7}.tgz" data
find data -mindepth 1 -delete
tar -C "$APP_DIR" -xzf "$BACKUP"
git reset -q --hard "$OLD_SHA"
docker compose build
docker compose up -d --remove-orphans
if wait_healthy; then
  echo "!! Rolled back: $APP runs ${OLD_SHA:0:7} again with the data from before the deploy." >&2
else
  echo "!! Rollback did not get healthy either. Check: cd $APP_DIR && docker compose logs" >&2
fi
exit 1
}

main "$@"

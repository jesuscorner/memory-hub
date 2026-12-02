#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
DATE="$(date +%Y%m%d-%H%M%S)"
DEST="${ROOT}/data/backups/snapshot-${DATE}"
LOG="${ROOT}/data/backups/backup.log"
mkdir -p "${DEST}"

log() { echo "[$(date +"%Y-%m-%d %H:%M:%S")] $*" | tee -a "${LOG}"; }

log "[backup] START"

log "[backup] pg_dump → ${DEST}/memhub.dump.gz"
docker compose exec -T postgres pg_dump -U memhub -Fc memhub | gzip > "${DEST}/memhub.dump.gz"
gzip -t "${DEST}/memhub.dump.gz"

log "[backup] rsync blobs → ${DEST}/blobs/"
# A partial local snapshot must fail: it is the source for any remote mirror.
rsync -a --delete "${ROOT}/data/blobs/" "${DEST}/blobs/"

SIZE=$(du -sh "${DEST}" | cut -f1)
log "[backup] size: ${SIZE}"

# Remote backup via rsync
if [[ -n "${REMOTE_BACKUP_DEST:-}" ]]; then
  log "[backup] rsync → remote: ${REMOTE_BACKUP_DEST}"
  rsync -az --delete "${DEST}/" "${REMOTE_BACKUP_DEST}/latest/" || log "[backup] WARN: remote rsync failed"
fi

# Retention: delete snapshots older than 7 days
DELETED=$(find "${ROOT}/data/backups" -maxdepth 1 -type d -name "snapshot-*" -mtime +7 -print -exec rm -rf {} \; | wc -l)
log "[backup] cleaned ${DELETED} old snapshots (>7d)"

log "[backup] DONE: ${DEST}"

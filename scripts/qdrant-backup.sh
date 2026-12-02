#!/usr/bin/env bash
# Creates a consistent full Qdrant snapshot and, if QDRANT_BACKUP_DEST is set,
# mirrors it to that directory (e.g. a mounted NAS or backup volume).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
QDRANT_URL="${QDRANT_URL:-http://127.0.0.1:6333}"
LOCAL_DIR="${ROOT}/data/qdrant-snapshots"
REMOTE_DIR="${QDRANT_BACKUP_DEST:-}"
LOG="${ROOT}/data/backups/qdrant-backup.log"
RETENTION_DAYS="${QDRANT_BACKUP_RETENTION_DAYS:-30}"

mkdir -p "$LOCAL_DIR" "$(dirname "$LOG")"
[[ -n "$REMOTE_DIR" ]] && mkdir -p "$REMOTE_DIR"
exec 9>"${ROOT}/data/backups/.qdrant-backup.lock"
if ! flock -n 9; then
  echo "[$(date -Iseconds)] [qdrant-backup] already running" >>"$LOG"
  exit 0
fi

log() { echo "[$(date -Iseconds)] [qdrant-backup] $*" | tee -a "$LOG"; }

log "START"
response="$(curl --fail --silent --show-error --request POST "${QDRANT_URL}/snapshots?wait=true")"
snapshot="$(jq -er '.result.name' <<<"$response")"
case "$snapshot" in
  *.snapshot) ;;
  *) log "ERROR: unexpected snapshot name"; exit 1 ;;
esac

source_path="${LOCAL_DIR}/${snapshot}"
if [[ ! -s "$source_path" ]]; then
  log "ERROR: snapshot file was not created"
  exit 1
fi

sha256sum "$source_path" >"${source_path}.sha256"
find "$LOCAL_DIR" -maxdepth 1 -type f \( -name '*.snapshot' -o -name '*.snapshot.sha256' \) -mtime +"$RETENTION_DAYS" -delete

if [[ -n "$REMOTE_DIR" ]]; then
  remote_path="${REMOTE_DIR}/${snapshot}"
  tmp_path="${remote_path}.tmp"
  install -m 0600 "$source_path" "$tmp_path"
  mv -f "$tmp_path" "$remote_path"
  sha256sum "$remote_path" >"${remote_path}.sha256"
  find "$REMOTE_DIR" -maxdepth 1 -type f \( -name '*.snapshot' -o -name '*.snapshot.sha256' \) -mtime +"$RETENTION_DAYS" -delete
fi

log "DONE"

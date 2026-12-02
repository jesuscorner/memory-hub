#!/usr/bin/env bash
set -euo pipefail
DRY_RUN="${DRY_RUN:-}"
SNAP="${1:-}"
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN=1; SNAP="${2:-}"; fi
if [[ -z "${SNAP}" || ! -d "${SNAP}" ]]; then
  echo "Usage: $0 [--dry-run] <path-to-snapshot-dir>" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -n "${DRY_RUN:-}" ]]; then
  echo "[restore] DRY RUN — would restore from ${SNAP}"
  echo "  DB: ${SNAP}/memhub.dump.gz → postgres"
  if [[ -d "${SNAP}/blobs" ]]; then echo "  Blobs: ${SNAP}/blobs/ → ${ROOT}/data/blobs/"; fi
  exit 0
fi

DUMP="${SNAP}/memhub.dump"
if [[ -f "${SNAP}/memhub.dump.gz" ]]; then DUMP="${SNAP}/memhub.dump.gz"; fi
if [[ ! -f "${DUMP}" ]]; then echo "[restore] missing memhub.dump in ${SNAP}" >&2; exit 1; fi

read -p "[restore] This will OVERWRITE the current database and blobs. Continue? (yes/NO) " ans
if [[ "${ans}" != "yes" ]]; then echo "[restore] aborted"; exit 1; fi

echo "[restore] stopping plugin/worker"
(cd "${ROOT}" && docker compose stop plugin-host worker)

echo "[restore] dropping & recreating database"
docker compose exec -T postgres psql -U memhub -d postgres -c "DROP DATABASE IF EXISTS memhub WITH (FORCE);"
docker compose exec -T postgres psql -U memhub -d postgres -c "CREATE DATABASE memhub;"

echo "[restore] pg_restore"
if [[ "${DUMP}" == *.gz ]]; then
  gunzip -c "${DUMP}" | docker compose exec -T postgres pg_restore -U memhub -d memhub --clean --if-exists
else
  docker compose exec -T postgres pg_restore -U memhub -d memhub --clean --if-exists < "${DUMP}"
fi

if [[ -d "${SNAP}/blobs" ]]; then
  echo "[restore] rsync blobs"
  rsync -a --delete "${SNAP}/blobs/" "${ROOT}/data/blobs/"
fi

echo "[restore] restarting services"
(cd "${ROOT}" && docker compose start plugin-host worker)

# Verify
echo "[restore] verifying DB integrity..."
if docker compose exec -T postgres pg_dump -U memhub -d memhub --schema-only > /dev/null 2>&1; then
  echo "[restore] VERIFICATION OK"
else
  echo "[restore] VERIFICATION FAILED!" >&2
  exit 2
fi

echo "[restore] DONE"

#!/usr/bin/env bash
# wait-for-postgres.sh — block until the compose `postgres` service accepts TCP
# connections on 127.0.0.1 (not just the init-time unix socket). Default 120s.
set -euo pipefail
cd "$(dirname "$0")/.."
TIMEOUT="${1:-120}"
for ((i = 1; i <= TIMEOUT; i++)); do
  if docker compose exec -T postgres pg_isready -h 127.0.0.1 -p 5432 -U "${POSTGRES_USER:-memhub}" -d "${POSTGRES_DB:-memhub}" >/dev/null 2>&1; then
    echo "[wait] postgres ready (after ${i}s)"
    exit 0
  fi
  sleep 1
done
echo "[wait] timeout waiting for postgres" >&2
exit 1

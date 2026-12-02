#!/usr/bin/env bash
# scripts/migrate.sh — the single supported way to create or upgrade the schema.
#
#   ./scripts/migrate.sh            # wait for Postgres, apply pending migrations
#   ./scripts/migrate.sh --dry-run  # list pending migrations, change nothing
#   ./scripts/migrate.sh --status   # list applied / pending migrations
#
# How it works
#   * Talks to the `postgres` service of this compose project through
#     `docker compose exec` (honours COMPOSE_PROJECT_NAME). Set
#     MIGRATE_DATABASE_URL to use a local `psql` against any other server.
#   * Waits until Postgres accepts TCP connections on 127.0.0.1. The official
#     image runs a temporary, socket-only server while it initialises a new data
#     directory and then restarts; a socket probe reports "ready" during that
#     window, a TCP probe does not. (This race used to break fresh installs.)
#   * Applies sql/NNN_*.sql in lexical order, each file exactly once, recording
#     it in schema_migrations. Everything runs in one psql session holding an
#     advisory lock, so concurrent runs serialise instead of interleaving.
#     Each file runs in its own transaction together with its schema_migrations
#     row: a failing file leaves nothing behind. Inside the locked session each
#     file is checked again and skipped if a concurrent run applied it first.
#   * Portable: bash 3.2+ (macOS), sha256sum or shasum, no GNU-only flags.
#   * Sets the password of the API login role (memory_hub_api) from
#     MEMHUB_API_DB_PASSWORD on every run.
#   * A migration whose checksum changed after it was applied is reported and
#     makes the script fail: write a new migration instead of editing old ones.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

MODE=apply
case "${1:-}" in
  --dry-run) MODE=dry-run ;;
  --status) MODE=status ;;
  "") ;;
  -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
  *) echo "unknown argument: $1" >&2; exit 2 ;;
esac

sha256_of() { # portable SHA-256 of a file (GNU coreutils or macOS shasum)
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print $1}'
}

env_value() { # read KEY from the environment, falling back to .env
  local key="$1" val="${!1:-}"
  if [[ -z "$val" && -f .env ]]; then
    val="$(grep -E "^${key}=" .env | tail -n1 | cut -d= -f2- || true)"
  fi
  printf '%s' "$val"
}

DB_USER="$(env_value POSTGRES_USER)"; DB_USER="${DB_USER:-memhub}"
DB_NAME="$(env_value POSTGRES_DB)"; DB_NAME="${DB_NAME:-memhub}"
API_PW="$(env_value MEMHUB_API_DB_PASSWORD)"
WAIT_SECONDS="${MIGRATE_WAIT_SECONDS:-120}"

if [[ -n "${MIGRATE_DATABASE_URL:-}" ]]; then
  run_psql() { psql "$MIGRATE_DATABASE_URL" -X -v ON_ERROR_STOP=1 "$@"; }
  probe() { pg_isready -d "$MIGRATE_DATABASE_URL" >/dev/null 2>&1; }
else
  run_psql() { docker compose exec -T postgres psql -X -h 127.0.0.1 -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 "$@"; }
  probe() { docker compose exec -T postgres pg_isready -h 127.0.0.1 -p 5432 -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; }
fi

# 1) Wait for the real server (TCP), then for a working query.
echo "[migrate] waiting for postgres (TCP 127.0.0.1, up to ${WAIT_SECONDS}s)"
ready=false
for ((i = 1; i <= WAIT_SECONDS; i++)); do
  if probe && run_psql -qtAc "SELECT 1" >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
$ready || { echo "[migrate] postgres not reachable after ${WAIT_SECONDS}s" >&2; exit 1; }
echo "[migrate] postgres ready after ${i}s"

run_psql -q <<'SQL'
SET client_min_messages = warning;
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename    text PRIMARY KEY,
  checksum    text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);
SQL

# 2) Work out what is pending. ("name|checksum" lines; no associative arrays,
#    which bash 3.2 on macOS lacks.)
APPLIED="$(run_psql -qtAc "SELECT filename || '|' || checksum FROM schema_migrations")"
applied_sum() { printf '%s\n' "$APPLIED" | awk -F'|' -v n="$1" '$1 == n { print $2; exit }'; }
applied_count="$(printf '%s\n' "$APPLIED" | grep -c '|' || true)"

pending=()
drift=0
for f in sql/[0-9][0-9][0-9]_*.sql; do
  base="$(basename "$f")"
  sum="$(sha256_of "$f")"
  recorded="$(applied_sum "$base")"
  if [[ -n "$recorded" ]]; then
    if [[ "$recorded" != "$sum" ]]; then
      echo "[migrate] ERROR: $base changed after it was applied (recorded ${recorded:0:12}, file ${sum:0:12})" >&2
      drift=1
    fi
    [[ "$MODE" == status ]] && echo "applied  $base"
  else
    pending+=("$f")
    [[ "$MODE" != apply ]] && echo "pending  $base"
  fi
done
[[ "$drift" -eq 0 ]] || exit 1
[[ "$MODE" != apply ]] && { echo "[migrate] ${#pending[@]} pending"; exit 0; }

PSQL_OUT="$(mktemp)"
trap 'rm -f "$PSQL_OUT"' EXIT

# 3) Apply pending files in one session under an advisory lock. The pending
#    list was computed before the lock, so each file is re-checked inside the
#    locked session (psql \if) and runs in its own transaction.
if [[ "${#pending[@]}" -gt 0 || -n "$API_PW" ]]; then
  {
    echo "SET client_min_messages = warning;"
    echo "SELECT pg_advisory_lock(hashtext('memory-hub-migrate'));"
    for f in ${pending[@]+"${pending[@]}"}; do
      base="$(basename "$f")"
      sum="$(sha256_of "$f")"
      echo "SELECT NOT EXISTS (SELECT 1 FROM schema_migrations WHERE filename = '$base') AS mh_pending \\gset"
      echo "\\if :mh_pending"
      echo "\\echo [migrate] applying $base"
      echo "BEGIN;"
      cat "$f"
      echo
      echo "INSERT INTO schema_migrations (filename, checksum) VALUES ('$base', '$sum');"
      echo "COMMIT;"
      echo "\\else"
      echo "\\echo [migrate] $base was applied by a concurrent run; skipped"
      echo "\\endif"
    done
    if [[ -n "$API_PW" ]]; then
      esc="${API_PW//\\/\\\\}"; esc="${esc//\'/\\\'}"
      echo "\\set api_pw '$esc'"
      echo "SELECT format('ALTER ROLE memory_hub_api WITH LOGIN PASSWORD %L', :'api_pw') \\gexec"
      echo "\\unset api_pw"
    fi
    echo "SELECT pg_advisory_unlock(hashtext('memory-hub-migrate'));"
  } | run_psql -q > "$PSQL_OUT" || {
    grep '^\[migrate\]' "$PSQL_OUT" || true
    echo "[migrate] FAILED: see the error above. Files before the failing one are recorded; fix it and re-run." >&2
    exit 1
  }
  grep '^\[migrate\]' "$PSQL_OUT" || true
fi
# Files this run actually applied (a concurrent run may have applied some first).
applied_now="$(grep -c '^\[migrate\] applying' "$PSQL_OUT" || true)"

if [[ -z "$API_PW" ]]; then
  echo "[migrate] WARN: MEMHUB_API_DB_PASSWORD is empty; the API role cannot log in until it is set" >&2
fi
echo "[migrate] applied=${applied_now} already_applied=${applied_count}"

#!/usr/bin/env bash
# Print Qdrant sync health from Postgres.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

DB_USER="${POSTGRES_USER:-memhub}"
DB_NAME="${POSTGRES_DB:-memhub}"

psql() { docker compose exec -T postgres psql -U "$DB_USER" -d "$DB_NAME" "$@"; }

psql -v ON_ERROR_STOP=1 <<'SQL'
\pset pager off
SELECT 'memory' AS kind,
       count(*) AS total,
       count(*) FILTER (WHERE qdrant_synced_at IS NOT NULL) AS synced,
       count(*) FILTER (WHERE qdrant_synced_at IS NULL) AS unsynced,
       count(*) FILTER (WHERE qdrant_sync_error IS NOT NULL) AS errors
FROM memory_embeddings
UNION ALL
SELECT 'chunk' AS kind,
       count(*) AS total,
       count(*) FILTER (WHERE qdrant_synced_at IS NOT NULL) AS synced,
       count(*) FILTER (WHERE qdrant_synced_at IS NULL) AS unsynced,
       count(*) FILTER (WHERE qdrant_sync_error IS NOT NULL) AS errors
FROM document_chunk_embeddings;

SELECT 'recent_errors' AS section, kind::text, payload, error, finished_at
FROM ingestion_jobs
WHERE kind='sync_qdrant'::job_kind AND status='failed'
ORDER BY finished_at DESC NULLS LAST, id DESC
LIMIT 10;

SELECT kind::text, status::text, count(*)
FROM ingestion_jobs
WHERE kind='sync_qdrant'::job_kind
GROUP BY kind, status
ORDER BY kind, status;
SQL

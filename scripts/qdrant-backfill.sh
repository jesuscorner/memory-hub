#!/usr/bin/env bash
# Enqueue Qdrant sync jobs for all canonical embeddings not yet mirrored.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

DB_USER="${POSTGRES_USER:-memhub}"
DB_NAME="${POSTGRES_DB:-memhub}"
LIMIT="${1:-0}" # 0 = all

psql() { docker compose exec -T postgres psql -U "$DB_USER" -d "$DB_NAME" "$@"; }

MEM_WHERE="qdrant_synced_at IS NULL"
CHK_WHERE="qdrant_synced_at IS NULL"
if [[ "$LIMIT" != "0" ]]; then
  MEM_IDS="SELECT memory_id FROM memory_embeddings WHERE $MEM_WHERE ORDER BY created_at LIMIT $LIMIT"
  CHK_IDS="SELECT chunk_id FROM document_chunk_embeddings WHERE $CHK_WHERE ORDER BY created_at LIMIT $LIMIT"
else
  MEM_IDS="SELECT memory_id FROM memory_embeddings WHERE $MEM_WHERE ORDER BY created_at"
  CHK_IDS="SELECT chunk_id FROM document_chunk_embeddings WHERE $CHK_WHERE ORDER BY created_at"
fi

psql -v ON_ERROR_STOP=1 <<SQL
WITH mem AS (
  SELECT jsonb_build_object('kind','memory','id', memory_id::text) AS payload
  FROM ($MEM_IDS) x(memory_id)
), ins_mem AS (
  INSERT INTO ingestion_jobs (kind, payload, max_attempts)
  SELECT 'sync_qdrant'::job_kind, payload, 8 FROM mem
  WHERE NOT EXISTS (
    SELECT 1 FROM ingestion_jobs j
    WHERE j.kind='sync_qdrant'::job_kind AND j.status IN ('pending','running') AND j.payload = mem.payload
  )
  RETURNING 1
), chk AS (
  SELECT jsonb_build_object('kind','chunk','id', chunk_id::text) AS payload
  FROM ($CHK_IDS) x(chunk_id)
), ins_chk AS (
  INSERT INTO ingestion_jobs (kind, payload, max_attempts)
  SELECT 'sync_qdrant'::job_kind, payload, 8 FROM chk
  WHERE NOT EXISTS (
    SELECT 1 FROM ingestion_jobs j
    WHERE j.kind='sync_qdrant'::job_kind AND j.status IN ('pending','running') AND j.payload = chk.payload
  )
  RETURNING 1
)
SELECT
  (SELECT count(*) FROM ins_mem) AS memory_jobs_enqueued,
  (SELECT count(*) FROM ins_chk) AS chunk_jobs_enqueued,
  (SELECT count(*) FROM memory_embeddings WHERE qdrant_synced_at IS NULL) AS memory_unsynced,
  (SELECT count(*) FROM document_chunk_embeddings WHERE qdrant_synced_at IS NULL) AS chunk_unsynced;
SQL

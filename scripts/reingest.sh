#!/usr/bin/env bash
# reingest.sh — enqueue re-embedding jobs (memories and chunks missing embeddings).
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose exec -T postgres psql -U memhub -d memhub <<'SQL'
INSERT INTO ingestion_jobs (kind, payload) VALUES
  ('reembed', '{"kind":"memories"}'::jsonb),
  ('reembed', '{"kind":"chunks"}'::jsonb);
SQL
echo "[reingest] queued. Watch progress: docker compose logs -f worker"

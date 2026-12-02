-- 009_worker_hardening.sql — worker robustness + job auditing
-- ============================================================================
-- Changes:
-- 1. ingestion_jobs.created_at  : real creation time (only scheduled_at existed,
--    and it moves forward on backoff).
-- 2. ingestion_jobs.heartbeat_at: refreshed by the worker while it works; the
--    reaper reopens jobs running > 30 min without a heartbeat.
-- 3. Indexes on payload document_id / memory_id for debugging and the reaper.
-- ============================================================================

ALTER TABLE ingestion_jobs
  ADD COLUMN IF NOT EXISTS created_at  timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;

-- Reasonable created_at backfill from scheduled_at (first run only).
UPDATE ingestion_jobs
   SET created_at = scheduled_at
 WHERE created_at = scheduled_at  -- default value just applied
   AND scheduled_at < now() - interval '5 minutes';

CREATE INDEX IF NOT EXISTS idx_jobs_created_at
  ON ingestion_jobs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_payload_doc
  ON ingestion_jobs ((payload->>'document_id'))
  WHERE payload ? 'document_id';

CREATE INDEX IF NOT EXISTS idx_jobs_payload_mem
  ON ingestion_jobs ((payload->>'memory_id'))
  WHERE payload ? 'memory_id';

CREATE INDEX IF NOT EXISTS idx_jobs_heartbeat_running
  ON ingestion_jobs (heartbeat_at)
  WHERE status = 'running';

COMMENT ON COLUMN ingestion_jobs.heartbeat_at IS
  'Refreshed by the worker every N seconds while processing. The reaper reopens jobs without a heartbeat for > 30 min.';

-- 5. Add 'decay' to job_kind for TTL/housekeeping.
DO $$ BEGIN
  ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'decay';
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 6. TTL for memories (honoured by the decay job).
ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_memories_expires_at
  ON memories (expires_at)
  WHERE expires_at IS NOT NULL AND status = 'active';

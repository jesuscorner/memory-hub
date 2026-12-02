-- 010_polish.sql — final polish for the v0.2 packaging
-- ============================================================================
-- 1. At most one pending 'decay' job (avoids duplicates when re-enqueued).
-- 2. Indexes for the origin/type/confidence filters used by memory search.
-- 3. Simple audit_log retention helper function.
-- ============================================================================

-- 1. Decay singleton.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_jobs_decay_pending
  ON ingestion_jobs (kind)
  WHERE kind = 'decay' AND status IN ('pending','running');

-- 2. Frequent filters in /memories/search.
CREATE INDEX IF NOT EXISTS idx_memories_origin_active
  ON memories (origin)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_memories_type_active
  ON memories (type)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_memories_confidence_active
  ON memories (confidence)
  WHERE status = 'active';

-- 3. Audit log retention. Callable from cron/worker or psql (operator only).
--    Deletes entries older than 365 days (configurable via the parameter).
CREATE OR REPLACE FUNCTION audit_log_purge(older_than_days int DEFAULT 365)
RETURNS bigint
LANGUAGE sql
AS $$
  WITH deleted AS (
    DELETE FROM audit_log
     WHERE ts < now() - (older_than_days || ' days')::interval
     RETURNING 1
  )
  SELECT count(*)::bigint FROM deleted;
$$;

COMMENT ON FUNCTION audit_log_purge IS
  'Deletes audit_log entries older than N days. Returns the number deleted.';

-- sql/013_phase3.sql — automatic typing + conflict detection.
--
-- 1) Adds job kinds 'classify_memory' and 'detect_conflict'.
-- 2) memories.conflict_with (self FK) + resolution_reason.
-- 3) AFTER INSERT trigger on memory_embeddings that enqueues both jobs, so every
--    path that creates an embedded memory is covered (createMemory,
--    extract-facts, future importers).

-- 1. ENUM ---------------------------------------------------------------
ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'classify_memory';
ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'detect_conflict';

-- 2. Helper columns -----------------------------------------------
ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS conflict_with UUID REFERENCES memories(id) ON DELETE SET NULL;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS resolution_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_memories_conflict_pending
  ON memories (workspace_id)
  WHERE status = 'conflict_pending';

-- 3. Enqueue trigger -----------------------------------------------
CREATE OR REPLACE FUNCTION trg_enqueue_memory_post_embed()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO ingestion_jobs (kind, payload)
  VALUES
    ('classify_memory'::job_kind, jsonb_build_object('memory_id', NEW.memory_id::text)),
    ('detect_conflict'::job_kind, jsonb_build_object('memory_id', NEW.memory_id::text));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS memory_embedding_enqueue ON memory_embeddings;
CREATE TRIGGER memory_embedding_enqueue
  AFTER INSERT ON memory_embeddings
  FOR EACH ROW
  EXECUTE FUNCTION trg_enqueue_memory_post_embed();

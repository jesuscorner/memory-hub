-- sql/014_qdrant_sync.sql — Qdrant sync metadata + async sync jobs.
--
-- Postgres remains the canonical source of truth. Qdrant is an optional vector
-- recall index. These columns track whether each canonical embedding has been
-- mirrored into Qdrant and preserve the last sync error for retry/ops.

ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'sync_qdrant';

ALTER TABLE memory_embeddings
  ADD COLUMN IF NOT EXISTS qdrant_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qdrant_point_id TEXT,
  ADD COLUMN IF NOT EXISTS qdrant_sync_error TEXT;

ALTER TABLE document_chunk_embeddings
  ADD COLUMN IF NOT EXISTS qdrant_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qdrant_point_id TEXT,
  ADD COLUMN IF NOT EXISTS qdrant_sync_error TEXT;

CREATE INDEX IF NOT EXISTS idx_memory_embeddings_qdrant_unsynced
  ON memory_embeddings (memory_id)
  WHERE qdrant_synced_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_qdrant_unsynced
  ON document_chunk_embeddings (chunk_id)
  WHERE qdrant_synced_at IS NULL;

CREATE OR REPLACE FUNCTION trg_enqueue_qdrant_memory_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  p JSONB;
BEGIN
  NEW.qdrant_synced_at := NULL;
  NEW.qdrant_sync_error := NULL;
  NEW.qdrant_point_id := COALESCE(NEW.qdrant_point_id, NEW.memory_id::text);
  p := jsonb_build_object('kind', 'memory', 'id', NEW.memory_id::text);
  INSERT INTO ingestion_jobs (kind, payload, max_attempts)
  SELECT 'sync_qdrant'::job_kind, p, 8
  WHERE NOT EXISTS (
    SELECT 1 FROM ingestion_jobs
    WHERE kind = 'sync_qdrant'::job_kind
      AND status IN ('pending','running')
      AND payload = p
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION trg_enqueue_qdrant_chunk_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  p JSONB;
BEGIN
  NEW.qdrant_synced_at := NULL;
  NEW.qdrant_sync_error := NULL;
  NEW.qdrant_point_id := COALESCE(NEW.qdrant_point_id, NEW.chunk_id::text);
  p := jsonb_build_object('kind', 'chunk', 'id', NEW.chunk_id::text);
  INSERT INTO ingestion_jobs (kind, payload, max_attempts)
  SELECT 'sync_qdrant'::job_kind, p, 8
  WHERE NOT EXISTS (
    SELECT 1 FROM ingestion_jobs
    WHERE kind = 'sync_qdrant'::job_kind
      AND status IN ('pending','running')
      AND payload = p
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION trg_enqueue_qdrant_memory_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  p JSONB;
BEGIN
  p := jsonb_build_object('kind', 'memory', 'id', OLD.memory_id::text, 'op', 'delete');
  INSERT INTO ingestion_jobs (kind, payload, max_attempts)
  VALUES ('sync_qdrant'::job_kind, p, 8);
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION trg_enqueue_qdrant_chunk_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  p JSONB;
BEGIN
  p := jsonb_build_object('kind', 'chunk', 'id', OLD.chunk_id::text, 'op', 'delete');
  INSERT INTO ingestion_jobs (kind, payload, max_attempts)
  VALUES ('sync_qdrant'::job_kind, p, 8);
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS memory_embeddings_qdrant_sync ON memory_embeddings;
CREATE TRIGGER memory_embeddings_qdrant_sync
  BEFORE INSERT OR UPDATE OF embedding, model, dim ON memory_embeddings
  FOR EACH ROW
  EXECUTE FUNCTION trg_enqueue_qdrant_memory_sync();

DROP TRIGGER IF EXISTS memory_embeddings_qdrant_delete ON memory_embeddings;
CREATE TRIGGER memory_embeddings_qdrant_delete
  AFTER DELETE ON memory_embeddings
  FOR EACH ROW
  EXECUTE FUNCTION trg_enqueue_qdrant_memory_delete();

DROP TRIGGER IF EXISTS document_chunk_embeddings_qdrant_sync ON document_chunk_embeddings;
CREATE TRIGGER document_chunk_embeddings_qdrant_sync
  BEFORE INSERT OR UPDATE OF embedding, model, dim ON document_chunk_embeddings
  FOR EACH ROW
  EXECUTE FUNCTION trg_enqueue_qdrant_chunk_sync();

DROP TRIGGER IF EXISTS document_chunk_embeddings_qdrant_delete ON document_chunk_embeddings;
CREATE TRIGGER document_chunk_embeddings_qdrant_delete
  AFTER DELETE ON document_chunk_embeddings
  FOR EACH ROW
  EXECUTE FUNCTION trg_enqueue_qdrant_chunk_delete();

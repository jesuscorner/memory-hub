-- sql/025_topic_clusters.sql
-- Topic clusters (second-brain), document metadata, restore detect_conflict enqueue.

ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'cluster_topics';
ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'synthesize_cluster';

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS topic_clusters (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL,
  workspace_id    TEXT NOT NULL,
  label           TEXT NOT NULL,
  summary         TEXT,
  synthesis       JSONB,
  centroid        halfvec(1024),
  member_count    INTEGER NOT NULL DEFAULT 0,
  source_count    INTEGER NOT NULL DEFAULT 0,
  last_built_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synthesized_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_topic_clusters_ws
  ON topic_clusters (workspace_id, last_built_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_clusters_centroid
  ON topic_clusters USING hnsw (centroid halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE TABLE IF NOT EXISTS topic_cluster_members (
  cluster_id  UUID NOT NULL REFERENCES topic_clusters(id) ON DELETE CASCADE,
  memory_id   UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  weight      REAL NOT NULL DEFAULT 1.0,
  role        TEXT NOT NULL DEFAULT 'core',
  PRIMARY KEY (cluster_id, memory_id)
);

CREATE INDEX IF NOT EXISTS idx_topic_cluster_members_memory
  ON topic_cluster_members (memory_id);

CREATE TABLE IF NOT EXISTS topic_cluster_sources (
  cluster_id     UUID NOT NULL REFERENCES topic_clusters(id) ON DELETE CASCADE,
  source_type    TEXT NOT NULL DEFAULT '',
  source_id      TEXT NOT NULL DEFAULT '',
  who            TEXT NOT NULL DEFAULT '',
  published_at   TIMESTAMPTZ,
  member_count   INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (cluster_id, source_type, source_id, who)
);

-- Recreate post-embed enqueue (missing in live DB).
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

CREATE INDEX IF NOT EXISTS idx_memory_embeddings_small_hnsw
  ON memory_embeddings USING hnsw (embedding_small halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

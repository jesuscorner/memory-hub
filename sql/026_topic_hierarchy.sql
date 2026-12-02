-- sql/026_topic_hierarchy.sql
-- Hierarchical communities + dynamic facets. Conflict detection becomes a batch job.

ALTER TYPE job_kind ADD VALUE IF NOT EXISTS 'detect_conflicts_batch';

ALTER TABLE topic_clusters
  ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES topic_clusters(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS level INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS facets JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_topic_clusters_parent
  ON topic_clusters (parent_id);

CREATE INDEX IF NOT EXISTS idx_topic_clusters_leaf
  ON topic_clusters (workspace_id, level, last_built_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_clusters_facets
  ON topic_clusters USING gin (facets);

-- Post-embed: classify only. Conflicts are batched (detect_conflicts_batch).
CREATE OR REPLACE FUNCTION trg_enqueue_memory_post_embed()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO ingestion_jobs (kind, payload)
  VALUES ('classify_memory'::job_kind, jsonb_build_object('memory_id', NEW.memory_id::text));
  RETURN NEW;
END;
$$;

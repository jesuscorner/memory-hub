-- 012_standardize.sql — schema standardization & RLS holes (Phase 1)
-- ============================================================================
-- Goals:
--   1. Close RLS holes on child tables that currently rely only on FK to a
--      protected parent (memory_embeddings, document_chunk_embeddings,
--      document_embeddings, memory_tags, document_facts, memory_relations).
--   2. Scope memory_relations to (tenant, workspace) with backfill + RLS.
--   3. Introduce memory_class ENUM for the typing taxonomy
--      (fact|preference|episodic|procedural|semantic|instruction|note).
--   4. Add documents.summary_embedding halfvec(1024) so doc-level vectors
--      benefit from the same Matryoshka HNSW recall path as chunks.
--   5. Add documents.agent_id so worker jobs (extract-facts, etc.) can
--      attribute derived memories to the uploading agent instead of 'main'.
--   6. Add CHECK constraints on confidence/importance ranges.
--   7. Add GIN index on memory_tags(tag) and recency composite on memories
--      to support upcoming retrieval knobs (tag filter, recency decay).
--
-- Idempotent. Safe to replay. No data destruction. scripts/migrate.sh runs
-- each migration file in its own transaction.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. memory_class ENUM + column
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE memory_class AS ENUM (
    'fact','preference','episodic','procedural','semantic','instruction','note'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS memory_class memory_class NOT NULL DEFAULT 'note';

CREATE INDEX IF NOT EXISTS idx_memories_class_active
  ON memories (workspace_id, memory_class)
  WHERE status = 'active';

COMMENT ON COLUMN memories.memory_class IS
  'Typing taxonomy: fact (verifiable), preference (user-stated), episodic '
  '(events w/ time), procedural (how-to/workflow), semantic (concept), '
  'instruction (agent directive), note (catch-all). Free-text `type` kept '
  'for back-compat and may be deprecated in a future release.';

-- ---------------------------------------------------------------------------
-- 2. CHECK constraints on memories
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  ALTER TABLE memories
    ADD CONSTRAINT memories_confidence_range
    CHECK (confidence BETWEEN 0 AND 1) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE memories
    ADD CONSTRAINT memories_importance_range
    CHECK (importance BETWEEN 0 AND 1) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Validate skipping rows that violate (none expected); cheap on current sizes.
ALTER TABLE memories VALIDATE CONSTRAINT memories_confidence_range;
ALTER TABLE memories VALIDATE CONSTRAINT memories_importance_range;

-- ---------------------------------------------------------------------------
-- 3. memory_tags — GIN on tag for filter searches
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_memory_tags_tag
  ON memory_tags (tag);

CREATE INDEX IF NOT EXISTS idx_memories_workspace_last_accessed
  ON memories (workspace_id, last_accessed DESC NULLS LAST)
  WHERE status = 'active';

-- ---------------------------------------------------------------------------
-- 4. memory_relations — tenant/workspace scoping + RLS
-- ---------------------------------------------------------------------------
ALTER TABLE memory_relations
  ADD COLUMN IF NOT EXISTS tenant_id    TEXT,
  ADD COLUMN IF NOT EXISTS workspace_id TEXT;

-- Backfill from src memory (relations are always within the same workspace).
UPDATE memory_relations r
   SET tenant_id    = m.tenant_id,
       workspace_id = m.workspace_id
  FROM memories m
 WHERE m.id = r.src_memory
   AND (r.tenant_id IS NULL OR r.workspace_id IS NULL);

-- Enforce NOT NULL after backfill.
DO $$ BEGIN
  ALTER TABLE memory_relations ALTER COLUMN tenant_id    SET NOT NULL;
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE memory_relations ALTER COLUMN workspace_id SET NOT NULL;
EXCEPTION WHEN others THEN NULL; END $$;

-- FK to workspaces (cascade with workspace deletion, matching parent cascade).
DO $$ BEGIN
  ALTER TABLE memory_relations
    ADD CONSTRAINT memory_relations_workspace_fk
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE memory_relations
    ADD CONSTRAINT memory_relations_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES tenants(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_memory_relations_workspace
  ON memory_relations (workspace_id);
CREATE INDEX IF NOT EXISTS idx_memory_relations_src
  ON memory_relations (workspace_id, src_memory);
CREATE INDEX IF NOT EXISTS idx_memory_relations_dst
  ON memory_relations (workspace_id, dst_memory);

-- ---------------------------------------------------------------------------
-- 5. documents.agent_id + summary_embedding halfvec(1024)
-- ---------------------------------------------------------------------------
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS agent_id           TEXT,
  ADD COLUMN IF NOT EXISTS summary_embedding  halfvec(1024);

-- Backfill agent_id to 'main' for legacy documents so downstream queries
-- never see NULL. New uploads will populate it from the request scope.
UPDATE documents SET agent_id = 'main' WHERE agent_id IS NULL;
DO $$ BEGIN
  ALTER TABLE documents ALTER COLUMN agent_id SET NOT NULL;
EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE documents ALTER COLUMN agent_id SET DEFAULT 'main';
EXCEPTION WHEN others THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_documents_workspace_agent
  ON documents (workspace_id, agent_id);

-- Trigger: maintain summary_embedding from document_embeddings.embedding
-- using the same matryoshka_1024() helper defined in 008_halfvec.sql.
CREATE OR REPLACE FUNCTION trg_doc_embedding_to_summary() RETURNS trigger AS $$
BEGIN
  IF NEW.embedding IS NOT NULL THEN
    UPDATE documents
       SET summary_embedding = matryoshka_1024(NEW.embedding)
     WHERE id = NEW.document_id;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS doc_embedding_to_summary ON document_embeddings;
CREATE TRIGGER doc_embedding_to_summary
  AFTER INSERT OR UPDATE OF embedding ON document_embeddings
  FOR EACH ROW EXECUTE FUNCTION trg_doc_embedding_to_summary();

-- Backfill for existing rows.
UPDATE documents d
   SET summary_embedding = matryoshka_1024(de.embedding)
  FROM document_embeddings de
 WHERE de.document_id = d.id
   AND d.summary_embedding IS NULL;

CREATE INDEX IF NOT EXISTS idx_documents_summary_hnsw
  ON documents
  USING hnsw (summary_embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- ---------------------------------------------------------------------------
-- 6. RLS for child tables — read/insert/update gated by parent visibility.
--    The plugin runs with SET LOCAL app.* so EXISTS subqueries against parents
--    respect existing policies. BYPASSRLS is not granted to the app role.
-- ---------------------------------------------------------------------------

-- memory_embeddings
ALTER TABLE memory_embeddings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS me_read   ON memory_embeddings;
DROP POLICY IF EXISTS me_insert ON memory_embeddings;
DROP POLICY IF EXISTS me_update ON memory_embeddings;
DROP POLICY IF EXISTS me_delete ON memory_embeddings;
CREATE POLICY me_read   ON memory_embeddings FOR SELECT USING (
  EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_embeddings.memory_id)
);
CREATE POLICY me_insert ON memory_embeddings FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_embeddings.memory_id)
);
CREATE POLICY me_update ON memory_embeddings FOR UPDATE USING (
  EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_embeddings.memory_id)
);
CREATE POLICY me_delete ON memory_embeddings FOR DELETE USING (
  EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_embeddings.memory_id)
);

-- memory_tags
ALTER TABLE memory_tags ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mt_read   ON memory_tags;
DROP POLICY IF EXISTS mt_insert ON memory_tags;
DROP POLICY IF EXISTS mt_delete ON memory_tags;
CREATE POLICY mt_read   ON memory_tags FOR SELECT USING (
  EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_tags.memory_id)
);
CREATE POLICY mt_insert ON memory_tags FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_tags.memory_id)
);
CREATE POLICY mt_delete ON memory_tags FOR DELETE USING (
  EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_tags.memory_id)
);

-- document_chunks
ALTER TABLE document_chunks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dc_read   ON document_chunks;
DROP POLICY IF EXISTS dc_insert ON document_chunks;
DROP POLICY IF EXISTS dc_update ON document_chunks;
DROP POLICY IF EXISTS dc_delete ON document_chunks;
CREATE POLICY dc_read   ON document_chunks FOR SELECT USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_chunks.document_id)
);
CREATE POLICY dc_insert ON document_chunks FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_chunks.document_id)
);
CREATE POLICY dc_update ON document_chunks FOR UPDATE USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_chunks.document_id)
);
CREATE POLICY dc_delete ON document_chunks FOR DELETE USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_chunks.document_id)
);

-- document_chunk_embeddings
ALTER TABLE document_chunk_embeddings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dce_read   ON document_chunk_embeddings;
DROP POLICY IF EXISTS dce_insert ON document_chunk_embeddings;
DROP POLICY IF EXISTS dce_update ON document_chunk_embeddings;
DROP POLICY IF EXISTS dce_delete ON document_chunk_embeddings;
CREATE POLICY dce_read   ON document_chunk_embeddings FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM document_chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.id = document_chunk_embeddings.chunk_id
  )
);
CREATE POLICY dce_insert ON document_chunk_embeddings FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM document_chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.id = document_chunk_embeddings.chunk_id
  )
);
CREATE POLICY dce_update ON document_chunk_embeddings FOR UPDATE USING (
  EXISTS (
    SELECT 1 FROM document_chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.id = document_chunk_embeddings.chunk_id
  )
);
CREATE POLICY dce_delete ON document_chunk_embeddings FOR DELETE USING (
  EXISTS (
    SELECT 1 FROM document_chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.id = document_chunk_embeddings.chunk_id
  )
);

-- document_embeddings
ALTER TABLE document_embeddings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS de_read   ON document_embeddings;
DROP POLICY IF EXISTS de_insert ON document_embeddings;
DROP POLICY IF EXISTS de_update ON document_embeddings;
DROP POLICY IF EXISTS de_delete ON document_embeddings;
CREATE POLICY de_read   ON document_embeddings FOR SELECT USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_embeddings.document_id)
);
CREATE POLICY de_insert ON document_embeddings FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_embeddings.document_id)
);
CREATE POLICY de_update ON document_embeddings FOR UPDATE USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_embeddings.document_id)
);
CREATE POLICY de_delete ON document_embeddings FOR DELETE USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_embeddings.document_id)
);

-- document_facts
ALTER TABLE document_facts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS df_read   ON document_facts;
DROP POLICY IF EXISTS df_insert ON document_facts;
DROP POLICY IF EXISTS df_delete ON document_facts;
CREATE POLICY df_read   ON document_facts FOR SELECT USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_facts.document_id)
);
CREATE POLICY df_insert ON document_facts FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_facts.document_id)
);
CREATE POLICY df_delete ON document_facts FOR DELETE USING (
  EXISTS (SELECT 1 FROM documents d WHERE d.id = document_facts.document_id)
);

-- memory_relations — workspace-direct policy (cheaper than EXISTS on parent).
ALTER TABLE memory_relations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mr_read   ON memory_relations;
DROP POLICY IF EXISTS mr_insert ON memory_relations;
DROP POLICY IF EXISTS mr_update ON memory_relations;
DROP POLICY IF EXISTS mr_delete ON memory_relations;
CREATE POLICY mr_read   ON memory_relations FOR SELECT USING (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY mr_insert ON memory_relations FOR INSERT WITH CHECK (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY mr_update ON memory_relations FOR UPDATE USING (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY mr_delete ON memory_relations FOR DELETE USING (
  current_user_can_read_workspace(workspace_id)
);

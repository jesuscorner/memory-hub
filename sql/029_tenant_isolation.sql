-- 029_tenant_isolation.sql — tenant/workspace isolation for every table the API
-- can reach, agent-bound tokens, and tenant-scoped jobs.
--
-- After this migration every table that carries tenant data and is granted to
-- memory_hub_api has Row Level Security. Tables WITHOUT RLS are, deliberately:
--   * identity/service tables read by authentication before a request scope
--     exists: tenants, users, workspaces, workspace_members, agents,
--     agent_grants, api_tokens. Application code always filters them by the
--     caller's tenant (see plugin/src/auth.ts and plugin/src/api/admin.ts).
--   * tenant_quotas, benchmark_* and schema_migrations: not granted to the API
--     role at all (worker/operator only).

-- ---------------------------------------------------------------------------
-- 1. Agent- and workspace-bound tokens
-- ---------------------------------------------------------------------------
ALTER TABLE api_tokens
  ADD COLUMN IF NOT EXISTS workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS agent_id     TEXT;
DO $$ BEGIN
  ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_agent_needs_workspace
    CHECK (agent_id IS NULL OR workspace_id IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_agent_fk
    FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------
-- 2. Tenant-scoped ingestion jobs
-- ---------------------------------------------------------------------------
ALTER TABLE ingestion_jobs
  ADD COLUMN IF NOT EXISTS tenant_id    TEXT,
  ADD COLUMN IF NOT EXISTS workspace_id TEXT;
CREATE INDEX IF NOT EXISTS idx_jobs_tenant_status ON ingestion_jobs (tenant_id, status, id DESC);

CREATE OR REPLACE FUNCTION try_uuid(v TEXT) RETURNS uuid
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN v::uuid;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

-- Derives the owning tenant/workspace of a job from its payload. SECURITY
-- DEFINER because the lookup must work regardless of the caller's RLS scope
-- (it only returns the two ids, never row content).
CREATE OR REPLACE FUNCTION ingestion_job_scope(p JSONB, OUT o_tenant_id TEXT, OUT o_workspace_id TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p ? 'workspace_id' THEN
    SELECT w.tenant_id, w.id INTO o_tenant_id, o_workspace_id FROM workspaces w WHERE w.id = p->>'workspace_id';
  ELSIF p ? 'document_id' THEN
    SELECT d.tenant_id, d.workspace_id INTO o_tenant_id, o_workspace_id FROM documents d WHERE d.id = try_uuid(p->>'document_id');
  ELSIF p ? 'memory_id' THEN
    SELECT m.tenant_id, m.workspace_id INTO o_tenant_id, o_workspace_id FROM memories m WHERE m.id = try_uuid(p->>'memory_id');
  ELSIF p ? 'conversation_id' THEN
    SELECT c.tenant_id, c.workspace_id INTO o_tenant_id, o_workspace_id FROM conversations c WHERE c.id = try_uuid(p->>'conversation_id');
  ELSIF p ? 'cluster_id' THEN
    SELECT t.tenant_id, t.workspace_id INTO o_tenant_id, o_workspace_id FROM topic_clusters t WHERE t.id = try_uuid(p->>'cluster_id');
  ELSIF p->>'kind' = 'memory' AND p ? 'id' THEN
    SELECT m.tenant_id, m.workspace_id INTO o_tenant_id, o_workspace_id FROM memories m WHERE m.id = try_uuid(p->>'id');
  ELSIF p->>'kind' = 'chunk' AND p ? 'id' THEN
    SELECT d.tenant_id, d.workspace_id INTO o_tenant_id, o_workspace_id
      FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = try_uuid(p->>'id');
  END IF;
END $$;
REVOKE ALL ON FUNCTION ingestion_job_scope(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ingestion_job_scope(JSONB) TO memory_hub_api;

CREATE OR REPLACE FUNCTION trg_ingestion_job_scope() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS NULL THEN
    SELECT s.o_tenant_id, s.o_workspace_id INTO NEW.tenant_id, NEW.workspace_id
      FROM ingestion_job_scope(NEW.payload) s;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ingestion_jobs_scope ON ingestion_jobs;
CREATE TRIGGER ingestion_jobs_scope BEFORE INSERT ON ingestion_jobs
  FOR EACH ROW EXECUTE FUNCTION trg_ingestion_job_scope();

UPDATE ingestion_jobs j
   SET (tenant_id, workspace_id) = (SELECT s.o_tenant_id, s.o_workspace_id FROM ingestion_job_scope(j.payload) s)
 WHERE j.tenant_id IS NULL;

-- Jobs without a tenant (global housekeeping such as decay or reembed) are
-- invisible to the API and only manageable by the operator (psql, metrics).
ALTER TABLE ingestion_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS jobs_read   ON ingestion_jobs;
DROP POLICY IF EXISTS jobs_insert ON ingestion_jobs;
DROP POLICY IF EXISTS jobs_update ON ingestion_jobs;
CREATE POLICY jobs_read ON ingestion_jobs FOR SELECT USING (
  tenant_id = current_setting('app.tenant_id', true)
  AND (current_setting('app.is_admin', true) = 'true'
       OR workspace_id = current_setting('app.workspace_id', true))
);
CREATE POLICY jobs_insert ON ingestion_jobs FOR INSERT WITH CHECK (
  tenant_id IS NULL OR tenant_id = current_setting('app.tenant_id', true)
);
CREATE POLICY jobs_update ON ingestion_jobs FOR UPDATE USING (
  tenant_id = current_setting('app.tenant_id', true)
  AND current_setting('app.is_admin', true) = 'true'
);

-- ---------------------------------------------------------------------------
-- 3. Audit log: written inside the request scope, readable by tenant admins
-- ---------------------------------------------------------------------------
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_insert ON audit_log;
DROP POLICY IF EXISTS audit_read   ON audit_log;
CREATE POLICY audit_insert ON audit_log FOR INSERT WITH CHECK (
  tenant_id = current_setting('app.tenant_id', true)
);
CREATE POLICY audit_read ON audit_log FOR SELECT USING (
  tenant_id = current_setting('app.tenant_id', true)
  AND current_setting('app.is_admin', true) = 'true'
);

-- ---------------------------------------------------------------------------
-- 4. Workspace-scoped derived data
-- ---------------------------------------------------------------------------
-- Episodes summarise conversations, which are workspace-visible (003_rls.sql).
ALTER TABLE episodes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS episodes_rw ON episodes;
CREATE POLICY episodes_rw ON episodes FOR ALL
  USING (current_user_can_read_workspace(workspace_id))
  WITH CHECK (current_user_can_read_workspace(workspace_id));

ALTER TABLE episode_memories ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS episode_memories_rw ON episode_memories;
CREATE POLICY episode_memories_rw ON episode_memories FOR ALL
  USING (EXISTS (SELECT 1 FROM episodes e WHERE e.id = episode_memories.episode_id))
  WITH CHECK (EXISTS (SELECT 1 FROM episodes e WHERE e.id = episode_memories.episode_id));

ALTER TABLE entities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS entities_rw ON entities;
CREATE POLICY entities_rw ON entities FOR ALL
  USING (current_user_can_read_workspace(workspace_id))
  WITH CHECK (current_user_can_read_workspace(workspace_id));

ALTER TABLE entity_mentions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS entity_mentions_rw ON entity_mentions;
CREATE POLICY entity_mentions_rw ON entity_mentions FOR ALL
  USING (EXISTS (SELECT 1 FROM entities e WHERE e.id = entity_mentions.entity_id))
  WITH CHECK (EXISTS (SELECT 1 FROM entities e WHERE e.id = entity_mentions.entity_id));

ALTER TABLE entity_relations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS entity_relations_rw ON entity_relations;
CREATE POLICY entity_relations_rw ON entity_relations FOR ALL
  USING (EXISTS (SELECT 1 FROM entities e WHERE e.id = entity_relations.src_entity)
     AND EXISTS (SELECT 1 FROM entities e WHERE e.id = entity_relations.dst_entity))
  WITH CHECK (EXISTS (SELECT 1 FROM entities e WHERE e.id = entity_relations.src_entity)
     AND EXISTS (SELECT 1 FROM entities e WHERE e.id = entity_relations.dst_entity));

-- Summaries may condense an agent's private memories: agent-scoped rows are
-- visible to that agent, main agents and admins only.
ALTER TABLE memory_summaries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_summaries_rw ON memory_summaries;
CREATE POLICY memory_summaries_rw ON memory_summaries FOR ALL
  USING (current_user_can_read_workspace(workspace_id) AND (
    agent_id IS NULL
    OR agent_id = current_setting('app.agent_id', true)
    OR current_setting('app.is_admin', true) = 'true'
    OR current_agent_is_main(workspace_id)))
  WITH CHECK (current_user_can_read_workspace(workspace_id));

ALTER TABLE memory_summary_embeddings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_summary_embeddings_rw ON memory_summary_embeddings;
CREATE POLICY memory_summary_embeddings_rw ON memory_summary_embeddings FOR ALL
  USING (EXISTS (SELECT 1 FROM memory_summaries s WHERE s.id = memory_summary_embeddings.summary_id))
  WITH CHECK (EXISTS (SELECT 1 FROM memory_summaries s WHERE s.id = memory_summary_embeddings.summary_id));

ALTER TABLE memory_feedback ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_feedback_rw ON memory_feedback;
CREATE POLICY memory_feedback_rw ON memory_feedback FOR ALL
  USING (current_user_can_read_workspace(workspace_id))
  WITH CHECK (current_user_can_read_workspace(workspace_id));

ALTER TABLE topic_clusters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS topic_clusters_rw ON topic_clusters;
CREATE POLICY topic_clusters_rw ON topic_clusters FOR ALL
  USING (current_user_can_read_workspace(workspace_id))
  WITH CHECK (current_user_can_read_workspace(workspace_id));

ALTER TABLE topic_cluster_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS topic_cluster_members_rw ON topic_cluster_members;
CREATE POLICY topic_cluster_members_rw ON topic_cluster_members FOR ALL
  USING (EXISTS (SELECT 1 FROM topic_clusters t WHERE t.id = topic_cluster_members.cluster_id))
  WITH CHECK (EXISTS (SELECT 1 FROM topic_clusters t WHERE t.id = topic_cluster_members.cluster_id));

ALTER TABLE topic_cluster_sources ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS topic_cluster_sources_rw ON topic_cluster_sources;
CREATE POLICY topic_cluster_sources_rw ON topic_cluster_sources FOR ALL
  USING (EXISTS (SELECT 1 FROM topic_clusters t WHERE t.id = topic_cluster_sources.cluster_id))
  WITH CHECK (EXISTS (SELECT 1 FROM topic_clusters t WHERE t.id = topic_cluster_sources.cluster_id));

-- Tabular datasets (007) checked only app.workspace_id; align them with the
-- tenant + membership check used everywhere else.
DROP POLICY IF EXISTS tabular_datasets_rw ON tabular_datasets;
CREATE POLICY tabular_datasets_rw ON tabular_datasets FOR ALL
  USING (current_user_can_read_workspace(workspace_id) AND (
    scope IN ('workspace','shared','public')
    OR agent_id IS NULL
    OR agent_id = current_setting('app.agent_id', true)
    OR current_setting('app.is_admin', true) = 'true'
    OR current_agent_is_main(workspace_id)))
  WITH CHECK (current_user_can_read_workspace(workspace_id));

DROP POLICY IF EXISTS tabular_rows_rw ON tabular_rows;
CREATE POLICY tabular_rows_rw ON tabular_rows FOR ALL
  USING (EXISTS (SELECT 1 FROM tabular_datasets d WHERE d.id = tabular_rows.dataset_id))
  WITH CHECK (EXISTS (SELECT 1 FROM tabular_datasets d WHERE d.id = tabular_rows.dataset_id));

-- ---------------------------------------------------------------------------
-- 5. Maintenance functions are operator-only
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION audit_log_purge(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION retention_purge(TEXT, INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION purge_deleted_documents(TEXT, INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION retention_purge_all() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION check_quota_limits(TEXT, INT, BIGINT) TO memory_hub_api;

-- ---------------------------------------------------------------------------
-- 6. Aggregate metrics for /metrics
-- ---------------------------------------------------------------------------
-- /metrics reports instance-wide counters, which the RLS-restricted API role
-- cannot compute. This SECURITY DEFINER function returns aggregates only.
CREATE OR REPLACE FUNCTION memhub_metrics_snapshot() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'memories',     (SELECT count(*) FROM memories WHERE status = 'active'),
    'documents',    (SELECT count(*) FROM documents WHERE deleted_at IS NULL),
    'chunks',       (SELECT count(*) FROM document_chunks),
    'jobs_pending', (SELECT count(*) FROM ingestion_jobs WHERE status = 'pending'),
    'jobs_failed',  (SELECT count(*) FROM ingestion_jobs WHERE status = 'failed'),
    'by_workspace', (SELECT COALESCE(jsonb_object_agg(workspace_id, n), '{}') FROM
                      (SELECT workspace_id, count(*) n FROM memories WHERE status = 'active' GROUP BY workspace_id) x),
    'by_agent',     (SELECT COALESCE(jsonb_object_agg(agent_id, n), '{}') FROM
                      (SELECT COALESCE(agent_id, 'none') agent_id, count(*) n FROM memories WHERE status = 'active' GROUP BY 1) x),
    'by_class',     (SELECT COALESCE(jsonb_object_agg(c, n), '{}') FROM
                      (SELECT COALESCE(memory_class::text, 'unknown') c, count(*) n FROM memories WHERE status = 'active' GROUP BY 1) x),
    'by_origin',    (SELECT COALESCE(jsonb_object_agg(o, n), '{}') FROM
                      (SELECT COALESCE(origin::text, 'unknown') o, count(*) n FROM memories WHERE status = 'active' GROUP BY 1) x),
    'by_status',    (SELECT COALESCE(jsonb_object_agg(s, n), '{}') FROM
                      (SELECT status::text s, count(*) n FROM memories GROUP BY 1) x),
    'memory_tokens_estimated', (SELECT COALESCE(CEIL(SUM(length(m.content)) / 4.0), 0)::bigint
                      FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id WHERE m.status = 'active'),
    'chunk_tokens_estimated',  (SELECT COALESCE(SUM(COALESCE(dc.token_count, CEIL(length(dc.content) / 4.0)::int)), 0)::bigint
                      FROM document_chunks dc JOIN document_chunk_embeddings e ON e.chunk_id = dc.id
                      JOIN documents d ON d.id = dc.document_id WHERE d.deleted_at IS NULL),
    'by_model',     (SELECT COALESCE(jsonb_agg(jsonb_build_object('model', model, 'dim', dim, 'n', n)), '[]') FROM
                      (SELECT model, COALESCE(max(dim), 0) dim, count(*) n FROM memory_embeddings GROUP BY model) x),
    'with_emb',     (SELECT count(*) FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id WHERE m.status = 'active'),
    'without_emb',  (SELECT count(*) FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id
                      WHERE m.status = 'active' AND e.memory_id IS NULL),
    'qdrant',       jsonb_build_array(
                      (SELECT jsonb_build_object('kind', 'memory',
                         'unsynced', count(*) FILTER (WHERE qdrant_synced_at IS NULL),
                         'errors', count(*) FILTER (WHERE qdrant_sync_error IS NOT NULL)) FROM memory_embeddings),
                      (SELECT jsonb_build_object('kind', 'chunk',
                         'unsynced', count(*) FILTER (WHERE qdrant_synced_at IS NULL),
                         'errors', count(*) FILTER (WHERE qdrant_sync_error IS NOT NULL)) FROM document_chunk_embeddings)),
    'jobs',         (SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', kind, 'status', status, 'n', n)), '[]') FROM
                      (SELECT kind::text kind, status::text status, count(*) n FROM ingestion_jobs GROUP BY 1, 2) x)
  );
$$;
REVOKE ALL ON FUNCTION memhub_metrics_snapshot() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memhub_metrics_snapshot() TO memory_hub_api;

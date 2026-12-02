-- 028_api_database_role.sql — dedicated database role for the REST API.
--
-- The API (plugin-host) connects as memory_hub_api. The role can log in, but it
-- is never SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE or REPLICATION, and it
-- owns no table, so Row Level Security applies to every query the API runs.
--
-- The role is created without a password, so it cannot authenticate until
-- scripts/migrate.sh sets one from MEMHUB_API_DB_PASSWORD (it does so on every
-- run, which also makes password rotation a matter of editing .env and
-- re-running migrate.sh).
--
-- The owner role created by the Postgres image (memhub) remains the migration
-- role and is also used by the worker, which is a trusted background service.
--
-- Any later migration that creates a table the API must use has to GRANT the
-- privileges explicitly; there are deliberately no default privileges.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_hub_api') THEN
    CREATE ROLE memory_hub_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
  ELSE
    ALTER ROLE memory_hub_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
  END IF;
END $$;

DO $$ BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO memory_hub_api', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO memory_hub_api;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Read-write application tables. benchmark_* (eval tooling), tenant_quotas and
-- schema_migrations are intentionally absent: the API never touches them
-- directly (quotas are read through a SECURITY DEFINER function, see 029).
DO $$ DECLARE t TEXT; BEGIN
  FOREACH t IN ARRAY ARRAY['agent_grants','agents','api_tokens','audit_log','conversation_turns','conversations',
    'document_chunk_embeddings','document_chunks','document_embeddings','document_facts','documents',
    'entities','entity_mentions','entity_relations','episode_memories','episodes','ingestion_jobs',
    'memories','memory_embeddings','memory_feedback','memory_relations','memory_summaries',
    'memory_summary_embeddings','memory_tags','tabular_datasets','tabular_rows',
    'topic_cluster_members','topic_cluster_sources','topic_clusters',
    'users','workspace_members','workspaces'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.%I TO memory_hub_api', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT ON TABLE tenants TO memory_hub_api;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO memory_hub_api;

-- Workspace visibility used by the policies: the row's workspace must be the
-- workspace of the current request, belong to the request's tenant, and the
-- user must be a member (or the token an admin of that tenant).
CREATE OR REPLACE FUNCTION current_user_can_read_workspace(ws TEXT) RETURNS BOOLEAN AS $$
  SELECT ws = current_setting('app.workspace_id', true)
    AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ws
      AND w.tenant_id = current_setting('app.tenant_id', true))
    AND (current_setting('app.is_admin', true) = 'true'
      OR EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ws
        AND user_id = current_setting('app.user_id', true)));
$$ LANGUAGE sql STABLE;

-- Admin tokens also see soft-deleted memories (the admin UI needs them), but
-- only inside the request's workspace.
DROP POLICY IF EXISTS mem_read ON memories;
CREATE POLICY mem_read ON memories FOR SELECT USING (
  (status <> 'deleted' OR current_setting('app.is_admin', true) = 'true')
  AND current_user_can_read_workspace(workspace_id)
  AND (current_setting('app.is_admin', true) = 'true'
    OR scope IN ('workspace','public')
    OR (scope = 'private' AND agent_id = current_setting('app.agent_id', true))
    OR (scope = 'shared' AND EXISTS (SELECT 1 FROM agent_grants g
      WHERE g.workspace_id = memories.workspace_id AND g.grantor_agent = memories.agent_id
        AND g.grantee_agent = current_setting('app.agent_id', true) AND 'read' = ANY(g.permissions)))
    OR current_agent_is_main(workspace_id)));

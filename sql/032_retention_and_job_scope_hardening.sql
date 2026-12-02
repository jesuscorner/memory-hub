-- 032_retention_and_job_scope_hardening.sql
--
-- 1. Retention purge (023) is per workspace, but it purged the audit log of
--    EVERY workspace with that workspace's retention (+90 days), so the
--    shortest retention in the deployment decided for all. The audit purge is
--    now scoped to the workspace being processed.
-- 2. The purge functions reject a missing or non-positive retention: a
--    negative value turned "older than N days" into a future cut-off and
--    hard-deleted everything archived at once.
-- 3. ingestion_job_scope() (029) is SECURITY DEFINER and was executable by
--    memory_hub_api only so that the job trigger could call it. Any SQL running
--    as the API role could use it to map a workspace, document or memory id of
--    another tenant to its tenant. The trigger function is now SECURITY
--    DEFINER itself and the API role loses EXECUTE on the lookup.
-- All purge functions stay operator/worker-only (owner), as in 029.

CREATE OR REPLACE FUNCTION retention_purge(p_workspace_id TEXT, p_retention_days INT) RETURNS TABLE(action TEXT, count INT) AS $$
DECLARE
  v_deleted_mem INT;
  v_deleted_emb INT;
  v_deleted_tags INT;
  v_deleted_rel INT;
  v_audit_purged INT;
BEGIN
  IF p_workspace_id IS NULL OR p_workspace_id = '' THEN
    RAISE EXCEPTION 'retention_purge: workspace id is required';
  END IF;
  IF p_retention_days IS NULL OR p_retention_days <= 0 THEN
    RAISE EXCEPTION 'retention_purge: retention days must be a positive integer (got %)', p_retention_days;
  END IF;

  -- Hard-delete archived memories of this workspace past retention
  WITH deleted AS (
    DELETE FROM memories
    WHERE workspace_id = p_workspace_id
      AND status = 'archived'
      AND updated_at < now() - make_interval(days => p_retention_days)
    RETURNING id
  )
  SELECT count(*) INTO v_deleted_mem FROM deleted;

  -- Orphans (rows whose memory no longer exists; normally removed by CASCADE)
  DELETE FROM memory_embeddings WHERE memory_id NOT IN (SELECT id FROM memories);
  GET DIAGNOSTICS v_deleted_emb = ROW_COUNT;
  DELETE FROM memory_tags WHERE memory_id NOT IN (SELECT id FROM memories);
  GET DIAGNOSTICS v_deleted_tags = ROW_COUNT;
  DELETE FROM memory_relations
  WHERE src_memory NOT IN (SELECT id FROM memories)
     OR dst_memory NOT IN (SELECT id FROM memories);
  GET DIAGNOSTICS v_deleted_rel = ROW_COUNT;

  -- Audit entries of THIS workspace only (retention + 90 day grace)
  DELETE FROM audit_log
  WHERE workspace_id = p_workspace_id
    AND ts < now() - make_interval(days => p_retention_days + 90);
  GET DIAGNOSTICS v_audit_purged = ROW_COUNT;

  action := 'memories'; count := v_deleted_mem; RETURN NEXT;
  action := 'embeddings'; count := v_deleted_emb; RETURN NEXT;
  action := 'tags'; count := v_deleted_tags; RETURN NEXT;
  action := 'relations'; count := v_deleted_rel; RETURN NEXT;
  action := 'audit_log'; count := v_audit_purged; RETURN NEXT;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION purge_deleted_documents(p_workspace_id TEXT, p_retention_days INT) RETURNS INT AS $$
DECLARE
  v_count INT;
BEGIN
  IF p_workspace_id IS NULL OR p_workspace_id = '' THEN
    RAISE EXCEPTION 'purge_deleted_documents: workspace id is required';
  END IF;
  IF p_retention_days IS NULL OR p_retention_days <= 0 THEN
    RAISE EXCEPTION 'purge_deleted_documents: retention days must be a positive integer (got %)', p_retention_days;
  END IF;

  WITH deleted AS (
    DELETE FROM documents
    WHERE workspace_id = p_workspace_id
      AND deleted_at IS NOT NULL
      AND deleted_at < now() - make_interval(days => p_retention_days + 30)
    RETURNING id
  )
  SELECT count(*) INTO v_count FROM deleted;

  DELETE FROM document_chunks WHERE document_id NOT IN (SELECT id FROM documents);
  DELETE FROM document_chunk_embeddings WHERE chunk_id NOT IN (SELECT id FROM document_chunks);
  DELETE FROM document_embeddings WHERE document_id NOT IN (SELECT id FROM documents);
  DELETE FROM document_facts WHERE document_id NOT IN (SELECT id FROM documents);

  RETURN v_count;
END;
$$ LANGUAGE plpgsql;

REVOKE ALL ON FUNCTION retention_purge(TEXT, INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION purge_deleted_documents(TEXT, INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION retention_purge_all() FROM PUBLIC;
REVOKE ALL ON FUNCTION audit_log_purge(int) FROM PUBLIC;

-- Job scope: only the trigger (running as the owner) may call the lookup.
CREATE OR REPLACE FUNCTION trg_ingestion_job_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.tenant_id IS NULL THEN
    SELECT s.o_tenant_id, s.o_workspace_id INTO NEW.tenant_id, NEW.workspace_id
      FROM ingestion_job_scope(NEW.payload) s;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION trg_ingestion_job_scope() FROM PUBLIC;
REVOKE ALL ON FUNCTION ingestion_job_scope(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION ingestion_job_scope(JSONB) FROM memory_hub_api;

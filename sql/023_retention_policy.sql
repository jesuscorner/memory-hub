-- 023_retention_policy.sql — Configurable retention + hard-delete purge

ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS retention_days INT DEFAULT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'job_kind' AND 'purge_retired' = ANY(enum_range(NULL::job_kind)::text[])) THEN
    ALTER TYPE job_kind ADD VALUE 'purge_retired';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION retention_purge(p_workspace_id TEXT, p_retention_days INT) RETURNS TABLE(action TEXT, count INT) AS $$
DECLARE
  v_deleted_mem INT;
  v_deleted_emb INT;
  v_deleted_tags INT;
  v_deleted_rel INT;
  v_audit_purged INT;
BEGIN
  -- Hard-delete archived memories past retention
  WITH deleted AS (
    DELETE FROM memories
    WHERE workspace_id = p_workspace_id
      AND status = 'archived'
      AND updated_at < now() - make_interval(days => p_retention_days)
    RETURNING id
  )
  SELECT count(*) INTO v_deleted_mem FROM deleted;

  -- Clean orphaned embeddings
  DELETE FROM memory_embeddings
  WHERE memory_id NOT IN (SELECT id FROM memories);
  GET DIAGNOSTICS v_deleted_emb = ROW_COUNT;

  -- Clean orphaned tags
  DELETE FROM memory_tags
  WHERE memory_id NOT IN (SELECT id FROM memories);
  GET DIAGNOSTICS v_deleted_tags = ROW_COUNT;

  -- Clean orphaned relations
  DELETE FROM memory_relations
  WHERE src_memory NOT IN (SELECT id FROM memories)
     OR dst_memory NOT IN (SELECT id FROM memories);
  GET DIAGNOSTICS v_deleted_rel = ROW_COUNT;

  -- Purge audit log (retention + 90 day grace)
  SELECT (audit_log_purge(p_retention_days + 90))::int INTO v_audit_purged;

  action := 'memories'; count := v_deleted_mem; RETURN NEXT;
  action := 'embeddings'; count := v_deleted_emb; RETURN NEXT;
  action := 'tags'; count := v_deleted_tags; RETURN NEXT;
  action := 'relations'; count := v_deleted_rel; RETURN NEXT;
  action := 'audit_log'; count := v_audit_purged; RETURN NEXT;
END;
$$ LANGUAGE plpgsql;

-- Hard-delete documents that have been soft-deleted for retention_days + 30
CREATE OR REPLACE FUNCTION purge_deleted_documents(p_workspace_id TEXT, p_retention_days INT) RETURNS INT AS $$
DECLARE
  v_count INT;
BEGIN
  WITH deleted AS (
    DELETE FROM documents
    WHERE workspace_id = p_workspace_id
      AND deleted_at IS NOT NULL
      AND deleted_at < now() - make_interval(days => p_retention_days + 30)
    RETURNING id
  )
  SELECT count(*) INTO v_count FROM deleted;

  -- Clean orphaned chunks, embeddings, facts
  DELETE FROM document_chunks WHERE document_id NOT IN (SELECT id FROM documents);
  DELETE FROM document_chunk_embeddings WHERE chunk_id NOT IN (SELECT id FROM document_chunks);
  DELETE FROM document_embeddings WHERE document_id NOT IN (SELECT id FROM documents);
  DELETE FROM document_facts WHERE document_id NOT IN (SELECT id FROM documents);

  RETURN v_count;
END;
$$ LANGUAGE plpgsql;

-- Broadcast purge across all workspaces that have retention_days set
CREATE OR REPLACE FUNCTION retention_purge_all() RETURNS TABLE(workspace_id TEXT, action TEXT, count INT) AS $$
DECLARE
  ws RECORD;
  r RECORD;
BEGIN
  FOR ws IN
    SELECT id, retention_days
    FROM workspaces
    WHERE retention_days IS NOT NULL AND retention_days > 0
  LOOP
    FOR r IN SELECT * FROM retention_purge(ws.id, ws.retention_days)
    LOOP
      workspace_id := ws.id;
      action := r.action;
      count := r.count;
      RETURN NEXT;
    END LOOP;
    -- Also purge deleted documents
    SELECT purge_deleted_documents(ws.id, ws.retention_days) INTO count;
    action := 'documents'; RETURN NEXT;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

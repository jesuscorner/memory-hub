-- 024_tenant_quotas.sql — tenant quotas.
-- (Rate limiting is done in memory by the API, per authenticated token; an
-- earlier unused rate_limits table and check_rate_limit() were removed.)

CREATE TABLE IF NOT EXISTS tenant_quotas (
  tenant_id           TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  max_memories        INT DEFAULT 100000,
  max_storage_mb      INT DEFAULT 1024,
  max_api_calls_per_min INT DEFAULT 1000,
  max_workspaces      INT DEFAULT 10,
  is_unlimited        BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO tenant_quotas (tenant_id, max_memories, max_storage_mb, max_api_calls_per_min, is_unlimited)
VALUES ('default', 100000, 1024, 1000, false)
ON CONFLICT (tenant_id) DO NOTHING;

CREATE OR REPLACE FUNCTION check_quota_limits(
  p_tenant_id TEXT,
  p_new_memories INT DEFAULT 0,
  p_new_storage_bytes BIGINT DEFAULT 0
) RETURNS TABLE(quota_exceeded BOOLEAN, reason TEXT, current_count INT, max_allowed INT) AS $$
DECLARE
  v_quota tenant_quotas%ROWTYPE;
  v_mem_count INT;
  v_storage_mb INT;
BEGIN
  SELECT * INTO v_quota FROM tenant_quotas WHERE tenant_id = p_tenant_id;
  IF NOT FOUND THEN
    quota_exceeded := false; reason := 'no quota configured'; current_count := 0; max_allowed := 0;
    RETURN NEXT; RETURN;
  END IF;
  IF v_quota.is_unlimited THEN
    quota_exceeded := false; reason := 'unlimited'; current_count := 0; max_allowed := 0;
    RETURN NEXT; RETURN;
  END IF;

  SELECT count(*) INTO v_mem_count FROM memories WHERE tenant_id = p_tenant_id AND status IN ('active', 'conflict_pending');
  IF v_mem_count + p_new_memories > v_quota.max_memories THEN
    quota_exceeded := true; reason := 'max_memories'; current_count := v_mem_count; max_allowed := v_quota.max_memories;
    RETURN NEXT; RETURN;
  END IF;

  SELECT COALESCE(ceil(sum(size_bytes) / 1048576.0), 0)::int INTO v_storage_mb FROM documents WHERE tenant_id = p_tenant_id AND deleted_at IS NULL;
  IF v_storage_mb + ceil(p_new_storage_bytes / 1048576.0) > v_quota.max_storage_mb THEN
    quota_exceeded := true; reason := 'max_storage'; current_count := v_storage_mb; max_allowed := v_quota.max_storage_mb;
    RETURN NEXT; RETURN;
  END IF;

  quota_exceeded := false; reason := 'ok'; current_count := 0; max_allowed := 0;
  RETURN NEXT;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;
-- SECURITY DEFINER: quota counts must cover the whole tenant, not only the
-- rows the caller's RLS scope can see. Only the API role may call it.
REVOKE ALL ON FUNCTION check_quota_limits(TEXT, INT, BIGINT) FROM PUBLIC;

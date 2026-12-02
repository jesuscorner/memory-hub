-- 033_memory_soft_delete_rls.sql — let non-admin callers soft-delete.
--
-- mem_read (028) hides status = 'deleted' from non-admins. PostgreSQL also
-- checks the SELECT policies against the NEW row of an UPDATE that reads the
-- table (WHERE id = ...), so a member's soft delete (status -> 'deleted') and
-- the upsert that revives a deleted memory failed with an RLS violation (500).
--
-- This extra permissive SELECT policy exposes deleted rows only while the
-- request transaction has set app.include_deleted = 'true' (the API sets it,
-- transaction-local, right before those writes) and only under the same
-- workspace/agent visibility rules as mem_read. Ordinary reads still never
-- see deleted memories.
DROP POLICY IF EXISTS mem_read_deleted ON memories;
CREATE POLICY mem_read_deleted ON memories FOR SELECT USING (
  status = 'deleted'
  AND current_setting('app.include_deleted', true) = 'true'
  AND current_user_can_read_workspace(workspace_id)
  AND (scope IN ('workspace','public')
    OR (scope = 'private' AND agent_id = current_setting('app.agent_id', true))
    OR (scope = 'shared' AND EXISTS (SELECT 1 FROM agent_grants g
      WHERE g.workspace_id = memories.workspace_id AND g.grantor_agent = memories.agent_id
        AND g.grantee_agent = current_setting('app.agent_id', true) AND 'read' = ANY(g.permissions)))
    OR current_agent_is_main(workspace_id)));

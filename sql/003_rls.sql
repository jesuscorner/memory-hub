-- 003_rls.sql — Row Level Security
-- For every request the API sets transaction-local settings (plugin/src/db.ts):
--   app.tenant_id, app.user_id, app.workspace_id, app.agent_id, app.is_admin, ...
-- The policies read them. If the API forgot to set them, queries return 0 rows
-- (current_setting(..., true) returns '' or NULL, which matches nothing).
-- current_user_can_read_workspace() is redefined (stricter) in 028.

CREATE OR REPLACE FUNCTION current_user_can_read_workspace(ws TEXT) RETURNS BOOLEAN AS $$
  SELECT
    current_setting('app.is_admin', true) = 'true'
    OR EXISTS (
      SELECT 1 FROM workspace_members
      WHERE workspace_id = ws
        AND user_id = current_setting('app.user_id', true)
    );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION current_agent_is_main(ws TEXT) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM agents a
    WHERE a.workspace_id = ws
      AND a.id = current_setting('app.agent_id', true)
      AND a.is_main = true
  );
$$ LANGUAGE sql STABLE;

-- ----------------------------------------------------------------------------
-- MEMORIES
-- ----------------------------------------------------------------------------
ALTER TABLE memories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mem_read   ON memories;
DROP POLICY IF EXISTS mem_insert ON memories;
DROP POLICY IF EXISTS mem_update ON memories;
DROP POLICY IF EXISTS mem_delete ON memories;

CREATE POLICY mem_read ON memories FOR SELECT USING (
  status <> 'deleted'
  AND current_user_can_read_workspace(workspace_id)
  AND (
    scope IN ('workspace','public')
    OR (scope = 'private' AND agent_id = current_setting('app.agent_id', true))
    OR (scope = 'shared' AND EXISTS (
       SELECT 1 FROM agent_grants g
       WHERE g.workspace_id = memories.workspace_id
         AND g.grantor_agent = memories.agent_id
         AND g.grantee_agent = current_setting('app.agent_id', true)
         AND 'read' = ANY(g.permissions)
    ))
    OR current_agent_is_main(workspace_id)
  )
);

CREATE POLICY mem_insert ON memories FOR INSERT WITH CHECK (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY mem_update ON memories FOR UPDATE USING (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY mem_delete ON memories FOR DELETE USING (
  current_user_can_read_workspace(workspace_id)
);

-- ----------------------------------------------------------------------------
-- DOCUMENTS
-- ----------------------------------------------------------------------------
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS doc_read   ON documents;
DROP POLICY IF EXISTS doc_insert ON documents;
DROP POLICY IF EXISTS doc_update ON documents;
DROP POLICY IF EXISTS doc_delete ON documents;

CREATE POLICY doc_read ON documents FOR SELECT USING (
  deleted_at IS NULL
  AND current_user_can_read_workspace(workspace_id)
  AND (
    scope IN ('workspace','public')
    OR (scope = 'private' AND uploaded_by = current_setting('app.user_id', true))
    OR current_agent_is_main(workspace_id)
  )
);
CREATE POLICY doc_insert ON documents FOR INSERT WITH CHECK (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY doc_update ON documents FOR UPDATE USING (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY doc_delete ON documents FOR DELETE USING (
  current_user_can_read_workspace(workspace_id)
);

-- ----------------------------------------------------------------------------
-- CONVERSATIONS
-- ----------------------------------------------------------------------------
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conv_read   ON conversations;
DROP POLICY IF EXISTS conv_insert ON conversations;
DROP POLICY IF EXISTS conv_update ON conversations;

CREATE POLICY conv_read ON conversations FOR SELECT USING (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY conv_insert ON conversations FOR INSERT WITH CHECK (
  current_user_can_read_workspace(workspace_id)
);
CREATE POLICY conv_update ON conversations FOR UPDATE USING (
  current_user_can_read_workspace(workspace_id)
);

-- ----------------------------------------------------------------------------
-- CONVERSATION_TURNS — inherit the parent's ACL
-- ----------------------------------------------------------------------------
ALTER TABLE conversation_turns ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS turn_read   ON conversation_turns;
DROP POLICY IF EXISTS turn_insert ON conversation_turns;
DROP POLICY IF EXISTS turn_update ON conversation_turns;

CREATE POLICY turn_read ON conversation_turns FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM conversations c
    WHERE c.id = conversation_turns.conversation_id
      AND current_user_can_read_workspace(c.workspace_id)
  )
);
CREATE POLICY turn_insert ON conversation_turns FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM conversations c
    WHERE c.id = conversation_turns.conversation_id
      AND current_user_can_read_workspace(c.workspace_id)
  )
);
CREATE POLICY turn_update ON conversation_turns FOR UPDATE USING (
  EXISTS (
    SELECT 1 FROM conversations c
    WHERE c.id = conversation_turns.conversation_id
      AND current_user_can_read_workspace(c.workspace_id)
  )
);

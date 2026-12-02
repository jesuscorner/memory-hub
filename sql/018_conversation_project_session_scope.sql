-- 018_conversation_project_session_scope.sql
-- ============================================================================
-- Persist project/session scope on deterministic conversations so downstream
-- extraction jobs can create project-scoped and session-attributed memories.
-- ============================================================================

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS project_id TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS session_id TEXT;

CREATE INDEX IF NOT EXISTS idx_conversations_project_id
  ON conversations(workspace_id, project_id)
  WHERE project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_conversations_session_id
  ON conversations(workspace_id, session_id)
  WHERE session_id IS NOT NULL;

COMMENT ON COLUMN conversations.project_id IS 'Client-side project this conversation belongs to. NULL for unscoped conversations.';
COMMENT ON COLUMN conversations.session_id IS 'External thread/session id for deterministic MemoryHub conversation tracking.';

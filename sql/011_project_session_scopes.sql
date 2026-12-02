-- 011_project_session_scopes.sql
-- ============================================================================
-- Extend memories table with project_id and session_id columns to support
-- multi-level memory scoping (user, project, tenant, session).
--
-- Scope mapping:
--   Personal (user)    → scope='private', agent_id='user:{userId}', project_id=NULL
--   Project            → scope='workspace', project_id={projectId}
--   Tenant             → scope='workspace', project_id=NULL, category='tenant'
--   Session (ephemeral)→ scope='private', session_id={threadId}, expires_at set
--   Agent-private      → scope='private', agent_id={agentId}
-- ============================================================================

-- Add project_id column (nullable — only set for project-scoped memories)
ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id TEXT;

-- Add session_id column (nullable — only set for ephemeral session memories)
ALTER TABLE memories ADD COLUMN IF NOT EXISTS session_id TEXT;

-- Add expires_at column for ephemeral session memories (purged by decay job)
ALTER TABLE memories ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- Index for project-scoped memory lookup
CREATE INDEX IF NOT EXISTS idx_memories_project_id
  ON memories(workspace_id, project_id)
  WHERE project_id IS NOT NULL AND status = 'active';

-- Index for session-scoped memory lookup
CREATE INDEX IF NOT EXISTS idx_memories_session_id
  ON memories(workspace_id, session_id)
  WHERE session_id IS NOT NULL AND status = 'active';

-- Index for expired memory cleanup (decay job)
CREATE INDEX IF NOT EXISTS idx_memories_expires_at
  ON memories(expires_at)
  WHERE expires_at IS NOT NULL AND status = 'active';

-- Comment for documentation
COMMENT ON COLUMN memories.project_id IS 'Project this memory belongs to. NULL for personal/tenant/session memories.';
COMMENT ON COLUMN memories.session_id IS 'Thread/session ID for ephemeral memories. NULL otherwise.';
COMMENT ON COLUMN memories.expires_at IS 'Auto-delete timestamp for ephemeral session memories.';

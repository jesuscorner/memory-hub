-- Memory feedback signals used by agents to improve future ranking.

CREATE TABLE IF NOT EXISTS memory_feedback (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL REFERENCES tenants(id),
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  memory_id    uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  agent_id     text,
  user_id      text REFERENCES users(id) ON DELETE SET NULL,
  feedback     text NOT NULL CHECK (feedback IN ('useful','wrong','stale','irrelevant','missing_context')),
  notes        text,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_feedback_memory ON memory_feedback(memory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_feedback_workspace ON memory_feedback(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_feedback_kind ON memory_feedback(feedback, created_at DESC);

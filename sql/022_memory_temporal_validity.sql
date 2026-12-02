-- Temporal validity columns for memory facts.
-- These make Memory Hub closer to a temporal context graph: facts can be valid,
-- invalidated, or queried as-of a specific time without deleting provenance.

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS observed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS valid_from timestamptz,
  ADD COLUMN IF NOT EXISTS valid_until timestamptz,
  ADD COLUMN IF NOT EXISTS source_authority real NOT NULL DEFAULT 0.5;

CREATE INDEX IF NOT EXISTS idx_memories_validity_active
  ON memories (workspace_id, status, COALESCE(valid_from, observed_at), valid_until)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_memories_authority
  ON memories (workspace_id, source_authority DESC, observed_at DESC)
  WHERE status = 'active';

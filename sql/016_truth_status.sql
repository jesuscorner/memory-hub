-- 016_truth_status.sql
-- Adds human-review verification fields to the memories table
-- (scripts/migrate.sh runs each migration file in its own transaction).

DO $$ BEGIN
  CREATE TYPE memory_truth_status AS ENUM (
    'unreviewed',
    'verified',
    'questionable',
    'incorrect',
    'outdated'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS truth_status  memory_truth_status NOT NULL DEFAULT 'unreviewed',
  ADD COLUMN IF NOT EXISTS reviewed_at   TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS reviewed_by   TEXT NULL,
  ADD COLUMN IF NOT EXISTS review_note   TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_memories_truth_status    ON memories (truth_status);
CREATE INDEX IF NOT EXISTS idx_memories_ws_truth        ON memories (workspace_id, truth_status);
CREATE INDEX IF NOT EXISTS idx_memories_type_truth      ON memories (type, truth_status);

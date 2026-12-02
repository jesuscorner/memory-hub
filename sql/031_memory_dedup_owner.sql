-- 031_memory_dedup_owner.sql — deduplicate memories per visibility owner.
--
-- Memories used to be unique on (workspace_id, content_hash). Writing content
-- that matched another agent's private or shared memory then hit that row:
-- the API could not merge into it and answered 409, which told the caller that
-- an invisible memory with that exact content existed (an existence oracle).
--
-- Private and shared memories are now deduplicated per owning agent, and
-- workspace/public memories per workspace. A write can only collide with rows
-- that the caller's agent owns or that every workspace member can read.

ALTER TABLE memories ADD COLUMN IF NOT EXISTS dedup_owner TEXT
  GENERATED ALWAYS AS (
    CASE WHEN scope IN ('private'::memory_scope, 'shared'::memory_scope) THEN agent_id ELSE '' END
  ) STORED;

-- Drop the old unique constraint on exactly (workspace_id, content_hash),
-- whatever its generated name.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    WHERE con.conrelid = 'memories'::regclass
      AND con.contype = 'u'
      AND (SELECT array_agg(att.attname::text ORDER BY att.attname)
           FROM unnest(con.conkey) AS k(attnum)
           JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum)
          = ARRAY['content_hash', 'workspace_id']
  LOOP
    EXECUTE format('ALTER TABLE memories DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS memories_dedup_owner_key
  ON memories (workspace_id, dedup_owner, content_hash);
-- Lookups by content hash inside a workspace keep an index of their own.
CREATE INDEX IF NOT EXISTS idx_memories_workspace_content_hash
  ON memories (workspace_id, content_hash);

-- Additive rollout: old clients retain indexed turns; new clients send event_id.
ALTER TABLE conversation_turns ADD COLUMN IF NOT EXISTS event_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_turn_event
  ON conversation_turns(conversation_id, event_id) WHERE event_id IS NOT NULL;
-- Offset permits bounded processing of long individual turns without losing tails.
ALTER TABLE conversation_turns ADD COLUMN IF NOT EXISTS extraction_offset INTEGER NOT NULL DEFAULT 0;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_turn_offset_nonnegative'
    AND conrelid = 'conversation_turns'::regclass) THEN
    ALTER TABLE conversation_turns ADD CONSTRAINT conversation_turn_offset_nonnegative
      CHECK (extraction_offset >= 0) NOT VALID;
  END IF;
END $$;
-- Short claim transactions plus fencing permit safe retries after a worker crash.
ALTER TABLE conversation_turns ADD COLUMN IF NOT EXISTS extraction_claim TEXT;
ALTER TABLE conversation_turns ADD COLUMN IF NOT EXISTS extraction_started_at TIMESTAMPTZ;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS entities_extracted_at TIMESTAMPTZ;

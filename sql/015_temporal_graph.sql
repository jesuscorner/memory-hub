-- 015_temporal_graph.sql: Temporal graph, entity linking, hierarchical summaries, provenance
-- Designed to be idempotent (CREATE IF NOT EXISTS)

-- ============================================================================
-- 1. EPISODES — temporal provenance for conversations and events
-- ============================================================================
CREATE TABLE IF NOT EXISTS episodes (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       text NOT NULL REFERENCES tenants(id),
    workspace_id    text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    agent_id        text NOT NULL,
    conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
    episode_type    text NOT NULL DEFAULT 'conversation',
    summary         text,
    importance      real NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
    started_at      timestamptz NOT NULL DEFAULT now(),
    ended_at        timestamptz,
    metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_episodes_workspace_started ON episodes(workspace_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_agent ON episodes(workspace_id, agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_conversation ON episodes(conversation_id) WHERE conversation_id IS NOT NULL;

-- ============================================================================
-- 2. ENTITIES — entities extracted from memories/documents/conversations
-- ============================================================================
CREATE TABLE IF NOT EXISTS entities (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       text NOT NULL REFERENCES tenants(id),
    workspace_id    text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    entity_type     text NOT NULL,
    canonical_name  text NOT NULL,
    normalized_name text NOT NULL,
    aliases         text[] NOT NULL DEFAULT '{}',
    metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
    first_seen_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at    timestamptz NOT NULL DEFAULT now(),
    mention_count   integer NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE(workspace_id, normalized_name, entity_type)
);
CREATE INDEX IF NOT EXISTS idx_entities_workspace_type ON entities(workspace_id, entity_type);
CREATE INDEX IF NOT EXISTS idx_entities_normalized ON entities(workspace_id, normalized_name);
CREATE INDEX IF NOT EXISTS idx_entities_aliases ON entities USING gin(aliases);

-- Entity mentions — link entities to memories/documents/turns
CREATE TABLE IF NOT EXISTS entity_mentions (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity_id       uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    source_type     text NOT NULL,
    source_id       uuid NOT NULL,
    mention_text    text,
    confidence      real NOT NULL DEFAULT 0.8 CHECK (confidence >= 0 AND confidence <= 1),
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE(entity_id, source_type, source_id)
);
CREATE INDEX IF NOT EXISTS idx_mentions_entity ON entity_mentions(entity_id);
CREATE INDEX IF NOT EXISTS idx_mentions_source ON entity_mentions(source_type, source_id);

-- ============================================================================
-- 3. ENTITY RELATIONS — typed edges between entities (knowledge graph)
-- ============================================================================
CREATE TABLE IF NOT EXISTS entity_relations (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    src_entity      uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    dst_entity      uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    relation_type   text NOT NULL,
    confidence      real NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
    detected_by     text NOT NULL,
    valid_from      timestamptz NOT NULL DEFAULT now(),
    valid_until     timestamptz,
    metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE(src_entity, dst_entity, relation_type)
);
CREATE INDEX IF NOT EXISTS idx_erel_src ON entity_relations(src_entity);
CREATE INDEX IF NOT EXISTS idx_erel_dst ON entity_relations(dst_entity);
CREATE INDEX IF NOT EXISTS idx_erel_type ON entity_relations(relation_type);
CREATE INDEX IF NOT EXISTS idx_erel_valid ON entity_relations(valid_from DESC) WHERE valid_until IS NULL;

-- ============================================================================
-- 4. HIERARCHICAL SUMMARIES — proactive memory overview layers
-- ============================================================================
CREATE TABLE IF NOT EXISTS memory_summaries (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       text NOT NULL REFERENCES tenants(id),
    workspace_id    text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    agent_id        text,
    summary_level   text NOT NULL CHECK (summary_level IN ('daily','weekly','monthly','topic','session')),
    topic           text,
    period_start    timestamptz NOT NULL,
    period_end      timestamptz NOT NULL,
    summary_text    text NOT NULL,
    key_facts       jsonb NOT NULL DEFAULT '[]'::jsonb,
    source_memory_ids uuid[] NOT NULL DEFAULT '{}',
    source_episode_ids uuid[] NOT NULL DEFAULT '{}',
    importance      real NOT NULL DEFAULT 0.5,
    embedding_model text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_summaries_workspace_level ON memory_summaries(workspace_id, summary_level, period_start DESC);
CREATE INDEX IF NOT EXISTS idx_summaries_agent ON memory_summaries(workspace_id, agent_id, summary_level) WHERE agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_summaries_topic ON memory_summaries(workspace_id, topic) WHERE topic IS NOT NULL;

-- Embeddings for summaries (for semantic proactive retrieval)
CREATE TABLE IF NOT EXISTS memory_summary_embeddings (
    summary_id      uuid PRIMARY KEY REFERENCES memory_summaries(id) ON DELETE CASCADE,
    embedding       vector(4096) NOT NULL,
    model           text NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now()
);
-- No ANN index: pgvector HNSW/IVFFlat support at most 2000 dimensions for
-- `vector`, so summaries (few rows) are scanned exactly. See 004/008 for the
-- halfvec(1024) recall pattern used on the large tables.
DROP INDEX IF EXISTS idx_summary_emb_vec;

-- ============================================================================
-- 5. EPISODE → MEMORY LINK (provenance chain)
-- ============================================================================
CREATE TABLE IF NOT EXISTS episode_memories (
    episode_id      uuid REFERENCES episodes(id) ON DELETE CASCADE,
    memory_id       uuid REFERENCES memories(id) ON DELETE CASCADE,
    extraction_order integer NOT NULL DEFAULT 0,
    PRIMARY KEY(episode_id, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_epmem_memory ON episode_memories(memory_id);

-- ============================================================================
-- 6. TRIGGERS — auto-update entity last_seen on mention
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_touch_entity() RETURNS trigger AS $$
BEGIN
    UPDATE entities SET last_seen_at = now(), mention_count = mention_count + 1, updated_at = now()
    WHERE id = NEW.entity_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_touch_entity ON entity_mentions;
CREATE TRIGGER trg_touch_entity AFTER INSERT ON entity_mentions
    FOR EACH ROW EXECUTE FUNCTION fn_touch_entity();

-- Auto-touch summaries updated_at
CREATE OR REPLACE FUNCTION fn_touch_summary() RETURNS trigger AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_touch_summary ON memory_summaries;
CREATE TRIGGER trg_touch_summary BEFORE UPDATE ON memory_summaries
    FOR EACH ROW EXECUTE FUNCTION fn_touch_summary();

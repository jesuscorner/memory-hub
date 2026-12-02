-- 002_schema.sql — core schema
-- ============================================================================
-- IDENTITY
-- ============================================================================
CREATE TABLE IF NOT EXISTS tenants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id),
  email           TEXT,
  display_name    TEXT,
  is_admin        BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspaces (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id),
  name         TEXT NOT NULL,
  owner_id     TEXT NOT NULL REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         TEXT NOT NULL CHECK (role IN ('owner','member','reader')),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS agents (
  id            TEXT NOT NULL,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  is_main       BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS agent_grants (
  workspace_id  TEXT NOT NULL,
  grantor_agent TEXT NOT NULL,
  grantee_agent TEXT NOT NULL,
  permissions   TEXT[] NOT NULL,
  PRIMARY KEY (workspace_id, grantor_agent, grantee_agent),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

-- ============================================================================
-- API TOKENS
-- ============================================================================
CREATE TABLE IF NOT EXISTS api_tokens (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  user_id       TEXT REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,           -- sha256(token)
  is_admin      BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);

-- ============================================================================
-- ENUMS
-- ============================================================================
DO $$ BEGIN
  CREATE TYPE memory_scope  AS ENUM ('private','workspace','shared','public');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE memory_origin AS ENUM ('user','agent','extractor','imported');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE memory_status AS ENUM ('active','superseded','conflict_pending','archived','deleted');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE doc_status AS ENUM ('uploaded','extracting','chunking','embedding','classifying','enriching','ready','failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE turn_role AS ENUM ('system','user','assistant','tool');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE extraction_status AS ENUM ('pending','running','done','failed','skipped');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE job_kind AS ENUM (
    'extract_text','chunk','embed_chunks','embed_doc',
    'classify','extract_facts','auto_link','reembed',
    'summarize_conversation','extract_memories_from_turns'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE job_status AS ENUM ('pending','running','done','failed','cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE relation_kind AS ENUM ('supports','contradicts','supersedes','related','duplicate_of');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- MEMORIES
-- ============================================================================
-- 4096 dimensions = the recommended qwen3-embedding:8b setup. To switch to a
-- model with <= 2000 dimensions (bge-m3, mxbai-embed-large, nomic-embed-text),
-- recreate these columns and add HNSW indexes as described in 004_indexes.sql.
CREATE TABLE IF NOT EXISTS memories (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          TEXT NOT NULL REFERENCES tenants(id),
  workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id           TEXT NOT NULL,
  scope              memory_scope NOT NULL DEFAULT 'workspace',

  type               TEXT NOT NULL DEFAULT 'note',
  category           TEXT,
  content            TEXT NOT NULL,
  normalized_content TEXT,
  content_hash       TEXT NOT NULL,

  origin             memory_origin NOT NULL DEFAULT 'user',
  source_id          TEXT,
  source_type        TEXT,
  who                TEXT,
  why                TEXT,

  confidence         REAL NOT NULL DEFAULT 0.5,
  importance         REAL NOT NULL DEFAULT 0.5,
  last_accessed      TIMESTAMPTZ,
  access_count       INTEGER NOT NULL DEFAULT 0,

  idempotency_key    TEXT,
  version            INTEGER NOT NULL DEFAULT 1,
  vector_clock       JSONB NOT NULL DEFAULT '{}'::jsonb,
  superseded_by      UUID REFERENCES memories(id),

  status             memory_status NOT NULL DEFAULT 'active',
  manual_override    BOOLEAN NOT NULL DEFAULT false,
  pinned             BOOLEAN NOT NULL DEFAULT false,

  embedding_model    TEXT,
  extractor_model    TEXT,

  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by         TEXT,

  UNIQUE (workspace_id, content_hash)
);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id   UUID PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  dim         INTEGER NOT NULL,
  embedding   vector(4096) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memory_tags (
  memory_id  UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  tag        TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag)
);

-- ============================================================================
-- DOCUMENTS
-- ============================================================================
CREATE TABLE IF NOT EXISTS documents (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL REFERENCES tenants(id),
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  uploaded_by     TEXT NOT NULL REFERENCES users(id),
  scope           memory_scope NOT NULL DEFAULT 'workspace',

  filename        TEXT NOT NULL,
  mime_type       TEXT,
  size_bytes      BIGINT NOT NULL,
  sha256          TEXT NOT NULL,
  blob_path       TEXT NOT NULL,
  language        TEXT,
  doc_class       TEXT,

  status          doc_status NOT NULL DEFAULT 'uploaded',
  error           TEXT,

  summary_short   TEXT,
  summary_medium  TEXT,
  summary_long    TEXT,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ,
  UNIQUE (workspace_id, sha256)
);

CREATE TABLE IF NOT EXISTS document_chunks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index     INTEGER NOT NULL,
  content         TEXT NOT NULL,
  token_count     INTEGER,
  section_path    TEXT,
  page_number     INTEGER,
  UNIQUE (document_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS document_chunk_embeddings (
  chunk_id    UUID PRIMARY KEY REFERENCES document_chunks(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  dim         INTEGER NOT NULL,
  embedding   vector(4096) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS document_embeddings (
  document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  embedding   vector(4096) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS document_facts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id   UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  memory_id     UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  chunk_id      UUID REFERENCES document_chunks(id) ON DELETE SET NULL,
  is_derived    BOOLEAN NOT NULL DEFAULT true
);

-- ============================================================================
-- CONVERSATIONS (deterministic path)
-- ============================================================================
CREATE TABLE IF NOT EXISTS conversations (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id      TEXT NOT NULL,
  user_id       TEXT REFERENCES users(id),
  external_id   TEXT,                                 -- external session id (agent runtime)
  title         TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at      TIMESTAMPTZ,
  UNIQUE (workspace_id, external_id)
);

CREATE TABLE IF NOT EXISTS conversation_turns (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id     UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn_index          INTEGER NOT NULL,
  role                turn_role NOT NULL,
  content             TEXT NOT NULL,
  tool_name           TEXT,
  tool_payload        JSONB,
  tokens_in           INTEGER,
  tokens_out          INTEGER,
  model               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  extraction_status   extraction_status NOT NULL DEFAULT 'pending',
  extraction_attempts INTEGER NOT NULL DEFAULT 0,
  extraction_error    TEXT,
  UNIQUE (conversation_id, turn_index)
);

-- ============================================================================
-- JOB QUEUE
-- ============================================================================
CREATE TABLE IF NOT EXISTS ingestion_jobs (
  id            BIGSERIAL PRIMARY KEY,
  kind          job_kind NOT NULL,
  payload       JSONB NOT NULL,
  status        job_status NOT NULL DEFAULT 'pending',
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 5,
  scheduled_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  error         TEXT,
  worker_id     TEXT
);

-- ============================================================================
-- RELATIONS AND AUDIT
-- ============================================================================
CREATE TABLE IF NOT EXISTS memory_relations (
  id            BIGSERIAL PRIMARY KEY,
  src_memory    UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  dst_memory    UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  kind          relation_kind NOT NULL,
  confidence    REAL NOT NULL DEFAULT 0.5,
  detected_by   TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (src_memory, dst_memory, kind)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id            BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user    TEXT,
  actor_agent   TEXT,
  tenant_id     TEXT,
  workspace_id  TEXT,
  action        TEXT NOT NULL,
  target_type   TEXT NOT NULL,
  target_id     TEXT NOT NULL,
  payload_hash  TEXT,
  metadata      JSONB
);

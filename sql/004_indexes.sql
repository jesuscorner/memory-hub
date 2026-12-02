-- 004_indexes.sql — indexes
-- Memories
CREATE INDEX IF NOT EXISTS idx_memories_workspace_status
  ON memories (workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_memories_agent
  ON memories (workspace_id, agent_id);
CREATE INDEX IF NOT EXISTS idx_memories_fts
  ON memories USING gin (to_tsvector('simple', normalized_content));
CREATE INDEX IF NOT EXISTS idx_memories_trgm
  ON memories USING gin (normalized_content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_memories_idem
  ON memories (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Embeddings: OPERATIONAL NOTE
-- pgvector limits HNSW/IVFFlat to 2000 dimensions per column and
-- Qwen3-Embedding-8B produces 4096, so there is no ANN index on vector(4096).
-- The `<=>` operator (cosine distance) still works with a sequential scan.
-- 008_halfvec.sql adds the scalable path: a Matryoshka-truncated halfvec(1024)
-- column with HNSW for recall, and the full 4096-d vector only for re-ranking.

-- Chunks
CREATE INDEX IF NOT EXISTS idx_chunks_doc
  ON document_chunks (document_id, chunk_index);
CREATE INDEX IF NOT EXISTS idx_chunks_fts
  ON document_chunks USING gin (to_tsvector('simple', content));
-- (no ANN index on the 4096-d columns; see 008_halfvec.sql)

-- Documents
CREATE INDEX IF NOT EXISTS idx_documents_workspace
  ON documents (workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_documents_class
  ON documents (workspace_id, doc_class);

-- Conversations
CREATE INDEX IF NOT EXISTS idx_turns_conv
  ON conversation_turns (conversation_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_turns_pending
  ON conversation_turns (extraction_status)
  WHERE extraction_status = 'pending';

-- Jobs
CREATE INDEX IF NOT EXISTS idx_jobs_pending
  ON ingestion_jobs (status, scheduled_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_jobs_running
  ON ingestion_jobs (status, started_at)
  WHERE status = 'running';

-- Audit
CREATE INDEX IF NOT EXISTS idx_audit_ts
  ON audit_log (ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_workspace
  ON audit_log (workspace_id, ts DESC);

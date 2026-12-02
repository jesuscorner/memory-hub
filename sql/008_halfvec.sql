-- 008_halfvec.sql — two-stage recall with Matryoshka truncation.
-- ============================================================================
-- Strategy: qwen3-embedding is trained to keep quality when dimensions are
-- truncated (Matryoshka representations). We take the first 1024 values of the
-- 4096-d embedding, L2-normalise them and store them as halfvec, which gives a
-- cheap HNSW index (halfvec HNSW tops out at 4000 dimensions).
--
-- Recall: HNSW over halfvec(1024) returns top-N candidates, then exact
-- re-ranking over vector(4096). Quality ~ 4096-d, latency ~ 1024-d.
-- ============================================================================

-- 1. Parallel columns on both embedding tables.
ALTER TABLE memory_embeddings
  ADD COLUMN IF NOT EXISTS embedding_small halfvec(1024);

ALTER TABLE document_chunk_embeddings
  ADD COLUMN IF NOT EXISTS embedding_small halfvec(1024);

-- 2. Deterministic truncation + normalisation.
--    vector(4096) -> first 1024 -> l2_normalize -> halfvec(1024).
CREATE OR REPLACE FUNCTION matryoshka_1024(v vector)
RETURNS halfvec AS $$
  SELECT l2_normalize(
    (((v::real[])[1:1024])::vector(1024))
  )::halfvec(1024);
$$ LANGUAGE sql IMMUTABLE STRICT;

-- 2b. Fix earlier installs that left embedding_small at 4096 dimensions.
ALTER TABLE memory_embeddings
  ALTER COLUMN embedding_small TYPE halfvec(1024)
  USING CASE
    WHEN embedding IS NULL THEN NULL
    ELSE matryoshka_1024(embedding)
  END;

ALTER TABLE document_chunk_embeddings
  ALTER COLUMN embedding_small TYPE halfvec(1024)
  USING CASE
    WHEN embedding IS NULL THEN NULL
    ELSE matryoshka_1024(embedding)
  END;

-- 3. Trigger: every INSERT/UPDATE of a 4096-d embedding derives the small one.
CREATE OR REPLACE FUNCTION trg_embedding_to_small() RETURNS trigger AS $$
BEGIN
  IF NEW.embedding IS NOT NULL THEN
    NEW.embedding_small := matryoshka_1024(NEW.embedding);
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS memory_embedding_to_small ON memory_embeddings;
CREATE TRIGGER memory_embedding_to_small
  BEFORE INSERT OR UPDATE OF embedding ON memory_embeddings
  FOR EACH ROW EXECUTE FUNCTION trg_embedding_to_small();

DROP TRIGGER IF EXISTS doc_embedding_to_small ON document_chunk_embeddings;
CREATE TRIGGER doc_embedding_to_small
  BEFORE INSERT OR UPDATE OF embedding ON document_chunk_embeddings
  FOR EACH ROW EXECUTE FUNCTION trg_embedding_to_small();

-- 4. HNSW indexes on the small column (cosine distance).
CREATE INDEX IF NOT EXISTS memory_embeddings_small_hnsw
  ON memory_embeddings
  USING hnsw (embedding_small halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS dce_small_hnsw
  ON document_chunk_embeddings
  USING hnsw (embedding_small halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

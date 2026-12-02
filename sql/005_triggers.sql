-- 005_triggers.sql — triggers
CREATE OR REPLACE FUNCTION fn_touch_updated_at() RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mem_touch ON memories;
CREATE TRIGGER trg_mem_touch BEFORE UPDATE ON memories
  FOR EACH ROW EXECUTE FUNCTION fn_touch_updated_at();

DROP TRIGGER IF EXISTS trg_doc_touch ON documents;
CREATE TRIGGER trg_doc_touch BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION fn_touch_updated_at();

-- Automatic normalisation + content_hash
CREATE OR REPLACE FUNCTION fn_normalize_memory() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.content IS NOT NULL THEN
    NEW.normalized_content := lower(unaccent(NEW.content));
    NEW.content_hash := encode(digest(NEW.normalized_content, 'sha256'), 'hex');
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mem_normalize_ins ON memories;
CREATE TRIGGER trg_mem_normalize_ins BEFORE INSERT ON memories
  FOR EACH ROW EXECUTE FUNCTION fn_normalize_memory();

DROP TRIGGER IF EXISTS trg_mem_normalize_upd ON memories;
CREATE TRIGGER trg_mem_normalize_upd BEFORE UPDATE OF content ON memories
  FOR EACH ROW EXECUTE FUNCTION fn_normalize_memory();

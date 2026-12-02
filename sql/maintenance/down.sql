-- down.sql — full rollback of the early core schema. DESTRUCTIVE. Not a
-- migration (scripts/migrate.sh never runs it). Usage: psql ... -f down.sql
DROP TABLE IF EXISTS audit_log CASCADE;
DROP TABLE IF EXISTS memory_relations CASCADE;
DROP TABLE IF EXISTS ingestion_jobs CASCADE;
DROP TABLE IF EXISTS conversation_turns CASCADE;
DROP TABLE IF EXISTS conversations CASCADE;
DROP TABLE IF EXISTS document_facts CASCADE;
DROP TABLE IF EXISTS document_embeddings CASCADE;
DROP TABLE IF EXISTS document_chunk_embeddings CASCADE;
DROP TABLE IF EXISTS document_chunks CASCADE;
DROP TABLE IF EXISTS documents CASCADE;
DROP TABLE IF EXISTS memory_tags CASCADE;
DROP TABLE IF EXISTS memory_embeddings CASCADE;
DROP TABLE IF EXISTS memories CASCADE;
DROP TABLE IF EXISTS api_tokens CASCADE;
DROP TABLE IF EXISTS agent_grants CASCADE;
DROP TABLE IF EXISTS agents CASCADE;
DROP TABLE IF EXISTS workspace_members CASCADE;
DROP TABLE IF EXISTS workspaces CASCADE;
DROP TABLE IF EXISTS users CASCADE;
DROP TABLE IF EXISTS tenants CASCADE;

DROP TYPE IF EXISTS relation_kind CASCADE;
DROP TYPE IF EXISTS job_status CASCADE;
DROP TYPE IF EXISTS job_kind CASCADE;
DROP TYPE IF EXISTS extraction_status CASCADE;
DROP TYPE IF EXISTS turn_role CASCADE;
DROP TYPE IF EXISTS doc_status CASCADE;
DROP TYPE IF EXISTS memory_status CASCADE;
DROP TYPE IF EXISTS memory_origin CASCADE;
DROP TYPE IF EXISTS memory_scope CASCADE;

DROP FUNCTION IF EXISTS fn_normalize_memory() CASCADE;
DROP FUNCTION IF EXISTS fn_touch_updated_at() CASCADE;
DROP FUNCTION IF EXISTS current_agent_is_main(TEXT) CASCADE;
DROP FUNCTION IF EXISTS current_user_can_read_workspace(TEXT) CASCADE;
